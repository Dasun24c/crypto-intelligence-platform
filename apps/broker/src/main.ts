import { Redis } from 'ioredis';
import { TESTNET_STATUS_KEY, type TestnetVenueStatus } from '@cip/contracts';
import { createDb, createPool, pingDb } from '@cip/db';
import { checkDependencies, ConfigError, INSTANCE_ID, runService } from '@cip/observability';
import { Broker } from './broker.js';
import { loadBrokerConfig } from './config.js';
import { TestnetDesk } from './testnet/desk.js';
import { type TestnetEndpoints, testnetEndpoints } from './testnet/hosts.js';
import { loadSealingKey } from './testnet/keys.js';

async function main(): Promise<void> {
  const config = loadBrokerConfig();
  // The test network's addresses are checked before anything starts: a production exchange address
  // (or anything off the fixed list) stops the broker here (criterion 15.4).
  const endpoints: TestnetEndpoints | null = config.TESTNET_ENABLED
    ? testnetEndpoints({
        rest: config.TESTNET_REST_URL,
        wsApi: config.TESTNET_WS_API_URL,
        streams: config.TESTNET_STREAMS_URL,
      })
    : null;
  await runService('broker', config, async ({ log, redis, meter }) => {
    const pool = createPool({ connectionString: config.DATABASE_URL, max: 6, applicationName: 'cip-broker' });
    const db = createDb({ pool });
    // Blocking stream reads get their own connections, so heartbeats and writes never wait behind them.
    const reader = new Redis(config.REDIS_URL, {
      maxRetriesPerRequest: null,
      connectionName: 'cip-broker-reader',
    });
    let testnetReader: Redis | null = null;
    let testnet: TestnetDesk | null = null;
    if (endpoints && config.TESTNET_SEALING_KEY) {
      testnetReader = new Redis(config.REDIS_URL, {
        maxRetriesPerRequest: null,
        connectionName: 'cip-broker-testnet',
      });
      testnet = new TestnetDesk({
        db,
        redis,
        reader: testnetReader,
        log: log.child({ part: 'testnet' }),
        meter,
        endpoints,
        sealingKey: loadSealingKey(config.TESTNET_SEALING_KEY),
      });
    } else {
      const off: TestnetVenueStatus = {
        state: 'off',
        site: null,
        standIn: false,
        pairs: [],
        weightUsed: null,
        weightLimit: null,
        lastError: endpoints ? 'the broker has no sealing key (TESTNET_SEALING_KEY_FILE)' : null,
        at: Date.now(),
      };
      if (endpoints) log.error('the test network is switched on but the broker has no sealing key');
      await redis.set(TESTNET_STATUS_KEY, JSON.stringify(off));
    }
    const broker = new Broker({ db, redis, reader, log, meter, instance: INSTANCE_ID, testnet });
    await broker.start();
    return {
      probe: () => broker.probe(),
      readiness: () => checkDependencies({ database: () => pingDb(pool), redis: () => redis.ping() }),
      stop: async () => {
        await broker.stop();
        reader.disconnect();
        testnetReader?.disconnect();
        await pool.end();
      },
    };
  });
}

main().catch((err: unknown) => {
  process.stderr.write(
    err instanceof ConfigError ? `${err.message}\n` : `broker failed to start: ${String(err)}\n`,
  );
  process.exit(1);
});
