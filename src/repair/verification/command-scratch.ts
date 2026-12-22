import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync,
  readSync, realpathSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const driverWorkspace = dirname(fileURLToPath(import.meta.url));
const observations = 'regression-observations.jsonl';
const limit = 64_000n;
const identity = (stat: BigIntStats) => `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`;

function privateDirectory(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o7777n) !== 0o700n ||
      realpathSync(path) !== path) throw new Error('Unsafe verification scratch directory.');
  return identity(stat);
}

export function createCommandScratch(workspace: string) {
  const parent = privateDirectory(workspace);
  const path = mkdtempSync(join(workspace, 'command-'));
  const directory = privateDirectory(path);
  const file = join(path, observations);
  // The controller creates a new stream once; neither child can create or
  // reopen a different stream as a fallback when the expected one is missing.
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  const binding = [basename(path), parent, directory, identity(lstatSync(file, { bigint: true }))].join(':');
  return { path, binding };
}

// The environment carries only a basename and controller-captured identities,
// never a trusted path. Resolve relative to the copied driver's own workspace.
export function commandScratch(binding: string | undefined, workspace = driverWorkspace) {
  const [name, parent, directory, stream, ...extra] = binding?.split(':') ?? [];
  if (!name || !/^command-[a-zA-Z0-9]{6}$/.test(name) || !parent || !directory || !stream || extra.length ||
      privateDirectory(workspace) !== parent) throw new Error('Missing or invalid verification scratch binding.');
  const path = join(workspace, name);
  if (privateDirectory(path) !== directory) throw new Error('Verification scratch directory was replaced.');
  return { path, stream };
}

function checkStream(stat: BigIntStats, expected: string) {
  if (!stat.isFile() || stat.uid !== BigInt(process.getuid!()) || stat.nlink !== 1n || (stat.mode & 0o7777n) !== 0o600n ||
      stat.size > limit || identity(stat) !== expected) throw new Error('Unsafe observation stream.');
}

function withObservations<T>(binding: string | undefined, workspace: string, flags: number,
  use: (fd: number, size: bigint) => T) {
  const { path, stream } = commandScratch(binding, workspace);
  const file = join(path, observations);
  const fd = openSync(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    checkStream(stat, stream);
    const result = use(fd, stat.size);
    commandScratch(binding, workspace);
    checkStream(lstatSync(file, { bigint: true }), stream);
    return result;
  } finally { closeSync(fd); }
}

export function appendObservation(binding: string | undefined, observation: unknown, workspace = driverWorkspace) {
  const record = JSON.stringify(observation) + '\n';
  withObservations(binding, workspace, constants.O_WRONLY | constants.O_APPEND, (fd, size) => {
    if (size + BigInt(Buffer.byteLength(record)) > limit) throw new Error('Oversized observation stream.');
    appendFileSync(fd, record);
  });
}

export function readObservations(binding: string | undefined, workspace = driverWorkspace) {
  return withObservations(binding, workspace, constants.O_RDONLY, (fd, size) => {
    const buffer = Buffer.alloc(Number(size) + 1); // detect growth without an unbounded read
    let count = 0;
    while (count < buffer.length) {
      const n = readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (BigInt(count) !== size || (count && buffer[count - 1] !== 10)) throw new Error('Incomplete observation stream.');
    return count ? buffer.toString('utf8', 0, count - 1).split('\n').map(line => JSON.parse(line) as unknown) : [];
  });
}
