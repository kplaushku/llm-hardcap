import { connect } from './database.ts';
import { formatUsd, parseUsd } from './money.ts';
import { createTenant, listTenants, rotateKey, setLimit } from './tenants.ts';

const USAGE = `usage: npm run admin -- <command>
  create <tenant> <dollars>     add a tenant with a budget, print its key
  set-limit <tenant> <dollars>  change a tenant's budget; what it has spent stays
  rotate-key <tenant>           replace a tenant's key, print the new one
  list                          print every tenant's budget`;

async function run([command, name, dollars, ...rest]: string[]): Promise<string> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set: point it at the Postgres the gateway uses');
  const pool = await connect(url);
  try {
    if (rest.length > 0) throw new Error(USAGE);
    if (command === 'create' && name && dollars) return await createTenant(pool, name, parseUsd(dollars));
    if (command === 'rotate-key' && name && !dollars) return await rotateKey(pool, name);
    if (command === 'set-limit' && name && dollars) {
      const limit = parseUsd(dollars);
      await setLimit(pool, name, limit);
      return `${name} may now spend ${formatUsd(limit)} dollars in total`;
    }
    if (command === 'list' && !name) {
      const rows = (await listTenants(pool)).map((t) => [
        t.name,
        ...[t.limit, t.spent, t.held].map(formatUsd),
      ]);
      const line = ([tenant = '', ...amounts]: string[]) =>
        tenant.padEnd(24) + amounts.map((a) => a.padStart(16)).join('');
      return [['tenant', 'limit', 'spent', 'held'], ...rows].map(line).join('\n');
    }
    throw new Error(USAGE);
  } finally {
    await pool.end();
  }
}

try {
  console.log(await run(process.argv.slice(2)));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
