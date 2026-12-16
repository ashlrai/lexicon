import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// site/serve.mjs is the `npm run dev:site` static server for site/dist.
const serveScript = fileURLToPath(new URL('../site/serve.mjs', import.meta.url));
let child: ChildProcess | undefined;

afterEach(async () => {
  const proc = child;
  child = undefined;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill();
  });
});

async function startServer(): Promise<number> {
  // Ask the OS for an ephemeral port inside the server itself (PORT=0) rather
  // than probing and releasing a port first, which races parallel test runs.
  const proc = spawn(process.execPath, [serveScript], {
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child = proc;
  return await new Promise<number>((resolve, reject) => {
    let out = '';
    let err = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString();
    });
    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const match = /serving .* at http:\/\/localhost:(\d+)/.exec(out);
      if (match) resolve(Number(match[1]));
    });
    proc.once('error', reject);
    proc.once('exit', (code) => reject(new Error(`site/serve.mjs exited ${code} before listening: ${err}`)));
  });
}

describe('site dev server', () => {
  it('answers a malformed percent escape with 400 and keeps serving', async () => {
    const port = await startServer();
    const bad = await fetch(`http://127.0.0.1:${port}/%E0`);
    expect(bad.status).toBe(400);
    const next = await fetch(`http://127.0.0.1:${port}/no-such-file.txt`);
    expect(next.status).toBe(404);
  });
});
