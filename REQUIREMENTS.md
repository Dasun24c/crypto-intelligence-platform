# Project: AI-Powered Cryptocurrency Intelligence & Monitoring Platform

> Revision 9 (2026-11-25) — adds simulated futures on the Binance practice account: long and short trades with 1×–5× leverage on isolated margin. A position whose losses reach its margin is liquidated and loses nothing more. Trades fill from Binance's live spot trades and order books, placed by hand or by automatic trading under the user's own rules, which may open shorts on bearish setups (section 11, "Simulated futures"). It also changes the main objective, sections 3.7, 6, 8 and 11, the data model, the final acceptance criteria and the glossary. Practice balances only: no futures on any test network or exchange, and real money stays out of the initial release. See [proposal 005](docs/proposals/005-simulated-futures-long-and-short.md).
>
> Revision 8 (2026-11-22) — adds automatic trading on Binance's Spot Test Network: a user whose automatic practice trading is on may also switch it on for their test-network account, which then gets the same limit buys, with each exit held by the test exchange (section 11, "Automatic trading on the test network"), plus changes to sections 3.1 and 11's orders, the data model and the final acceptance criteria. Test funds only; real money stays out of the initial release. See [proposal 004](docs/proposals/004-automatic-test-network-trading.md).
>
> Revision 7 (2026-11-22) — adds orders on Binance's Spot Test Network, paid for with test funds that are worth nothing (section 11, "Test-network orders"), plus changes to the main objective, sections 3.1 and 10, the data model and the final acceptance criteria. Keys are made and kept on the server, limits and a kill switch are checked before an order leaves, and no order can reach a production exchange. Real money stays out of the initial release. See [proposal 001](docs/proposals/001-trading.md) (decision T5) and [ADR 027](docs/adr/027-exchange-test-networks.md).
>
> Revision 6 (2026-11-16) — automatic practice buys spend a fixed amount by default (10 USDT, or 10 USD on Coinbase); sizing by the position-size calculator at the user's risk per trade stays as a choice (section 11). Switching automatic trading on offers notifications of each automatic trade (alert rules of the user's own). Practice balances only, as before. See [ADR 022](docs/adr/022-automatic-practice-trading.md#changed-2026-11-16-a-fixed-amount-per-buy) and [its notifications](docs/adr/022-automatic-practice-trading.md#changed-2026-11-16-notifications-of-each-automatic-trade).
>
> Revision 5 (2026-11-15) — adds automatic practice trading: rules a user sets may place practice orders on their own practice account, switched on by them, within their limits (section 11), plus changes to section 3.1, the data model and the final acceptance criteria. Real-money trading stays out of the initial release, and the AI never decides an order. See [proposal 002](docs/proposals/002-automatic-practice-trading.md).
>
> Revision 4 (2026-11-13) — adds practice trading with simulated orders (new section 11), plus changes to the main objective, sections 3.1, 3.7, 6, 8 and 10, the data model and the final acceptance criteria. Real-money trading stays out of the initial release. See [proposal 001](docs/proposals/001-trading.md).
>
> Revision 3 — adds gold through PAX Gold (PAXG): new section 1.1, plus changes to the main objective, sections 1, 3, 4, 6, 7 and 8, the data model, the development approach and the acceptance criteria.
>
> Revision 2 — adds Smart Money Concepts (SMC) and liquidity-trap pattern analysis (new section 3, plus changes to sections 4–9, the engineering requirements and the final acceptance criteria).

Act as a senior software architect and full-stack engineering team.

Build a production-oriented AI-powered cryptocurrency monitoring platform inspired by a futuristic financial intelligence dashboard.

## Main objective

Develop a real-time cryptocurrency monitoring system with:

- Web application
- Windows and macOS desktop applications
- Real-time exchange data for cryptocurrencies, and for gold through the gold-backed PAXG token
- Technical analysis
- **Smart Money Concepts (SMC) market-structure and liquidity analysis, including detection of four liquidity-trap patterns**
- AI-powered market intelligence using Grok
- Interactive 3D neural network visualization
- Notifications and historical analytics
- **Practice trading: buying and selling with simulated orders and no real money, on spot and, on Binance, simulated futures with long and short trades (see 11)**
- **Orders on Binance's test exchange (its Spot Test Network), paid for with test funds and no real money (see 11)**

This must be a real working system, not a static dashboard or simulated demonstration.

## Technology stack

- Frontend: React + TypeScript
- Backend: Node.js + NestJS
- Desktop: Tauri 2
- Database: PostgreSQL + TimescaleDB
- Cache and queues: Redis + BullMQ
- Real-time communication: WebSockets / Socket.IO
- AI: Grok API
- 3D visualization: Three.js + React Three Fiber
- Price charts with SMC overlays: a candlestick charting library that supports custom drawing of zones, levels and markers (evaluate TradingView Lightweight Charts and its licence/attribution terms against alternatives)
- Styling: Tailwind CSS + shadcn/ui
- Testing: Vitest + Playwright
- Infrastructure: Docker + CI/CD

Evaluate the current supported Node.js LTS version and pin the chosen version.

## Functional requirements

### 1. Market monitoring

- Integrate Binance and Coinbase public market data.
- Monitor BTC, ETH, SOL, PAXG (gold, see 1.1) and configurable cryptocurrencies.
- Implement live price, volume, candles and order book monitoring.
- Collect candles on all timeframes the SMC engine uses: **M1, M5, M15, H1, H4 and D1**. Backfill enough history at startup for swing and level detection on every timeframe.
- Implement robust reconnection and error handling.
- Detect missing or delayed market data. After a gap is backfilled, recompute any SMC state that depends on it.
- Poll each venue's trading-pair status (Binance `exchangeInfo`, Coinbase `products`). When a pair is halted or delisted, stop its feed without crashing, keep its history, and raise a System Health alert. Binance already shows retired PAXG pairs, such as PAXG/BUSD, in `BREAK` status.

#### 1.1 Gold via PAX Gold (PAXG)

The reference SMC material targets gold (XAUUSD). The platform covers gold through **PAX Gold (PAXG)**, an ERC-20 token issued by Paxos where each token represents one fine troy ounce of gold. PAXG is priced per ounce and tracks spot gold, but **it is not XAUUSD**. It trades on crypto exchanges around the clock, with its own liquidity and its own premium or discount to spot gold.

**Markets**

| Venue | Pair | Role |
|---|---|---|
| Binance (spot) | PAXG/USDT | Primary venue: SMC detection and the default chart |
| Coinbase | PAXG-USD | Secondary venue: cross-venue checks and spread monitoring |

- Both pairs were confirmed live through the public APIs on 2026-11-09. Over the previous 24 hours, Binance PAXG/USDT traded about $14.8M (about 65,000 trades) and Coinbase PAXG-USD about 427 PAXG (about $1.75M). Re-measure volume, spread and order-book depth during the feasibility assessment before fixing the primary venue.
- Binance also lists other PAXG pairs, such as PAXG/USDC and PAXG/BTC. They are out of scope by default but can be turned on in configuration.
- Run SMC detection **per venue, on that venue's own candles**. Never merge candles from different venues into one series.

**Gold-market hours**

- PAXG trades 24/7, but the gold market it tracks closes from Friday evening to Sunday evening (New York time) and has a short daily break. Keep a configurable closure schedule for the underlying market: weekly close and open, the daily break, and holiday dates.
- Mark every PAXG candle that falls inside a closure as **underlying closed**, and shade those periods on charts.
- By default, liquidity sweeps, structure breaks and setups that form while the gold market is closed are marked low-confidence and cannot reach the "confirmed" state. This is configurable.
- Keep the weekend high and low as a liquidity level (see 3.3), and record when the gold market reopens.

**Thin liquidity**

- PAXG trades far less than BTC or ETH, so its order books are thinner and a single trade can print a long wick. PAXG uses its own gold instrument profile for SMC parameters (see 3.1).
- Flag a sweep as a **thin-book wick** when the trades beyond the liquidity level add up to less than a configurable notional. A thin-book wick cannot trigger a pattern on its own.
- A setup needs a minimum volume and a maximum spread at the moment it triggers. Otherwise it is marked "low liquidity".

**Price comparisons**

- Monitor the PAXG price difference between Binance and Coinbase. Convert USDT to USD with Coinbase USDT-USD before comparing, and alert when the difference passes a configurable threshold.
- Without a spot-gold feed, the platform can't measure PAXG's premium or discount to XAUUSD. A licensed spot-gold (XAUUSD) reference feed is optional: evaluate its coverage, licence and cost during feasibility, and add premium/discount monitoring only if it is approved.
- Always label the instrument "PAXG (gold-backed token)", never "XAUUSD". Wherever PAXG levels appear, state that they can differ from spot gold and from a broker's XAUUSD quotes, so they can't be copied one-to-one onto an XAUUSD chart.
- Gold also reacts to US dollar strength and interest-rate expectations. The economic calendar (3.8) covers scheduled news. Data for the US dollar index or bond yields needs licensed sources and is out of scope for the initial release.

### 2. Technical analysis

Implement:

- RSI
- MACD
- EMA
- VWAP
- ATR (also used to normalise SMC tolerances and displacement thresholds)
- Volume anomaly detection
- Market trend detection
- Order book imbalance

Validate all calculations against reference datasets.

### 3. Smart Money Concepts (SMC) and liquidity analysis (new)

#### 3.1 Principles

- Every SMC concept must be **deterministic and parameterised**. SMC is usually applied by eye, so each definition below must become a documented algorithm with explicit, configurable parameters. Store the version of the rules and parameters used with every detection.
- **No look-ahead bias.** A swing point is confirmed only after its right-hand confirmation bars have closed. Detections must never repaint history. Live, unconfirmed state must be labelled *provisional*.
- **Closed candles only** for structure decisions (BOS, MSS/CHOCH, sweep confirmation). Intra-candle events may raise provisional alerts but must not change the confirmed state.
- **Multi-timeframe model:** H4 and H1 provide context (trend, POIs, liquidity pools). M15 and M5 provide confirmation (sweep, MSS, entry zone). Which timeframes play each role must be configurable per instrument.
- **Instrument profiles:** SMC and indicator parameters belong to an instrument profile. Ship at least two default profiles, **crypto majors** (BTC, ETH, SOL) and **gold** (PAXG). Calibrate each one against its own labelled data rather than copying values from the other.
- The output is **analysis and education, not trading signals.** No order reaches a production exchange. Users can place practice orders, which are simulated inside the platform, and orders on Binance's Spot Test Network, which use test funds (see 11). A person places each manual order. Automatic practice orders are placed only for a user who has switched automatic trading on, only on their own practice account, under the rules and limits they set. If that user also switches it on for the test network, the same orders are placed on their own test-network account (see 11). Entry, stop-loss and take-profit levels are hypothetical reference levels used to evaluate setups.

#### 3.2 Market structure

| Concept | Required behaviour |
|---|---|
| Swing high / swing low | Fractal pivot with configurable left/right bar counts per timeframe. Classify each as internal or external structure. |
| Trend | HH/HL = bullish, LH/LL = bearish, otherwise ranging. Detect per timeframe. |
| Break of Structure (BOS) | A candle closes beyond the last swing point in the direction of the trend (continuation). |
| Market Structure Shift / Change of Character (MSS / CHOCH) | A candle closes beyond the last opposing swing point against the prevailing trend (potential reversal). |
| Displacement | A strong impulsive move: candle body ≥ k × ATR and/or consecutive same-direction candles, with configurable k. Displacement is what qualifies an Order Block or MSS as significant. |
| Trading range | A bounded, consolidating region with a defined high, low and equilibrium (50%), detected from swing clustering and low directional movement. |

#### 3.3 Liquidity

| Concept | Required behaviour |
|---|---|
| Equal Highs / Equal Lows (EQH / EQL) | Two or more swing highs (or lows) within a tolerance of x × ATR or y %. Store the level, how many times it was touched, and its age. |
| Previous highs and lows | Previous day, week and month high and low. |
| Session highs and lows | High and low of the Asia, London and New York sessions, with configurable UTC windows. Crypto trades 24/7, but liquidity and volatility still cluster around these sessions. For PAXG, London and New York matter most because they are the main gold-trading sessions. |
| Weekend high / low (PAXG) | High and low traded while the gold market was closed, kept as a liquidity level after it reopens. |
| Range extremes | The high and low of any detected trading range, treated as external liquidity. |
| Liquidity sweep | Price trades beyond a liquidity level by at least a minimum tolerance, then **closes back inside** within N candles. Record the sweep extreme, how far price went beyond the level, and the candle count. |
| False breakout | A close beyond support or resistance that is followed by a close back inside within N candles. Distinguish it from a genuine breakout that keeps going. |
| Swept / unswept state | Each liquidity level is tracked as active, swept or expired. |

#### 3.4 Points of Interest (POIs)

| Concept | Required behaviour |
|---|---|
| Order Block (OB) | The last opposing candle (or candle cluster) before a displacement that produces a BOS or MSS. Bullish or bearish. Record the timeframe (H4/H1 OBs are flagged "higher-timeframe"). |
| Fair Value Gap (FVG) | A three-candle imbalance where the high of candle 1 and the low of candle 3 don't overlap (bullish), or the reverse (bearish). Minimum size relative to ATR. |
| Supply / Demand zone | A base-and-departure zone defined by displacement away from a consolidation. |
| Mitigation / fill tracking | Each POI is tracked as untouched, partially filled (with fill %), fully filled or invalidated. |
| Internal vs external | Each POI and liquidity level is labelled as inside or outside the current trading range (required by Pattern 4). |

#### 3.5 Pattern detection

Implement each pattern as an explicit **state machine** with these states:

`forming → triggered (sweep) → confirmed (MSS) → entry-zone active → resolved (target reached / invalidated / expired)`

Persist every state transition with a timestamp and the candle that caused it. Each pattern has a bullish and a bearish variant.

**Pattern 1: Double Liquidity Trap**
- Conditions: a clear trading range with liquidity at its high and/or low.
- Sequence: first sweep of a level → return into the range → second sweep (the trap) → strong displacement → MSS.
- Entry zone: the FVG or OB created by the displacement, available only after the MSS is confirmed.
- Invalidation (hypothetical SL): beyond the extreme of the final sweep, plus a configurable buffer (ATR-based).
- Note: not every double sweep produces a reversal. Unconfirmed double sweeps must be shown as "watching", not as setups.

**Pattern 2: Equal Highs / Lows near a POI**
- Conditions: EQH forms just below a supply zone or bearish OB, or EQL forms just above a demand zone or bullish OB. "Just below/above" is a configurable distance in ATR.
- Sequence: price approaches the EQH/EQL → sweeps it into the POI → rejection → MSS on M5/M15.
- Entry zone: the retracement after the MSS (FVG/OB).
- Invalidation: beyond the sweep extreme.
- Note: equal highs or lows alone must never generate a setup. They are only a liquidity pool, and price can break through and keep going.

**Pattern 3: Large H4/H1 Order Block**
- Conditions: a valid H4 or H1 OB with strong displacement and a significant structural break, with liquidity resting near or just before the OB.
- Sequence: price approaches the HTF OB → liquidity is swept before or inside the OB → lower timeframe (M5/M15) shows rejection and an MSS.
- Entry zone: the lower-timeframe FVG/OB inside or next to the HTF OB.
- Invalidation: beyond the setup's invalidation level, normally outside the sweep extreme.
- Note: touching an HTF OB is not a setup. Lower-timeframe confirmation is required.

**Pattern 4: Sweep Outside, Fill Inside**
- Conditions: liquidity outside a trading range or structural high/low, and an unfilled FVG or imbalance inside that structure.
- Sequence: price breaks beyond the range to sweep external liquidity → quickly returns inside the range → MSS → moves towards the internal FVG.
- Entry zone: the retracement into a suitable FVG/OB after the MSS.
- Invalidation: beyond the sweep extreme.
- Target: an unfilled FVG or opposing liquidity zone, provided the risk-to-reward ratio meets the configured minimum.

#### 3.6 Confluence checklist and setup scoring

Turn the trading checklist from the reference material into an automated, explainable checklist that is evaluated for every setup and shown item by item in the UI:

1. Higher-timeframe (H1/H4) trend identified and aligned with the setup direction.
2. EQH, EQL and key liquidity zones marked.
3. Relevant POI (OB, FVG or supply/demand) present.
4. Clear liquidity sweep detected.
5. MSS/CHOCH confirmed on the lower timeframe.
6. Entry zone, invalidation level and target defined.
7. Risk-to-reward of the hypothetical levels ≥ the configured minimum (default **1 : 2**).
8. No high-impact economic event inside the configured blackout window.

- Produce a **confluence score** from configurable weights, and a pass/fail result for mandatory items (by default items 4, 5 and 6 are mandatory).
- A setup that fails a mandatory item is never shown as "confirmed". Present it as "watching" with the reasons it doesn't qualify.

#### 3.7 Risk-management reference (informational only)

- Calculate the hypothetical risk-to-reward for each setup from its entry zone, invalidation level and target.
- Provide a position-size calculator that takes a user-entered account size and risk % (default range 0.5–1%) and shows the size implied by the distance to the invalidation level. The calculator never connects to an exchange account. It can fill in a practice order ticket (see 11), spot or futures, for bullish and bearish setups, which the user reviews and submits.
- Show the disclaimer *"Educational analysis — not financial advice"* wherever setup levels appear.

#### 3.8 Volatility, sessions and news awareness

- Track volatility (ATR, realised volatility) per session and flag unusual expansion.
- Integrate an **economic calendar** data source for high-impact events (for example CPI, NFP and FOMC). Evaluate providers for API access, pricing, coverage and licence before choosing one.
- Show upcoming events in the dashboard, and apply a configurable blackout window around high-impact events in the checklist.
- For PAXG, US releases such as CPI, NFP and FOMC decisions are the main scheduled drivers. The blackout window is set per instrument profile.

#### 3.9 Historical tracking and validation

- Record the outcome of every confirmed setup: hypothetical target reached, invalidation reached or expired, plus the maximum favourable and adverse excursion (MFE/MAE) measured in R.
- Provide historical statistics per pattern, timeframe, instrument and session (counts, outcome distribution, average MFE/MAE). Label these as historical observations, never as expected performance.
- Provide a **replay / backtest mode** that runs the detection engine over stored candles candle by candle, using exactly the same code path as live detection, so results can be reproduced.
- Validate the detectors with hand-labelled reference datasets: annotated candle fixtures for every concept in 3.2–3.4 and every pattern in 3.5, including bullish, bearish and negative cases. These fixtures are golden tests in CI.
- Include PAXG fixtures for a gold-market weekend closure and reopening, and for a thin-book wick that must not trigger a pattern.

### 4. AI intelligence

- Integrate Grok API through the backend.
- Create structured AI analysis responses.
- Analyse significant market events. **SMC events are first-class triggers:** confirmed sweeps, MSS/CHOCH, setups reaching "confirmed", and setup resolution.
- Generate bullish/bearish/neutral observations.
- Explain supporting indicators and associated risks.
- Give the AI the **structured SMC context** (structure per timeframe, active liquidity levels, POIs, active setups with their checklist results, upcoming news) and require it to:
  - reference only levels and zones that exist in the provided context, never invent prices;
  - state what would invalidate its observation;
  - name the competing scenario, for example "the sweep may be a genuine breakout".
- For PAXG, also send whether the gold market is open or closed, the Binance–Coinbase price difference, and upcoming US economic events. The AI must call the instrument PAXG, say so when the gold market is closed, and never present PAXG prices as XAUUSD prices.
- Validate AI output against the detected SMC data. Reject or flag any response that cites a price level or zone the engine did not produce.
- Maintain historical AI analysis.
- Control API usage through aggregation, caching and event-driven execution.

Never represent AI-generated opinions as guaranteed predictions.

### 5. 3D AI visualization

Create a futuristic animated neural network/brain visualization.

It must respond to actual system events:

- Idle: slow animation.
- Receiving data: active particle movement.
- Analysing: increased activity.
- **Pattern detected / setup state change: a distinct pulse or highlight tied to the actual detection event.**
- Analysis completed: completion animation.
- Error: error-state visualization.

Do not use random animations as a substitute for actual backend processing.

### 6. Dashboard

Create:

- Command Center, including a gold panel: PAXG on both venues, the price difference between them, whether the gold market is open (with the next open or close), and upcoming US events.
- AI Intelligence Center
- Technical Analysis
- **Smart Money / Liquidity Map:** multi-timeframe candlestick charts overlaid with swing points, BOS/MSS labels, EQH/EQL lines, session and previous-period highs/lows, OBs, FVGs, supply/demand zones, sweep markers, and mitigation state. PAXG charts also shade gold-market closures and mark thin-book wicks.
- **Setup Scanner:** live and recent pattern instances across instruments and timeframes, showing state, checklist results, confluence score, hypothetical entry/invalidation/target, risk-to-reward, and the AI commentary for each.
- **Economic Calendar:** upcoming high-impact events and blackout windows.
- Market Activity
- Whale Tracker
- Alert Center
- **Practice Trading:** the practice account, order ticket, open orders, positions, balances, history, and profit and loss after fees, for the spot and the futures practice accounts, all labelled as simulated (see 11)
- Historical Analytics (now including setup outcome statistics and the replay view)
- System Health (now including detector latency and the timeframe backfill status)

Use a professional futuristic dark theme.

### 7. Whale monitoring

Separate exchange large-trade detection from actual blockchain wallet monitoring.

Integrate suitable on-chain data providers only after evaluating their API access, pricing and coverage.

PAXG is an ERC-20 token on Ethereum. Once an on-chain provider is approved, wallet monitoring also covers large PAXG transfers and Paxos mint and burn events, which show the token supply growing or shrinking.

Large trades and order-book walls near detected liquidity levels or POIs should be shown as additional context in the Liquidity Map, but they must not change the deterministic detection rules.

### 8. Alerts

Configurable alerts (per instrument, timeframe, pattern and direction) for:

- Price, indicator and volume conditions (existing).
- Liquidity level swept / false breakout detected.
- BOS or MSS/CHOCH confirmed.
- Price entering a POI (OB, FVG or supply/demand zone).
- Pattern state transitions (triggered, confirmed, entry zone active, resolved).
- High-impact economic event approaching.
- PAXG price difference between Binance and Coinbase passing a threshold.
- Gold market opening or closing (PAXG, optional).
- A trading pair halted or delisted on a venue.
- **Practice order filled; practice stop, target or liquidation reached (see 11).**

Alerts must be de-duplicated, rate-limited and delivered through in-app, web and desktop notifications.

### 9. Web and desktop

- Share reusable frontend components.
- Use the same backend and data services.
- Implement desktop notifications.
- Support Windows and macOS packaging.
- Ensure the application behaves correctly when disconnected and reconnected. After reconnecting, SMC state and setup states must be resynchronised from the backend rather than calculated on the client.

### 10. Security

- Protect all API credentials.
- Keep AI API keys on the backend.
- Never expose exchange secrets in frontend code.
- Implement authentication, authorization and audit logging.
- Validate all AI outputs.
- Do not implement real-money trading in the initial release. SMC setups, hypothetical levels and the position-size calculator must not connect to any exchange's order-placement API. They may fill in a practice order ticket, which a person submits.
- Exchange test-network keys are created and stored on the server only, encrypted, and never returned to a client (revision 7).

### 11. Practice trading (new)

Let users practise buying and selling without real money. Practice orders are simulated inside the platform, but they fill from the venues' real live trades and order books: the platform never invents a price.

**Accounts**

- Each user has their own practice account, with a separate balance per venue, because a Binance balance can't pay for a Coinbase order.
- Default starting balances: 10,000 USDT on Binance and 10,000 USD on Coinbase. Admins can change the defaults.
- Users can reset their own account to the starting balances. Resets are audited, and the history before a reset stays visible.
- Each user reaches only their own practice account. Admins can't see other users' accounts either.
- Each user also has a futures practice account on Binance, with its own balance (10,000 USDT by default, which admins can change), reset and history (revision 9).

**Orders**

- Spot on every monitored pair: buy with cash, sell what you hold. On the Binance pairs, simulated futures too (revision 9, below): open a long or a short with 1×–5× leverage on isolated margin, add to it, close it, and attach a stop and target. No borrowing on spot, no cross margin, no leverage above 5×, and no futures on any test network or exchange.
- Market and limit orders, to buy or sell, and cancelling an open order.
- An optional protective stop and target attached to a buy. When one fills, the other is cancelled.
- A person places every manual order, after a confirmation step. Setups and the position-size calculator may fill in the order ticket ("Practise this setup"); the user reviews and submits it.
- Apart from a user's own automatic practice trading and, if they switch it on, its copy on their test-network account (below), setups, alerts, the AI and scheduled jobs never place, change or cancel an order. The order ticket never opens from AI output, and the AI never sees users' orders or balances.

**Automatic practice trading**

- Each user may switch on automatic trading for their own practice account, and for their futures practice account with a switch, rules and limits of its own (revision 9). Each is off by default, and nobody, admins included, can switch it on for someone else.
- On the spot account it acts only on confirmed bullish setups that match the user's rules: the patterns, the pairs, a minimum checklist score and a minimum reward for the risk at target 1. On the futures account (revision 9) it opens a long on a confirmed bullish setup and a short on a confirmed bearish one, as the user's rules allow (long only, short only, or both). It uses the leverage they set (1×–5×) and the same rules. The AI never decides an automatic order, and an indicator on its own never triggers one.
- For each such setup it places a practice limit buy at the setup's entry, sized as the user's rules say: a fixed amount of the quote currency (10 by default), or the position-size calculator's size at their risk per trade; with a protective stop at the invalidation and a target at target 1. It cancels the buy if the setup expires or is invalidated before the buy fills. On the futures account the order is a limit buy for a long or a limit sell for a short, cancelled in the same way. There, the fixed amount is the margin, so the trade's value is the amount times the leverage, and a trade whose stop lies beyond its liquidation price is skipped.
- Limits: the most open automatic trades (one per pair), the most automatic orders a day, and a daily loss limit that pauses it until the next UTC day. A stop control switches it off and cancels its open orders within 5 seconds. On the futures account the stop control cancels the entries not yet filled and keeps the open positions' stops and targets, and a "Close all" control closes those positions at market (revision 9).
- Every decision is logged with its reason, placed or skipped. Every automatic order is labelled "Automatic", audited with the setup and rules version that caused it, and alerted. Rule changes are audited. Switching it on offers the user notifications of each automatic buy, fill, stop or target sale and pause (revision 6).
- Decisions are deterministic: replaying the same setups, market data and rules gives the same decisions and fills.
- Its results are practice results like any other: labelled as simulated, never presented as expected performance.

**Simulated fills**

- Market orders walk the venue's order book level by level, so a large order pays slippage. Whatever the book can't fill is cancelled.
- A waiting limit order fills only when a venue trade prints through its price, up to the quantity traded through it, so partial fills happen.
- A protective stop triggers on a trade at or through its price, then fills like a market order.
- Fees are each venue's published base-tier maker and taker fees, configurable by an admin and stored with every fill.
- Orders must respect the venue's price step, quantity step and minimum order value.
- Each fill records the market data it was based on. Replaying the same market data and orders must give the same fills.
- Refuse new orders, with the reason, when the pair's market data is delayed or has a gap, or the pair is halted. Never fill at a stale price.

**Results and labelling**

- Show balances, positions, realised and unrealised profit and loss after fees, and order and fill history, from a ledger that always reconciles.
- Label every practice screen *"Practice trading: simulated orders, no real money"*, and every result as simulated. Never present practice results as expected performance.
- State the simulation's limits: a practice order neither moves the market nor waits in a queue, and fills on thin books are less certain and flagged "thin book".
- Audit every order placed, cancelled, refused or filled, and every reset.

**Simulated futures (revision 9)**

- **Positions.** On the Binance pairs, each user's futures practice account holds one position per pair, long or short, on isolated margin with 1×–5× leverage (1× by default). The leverage is fixed when a position opens.
- **Orders.** A user can:
  - open a position with a market or limit order, add to it, and close part or all of it with an order that only reduces it;
  - attach a stop and a target that cancel each other (for a short, the stop above the entry and the target below);
  - cancel a waiting order.

  A person places every manual futures order after a confirmation step that shows the side, leverage, margin, the trade's value, the liquidation price and the estimated fees. "Practise this setup" fills in a short on a bearish setup, and a spot buy or a futures long on a bullish one.
- **Margin and liquidation.** Margin is the trade's value divided by its leverage, taken from the free futures balance with the opening fee. Each position shows its liquidation price, from a maintenance margin of 0.5 % of its value by default, which admins can change. When a live trade prints at or through that price, the position closes at market and is marked "Liquidated". It loses its margin and no more.
- **Fills.** Futures orders fill like spot practice orders, from Binance's live spot trades and order books, for both sides. They follow the spot pair's price step, quantity step and minimum order value, and are refused for the same reasons.
- **Fees and funding.** Fees are Binance's base-tier USDⓈ-M futures maker and taker fees, configurable by an admin and stored with every fill. A liquidation pays the taker fee and nothing more. Funding payments are not simulated.
- **Labels.** Every futures screen keeps the practice banner and adds *"Futures (simulated): leverage multiplies gains and losses"*. It states the simulation's limits: spot prices, no funding payments, and one maintenance margin rate.
- **Never sent out.** Futures orders are never sent to any test network or exchange. The test network's automatic switch belongs to automatic spot trading only.

**Test-network orders (revision 7)**

- Each user may connect their own account on Binance's Spot Test Network and send spot market and limit orders, to buy or sell, on the monitored Binance pairs the test network lists, and cancel them, from the Practice Trading page. The test network's own engine matches them, and they are paid for with test funds that are worth nothing. Each user reaches only their own test-network orders and balances.
- Keys are made and kept on the server: the server creates an Ed25519 key pair for each user and shows only its public half; the user registers it on the test network and enters the API key it returns. The private key and the API key are stored encrypted, with the decryption key held outside the database and readable only by the broker. No endpoint returns them, and they are never logged.
- The broker sends requests only to a fixed list of test-network hosts, and refuses to start or to send a request otherwise. Order and account endpoints may appear only in its test-network adapter; production order endpoints stay forbidden everywhere.
- Orders follow a state machine. A retried submission never makes a second order, and a request with no answer is never sent twice. Fills and changes come from the venue's user-data stream, and the platform reconciles with the venue after any disconnect or restart. Requests stay within the venue's rate limits.
- Limits are checked on the server before an order leaves: an order's value (100 USDT by default), the open orders (5) and the day's loss (200 USDT). Admins can change them, and an admin kill switch cancels every open test order and blocks new ones until it is switched off.
- Every test-network screen and result says "Test network: test funds", in a banner unlike the practice banner. The ticket shows the test network's own prices, never the live exchange's, and confirms the venue, side, quantity, price, estimated cost and fees before sending.
- When the test network is reset (about monthly, without notice), the platform marks the open orders it lost "reset by the venue" and tells the user.
- Every order request, venue response and order state change, every key and limit change, and every use of the kill switch is audited.
- Coinbase: the requests and responses of Coinbase Advanced Trade orders are checked against Coinbase's sandbox. No Coinbase order is sent to any matching engine.

**Automatic trading on the test network (revision 8)**

- A user whose automatic practice trading is on, on the Binance practice account, may also switch it on for their test-network account, once their key is verified. It is off by default, and nobody, admins included, can switch it on for someone else.
- It decides nothing of its own: each automatic practice buy is also placed on the test network, as the same limit buy at the setup's entry, for the amount the user's rules give (a fixed amount, or the position-size calculator's size capped by the order value limit). It is not sent, and the decision says why, when the test network's price is more than 1 % from the live market's, the test network doesn't list the pair, a test-network limit refuses it, the kill switch is on, or the test balance is too low.
- It cancels the buy if the setup expires or is invalidated before the buy fills. Once the buy fills, in whole or in part, the test exchange holds the exit: a stop that sells at market at the setup's invalidation and a limit sell at target 1, one cancelling the other, for the quantity bought less the fee. If the exchange refuses the exit because its price has already passed one of them, the platform sells at market and records why.
- The test network's limits apply to automatic buys; no limit refuses an exit. The stop control switches both off and cancels their automatic orders, exits included, within 5 seconds, and the kill switch cancels every test-network order, exits included. Neither sells what was bought, and such a trade is shown as having no exit.
- A cut or a restart never makes a second automatic buy or a second exit, and never loses an exit: after any reconnect or restart the platform reconciles order lists too, and places an exit that is missing for a filled automatic buy. A venue reset marks automatic trades "reset by the venue".
- Every automatic test-network order is labelled "Automatic", linked to its setup and practice decision, audited with the rules version and the gap between the two prices, and alerted. Each practice decision records whether it went to the test network, or why not.
- Not in revision 8: a stop and target attached to a manual test-network buy, and "Practise this setup" on the test network.

**Out of scope**

- No order reaches a production exchange, and no money moves: no deposits, withdrawals or transfers.
- Real-money trading stays out of the initial release (see 10), automatic or not.
- No futures on any test network or exchange: simulated futures stay on practice balances (revision 9).

## Engineering requirements

Use a monorepo with separate applications and reusable packages. The SMC engine must be a **framework-independent, pure TypeScript package** (for example `packages/smc-engine`) that takes candles and returns detections. Live processing, replay/backtest and tests all use this same package.

Implement:

- Clean architecture
- Modular services
- Typed API contracts (including SMC entities and setup state events)
- Database migrations
- Environment configuration (including SMC parameter sets and versioning)
- Structured logging
- Automated tests (unit, golden-fixture tests for the SMC engine, integration and end-to-end)
- Docker deployment
- CI/CD
- Technical documentation, including an **SMC rulebook** that states every definition, parameter and default value used by the engine.

### Data model additions (to be detailed in the schema design)

- `swing_points` (instrument, timeframe, type, price, time, confirmed_at, structure_level)
- `structure_events` (BOS / MSS / CHOCH, direction, broken swing, candle, timeframe)
- `liquidity_levels` (type: EQH / EQL / PDH / PDL / PWH / PWL / session / range / weekend, price, touches, status, swept_at, sweep_extreme)
- `poi_zones` (type: OB / FVG / supply / demand, direction, top, bottom, timeframe, internal/external, fill %, status)
- `trading_ranges` (high, low, equilibrium, start, end)
- `setups` (pattern type, direction, instrument, timeframes, current state, entry zone, invalidation, targets, risk-to-reward, confluence score, rule-set version, quality flags such as underlying-closed or low-liquidity)
- `setup_transitions` (setup, from_state, to_state, time, triggering candle, reason)
- `setup_checklist_results` (setup, item, pass/fail, evidence)
- `setup_outcomes` (setup, result, MFE_R, MAE_R, resolved_at)
- `economic_events` (source, title, country/currency, impact, scheduled_at, actual/forecast/previous)
- `instruments` (venue, symbol, base/quote, asset class: crypto or tokenised gold, instrument profile, underlying-market calendar, venue status)
- `instrument_profiles` (versioned SMC and indicator parameter sets)
- `underlying_market_closures` (calendar, start, end, reason: weekend / daily break / holiday)
- `cross_venue_spreads` (instrument, venue pair, USD-normalised price difference, time)
- `practice_accounts` (user, venue, kind: spot or futures, starting balance, resets)
- `practice_orders` (account, instrument, side, type, quantity, limit and stop prices, status, idempotency key, source: manual, setup or automatic; for futures, reduce only and the leverage)
- `practice_positions` (futures account, instrument, side: long or short, quantity, entry price, leverage, margin, liquidation price, status: open, closed or liquidated) (revision 9)
- `practice_fills` (order, price, quantity, fee, maker or taker, the market data the fill was based on)
- `practice_ledger` (account, asset, amount, reason, reference; for futures, the reasons margin, realised result and liquidation too)
- `practice_strategies` (user, account, switched on, also on the test network, rules, limits, version; for futures, the directions and the leverage)
- `practice_auto_decisions` (strategy, setup, direction, placed or skipped, reason, rules version, order, sent to the test network or why not, the gap between the two prices)
- `testnet_keys` (user, key pair id, public key, sealed private key, sealed API key, status)
- `testnet_orders` (user, pair, side, type, quantity, limit and stop prices, status, client order id, venue order id, executed quantity and value, source: manual or automatic, and for an automatic order its setup, decision and order list)
- `testnet_fills` (order, venue trade id, price, quantity, commission, maker or taker)
- `testnet_accounts` (user, the venue's balances, a reset noticed)

Time-series tables use TimescaleDB hypertables where appropriate.

## Development approach

Do not start by implementing the entire system immediately.

First:

1. Analyse the requirements.
2. Produce a feasibility assessment, including the SMC definitions that need judgement calls, PAXG volume and order-book depth on each venue, the optional spot-gold reference feed, and the economic calendar provider.
3. Prepare a detailed architecture document.
4. Identify technical risks and third-party dependencies. At minimum, address these SMC risks: subjectivity of definitions, repainting / look-ahead bias, sensitivity to parameters, false positives in ranging markets, the cost of running detection on many instruments × timeframes, and users misreading setups as trade advice. For PAXG, also address thin liquidity, trading while the gold market is closed, the premium or discount to spot gold, the USDT quote currency, and the risk of a pair being delisted.
5. Define database schemas and API contracts.
6. Create a phased implementation plan. The SMC work should come after core market data and technical analysis are in place, and be split into at least: (a) market structure + liquidity primitives, (b) POIs, (c) pattern state machines + checklist, (d) charts/overlays + Setup Scanner, (e) outcome tracking + replay. PAXG ingestion, the gold-market closure schedule and the cross-venue price check belong to the market-data phase. The gold instrument profile is calibrated during the SMC phases.
7. Define acceptance criteria for every phase.

Wait for approval before starting implementation.

After approval, implement one phase at a time.

Do not move to the next phase until the current phase passes its acceptance criteria.

### Minimum acceptance criteria for the SMC phases

- Every concept in 3.2–3.4 and every pattern in 3.5 passes golden-fixture tests, including bullish, bearish and negative (must-not-detect) cases.
- Replaying stored candles gives exactly the same detections as live processing of the same candles.
- No confirmed detection changes after the fact (verified by a repaint test).
- Detection latency from candle close to published event stays within an agreed budget (to be set in the architecture document) for the configured instrument × timeframe matrix.
- Chart overlays match the stored detections exactly.
- The AI never cites a level that isn't in its SMC context (verified with automated output-validation tests).
- The gold profile passes its own golden fixtures, including closure, reopening and thin-book cases.
- PAXG candles inside gold-market closures are flagged, and with default settings no setup that forms during a closure reaches "confirmed".

## Final acceptance criteria

The finished application must:

- Receive genuine live market data for the configured cryptocurrencies, and for gold through PAXG (Binance PAXG/USDT and Coinbase PAXG-USD).
- Calculate validated technical indicators.
- **Detect SMC structure, liquidity, POIs and the four liquidity-trap patterns deterministically, without repainting, validated against labelled reference data.**
- **Show the confluence checklist, hypothetical levels and risk-to-reward for each setup, clearly labelled as educational analysis.**
- **Flag PAXG activity while the gold market is closed, and keep PAXG clearly distinguished from XAUUSD everywhere.**
- Generate AI market analysis using real input data.
- Display actual processing states through the 3D visualization.
- Store historical analysis, signals, **setup state histories and setup outcomes**.
- Generate configurable alerts.
- **Let users practise buying and selling with simulated orders filled from live market data, clearly labelled as simulated, without any exchange connection.**
- **Let users switch on automatic practice trading under their own rules and limits, on practice balances only, with every decision logged and every automatic order labelled and audited.**
- **Let users practise futures on a simulated futures account: long and short trades with 1×–5× leverage on isolated margin, by hand or automatically under their own rules, on practice balances only and clearly labelled as simulated.**
- **Let users send orders to Binance's Spot Test Network with test funds: keys made and kept on the server, limits and a kill switch checked before an order leaves, the platform's records equal to the venue's, and no way for an order to reach a production exchange.**
- **Let users also switch on their automatic trading for their test-network account, with each trade's exit held by the test exchange, and every automatic test-network order labelled and audited.**
- Work as both a web and desktop application.
- Recover correctly from network interruptions.
- Have automated tests and deployment documentation.

The final product must be maintainable, secure, scalable and reliable.

Do not sacrifice actual functionality for visual appearance.

## Glossary

| Term | Meaning |
|---|---|
| SMC | Smart Money Concepts: price-action analysis based on liquidity and institutional order flow |
| BOS | Break of Structure: trend continuation |
| MSS / CHOCH | Market Structure Shift / Change of Character: potential trend reversal |
| EQH / EQL | Equal Highs / Equal Lows: resting liquidity pools |
| OB | Order Block: the last opposing candle before a displacement |
| FVG | Fair Value Gap: a three-candle price imbalance |
| POI | Point of Interest: an OB, FVG or supply/demand zone |
| Sweep | Price trades beyond a liquidity level and closes back inside |
| Displacement | A strong, impulsive, ATR-relative move |
| R:R | Risk-to-reward ratio of the hypothetical levels |
| MFE / MAE | Maximum favourable / adverse excursion after a setup is confirmed |
| PAXG | PAX Gold: an ERC-20 token issued by Paxos; each token represents one fine troy ounce of gold |
| XAUUSD | Spot gold in US dollars per troy ounce, as quoted by FX and metals brokers |
| Underlying closed | A period when PAXG still trades but the gold market it tracks is closed |
| Thin-book wick | A wick printed by very little traded volume on a thin order book |
| Practice trading | Buying and selling with simulated orders, filled from live market data, with no real money |
| Long | A trade that gains when the price rises |
| Short | A trade that gains when the price falls: it sells first and buys back later |
| Leverage | How many times larger a futures trade is than the margin put into it |
| Isolated margin | Money set aside for one futures position; the most that position can lose |
| Liquidation | Closing a futures position at market when its losses reach its margin |
| Futures (simulated) | Practice futures trades on simulated balances, filled from live spot market data, with no real money |
| Slippage | The difference between the price expected and the price filled, when an order walks the order book |
