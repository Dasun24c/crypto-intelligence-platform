-- Phase 15: orders on Binance's Spot Test Network (REQUIREMENTS §11 revision 7, ADR 027, data model
-- §11). Real orders on the venue's test exchange, paid for with test funds that are worth nothing.
-- Only the broker's test-network adapter talks to the venue; no order reaches a production exchange.

-- ---------------------------------------------------------------- keys

-- One Ed25519 key pair per user, made by the api. The private key and the API key the venue gives
-- for it are sealed to the broker's key (RSA-OAEP, SHA-256, a label naming the user, the key and the
-- kind), whose private half is in a secret only the broker container mounts: the api can seal but
-- never open them, and the database alone opens nothing.
CREATE TABLE trading.testnet_keys (
  user_id              uuid PRIMARY KEY REFERENCES app.users (id),
  key_id               uuid NOT NULL,                       -- a new one when the pair is replaced
  public_key           text NOT NULL,                       -- PEM (SPKI): the only half shown
  private_key_sealed   bytea NOT NULL,
  api_key_sealed       bytea,
  api_key_fingerprint  text,                                -- 'sha256:' + 12 hex, to recognise it
  status               text NOT NULL CHECK (status IN ('created', 'registered', 'verified', 'rejected')),
  status_reason        text,
  can_trade            boolean,
  verified_at          timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK ((api_key_sealed IS NULL) = (status = 'created'))
);

-- ---------------------------------------------------------------- orders and fills

-- The id is also the venue's client order id, so a retried send can never make a second order
-- unnoticed: the broker asks the venue for this id before anything else.
CREATE TABLE trading.testnet_orders (
  id                   uuid PRIMARY KEY,
  user_id              uuid NOT NULL REFERENCES app.users (id),
  key_id               uuid NOT NULL,                       -- the key it is sent with
  client_order_id      text NOT NULL,                       -- the client's idempotency key
  symbol               text NOT NULL,
  side                 text NOT NULL CHECK (side IN ('buy', 'sell')),
  type                 text NOT NULL CHECK (type IN ('market', 'limit')),
  quantity             numeric NOT NULL CHECK (quantity > 0),
  limit_price          numeric CHECK (limit_price > 0),
  value_estimate       numeric CHECK (value_estimate >= 0),  -- what the limits were checked against (USDT)
  status               text NOT NULL CHECK (status IN ('new', 'sending', 'unknown', 'open', 'partially_filled',
                         'filled', 'cancelled', 'expired', 'rejected', 'refused', 'not_placed', 'reset')),
  refusal_reason       text,
  venue_error          text,
  venue_order_id       text,
  venue_status         text,
  executed_quantity    numeric NOT NULL DEFAULT 0 CHECK (executed_quantity >= 0),
  cumulative_quote     numeric NOT NULL DEFAULT 0 CHECK (cumulative_quote >= 0),
  cancel_requested_at  timestamptz,
  sent_at              timestamptz,
  venue_updated_at     timestamptz,                         -- the venue's time of its latest change
  check_result         jsonb,                               -- the last comparison with the venue
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_order_id),
  CHECK ((status = 'refused') = (refusal_reason IS NOT NULL)),
  CHECK ((type = 'limit') = (limit_price IS NOT NULL))
);
CREATE INDEX ON trading.testnet_orders (user_id, created_at DESC);
-- The desk loads live orders when it starts and reconciles them after a reconnect.
CREATE INDEX testnet_orders_live_idx ON trading.testnet_orders (status)
  WHERE status IN ('new', 'sending', 'unknown', 'open', 'partially_filled');

-- Fills as the venue reported them: in its answer, on the user-data stream, or found when
-- reconciling. The same trade reported twice is stored once.
CREATE TABLE trading.testnet_fills (
  order_id          uuid NOT NULL REFERENCES trading.testnet_orders (id),
  trade_id          bigint NOT NULL,
  user_id           uuid NOT NULL REFERENCES app.users (id),
  symbol            text NOT NULL,
  side              text NOT NULL CHECK (side IN ('buy', 'sell')),
  price             numeric NOT NULL CHECK (price > 0),
  quantity          numeric NOT NULL CHECK (quantity > 0),
  quote_quantity    numeric NOT NULL CHECK (quote_quantity >= 0),
  commission        numeric NOT NULL CHECK (commission >= 0),
  commission_asset  text NOT NULL,
  maker             boolean NOT NULL,
  traded_at         timestamptz NOT NULL,
  source            text NOT NULL CHECK (source IN ('response', 'stream', 'reconcile')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, trade_id)
);
CREATE INDEX ON trading.testnet_fills (user_id, traded_at DESC);

-- The venue's balances of the pairs' assets for each user, as last received.
CREATE TABLE trading.testnet_accounts (
  user_id            uuid PRIMARY KEY REFERENCES app.users (id),
  balances           jsonb NOT NULL DEFAULT '[]',          -- [{asset, free, locked}]
  can_trade          boolean,
  commission         jsonb,                                -- {maker, taker} as fractions
  venue_updated_at   timestamptz,
  reset_detected_at  timestamptz,                          -- the venue lost the user's orders in a reset
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- The kill switch (one row): an admin's, through the api; the broker only reads it.
CREATE TABLE trading.testnet_controls (
  id          int PRIMARY KEY CHECK (id = 1),
  kill_switch boolean NOT NULL DEFAULT false,
  changed_by  uuid REFERENCES app.users (id),
  changed_at  timestamptz
);
INSERT INTO trading.testnet_controls (id) VALUES (1);

-- The desk's position in testnet:commands, beside the broker's other positions.
ALTER TABLE trading.broker_state ADD COLUMN testnet_cursor text NOT NULL DEFAULT '0-0';

-- ---------------------------------------------------------------- who may write what

-- The api makes keys and stores orders as submitted (or refused), and switches the kill switch; it
-- can never read a sealed key back. The broker alone sends orders, records what the venue says, and
-- opens the sealed keys. The analyzer and jobs services have no access to any of it.
GRANT SELECT (user_id, key_id, public_key, api_key_fingerprint, status, status_reason, can_trade,
              verified_at, created_at, updated_at) ON trading.testnet_keys TO svc_api;
GRANT INSERT, DELETE ON trading.testnet_keys TO svc_api;
GRANT UPDATE (key_id, public_key, private_key_sealed, api_key_sealed, api_key_fingerprint, status,
              status_reason, can_trade, verified_at, updated_at) ON trading.testnet_keys TO svc_api;
GRANT SELECT ON trading.testnet_keys TO svc_broker;
GRANT UPDATE (status, status_reason, can_trade, verified_at, updated_at) ON trading.testnet_keys TO svc_broker;

GRANT SELECT ON trading.testnet_orders, trading.testnet_fills, trading.testnet_accounts,
                trading.testnet_controls TO svc_api, svc_broker;
GRANT INSERT ON trading.testnet_orders TO svc_api;
GRANT UPDATE (kill_switch, changed_by, changed_at) ON trading.testnet_controls TO svc_api;
GRANT UPDATE (status, refusal_reason, venue_error, venue_order_id, venue_status, executed_quantity,
              cumulative_quote, cancel_requested_at, sent_at, venue_updated_at, check_result, value_estimate,
              updated_at) ON trading.testnet_orders TO svc_broker;
GRANT INSERT ON trading.testnet_fills TO svc_broker;
GRANT INSERT, UPDATE ON trading.testnet_accounts TO svc_broker;

-- Rows the api may write, enforced by the database: an order only as submitted or refused, with
-- nothing executed and no venue state.
ALTER TABLE trading.testnet_orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY testnet_orders_read ON trading.testnet_orders FOR SELECT TO svc_api, svc_broker USING (true);
CREATE POLICY testnet_orders_api_insert ON trading.testnet_orders FOR INSERT TO svc_api
  WITH CHECK (status IN ('new', 'refused') AND executed_quantity = 0 AND cumulative_quote = 0
              AND venue_order_id IS NULL AND sent_at IS NULL);
CREATE POLICY testnet_orders_broker_update ON trading.testnet_orders FOR UPDATE TO svc_broker
  USING (true) WITH CHECK (true);
