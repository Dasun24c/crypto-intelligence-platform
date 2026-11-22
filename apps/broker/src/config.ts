import { z } from 'zod';
import { LogLevelSchema, loadEnv, NodeEnvSchema, PortSchema } from '@cip/observability';

/** Validated at start-up; every key may also come from a file via `<KEY>_FILE`. */
export const BrokerEnvSchema = z.object({
  NODE_ENV: NodeEnvSchema,
  LOG_LEVEL: LogLevelSchema,
  LOG_PRETTY: z.stringbool().default(false),
  APP_VERSION: z.string().default('0.0.0-dev'),
  OPS_PORT: PortSchema.default(9468),
  /** Connects as the least-privilege role `svc_broker` (data model §9). */
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  /**
   * Orders on Binance's Spot Test Network (Phase 15, ADR 027). Off unless switched on: then the
   * broker connects to the test network once a user has entered a test-network key.
   */
  TESTNET_ENABLED: z.stringbool().default(false),
  /** The broker's RSA key that opens the users' sealed keys (PEM; from a file only the broker mounts). */
  TESTNET_SEALING_KEY: z.string().optional(),
  /**
   * A local stand-in of the test network instead of the venue (tests and CI). Checked against the
   * fixed list of test hosts: a production address stops the broker from starting.
   */
  TESTNET_REST_URL: z.url().optional(),
  TESTNET_WS_API_URL: z.url().optional(),
  TESTNET_STREAMS_URL: z.url().optional(),
});

export type BrokerConfig = z.infer<typeof BrokerEnvSchema>;

export function loadBrokerConfig(env: NodeJS.ProcessEnv = process.env): BrokerConfig {
  return loadEnv(BrokerEnvSchema, env);
}
