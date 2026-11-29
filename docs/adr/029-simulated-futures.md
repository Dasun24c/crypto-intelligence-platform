# ADR 029: Simulated futures: isolated-margin positions inside the paper engine, filled from spot data, with automatic shorts

- Status: accepted (Phase 18)
- Date: 2026-11-26
- Context:
  - [proposal 005](../proposals/005-simulated-futures-long-and-short.md), approved 2026-11-25 (decisions F1–F11);
  - [REQUIREMENTS §11](../../REQUIREMENTS.md) revision 9 ("Simulated futures"), TRD-24–TRD-28 in the [requirements analysis](../phase-0/01-requirements-analysis.md);
  - [ADR 021](021-practice-trading-engine-and-broker.md) (the paper engine and the broker) and [ADR 022](022-automatic-practice-trading.md) (the auto-trader);
  - Binance's USDⓈ-M futures fee page, read once on 2026-11-26 with your OK: the base tier ("Regular User") pays 0.0200 % maker and 0.0500 % taker on USDT-margined contracts.

## Context

Practice trading is spot only: a buy spends quote, a sell gives back what was bought, and nothing is borrowed. Proposal 005 adds a second kind of practice account on Binance, where a user holds **positions** that gain when the price rises (long) or falls (short), with 1×–5× leverage on isolated margin. These positions fill from the same live spot trades and books, and nothing leaves the platform. Automatic trading may also open shorts on bearish setups.

The engine, the broker's journal and the replay tool are built around one deterministic reducer (ADR 021). Futures must keep that: the same inputs give the same fills, decisions and positions. And spot must not change at all: its fills, decisions and replay digests stay the same (criterion 18.7).

## Decision

### One engine, two kinds of account

The futures logic is a separate class, `FuturesBook` (`packages/paper-engine/src/futures.ts`). `PaperEngine` holds one and hands it every call for a futures account: `load`, `place`, `cancel`, `reset`, `trade`, `isLive`, `account`, `needsBook`. So the broker, the auto-trader and the replay tool still talk to one engine, and journal entries keep their shape. The spot paths run exactly as before. Futures orders and positions live only in the futures book. A shared counter gives every order its time priority.

An account has a `kind`: `spot` (the default, and every account written before Phase 18) or `futures`. A futures account:
- is on Binance, or on the replay venue for tests;
- holds USDT;
- starts at the futures starting balance (10,000 USDT, an admin setting);
- resets like a spot account (live orders cancelled, open positions closed at no cost, a new period).

Its available balance is the sum of its ledger entries, as for spot. Margin and the holds of waiting orders leave the available balance and come back when released.

### Positions

- **One position per account and pair**, long or short (one-way mode). A position holds:
  - its side and quantity, and the average entry price;
  - the leverage, fixed when it opens (1–5);
  - its margin, the sum of each opening fill's value divided by the leverage, minus what closes released;
  - its liquidation price, its realised result, its fees, and its status (`open`, `closed`, `liquidated`).
- Its id is derived from the account, the pair, the period and the number of positions opened there before, so a replay makes the same ids.
- **The liquidation price** comes from the maintenance margin rate *m* (0.5 % by default, an admin setting), with entry *E* and leverage *L*:
  - long: *E* (1 − 1/*L*) ÷ (1 − *m*);
  - short: *E* (1 + 1/*L*) ÷ (1 + *m*).

  These follow from margin + unrealised result = *m* × value, because every opening fill of a position uses the same leverage. It is rounded to 12 decimals. A long at 1× is never liquidated, since its price is 0.

### Orders

- **Opening**: a market or limit buy opens or adds to a long; a sell opens or adds to a short. Each carries its leverage. The engine refuses an opening order on the other side of an open position or of a live opening order (`side`), and one whose leverage differs from theirs (`leverage`).
- **Reducing** (`reduceOnly`): a market or limit order on the other side of an open position. It holds nothing, and fills at most what the position still holds. Without a position it is refused (`no_position`).
- **Stop and target**: an opening order may carry them, as on spot. They are reduce-only orders on the other side, one cancelling the other, and follow what the entry has filled. For a long, the stop is a sell that triggers at or below its price and the target a sell limit; for a short, the stop is a buy that triggers at or above its price and the target a buy limit. When a position closes, its remaining reduce-only orders are cancelled.
- **What an opening limit order holds**: its quantity × its limit × (1/*L* + the higher fee), until it fills or ends. A market order, and the part of a limit order that trades at once, is checked against the book first: its margin and taker fee, plus the hold of any rest, must fit the available balance (`insufficient_balance`).
- **The fill model is ADR 021's**, for both sides:
  - a market order walks the book;
  - a resting limit fills only on a trade strictly through its price (a buy below it, a sell above it), at its price, up to the traded quantity;
  - a stop triggers on a trade at or through its price, then walks the book.

  Fees are the futures maker and taker rates (`settings.futures.fees`; defaults 0.02 % and 0.05 %), stored with every fill. The spot pair's price step, quantity step and minimum order value apply, and the same refusals as spot (TRD-07).

### What each fill does to the ledger

- **An opening fill** of *q* at *p*:
  - releases the hold for *q*;
  - takes the margin *q·p/L* (`margin`, negative) and the fee (`fee`);
  - adds *q* to the position at the new average price, and recomputes the margin and the liquidation price.
- **A reducing fill** of *q* (at most the position) at *p*:
  - releases the margin's share *margin × q/Q* (`margin`, positive);
  - books the result, (*p* − *E*) *q* for a long or (*E* − *p*) *q* for a short (`realised`);
  - takes the fee (`fee`).

  **No close takes back more than its margin share.** When the margin share plus the result minus the fee is below zero, the difference is credited back (`liquidation`). So a gap through the price never takes the account below what it set aside. The position's realised result counts that credit too, so after its fees it never shows more lost than the account lost.

### Liquidation

On every trade of a pair, before its resting orders, each open futures position whose liquidation price the trade reaches is liquidated:
- **Which trade:** for a long, a trade at or below the liquidation price; for a short, one at or above it.
- **What it cancels:** the position's reduce-only orders.
- **The close:** an engine-made market order (id derived from the position, source `liquidation`) closes the whole position. It fills against the book with the taker fee, or at the trade's price when no book is at hand.
- **The result:** the position ends `liquidated`, and the account gets back its margin plus the result minus the fee, but never less than zero (the `liquidation` credit above). A liquidation pays no other fee.

`needsBook` is true for a pair with an open futures position or a live futures stop.

### Refusal reasons, ledger reasons and order sources

- New refusal reasons: `leverage`, `side`, `no_position`.
- New ledger reasons: `margin`, `realised`, `liquidation`.
- New order source: `liquidation`.

### Determinism and replay

- The broker's `load` entry carries the futures accounts (with their kind) and the open positions.
- The configuration it journals (`EngineConfig`) carries the futures fees and the maintenance margin rate.
- A liquidation's fills are digested like any fill. Positions follow from the fills, so they add no digest lines.
- A new journal kind, `close_all`, carries the automatic futures "Close all" (below) with the market it read.

So `cip-broker replay` checks futures too.

### Automatic futures trading

- **Strategies.** A strategy has a kind: `spot` (every existing one) or `futures`. Each user may have one of each, and the commands that name a strategy carry its kind. A futures strategy's rules add:
  - `directions`: `long`, `short`, or both; at least one;
  - `leverage`: 1–5, 1 by default.
- **What it decides on.** Confirmed bullish setups become longs and confirmed bearish ones become shorts. A spot strategy still never sees a bearish setup.
- **Checks, in this order:** paused, pair, pattern, **direction**, not live, data gap, score, reward, **liquidation**, open trades, daily orders, size, balance.
  - Reward uses the side's levels: for a short, target 1 < entry < invalidation, and reward = (entry − target) ÷ (stop − entry).
  - `liquidation` skips a trade whose stop lies at or beyond the liquidation price its entry and leverage give.
- **Size.**
  - The fixed amount is the margin, so the quantity is amount × *L* ÷ entry.
  - With risk-based sizing, the position-size calculator works on the distance between the entry and the stop.
  - Both are rounded down to the step and capped at what the free balance covers: entry × (1/*L* + the higher fee) per unit.
- **Orders.** A limit buy (long) or sell (short) at the entry, with the rules' leverage, and a reduce-only stop at the invalidation and target at target 1. The entry is cancelled when the setup ends before it fills.
- **The stop control** switches it off and cancels the entries not yet filled. Open positions keep their stops and targets.
- **"Close all"** (`close_auto` command, `close_all` journal input) cancels the automatic positions' stops and targets, and closes each position with a reduce-only market order. Like any automatic order, it is placed by the auto-trader and stored with source `auto`.
- **The day's result** counts a futures trade's realised result: the closing fills against the opening fills' average, less the fees on both. For a short, the opening fills are the sells. The daily loss limit is the futures account's starting balance × `dailyLossPct`.

### The broker and the store

- Migration 0019 adds:
  - the account `kind`, with `UNIQUE (user_id, venue_id, kind)`;
  - `trading.positions`;
  - `reduce_only` and `leverage` on orders;
  - the new ledger reasons, order source and journal kind;
  - the strategy `kind`, with `UNIQUE (user_id, kind)`;
  - the decision's `direction`.
- The broker inserts engine-made liquidation orders as `new` before applying the engine's changes, as it does automatic orders, and upserts the positions an input changed.
- `practice:events` gains `practice.position`.
- The futures settings join the `app.settings` key `practice` (`futures`: fees, starting balance, maintenance margin rate), with defaults when absent.

### The api and the app

- The routes are the planned `/practice/futures/*` and `/practice/automatic/futures/*` ([API contracts](../phase-0/06-api-contracts.md)). The api checks what it can before storing an order (pair, side, leverage, balance, rules). The broker checks again when it takes the order up.
- The Practice Trading page gains a "Futures (simulated)" tab and an automatic futures card. Every futures screen carries the practice banner and *"Futures (simulated): leverage multiplies gains and losses"*, and states the simulation's limits.

## Consequences

- **The simulation's limits, stated in the app:**
  - spot prices stand in for futures prices, and a trade price stands in for the mark price;
  - no funding payments;
  - one maintenance margin rate instead of Binance's tiers;
  - no liquidation fee beyond the taker fee;
  - a liquidation fills on the spot book.
- **Spot is untouched.** Its paths in the engine and the auto-trader run as before, and its tests and replay digests pass unchanged.
- **Accounting stays exact.** Margin and results are exact decimals in the same ledger. No close or liquidation takes an account below zero, and the ledger reconciles after every fill (property tests).
- **The test network never sees futures.** A futures decision is never handed to the test-network desk, and `check:no-trading` is unchanged.
- **Load:** a pair with an open futures position needs its book on every trade, as one with a live stop already does.
