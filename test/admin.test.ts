import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { findTenant } from '../src/tenants.ts';
import { freshDatabase } from './support/database.ts';

const { url, pool } = await freshDatabase();

function admin(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['src/admin.ts', ...args], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: url },
  });
  return { status, stdout: stdout.trim(), stderr: stderr.trim() };
}

test('create prints a key that identifies the tenant, and stores only its hash', async () => {
  const { stdout: key } = admin('create', 'acme', '12.50');
  assert.equal((await findTenant(pool, key))?.name, 'acme');
  const { rows } = await pool.query("SELECT to_jsonb(tenants)::text AS row FROM tenants WHERE name = 'acme'");
  assert.ok(!rows[0].row.includes(key));
  assert.match(rows[0].row, /"limit_micros": 12500000/);
});

test('rotate-key makes the old key useless', async () => {
  const { stdout: old } = admin('create', 'leaky', '1');
  const { stdout: replacement } = admin('rotate-key', 'leaky');
  assert.equal(await findTenant(pool, old), undefined);
  assert.equal((await findTenant(pool, replacement))?.name, 'leaky');
});

test('set-limit changes the limit that list shows', () => {
  assert.equal(admin('set-limit', 'acme', '20').stdout, 'acme may now spend 20.000000 dollars in total');
  assert.match(admin('list').stdout, /^acme +20\.000000 +0\.000000 +0\.000000$/m);
});

test('mistakes are explained, and fail', () => {
  assert.deepEqual(admin('create', 'acme', '1'), {
    status: 1,
    stdout: '',
    stderr: 'tenant "acme" already exists',
  });
  assert.match(admin('create', 'a b', '1').stderr, /cannot name a tenant/);
  assert.match(admin('create', 'other', '1,5').stderr, /is not an amount in dollars/);
  assert.match(admin('set-limit', 'nobody', '1').stderr, /there is no tenant "nobody"/);
  assert.match(admin('create', 'other').stderr, /^usage:/);
  assert.match(admin('list', 'acme').stderr, /^usage:/);
});
