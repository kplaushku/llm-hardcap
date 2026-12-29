import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig, type Model } from '../src/config.ts';
import { cost } from '../src/pricing.ts';
import { audit } from './support/audit.ts';
import { freshDatabase } from './support/database.ts';
import { startFakeProvider } from './support/fake-provider.ts';
import { newTenant, send, type TestTenant } from './support/gateway.ts';
import { spawnGateway } from './support/process.ts';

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

async function untilNothingIsHeld(tenant: TestTenant) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const balance = await audit(pool, tenant.id);
    if (balance.open === 0) return balance;
    await sleep(100);
  }
  throw new Error('holds were still open after ten seconds');
}

test('killed in the middle of 20 streams: every hold survives, and is charged after a restart', async () => {
  provider.script = { prompt: 100, output: 100, pace: 10 };
  const tenant = await newTenant(pool, '1');
  const gateway = await spawnGateway(databaseUrl, provider);
  const readers = await Promise.all(
    Array.from({ length: 20 }, async () => {
      const response = await send(`${gateway.url}/v1/messages`, tenant, { ...request, stream: true });
      const reader = response.body?.getReader();
      await reader?.read();
      return reader;
    }),
  );
  await gateway.kill('SIGKILL');

  const orphaned = await audit(pool, tenant.id);
  assert.deepEqual([orphaned.open, orphaned.spent], [20, 0n]);
  await assert.rejects(async () => {
    while (!(await readers[0]?.read())?.done);
  });

  const restarted = await spawnGateway(databaseUrl, provider);
  const balance = await untilNothingIsHeld(tenant);
  assert.equal(balance.spent, orphaned.held);
  assert.ok(billed() > 0n && billed() <= balance.spent, `billed ${billed()}, charged ${balance.spent}`);
  await restarted.kill('SIGTERM');
});

test('killed again and again under load: the charges cover the invoice, and the limit holds', async () => {
  provider.script = { output: 30, pace: 1 };
  const tenant = await newTenant(pool, '0.25');
  let refused = 0;
  for (const lifetime of [60, 140, 230, 310, 420]) {
    const gateway = await spawnGateway(databaseUrl, provider);
    let running = true;
    const client = async (stream: boolean) => {
      while (running) {
        const response = await send(`${gateway.url}/v1/messages`, tenant, { ...request, stream }).catch(
          () => undefined,
        );
        if (response && response.status !== 200) refused += 1;
        await response?.text().catch(() => undefined);
      }
    };
    const clients = Array.from({ length: 20 }, (_, i) => client(i % 2 === 0));
    await sleep(lifetime);
    await gateway.kill('SIGKILL');
    running = false;
    await Promise.all(clients);
    await audit(pool, tenant.id);
  }
  const last = await spawnGateway(databaseUrl, provider);
  const { spent } = await untilNothingIsHeld(tenant);
  await last.kill('SIGTERM');

  const { rows } = await pool.query(
    'SELECT basis, count(*)::int AS calls FROM holds WHERE tenant_id = $1 GROUP BY basis',
    [tenant.id],
  );
  const calls = Object.fromEntries(rows.map((row) => [row.basis, row.calls]));
  assert.ok(calls.measured > 0 && calls.expired > 0, `both kinds must occur: ${JSON.stringify(calls)}`);
  assert.ok(refused > 0, 'the load must reach the limit');
  assert.ok(billed() <= spent, `billed ${billed()}, charged ${spent}`);
  assert.ok(spent <= 250_000n);
});

test('told to stop: streams in flight end normally and are settled', async () => {
  provider.script = { prompt: 100, output: 50, pace: 10 };
  const tenant = await newTenant(pool, '1');
  const gateway = await spawnGateway(databaseUrl, provider, 60);
  const response = await send(`${gateway.url}/v1/messages`, tenant, { ...request, stream: true });
  const stopped = gateway.kill('SIGTERM');
  assert.match(await response.text(), /message_stop/);
  assert.equal((await stopped).code, 0);
  assert.deepEqual(await audit(pool, tenant.id), { spent: billed(), held: 0n, open: 0 });
});
