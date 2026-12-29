import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after } from 'node:test';
import type { Pool } from 'pg';
import { loadConfig } from '../../src/config.ts';
import { Ledger } from '../../src/ledger.ts';
import { parseUsd } from '../../src/money.ts';
import { createGateway } from '../../src/server.ts';
import { createTenant, findTenant } from '../../src/tenants.ts';
import { freshDatabase } from './database.ts';
import { type FakeProvider, startFakeProvider } from './fake-provider.ts';

export const PROVIDER_KEY = 'sk-provider-0123456789';

export interface TestTenant {
  id: string;
  key: string;
}

export async function startGateway() {
  const { pool } = await freshDatabase();
  const [anthropic, openai] = [await startFakeProvider(), await startFakeProvider()];
  after(() => Promise.all([anthropic.close(), openai.close()]));
  const config = loadConfig('hardcap.json', {
    ANTHROPIC_API_KEY: PROVIDER_KEY,
    OPENAI_API_KEY: PROVIDER_KEY,
    ANTHROPIC_BASE_URL: anthropic.url,
    OPENAI_BASE_URL: openai.url,
  });
  const log: Record<string, unknown>[] = [];
  const listen = async (ledger: Ledger, database = pool): Promise<string> => {
    const server = createGateway({
      config,
      pool: database,
      ledger,
      log: (entry) => log.push(entry as Record<string, unknown>),
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    after(() => {
      server.close();
      server.closeAllConnections();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  return { url: await listen(new Ledger(pool)), listen, pool, config, log, anthropic, openai };
}

let tenants = 0;
export async function newTenant(pool: Pool, dollars: string): Promise<TestTenant> {
  tenants += 1;
  const key = await createTenant(pool, `tenant-${tenants}`, parseUsd(dollars));
  const tenant = await findTenant(pool, key);
  return { id: tenant?.id ?? '', key };
}

export function send(url: string, tenant: TestTenant, body: object, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'x-api-key': tenant.key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...init,
  });
}

export async function direct(provider: FakeProvider, path: string, body: object): Promise<Buffer> {
  const response = await fetch(provider.url + path, { method: 'POST', body: JSON.stringify(body) });
  provider.received.pop();
  return Buffer.from(await response.arrayBuffer());
}
