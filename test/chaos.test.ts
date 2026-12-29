import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { after, afterEach, test } from 'node:test';
import { loadConfig, type Model } from '../src/config.ts';
import { cost } from '../src/pricing.ts';
import { audit } from './support/audit.ts';
import { freshDatabase } from './support/database.ts';
import { startFakeProvider } from './support/fake-provider.ts';
import { newTenant, send } from './support/gateway.ts';
import { spawnGateway } from './support/process.ts';
import { until } from './support/until.ts';

const { url: databaseUrl, pool } = await freshDatabase();
const provider = await startFakeProvider();
after(() => provider.close());
afterEach(() => {
  provider.received.length = 0;
});

const { prices } = loadConfig('hardcap.json', { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o' }).models.get(
  'claude-opus-5-6',
) as Model;
const request = { model: 'claude-opus-5-6', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] };

const billed = () =>
  provider.received.reduce((sum, { billed: { prompt, output } }) => {
    return sum + cost(prices, { input: prompt, cache_read: 0, cache_write: 0, cache_write_long: 0, output });
  }, 0n);

function ask(url: string, key: string, body: object): Promise<number | undefined> {
  return new Promise((resolve) => {
    const call = http.request(`${url}/v1/messages`, { method: 'POST', headers: { 'x-api-key': key } }, (response) => {
      response
        .on('error', () => {})
        .on('close', () => resolve(response.statusCode))
        .resume();
    });
    call.on('error', () => resolve(undefined)).end(JSON.stringify(body));
  });
}

function accepts(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(Number(new URL(url).port), '127.0.0.1');
    socket
      .on('error', () => resolve(false))
      .on('connect', () => {
        socket.destroy();
        resolve(true);
      });
  });
}

const expireHolds = () =>
  pool.query("UPDATE holds SET expires_at = now() - interval '1 minute' WHERE charged_micros IS NULL");

test('killed in the middle of 20 streams: every hold survives, and is charged after a restart', async () => {
  provider.script = { prompt: 100, output: 100, gate: new Promise(() => {}), gateAt: 10 };
  const tenant = await newTenant(pool, '1');
  const gateway = await spawnGateway(databaseUrl, provider);
  const streams = await Promise.all(
    Array.from({ length: 20 }, async () => {
      const response = await send(`${gateway.url}/v1/messages`, tenant, { ...request, stream: true });
      const reader = response.body?.getReader();
      await reader?.read();
      return reader;
    }),
  );
  await gateway.kill('SIGKILL');

  await assert.rejects(async () => {
    while (!(await streams[0]?.read())?.done);
  });
  const orphaned = await audit(pool, tenant.id);
  assert.deepEqual([orphaned.open, orphaned.spent], [20, 0n]);

  await expireHolds();
  const restarted = await spawnGateway(databaseUrl, provider);
  assert.deepEqual(await audit(pool, tenant.id), { spent: orphaned.held, held: 0n, open: 0 });
  assert.ok(billed() > 0n && billed() <= orphaned.held, `billed ${billed()}, charged ${orphaned.held}`);
  await restarted.kill('SIGKILL');
});

test('killed again and again under load: the charges cover the invoice, and the limit holds', async () => {
  provider.script = { output: 30, pace: 1 };
  const tenant = await newTenant(pool, '0.25');
  let refused = 0;
  for (const requests of [1, 15, 40, 40, 40]) {
    const gateway = await spawnGateway(databaseUrl, provider);
    const [receivedBefore, refusedBefore] = [provider.received.length, refused];
    let running = true;
    const client = async (stream: boolean) => {
      while (running) {
        const status = await ask(gateway.url, tenant.key, { ...request, stream });
        if (status === 402 || status === 429) refused += 1;
      }
    };
    const clients = Array.from({ length: 20 }, (_, i) => client(i % 2 === 0));
    try {
      await until(() => provider.received.length >= receivedBefore + requests || refused > refusedBefore);
    } finally {
      running = false;
      await gateway.kill('SIGKILL');
    }
    await Promise.all(clients);
    await audit(pool, tenant.id);
  }
  const last = await spawnGateway(databaseUrl, provider);
  await until(async () => {
    await expireHolds();
    return (await audit(pool, tenant.id)).open === 0;
  });
  await last.kill('SIGKILL');

  const { spent } = await audit(pool, tenant.id);
  assert.ok(billed() <= spent && spent <= 250_000n, `billed ${billed()}, charged ${spent}`);
  const { rows } = await pool.query('SELECT DISTINCT basis FROM holds WHERE tenant_id = $1 ORDER BY basis', [
    tenant.id,
  ]);
  assert.deepEqual(
    rows.map((row) => row.basis),
    ['expired', 'measured'],
  );
  assert.ok(refused > 0, 'the load must reach the limit');
});

test('told to stop: a stream in flight ends normally and is settled', async () => {
  const gate = Promise.withResolvers<void>();
  provider.script = { prompt: 100, output: 50, gate: gate.promise, gateAt: 10 };
  const tenant = await newTenant(pool, '1');
  const gateway = await spawnGateway(databaseUrl, provider);
  const response = await send(`${gateway.url}/v1/messages`, tenant, { ...request, stream: true });
  const stopped = gateway.kill('SIGTERM');
  await until(async () => !(await accepts(gateway.url)));
  gate.resolve();
  assert.match(await response.text(), /message_stop/);
  assert.equal((await stopped).code, 0);
  assert.deepEqual(await audit(pool, tenant.id), { spent: billed(), held: 0n, open: 0 });
});
