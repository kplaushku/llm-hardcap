// Usage: npm run bench
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpus } from 'node:os';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from '../src/database.ts';
import { type Hold, Ledger } from '../src/ledger.ts';
import { formatUsd } from '../src/money.ts';
import { createTenant, findTenant } from '../src/tenants.ts';
import { spawnGateway } from '../test/support/process.ts';

const LIMIT = 500_000n;
const CLIENTS = 200;
const MODEL = 'claude-opus-5-6';
const databaseUrl = process.env.DATABASE_URL ?? '';
const pool = await connect(databaseUrl);
const ledger = new Ledger(pool);

async function startProvider(script: object): Promise<{ url: string; stop: () => void }> {
  const child = spawn(process.execPath, ['test/support/fake-provider.ts'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PORT: '0', SCRIPT: JSON.stringify(script) },
  });
  const [line] = await once(createInterface({ input: child.stdout }), 'line');
  return { url: line.split(' ').at(-1), stop: () => child.kill() };
}

let tenants = 0;
async function newTenant(limit: bigint): Promise<{ id: string; key: string }> {
  tenants += 1;
  const key = await createTenant(pool, `bench-${process.pid}-${tenants}`, limit);
  return { id: (await findTenant(pool, key))?.id ?? '', key };
}

async function post(url: string, key: string, body: object): Promise<Response> {
  const response = await fetch(`${url}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': key },
    body: JSON.stringify(body),
  });
  await response.arrayBuffer();
  return response;
}

function printTable(rows: Record<string, string | number>[]): void {
  const columns = Object.keys(rows[0] ?? {});
  const lines = [columns, columns.map((_, i) => (i === 0 ? '---' : '---:')), ...rows.map((row) => Object.values(row))];
  console.log(`${lines.map((cells) => `| ${cells.join(' | ')} |`).join('\n')}\n`);
}

async function spendBudget(name: string, script: string, provider: { url: string }, maxTokens: number) {
  const gateway = await spawnGateway(databaseUrl, provider, script);
  const { id, key } = await newTenant(LIMIT);
  const messages = [{ role: 'user', content: 'lorem ipsum '.repeat(160) }];
  let served = 0;
  let atFirstRefusal: bigint | undefined;
  const start = performance.now();
  const client = async () => {
    for (;;) {
      const response = await post(gateway.url, key, { model: MODEL, max_tokens: maxTokens, messages });
      if (response.status === 200) {
        served += 1;
        continue;
      }
      atFirstRefusal ??= LIMIT - (await ledger.balance(id)).spent;
      if (response.status !== 429) return;
      await sleep(1000 * Number(response.headers.get('retry-after')));
    }
  };
  await Promise.all(Array.from({ length: CLIENTS }, client));
  const seconds = (performance.now() - start) / 1000;
  const { spent } = await ledger.balance(id);
  await gateway.kill('SIGKILL');
  const share = (part: bigint) => `${(Math.max(0, Number(part)) / Number(LIMIT / 100n)).toFixed(1)}%`;
  return {
    '': name,
    'requests served': served,
    spent: formatUsd(spent),
    'over the limit': share(spent - LIMIT),
    'unspent at the first refusal': share(atFirstRefusal ?? 0n),
    'unspent at the end': share(LIMIT - spent),
    seconds: seconds.toFixed(1),
  };
}

async function latencies(url: string, keys: string[], clients: number, requests: number): Promise<number[]> {
  const body = { model: MODEL, max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] };
  const samples: number[] = [];
  let left = requests + 20 * clients;
  const client = async (key: string) => {
    while (left-- > 0) {
      const start = performance.now();
      const { status } = await post(url, key, body);
      samples.push(performance.now() - start);
      if (status !== 200) throw new Error(`unexpected status ${status}`);
    }
  };
  await Promise.all(Array.from({ length: clients }, (_, i) => client(keys[i % keys.length] ?? '')));
  return samples.slice(-requests).sort((a, b) => a - b);
}

async function addedLatency(name: string, direct: string, gateway: string, keys: string[], clients: number) {
  const [without, through] = [
    await latencies(direct, keys, clients, 2000),
    await latencies(gateway, keys, clients, 2000),
  ];
  const at = (samples: number[], share: number) => samples[Math.floor(samples.length * share)] ?? 0;
  const pair = (share: number) => [at(without, share), at(through, share)] as const;
  const [[a50, b50], [a99, b99]] = [pair(0.5), pair(0.99)];
  return {
    '': name,
    'direct p50': a50.toFixed(1),
    'direct p99': a99.toFixed(1),
    'gateway p50': b50.toFixed(1),
    'gateway p99': b99.toFixed(1),
    'added p50': (b50 - a50).toFixed(1),
    'added p99': (b99 - a99).toFixed(1),
  };
}

async function ledgerRate(tenantCount: number): Promise<number> {
  const SECONDS = 4;
  const ids = await Promise.all(Array.from({ length: tenantCount }, async () => (await newTenant(10n ** 12n)).id));
  const end = performance.now() + SECONDS * 1000;
  let pairs = 0;
  const worker = async (id: string) => {
    while (performance.now() < end) {
      const hold = (await ledger.hold(id, MODEL, 10n, 60_000)) as Hold;
      await ledger.settle(hold, 5n, 'measured');
      pairs += 1;
    }
  };
  await Promise.all(Array.from({ length: 50 }, (_, i) => worker(ids[i % ids.length] ?? '')));
  return Math.round(pairs / SECONDS);
}

const { rows } = await pool.query("SELECT split_part(version(), ' on ', 1) AS version");
console.log(`${cpus()[0]?.model}, Node ${process.version}, ${rows[0].version}\n`);

console.log(`${CLIENTS} clients share a budget of ${formatUsd(LIMIT)} dollars. ${MODEL} answers after 500 ms,`);
console.log('with 500 tokens in and 250 out, so that a request costs 0.007000 dollars.\n');
const slow = await startProvider({ prompt: 500, output: 250, delay: 500 });
printTable([
  await spendBudget('check, then charge', 'bench/check-then-charge.ts', slow, 1000),
  await spendBudget('hold, max_tokens 1000', 'src/main.ts', slow, 1000),
  await spendBudget('hold, max_tokens 300', 'src/main.ts', slow, 300),
]);
slow.stop();

console.log('Milliseconds for a request whose provider answers at once.\n');
const instant = await startProvider({ prompt: 50, output: 20 });
const gateway = await spawnGateway(databaseUrl, instant);
const keys = await Promise.all(Array.from({ length: 20 }, async () => (await newTenant(10n ** 12n)).key));
printTable([
  await addedLatency('1 client', instant.url, gateway.url, keys.slice(0, 1), 1),
  await addedLatency('20 clients, a tenant each', instant.url, gateway.url, keys, 20),
  await addedLatency('20 clients, one tenant', instant.url, gateway.url, keys.slice(0, 1), 20),
]);
await gateway.kill('SIGKILL');
instant.stop();

console.log('Holds taken and settled per second by 50 workers, without HTTP.\n');
printTable([{ 'one tenant': await ledgerRate(1), '50 tenants': await ledgerRate(50) }]);
await pool.end();
