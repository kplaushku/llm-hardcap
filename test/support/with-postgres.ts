import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('usage: node test/support/with-postgres.ts <command> [args]');

const docker = (...argv: string[]) => execFileSync('docker', argv, { encoding: 'utf8' }).trim();

async function run(databaseUrl: string): Promise<number> {
  const child = spawn(command as string, args, {
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: databaseUrl },
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {});
  const [code] = await once(child, 'exit');
  return code ?? 1;
}

async function ready(databaseUrl: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 1000 });
    try {
      await client.connect();
      return await client.end();
    } catch (error) {
      if (attempt === 60) throw new Error('Postgres did not start within 30 seconds', { cause: error });
      await sleep(500);
    }
  }
}

if (process.env.DATABASE_URL) {
  process.exitCode = await run(process.env.DATABASE_URL);
} else {
  const image = process.env.POSTGRES_IMAGE ?? 'postgres:18-alpine';
  const container = `llm-hardcap-test-${process.pid}`;
  docker(
    'run',
    '--detach',
    '--rm',
    '--name',
    container,
    '--env',
    'POSTGRES_PASSWORD=test',
    '--publish',
    '127.0.0.1::5432',
    image,
  );
  try {
    const port = docker('port', container, '5432/tcp').split(':').at(-1);
    const databaseUrl = `postgres://postgres:test@127.0.0.1:${port}/postgres`;
    await ready(databaseUrl);
    process.exitCode = await run(databaseUrl);
  } finally {
    docker('rm', '--force', container);
  }
}
