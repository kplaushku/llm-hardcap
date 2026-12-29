import { randomBytes } from 'node:crypto';
import { after } from 'node:test';
import pg from 'pg';
import { connect } from '../../src/database.ts';

export async function freshDatabase(): Promise<{ url: string; pool: pg.Pool }> {
  const server = process.env.DATABASE_URL;
  if (!server)
    throw new Error(
      'DATABASE_URL is not set: run the tests with "npm test", which starts a Postgres for them',
    );
  const name = `hardcap_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: server, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = Object.assign(new URL(server), { pathname: `/${name}` }).href;
  const pool = await connect(url);
  after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  });
  return { url, pool };
}
