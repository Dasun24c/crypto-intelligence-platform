-- Phase 17: automatic trading on the test network (ADR 028, proposal 004, REQUIREMENTS revision 8).
-- For a user who switches it on, each automatic practice buy is also placed on Binance's Spot Test
-- Network; once that buy fills, the venue holds its exit as an OCO order list (a stop and a target).

-- The second switch, beside the user's automatic practice rules: off until they switch it on.
ALTER TABLE trading.strategies ADD COLUMN testnet_enabled boolean NOT NULL DEFAULT false;

-- The hand-off. In the broker's practice transaction, a placed decision of a strategy whose switch
-- is on is marked `pending`, with the live market's best ask it was decided on; the desk moves it
-- to `sent` (with the buy it made) or `not_sent` (with the reason), in the same transaction as the buy.
ALTER TABLE trading.auto_decisions
  ADD COLUMN testnet_state text CHECK (testnet_state IN ('pending', 'sent', 'not_sent')),
  ADD COLUMN testnet_reason text,
  ADD COLUMN testnet_order_id uuid,
  ADD COLUMN testnet_live_price numeric CHECK (testnet_live_price > 0),
  ADD COLUMN price_gap_pct numeric,
  ADD COLUMN testnet_decided_at timestamptz,
  ADD CONSTRAINT auto_decisions_testnet_check CHECK (
    (testnet_state IS NULL OR outcome = 'placed')
    AND ((testnet_state IS NOT DISTINCT FROM 'not_sent') = (testnet_reason IS NOT NULL))
    AND ((testnet_state IS NOT DISTINCT FROM 'sent') = (testnet_order_id IS NOT NULL))
    AND (testnet_state IS NULL OR testnet_live_price IS NOT NULL)
  );
CREATE INDEX auto_decisions_testnet_pending_idx ON trading.auto_decisions (decided_at)
  WHERE testnet_state = 'pending';

-- Automatic orders and their exits. A manual order stays an `entry` with no decision. An automatic
-- one carries its decision and setup; its exit's two legs (`exit_stop`, a STOP_LOSS sell, and
-- `exit_target`, a LIMIT_MAKER sell) belong to an order list; `exit_market` is the market sell made
-- when the venue refused the exit because a level had already passed.
ALTER TABLE trading.testnet_orders
  ADD COLUMN source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'auto')),
  ADD COLUMN setup_id uuid,
  ADD COLUMN decision_id uuid REFERENCES trading.auto_decisions (id),
  ADD COLUMN role text NOT NULL DEFAULT 'entry'
    CHECK (role IN ('entry', 'exit_stop', 'exit_target', 'exit_market')),
  ADD COLUMN stop_price numeric CHECK (stop_price > 0),
  ADD COLUMN order_list_id uuid,
  -- On an automatic buy that has something bought and no exit: why (the stop button, the kill
  -- switch, a refusal, too little to sell).
  ADD COLUMN exit_note text;
ALTER TABLE trading.testnet_orders DROP CONSTRAINT testnet_orders_type_check;
ALTER TABLE trading.testnet_orders DROP CONSTRAINT testnet_orders_check1;
ALTER TABLE trading.testnet_orders
  ADD CONSTRAINT testnet_orders_type_check
    CHECK (type IN ('market', 'limit', 'stop_loss', 'limit_maker')),
  ADD CONSTRAINT testnet_orders_limit_price_set
    CHECK ((type IN ('limit', 'limit_maker')) = (limit_price IS NOT NULL)),
  ADD CONSTRAINT testnet_orders_stop_price_set CHECK ((type = 'stop_loss') = (stop_price IS NOT NULL)),
  ADD CONSTRAINT testnet_orders_source_set CHECK (
    ((source = 'auto') = (decision_id IS NOT NULL))
    AND (source = 'auto' OR role = 'entry')
    AND ((source = 'auto') = (setup_id IS NOT NULL))
  ),
  ADD CONSTRAINT testnet_orders_role_set CHECK (
    ((role IN ('exit_stop', 'exit_target')) = (order_list_id IS NOT NULL))
    AND (role = 'entry' OR side = 'sell')
    AND (role <> 'exit_stop' OR type = 'stop_loss')
    AND (role <> 'exit_target' OR type = 'limit_maker')
    AND (role <> 'exit_market' OR type = 'market')
  );
ALTER TABLE trading.auto_decisions
  ADD CONSTRAINT auto_decisions_testnet_order_fk
    FOREIGN KEY (testnet_order_id) REFERENCES trading.testnet_orders (id);
CREATE INDEX testnet_orders_decision_idx ON trading.testnet_orders (decision_id) WHERE decision_id IS NOT NULL;

-- Each automatic buy's exit: one order list at the venue (its id is the list's client id), two legs
-- in testnet_orders. At most one per buy.
CREATE TABLE trading.testnet_order_lists (
  id                   uuid PRIMARY KEY,
  user_id              uuid NOT NULL REFERENCES app.users (id),
  key_id               uuid NOT NULL,
  entry_order_id       uuid NOT NULL UNIQUE REFERENCES trading.testnet_orders (id),
  symbol               text NOT NULL,
  quantity             numeric NOT NULL CHECK (quantity > 0),
  stop_price           numeric NOT NULL CHECK (stop_price > 0),
  target_price         numeric NOT NULL CHECK (target_price > stop_price),
  status               text NOT NULL CHECK (status IN ('new', 'sending', 'unknown', 'open', 'done',
                         'cancelled', 'rejected', 'not_placed', 'reset')),
  venue_order_list_id  text,
  list_status          text,                                -- the venue's listOrderStatus, as last seen
  sold_by              text CHECK (sold_by IN ('stop', 'target')),  -- the half that filled, once done
  venue_error          text,
  cancel_requested_at  timestamptz,
  sent_at              timestamptz,
  venue_updated_at     timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON trading.testnet_order_lists (user_id, created_at DESC);
CREATE INDEX testnet_order_lists_live_idx ON trading.testnet_order_lists (status)
  WHERE status IN ('new', 'sending', 'unknown', 'open');
ALTER TABLE trading.testnet_orders
  ADD CONSTRAINT testnet_orders_order_list_fk
    FOREIGN KEY (order_list_id) REFERENCES trading.testnet_order_lists (id);

-- The api switches the copy on and off, and still stores only manual orders. The broker creates the
-- automatic orders and their lists, moves the decisions' hand-off on, and reads whether a setup has
-- ended.
GRANT UPDATE (testnet_enabled) ON trading.strategies TO svc_api;
GRANT SELECT ON trading.testnet_order_lists TO svc_api, svc_broker;
GRANT INSERT, UPDATE ON trading.testnet_order_lists TO svc_broker;
GRANT INSERT ON trading.testnet_orders TO svc_broker;
GRANT UPDATE (exit_note) ON trading.testnet_orders TO svc_broker;
GRANT UPDATE (testnet_state, testnet_reason, testnet_order_id, price_gap_pct, testnet_decided_at)
  ON trading.auto_decisions TO svc_broker;
GRANT USAGE ON SCHEMA analysis TO svc_broker;
GRANT SELECT (id, state, resolution) ON analysis.setups TO svc_broker;

DROP POLICY testnet_orders_api_insert ON trading.testnet_orders;
CREATE POLICY testnet_orders_api_insert ON trading.testnet_orders FOR INSERT TO svc_api
  WITH CHECK (source = 'manual' AND role = 'entry' AND status IN ('new', 'refused')
              AND executed_quantity = 0 AND cumulative_quote = 0
              AND venue_order_id IS NULL AND sent_at IS NULL);
-- The broker inserts only automatic orders, as new; a buy only for a user whose switch is on. An
-- exit's legs may follow after the switch went off: the buy was made while it was on.
CREATE POLICY testnet_orders_broker_insert ON trading.testnet_orders FOR INSERT TO svc_broker
  WITH CHECK (source = 'auto' AND status = 'new' AND executed_quantity = 0 AND cumulative_quote = 0
              AND venue_order_id IS NULL AND sent_at IS NULL
              AND (role <> 'entry' OR EXISTS (
                SELECT 1 FROM trading.strategies s
                WHERE s.user_id = testnet_orders.user_id AND s.testnet_enabled)));
