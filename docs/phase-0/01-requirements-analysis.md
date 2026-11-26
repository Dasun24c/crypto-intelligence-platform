# 01 · Requirements analysis

| | |
|---|---|
| Status | Approved 2026-11-10 (Phase 0 sign-off, recommended defaults). Amended 2026-11-13 for revision 4 (practice trading), 2026-11-15 for revision 5 (automatic practice trading), 2026-11-22 for revision 7 (exchange test networks), 2026-11-22 for revision 8 (automatic trading on the test network), and 2026-11-25 for revision 9 (simulated futures). |
| Phase | 0 — Analysis and design |
| Date | 2026-11-09 |
| Source | [REQUIREMENTS.md](../../REQUIREMENTS.md), revision 3; revision 4 (practice trading, [proposal 001](../proposals/001-trading.md)) approved 2026-11-13; revision 5 (automatic practice trading, [proposal 002](../proposals/002-automatic-practice-trading.md)) approved 2026-11-15; revision 7 (exchange test networks, decision T5 of [proposal 001](../proposals/001-trading.md)) approved 2026-11-22; revision 8 (automatic trading on the test network, [proposal 004](../proposals/004-automatic-test-network-trading.md)) approved 2026-11-22 |

## 1. What we are building

A self-hosted platform that watches live public market data from Binance and Coinbase for BTC, ETH, SOL and gold (through the PAXG token). It calculates technical indicators, detects Smart Money Concepts (SMC) structure and four liquidity-trap patterns, asks Grok to explain significant events, and presents everything in a web app and a Windows/macOS desktop app. It places no real orders: users can practise buying and selling with simulated orders, filled from live market data, and no order reaches an exchange (revision 4). Every visual state (charts, overlays, the 3D "brain") must come from real backend data and real processing.

## 2. Working assumptions

These assumptions shape the design. Each one lists what changes if it turns out to be wrong. The decisions that need your answer are collected in the [Phase 0 index](README.md#decisions-needed).

| ID | Assumption | Impact if wrong |
|---|---|---|
| A1 | One organisation self-hosts the platform for a small number of named users (up to about 50). It is not a public SaaS product. | A public service would need multi-tenancy, a market-data redistribution licence review, stronger abuse controls and a larger scaling plan. |
| A2 | Three roles: **admin**, **analyst**, **viewer**. | The RBAC matrix in the architecture needs changing. |
| A3 | Only public market data is used, and the initial release stores **no production exchange keys**. From revision 7, each user's key for Binance's Spot Test Network (test funds only) is made and kept on the server, encrypted, and never returned to a client (TRD-13). | If an exchange channel needs authentication (see feasibility), a read-only key is stored on the server only. |
| A4 | The backend runs in a hosting region where Binance's public API is reachable. | Binance blocks some locations. The wrong region means no Binance data at all. |
| A5 | 9 instrument–venue pairs at launch: 8 monitored pairs plus Coinbase USDT-USD as a reference for currency conversion. The design ceiling is 50 pairs. | More pairs need more analyzer instances (horizontal scaling is designed in). |
| A6 | The desktop app is a client of the same backend. It runs no backend services and no analysis locally. | An offline-capable desktop app would need a local database and engine: a much larger project. |
| A7 | Data is stored in UTC. Users choose their display time zone. The UI is in English. | Localisation would add an i18n layer to Phase 1. |
| A8 | Notifications reach users while the web tab or desktop app is running. Alerts that fire while a user is offline wait in their in-app inbox. | Email, mobile push or chat delivery (Telegram, Slack) would add channels in Phase 8. |

## 3. Functional requirements catalogue

Each requirement gets a stable ID. Tests and acceptance reports reference these IDs. Phase numbers refer to the [implementation plan](08-implementation-plan.md).

### Market data

| ID | Requirement | Spec | Phase |
|---|---|---|---|
| MD-01 | Binance and Coinbase public connectors: trades, candles, L2 order book and ticker | §1 | 2 |
| MD-02 | Instruments can be added, enabled and disabled at runtime without a code change | §1 | 2 |
| MD-03 | Candles for 1m, 5m, 15m, 1h, 4h and 1d, with a history backfill at startup | §1 | 2 |
| MD-04 | Reconnect with backoff, resubscribe, and resynchronise order books | §1 | 2 |
| MD-05 | Detect missing data (sequence gaps, silent streams, missing candle closes) and delayed data (exchange-time lag) | §1 | 2 |
| MD-06 | Backfill gaps through REST. Analysis that depends on the gap waits for the repair (see §6) | §1, §3.1 | 2, 4 |
| MD-07 | Poll trading-pair status and handle halts and delistings without crashing | §1 | 2 |
| MD-08 | Order-book imbalance and depth metrics | §2 | 2 |

### Gold (PAXG)

| ID | Requirement | Spec | Phase |
|---|---|---|---|
| GLD-01 | PAXG on Binance (primary) and Coinbase (secondary), with detection run separately per venue | §1.1 | 2 |
| GLD-02 | Gold-market closure calendar, "underlying closed" candle flags, chart shading | §1.1 | 2 (flags), 7 (shading) |
| GLD-03 | Thin-book wick detection and liquidity minimums for setups | §1.1 | 4, 6 |
| GLD-04 | Cross-venue price difference (USDT converted with Coinbase USDT-USD) with an alert | §1.1 | 2, 8 |
| GLD-05 | Labelling: always "PAXG (gold-backed token)", never "XAUUSD", in the UI and in AI output | §1.1 | 7, 9 |
| GLD-06 | Optional spot-gold (XAUUSD) reference feed | §1.1 | Deferred (decision) |

### Technical analysis

| ID | Requirement | Spec | Phase |
|---|---|---|---|
| TA-01 | RSI, MACD, EMA, VWAP and ATR | §2 | 3 |
| TA-02 | Volume anomaly detection | §2 | 3 |
| TA-03 | Market trend detection (indicator-based; separate from SMC structure trend) | §2 | 3 |
| TA-04 | Validation against reference datasets | §2 | 3 |

### Smart Money Concepts

| ID | Requirement | Spec | Phase |
|---|---|---|---|
| SMC-01 | Swings, trend, BOS, CHOCH/MSS, displacement, trading ranges | §3.2 | 4 |
| SMC-02 | Liquidity levels (EQH/EQL, previous day/week/month, sessions, weekend, range) plus sweeps and false breakouts | §3.3 | 4 |
| SMC-03 | Order blocks, FVGs, supply/demand zones, fill tracking, internal/external labels | §3.4 | 5 |
| SMC-04 | Pattern state machines for patterns 1–4, bullish and bearish | §3.5 | 6 |
| SMC-05 | Confluence checklist and score | §3.6 | 6 |
| SMC-06 | Risk reference: R:R and the position-size calculator, which can fill in a practice order ticket (revision 4) | §3.7 | 6 (calculation), 7 (UI), 14 (practice ticket) |
| SMC-07 | Session volatility, economic calendar and blackout windows | §3.8 | 7 |
| SMC-08 | Outcome tracking, statistics, replay mode, labelled golden fixtures | §3.9 | 6 (tracking), 12 (stats and replay UI) |
| SMC-09 | No look-ahead, closed candles only, versioned rules and parameters | §3.1 | 4–6 |

### AI, visualization, UI, alerts, platform

| ID | Requirement | Spec | Phase |
|---|---|---|---|
| AI-01 | Grok called from the backend only | §4 | 9 |
| AI-02 | Structured responses: stance, observations, indicators, risks, invalidation, competing scenario | §4 | 9 |
| AI-03 | Event-driven triggers (including SMC events), aggregation, caching, budget control | §4 | 9 |
| AI-04 | Grounding validation: no price level that the engine didn't produce | §4 | 9 |
| AI-05 | Stored history of every analysis, including rejected ones | §4 | 9 |
| VIZ-01 | 3D brain driven only by real system activity (idle, receiving, analysing, pattern detected, completed, error) | §5 | 10 |
| UI-01 | Pages: Command Center, AI Intelligence Center, Technical Analysis, Liquidity Map, Setup Scanner, Economic Calendar, Market Activity, Whale Tracker, Alert Center, Practice Trading, Historical Analytics, System Health | §6 | 2–12, 14 |
| WH-01 | Exchange large-trade and order-book wall detection | §7 | 2 (detection), 11 (UI) |
| WH-02 | On-chain wallet monitoring, after the provider evaluation | §7 | 11 |
| AL-01 | Configurable alerts of every listed type, with de-duplication, rate limits, and in-app, web and desktop delivery | §8 | 8; 14 (practice alerts) |
| WD-01 | Shared components, same backend, desktop notifications, Windows and macOS packages, resync after reconnect | §9 | 1 (shells), 8 (notifications), 13 (signed builds) |
| SEC-01 | Credentials protected; the AI key stays on the backend; no exchange secrets in clients | §10 | 1 onward |
| SEC-02 | Authentication, RBAC authorization, audit logging | §10 | 1 |
| SEC-03 | AI output validation | §10 | 9 |
| SEC-04 | No real-money trading; no order reaches a production exchange; no deposits, withdrawals or transfers. Simulated practice orders are allowed from revision 4 (TRD-01–08), automatic ones under a user's own rules from revision 5 (TRD-09–11), orders on Binance's Spot Test Network, with test funds, from revision 7 (TRD-12–20), automatic ones there, under the same rules, from revision 8 (TRD-21–23), and simulated futures on practice balances from revision 9 (TRD-24–28). | §3.1, §10 | All |
| ENG-01 | Monorepo, clean architecture, typed contracts, migrations, environment configuration, structured logging, automated tests, Docker, CI/CD, documentation including the SMC rulebook | Engineering | 1 onward |

### Practice trading (revision 4)

| ID | Requirement | Spec | Phase |
|---|---|---|---|
| TRD-01 | A practice account per user, with a balance per venue, configurable starting balances and an audited reset | §11 | 14 |
| TRD-02 | Spot market and limit orders to buy and sell on every monitored pair; cancelling; an optional protective stop and target that cancel each other | §11 | 14 |
| TRD-03 | Fills simulated from the venues' live trades and order books: slippage from walking the book, limits filled only by trades through the price, partial fills, fees and the venues' order rules. Deterministic and replayable. | §11 | 14 |
| TRD-04 | Balances, positions, realised and unrealised profit and loss, fees, and order and fill history, from a ledger that always reconciles | §11 | 14 |
| TRD-05 | A person places every manual order; setups and the position-size calculator may fill in the ticket. Automatic practice trading (TRD-09) places orders only under a user's own rules, switched on by them, and, if they switch it on, the same orders on their test-network account (TRD-21). Setups, alerts, the AI and jobs never place orders. (Revision 5; until then: "Nothing places orders automatically". Revision 8 added the test network.) | §3.1, §3.7, §11 | 14, 16, 17 |
| TRD-06 | Every practice screen and result is labelled as simulated; results are never presented as expected performance | §11 | 14 |
| TRD-07 | Orders are refused when the pair's data is delayed or has a gap, or the pair is halted | §11 | 14 |
| TRD-08 | Each user reaches only their own practice account; every order action is audited; practice alerts go through the alert pipeline | §8, §11 | 14 |
| TRD-09 | Automatic practice trading: per-user rules (account, pairs, patterns, minimum checklist score, minimum reward for the risk, risk per trade) and limits (open trades, one per pair, orders per day, daily loss); off by default; a stop that switches it off and cancels its orders. On the spot account it acts on confirmed bullish setups only (on the futures account, see TRD-27, revision 9); never on the AI's output | §11 (revision 5) | 16 |
| TRD-10 | Every automatic decision is logged with its reason; every automatic order is labelled "Automatic", audited with its setup and rules version, and alerted; rule changes are audited | §11 (revision 5) | 16 |
| TRD-11 | Automatic decisions are deterministic: the same setups, market data and rules give the same decisions and fills on replay | §11 (revision 5) | 16 |

### Exchange test networks (revision 7)

| ID | Requirement | Spec | Phase |
|---|---|---|---|
| TRD-12 | Test-network orders: every user may connect their own Binance Spot Test Network account and send spot market and limit orders, to buy or sell, on the monitored Binance pairs the test network lists, and cancel them, from the Practice Trading page. Test funds only; each user reaches only their own test-network orders and balances | §11 (revision 7) | 15 |
| TRD-13 | Keys made and kept on the server: an Ed25519 key pair per user, only its public half shown; the user registers it and enters the API key the venue returns. The private key and the API key are stored encrypted, the decryption key held outside the database and readable only by the broker; no endpoint returns them; never logged | §10, §11 (revision 7) | 15 |
| TRD-14 | Test hosts only: the broker sends requests only to a fixed list of test-network hosts and refuses to start or to send otherwise. Order and account endpoints appear only in its test-network adapter; production order endpoints stay forbidden everywhere (the CI check) | §11 (revision 7) | 15 |
| TRD-15 | Order handling: a state machine; idempotent client order ids (a retried submission never makes a second order, and a request with no answer is never sent twice); fills and changes from the user-data stream; reconciliation after any disconnect or restart; requests within the venue's rate limits | §11 (revision 7) | 15 |
| TRD-16 | Limits checked on the server before an order leaves: an order's value (default 100 USDT), open orders (5) and the day's loss (200 USDT), changeable by admins; an admin kill switch that cancels every open test order and blocks new ones | §11 (revision 7) | 15 |
| TRD-17 | Every test-network screen and result labelled "Test network: test funds", in a banner unlike the practice banner; the ticket shows the test network's own prices and confirms the venue, side, quantity, price, estimated cost and fees before sending | §11 (revision 7) | 15 |
| TRD-18 | Venue resets: the platform notices a reset of the test network, marks the open orders it lost "reset by the venue", and tells the user | §11 (revision 7) | 15 |
| TRD-19 | Every order request, venue response and order state change, every key and limit change, and every use of the kill switch is audited in the hash-chained log | §10, §11 (revision 7) | 15 |
| TRD-20 | Coinbase formats: requests and responses of Coinbase Advanced Trade orders checked against Coinbase's sandbox; no Coinbase order sent to any matching engine | §11 (revision 7) | 15 |

### Automatic trading on the test network (revision 8)

| ID | Requirement | Spec | Phase |
|---|---|---|---|
| TRD-21 | Automatic trading on the test network: a per-user switch, off by default, needing automatic practice trading on the Binance account and a verified key. Each automatic practice buy is also placed there: the same limit buy at the setup's entry, for the rule's amount (a fixed amount, or the calculator's size capped by the order value limit), unless the gap between the two prices is over 1 %, or a test-network limit, the kill switch or the balance refuses it. Cancelled when the setup ends before it fills. Once filled, an exit held by the venue (a stop that sells at market at the invalidation and a limit sell at target 1, one cancelling the other) for the quantity bought less the fee; sold at market if the venue refuses the exit because its price has passed a level. No limit refuses an exit; the stop control and the kill switch cancel exits | §3.1, §11 (revision 8) | 17 |
| TRD-22 | Every automatic test-network order is labelled "Automatic", linked to its setup and practice decision, and audited with the rules version and the gap between the two prices; each practice decision records whether it went to the test network, or why not; its orders, fills and refusals raise alerts | §11 (revision 8) | 17 |
| TRD-23 | Cuts and restarts never make a second automatic buy or a second exit, and never lose an exit: after any reconnect or restart the platform reconciles order lists too, and places an exit that is missing for a filled automatic buy; a venue reset marks automatic trades "reset by the venue" | §11 (revision 8) | 17 |

### Simulated futures (revision 9)

| ID | Requirement | Spec | Phase |
|---|---|---|---|
| TRD-24 | A simulated futures practice account per user, on Binance: its own balance (10,000 USDT by default), audited reset and history. One position per pair, long or short, on isolated margin with 1×–5× leverage (1× by default), fixed when the position opens | §11 (revision 9) | 18 |
| TRD-25 | Futures orders: market and limit orders to open a long or a short, to add to it or to close it (reduce only), an attached stop and target that cancel each other, and cancelling. A confirmation shows the side, leverage, margin, value, liquidation price and fees. Fills follow TRD-03 on Binance's live spot trades and order books, for both sides; fees are configurable and stored with every fill. Deterministic and replayable | §11 (revision 9) | 18 |
| TRD-26 | Margin, liquidation and results: margin is the value divided by the leverage. The liquidation price is shown (maintenance margin 0.5 % by default, configurable), and a trade through it closes the position at market, marked "Liquidated", with the loss capped at the margin. No funding payments. The ledger always reconciles. Every futures screen carries the futures label and states the simulation's limits (spot prices, no funding, one maintenance rate) | §8, §11 (revision 9) | 18 |
| TRD-27 | Automatic futures trading: its own switch, off by default, and its own rules (TRD-09's, plus the directions and the leverage) and limits. Longs on confirmed bullish setups and shorts on confirmed bearish ones, with the skip reasons "direction" and "liquidation". A limit order at the entry with a stop and a target, cancelled when the setup ends first; the fixed amount is the margin. The stop control cancels unfilled entries within 5 s and keeps the open positions' stops and targets; "Close all" closes them at market. Logged, labelled, audited and alerted as TRD-10; deterministic as TRD-11 | §11 (revision 9) | 18 |
| TRD-28 | Spot stays as it is. No futures order is sent to any test network or exchange, and the test network's automatic switch belongs to automatic spot trading only | §11 (revision 9) | 18 |

## 4. Non-functional requirements (proposed targets)

The spec asks for "maintainable, secure, scalable and reliable" without numbers. These targets make that testable. They are proposals for approval.

| ID | Quality | Target | How it's measured |
|---|---|---|---|
| NFR-01 | Market data latency | Exchange message received → emitted on our WebSocket: p95 ≤ 100 ms. To a browser in the same region: p95 ≤ 500 ms. | Timestamps in every message; latency histogram |
| NFR-02 | Analysis latency | Candle close → indicators and SMC detections published: p95 ≤ 2 s for 9 pairs × 6 timeframes | Engine metrics |
| NFR-03 | Recovery | Reconnect begins ≤ 1 s after a disconnect is detected; feed restored ≤ 10 s after the network returns; a gap of up to 15 min backfilled ≤ 60 s after reconnecting | Chaos tests (network cut with a proxy) |
| NFR-04 | Silent-stream detection | A silent stream is detected within max(30 s, 3 × its expected heartbeat interval) | Chaos tests |
| NFR-05 | Availability | API and real-time gateway available 99.5% per month, single region, excluding announced maintenance | Uptime probe |
| NFR-06 | Retention | Candles, detections, setups and AI analyses kept indefinitely; raw trades 14 days; order-book snapshots 14 days; order-book metrics 90 days; audit log at least 1 year | Retention policies plus a monthly check |
| NFR-07 | Capacity | 9 pairs at launch; 50 pairs by adding analyzer instances; 50 concurrent client sessions | Load test in Phase 13 |
| NFR-08 | AI cost | Hard daily and monthly spending caps; the system stops calling the AI at the cap | Budget tests |
| NFR-09 | Security | OWASP ASVS (current version) Level 2 as the baseline | Phase 13 security review |
| NFR-10 | Accessibility | WCAG 2.2 AA for the 2D interface; reduced-motion respected; the 3D view always has a text status next to it | Automated axe checks plus a manual review |
| NFR-11 | Desktop platforms | Windows 10/11 x64; macOS on Apple silicon and Intel (minimum version fixed in Phase 1) | CI build matrix |
| NFR-12 | 3D performance | ≥ 50 fps at default quality on an integrated GPU (e.g., Apple M1, Intel Iris Xe); quality drops automatically below 45 fps | In-app frame-time telemetry |
| NFR-13 | Observability | JSON logs with correlation IDs; metrics for every feed, queue and worker; traces for API and AI calls | Present in Phase 1 skeleton |
| NFR-14 | Determinism | Replaying stored candles produces exactly the same detection digest as live processing | Replay tests in CI |
| NFR-15 | Test coverage | ≥ 90% line coverage for the domain packages (indicators, SMC engine, contracts, AI validation, and the paper engine from Phase 14); ≥ 70% for services | CI coverage gates |
| NFR-16 | Practice fill latency | A market order's fill is published p95 ≤ 1 s after it is submitted; a waiting order's fill p95 ≤ 1 s after the trade that fills it | Broker metrics (Phase 14) |
| NFR-17 | Automatic order latency | An automatic practice order is placed p95 ≤ 2 s after its setup is confirmed | Broker metrics (Phase 16) |
| NFR-18 | Automatic test-network latency | An automatic test-network buy is sent p95 ≤ 3 s after its setup is confirmed, and its exit p95 ≤ 3 s after the buy's fill is reported | Broker metrics (Phase 17) |

> **NFR-02, decided 2026-11-11.** "Candle close" is the moment the candle is final in the platform, which is when the ingestor announces it. For Coinbase that is 2 s after the minute boundary, because of the late-trade grace. See the [implementation plan, Phase 3](08-implementation-plan.md#phase-3--technical-analysis).

> **NFR-16 and NFR-17, revision 9.** They cover futures too. A futures order's fill, and a liquidation's, is published p95 ≤ 1 s after the order is submitted or the trade that fills or crosses it arrives. An automatic futures order is placed p95 ≤ 2 s after its setup is confirmed.

## 5. Out of scope for the initial release

- Real-money orders, exchange accounts, or anything that moves money, automatic or not. Simulated practice trading is in scope from revision 4 (§11, TRD-01–08), automatic practice trading from revision 5 (TRD-09–11), orders on Binance's Spot Test Network, with test funds, from revision 7 (TRD-12–20), automatic ones there, under the same rules, from revision 8 (TRD-21–23), and simulated futures, on practice balances only, from revision 9 (TRD-24–28). Production exchanges stay out, and so do futures on any test network or exchange.
- Strategy backtesting with profit and loss, fees or slippage. Setup outcomes are tracked in R multiples only, and practice trading only moves forward in time.
- Mobile apps.
- A public, multi-tenant service.
- The XAUUSD reference feed (optional; see decisions).
- Notifications when the app is closed (email, mobile push, chat).
- Automatic tuning of SMC parameters from outcomes.
- News or social-media sentiment. The AI sees only the data the platform gives it.

## 6. Conflicts and ambiguities found, with proposed resolutions

| # | Finding | Proposed resolution |
|---|---|---|
| C1 | §1 says to recompute SMC state after a gap is backfilled. §3.1 says detections must never repaint. | Analysis for an instrument **pauses at a data gap** and resumes once the gap is repaired, so nothing published ever has to be recomputed. If a gap can't be repaired, the engine processes a gap marker and flags affected setups `data_gap` (rulebook §9). |
| C2 | "Never expose exchange secrets" assumes there are secrets. | None are needed for public data (A3). The rule applies to the Grok key, any future provider keys, and from revision 7 to the users' test-network keys (TRD-13). |
| C3 | "Market trend detection" (§2) and SMC trend (§3.2) are different signals. | Keep both, clearly labelled: the indicator trend (EMA alignment and slope) and the structure trend (swing-based). |
| C4 | The Pattern 4 summary card shows a continuation ("sweep, fill, then expand"). The detailed card shows a reversal toward an internal FVG. | Implement the detailed card's reversal definition first. The continuation variant is a separate judgement call (rulebook J7). |
| C5 | Checklist item 1 asks for higher-timeframe trend alignment, but patterns 1, 2 and 4 are usually reversals. | Full credit when aligned. Half credit when the higher timeframe is ranging and the sweep happened in its premium zone (bearish) or discount zone (bullish). Otherwise no credit (rulebook §7). |
| C6 | "Desktop notifications" doesn't say whether they're needed while the app is closed. | Only while the app is running (A8). A tray option keeps the app running in the background. |
| C7 | "Configurable cryptocurrencies" doesn't say which symbols. | Any spot pair the venue lists. Adding one triggers a history backfill and requires an instrument profile. |
| C8 | The 3D "receiving data" state has no definition. | Defined from measured message rates and job counts (architecture §12). |
| C9 | "Whale Tracker" covers two different things. | Two tabs: **Exchange flow** (large trades, order-book walls) and **On-chain** (wallet transfers). They are never mixed. |

## 7. Traceability

- Every acceptance criterion in the [implementation plan](08-implementation-plan.md) cites the requirement IDs it covers.
- Test names carry the requirement ID (for example `MD-05: detects Binance depth sequence gap`), so a coverage report can list untested requirements.
- Each phase ends with an acceptance report that lists every criterion with its evidence (test run, log excerpt, recording).
