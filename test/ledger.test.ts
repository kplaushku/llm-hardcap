import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { connect } from '../src/database.ts';
import { type Hold, Ledger } from '../src/ledger.ts';
import { createTenant, findTenant } from '../src/tenants.ts';
import { audit } from './support/audit.ts';
import { freshDatabase } from './support/database.ts';

const { url, pool } = await freshDatabase();
const ledger = new Ledger(pool);
const MINUTE = 60_000;
const ALREADY_EXPIRED = -MINUTE;

let tenants = 0;
async function tenantWithLimit(limit: bigint): Promise<string> {
  tenants += 1;
  const tenant = await findTenant(pool, await createTenant(pool, `tenant-${tenants}`, limit));
  assert.ok(tenant);
  return tenant.id;
}

test('a hold may use the budget to the last micro-dollar, and not one more', async () => {
  const tenant = await tenantWithLimit(100n);
  assert.ok(await ledger.hold(tenant, 'm', 100n, MINUTE));
  assert.equal(await ledger.hold(tenant, 'm', 1n, MINUTE), undefined);
  assert.deepEqual(await audit(pool, tenant), { spent: 0n, held: 100n, open: 1 });
});

test('of 200 holds taken at once, only as many succeed as fit', async () => {
  const tenant = await tenantWithLimit(1000n);
  const holds = await Promise.all(Array.from({ length: 200 }, () => ledger.hold(tenant, 'm', 7n, MINUTE)));
  assert.equal(holds.filter(Boolean).length, 142);
  assert.deepEqual(await audit(pool, tenant), { spent: 0n, held: 994n, open: 142 });
});

test('a hold is settled once, however many callers try at the same time', async () => {
  const tenant = await tenantWithLimit(100n);
  const hold = (await ledger.hold(tenant, 'm', 80n, MINUTE)) as Hold;
  const settled = await Promise.all(Array.from({ length: 20 }, () => ledger.settle(hold, 30n, 'measured')));
  assert.equal(settled.filter(Boolean).length, 1);
  assert.deepEqual(await audit(pool, tenant), { spent: 30n, held: 0n, open: 0 });
});

test('an expired hold is charged in full, and settling it afterwards changes nothing', async () => {
  const tenant = await tenantWithLimit(100n);
  const orphan = (await ledger.hold(tenant, 'm', 60n, ALREADY_EXPIRED)) as Hold;
  await ledger.hold(tenant, 'm', 10n, MINUTE);
  assert.equal(await ledger.expire(), 1);
  assert.equal(await ledger.settle(orphan, 5n, 'measured'), false);
  assert.deepEqual(await audit(pool, tenant), { spent: 60n, held: 10n, open: 1 });
});

test('two gateways sweeping at the same time charge each expired hold once', async () => {
  const ids = await Promise.all([tenantWithLimit(1000n), tenantWithLimit(1000n), tenantWithLimit(1000n)]);
  await Promise.all(
    ids.flatMap((id) => Array.from({ length: 30 }, () => ledger.hold(id, 'm', 10n, ALREADY_EXPIRED))),
  );
  const otherPool = await connect(url);
  try {
    const [here, there] = await Promise.all([ledger.expire(), new Ledger(otherPool).expire()]);
    assert.equal(here + there, 90);
  } finally {
    await otherPool.end();
  }
  for (const id of ids) assert.deepEqual(await audit(pool, id), { spent: 300n, held: 0n, open: 0 });
});

type Step =
  | { do: 'hold'; amount: bigint; ttl: number }
  | { do: 'settle'; which: number; percent: bigint }
  | { do: 'expire' };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    do: fc.constant('hold'),
    amount: fc.bigInt(0n, 400n),
    ttl: fc.constantFrom(MINUTE, ALREADY_EXPIRED),
  }),
  fc.record({ do: fc.constant('settle'), which: fc.nat(), percent: fc.bigInt(0n, 100n) }),
  fc.record({ do: fc.constant('expire') }),
);

test('any sequence of hold, settle and expire keeps the balance equal to a model of it', async () => {
  await fc.assert(
    fc.asyncProperty(fc.bigInt(0n, 1000n), fc.array(step, { maxLength: 30 }), async (limit, steps) => {
      const tenant = await tenantWithLimit(limit);
      const taken: { hold: Hold; ttl: number; open: boolean }[] = [];
      let spent = 0n;
      let held = 0n;
      const close = (entry: (typeof taken)[number], charge: bigint) => {
        entry.open = false;
        held -= entry.hold.amount;
        spent += charge;
      };
      for (const now of steps) {
        if (now.do === 'hold') {
          const hold = await ledger.hold(tenant, 'm', now.amount, now.ttl);
          assert.equal(hold !== undefined, spent + held + now.amount <= limit);
          if (hold) {
            taken.push({ hold, ttl: now.ttl, open: true });
            held += now.amount;
          }
        } else if (now.do === 'settle') {
          const entry = taken[now.which % (taken.length || 1)];
          if (!entry) continue;
          const charge = (entry.hold.amount * now.percent) / 100n;
          assert.equal(await ledger.settle(entry.hold, charge, 'measured'), entry.open);
          if (entry.open) close(entry, charge);
        } else {
          const due = taken.filter((entry) => entry.open && entry.ttl === ALREADY_EXPIRED);
          assert.equal(await ledger.expire(), due.length);
          for (const entry of due) close(entry, entry.hold.amount);
        }
        const open = taken.filter((entry) => entry.open).length;
        assert.deepEqual(await audit(pool, tenant), { spent, held, open });
      }
      await ledger.expire();
    }),
    { numRuns: 60 },
  );
});

test('the same steps taken by several workers at once never pass the limit', async () => {
  const workers = fc.array(fc.array(step, { maxLength: 12 }), { minLength: 2, maxLength: 8 });
  await fc.assert(
    fc.asyncProperty(fc.bigInt(0n, 1000n), workers, async (limit, plans) => {
      const tenant = await tenantWithLimit(limit);
      const taken: Hold[] = [];
      await Promise.all(
        plans.map(async (steps) => {
          for (const now of steps) {
            if (now.do === 'hold') {
              const hold = await ledger.hold(tenant, 'm', now.amount, now.ttl);
              if (hold) taken.push(hold);
            } else if (now.do === 'settle') {
              const hold = taken[now.which % (taken.length || 1)];
              if (hold) await ledger.settle(hold, (hold.amount * now.percent) / 100n, 'measured');
            } else {
              await ledger.expire();
            }
            await audit(pool, tenant);
          }
        }),
      );
      await ledger.expire();
      await audit(pool, tenant);
    }),
    { numRuns: 40 },
  );
});
