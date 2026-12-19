import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

const user = userInfo();
const local = join(user.homedir, '.local', 'bin', 'tirion');
const trusted = [local, '/usr/local/bin/tirion', '/usr/bin/tirion'];
export const gitPath = '/usr/bin/git';
export const safePath = '/usr/bin:/bin';

export class ExecutableError extends Error {
  constructor(code: 'missing' | 'unsafe') {
    super(code);
  }
}

// Check each component, including the parents of a user installation. A path
// through a symlink or a writable shared directory is not a trusted location.
export function validateExecutable(path: string, locations: readonly string[]) {
  if (!isAbsolute(path) || !locations.includes(path)) throw new ExecutableError('unsafe');
  try {
    for (let current = path; current !== '/'; current = dirname(current)) {
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat) throw new ExecutableError('missing');
      const kind = current === path ? stat.isFile() : stat.isDirectory();
      if (!kind || (stat.uid !== user.uid && stat.uid !== 0) || (stat.mode & 0o6022)) {
        throw new ExecutableError('unsafe');
      }
    }
    if (realpathSync(path) !== path) throw new ExecutableError('unsafe');
    accessSync(path, constants.X_OK);
    return path;
  } catch (error) {
    if (error instanceof ExecutableError) throw error;
    throw new ExecutableError('unsafe');
  }
}

export function tirionPath(configured = process.env.AFTERSHOCK_TIRION_PATH ?? local) {
  return validateExecutable(configured, trusted);
}

export function tirionEnvironment() {
  // Use Tirion's normal user sign-in, not ambient provider keys or config overrides.
  return { HOME: user.homedir, PATH: safePath, LANG: 'en_US.UTF-8' };
}
