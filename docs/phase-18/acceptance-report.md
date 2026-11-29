# Phase 18 · Simulated futures: acceptance report

| | |
|---|---|
| Status | **Accepted 2026-11-29** (you answered "Accept Phase 18"). All ten criteria are met on this machine. Not committed: on the branch `phase-18/simulated-futures`, cut from `745aa05` (proposal 005's approval, on top of the Phase 17 commit `54839a1`) |
| Date | 2026-11-26 (built, verified, deployed); 2026-11-29 (accepted) |
| Scope | [Implementation plan, Phase 18](../phase-0/08-implementation-plan.md#phase-18--simulated-futures) (criteria 18.1–18.10), REQUIREMENTS §11 revision 9 (TRD-24–TRD-28), [proposal 005](../proposals/005-simulated-futures-long-and-short.md) (approved 2026-11-25), [ADR 029](../adr/029-simulated-futures.md) |
| Evidence | This machine (Dell Vostro 3500: Windows 11 Pro, Docker Desktop, Node.js 26.13). The local Compose stack streams live public data from Binance and Coinbase; it was rebuilt and redeployed with Phase 18 at 10:09 local time (04:39 UTC) on 2026-11-26, and migration 0019 was applied. Every unit and integration suite was run, and the end-to-end tests ran against the redeployed stack |

## Summary

You can now practise futures: trades that gain when the price rises (a **long**) or when it falls (a **short**). They run on a simulated futures account, separate from your spot practice account.

- **The Futures (simulated) tab** on the Practice Trading page:
  - a futures account of 10,000 USDT;
  - a ticket with Long or Short, market or limit, leverage from 1× to 5× (1× by default), the size as margin or quantity, and an optional stop and target;
  - live estimates of the position's value, margin, fee and liquidation price.

  Every order and every close asks for a confirmation that shows the side, leverage, margin, value, liquidation price and fees.
- **Your positions** show the entry price, the live price, the liquidation price, the margin and the result so far. You can close all of a position at market, or part of it, or with a limit. History shows closed and liquidated positions.
- **Safety:** each position has its own margin (isolated margin), and a position can lose that margin and no more. If a trade reaches its liquidation price, the position closes at market and is marked "Liquidated".
- **Automatic futures trading** has its own card, switch and rules: long only, short only, or both, at the leverage you choose.
  - It opens a long on a confirmed bullish setup and a short on a confirmed bearish one, under the same checks as automatic spot trading.
  - It skips a trade whose stop would only trigger after liquidation.
  - Its stop button cancels entries that have not filled. Open positions keep their stops and targets.
  - "Close all" closes its positions at market.
- **"Practise this setup"** fills in a futures short on a bearish setup, and offers a futures long beside the spot buy on a bullish one.
- **Alerts:** an exit alert can now watch liquidations too, and futures fills and automatic trades say long, short or closed.

**The simulation's limits, stated on the tab:** it fills from Binance's live spot trades and order books, so there are no funding payments, there is one maintenance margin rate (0.5 %), and the trade price stands in for the mark price.

**Fees:** Binance's base-tier USDⓈ-M futures fees, read from Binance's fee page on 2026-11-26: 0.02 % for maker fills and 0.05 % for taker fills. An admin can change them.

**Nothing else changed:** spot practice, your automatic spot trading and its copy on the test network work as before. Nothing reaches an exchange, and no real money is involved.

## Acceptance criteria

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 18.1 | A user opens, adds to and closes long and short positions on the futures account, at 1×–5× leverage, with market and limit orders and an attached stop and target. The confirmation shows the side, leverage, margin, value, liquidation price and fees. End to end | **Met** | End to end on the live stack, as the test analyst: on the Futures tab, a 2× long sized by 20 USDT of margin. The confirmation showed the side, leverage, margin, trade value, liquidation price and fee to open. The long was placed and filled, shown among the open positions, and closed after its own confirmation ("Close at market"). Integration (api, 20 tests): long and short orders stored with their leverage and legs, adds, closes in full and in part, cancels, idempotency, and refusals (stop or target on the wrong side, the other side, another leverage, the balance, a pair with no futures account). Integration (broker): a long at market and its reduce-only close. Engine unit tests: adds at the average price, limits that trade at once and rest, closes in part |
| 18.2 | Futures fills follow the practice fill model for both sides: a short's limit sell fills on trades through its price, and its stop triggers on a trade at or above it. A replay gives the same fills (unit and property tests) | **Met** | Engine unit tests: a short's limit sell held its margin and fee and filled only on a trade above it; a short's stop bought at or above its price against the asks; a long's stop sold at or below its price; one trade shared between resting orders, best price first. A property test (200 random sequences of orders, closes, cancels and trades) gave identical fills, positions and balances on two engines. The broker's journal replays to the same digests, futures inputs included (integration) |
| 18.3 | The margin and the liquidation price match ADR 029's formulas. A trade through the liquidation price closes the position at market, marked "Liquidated", with the loss capped at the margin. The ledger reconciles after every fill, fee and liquidation (property tests) | **Met** | Unit tests of the formula: 5× long at 100 → 80.402010050251, 5× short → 119.402985074627, 1× long never. Engine: a 5× long liquidated by a trade at 70, through its liquidation price. The engine's market order closed it, its stop and target were cancelled, and 10.035 USDT was credited back, so it lost exactly its 20 USDT margin and its 0.05 opening fee. Property test (200 runs): after every step the ledger's sum is the balance, the balance never goes below zero, and free + held + margin = start − fees + results + credits. Integration (broker): the same liquidation stored, with the engine's order (`source = liquidation`), its fill flagged, the position "liquidated", the account 20.05 USDT lower, and the action audited |
| 18.4 | Automatic futures trading opens longs on bullish setups and shorts on bearish ones as its directions allow, at its leverage, with a stop and a target. Every decision is logged with its reason, "direction" and "liquidation" included. A replay gives the same digest | **Met** | End to end on the live stack, as the test analyst, with rules for shorts at 2×: a bearish setup appended to `an:events` became a placed short. The Futures tab's decision log showed it as a short. Engine unit tests: a bearish setup became a 5× short with a buy stop above and a buy target below, sized by its 10 USDT margin (0.5 at 100). Every skip, in its order, including `direction` and `liquidation`, and an engine refusal (`side`) recorded. Integration (broker): the short's entry and its reduce-only legs stored, the decision `placed` with `direction = short`. Replays of setups, fills, a liquidation and "Close all" gave the same digests (unit and integration) |
| 18.5 | An entry is cancelled when its setup ends before it fills. The open-trade, daily order and daily loss limits hold for futures (unit and property tests) | **Met** | Unit: a short's unfilled entry and its pending stop and target cancelled when its setup expired, and the decision says "cancelled" with the side. The open-trade limit (one trade per pair, and the most at once) and the daily order limit hold. A liquidated 500 USDT margin passed a 1 % daily loss limit and paused automatic futures trading until 00:00 UTC, measured on the futures account's starting balance |
| 18.6 | The stop button switches automatic futures trading off and cancels its unfilled entries within 5 s. Open positions keep their stops and targets, and "Close all" closes them at market | **Met** | Unit: the stop cancelled an unfilled entry with its legs, and kept the filled short's stop and target live. "Close all" cancelled the stop and target and closed the short at market, and its result counted for the day. Integration (broker): `close_auto` closed an automatic short at market with its legs cancelled, and published "closed". End to end: the stop cancelled the automatic short's entry within the poll's 15 s, as soon as the broker read it. Integration (api): stop and "Close all" answered 200 once the broker applied them, else 202 |
| 18.7 | Spot practice, automatic spot trading and its copy on the test network behave as before, and their tests pass unchanged. No futures trade is sent to the test network. The no-trading check still passes, and planted violations fail | **Met** | Every spot suite passes: the engine's 56 spot tests unchanged; the broker's spot and test-network tests (desk, automatic copy, stand-in) unchanged. End to end: Phase 14's five practice cases and Phase 17's switch case pass; Phase 16's and the rest of Phase 17's skip while your own automatic trading is on, as before. Spot messages keep their shape: `kind` and `direction` are added only to futures ones. The api's spot tests now also expect the new fields with their defaults (`kind: 'spot'`, the futures settings); no behaviour changed. The test network's switch reads spot strategies only. `check:no-trading` passes on 946 files with its planted violations. End to end: the spot routes show no futures account and refuse spot rules that carry a leverage |
| 18.8 | Every futures screen carries the practice banner and the futures label. Results are labelled as simulated, and the simulation's limits are stated | **Met** | End to end: the practice banner, *"Futures (simulated): leverage multiplies gains and losses."* and the statement of the simulation's limits on the Futures tab. The app's tests: the label and limits, the account, positions and history, and the liquidation notes |
| 18.9 | Every futures order, fill, liquidation, reset, rule change and automatic decision is audited. Fills, stops, targets and liquidations raise alerts | **Met** | Integration: `practice_position.liquidated` and `practice_auto.closed_all` (broker), and orders placed and refused with their side, leverage and reduce-only flag, resets, rule changes and `practice_auto.close_all_requested` (api). Alerts: futures fills, closes, stops and targets in words of long and short; liquidations through `practice_exit` with `liquidation`; automatic futures orders (unit tests in `@cip/alerts` and the analyzer; the analyzer's alert integration tests pass) |
| 18.10 | axe finds no serious violations. The ticket, the leverage control and the confirmation work from the keyboard | **Met** | End to end: axe found no serious or critical violations on the Futures tab with the ticket filled in. The review was opened from the keyboard (Enter), and its confirmation placed the order. The app's tests: the side, type, leverage and size controls are labelled radio groups, and Escape leaves the confirmation back to the form. A one-off axe scan of six states of the tab during the build found no violations |

## Your decisions

- **On 2026-11-25** you asked whether the platform trades futures or spot. You then asked to try futures with up and down trades, chose "Do it here", and answered three questions:
  - practice first;
  - up and down;
  - 1× to 5×.

  You then answered "Approve as written" for proposal 005 (F1–F11, REQUIREMENTS revision 9).
- **On 2026-11-26** you said "Start Phase 18" and chose "Do it here". You then chose:
  - "Yes, two commits": Phase 17 as `54839a1` and the futures documents as `745aa05`, before the new branch;
  - "Read the fee page once": Binance's USDⓈ-M fee page, read in the app's browser, which was closed right after.

## Decisions made while building

1. **Futures live inside the paper engine.** A futures book handles futures accounts, so the broker, the auto-trader and the replay tool still see one deterministic engine. The spot paths run exactly as before (ADR 029).
2. **A position's id comes from the order that opened it, and a liquidation's order id from its position.** So a replay makes the same ids, and no counter has to be stored.
3. **No close takes back more than its margin share.** Any loss beyond it is credited back (ledger reason `liquidation`). The position's realised result counts that credit, so it never shows more lost than the account lost.
4. **A close may be worth less than the pair's minimum order**, so what is left of a position can always be closed.
5. **One position per pair, with the leverage fixed when it opens.** An opening order on the other side, or at another leverage, is refused, against an open position and against a waiting opening order alike.
6. **Strategies are one per user and kind.** Commands that name one carry `kind`, and "Close all" is journalled with the market it read (`close_all`).
7. **The api checks in the futures book's own order**, so it gives the same refusal the broker would. A pair on a venue with no futures account (Coinbase) is refused without a stored row.
8. **The live channel's reconnect snapshot stays spot-only.** The futures screens fetch their own data again after a reconnect, and a test fails if they don't.
9. **Futures accounts are also allowed on the replay venue**, so the end-to-end tests can trade futures on CI's replay stack.

## Found by verification and fixed

| # | Found | Effect | Fix |
|---|---|---|---|
| 1 | The auto-trader merged the engine's orders, fills and ledger but not its positions (broker integration test) | A "Close all" closed the position in the engine, but the stored position stayed open | The merge carries positions too, and the unit test of "Close all" checks them |
| 2 | Spot automatic messages gained `kind: 'spot'` (broker integration test) | Spot's tests failed on the changed shape | `kind` and `direction` go on futures messages only |
| 3 | A liquidated position's realised result did not count the credited part of its loss (review of the app's report) | After a gap through the price, a position would show more lost than the account lost | The realised result counts the credit |
| 4 | When an automatic short's setup ended, its "cancelled" decision named the side "long" (unit test) | The decision log would show the wrong side | The trade's own side is recorded |
| 5 | Migration 0019 replaced the one-account-per-venue key, and the spot account opening still used the old one (api integration test) | Opening a spot account would fail | The opening uses the new key; a fixture in the test-network tests was moved to the new key too |
| 6 | Branch coverage below the 90 % gates in the engine (86 %) and the contracts (87.5 %) | `pnpm verify` would fail | Tests for the less common futures paths and the new contracts: 90.5 % and 93.75 % |

## Tests

- **Unit,** with coverage gates: about 1,877 tests in 18 packages, all passing. The engine has 89 tests (33 new), the contracts 115, the alerts 34 and the app 271.
- **Integration**, with coverage gates: 1,108 tests in 7 services, all passing: db 65, jobs 93, broker 130, api 732, ingestor 31, observability 19, analyzer 38. The new futures tests are the broker's 5 and the api's 20.
- **End to end**, against the redeployed live stack: `phase18.spec` passes (3 tests). The whole suite: 54 tests, 36 passed and 18 skipped, none failing.
  - The admin test failed in the first run at its sign-in step: its one-time code fell in the same 30-second window as a sign-in just before it, and the server refuses a reused code. It passes on its own.
  - The 18 skips are the usual ones:
    - the two performance measurements, which run only on purpose;
    - Phase 15's seven test-network cases, which need the test account's API key;
    - Phase 16's five cases, which wait while your own automatic trading is on;
    - four of Phase 17's cases, which need the local stand-in or no other account trading automatically.
- **Checks:** lint, types, formatting, dependency rules, `check:no-trading`, the build and the artefact scan all pass.

## Not in this phase

- **Futures on a test network:** Binance's futures test network would need a proposal of its own (proposal 005, F2).
- **The automatic futures end-to-end case runs on the live stack only.** CI's replay stack has no Binance pairs to append setups for, as with Phase 16's spec. The manual futures case and the spot check run on both stacks.
