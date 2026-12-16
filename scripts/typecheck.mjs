#!/usr/bin/env node
/**
 * Runs the package, extension and site TypeScript checks in parallel.
 * Spawns tsc's Node entry directly so it works identically on POSIX and Windows.
 */
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const projects = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : ['tsconfig.json', 'extension/tsconfig.json', 'site/tsconfig.json'];

function check(project) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [tsc, '-p', project, '--noEmit'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', rejectRun);
    child.once('close', (code) => resolveRun({ project, code: code ?? 1, stdout, stderr }));
  });
}

const results = await Promise.all(projects.map(check));
let failed = false;
for (const { code, stdout, stderr } of results) {
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  if (code !== 0) failed = true;
}
if (failed) process.exit(1);
