import type { Pool } from 'pg';
import type { Micros } from './money.ts';

export interface Hold {
  id: string;
  amount: Micros;
}

export interface Balance {
  limit: Micros;
  spent: Micros;
  held: Micros;
}

/** worst_case: cut short. not_billed: refused or never sent. expired: the gateway died. */
export type Basis = 'measured' | 'worst_case' | 'not_billed' | 'expired';

// check and reservation in one statement, concurrent requests queue on the row lock
const HOLD = `
  WITH reserved AS (
    UPDATE tenants SET held_micros = held_micros + $2
    WHERE id = $1 AND spent_micros + held_micros + $2 <= limit_micros
    RETURNING id
  )
  INSERT INTO holds (tenant_id, model, held_micros, expires_at)
  SELECT id, $3, $2, now() + $4 * interval '1 millisecond' FROM reserved
  RETURNING id`;

const SETTLE = `
  WITH closed AS (
    UPDATE holds SET charged_micros = $2, basis = $3, closed_at = now()
    WHERE id = $1 AND charged_micros IS NULL
    RETURNING tenant_id, held_micros, charged_micros
  )
  UPDATE tenants
  SET held_micros = tenants.held_micros - closed.held_micros,
      spent_micros = tenants.spent_micros + closed.charged_micros
  FROM closed WHERE tenants.id = closed.tenant_id`;

export class Ledger {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  /** Returns undefined if the amount does not fit under the limit. */
  async hold(tenantId: string, model: string, amount: Micros, ttlMs: number): Promise<Hold | undefined> {
    const { rows } = await this.#pool.query<{ id: string }>(HOLD, [tenantId, amount, model, ttlMs]);
    return rows[0] && { id: rows[0].id, amount };
  }

  /** Only the first settlement of a hold counts. */
  async settle(hold: Hold, charge: Micros, basis: Basis): Promise<boolean> {
    const { rowCount } = await this.#pool.query(SETTLE, [hold.id, charge, basis]);
    return rowCount === 1;
  }

  /** Charges expired holds in full, the provider may have billed them. */
  async expire(): Promise<number> {
    const { rows } = await this.#pool.query<{ id: string; held_micros: string }>(
      'SELECT id, held_micros FROM holds WHERE charged_micros IS NULL AND expires_at <= now() ORDER BY expires_at',
    );
    let expired = 0;
    // one statement per hold, so concurrent sweepers cannot deadlock
    for (const row of rows) {
      const amount = BigInt(row.held_micros);
      if (await this.settle({ id: row.id, amount }, amount, 'expired')) expired += 1;
    }
    return expired;
  }

  async balance(tenantId: string): Promise<Balance> {
    const { rows } = await this.#pool.query<{
      limit_micros: string;
      spent_micros: string;
      held_micros: string;
    }>('SELECT limit_micros, spent_micros, held_micros FROM tenants WHERE id = $1', [tenantId]);
    if (!rows[0]) throw new Error(`tenant ${tenantId} does not exist`);
    const { limit_micros, spent_micros, held_micros } = rows[0];
    return { limit: BigInt(limit_micros), spent: BigInt(spent_micros), held: BigInt(held_micros) };
  }
}
