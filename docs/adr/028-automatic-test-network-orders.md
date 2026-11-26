# ADR 028: Automatic test-network orders follow the practice trader through a durable hand-off in the decision row; the desk places the same limit buy and, once it fills, an exit the venue holds as an OCO order list

- Status: accepted (Phase 17)
- Date: 2026-11-22
- Context:
  - [REQUIREMENTS §11](../../REQUIREMENTS.md) revision 8 ("Automatic trading on the test network") and §3.1; TRD-21–TRD-23 and NFR-18 in the [requirements analysis](../phase-0/01-requirements-analysis.md);
  - [proposal 004](../proposals/004-automatic-test-network-trading.md), approved 2026-11-22 (decisions N1–N9);
  - [ADR 022](022-automatic-practice-trading.md) (the auto-trader: a pure decider in the broker, journalled and replayable) and [ADR 027](027-exchange-test-networks.md) (the test-network desk: one desk in the broker, a state machine, reconciliation, limits and the kill switch);
  - risks R43–R46 ([risk register](../phase-0/04-risks-and-dependencies.md));
  - implementation plan Phase 17 (criteria 17.1–17.10);
  - Binance's Spot API documentation (its `testnet/` copies), read once on 2026-11-22 with your approval: `POST /api/v3/orderList/oco`, `DELETE /api/v3/orderList`, `GET /api/v3/orderList`, the order-list errors and the `listStatus` event.

## Context

Two parts of the broker already exist under one lease. The **auto-trader** (Phase 16) reads confirmed setups and, under a user's rules, places practice buys with a stop and a target; its decisions are pure, journalled and replayed to the same digest (TRD-11). The **test-network desk** (Phase 15) sends the orders people place on the test-network page: it stores each order before sending it, never sends one twice, follows the venue's user-data stream, reconciles after every cut, and checks limits and the kill switch first.

Phase 17 joins them: for a user who switches it on, each automatic practice buy is also placed on the test network, and once it fills the venue itself holds the trade's exit. Nothing new decides. The hand-off must survive a crash at any point without losing a buy or an exit, or making two.

## Decision

### The switch (TRD-21)

`trading.strategies` gains `testnet_enabled`, off by default. The api switches it on (`POST /practice/automatic/testnet/on` with the rules' `version`, so the user confirms what they saw) only while automatic practice trading is on, on the Binance account, with a verified test-network key; otherwise `422` with the reason. Off is always allowed. Each change raises the strategy's `version`, is audited (`practice_auto.testnet_on` / `.testnet_off`), and appends a `strategy` command to `practice:commands`, so the broker reads it in order with everything else.

The decider does not read the switch: its decisions and digest stay as Phase 16 made them. The broker keeps the switch beside each strategy it loads.

### The hand-off: an outbox in the decision row (TRD-23)

When the broker commits an input whose decisions include `placed` for a strategy with the switch on, **the same transaction** marks each such decision `testnet_state = 'pending'`, with the live market's best ask from the decision's own context (`testnet_live_price`). The decision row is the outbox: the practice buy and the request for its test-network copy are written together, or not at all.

After the commit the broker nudges the desk. The desk also takes up pending decisions when it starts and with every reconciliation (each minute), so a lost nudge only delays a buy. For each pending decision, in the user's queue, the desk runs the checks below and then, in one fenced transaction, either inserts the automatic buy (`new`, `source = 'auto'`) and marks the decision `sent` with the order's id, or marks it `not_sent` with the reason. A decision is taken up once: its state moves on in the same transaction as the order it creates.

Ids are derived from names, as the auto-trader's are: the buy is `nameId('testnet-entry:' + decisionId)`, so the same decision can never make two buys.

### Checks before a buy (TRD-21, criterion 17.4)

In this order; the first that fails is the reason recorded and alerted:

1. **`too_late`**: the decision is older than the auto-trader's live window (120 s), say after the broker was down. **`setup_ended`**: its setup has resolved since.
2. **`not_connected`**: no verified key, or no signed-in session for the user.
3. **`not_test_pair`**: the test network does not list the pair.
4. **`price_gap`**: the test network's best ask is more than 1 % from `testnet_live_price`. The gap is recorded with every buy, sent or not.
5. **`kill_switch`**.
6. The venue's rules (price step, quantity step, minimum value) and the limits (order value, open orders, the day's loss), as for a manual order: `testnetRuleRefusal`, then `testnetLimitRefusal`.
7. **`balance`**: the free test USDT does not cover the buy and its fee. Then the rate budget, as for any order.

The buy's price is the practice buy's limit price (the setup's entry), rounded down to the test network's price step. Its quantity is the practice buy's, capped by the order value limit at that price, rounded down to the test network's quantity step (N4).

### The buy, and the setup's end

The buy is a `LIMIT` `GTC` order whose client order id is its row id, sent and followed exactly as a manual order. When its setup resolves (expired, invalidated, or any other end) before the buy has filled, the desk cancels it; a part-filled buy's rest is cancelled, and its exit covers what was bought.

The broker tells the desk of every `resolved` transition it reads from `an:events` (before the auto-trader's own filter, which only looks at practice buys still live). As that call is not durable, each reconciliation also reads the setups of the live automatic buys (`analysis.setups`, `id` and `state`, newly granted to the broker's role) and cancels any whose setup has resolved.

### The exit: an OCO order list the venue holds (TRD-21, criterion 17.2)

When an automatic buy ends with something bought (`filled`, or cancelled after a part fill), the desk creates its exit: one row in a new `trading.testnet_order_lists` and two leg rows in `trading.testnet_orders` (`role` `exit_stop` and `exit_target`), all with ids derived from the buy's (`testnet-exit:{buyId}:list`, `:stop`, `:target`). A unique key on the buy makes a second exit impossible in the database; the derived list client id makes it impossible at the venue, which refuses a second live list with the same id.

- **Quantity**: what was bought, less a commission taken in the base asset, rounded down to the quantity step. If that is below the pair's minimum (quantity or value at the stop price), there is no exit: the buy is marked "No exit: too small to sell", and alerted.
- **Prices**: the stop is the practice stop's price (the setup's invalidation) and the target the practice target's (target 1), each rounded down to the test network's price step.
- **Request**: `POST /api/v3/orderList/oco` with `side=SELL`, `quantity`, `listClientOrderId`, `aboveType=LIMIT_MAKER` (`abovePrice` = target, `aboveClientOrderId`), `belowType=STOP_LOSS` (`belowStopPrice` = stop, `belowClientOrderId`), `newOrderRespType=RESULT`. A `STOP_LOSS` becomes a market sell when it triggers, like the practice stop. The venue requires target > last price > stop for a sell list.
- **Refused because a level has passed** (`-2010` "The relationship of the prices for the orders is not correct.", "Order would trigger immediately." or "Order would immediately match and take."): the desk sells the same quantity at market instead (a third leg row, `role = 'exit_market'`, id `testnet-exit:{buyId}:market`) and records why. Any other refusal leaves the trade with "No exit" and the venue's reason, alerted.
- **No answer**: the list is `unknown`, never sent again; reconciliation asks the venue for it by its client id (`GET /api/v3/orderList`, weight 4). Not there 3 s after it was sent: `not_placed`, and it is sent again with the same ids (the venue never had it).
- **The legs** are followed like any order: their execution reports carry the legs' client order ids (our row ids), and the state machine applies them. The `listStatus` event, and `GET /api/v3/orderList` when reconciling, move the list row: `open`, then `done` when one leg filled (the other ends `EXPIRED` or `CANCELED` with the expiry reason `OCO_TRIGGER`; both are read as "ended without a fill"), or `cancelled`.
- **Limits never refuse an exit** (N7, criterion 17.4). On the platform's count of open orders, a list's two legs are one order.

### The stop button, the switches and the kill switch (criterion 17.6)

- **The stop button** (`POST /practice/automatic/stop`) also appends `stop_auto` for the user to `testnet:commands`, the desk's own durable stream. The desk cancels the user's live automatic buys (`DELETE /api/v3/order`) and exits (`DELETE /api/v3/orderList`, which cancels both legs). What was bought stays in the test balance, and the trade shows "No exit".
- **Switching the test-network copy off** stops new buys. Live buys stay, and are still cancelled when their setup ends; exits stay.
- **The kill switch** cancels every live test-network order as before; for a list it sends one `DELETE /api/v3/orderList`. Pending decisions taken up while it is on become `not_sent: kill_switch`. Exits are not put back when it is switched off: the trades show "No exit".
- **A venue reset** marks lost buys, legs and lists "reset by the venue" (TRD-18); nothing is sent again by itself.

### Reconciliation (TRD-23, criterion 17.5)

After every reconnect, restart and each minute, per user, in this order: pending decisions are taken up; live automatic buys whose setup has resolved are cancelled; every order and leg is asked about as before; lists in `sending` or `unknown` are asked about by client id; and every automatic buy that ended with something bought but has no exit (none, or `not_placed`) gets one. As every id is derived and every request is stored before it is sent, a cut or restart at any step (decision taken up, buy sent, buy filled, exit sent) ends with one buy and at most one exit.

### Data (migration 0018)

- `trading.strategies.testnet_enabled` (boolean, default false).
- `trading.auto_decisions`: `testnet_state` (`pending`, `sent`, `not_sent`), `testnet_reason`, `testnet_order_id`, `testnet_live_price`, `price_gap_pct`, `testnet_decided_at`.
- `trading.testnet_orders`: `source` (`manual`, `auto`), `setup_id`, `decision_id`, `role` (`entry`, `exit_stop`, `exit_target`, `exit_market`), `stop_price`, `order_list_id`, `exit_note`; `type` also allows `stop_loss` and `limit_maker`.
- `trading.testnet_order_lists`: `id` (the list client id), `user_id`, `entry_order_id` (unique), `symbol`, `quantity`, `stop_price`, `target_price`, `status`, `venue_order_list_id`, `list_status`, `venue_error`, `sent_at` and times.
- **Grants and policies**: the api still inserts only manual orders (its insert policy requires `source = 'manual'`). The broker may insert test-network orders only with `source = 'auto'`, and only for users whose switch is on when the buy is created (a policy on `trading.strategies`); it inserts and updates order lists, updates the decisions' test-network columns, and reads `analysis.setups` (`id`, `state`).

### The api, the page and alerts

- `GET /practice/automatic` gains `testnet` (`enabled`, `available`, and the reason when it is not). `AutoDecision` gains `testnet` (`state`, `reason`, `orderId`, `priceGapPct`). `TestnetOrder` gains `source`, `setupId`, `decisionId`, `role`, `stopPrice`, and for an automatic buy its `exit` (the list's status, stop and target, or why there is none).
- The desk publishes each change of a decision's test-network part as a `practice.automatic` decision event, so the card's log updates live; orders and lists as `testnet.order`.
- The page: the switch on the test-network page and in the automatic trading card (with a confirmation); "Automatic" and each buy's exit, or "No exit", in the test-network orders.
- A new alert kind, `testnet_auto_order`: a buy placed, filled or not sent, an exit filled (stop, target or market), and no exit. "Notify me of automatic trades" also makes its rule.

### Latency (NFR-18)

Two histograms: `cip_testnet_auto_latency_ms`, from the setup transition's time on `an:events` to the buy's request; and `cip_testnet_exit_latency_ms`, from the fill that ended the buy reaching the desk to the exit's request.

### Tests

The stand-in learns order lists: `POST /api/v3/orderList/oco` (with the price rules and the three `-2010` refusals), `DELETE /api/v3/orderList`, `GET /api/v3/orderList` and `GET /api/v3/openOrderList`; a `STOP_LOSS` leg triggers on the stand-in's last trade and sells at market; a `LIMIT_MAKER` leg refuses to take; when one leg fills the other expires (`OCO_TRIGGER`); `listStatus` events. The desk's integration tests drive every path against it, cuts and restarts included. The end-to-end spec appends confirmed setups to `an:events`, as Phase 16's does, and runs on the replay stack's stand-in, and on the live stack with the test account's key only while no other account's automatic trading is on.

## Consequences

- The practice trader is unchanged, and so are its replays and digest; the test network can only follow it.
- Every automatic test-network order is created by the broker, in the open: in a decision row, an order row and the audit log, with the gap between the two prices.
- Exits keep working while the platform is down: the venue holds them. The cost is a new kind of order (lists) in the adapter, the stand-in, the state machine and the reconciliation.
- A trade can end with "No exit" (the stop button, the kill switch, a refusal, or too little bought); the page and an alert say so, and the user sells it by hand.
- The test network's prices may drift from the live market's (R43): the 1 % check skips such buys, and the gap is recorded on every decision.

## Alternatives considered

- **Copy at market price when the practice trade fills** (proposal 004, rejected in N2): smaller, but its exits would depend on the platform running, and it would test less of a real exchange.
- **An in-memory call from the auto-trader to the desk**: simpler, but a crash between the practice commit and the call loses the buy, breaking TRD-23. A Valkey stream would add a second store to keep in step with the decision row.
- **Exits the platform watches and sends at market**: no order lists needed, but nothing protects the trade while the broker is down.
- **`STOP_LOSS_LIMIT` for the stop**: a limit can leave the stop unfilled in a fast fall; `STOP_LOSS` sells at market, as the practice stop does.
- **Separate rules for the test network** (rejected in N3): a second decider to keep honest, for the same setups.

## As built (Phase 17)

Built on 2026-11-22 on `phase-17/auto-testnet`; see the [acceptance report](../phase-17/acceptance-report.md).

- **Code**: the broker's `src/testnet/auto.ts` (the checks, the derived ids, an exit's state from its halves) and the desk's automatic-orders section (`src/testnet/desk.ts`), with order lists in `binance-rest.ts` (`placeOrderList`, `cancelOrderList`, `getOrderList`, `levelPassed`), `listStatus` in `binance-ws.ts` and the store's reads and writes; the hand-off in `src/broker.ts` and `src/store.ts`; the name-based ids in `src/ids.ts`, shared by the practice trader and the desk. The api's `/practice/automatic/testnet/on` and `/off`, the stop button's command to the desk, and each automatic buy's exit on the orders; the `testnet_auto` alert source in `@cip/alerts` and the analyzer; the switch (`components/auto-testnet-switch.tsx`) on the test-network page and in the automatic trading card, the decision log's test-network column and the orders' labels. Migration `0018_auto_testnet`.
- **Only Binance rules are copied**: the broker reads each switch with its strategy's rules, and a switch left on after the rules moved to another account copies nothing.
- **An exit's state** follows its halves: open once neither is still on its way (the venue's answer is applied one half at a time), done when a half sold (`sold_by`), cancelled, not placed, rejected or reset as they say.
- **Sending again**: an automatic buy, or an exit, that went unanswered and that the venue then said it never had is sent again with the same ids, but only 15 s after the first request (past its 10 s receive window), and a buy only while its setup is on.
- **When the exit is placed**: once the buy has ended, filled or with its rest cancelled when its setup ended. A part-filled buy still waiting has no exit until then.
- **Exits are cancelled only by the stop button and the kill switch**: the api answers `409` to a cancel of an exit's half, and the page offers none. The stop button also switches the copy off, so a decision not yet taken up is not sent. Neither puts an exit back.
- **The open-order count** counts an exit once, however many of its halves are live.
- **A cancel's answer** names each half by `origClientOrderId` (its `clientOrderId` is the cancel's own); the desk matches on that, or on the venue's order id.
- **The stand-in** (`test/testnet/sim.ts`) has order lists: placing, cancelling and asking for them, a stop that triggers on its last trade and sells at market, a target that rests and refuses to take, the other half expired with `OCO_TRIGGER`, `listStatus` events, and the venue's refusals. Its price check comes before "Order would trigger immediately.", so it never answers that one; the desk treats it as "a level has passed" if the venue does.
- **Not modelled**: Binance's limit on stop orders per pair (`MAX_NUM_ALGO_ORDERS`, about five on the live exchange, not checked on the test network). A sixth live exit on one pair would be refused and show "No exit". With one automatic trade per pair, it should not arise.
- **The stop button** shows while automatic practice trading is on or its practice orders are live. After switching automatic trading off, rather than stopping it, with an exit still live on the test network, the page offers no way to cancel that exit; it stays and protects the trade.
- **Measured** on the stand-in (integration): a buy sent p95 316 ms after its decision was handed over, its exit p95 424 ms after the buy filled, 20 of each (NFR-18: 3 s).
- **Not yet**: on the live test network it needs the test account's API key, and no other account trading automatically.
