import { spawn, type ChildProcess } from 'child_process';
import { resolve } from 'path';
import { rm } from 'fs/promises';

export interface WranglerHandle {
  process: ChildProcess;
  baseUrl: string;
  port: number;
  stop: () => Promise<void>;
}

export async function startWrangler(port = 8787): Promise<WranglerHandle> {
  const cwd = resolve(import.meta.dirname, '../..');
  const resetPath = resolve(import.meta.dirname, 'reset.sql');
  const migrationsDir = resolve(cwd, 'migrations');

  // Deterministic schema: wipe local D1 state, then apply real migration
  // files so wire tests never drift from prod schema.
  const d1StateDir = resolve(cwd, '.wrangler/state/v3/d1');
  try {
    await rm(d1StateDir, { recursive: true, force: true });
  } catch {}

  const migrationFiles = ['0001_init.sql', '0002_lobby_ready_and_profile_fields.sql'];
  for (const file of migrationFiles) {
    await execAsync(`npx wrangler d1 execute kaboo-db --local --file="${resolve(migrationsDir, file)}"`, cwd);
  }
  await execAsync(`npx wrangler d1 execute kaboo-db --local --file="${resetPath}"`, cwd);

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
