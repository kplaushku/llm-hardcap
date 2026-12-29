import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { FakeProvider } from './fake-provider.ts';

export interface GatewayProcess {
  url: string;
  kill(signal: NodeJS.Signals): Promise<{ code: number | null }>;
}

export async function spawnGateway(
  databaseUrl: string,
  provider: Pick<FakeProvider, 'url'>,
  timeLimit = 1,
  script = 'src/main.ts',
): Promise<GatewayProcess> {
  const path = join(mkdtempSync(join(tmpdir(), 'hardcap-')), 'config.json');
  const shipped = JSON.parse(readFileSync('hardcap.json', 'utf8'));
  writeFileSync(path, JSON.stringify({ ...shipped, request_timeout_seconds: timeLimit }));
  const child = spawn(process.execPath, [script], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      HARDCAP_CONFIG: path,
      PORT: '0',
      ANTHROPIC_API_KEY: 'a',
      ANTHROPIC_BASE_URL: provider.url,
      OPENAI_API_KEY: 'o',
      OPENAI_BASE_URL: provider.url,
    },
  });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const port = await new Promise<number>((resolve, reject) => {
    exited.then(([code]) => reject(new Error(`the gateway exited with code ${code} before it listened`)), reject);
    lines.on('line', (line) => {
      const { message, address } = JSON.parse(line);
      if (message === 'listening') resolve(address.port);
    });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    async kill(signal) {
      child.kill(signal);
      const [code] = await exited;
      return { code };
    },
  };
}
