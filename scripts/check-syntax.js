/**
 * Syntax-check every JavaScript file in the repository with `node --check`.
 * A lightweight stand-in for a linter that adds no dependencies.
 */
import { execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

const ROOTS = ['apps', 'packages', 'scripts', 'tests'];
const files = [];

async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full);
    else if (entry.name.endsWith('.js')) files.push(full);
  }
}

for (const root of ROOTS) await walk(root).catch(() => {});
let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed++;
    process.stderr.write(`${file}\n${err.stderr}\n`);
  }
}
process.stdout.write(`Checked ${files.length} files, ${failed} with syntax errors.\n`);
process.exit(failed ? 1 : 0);
