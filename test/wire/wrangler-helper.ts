import { spawn, type ChildProcess } from 'child_process';
import { resolve } from 'path';

export interface WranglerHandle {
  process: ChildProcess;
  baseUrl: string;
  port: number;
  stop: () => Promise<void>;
}

export async function startWrangler(port = 8787): Promise<WranglerHandle> {
  const cwd = resolve(import.meta.dirname, '../..');
  const schemaPath = resolve(import.meta.dirname, 'schema.sql');

  await execAsync(`npx wrangler d1 execute kaboo-db --local --file="${schemaPath}"`, cwd);

  const proc = spawn('npx', ['wrangler', 'dev', '--port', String(port)], {
    cwd,
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FORCE_COLOR: '0' },
  });

  const baseUrl = `http://localhost:${port}`;

  await waitForHealth(baseUrl, 30_000);

  return {
    process: proc,
    baseUrl,
    port,
    stop: () => killProcess(proc),
  };
}

async function waitForHealth(baseUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: Error | undefined;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch (e) {
      lastError = e as Error;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  throw new Error(`Wrangler did not become healthy within ${timeoutMs}ms: ${lastError?.message}`);
}

function execAsync(cmd: string, cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, { cwd, shell: true, stdio: 'inherit' });
    proc.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command failed with exit code ${code}: ${cmd}`));
    });
    proc.on('error', reject);
  });
}

function killProcess(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null) {
      resolve();
      return;
    }

    proc.on('exit', () => resolve());

    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
    }

    setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      resolve();
    }, 3000);
  });
}
