import assert from 'node:assert/strict';
import type { Pool } from 'pg';

export async function audit(
  pool: Pool,
  tenantId: string,
): Promise<{ spent: bigint; held: bigint; open: number }> {
  const { rows } = await pool.query(
    `SELECT t.limit_micros, t.spent_micros, t.held_micros,
            count(h.id) FILTER (WHERE h.charged_micros IS NULL) AS open,
            coalesce(sum(h.held_micros) FILTER (WHERE h.charged_micros IS NULL), 0) AS sum_open,
            coalesce(sum(h.charged_micros), 0) AS sum_charged
     FROM tenants t LEFT JOIN holds h ON h.tenant_id = t.id
     WHERE t.id = $1 GROUP BY t.id`,
    [tenantId],
  );
  const row = rows[0];
  assert.equal(row.held_micros, row.sum_open, 'held must equal the sum of the open holds');
  assert.equal(row.spent_micros, row.sum_charged, 'spent must equal the sum of the charges');
  const [spent, held] = [BigInt(row.spent_micros), BigInt(row.held_micros)];
  assert.ok(
    spent + held <= BigInt(row.limit_micros),
    `spent ${spent} + held ${held} passes the limit ${row.limit_micros}`,
  );
  return { spent, held, open: Number(row.open) };
}
