import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { policies } from '../../src/tirion/changes.ts';
import { git } from '../../src/tirion/git.ts';

const project = fileURLToPath(new URL('../../', import.meta.url));
const [writer, regression] = policies.repair;
type Revision = 'faulty' | 'healthy' | 'current';

// Use the code under test, including uncommitted modules. Never clone private
// state, a candidate, or a developer's Git configuration into a test repository.
function copySources(source: string, root: string, variant: Revision) {
  function copy(path: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(source, path), join(root, path));
  }
  for (const path of ['.gitignore', '.github/workflows/ci.yml', 'package.json', 'package-lock.json', 'README.md']) copy(path);
  for (const folder of ['src', 'sample', 'scripts', 'tests']) {
    for (const entry of readdirSync(join(source, folder), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      const path = relative(source, join(entry.parentPath, entry.name));
      if (variant !== 'current' && (path === writer || path === regression)) continue;
      copy(path);
    }
  }
  if (variant !== 'current') {
    const template = readFileSync(join(source, `tests/fixtures/repair-${variant}.ts`), 'utf8');
    // The installed module is one directory closer to src than its fixture.
    writeFileSync(join(root, writer), template.replaceAll("'../../src/", "'../src/"), { flag: 'wx' });
  }
  if (variant === 'healthy') {
    mkdirSync(dirname(join(root, regression)), { recursive: true });
    copyFileSync(join(source, 'tests/fixtures/repair-retry.ts'), join(root, regression));
  }
}

export function fixtureCheckout(variant: Revision, source = project) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aftershock-repair-')));
  try {
    copySources(source, root, variant);
    git(root, 'init', '--template=', '--initial-branch=fixture');
    git(root, 'add', '--all');
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', `Synthetic ${variant} revision`);
    // Only the test application needs the installed SDK. It is never tracked
    // or copied into the repair worktree, which is built from Git objects.
    mkdirSync(join(root, 'node_modules'));
    const sdk = join('node_modules', '@future-agi');
    symlinkSync(realpathSync(join(source, sdk)), join(root, sdk), 'dir');
    mkdirSync(join(root, 'runs'));
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

// chdir alone cannot relocate import.meta.url. Load the actual campaign,
// worker launcher, source checks and repair graph from the same Git revision.
export async function application(root: string): Promise<typeof import('./repair-application.ts')> {
  const prefix = pathToFileURL(join(root, 'src') + sep).href;
  // V8 otherwise reports disposable paths outside the project's coverage globs.
  // Attribute only byte-identical src modules, never a writer or a test. This
  // debug label does not redirect imports, import.meta.url, or any file access.
  const hook = registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.startsWith(prefix) || !url.endsWith('.ts')) return module;
    const original = new URL(url.slice(prefix.length), new URL('../../src/', import.meta.url));
    if (module.source == null) throw new Error('Missing fixture module');
    const source = typeof module.source === 'string' ? Buffer.from(module.source) : Buffer.from(module.source as Uint8Array);
    if (!source.equals(readFileSync(original))) throw new Error('Fixture application differs from the source under test');
    return { format: 'module', source: stripTypeScriptTypes(source.toString('utf8'), { mode: 'strip', sourceUrl: original.href }) };
  } });
  try {
    return await import(pathToFileURL(join(root, 'tests/fixtures/repair-application.ts')).href);
  } finally {
    hook.deregister();
  }
}
