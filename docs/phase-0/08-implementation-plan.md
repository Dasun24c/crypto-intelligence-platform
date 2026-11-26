# 08 · Implementation plan and acceptance criteria

| | |
|---|---|
| Status | Approved 2026-11-10 (Phase 0 sign-off, recommended defaults). Amended 2026-11-13: Phase 14 added, and Phase 15 drafted for a later decision ([proposal 001](../proposals/001-trading.md)). Amended 2026-11-15: Phase 16 added ([proposal 002](../proposals/002-automatic-practice-trading.md)). Amended 2026-11-22: Phase 15 approved, with its requirements (TRD-12–TRD-20) and final criteria. Amended 2026-11-22: Phase 17 added ([proposal 004](../proposals/004-automatic-test-network-trading.md)), with its requirements (TRD-21–TRD-23, NFR-18). Amended 2026-11-25: Phase 18 added ([proposal 005](../proposals/005-simulated-futures-long-and-short.md)), with its requirements (TRD-24–TRD-28). |
| Date | 2026-11-09 |
| Rule | One phase at a time. A phase starts only after the previous phase's acceptance report is approved. |

Requirement IDs (MD-, GLD-, TA-, SMC-, AI-, VIZ-, UI-, WH-, AL-, WD-, SEC-, ENG-, TRD-, NFR-) refer to the [requirements analysis](01-requirements-analysis.md).

## How every phase is accepted

**Definition of done (applies to every phase)**

- Work is merged to `main` through reviewed pull requests. CI is green and coverage gates are met.
- Documentation is updated: ADRs, the rulebook if any rule changed, the API contracts if any endpoint changed.
- Migrations are forward-only and have been run against a copy of staging data.
- There are no open critical or high-severity bugs.

**Acceptance report.** Each phase ends with a report listing every criterion below, with its evidence: test run links, logs, recordings or screenshots. A demo follows, then your approval.

## Overview

| Phase | Name | Relative size | Main outcome |
|---|---|---|---|
| 0 | Analysis and design | — | These documents, approved |
| 1 | Foundations | L | Monorepo, CI, Docker stack, authentication, RBAC, audit log, web and desktop shells |
| 2 | Market data | XL | Live, gap-free data from both venues, including PAXG specifics |
| 3 | Technical analysis | M | Validated indicators |
| 4 | SMC structure and liquidity | L | Swings, structure, ranges, liquidity, sweeps; deterministic engine runtime |
| 5 | SMC points of interest | M | Order blocks, FVGs, supply/demand, fill tracking |
| 6 | Patterns, checklist and outcomes | L | The four pattern state machines, scoring, outcome tracking |
| 7 | Charts, Setup Scanner and calendar | L | Liquidity Map, Setup Scanner, economic calendar, blackout windows |
| 8 | Alerts and notifications | M | Rules, inbox, web and desktop notifications |
| 14 | Practice trading | L | Buying and selling with simulated orders filled from live market data; no real money and no exchange connection |
| 16 | Automatic practice trading | M | A user's own rules place practice orders on confirmed setups, within their limits; practice balances only |
| 9 | AI intelligence | M | Grok analysis with grounding validation and budget control |
| 10 | 3D visualization | M | Brain driven by real system activity |
| 11 | Whale Tracker | M | Exchange-flow view and on-chain monitoring |
| 12 | Historical analytics and replay UI | M | Outcome statistics, replay comparison, exports |
| 15 | Exchange test networks | L | Orders on Binance's Spot Test Network, with test funds, from the Practice Trading page; keys made and kept on the server; Coinbase format checks. Approved 2026-11-22. |
| 17 | Automatic trading on the test network | M | For users who switch it on, each automatic practice buy is also placed on Binance's Spot Test Network, with its exit held by the test exchange; test funds only. Approved 2026-11-22. |
| 18 | Simulated futures | L | Long and short practice trades with 1×–5× leverage on a separate simulated futures account, by hand or automatically (longs on bullish setups, shorts on bearish ones); practice balances only. Approved 2026-11-25. |
| 13 | Hardening and release | L | Security review, load and soak tests, signed desktop builds, operations docs |

Sizes are relative (M ≈ 1×, L ≈ 1.5–2×, XL ≈ 2.5–3×). Calendar estimates come with the Phase 1 plan, once team size is known.

**Order of work (amended 2026-11-13, 2026-11-15, 2026-11-22 and 2026-11-25).** The rows above are in the order they are built: 0–8, then 14, then 16, then 9–12, then 15, then 17, then 18, then 13. Phase numbers are names: the new phases got new numbers so that nothing already written had to be renumbered. Phase 13 stays last so that its security review, load test and soak test cover trading.

---

## Phase 0 — Analysis and design

| # | Criterion |
|---|---|
| 0.1 | Requirements analysis, feasibility, architecture, risks and dependencies, data model, API contracts, SMC rulebook and this plan are delivered |
| 0.2 | The decisions in the [index](README.md#decisions-needed) are answered or explicitly deferred |
| 0.3 | You approve Phase 0 |

## Phase 1 — Foundations

**Scope**

- Monorepo, tooling, CI pipeline and Docker Compose (TimescaleDB, Valkey, Caddy).
- Config validation; logging, metrics and tracing skeleton.
- Migration framework and the `app` schema.
- Authentication (login, MFA, refresh rotation), RBAC, audit log with hash chain, minimal user administration.
- Web and desktop shells sharing `packages/app`, the dark design system base, a System Health skeleton and ADRs 001–012.
- Toolchain spikes: TypeScript 7 with NestJS decorators, Valkey with BullMQ, native modules on Node 26.

| # | Criterion | Covers |
|---|---|---|
| 1.1 | From a fresh clone, one documented command starts the dev stack, and every service reports healthy within 3 minutes | ENG-01 |
| 1.2 | CI runs lint, typecheck, dependency rules, tests, build and a Playwright smoke test on every pull request. A deliberate violation of each check fails the pipeline. | ENG-01 |
| 1.3 | Login works in the web app and in desktop development builds on Windows and macOS. Admins can't log in without MFA. Reusing a rotated refresh token revokes its whole family (integration test). | SEC-02 |
| 1.4 | An automated test calls every endpoint with every role, and the results match the RBAC matrix | SEC-02 |
| 1.5 | Logins (success and failure) and user changes are audited. The hash chain verifies, and the application role can't update or delete audit rows (test). | SEC-02 |
| 1.6 | A CI scan of the built web and desktop artefacts finds no secrets or server environment names | SEC-01 |
| 1.7 | Toolchain pins are confirmed and recorded in ADRs: Node version, TypeScript version (NestJS decorators verified), Valkey passing the BullMQ integration tests (or Redis chosen instead) | ENG-01 |
| 1.8 | Unsigned Tauri bundles build in CI for Windows x64 and macOS universal | WD-01 |

## Phase 2 — Market data

**Scope**

- Binance and Coinbase adapters, plus the replay venue and the message recorder.
- Candle builder (1m to 1d) with micro volume profiles.
- Order books, depth metrics and snapshots.
- Gap and delay detection, backfill, pair-status polling, instrument administration.
- Gold closure calendar, cross-venue spread, large-trade and wall detection.
- Retention policies; market WebSocket channels.
- Basic Command Center, Market Activity and System Health feed views.

| # | Criterion | Covers |
|---|---|---|
| 2.1 | All 9 pairs stream trades, books and tickers. Live prices update in the UI at least once per second. | MD-01 |
| 2.2 | Over 24 h, Binance 1m, 1h, 4h and 1d candles exactly equal the venue's REST klines. Coinbase 1m, 1h and 1d candles match REST candles for every interval with trades, and flat zero-volume candles exist for the rest. | MD-03 |
| 2.3 | Book sequence validation is active. An injected sequence gap triggers a resync within 5 s. Depth metrics are stored every second. | MD-01, MD-08 |
| 2.4 | Chaos tests with 30 s and 10 min network cuts: reconnect ≤ 10 s after the network returns, gap recorded, backfill ≤ 60 s, and no duplicate or missing 1m candles afterwards | MD-04–06, NFR-03 |
| 2.5 | A silent stream is detected within the NFR-04 bound. An injected 3 s latency raises "delayed". | MD-05 |
| 2.6 | 24 h staging soak: no unrepaired gaps, except venue outages recorded as unrepairable with evidence | MD-05, MD-06 |
| 2.7 | An instrument added through the admin API streams without a restart and backfills its history. Disabling it stops its feed. A delisting simulated on the replay venue stops the feed and raises a health alert. | MD-02, MD-07 |
| 2.8 | PAXG candles inside closures are flagged, checked against the generated closure table for a full week. The cross-venue spread uses the USDT-USD conversion and is visible in the UI. | GLD-01, GLD-02, GLD-04 |
| 2.9 | Large trades (merged per taker order) and walls are detected and stored correctly on replay fixtures with known answers | WH-01 |
| 2.10 | NFR-01 latency is measured and met | NFR-01 |
| 2.11 | End-to-end tests in CI use only the replay venue. The nightly live smoke test passes. | ENG-01 |

## Phase 3 — Technical analysis

**Scope**

- The `indicators` package, with streaming and batch versions of each indicator.
- The TA-Lib reference-data tool.
- Indicators running inside analyzer runs, with their API and WebSocket channels.
- The Technical Analysis page.

| # | Criterion | Covers |
|---|---|---|
| 3.1 | RSI, MACD, EMA and ATR match TA-Lib reference output within 1e-9 relative error after the documented warm-up, on 3 instruments × 3 timeframes × 10,000 candles | TA-01, TA-04 |
| 3.2 | VWAP matches hand-verified fixtures exactly, including the 00:00 UTC anchor reset | TA-01 |
| 3.3 | Volume-anomaly and trend detection pass labelled positive and negative fixtures | TA-02, TA-03 |
| 3.4 | Streaming and batch implementations give identical results on the same data (property test) | TA-04 |
| 3.5 | Indicator values are published ≤ 1 s (p95) after candle close. A script confirms the values shown in the UI equal the API's. | NFR-02 |

> **Decided 2026-11-11.** For 3.5 and NFR-02, "candle close" is the moment the candle is final in the platform: the ingestor's `md:candles` entry announcing it. The venue's minute boundary is not the starting point. Coinbase candles, built from trades, become final 2 s after the boundary (the late-trade grace, architecture §5.4), and that grace stays. Measured in Phase 3: p95 114 ms from final candle to published indicators ([Phase 3 report](../phase-3/acceptance-report.md#35-publishing-and-the-ui)).

## Phase 4 — SMC structure and liquidity

**Scope**

- Engine runtime: actors, leases, checkpoints, gap pause, warm-up, runs, event log, digests.
- Swings, BOS/CHOCH/MSS, displacement, ranges and all liquidity level types.
- Sweeps, false breakouts and breakouts, with thin-book and underlying-closed flags.
- Development-only labelling page and labelled fixtures.

| # | Criterion | Covers |
|---|---|---|
| 4.1 | Golden fixtures for every concept in rulebook §2–§3 pass, at the minimum coverage in rulebook §12 | SMC-01, SMC-02 |
| 4.2 | The prefix-stability (no-repaint) property test passes for 1,000 random cut points per fixture | SMC-09 |
| 4.3 | Replaying a stored 7-day period reproduces the live run's digest exactly | NFR-14 |
| 4.4 | Killing the active analyzer mid-run: a standby takes over the lease, and the final digest equals an uninterrupted run | SMC-09 |
| 4.5 | An injected data gap pauses analysis, the UI shows "paused: data gap", and analysis resumes after repair with no published detection changed | MD-06 |
| 4.6 | Engine step p95 ≤ 2 ms; candle close → detections published p95 ≤ 2 s | NFR-02 |
| 4.7 | Thin-book and underlying-closed flags behave as specified on PAXG fixtures | GLD-02, GLD-03 |

## Phase 5 — SMC points of interest

**Scope**: order blocks, FVGs, supply/demand zones, touches, fill percentage, invalidation, internal/external labels.

| # | Criterion | Covers |
|---|---|---|
| 5.1 | Golden fixtures for rulebook §4 pass | SMC-03 |
| 5.2 | Fill percentages and status transitions match fixture expectations | SMC-03 |
| 5.3 | Prefix stability and replay digests still pass with POIs enabled | SMC-09, NFR-14 |

## Phase 6 — Patterns, checklist and outcomes

**Scope**

- Pattern state machines 1–4 with their variants; sweep-anchored MSS.
- Entry zones, hypothetical levels, checklist and score, quality flags.
- Outcome tracking (MFE/MAE, 1m ambiguity resolution).
- Setups API and WebSocket channel; the position-size calculator in `domain`.

| # | Criterion | Covers |
|---|---|---|
| 6.1 | Every pattern and variant passes ≥ 5 positive fixtures per direction and 5 near-misses, including the cards' warnings as negative cases: equal highs alone, an HTF order-block touch alone, a double sweep without MSS | SMC-04 |
| 6.2 | Every transition is stored with its candle, reason and evidence. No transition leaves `resolved` (property test). | SMC-04 |
| 6.3 | Checklist credits and scores match fixtures. A setup failing a mandatory item never reaches `confirmed`. | SMC-05 |
| 6.4 | R:R and position-size results match hand-computed examples, including decimal edge cases | SMC-06 |
| 6.5 | MFE/MAE in R are correct on fixtures, and ambiguous candles are resolved with 1m data | SMC-08 |
| 6.6 | PAXG setups that form during a gold-market closure stay "Watching" with default settings | GLD-03 |
| 6.7 | Over a 7-day staging run, every setup can be traced through the API from its transitions down to its candles | SMC-04 |

## Phase 7 — Charts, Setup Scanner and calendar

**Scope**

- Liquidity Map: charts with SMC overlays, closure shading and the chart library's attribution.
- Setup Scanner and setup detail, including the checklist, R:R and the position-size calculator.
- Technical Analysis charts.
- Economic calendar: FRED and BEA sync, manual FOMC entries, standard release times, blackout windows feeding checklist item 8.

| # | Criterion | Covers |
|---|---|---|
| 7.1 | Overlay parity: an automated test compares what the chart drew (via a test hook) with the overlay API for the same window, and they match 100% | UI-01 |
| 7.2 | The Setup Scanner filters and sorts correctly. Each setup shows its checklist, score, hypothetical levels, R:R and the disclaimer. | SMC-05, SMC-06 |
| 7.3 | The next 60 days of CPI, Employment Situation, GDP, PCE and FOMC events are present with times. The sync is idempotent. Fixtures show the blackout window changing checklist item 8. | SMC-07 |
| 7.4 | An automated text scan finds no "XAUUSD" label anywhere in the UI. Closures are shaded on PAXG charts. | GLD-02, GLD-05 |
| 7.5 | axe checks find no serious violations on the new pages, and keyboard navigation works | NFR-10 |

## Phase 8 — Alerts and notifications

**Scope**: the rule engine for every condition type, de-duplication, cooldowns, quiet hours, the notifications queue, in-app inbox, web and desktop notifications, Alert Center, and the summary of missed alerts.

| # | Criterion | Covers |
|---|---|---|
| 8.1 | Every condition type has unit tests and an end-to-end test from source event to delivered notification | AL-01 |
| 8.2 | Native notifications appear on the Windows and macOS builds (manual checklist with a recording) | WD-01 |
| 8.3 | 100 identical triggers inside the cooldown produce exactly one notification | AL-01 |
| 8.4 | Alerts fired while a client is offline appear in its inbox after reconnecting. The desktop app shows one summary notification. | WD-01 |
| 8.5 | Alerts from catch-up processing are labelled "late" | SMC-09 |
| 8.6 | The rule test endpoint correctly lists what would have fired over the last 24 h | AL-01 |

## Phase 14 — Practice trading

Built after Phase 8 and before Phase 9 ([proposal 001](../proposals/001-trading.md), approved 2026-11-13).

**Scope**

- ADR 021: the fill model and the broker service.
- `packages/paper-engine` (pure): order validation, the fill rules, fees and the balance ledger.
- `apps/broker`: the only service that handles orders. It fills practice orders from a new stream of live trades (`md:trades:{instrumentId}`) and the order books the ingestor keeps, and never contacts a venue.
- The `trading` schema, the practice API and the per-user `practice` WebSocket channel.
- The Practice Trading page, the order ticket with its confirmation step, and "Practise this setup".
- Two alert kinds: practice order filled, and practice stop or target reached.

| # | Criterion | Covers |
|---|---|---|
| 14.1 | On every monitored pair, a user buys and sells with market and limit orders, cancels an open order, and sees balances, positions and profit and loss update, in the web and desktop apps | TRD-01, TRD-02, TRD-04 |
| 14.2 | Fills match hand-computed fixtures on recorded books and trades: slippage from walking the book, fees, waiting limits filled only by trades through the price, partial fills, a protective stop triggering, and a stop and target cancelling each other | TRD-03 |
| 14.3 | Replaying the same recorded market data and orders gives identical fills (digest) | TRD-03, NFR-14 |
| 14.4 | A property test over random order sequences: the ledger always reconciles with fills and fees, no balance goes negative, and a retried submission never creates a second order | TRD-04 |
| 14.5 | Orders are refused, with the reason, when the pair's data is delayed or has a gap, or the pair is halted. Orders that break the venue's price step, quantity step or minimum order value are refused. | TRD-07 |
| 14.6 | "Practise this setup" fills in the ticket with the setup's levels and the calculator's size, and nothing is submitted until the user submits it (end-to-end test). A dependency rule shows that no code in setups, alerts, the AI or jobs can create an order. | TRD-05 |
| 14.7 | An automated scan finds the practice banner on every practice screen, and every result is labelled as simulated | TRD-06 |
| 14.8 | The RBAC matrix test covers the new endpoints, and each role reaches only its own account. Orders placed, cancelled, refused and filled, and account resets, are audited, and the hash chain verifies. | TRD-08, SEC-02 |
| 14.9 | Practice fills arrive as alerts, in the inbox and as native notifications. After a disconnect, open orders and balances are resynchronised from the backend. | TRD-08, WD-01 |
| 14.10 | `pnpm check:no-trading` passes unchanged, and a test shows the broker opens no connection to any venue | SEC-04 |
| 14.11 | NFR-16 is measured and met | NFR-16 |
| 14.12 | axe finds no serious violations on the new page, and keyboard navigation works, including the confirmation step | NFR-10 |

## Phase 16 — Automatic practice trading

Built after Phase 14 is accepted and before Phase 9 ([proposal 002](../proposals/002-automatic-practice-trading.md), approved 2026-11-15). Practice balances only: no real money, no exchange connection, and the AI never decides an order.

**Scope**

- ADR 022: the auto-trader, its decisions and its journal.
- An auto-trader inside the broker: setup transitions become a third input beside the commands and live trades, and every decision is journalled, so a replay gives the same decisions and fills.
- A pure decider in `packages/paper-engine`: a confirmed bullish setup that matches the user's rules (pairs, patterns, minimum checklist score, minimum reward for the risk at target 1) and limits (open trades, one per pair, orders per day, daily loss) becomes a limit buy at the entry, sized by the position-size calculator, with a stop at the invalidation and a target at target 1. The buy is cancelled if the setup expires or is invalidated first. (Changed 2026-11-16: a fixed amount per buy, 10 USDT by default, with the calculator's size as the other choice; [ADR 022](../adr/022-automatic-practice-trading.md#changed-2026-11-16-a-fixed-amount-per-buy).)
- Per-user rules (`trading.strategies`) and the decision log (`trading.auto_decisions`); automatic orders marked `source = 'auto'`; a database policy that lets the broker insert only such orders, for users whose automatic trading is on.
- The "Automatic trading (simulated)" card: the switch with a confirmation, the rules, today's orders and result against the daily limit, the decision log, and a stop button.
- Two alert kinds: automatic order placed, and automatic trading paused.

| # | Criterion | Covers |
|---|---|---|
| 16.1 | With automatic trading on, a confirmed bullish setup that matches the rules becomes a practice limit buy with its stop and target, sized by the calculator; one that doesn't is logged as skipped with the reason (end to end, on live or replayed data) | TRD-09, TRD-10 |
| 16.2 | The limits hold: open trades, one per pair, orders per day, and the daily loss pause (unit and property tests) | TRD-09 |
| 16.3 | The stop button switches it off and cancels every open automatic order within 5 s | TRD-09 |
| 16.4 | Nothing is placed for a user who hasn't switched it on, and nothing but the broker can place an automatic order (database policy and dependency rule) | TRD-05 |
| 16.5 | A buy is cancelled when its setup expires or is invalidated before it fills | TRD-09 |
| 16.6 | Replaying recorded setups and market data gives the same decisions and fills (digest) | TRD-11 |
| 16.7 | Every automatic order is labelled "Automatic", audited with its setup and rules version, and raises an alert; rule changes are audited | TRD-10 |
| 16.8 | NFR-17 is measured and met | NFR-17 |
| 16.9 | The new card carries the practice banner, axe finds no serious violations, and it works from the keyboard, the switch's confirmation included | TRD-06, NFR-10 |

## Phase 9 — AI intelligence

**Scope**

- The provider interface and the Grok provider (structured outputs).
- Context builder, significance scoring and aggregation, cache, budget guard.
- Validation pipeline and storage of every analysis.
- On-demand requests, the AI Intelligence Center and the usage view.

| # | Criterion | Covers |
|---|---|---|
| 9.1 | In staging, a real Grok call on real context produces an accepted, stored analysis | AI-01, AI-02 |
| 9.2 | A suite of 50+ crafted bad responses is all rejected: invented levels, unknown ids, guarantee language, "XAUUSD", a missing gold note while closed. Valid responses are accepted. | AI-04, SEC-03 |
| 9.3 | With a test cap, calls stop exactly at the cap, the UI shows "AI budget reached", and calls resume the next day | AI-03, NFR-08 |
| 9.4 | A burst of 20 related events produces one call. An identical context within 30 min is served from cache. | AI-03 |
| 9.5 | The Grok key exists only in the jobs service environment. Bundle and image scans find no key. | SEC-01 |
| 9.6 | Every analysis, accepted or rejected, appears in history with its context, response, validation result, tokens and cost | AI-05 |

## Phase 10 — 3D visualization

**Scope**: the brain scene, the activity-feed integration, the state machine and pulses, region mapping, adaptive quality, reduced motion and the 2D fallback.

| # | Criterion | Covers |
|---|---|---|
| 10.1 | Injected activity sequences drive the expected states: idle, receiving, analysing, completion, pattern pulse, error, disconnected | VIZ-01 |
| 10.2 | With zero activity the scene settles at idle parameters. Unit tests on the mapping functions show no state or rate depends on randomness. | VIZ-01 |
| 10.3 | ≥ 50 fps at default quality on Apple M1 and Intel Iris Xe class hardware. Adaptive quality engages below 45 fps. | NFR-12 |
| 10.4 | Rendering pauses when hidden, reduced motion is respected, and the text status is always visible | NFR-10 |

## Phase 11 — Whale Tracker

**Scope**

- The Exchange flow tab (large trades and walls).
- On-chain monitoring with the chosen providers: BTC, ETH and SOL large transfers; PAXG large transfers and supply events.
- Exchange-address labels, either curated by hand or from a provider.

| # | Criterion | Covers |
|---|---|---|
| 11.1 | The Exchange flow tab matches stored large trades and walls | WH-01 |
| 11.2 | On-chain events arrive by push within the provider's documented latency and are de-duplicated. A known historical PAXG mint and burn are captured correctly. | WH-02 |
| 11.3 | Exchange and on-chain data never appear in the same list or chart | WH-01, WH-02 |
| 11.4 | Each provider's terms of use are reviewed and recorded before go-live | WH-02 |

## Phase 12 — Historical analytics and replay UI

**Scope**

- Outcome statistics by pattern, variant, TF pair, instrument, session and rules version.
- The replay UI, including run comparison.
- CSV exports.

| # | Criterion | Covers |
|---|---|---|
| 12.1 | Displayed statistics reconcile with direct database queries (automated) | SMC-08 |
| 12.2 | Labels say "historical observations" and never imply expected performance | SMC-08 |
| 12.3 | A replay started from the UI matches the live digest for overlapping periods. When parameters differ, the differences are listed. | SMC-08, NFR-14 |

## Phase 15 — Exchange test networks

**Approved 2026-11-22** (decision T5 in [proposal 001](../proposals/001-trading.md)), with these choices: Binance's Spot Test Network, and Coinbase format checks only; one key pair per user, made by the server; limits of 100 USDT per order, 5 open orders and 200 USDT of losses a day. Requirements TRD-12 to TRD-20 (REQUIREMENTS revision 7).

**Scope**

- A "Binance test network" account on the Practice Trading page: market and limit orders, to buy or sell, and cancelling, on the monitored Binance pairs the test network lists, sent to Binance's Spot Test Network and matched there with test funds.
- Keys made and kept on the server: an Ed25519 key pair per user, only the public half shown; the private key and the API key stored sealed to the broker, whose key no other service holds.
- A fixed list of test hosts; the no-trading check narrowed to the broker's test-network adapter, with production order endpoints still forbidden everywhere.
- An order state machine, idempotent client order ids, the venue's user-data stream, and reconciliation after any disconnect or restart; requests within the venue's rate limits.
- Server-side limits (order value, open orders, the day's loss) and an admin kill switch.
- A "Test network: test funds" banner, the test network's own prices on the ticket, and handling of the test network's resets.
- Coinbase Advanced Trade order formats checked against its sandbox. A local stand-in of the test network for integration tests and CI.
- Not in Phase 15: a stop and target on test-network buys, automatic trading on the test network, and "Practise this setup" there. Phase 17 adds automatic trading there, with an exit on each automatic buy.

| # | Criterion | Covers |
|---|---|---|
| 15.1 | An order goes through its whole life on Binance's Spot Test Network (placed, partly filled, filled, cancelled), and the platform's state equals the venue's after each step. Shown end to end on the live stack with a test account's key, and on a local stand-in of the test network in CI | TRD-12, TRD-15 |
| 15.2 | A retried submission never creates a second order. After a network cut in the middle of an order (the request lost, the answer lost, the user-data stream cut) and after a broker restart, state is reconciled within 10 s of reconnecting, with no duplicate or lost order | TRD-15 |
| 15.3 | Scans find no key in logs, bundles or images; no endpoint returns one; keys are stored encrypted; the private key never leaves the server | TRD-13 |
| 15.4 | The broker refuses production hosts (startup and runtime tests). The CI check fails on a production order endpoint anywhere, and on any order endpoint outside the broker's test-network adapter | TRD-14 |
| 15.5 | An order over a limit is refused before it leaves. The kill switch cancels every open test order and blocks new ones within 5 s | TRD-16 |
| 15.6 | A burst of orders stays within the venue's rate limits | TRD-15 |
| 15.7 | Every order request, venue response and state change is audited, and the hash chain verifies | TRD-19 |
| 15.8 | The banner is on every test-network screen; the ticket shows the test network's price and the confirmation; axe finds no serious violations and it works from the keyboard | TRD-17, NFR-10 |
| 15.9 | A venue reset (simulated on the stand-in) marks the lost open orders "reset by the venue" and tells the user | TRD-18 |
| 15.10 | The Coinbase order requests and the sandbox's responses match the formats the adapter reads and writes (recorded once from the sandbox, then checked in unit tests) | TRD-20 |

## Phase 17 — Automatic trading on the test network

Built after Phase 15 and before Phase 13 ([proposal 004](../proposals/004-automatic-test-network-trading.md), approved 2026-11-22). Test funds only: no real money, production order endpoints still forbidden everywhere, and the AI never decides an order. The practice trader's rules decide; the test network gets the same buys.

**Scope**

- ADR 028: automatic orders on the test network: the exit order and its reconciliation, and the price-gap check.
- A second switch, "Also on the test network", beside the user's automatic practice rules (`trading.strategies`, versioned and audited): off by default, with a confirmation, and available only with automatic practice trading on the Binance account and a verified test-network key.
- In the broker: each automatic practice buy of such a user is handed to the test-network desk. The desk checks the pair, the gap between the two prices (at most 1 %), the test network's limits, the kill switch and the balance, then places the same limit buy, or records "not sent" with the reason in the decision log.
- The desk cancels the buy when its setup ends, and once it fills places the exit as an order list on the test exchange (a stop that sells at market at the invalidation and a limit sell at target 1, one cancelling the other). It sells at market if the exit is refused because a level has passed, and places a missing exit after any reconnect or restart. The order-list endpoint joins the adapter, its stand-in and the reconciliation; no limit refuses an exit.
- Automatic test-network orders marked `source = 'auto'`, with their setup, decision and order list; "Automatic" and "No exit" on the test-network page; the decision log says whether each buy went to the test network.
- Alert kinds for automatic test-network buys placed and filled, exits filled, and buys not sent.

| # | Criterion | Covers |
|---|---|---|
| 17.1 | With both switches on, a setup the practice trader buys becomes a test-network limit buy at the setup's entry for the rule's amount, and its decision says so. With the test-network switch off, or no verified key, nothing is sent and the decision says why. End to end on the stand-in, and on the live test network as the test account | TRD-21, TRD-22 |
| 17.2 | When the buy fills, in whole or in part, the test exchange holds the exit: a stop at the invalidation and a limit sell at target 1, one cancelling the other, for the quantity bought less the fee. When one half fills, the other is cancelled and the trade closes. On the stand-in and live | TRD-21 |
| 17.3 | A buy is cancelled when its setup expires or is invalidated before it fills. A part-filled buy's rest is cancelled, and its exit covers what was bought | TRD-21 |
| 17.4 | The checks hold: the 1 % price gap, the order value, the open orders and the day's loss for buys; no limit refuses an exit; nothing is sent while the kill switch is on (unit and property tests) | TRD-21 |
| 17.5 | Cuts and restarts at each step (buy sent, buy filled, exit sent): never a second buy or a second exit, and a missing exit for a filled buy is placed (on the stand-in) | TRD-23 |
| 17.6 | The stop button cancels every automatic order on both accounts, exits included, within 5 s. The kill switch cancels them and blocks new ones, and the trades show "No exit" | TRD-21 |
| 17.7 | Every automatic test-network order is labelled "Automatic", linked to its setup, audited with the rules version and the price gap, and alerted | TRD-22 |
| 17.8 | NFR-18 is measured and met | NFR-18 |
| 17.9 | Only the broker sends automatic orders, and only to the test hosts. The no-trading check allows the order-list endpoint only in the test-network adapter, and planted violations fail | TRD-05, TRD-14 |
| 17.10 | The switch and the labels carry the test-network banner. axe finds no serious violations, and they work from the keyboard, the switch's confirmation included | TRD-17, NFR-10 |

The live parts of 17.1 and 17.2 need the test account's API key, as Phase 15's live run does.

## Phase 18 — Simulated futures

Built after Phase 17 and before Phase 13 ([proposal 005](../proposals/005-simulated-futures-long-and-short.md), approved 2026-11-25). Practice balances only: no futures order leaves the platform, nothing new connects out, no real money moves, and the AI never decides an order.

**Scope**

- ADR 029, the futures engine: positions, margin and liquidation, fills for both sides, and the auto-trader's directions.
- Binance's base-tier USDⓈ-M futures fees, read once from Binance's fee page with your OK before the work starts. They are stored as admin settings, with the maintenance margin rate (0.5 % by default).
- In the practice engine (`packages/paper-engine`), a futures account kind with:
  - positions: one per pair, long or short, on isolated margin, with 1×–5× leverage fixed at opening;
  - orders that open, add to and reduce positions, and attached stops and targets for both sides;
  - liquidation on a trade through the liquidation price, with the loss capped at the margin;
  - ledger reasons for margin, realised results and liquidations.

  It stays pure, deterministic and replayable, like the spot engine.
- Migrations: the account kind, the positions table, the order and ledger columns, the strategy's kind, directions and leverage, and the decision's direction.
- In the auto-trader, a strategy per account kind, so a user can run spot and futures automatic trading at once. A futures strategy:
  - opens longs on bullish setups and shorts on bearish ones, as its directions allow;
  - has the new skip reasons "direction" and "liquidation";
  - spends the fixed amount as margin;
  - has a stop control that cancels unfilled entries and keeps the open positions' stops and targets, plus "Close all".
- API: `/practice/futures/*` (account, positions, orders, closing and reset), and the futures automatic rules, switch, stop and "Close all".
- App:
  - a "Futures (simulated)" tab on the Practice Trading page, with the ticket (long or short, leverage, size, stop and target), the positions with their liquidation prices, and the orders, history and results;
  - the automatic futures card;
  - "Practise this setup" on bearish setups;
  - the futures label on every futures screen.
- Alerts: the practice and automatic alert kinds extended to futures fills, stops, targets and liquidations.
- The broker's NFR-16 and NFR-17 metrics include futures orders, liquidations and automatic futures orders.

| # | Criterion | Covers |
|---|---|---|
| 18.1 | A user opens, adds to and closes long and short positions on the futures account, at 1×–5× leverage, with market and limit orders and an attached stop and target. The confirmation shows the side, leverage, margin, value, liquidation price and fees. End to end | TRD-24, TRD-25 |
| 18.2 | Futures fills follow the practice fill model for both sides: a short's limit sell fills on trades through its price, and its stop triggers on a trade at or above it. A replay gives the same fills (unit and property tests) | TRD-25 |
| 18.3 | The margin and the liquidation price match ADR 029's formulas. A trade through the liquidation price closes the position at market, marked "Liquidated", with the loss capped at the margin. The ledger reconciles after every fill, fee and liquidation (property tests) | TRD-26 |
| 18.4 | Automatic futures trading opens longs on bullish setups and shorts on bearish ones as its directions allow, at its leverage, with a stop and a target. Every decision is logged with its reason, "direction" and "liquidation" included. A replay gives the same digest | TRD-27 |
| 18.5 | An entry is cancelled when its setup ends before it fills. The open-trade, daily order and daily loss limits hold for futures (unit and property tests) | TRD-27 |
| 18.6 | The stop button switches automatic futures trading off and cancels its unfilled entries within 5 s. Open positions keep their stops and targets, and "Close all" closes them at market | TRD-27 |
| 18.7 | Spot practice, automatic spot trading and its copy on the test network behave as before, and their tests pass unchanged. No futures trade is sent to the test network. The no-trading check still passes, and planted violations fail | TRD-28, TRD-05, TRD-14 |
| 18.8 | Every futures screen carries the practice banner and the futures label. Results are labelled as simulated, and the simulation's limits are stated | TRD-26, TRD-06 |
| 18.9 | Every futures order, fill, liquidation, reset, rule change and automatic decision is audited. Fills, stops, targets and liquidations raise alerts | TRD-26, TRD-27 |
| 18.10 | axe finds no serious violations. The ticket, the leverage control and the confirmation work from the keyboard | NFR-10 |

## Phase 13 — Hardening and release

**Scope**

- Security review against ASVS Level 2, dependency and image audits. It covers the trading path (Phases 14–18), the test-network keys and the broker's test-network adapter included.
- Load test, 72 h soak test, backup and restore drill.
- Signed and notarized desktop builds with auto-update.
- Deployment guide, runbooks, and final acceptance against the requirements.

| # | Criterion | Covers |
|---|---|---|
| 13.1 | The ASVS Level 2 checklist is complete with no open high-severity findings | NFR-09 |
| 13.2 | 50 concurrent clients and 50 instrument pairs (replay venue at real-time speed) meet NFR-01 and NFR-02 | NFR-07 |
| 13.3 | 72 h soak on live data: ≥ 99.5% availability, all recoveries automatic | NFR-05 |
| 13.4 | A backup restores into a fresh environment, and a replay digest there matches production for a sample period | NFR-14 |
| 13.5 | The signed Windows installer and notarized macOS app install cleanly, and auto-update from the previous version works | WD-01 |
| 13.6 | Someone who didn't build the system follows the deployment guide and gets a running stack | ENG-01 |
| 13.7 | Every item in the requirements' final acceptance criteria is demonstrated with evidence | All |

## Mapping to the final acceptance criteria

| Final criterion (REQUIREMENTS.md) | Proven in |
|---|---|
| Genuine live data for crypto and PAXG | 2.1, 2.6, 2.8 |
| Validated technical indicators | 3.1–3.4 |
| Deterministic SMC detection without repainting, validated against labelled data | 4.1–4.4, 5.1–5.3, 6.1–6.3 |
| Checklist, hypothetical levels and R:R per setup, labelled educational | 6.3–6.4, 7.2 |
| PAXG flagged during closures and never presented as XAUUSD | 2.8, 6.6, 7.4, 9.2 |
| AI analysis from real input data | 9.1, 9.6 |
| 3D visualization shows actual processing states | 10.1, 10.2 |
| History of analyses, signals, setup states and outcomes | 6.2, 6.5, 9.6, 12.1 |
| Configurable alerts | 8.1–8.6 |
| Practice buying and selling with simulated orders, labelled, without any exchange connection | 14.1–14.7, 14.10 |
| Automatic practice trading under a user's own rules and limits, logged, labelled and audited | 16.1–16.7 |
| Orders on Binance's Spot Test Network with test funds, keys kept on the server, limits and a kill switch, no production exchange reachable | 15.1–15.10 |
| Automatic trading on the test network, with each exit held by the test exchange, labelled and audited | 17.1–17.7, 17.9 |
| Simulated futures, long and short with 1×–5× leverage, by hand or automatically, on practice balances only and labelled as simulated | 18.1–18.9 |
| Web and desktop | 1.3, 1.8, 8.2, 13.5 |
| Recovery from network interruptions | 2.4, 2.6, 8.4 |
| Automated tests and deployment documentation | 1.2, 13.6 |
