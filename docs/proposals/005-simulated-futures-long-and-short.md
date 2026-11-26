# Proposal 005 · Simulated futures: long and short practice trades

| | |
|---|---|
| Status | **Approved 2026-11-25** ("Approve as written"), with your three answers (F2, F4, F6) and the recommended choice for each other decision. Applied to REQUIREMENTS.md (revision 9) and the Phase 0 documents. Phase 18 starts when you say "Start Phase 18". |
| Date | 2026-11-25 |
| Changed | [REQUIREMENTS.md](../../REQUIREMENTS.md) (revision 9), the [requirements analysis](../phase-0/01-requirements-analysis.md), the [implementation plan](../phase-0/08-implementation-plan.md), the [architecture](../phase-0/03-architecture.md), the [risk register](../phase-0/04-risks-and-dependencies.md), the [data model](../phase-0/05-data-model.md), the [API contracts](../phase-0/06-api-contracts.md), and a note in [ADR 021](../adr/021-practice-trading-engine-and-broker.md) and [ADR 022](../adr/022-automatic-practice-trading.md) |
| Decisions | F1–F11, in [§9](#9-decisions-for-you) |

## 1. What you asked for

On 2026-11-25 you asked whether the platform trades futures or spot, on practice balances and on Binance's test network. Both are spot: buy first and sell later, with nothing borrowed, no leverage and no short selling. Revision 8 of the requirements says so in §11: "Spot only … No margin, leverage, futures or short selling." You then asked to try futures, with trades that can gain when the price goes up and when it goes down.

You answered three questions, each with the recommended choice:

- **Where (F2):** practice first. Simulated futures on your practice account, using the prices the platform already collects. Binance's futures test network can follow later, in a proposal of its own.
- **Automatic (F6):** up and down. Automatic trading may also open short trades on bearish setups, under the same rules. A setting chooses long only, short only, or both.
- **Leverage (F4):** 1× to 5×. 1× by default, up to 5× for a trade or in your rules. A trade whose losses use up its margin is closed (liquidated).

## 2. Summary

| | Proposed |
|---|---|
| **What** | A futures practice account on Binance, separate from the spot one. You can open a **long**, which gains when the price rises, or a **short**, which gains when it falls. Each trade has 1×–5× leverage and an optional stop and target, and you can close it at any time. Automatic trading can open longs on bullish setups and shorts on bearish ones. |
| **Money** | Simulated only: a futures practice balance of 10,000 USDT (F3). No real money, and no order leaves the platform. |
| **Prices** | Fills come from Binance's live spot trades and order books, the same ones practice trading uses now, so there is no new connection. A real futures market differs a little in price, funding payments and margin rules. Every futures screen says so (F5). |
| **Safety** | Isolated margin, so a trade can lose at most the margin put into it. A trade is liquidated when its losses reach its margin. An automatic trade is placed only if its stop would fire before liquidation. |
| **What stays the same** | Spot practice, your automatic spot trading and its copy on the test network keep working as now. Automatic futures trading has its own switch, rules and limits (F7). |
| **When** | A new **Phase 18**, next, before Phase 13 (F10). Relative size: L. |

**Recommendation:** approve it with the defaults in §9.

## 3. What the platform's data shows so far

- **Bearish setups are as common as bullish ones.** On the four Binance pairs, 210 bearish and 208 bullish setups were confirmed between 17 August and 25 November 2026. This counts the live runs and the replays, each setup once.
- **Shorts would roughly triple the automatic trades.** With the default rules (a checklist score of at least 70, and target 1 at least twice the risk), 28 bearish setups qualified, against 15 bullish ones. That is about three candidate trades a week instead of one.
- These are candidates, not results. [Proposal 002](002-automatic-practice-trading.md#3-what-the-platforms-data-shows-so-far) found that most automatic buys expire before their entry is touched, and the same may hold for shorts. The counts say nothing about whether a trade would have gained or lost.
- The setups are found on spot prices. Trading their levels against the same spot prices keeps each trade's entry, stop and target on the market they came from.

## 4. How it would work

### 4.1 The futures practice account

- Each user gets a **futures practice account** on Binance, separate from the spot practice account. It has its own balance (10,000 USDT by default, which an admin can change), its own reset and its own history (F3).
- It trades the four monitored Binance pairs: BTC, ETH, SOL and PAXG against USDT.
- It holds **one position per pair**, long or short. To change sides, you close the position first.
- **Isolated margin:** each position has its own margin, and its losses can't take more than that margin. There is no cross margin.

### 4.2 Orders

- **Open a long or a short** with a market or limit order. You choose the leverage (1×–5×, 1× by default) and the size, either as margin in USDT or as a quantity. The trade's value is its margin times its leverage. The leverage is fixed when the position opens.
- **Attach a stop and a target**, one cancelling the other, as for a spot buy. For a short, the stop is above the entry and the target is below it.
- **Add to a position, close part of it, or close all of it**, at market or with a limit order. A closing order only reduces the position. It never turns a long into a short.
- **Cancel** an order that is still waiting.
- **Confirm before sending:** every manual order shows the side, leverage, margin, trade value, liquidation price and estimated fees before it is placed.
- **"Practise this setup"** works on bearish setups too: it fills in a short on the futures account. On a bullish setup you choose a spot buy, as now, or a futures long.
- Orders follow the spot pair's price step, quantity step and minimum order value. They are refused for the same reasons as spot orders: delayed or missing data, or a halted pair.

### 4.3 Margin, liquidation and results

- **Margin** is the trade's value divided by its leverage. It is taken from the free futures balance, together with the opening fee.
- **Liquidation price.** The ticket and the open position both show it. When a live trade prints at or through it, the position closes at market like a stop and is marked **"Liquidated"**. The trade loses its margin and no more, even if the closing fill is worse.
- The maintenance margin is 0.5 % of the position's value by default, and an admin can change it. With that default:
  - At 5×, a long is liquidated after a fall of about 19.6 %, and a short after a rise of about 19.4 %.
  - At 1×, a long is never liquidated, and a short only if the price about doubles.

  Binance's own rates vary by pair and by position size. The screens say so.
- **Fees** are Binance's base-tier fees for its USDⓈ-M futures. They were last known as 0.02 % for maker fills and 0.05 % for taker fills, and they will be checked against Binance's fee page, with your OK, before Phase 18 starts. An admin can change them, and each fill stores the fee it paid. A liquidation pays no extra fee beyond the taker fee.
- **Funding payments are not simulated.** A real perpetual future pays or charges them every few hours (F5).
- **Results** show the balance, the margin in use, and the realised and unrealised profit and loss after fees, per position and in total. They come from a ledger that always reconciles, as spot results do.
- **Labels:** every futures screen keeps the banner *"Practice trading: simulated orders, no real money"* and adds *"Futures (simulated): leverage multiplies gains and losses"*. Every result is labelled as simulated.

### 4.4 Automatic futures trading

- **A second card, "Automatic futures trading (simulated)",** has its own switch, rules and limits, and trades the futures account. It is off until you switch it on. Your automatic spot trading and its copy on the test network stay as they are (F7).
- **Directions:** long only, short only, or both. It opens a long on a confirmed bullish setup and a short on a confirmed bearish one. A setup on a side your rules leave out is skipped with the reason "direction".
- **The same checks, in the same order,** as automatic spot trading: pairs, patterns, whether the setup is live, data gaps, score, reward, open trades, orders a day, size and balance. For a short, the reward is (entry − target 1) ÷ (stop − entry). One check is new: **"liquidation"** skips a trade whose stop lies beyond its liquidation price, so a stop always fires first.
- **Orders:** a limit order at the setup's entry (a buy for a long, a sell for a short). It has a stop at the setup's invalidation and a target at target 1, one cancelling the other. The order is cancelled if the setup expires or is invalidated before it fills.
- **Amount (F8):** the rule's fixed amount (10 USDT by default) is the margin, so the trade's value is that amount times the leverage: 10 USDT at 1× is a 10 USDT position, and at 5× a 50 USDT position. With risk-based sizing, the calculator gives the size at your risk per trade, and the margin is that size's value divided by the leverage.
- **Leverage:** set in the rules, 1×–5×, 1× by default.
- **Limits:** the same kinds as spot. They are the most open trades (one per pair), the most orders a day, and a daily loss limit as a percentage of the futures balance, which pauses it until the next UTC day.
- **The stop button (F9)** switches it off and cancels its unfilled entries within 5 seconds. Open positions keep their stop and target, so none is left unprotected. A **"Close all"** button closes the automatic positions at market.
- As for spot, every decision is logged with its reason, and every order is labelled "Automatic", audited with its setup and rules version, and alerted. A replay of the same setups, market data and rules gives the same decisions and fills.

### 4.5 Where it runs

- In the broker, where the practice engine (Phase 14) and the auto-trader (Phase 16) already run. Both learn to hold futures positions. They stay pure, journalled and replayable, as now (TRD-03, TRD-11).
- **No new connection.** The engine uses the same live trades and order books it already reads.
- Nothing sends a futures order outside the platform. The no-trading check stays as it is, and no futures endpoint is allowed anywhere.

### 4.6 What you see

- **Practice Trading page:** a "Futures (simulated)" tab. It has the ticket (long or short, leverage, size, stop and target) and the open positions, each with its side, size, entry, current price, liquidation price, margin and unrealised result. It also shows the orders, history and results.
- **Automatic trading:** the futures card, with its switch, rules (directions and leverage) and decision log.
- **Setups:** "Practise this setup" on bearish setups too.
- **Alerts:** the practice alert kinds cover futures: an order filled, and a stop, target or liquidation reached. The automatic alert kinds cover automatic futures trades. "Notify me of automatic trades" also makes alert rules for them.

## 5. What stays forbidden

| | Why |
|---|---|
| **Real money** | REQUIREMENTS §10: no real-money trading in the initial release. Real-money futures would need a proposal of their own. |
| **Production order endpoints** | They stay forbidden everywhere, as now. |
| **Futures on a test network or exchange** | Not in this proposal (F2). Binance's futures test network would need a proposal of its own, after reading Binance's current documents with your OK. Proposal 001 found that Binance's Demo Mode needs a real Binance account. |
| **Leverage above 5×, cross margin, a long and a short on the same pair at once** | Not in this proposal |
| **Borrowing on the spot account** | Spot stays spot: buy with cash, sell what you hold |
| **Futures trades on the Spot Test Network** | The Spot Test Network is spot only. An automatic futures trade is never copied there. The "Also on the test network" switch belongs to automatic spot trading only. |
| **Futures on Coinbase** | Futures only on the Binance account |
| **The AI deciding trades** | Unchanged from proposal 002: the AI may explain a trade, never make one |
| **Trading for other users** | Each user's switch trades only their own futures account. Nobody, admins included, can switch it on for someone else. |

## 6. Requirement changes (revision 9)

| Where | Today (revision 8) | Proposed |
|---|---|---|
| Main objective | "Practice trading: buying and selling with simulated orders and no real money (see 11)" | "Practice trading: buying and selling with simulated orders and no real money, on spot and, on Binance, simulated futures with long and short trades (see 11)" |
| §3.7 | "… It can fill in a practice order ticket (see 11), which the user reviews and submits." | "… It can fill in a practice order ticket (see 11), spot or futures, for bullish and bearish setups, which the user reviews and submits." |
| §6, Practice Trading | "the practice account, order ticket, open orders, positions, balances, history, and profit and loss after fees, all labelled as simulated (see 11)" | The same, "for the spot and the futures practice accounts" |
| §8 | "Practice order filled; practice stop or target reached (see 11)." | "Practice order filled; practice stop, target or liquidation reached (see 11)." |
| §11, accounts | — | New bullet: "Each user also has a futures practice account on Binance, with its own balance (10,000 USDT by default), reset and history (revision 9)." |
| §11, orders | "Spot only, on every monitored pair: buy with cash, sell what you hold. No margin, leverage, futures or short selling." | "Spot on every monitored pair: buy with cash, sell what you hold. On the Binance pairs, simulated futures too (revision 9): open a long or a short with 1×–5× leverage on isolated margin, add to it, close it, and attach a stop and target. No borrowing on spot, no cross margin, no leverage above 5×, and no futures on any test network or exchange." |
| §11, new block "Simulated futures (revision 9)" | — | Margin and liquidation (the loss capped at the margin, the liquidation price shown, a close at market on a trade through it, marked "Liquidated"); fills from Binance's spot trades and order books; no funding payments; fees; the futures label; the simulation's limits stated |
| §11, automatic practice trading | "It acts only on confirmed bullish setups that match the user's rules …" | "On the spot account it acts only on confirmed bullish setups that match the user's rules … On the futures account (revision 9) it opens a long on a confirmed bullish setup and a short on a confirmed bearish one, as the user's rules allow (long only, short only, or both), at the leverage they set, and skips a trade whose stop lies beyond its liquidation price." |
| §11, out of scope | — | "No futures on any test network or exchange: simulated futures stay on practice balances (revision 9)." |
| Data model | `practice_accounts`, `practice_orders`, `practice_ledger`, `practice_strategies`, `practice_auto_decisions` | Accounts gain a kind (spot or futures). A new `practice_positions` table holds the account, pair, side, quantity, entry price, leverage, margin, liquidation price and status. Orders gain "reduce only" and the leverage. The ledger gains the reasons margin, realised result and liquidation. Strategies gain the account kind, directions and leverage. Decisions gain the direction. |
| Final acceptance criteria | — | New: "Let users practise futures, long and short with 1×–5× leverage, on a simulated futures account, by hand or automatically under their own rules." |
| Glossary | — | Long, short, leverage, isolated margin, liquidation, futures (simulated) |
| §10 | "Do not implement real-money trading in the initial release." | Unchanged |

New and changed requirements in the analysis:

| ID | Requirement |
|---|---|
| TRD-24 | A simulated futures practice account per user, on Binance: its own balance (10,000 USDT by default), audited reset and history. One position per pair, long or short, on isolated margin with 1×–5× leverage |
| TRD-25 | Futures orders: market and limit orders to open a long or a short, to add to one or to close it (reduce only), an attached stop and target that cancel each other, and cancelling. Fills follow TRD-03 on Binance's live spot trades and order books, for both sides; fees are configurable and stored with every fill. Deterministic and replayable |
| TRD-26 | Margin, liquidation and results: margin is the value divided by the leverage. The liquidation price is shown, and a trade through it closes the position at market, marked "Liquidated", with the loss capped at the margin. The ledger always reconciles. Every futures screen carries the futures label and states the simulation's limits (spot prices, no funding, one maintenance rate) |
| TRD-27 | Automatic futures trading: its own switch, off by default, and its own rules (TRD-09's, plus directions and leverage) and limits. Longs on confirmed bullish setups and shorts on confirmed bearish ones, with the skip reasons "direction" and "liquidation". A limit order at the entry with a stop and a target, cancelled when the setup ends first. The stop button cancels unfilled entries within 5 s and keeps the open positions' stops and targets; "Close all" closes them. Logged, labelled, audited and alerted as TRD-10; deterministic as TRD-11 |
| TRD-28 | Spot stays as it is. No futures trade is sent to any test network or exchange, and the test-network switch belongs to automatic spot trading only |
| TRD-09 | "It acts on confirmed bullish setups only" becomes "On the spot account, it acts on confirmed bullish setups only (on the futures account, see TRD-27)" |
| SEC-04, out of scope | Adds "simulated futures from revision 9 (TRD-24–28)" |
| NFR-16, NFR-17 | Unchanged, and they now cover futures orders, liquidations and automatic futures orders too |

## 7. Phase 18 in the implementation plan

Order of work: 0–8, then 14, then 16, then 9–12, then 15, then 17, then **18**, then 13. Phase 13 stays last so that its security review, load test and soak test cover futures too.

| # | Criterion | Covers |
|---|---|---|
| 18.1 | A user opens, adds to and closes long and short positions on the futures account, at 1×–5× leverage, with market and limit orders and an attached stop and target. The confirmation shows the side, leverage, margin, value, liquidation price and fees. End to end. | TRD-24, TRD-25 |
| 18.2 | Futures fills follow the practice fill model for both sides: a short's limit sell fills on trades through its price, and its stop triggers on a trade at or above it. A replay gives the same fills (unit and property tests). | TRD-25 |
| 18.3 | The margin and the liquidation price match ADR 029's formulas. A trade through the liquidation price closes the position at market, marked "Liquidated", with the loss capped at the margin. The ledger reconciles after every fill, fee and liquidation (property tests). | TRD-26 |
| 18.4 | Automatic futures trading opens longs on bullish setups and shorts on bearish ones as its directions allow, at its leverage, with a stop and a target. Every decision is logged with its reason, "direction" and "liquidation" included. A replay gives the same digest. | TRD-27 |
| 18.5 | An entry is cancelled when its setup ends before it fills. The open-trade, daily order and daily loss limits hold for futures (unit and property tests). | TRD-27 |
| 18.6 | The stop button switches automatic futures trading off and cancels its unfilled entries within 5 s. Open positions keep their stops and targets, and "Close all" closes them at market. | TRD-27 |
| 18.7 | Spot practice, automatic spot trading and its copy on the test network behave as before, and their tests pass unchanged. No futures trade is sent to the test network. The no-trading check still passes, and planted violations fail. | TRD-28, TRD-05, TRD-14 |
| 18.8 | Every futures screen carries the practice banner and the futures label. Results are labelled as simulated, and the simulation's limits are stated. | TRD-26, TRD-06 |
| 18.9 | Every futures order, fill, liquidation, reset, rule change and automatic decision is audited. Fills, stops, targets and liquidations raise alerts. | TRD-26, TRD-27 |
| 18.10 | axe finds no serious violations. The ticket, the leverage control and the confirmation work from the keyboard. | NFR-10 |

## 8. New risks

| ID | Risk | L | I | Mitigation |
|---|---|---|---|---|
| R47 | Simulated futures differ from a real futures market: spot prices instead of futures prices, no funding payments, and one maintenance margin rate | H | L | Stated on every futures screen; results labelled as simulated; a later test-network proposal would use a real futures market |
| R48 | Leverage and short trades are taken as advice, as expected performance, or as a step toward real-money futures | M | H | Labels; results never presented as performance; real money stays out (§10); real-money futures would need a proposal of their own |
| R49 | A margin or liquidation error leaves a negative balance or a ledger that doesn't reconcile | M | M | Isolated margin with the loss capped at the margin; ledger reconciliation and property tests; replay digests |
| R50 | About three times as many automatic trades crowd the daily limits or blur the spot results | L | L | A separate futures account, card, limits and results |

## 9. Decisions for you

All eleven were approved on 2026-11-25: F2, F4 and F6 as you had chosen them, and the others as recommended.

| # | Decision | Recommendation |
|---|---|---|
| F1 | Add simulated futures with long and short trades, with the requirement changes in §6 | Yes, on practice balances only |
| F2 | Where | **Chosen 2026-11-25:** practice first. Binance's futures test network later, in a proposal of its own |
| F3 | The account | A separate futures practice account on Binance: 10,000 USDT by default, with its own reset and history. The spot account stays as it is |
| F4 | Leverage | **Chosen 2026-11-25:** 1× to 5×, 1× by default; isolated margin only |
| F5 | Prices, funding and fees | Fills from Binance's live spot trades and order books, as practice does now. No funding payments. Binance's base-tier futures fees, checked with your OK before Phase 18 starts, and a maintenance margin of 0.5 %, both configurable by an admin. All of this stated on screen |
| F6 | Automatic trading | **Chosen 2026-11-25:** up and down: longs on bullish setups and shorts on bearish ones, with a setting for long only, short only, or both |
| F7 | The automatic card | A second card, "Automatic futures trading (simulated)", with its own switch, rules and limits. Automatic spot trading and its test-network copy are unchanged. Both may act on the same bullish setup |
| F8 | The amount | The fixed amount (10 USDT by default) is the margin, so the trade's value is the amount times the leverage. Risk-based sizing gives the calculator's size, with the margin equal to its value divided by the leverage |
| F9 | The stop button | It switches automatic futures trading off and cancels its unfilled entries within 5 s. Open positions keep their stops and targets, and a "Close all" button closes them at market |
| F10 | When | A new Phase 18, next, before Phase 13, which stays last for its security review and load tests |
| F11 | Real money | Unchanged: not in the initial release. Real-money futures would be a separate proposal |

## 10. What happens when you approve

1. Done on 2026-11-25: REQUIREMENTS.md is at revision 9 with the changes in §6. The Phase 0 documents listed at the top are updated, and ADR 021 and ADR 022 have a note pointing here. Nothing is committed until you ask.
2. Binance's futures fee page is read once, with your OK, to confirm the fees in F5.
3. Phase 18 starts when you say "Start Phase 18". It begins with ADR 029 (the futures engine: positions, margin and liquidation, fills for both sides, and the auto-trader's directions), and ends with an acceptance report, like every other phase.
