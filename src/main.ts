import { once } from 'node:events';
import { loadConfig } from './config.ts';
import { connect } from './database.ts';
import { Ledger } from './ledger.ts';
import { createGateway } from './server.ts';

const { DATABASE_URL, HARDCAP_CONFIG = 'hardcap.json', HOST, PORT = '8080' } = process.env;
const log = (entry: object) => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

try {
  if (!DATABASE_URL) throw new Error('DATABASE_URL is not set: point it at a Postgres database');
  const config = loadConfig(HARDCAP_CONFIG, process.env);
  const pool = await connect(DATABASE_URL);
  const ledger = new Ledger(pool);

  const sweep = async () => {
    try {
      const expired = await ledger.expire();
      if (expired > 0) log({ message: `charged in full ${expired} holds that nobody settled in time` });
    } catch (error) {
      log({ message: `cannot look for expired holds: ${(error as Error).message}` });
    }
  };
  await sweep();
  const sweeper = setInterval(sweep, 5000);

  const server = createGateway({ config, pool, ledger, log });
  await once(server.listen(Number(PORT), HOST), 'listening');
  log({ message: 'listening', address: server.address() });

  const stop = () => {
    clearInterval(sweeper);
    server.close(() => pool.end());
    // keep-alive clients would block the shutdown
    server.prependListener('request', (_request, response) => response.setHeader('connection', 'close'));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch (error) {
  log({ message: (error as Error).message });
  process.exit(1);
}
