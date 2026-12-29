// Baseline: checks the balance before the call and adds the cost after it.
import { once } from 'node:events';
import { loadConfig } from '../src/config.ts';
import { connect } from '../src/database.ts';
import { type Hold, Ledger } from '../src/ledger.ts';
import type { Micros } from '../src/money.ts';
import { createGateway } from '../src/server.ts';

const pool = await connect(process.env.DATABASE_URL ?? '');

class CheckThenCharge extends Ledger {
  override async hold(tenantId: string, _model: string, amount: Micros): Promise<Hold | undefined> {
    const { limit, spent } = await this.balance(tenantId);
    return spent < limit ? { id: tenantId, amount } : undefined;
  }

  override async settle(hold: Hold, charge: Micros): Promise<boolean> {
    await pool.query('UPDATE tenants SET spent_micros = spent_micros + $2 WHERE id = $1', [hold.id, charge]);
    return true;
  }
}

const config = loadConfig('hardcap.json', process.env);
const server = createGateway({ config, pool, ledger: new CheckThenCharge(pool), log: () => {} });
await once(server.listen(Number(process.env.PORT), process.env.HOST), 'listening');
console.log(JSON.stringify({ message: 'listening', address: server.address() }));
