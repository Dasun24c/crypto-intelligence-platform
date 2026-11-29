-- Phase 18 (REQUIREMENTS §11 revision 9, ADR 029): simulated futures on practice balances.
-- A user's futures practice account holds long and short positions on isolated margin, with 1×–5×
-- leverage, filled by the broker from the same live trades and books as spot practice. Automatic
-- futures trading is a second strategy per user. Nothing here reaches an exchange.

-- ---------------------------------------------------------------- accounts

-- A spot and a futures account per user and venue.
ALTER TABLE trading.accounts
  ADD COLUMN kind text NOT NULL DEFAULT 'spot' CHECK (kind IN ('spot', 'futures'));
ALTER TABLE trading.accounts DROP CONSTRAINT accounts_user_id_venue_id_key;
ALTER TABLE trading.accounts ADD CONSTRAINT accounts_user_venue_kind_key UNIQUE (user_id, venue_id, kind);

-- ---------------------------------------------------------------- orders, ledger, journal

-- A futures order that only reduces its position (a close, a stop or a target), and an opening
-- order's leverage. The engine makes the market order that closes a liquidated position.
ALTER TABLE trading.orders
  ADD COLUMN reduce_only boolean NOT NULL DEFAULT false,
  ADD COLUMN leverage int CHECK (leverage BETWEEN 1 AND 5);
ALTER TABLE trading.orders DROP CONSTRAINT orders_source_check;
ALTER TABLE trading.orders
  ADD CONSTRAINT orders_source_check CHECK (source IN ('manual', 'setup', 'auto', 'liquidation'));

-- A position's margin (held, or released by a close), a close's result, and a close's loss beyond
-- its margin, credited back.
ALTER TABLE trading.ledger DROP CONSTRAINT ledger_reason_check;
ALTER TABLE trading.ledger
  ADD CONSTRAINT ledger_reason_check
    CHECK (reason IN ('start', 'reserve', 'release', 'fill', 'fee', 'margin', 'realised', 'liquidation'));

-- Automatic futures trading's "Close all", journalled with the market it read.
ALTER TABLE trading.journal DROP CONSTRAINT journal_kind_check;
ALTER TABLE trading.journal
  ADD CONSTRAINT journal_kind_check
    CHECK (kind IN ('load', 'place', 'cancel', 'reset', 'trade', 'setup', 'strategy', 'close_all'));

-- ---------------------------------------------------------------- positions

-- One row per position: at most one open per account and pair; closed and liquidated ones stay as
-- history. The broker writes them; quantity and margin are 0 once closed.
CREATE TABLE trading.positions (
  id                 uuid PRIMARY KEY,
  account_id         uuid NOT NULL REFERENCES trading.accounts (id),
  instrument_id      uuid NOT NULL REFERENCES market.instruments (id),
  reset_epoch        int NOT NULL CHECK (reset_epoch >= 0),
  side               text NOT NULL CHECK (side IN ('long', 'short')),
  quantity           numeric NOT NULL CHECK (quantity >= 0),
  entry_price        numeric NOT NULL CHECK (entry_price >= 0),
  leverage           int NOT NULL CHECK (leverage BETWEEN 1 AND 5),
  margin             numeric NOT NULL CHECK (margin >= 0),
  liquidation_price  numeric NOT NULL CHECK (liquidation_price >= 0),
  status             text NOT NULL CHECK (status IN ('open', 'closed', 'liquidated')),
  realised           numeric NOT NULL DEFAULT 0,
  fees               numeric NOT NULL DEFAULT 0 CHECK (fees >= 0),
  opened_at          timestamptz NOT NULL,
  closed_at          timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'open') = (closed_at IS NULL))
);
CREATE UNIQUE INDEX positions_one_open ON trading.positions (account_id, instrument_id) WHERE status = 'open';
CREATE INDEX positions_account_opened ON trading.positions (account_id, opened_at DESC);

-- ---------------------------------------------------------------- automatic trading

-- One strategy per user and kind: spot (every existing one) and futures.
ALTER TABLE trading.strategies
  ADD COLUMN kind text NOT NULL DEFAULT 'spot' CHECK (kind IN ('spot', 'futures'));
ALTER TABLE trading.strategies DROP CONSTRAINT strategies_user_id_key;
ALTER TABLE trading.strategies ADD CONSTRAINT strategies_user_kind_key UNIQUE (user_id, kind);

-- A futures decision's side: a long on a bullish setup, a short on a bearish one.
ALTER TABLE trading.auto_decisions ADD COLUMN direction text CHECK (direction IN ('long', 'short'));

-- ---------------------------------------------------------------- who may write what

GRANT SELECT ON trading.positions TO svc_api, svc_broker;
GRANT INSERT, UPDATE ON trading.positions TO svc_broker;

-- The api stores only people's orders.
DROP POLICY orders_api_insert ON trading.orders;
CREATE POLICY orders_api_insert ON trading.orders FOR INSERT TO svc_api
  WITH CHECK (source IN ('manual', 'setup') AND status IN ('new', 'refused') AND filled_quantity = 0 AND reserved = 0);

-- The broker's automatic orders go only to an account whose kind has a strategy of the user's.
DROP POLICY orders_broker_auto ON trading.orders;
CREATE POLICY orders_broker_auto ON trading.orders FOR INSERT TO svc_broker
  WITH CHECK (
    source = 'auto'
    AND status = 'new'
    AND filled_quantity = 0
    AND reserved = 0
    AND EXISTS (
      SELECT 1
      FROM trading.accounts a
      JOIN trading.strategies s ON s.user_id = a.user_id AND s.kind = a.kind
      WHERE a.id = account_id
    )
  );

-- And the engine's liquidation orders: reduce-only, on futures accounts only.
CREATE POLICY orders_broker_liquidation ON trading.orders FOR INSERT TO svc_broker
  WITH CHECK (
    source = 'liquidation'
    AND status = 'new'
    AND filled_quantity = 0
    AND reserved = 0
    AND reduce_only
    AND EXISTS (SELECT 1 FROM trading.accounts a WHERE a.id = account_id AND a.kind = 'futures')
  );
