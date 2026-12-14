import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { banner, compileOptions, isRuntimeSource } from './build-server.mts';

const root = fileURLToPath(new URL('../', import.meta.url));
const baselinePath = 'scripts/legacy-js.txt';

function stat(path: string) {
  try {
    return lstatSync(join(root, path), { throwIfNoEntry: false });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function check() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--base')) throw new Error('Usage: check-js-migration.mts [--base <git-ref>]');
  const ref = args[1] ?? 'HEAD';
  const revision = spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { cwd: root, encoding: 'utf8' });
  if (revision.status !== 0 && (args.length || revision.status !== 1)) throw new Error('Cannot resolve migration baseline revision');
  const paths = new Set(execFileSync('git', [
    'ls-files', '--cached', '--others', '--exclude-standard', '-z',
  ], { cwd: root, encoding: 'utf8' }).split('\0'));
  const legacy = new Set(readFileSync(join(root, baselinePath), 'utf8').split(/\r?\n/).filter(Boolean));
  const commit = revision.stdout.trim();
  const git = (...argv: string[]) => execFileSync('git', argv, { cwd: root, encoding: 'utf8' });
  if (commit && git('ls-tree', '--name-only', commit, '--', baselinePath).trim()) {
    const previous = new Set(git('show', `${commit}:${baselinePath}`).split(/\r?\n/).filter(Boolean));
    const expanded = [...legacy].filter(path => !previous.has(path));
    if (expanded.length) throw new Error(`Legacy inventory cannot grow:\n  ${expanded.join('\n  ')}`);
  }
  const handwritten = new Set<string>();
  for (const source of paths) {
    if (!isRuntimeSource(source)) continue;
    if (!stat(source)?.isFile()) continue;
    const output = source.replace(/\.mts$/, '.mjs');
    if (!paths.has(output) || !stat(output)?.isFile()) throw new Error(`Missing ${output}; run npm run build:server`);
  }

  for (const path of paths) {
    if (!/\.(?:js|jsx|mjs|cjs)$/i.test(path) || path === 'ui/client.js') continue;
    const entry = stat(path);
    if (!entry || (!entry.isFile() && !entry.isSymbolicLink())) continue;

    // Only exact build:server inputs may exempt their corresponding module from the inventory.
    if (entry.isFile() && path.endsWith('.mjs')) {
      const source = path.replace(/\.mjs$/, '.mts');
      if (isRuntimeSource(source) && paths.has(source) && stat(source)?.isFile()) {
        const actual = readFileSync(join(root, path), 'utf8');
        if (actual.startsWith(banner)) {
          const { outputFiles: [compiled] } = buildSync({ ...compileOptions(source), absWorkingDir: root, entryPoints: [source], write: false });
          if (actual.replaceAll('\r\n', '\n') !== compiled.text) throw new Error(`Generated output differs: ${path}; run npm run build:server`);
          continue;
        }
      }
    }
    handwritten.add(path);
  }

  const added = [...handwritten].filter((path) => !legacy.has(path)).sort();
  const stale = [...legacy].filter((path) => !handwritten.has(path)).sort();
  if (added.length || stale.length) {
    if (added.length) console.error('New handwritten JavaScript (use TypeScript):\n  ' + added.join('\n  '));
    if (stale.length) console.error(`Stale legacy entries (remove from ${baselinePath}):\n  ` + stale.join('\n  '));
    return 1;
  }
  console.log(`JS migration check passed: ${handwritten.size} legacy JavaScript files.`);
  return 0;
}

try {
  process.exitCode = check();
} catch (error) {
  console.error(`JS migration check could not run: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
