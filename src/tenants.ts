import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { Balance } from './ledger.ts';
import type { Micros } from './money.ts';

export interface Tenant {
  id: string;
  name: string;
}

// 256 random bits, a fast hash is enough
const newKey = () => `hc_${randomBytes(32).toString('base64url')}`;
const sha256 = (key: string) => createHash('sha256').update(key).digest();

/** The key is returned once and stored as a hash. */
export async function createTenant(pool: Pool, name: string, limit: Micros): Promise<string> {
  if (!/^[\w.-]{1,64}$/.test(name)) {
    throw new Error(
      `"${name}" cannot name a tenant: use up to 64 letters, digits, dots, dashes and underscores`,
    );
  }
  const key = newKey();
  const { rowCount } = await pool.query(
    'INSERT INTO tenants (name, key_sha256, limit_micros) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING',
    [name, sha256(key), limit],
  );
  if (rowCount === 0) throw new Error(`tenant "${name}" already exists`);
  return key;
}

export async function rotateKey(pool: Pool, name: string): Promise<string> {
  const key = newKey();
  await update(pool, name, 'UPDATE tenants SET key_sha256 = $2 WHERE name = $1', sha256(key));
  return key;
}

export async function setLimit(pool: Pool, name: string, limit: Micros): Promise<void> {
  await update(pool, name, 'UPDATE tenants SET limit_micros = $2 WHERE name = $1', limit);
}

async function update(pool: Pool, name: string, sql: string, value: Buffer | Micros): Promise<void> {
  const { rowCount } = await pool.query(sql, [name, value]);
  if (rowCount === 0) throw new Error(`there is no tenant "${name}"`);
}

export async function findTenant(pool: Pool, key: string): Promise<Tenant | undefined> {
  const { rows } = await pool.query<Tenant>('SELECT id, name FROM tenants WHERE key_sha256 = $1', [
    sha256(key),
  ]);
  return rows[0];
}

export async function listTenants(pool: Pool): Promise<(Balance & { name: string })[]> {
  const { rows } = await pool.query<{
    name: string;
    limit_micros: string;
    spent_micros: string;
    held_micros: string;
  }>('SELECT name, limit_micros, spent_micros, held_micros FROM tenants ORDER BY name');
  return rows.map((row) => ({
    name: row.name,
    limit: BigInt(row.limit_micros),
    spent: BigInt(row.spent_micros),
    held: BigInt(row.held_micros),
  }));
}
