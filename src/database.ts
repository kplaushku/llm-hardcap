import { readFile } from 'node:fs/promises';
import pg from 'pg';

export async function connect(url: string): Promise<pg.Pool> {
  const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  // without a listener a dropped idle connection crashes the process
  pool.on('error', () => {});
  const schema = await readFile(new URL('schema.sql', import.meta.url), 'utf8');
  try {
    await pool.query(schema);
  } catch (error) {
    await pool.end();
    const { message, code } = error as Error & { code?: string };
    throw new Error(`cannot use the Postgres in DATABASE_URL: ${message || code}`, { cause: error });
  }
  return pool;
}
