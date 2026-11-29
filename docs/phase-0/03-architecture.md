# 03 · Architecture

| | |
|---|---|
| Status | Approved 2026-11-10 (Phase 0 sign-off, recommended defaults). Amended 2026-11-13: practice trading (§21). Amended 2026-11-22: exchange test networks (§22) and automatic trading on the test network (§23). Amended 2026-11-25: simulated futures (§24). |
| Date | 2026-11-09 |
| Related | [Requirements analysis](01-requirements-analysis.md) · [Data model](05-data-model.md) · [API contracts](06-api-contracts.md) · [SMC rulebook](07-smc-rulebook.md) · [Feasibility](02-feasibility.md) (verified versions and vendor facts) |

## 1. Principles

1. **Real data, real processing.** No production code path produces simulated values. A *replay venue* exists for tests and demos, and the UI always labels it as a replay.
2. **Deterministic core, I/O at the edges.** Indicators and the SMC engine are pure TypeScript packages. Services wrap them with persistence, messaging and networking.
3. **The database is the source of truth.** Redis carries notifications, queues, caches and leases. Everything in Redis can be rebuilt.
4. **One code path for live and replay.** Replays run the same engine over stored candles.
5. **Fail visibly.** Data gaps, delays, paused analysis, budget stops and errors are shown in the UI, never hidden.
6. **Secure by default.** No secrets in clients, least privilege everywhere, every sensitive action audited.
7. **Boring infrastructure first.** One PostgreSQL/TimescaleDB, one Redis-compatible store and Docker Compose. Kubernetes only when scale demands it.

## 2. System context

```mermaid
flowchart LR
  user([Users<br/>web browser / desktop app]) -->|HTTPS + WSS| platform[Crypto Intelligence Platform]
  platform -->|public REST + WebSocket| binance[(Binance spot<br/>public market data)]
  platform -->|public REST + WebSocket| coinbase[(Coinbase<br/>public market data)]
  platform -->|HTTPS, server-side key| grok[(xAI Grok API)]
  platform -->|HTTPS| cal[(FRED / BEA / Fed<br/>release calendars)]
  platform -.->|Phase 11| chain[(On-chain data providers)]
```

## 3. Containers

```mermaid
flowchart TB
  subgraph clients[Clients]
    web[Web app<br/>React SPA]
    desk[Desktop app<br/>Tauri 2 + same SPA]
  end
  caddy[Caddy<br/>TLS, static files, reverse proxy]
  api[api<br/>NestJS REST + Socket.IO]
  ing[ingestor<br/>venue connections, candles, books]
  ana[analyzer<br/>indicators, SMC engine, setups, alert rules]
  jobs[jobs<br/>BullMQ: AI, notifications, backfill, calendar, replay]
  brk[broker<br/>practice orders, simulated fills · Phase 14]
  pg[(PostgreSQL + TimescaleDB)]
  rd[(Valkey / Redis<br/>streams, pub/sub, queues, cache, leases)]
  web --> caddy
  desk --> caddy
  caddy --> api
  api --- rd
  api --- pg
  ing --- rd
  ing --- pg
  ana --- rd
  ana --- pg
  jobs --- rd
  jobs --- pg
  brk --- rd
  brk --- pg
  ing -->|WS + REST| ex[(Binance / Coinbase)]
  jobs -->|HTTPS| grok[(Grok)]
```

| Service | Responsibility | Scaling | State |
|---|---|---|---|
| **api** | REST API, Socket.IO gateway, authentication, RBAC, audit logging | Stateless; horizontal behind Caddy (Socket.IO Redis adapter, WebSocket-only transport) | None |
| **ingestor** | Venue connections, normalisation, candle building, order books, gap and delay detection, large trades, walls, cross-venue spread, feed health | One active instance per venue (Redis lease); optional warm standby | In-memory order books, rebuilt from snapshots |
| **analyzer** | Indicators, SMC engine, setups, checklist, outcomes, alert-rule evaluation | Partitioned by instrument through Redis leases; add instances to scale | Engine state, checkpointed to PostgreSQL |
| **jobs** | BullMQ processors: AI analysis, notifications, backfill, calendar sync, pair-status polling, closure-calendar generation, replays, maintenance, on-chain (Phase 11) | Horizontal; per-queue concurrency and rate limits | None |
| **broker** (Phase 14) | Practice orders: fills them from live trades and order books, and settles balances. Never contacts a venue. | One active instance (Redis lease) with a warm standby | None: orders and the ledger are in PostgreSQL |
| **PostgreSQL + TimescaleDB** | All durable data | Vertical first; read replica later | Durable |
| **Valkey / Redis** | Streams, pub/sub, BullMQ, caches, leases, Socket.IO adapter | Single node (AOF enabled for BullMQ) | Rebuildable, except queued jobs |
| **Caddy** | TLS (automatic certificates), static web hosting, reverse proxy | Single | None |

All backend services (four, and the broker from Phase 14) ship in one `server` image with different entrypoints.

## 4. Monorepo

pnpm workspaces + Turborepo + TypeScript project references.

```
apps/
  api/                NestJS: REST + Socket.IO gateway
  ingestor/           NestJS standalone: venue connections → normalised market data
  analyzer/           NestJS standalone: indicators, SMC engine, setups, alert evaluation
  jobs/               NestJS standalone: BullMQ processors
  web/                Vite host for the shared React app
  desktop/            Tauri 2 host (src-tauri) for the same React app
packages/
  contracts/          zod schemas + inferred types: REST, WebSocket, events, AI input/output, profile parameters
  domain/             entities and value objects: Instrument, Timeframe, Candle, decimal helpers, time alignment, position-size calculator
  exchange-adapters/  Binance, Coinbase and replay venues (framework-free)
  market-data/        candle builder, order-book engine, gap detector (framework-free)
  indicators/         streaming + batch indicators
  smc-engine/         SMC reducer, rules, patterns, labelled fixtures
  ai/                 LLM provider interface, Grok provider, prompt templates, context builder, validators
  db/                 SQL migrations, Kysely types, repositories
  app/                React application: routes, pages, state, platform interface
  ui/                 design system: theme tokens, shadcn/ui components, charts, 3D brain
  observability/      logger, metrics and tracing setup
  config/             shared tsconfig, ESLint and Tailwind presets
tools/
  reference-data/     Python (TA-Lib) scripts that generate indicator reference datasets
  recorder/           records raw venue messages for replay fixtures
infra/
  docker/             Dockerfiles, Compose files (dev, staging, prod), Caddyfile
docs/
```

**Dependency rules** (enforced in CI with dependency-cruiser):

- `contracts` depends only on zod. `domain` depends on nothing internal.
- `indicators`, `market-data` and `smc-engine` depend only on `domain` (and `smc-engine` on `indicators` for ATR). They never import NestJS, Redis or database code.
- `app` and `ui` import only `contracts` and `domain` from the server side.
- Packages never import apps.

**Inside each NestJS app**, clean architecture layers: *domain* (from packages) → *application* (use cases and ports) → *infrastructure* (Kysely repositories, Redis, BullMQ, venue clients, Grok) → *interface* (controllers, gateways). Ports let tests swap in fakes.

## 5. Market data pipeline

### 5.1 Venue adapters

- Each adapter maps a venue's messages to normalised events: `TradeEvent`, `BookSnapshot`, `BookDelta` (with sequence range), `TickerEvent`, `VenueKline` (Binance), `Heartbeat` and `VenueStatus`. Venue-specific channels, limits and sync rules are in [feasibility §3](02-feasibility.md#3-market-data-venues).
- A connection manager per venue:
  - spreads streams across connections within the venue's limits;
  - reconnects with exponential backoff and jitter (1 s → 30 s);
  - reconnects proactively before the venue's maximum connection lifetime;
  - answers pings and keeps a subscription registry so it can resubscribe automatically.
- A REST budgeter per venue mirrors the venue's request-weight rules as a token bucket. It honours `Retry-After` and pauses completely on 429 or 418 responses.

### 5.2 Candles

- **1m is the base timeframe.** 5m, 15m, 1h, 4h and 1d are aggregated from final 1m candles, aligned to UTC.
- **Binance**: the venue's 1m kline stream is authoritative for OHLCV (`source = exchange_kline`). Trades fill the micro volume profile (rulebook §3.5) and taker volume.
- **Coinbase**: 1m candles are built from trades (`source = trades`), because Coinbase has no 1m candle stream.
  - A candle is finalised 2† s after the minute boundary.
  - Missed trades are detected from the per-product `sequence` and the `last_trade_id` in the 1 s heartbeat. If a gap happened during that minute, the candle is repaired from REST before it's finalised (`quality = repaired`).
  - Coinbase REST has no 4h granularity, so 4h is always aggregated from 1h.
- **Minutes with no trades** get a flat candle (O = H = L = C = previous close, volume 0), so every minute exists on both venues. Coinbase REST omits empty intervals; the builder fills them in.
- All candles that close at the same boundary are written in one transaction. Then a wake-up entry goes to `md:candles:{instrumentId}`.
- **Consistency checks**: Binance 1m, 1h, 4h and 1d are compared nightly against the venue's REST klines (an exact match is expected). Coinbase 1h and 1d are compared against REST candles, and any differences are reported.

### 5.3 Order books

- One local L2 book per instrument, maintained with the venue's snapshot + delta procedure and validated by sequence number. On any inconsistency the book is discarded and re-snapshotted, and a `depth` gap is recorded.
- Outputs:
  - a conflated top-50 snapshot to clients at 10 Hz;
  - 1 Hz metrics to the database (spread and depth within ±0.1%, ±0.5% and ±1%, plus imbalance);
  - a full snapshot to the database every 10 s;
  - wall detection (§5.6).

### 5.4 Gap and delay detection

| Signal | Detected by | Action |
|---|---|---|
| Sequence gap | Book update IDs, trade IDs, feed sequence numbers | Record a `data_gaps` row, resync the book, schedule a backfill |
| Silent stream | No message or heartbeat within max(30 s, 3 × the expected interval) | Reconnect; the gap starts at the last message |
| Missing candle close | No final 1m candle 10 s after boundary + grace | Backfill job for that minute |
| Reconnect | Connection lifecycle | Gap from disconnect to the first message after reconnecting; backfill |
| Delay | Exchange event time vs receive time; p50 > 2 s over 60 s | Feed status `degraded (delayed)` |
| Clock drift | Local clock vs venue server time, every 5 min | Health warning above 500 ms (hosts run chrony) |

**Backfill** runs on the `backfill` queue with a per-venue rate limiter. It fetches candles (and trades, where available, for micro profiles), upserts them with `quality = repaired`, closes the gap record and wakes the analyzer. Analysis waits at a gap and resumes in order (rulebook §9), so nothing already published changes.

### 5.5 Instruments, pair status and gold specifics

- Instruments live in the database. The ingestor listens on `config:instruments` and subscribes or unsubscribes live, with no restart.
- Pair status is polled every 5 min (`pair-status` job). A halted or delisted pair stops its feed, keeps its history and raises a health alert.
- **Gold-market closure calendar**: a weekly rule in `America/New_York` (closed Friday 17:00 → Sunday 18:00, plus the daily 17:00–18:00 break) generates closures 8 weeks ahead, every day. Admins add holidays. The candle builder sets `underlying_closed`.
- **Cross-venue spread**: computed every second from tickers, as Binance PAXG/USDT × Coinbase USDT-USD vs Coinbase PAXG-USD. A row is stored every 10 s and the value is fed to alert evaluation.

### 5.6 Exchange whale signals

- **Large trades**: threshold = max(floorUsd, the 99.9th percentile of trade notional over the trailing 24 h), per instrument. Fills are grouped into one taker order before thresholding:
  - **Coinbase**: by `taker_order_id`, which the `matches` channel provides.
  - **Binance**: an aggTrade covers one taker order *at one price*. Consecutive aggTrades with the same event time, the same side and contiguous trade ids are merged into one sweep.
  - **Other cases**: same-side fills within 250 ms.
- **Walls**: a price level whose notional is ≥ 10† × the median level notional within ±1% of mid, and above a floor. Each wall's lifetime is tracked, and its removal is classified as `filled` (traded through) or `pulled` (cancelled).

## 6. Event backbone

| Mechanism | Name | From → to | Purpose |
|---|---|---|---|
| Stream | `md:candles:{instrumentId}` | ingestor → analyzer | Wake-up signal: candles are final at boundary t. The analyzer reads the candles from PostgreSQL. |
| Stream | `md:events` | ingestor → api, jobs | Gaps, feed status, large trades, walls, spreads |
| Stream | `md:trades:{instrumentId}` (Phase 14) | ingestor → broker | Every trade (capped), for practice fills |
| Stream | `practice:events` (Phase 14) | broker → api | Order, fill and balance updates for each user's `practice` channel |
| Stream | `an:events` | analyzer → api, jobs | Indicator updates, SMC detections, setup transitions |
| Stream | `ai:events` | jobs → api | AI analysis lifecycle |
| Stream | `alerts:events` | analyzer → jobs, api | Fired alerts |
| Stream | `sys:activity` | all → api | Activity counters for the 3D view |
| Pub/sub | `live:{channel}` (`ticker:*`, `book:*`, `candles:*`, `spread` on `market:*`) | ingestor → every api → clients | High-frequency, conflated, no replay; plain JSON envelopes ([ADR 014](../adr/014-live-fan-out-without-socketio-adapter.md) replaced the Socket.IO emitter) |
| Pub/sub | `config:instruments`, `config:closures` | api, jobs → ingestor, api | Admin changes and pair-status changes take effect without a restart |
| Keys | `ticker:{id}`, `book:{id}` (60 s / 30 s TTL), `feed:status:{venue}` (15 s TTL) | ingestor → api | Latest values for REST and subscribe snapshots; feed health per venue, written by that venue's lease holder |
| BullMQ | `ai-analysis`, `notifications`, `backfill`, `replay`, `calendar-sync`, `pair-status`, `closure-calendar`, `maintenance`, `onchain` | → jobs | Units of work with retries, rate limits and scheduling |

> Phase 2 runs `pair-status` (every 5 min), `closure-calendar` (daily) and the nightly candle consistency check as scheduled tasks on the `maintenance` queue rather than queues of their own: each is one small job at a time, so separate queues would add nothing.
>
> Phase 4: the analyzer, not `jobs`, consumes the `replay` queue ([ADR 017](../adr/017-smc-runtime-boundaries-ids-digests-replays.md)). `an:events` carries indicator points (`indicators.closed`) and SMC detections (`smc`). A new key, `an:published:{runId}`, records how far each run's detections have been published.

- Streams are capped (`MAXLEN ~`) at about 7 days of entries. Every api instance reads every stream with its own cursor, so each one can fan out to its own clients.
- **Leases** (`lease:ingestor:{venue}`, `lease:analyzer:{instrumentId}`) have a 15 s TTL and are renewed every 5 s. Each lease carries a fencing epoch. Analyzer checkpoints are updated only `WHERE lease_epoch <= $epoch`, so a former owner can't overwrite a newer one.
- **Idempotency**: detection inserts are protected by unique keys that include `run_id`. BullMQ job IDs are deterministic (for example `backfill:{instrumentId}:{gapId}`).

## 7. Analysis pipeline

- **One actor per instrument.** On a wake-up, it loads the next expected candles from PostgreSQL, in order, for every TF that closes at that boundary.
  - If a candle is missing, it waits and reports "paused: data gap".
  - Otherwise it steps the indicators and the SMC engine, then writes the detections, setup transitions and checkpoint in **one transaction**, and publishes to `an:events`.
- **Checkpoints**: engine state is serialised (JSON, gzip) every 60 boundaries and on shutdown. A restart loads the checkpoint and replays the candles since then through the same reducer, so the result is identical.
- **Warm-up**: a new live run (new instrument or new parameters) first replays enough history for every TF (at least 500 candles of the highest TF in use). Warm-up events are stored with a `warmup` flag and never alert.
- **Outcomes** are part of engine state. Ambiguity is resolved with 1m candles (rulebook §6.1).
- **Alert evaluation** runs inside each instrument actor on 1 Hz ticker updates, `an:events` and `md:events`. Rules are cached and refreshed on `config:alerts`. Cooldowns and de-duplication keys live in Redis.
- **Replays** run on the `replay` queue: the same engine, a new `run_id` with `mode = replay`, and a digest that can be compared with the live run.

> **As implemented in Phase 3 (indicators only).** The analyzer (`apps/analyzer/src/analysis/`) runs the parts of this pipeline the indicators need.
>
> **Runs and leases**
>
> - One actor per instrument, behind `lease:analyzer:{id}`: 15 s TTL, renewed every 5 s.
> - One open live run per instrument. A change of profile, settings (`params_hash`) or rules version (`ruleset_version`, today `indicators-1`) supersedes the run and starts a new one.
> - The lease has no fencing epoch yet. Indicator writes are idempotent and deterministic, so a brief overlap between two holders writes the same values twice. Epochs arrive with the Phase 4 checkpoints, which are not idempotent.
>
> **Warm-up**
>
> - Each timeframe starts `HISTORY_CANDLES` (1,000) candles before the run's start, which meets the "at least 500 candles of the highest timeframe" rule.
> - The ingestor records history gaps so the backfill job fetches that history. 1m comes from 7 days of 1m candles. 5m, 15m, 1h, 4h and 1d come from the venues' REST candles directly whenever the stored history is short; with 7 days of 1m, 5m is long enough without them.
> - A timeframe waits while its history is incomplete or being backfilled.
> - It waits at most 120 s for a gap to be recorded. After that it accepts a shorter history: the pair was listed later, or the venue is the replay venue, which has no history at all.
> - The candle each timeframe starts at is stored on the run (`series_origins`) the first time. A restart, or older history that arrives later, never changes what a run computes.
>
> **Live**
>
> - A `md:candles:{id}` entry wakes the actor. Every 5 s it is also woken to retry paused timeframes.
> - A missing candle, or a partial one whose gap is still open, holds that timeframe back. Its state reads "paused: data gap", as ADR 005 requires.
> - Some minutes were lost before anything recorded a gap, for example by Phase 2's defect 1. Nothing would ever repair those minutes, and analysis would wait at them for ever. The nightly consistency check therefore looks for holes in each instrument's stored 1m history, records each hole as a gap and queues it for the backfill. It also runs on demand: `cip-jobs consistency YYYY-MM-DD`.
> - Values go to `analysis.indicator_values`. Points stored for the first time are published on `an:events`.
>
> **Restarts**: there are no checkpoints yet. A restart recomputes the run from its start (the same values; nothing is re-published), and its cost grows with the run's age until Phase 4 adds checkpoints.

> **As implemented in Phase 4** ([ADR 017](../adr/017-smc-runtime-boundaries-ids-digests-replays.md)). The SMC engine (`packages/smc-engine`) joins the indicators in the same loop.
>
> **One loop per instrument**
>
> - The actor's `RunProcessor` walks the run boundary by boundary from each timeframe's origin. At each boundary every due timeframe's candle steps its indicator series, and the candles step the engine together, in one call.
> - The rules version is now `indicators-1+smc-0.1.0`. Profiles moved to version 2 (with `smc` settings), which superseded the Phase 3 runs.
> - Phase 5 adds the points of interest to the same loop: rules version `indicators-1+smc-0.2.0`, profiles version 3, a `poi_zones` projection, and `zone.created` and `zone.status` on `an:events` and the `smc` channel. The runtime itself is unchanged.
> - Phase 6 adds the setups (rulebook §5–§8) to the same loop: rules version `indicators-1+smc-0.3.0`, profiles version 4, four setup projections, and `setup` entries on `an:events` for the `setups` channels. Outcomes are part of engine state, and the 1m candles the engine already takes resolve ambiguity, as this section says. The engine's checkpoint format is 4: a run whose checkpoint the code cannot continue is superseded and a new one warms up, as any rules change does. The runtime itself is unchanged.
> - The whole instrument now waits at the first candle that can still be repaired, where Phase 3 held back only that timeframe. This is ADR 005's strict order. A gap declared unrepairable is stepped over with a gap marker, which ends ranges and drops pending sweeps on that timeframe.
>
> **Writes, checkpoints and fencing**
>
> - Values, detection events, projections and (every 60 boundaries, and on shutdown) the checkpoint are written in one transaction. The checkpoint holds the engine state, every indicator series and the next candle per timeframe, as gzip JSON.
> - A restart resumes from its checkpoint instead of recomputing the run.
> - Each lease acquisition takes an epoch from `lease:analyzer:{id}:epoch`, a counter with no TTL. Each transaction first locks the run's checkpoint row and stops if a newer epoch holds it. A checkpoint is replaced only by an epoch at least as new.
> - Each step writes under the epoch it started with. Leases are renewed on their own 5 s timer, never behind analysis work such as a warm-up.
> - Detection ids are derived from the run and the event's natural key, so a takeover rewrites the same rows instead of adding new ones.
>
> **Publishing**
>
> - Detections are published on `an:events` after the commit, as entries of type `smc`. Warm-up detections are not published.
> - A cursor, `an:published:{runId}`, acts as an outbox. A new holder first publishes what a dead holder stored but never published.
> - Detections published more than 120 s after their candle closed carry `late_detection`.
>
> **Replays**
>
> - The analyzer consumes the `replay` queue (`ReplayWorker`, one job at a time), not `jobs`: the engine runtime lives in the analyzer.
> - A replay copies the series origins and profile of the live run that covers the period, and records it as its source. Its digest must then equal the live run's.
> - `node apps/analyzer/dist/cli.js replay <instrumentId> <from> <to>` runs a replay in-process and prints both digests. `digest <runId> <from> <to>` prints one run's.
> - Phase 12 ([ADR 026](../adr/026-historical-analytics-and-replay-ui.md)): a replay may change a curated set of setup settings for itself, kept on its own run (`detection_runs.settings` and `params`); the API compares any two runs of an instrument by digest, settings and natural keys; the CLI takes the settings as a JSON argument. Replays still never publish detections.
>
> **Observability**
>
> - A new metric, `cip_smc_step_ms`, records the engine time per boundary. Phase 3's `cip_analysis_publish_lag_ms` now covers SMC detections too, labelled by `kind`.
> - The analyzer's heartbeat detail reports the step p95 over the latest 4,096 boundaries.

## 8. AI pipeline

```mermaid
sequenceDiagram
  participant A as analyzer
  participant J as jobs (ai-analysis)
  participant G as Grok API
  participant D as PostgreSQL
  participant U as api → clients
  A->>J: significant event (score)
  Note over J: aggregate per instrument (60 s debounce)<br/>budget guard, cooldown, cache check
  J->>D: build context snapshot (ids for every item)
  J->>G: chat completion, structured output (JSON Schema)
  G-->>J: JSON response + usage
  Note over J: validate: schema → ids → numbers → policy<br/>one repair attempt, else reject
  J->>D: store context, response, validation, usage, cost
  J->>U: ai:events (completed / rejected) + activity pulse
```

- **Triggers**: every event has a significance score, for example:

  | Event | Score |
  |---|---|
  | Setup confirmed | 100 |
  | MSS on the context TF | 70 |
  | Setup resolved | 60 |
  | Sweep of a day or week level | 50 |
  | Volume anomaly on 1h | 50 |
  | 4-hourly digest | 30 |

  Scores add up per instrument during a 60† s debounce window, and a call is made at ≥ 100. Each instrument has a 15† min cooldown, except for setup confirmations.
- **Budget**: daily and monthly spending caps. At 80% of a cap, only score ≥ 100 events go through; at 100%, calls stop and the UI says "AI budget reached".
- **Cache**: the hash of the canonical context (excluding timestamps). An identical hash within 30 min reuses the earlier result.
- **Context**: built from the database, up to about 8k tokens (lowest-priority items are dropped first):
  - prices and indicators per TF, structure per TF;
  - active levels, zones, and setups with their checklists;
  - the last 6 h of events and the next 48 h of economic events;
  - data-quality flags and gold-market status. Every item has an `id`.
- **Provider**: the `LlmProvider` interface, with `GrokProvider` calling the OpenAI-compatible API with structured outputs. The JSON Schema is generated from the zod contract and stays inside Grok's guaranteed subset ([feasibility §5](02-feasibility.md#5-ai-grok)).
  - Model ids are configuration (pinned).
  - Timeout 30 s; up to 3 retries with backoff on 429/5xx; per-model limiter on the queue.
- **Validation**, in this order:
  1. schema;
  2. every cited id exists in the context;
  3. every number in the text is within 0.05%† of a value in the context;
  4. policy lint (no guarantees or certainty language, no instructions to buy or sell).

  Then one repair attempt that feeds back the validator's errors. If it still fails, the analysis is stored as `rejected` and shown as "analysis unavailable".
- **No free text reaches the model.** On-demand requests pick an instrument and a reason from a fixed list.
- **Only the jobs service holds the Grok key** and has outbound access to xAI.

> **As implemented in Phase 9** ([ADR 023](../adr/023-ai-pipeline.md)): the jobs service follows `an:events` itself (the analyzer is unchanged), behind a lease, and queues analyses on the `ai` BullMQ queue, worked one at a time; the api queues on-demand requests on the same queue and never calls xAI. The key is `.secrets-jobs/grok-api-key`, a folder only the jobs container mounts, read at every call; without it nothing is queued and requests are refused. The timeout is 60 s and a timeout is not retried (it may have been billed); a call's worst case, reasoning allowance included, is reserved before it is made, so a cap is never passed. Validation follows ADR 011 (V1–V6, gold rules included). The cache hash leaves out times and rounds the market's figures. A rejected analysis is kept with what was wrong and is never shown as an analysis. The AI Intelligence Center is the app's `/ai`.

## 9. Alerts and notifications

- **Rule types** (one typed union in `contracts`):
  - price: `price_cross`, `price_change_pct`;
  - indicators and volume: `indicator_threshold`, `volume_anomaly`;
  - SMC: `smc_event` (sweep, BOS, MSS, POI entry), `setup_transition`;
  - gold and calendar: `spread_threshold`, `economic_event_upcoming`, `gold_market_session`;
  - exchange flow: `large_trade`, `wall`;
  - data health: `feed_health` (halted, delisted, gap).
- Each rule has a scope (instruments, venues, timeframes), cooldown, de-duplication key, quiet hours, severity and channels.
- **Delivery**: the `notifications` queue writes to the in-app inbox and pushes over WebSocket.
  - The desktop app turns pushes into native notifications (Tauri notification plugin).
  - The web app uses the browser Notification API while a tab is open.
  - After reconnecting, a client gets unread items from the inbox. The desktop app shows one summary notification ("5 alerts while you were away") instead of a burst.
- Alerts from catch-up processing are labelled **late**.

> **As implemented in Phase 8** ([ADR 020](../adr/020-alerts-evaluation-and-delivery.md)):
>
> - **One evaluator.** `packages/alerts` holds the evaluator, shared by the analyzer (live) and the API's rule test (a dry run over stored history).
> - **Per instrument.** The analyzer evaluates rules on its own published output, right after the actor publishes, and on prices from the `ticker:{id}` key once a second, for the instruments whose lease it holds.
> - **Global sources.** One instance, holding `lease:analyzer:alerts`, evaluates `md:events` (from a cursor kept in Redis), the stored PAXG spread, and a 5 s clock for upcoming releases and gold-market sessions.
> - **Rules.** They are re-read when their fingerprint changes (checked every 5 s); there is no `config:alerts` subscription.
> - **Cooldowns** are Redis `SET NX PX` keys, per rule and subject. **De-duplication** is `UNIQUE (rule_id, dedupe_key)`.
> - **Delivery.** The analyzer adds a job to the BullMQ `notifications` queue. The jobs service writes the inbox and appends `alert.fired` to `alerts:events`, which every API instance pushes to the owner's `alerts` channel. So `alerts:events` flows jobs, api → api, not analyzer → jobs, api.
> - **Quiet delivery.** Alerts inside a rule's quiet hours, or beyond 20 native notifications a minute per user, are delivered quiet: inbox only.

## 10. Real-time gateway

- Socket.IO, WebSocket transport only (so no sticky sessions), namespace `/v1`.
- **Auth**: an access token at handshake; the server asks the client to re-authenticate when it expires.
- **Rates**: ticker 4 Hz, book 10 Hz (top 50), in-progress candles 1 Hz; everything else event-driven.
- **Sequencing and resync**: durable channels carry the Redis stream entry id as `seq`. Resync replays from the stream when possible and falls back to a snapshot ([API contracts §5](06-api-contracts.md#5-websocket-protocol)).
- **Backpressure**: conflatable messages are dropped when a socket's buffer is over its limit. A client that stays over the limit for 30 s is disconnected.
- **Authorization**: every authenticated role can read market, analysis and system channels. Alert channels are per user.

## 11. Frontend

- `packages/app`: React, TypeScript, TanStack Router, TanStack Query (REST), Zustand (live state), a Socket.IO connection manager, react-hook-form + zod.
- **Charts**: a candlestick library with custom drawing primitives for zones, levels, sweep markers and closure shading ([feasibility §7](02-feasibility.md#7-stack-versions-and-licences)). Overlays come only from the detection API; the client never detects anything itself.
  > **As implemented in Phase 7** ([ADR 018](../adr/018-charts-on-lightweight-charts.md)): Lightweight Charts 5.2.1 with one series primitive that draws the whole overlay and records what it drew (`data-drawn`, the overlay-parity test hook of criterion 7.1). The chart pages load lazily, with the library in their chunks. The economic calendar is synced by the jobs service (BEA, then FRED, every 6 hours and at start-up; FOMC statements are entered by admins), and the analyzer gives it to the engine as known at each decision ([ADR 019](../adr/019-economic-calendar-as-known.md)).
- **3D**: React Three Fiber, lazy-loaded. Requires WebGL2; otherwise a 2D status card is shown.
- **Design system**: Tailwind + shadcn/ui with dark-theme tokens. Bullish/bearish colours are colour-blind-safe and always paired with an icon or label.
- **Platform interface**: `notify()`, `secureStore`, `openExternal()`, `onSleepWake()` and `appVersion`. The web and Tauri implementations are injected at startup.
- **Connection manager**: states `online` → `reconnecting` → `offline`. After reconnecting it resyncs every subscribed channel. Each widget shows the age of its data when it becomes stale.
- **Budgets**: initial JavaScript ≤ 300 KB gzipped (charts and 3D in separate chunks), route-level code splitting, virtualised tables.

## 12. 3D visualization

The brain is a live view of system activity, divided into regions mapped to subsystems: **ingestion**, **analysis**, **AI** and **alerts**.

| Visual state | Condition (from the `system:activity` feed) | Appearance |
|---|---|---|
| Disconnected | No activity snapshot for 3 s, or socket down | Dim, grey, almost still; "Disconnected" label |
| Error | Any component reports `critical` | That component's region pulses red; label names the component |
| Analysing | `analysis.activeJobs > 0` or `ai.inflight > 0` | Faster node firing; AI region brightens while a call is in flight |
| Receiving | `ingest.msgsPerSec` above the idle threshold | Particle flow along ingestion paths, speed from the message rate |
| Idle | None of the above | Slow breathing animation |
| Pulse overlays | `pattern` and `ai_completed` pulses | Local flash in the analysis region; completion wave from the AI region |

- Mappings are deterministic functions of the metrics. For example, particle speed = clamp(log10(1 + msgsPerSec) / 3, 0.05, 1), and firing rate is proportional to active jobs.
- Randomness is used only as seeded spatial noise for particle placement. It never drives state or rates. A test feeds zero activity and asserts the scene settles at idle parameters.
- **Performance**: instanced meshes, up to 20k particles by default, adaptive quality, rendering paused while hidden, and a reduced-motion mode. A text status line is always next to the canvas.

> **As implemented in Phase 10** ([ADR 024](../adr/024-activity-feed-and-3d-brain.md)): the page is **System Brain** (`/brain`), its scene a lazy chunk (React Three Fiber 9.8.2, three 0.187.0). Every ingestor, analyzer and jobs instance reports its second to `sys:activity`; the api combines the reports with alerts, AI results and System Health into `activity.snapshot` every 500 ms, and sends `activity.pulse` at once ([API contracts §5.3](06-api-contracts.md#53-channels)). The state and every mapping are pure functions of the snapshot (receiving: 1 venue message a second or more; firing 0.2 a second plus 0.6 per analysis running), smoothed over 0.5 s of elapsed time. About 1,600 nodes in four regions, about 3,000 links, and 20,000 particles at High (8,000 Medium, 3,000 Low) whose paths are computed on the GPU; Automatic quality drops a tier below 45 fps and rises after 10 s above 57 fps. The loop stops while the tab is hidden, the canvas is off screen or the animation is paused; with reduced motion it draws a still frame per change. Without WebGL2 (or when the user picks it) a 2D view shows a meter per region.

## 13. Desktop (Tauri 2)

- Uses the same `packages/app` build with the Tauri platform implementation.
- **First run**: server URL, then login. The refresh token goes into the OS keychain through a small Rust command (`keyring` crate); the access token is kept in memory.
  - Phase 8: the server URL is kept in `settings.json` in the app config folder, written atomically by a Rust command, not in WebView storage. A forced stop of the app could lose WebView storage's newest writes.
- **Capabilities** are limited to: notifications, window state, tray, optional autostart, the keyring command, and opening external links. No shell access and no filesystem access beyond app config.
- **CSP**: `default-src 'self'; connect-src https://<server> wss://<server>; img-src 'self' data:`. No remote scripts.
- Sleep/wake and network changes trigger reconnect and resync.
- The tray shows connection status and unread alerts.
- Updates use the Tauri updater with signed manifests (Phase 13). CI builds Windows x64 and macOS universal bundles.

## 14. Security

**Authentication**

- Local accounts with argon2id password hashes. TOTP MFA is mandatory for admins.
- Access tokens: JWT, 15 min, EdDSA signing keys rotated.
- Refresh tokens: opaque, stored hashed, rotated with reuse detection, 14 days.
- Web keeps the refresh token in an httpOnly Secure SameSite=Strict cookie; desktop keeps it in the OS keychain.
- Login rate limiting and progressive lockout. OIDC single sign-on can be added later.

**Authorization**: role-based, enforced on every route and channel. The default is deny.

| Capability | viewer | analyst | admin |
|---|---|---|---|
| View dashboards, charts, setups, AI history | ✓ | ✓ | ✓ |
| Personal alert rules and notifications | ✓ | ✓ | ✓ |
| Practice trading on their own account (Phase 14) | ✓ | ✓ | ✓ |
| Request on-demand AI analysis (budgeted) | | ✓ | ✓ |
| Run replays; label fixtures | | ✓ | ✓ |
| Manage instruments, profiles and settings (AI budget, thresholds, practice fees and starting balances) | | | ✓ |
| Manage users; view the audit log | | | ✓ |

**Audit log**

- Append-only, with a SHA-256 hash chain computed by a database trigger. The application's database role can't update or delete rows.
- Logged events: logins (success and failure), MFA changes, user and role changes, instrument, profile and settings changes, alert-rule changes, on-demand AI requests, replays and exports; from Phase 14, practice orders placed, cancelled, refused or filled, and practice account resets.

**Secrets**

- Environment variables or Docker secrets, validated with zod at startup. Pino redacts them from logs.
- The Grok key and provider keys exist only in the `jobs` service.
- Each service has its own least-privilege database credentials.

**Transport**: TLS with HSTS through Caddy. PostgreSQL and Redis sit on an internal network only. Redis uses ACL users per service.

**Input and output handling**

- zod validation on every request and WebSocket message.
- AI text is rendered as plain text, never as HTML.
- CSP; CORS allowlist (web origin and Tauri origins); per-user and per-IP rate limits; request size limits.

**Supply chain**: lockfile, OSV scanning, Renovate, Trivy image scans, a CycloneDX SBOM per release, and base images pinned by digest.

**No real trading**: no exchange private endpoint is implemented. A CI check fails if application code references an exchange's order, account or user-data endpoints, or the headers that sign private requests. Practice trading (§21) simulates orders inside the platform and never contacts a venue.

## 15. Data storage

- **PostgreSQL + TimescaleDB** (versions pinned in [feasibility §7](02-feasibility.md#7-stack-versions-and-licences)).
  - One schema per area: `market`, `analysis`, `ai`, `alerts`, `app`, `ops`. Tables are defined in the [data model](05-data-model.md).
  - Migrations are SQL-first (Kysely migrator), with types generated from the database. They follow expand/contract so deployments never need a down-migration.
- **Valkey/Redis**: AOF `everysec`, so queued jobs survive restarts, and `maxmemory-policy noeviction`, which BullMQ requires. No other durable data.
- **Backups**: pgBackRest physical backups with WAL archiving: a nightly full backup, continuous WAL, 14-day retention and an offsite copy. A restore drill runs before every release.

## 16. Observability

- **Logs**: pino JSON with `service`, `instance`, `correlationId`, `instrumentId` and `venue`, written to stdout.
- **Metrics**: OpenTelemetry, exported for Prometheus:
  - feeds: messages/s, lag histograms, reconnects, open gaps;
  - analysis: candle finalisation latency, engine step time, detection latency;
  - queues: depth and wait time;
  - AI: calls, tokens, cost, latency, rejections;
  - gateway and API: clients, messages, latency, errors.
- **Traces**: OpenTelemetry for API requests and AI jobs.
- **System Health page**: reads `GET /api/v1/system/health`, built from service heartbeats in Redis and feed status. It doesn't depend on Prometheus.
- **Operator alerts** (Alertmanager or Grafana) are separate from user alerts.

## 17. Deployment

- **Images**: the `server` image (four entrypoints) and the web assets served by Caddy. Multi-stage builds, a non-root user, base images pinned by digest.
- **Compose stacks** for `dev` (hot reload), `staging` and `prod` (single VM), with health checks, restart policies and resource limits.
- **Hosting**: start with a VM of 4 vCPU, 16 GB RAM and 200 GB SSD, in a region where Binance's public API is reachable ([feasibility §3](02-feasibility.md#3-market-data-venues)). chrony for time sync. Only port 443 is open.
- **Scaling path**: more analyzer replicas (instrument leases), more api replicas, a separate database host. Kubernetes only if needed.

## 18. CI/CD

GitHub Actions + GitHub Container Registry (decision D7).

| Trigger | Pipeline |
|---|---|
| Pull request | install (cached) → lint + typecheck + dependency rules → unit, golden and property tests with coverage gates → integration tests (Testcontainers: TimescaleDB, Valkey) → build images → e2e (Compose + replay venue + Playwright) → security scans |
| Merge to main | images tagged with the commit SHA → automatic deploy to staging (migrations run first as a one-shot step) |
| Production | manual approval → same images → migrations → rolling restart |
| Desktop tag (`desktop-v*`) | Windows and macOS bundles (signed from Phase 13) attached to the release, plus the updater manifest |
| Nightly | live smoke tests against the venues' public APIs (catch API changes) and a 1-hour soak in staging |

## 19. Testing strategy

| Level | Scope | Tools |
|---|---|---|
| Unit | Pure packages | Vitest |
| Golden | Indicators vs TA-Lib reference data; SMC fixtures | Vitest |
| Property | Engine invariants, prefix stability (no repaint) | fast-check |
| Contract | Adapters parse recorded venue payloads; nightly live smoke | Vitest |
| Integration | Services with a real database and Redis | Testcontainers |
| End-to-end | User flows in the web app | Playwright against Compose with the replay venue |
| Chaos | Disconnects, latency, Redis/PostgreSQL restarts | Toxiproxy |
| Performance | Engine benchmarks; API and WebSocket load | Vitest bench, k6 |
| Soak | 24 h with live data in staging | Metrics dashboards |
| Desktop | Packaged-app smoke tests on Windows and macOS | tauri-driver (Windows); scripted manual checklist on macOS |

## 20. Architecture decisions (summary)

Full ADRs are written in Phase 1 under `docs/adr/`.

| ADR | Decision | Main alternative |
|---|---|---|
| 001 | pnpm workspaces + Turborepo | Nx (more features, more weight) |
| 002 | Four NestJS apps sharing framework-free packages | One monolith process (simpler, but couples latency-sensitive ingestion to CPU-heavy analysis) |
| 003 | Redis Streams for data flow, BullMQ for units of work | BullMQ for everything (per-candle jobs lose ordering) or Kafka (heavy for this scale) |
| 004 | SMC engine as an event-sourced pure reducer with checkpoints | Recomputing over a sliding window (causes repainting at the window edge) |
| 005 | Analysis pauses at data gaps | Recompute after repair (changes published detections) |
| 006 | Kysely + SQL-first migrations | Drizzle or Prisma (weaker at TimescaleDB-specific DDL) |
| 007 | Socket.IO, WebSocket-only, Redis adapter and emitter | Raw `ws` (more code for rooms, acks and reconnection) |
| 008 | Desktop is a thin Tauri client of the same backend | Embedded local backend (offline, much larger) |
| 009 | Built-in auth (argon2id, TOTP, rotating refresh tokens) | External OIDC provider (better for SSO, extra dependency) |
| 010 | Valkey as the Redis-compatible store (decision D4) | Redis 8 |
| 011 | AI cites ids from a provided context; server validates grounding | Free-form analysis (can invent levels) |
| 012 | Indicator reference data generated with TA-Lib in a dev-only Python tool | Hand-computed spreadsheets (slow, error-prone) |

## 21. Practice trading (Phase 14)

Approved 2026-11-13 ([proposal 001](../proposals/001-trading.md)). ADR 021 settles the details at the start of Phase 14.

- **What it is.** Users buy and sell with practice balances. Orders are simulated inside the platform and fill from the venues' live trades and order books. No order reaches an exchange.
- **`packages/paper-engine`** is pure, like the SMC engine: order validation against the venue's price step, quantity step and minimum order value, the fill rules, fees, and the balance ledger.
- **`apps/broker`** is the only service that handles orders. One active instance holds a lease, with a warm standby. It reads trades from `md:trades:{instrumentId}` and the latest book from `book:{id}`, and opens no connection to any venue.
- **Order flow.**
  1. The api validates an order, then records it and reserves its balance in one transaction. The client's idempotency key stops a retried submission from creating a second order.
  2. The broker fills it:
     - market orders walk the book at once;
     - waiting limit orders fill only when a trade prints through their price, up to the quantity traded through it;
     - stops trigger on a trade at or through their price, then fill like market orders.
  3. The broker settles balances and fees in the ledger, and appends the update to `practice:events` for the owner's `practice` channel.
- **Refusals.** New orders on a pair whose data is delayed or has a gap, or that is halted, are refused with the reason. Open orders on it don't fill meanwhile.
- **Determinism.** Fills depend only on the recorded market data and the orders, so a replay reproduces them, checked with a digest as for the SMC engine.
- **Boundaries.** Setups, alerts, the AI and jobs can't create orders (a dependency rule). The AI context never includes orders or balances. The no-trading CI check is unchanged.

> **As implemented in Phase 14** ([ADR 021](../adr/021-practice-trading-engine-and-broker.md)):
>
> - The api stores an accepted order as `new`, with its stop and target, and appends a `place` command. The broker holds the balance when it takes the order up, in the same transaction as any immediate fill. Database policies stop the api from writing anything but new or refused orders and starting balances.
> - Determinism covers the configuration too: the broker journals the pairs' order rules and the fees when they change, so a replay is exact after the pair-status job or an admin has changed them. `docker compose exec broker node apps/broker/dist/cli.js replay` checks a stack's journal.
> - The practice page is in `packages/app`, so the web and desktop apps both have it; every practice screen carries the practice banner and colour.

> **As implemented in Phase 16** ([proposal 002](../proposals/002-automatic-practice-trading.md), [ADR 022](../adr/022-automatic-practice-trading.md)): automatic practice trading runs inside the broker.
>
> - Setup transitions from `an:events` are a third input, beside the commands and the live trades, in the same loop ordered by stream id (commands, then setups, then trades on a tie). Only transitions the auto-trader can act on are journalled: a confirmed bullish setup while someone's automatic trading is on, or the end of a setup whose automatic buy is still working. The broker keeps its place in `an:events` in `trading.broker_state`, and starts at the stream's end the first time.
> - `AutoTrader` in `packages/paper-engine` is the pure decider, beside the engine it places through. It checks ADR 022's conditions in order, sizes the buy with the position-size calculator (capped at what the free balance buys), places it through the engine like any order, cancels a buy whose setup ends first, follows its trades' fills for the day's result, and pauses a strategy at its daily loss limit. Order and decision ids are name-based UUIDs, so a replay makes the same ones.
> - The api stores the rules and the switch and appends `strategy` or `stop_auto` commands; the broker reads the row again in order with its other inputs. The `load` journal entry carries the auto-trader's state, and every entry carries its decisions' digest lines next to the fills', so `cip-broker replay` checks decisions as well as fills.
> - Database policies: the broker may insert only `auto` orders, as submitted, for users who have a strategy; the api may no longer insert `auto` orders. Setups, alerts, the AI and jobs still can't create orders, and the AI never decides one.

## 22. Exchange test networks (Phase 15)

Approved 2026-11-22 (decision T5 of [proposal 001](../proposals/001-trading.md), REQUIREMENTS revision 7). Details in [ADR 027](../adr/027-exchange-test-networks.md).

- **What it is.** Each user may connect their own account on Binance's Spot Test Network and send market and limit orders there from the Practice Trading page ("Binance test network"). The test network's own engine matches them, with test funds. Nothing reaches a production exchange.
- **Where it runs.** The broker's test-network desk (`apps/broker/src/testnet/`), under the broker's lease, is the only code that sends orders anywhere. It connects to the test network only once a user has entered a key. The api stores what a person asks for and appends commands to `testnet:commands`; the desk applies them in order per user and publishes `testnet.*` messages on `practice:events` (the user's `practice` channel).
- **Hosts.** A fixed list: `testnet.binance.vision`, `ws-api.testnet.binance.vision`, `stream.testnet.binance.vision` and Coinbase's `api-sandbox.coinbase.com`, over TLS, or a local stand-in by a loopback or compose-internal name. Production addresses are refused at start-up and before every request. `pnpm check:no-trading` allows order and account endpoints only in the adapter and its tests, forbids production order endpoints everywhere, and forbids the test hosts outside the adapter.
- **Keys.** The api makes each user's Ed25519 key pair and seals the private key, and later the API key, to the broker's RSA key (OAEP, SHA-256, labelled with the user, the key pair and the kind). Only the broker's container mounts that key's private half (`.secrets-broker`); the api's database role cannot even read the sealed columns.
- **Orders.** `new` (api), then `sending` (stored before the request), then the venue's states. An order with no answer becomes `unknown`: it is never sent again, only asked about by its id (the order's id is the venue's client order id), and becomes `not_placed` if the venue confirms it never got it. Fills come from the answer, the user-data stream (WebSocket API `session.logon` and `userDataStream.subscribe`) and reconciliation, and are stored once per trade. A pure state machine applies only newer reports.
- **Limits and rates.** The api and the desk both check the venue's rules and the limits (an order's value, open orders, the day's loss, the kill switch). A rate budget keeps within 80 % of the venue's windows and stops for any `Retry-After`.
- **Tests.** A local stand-in of the test network (`apps/broker/test/testnet/sim.ts`) runs in the broker's integration tests and, as the `testnet-sim` service, in the replay stack that CI's end-to-end tests use.

## 23. Automatic trading on the test network (Phase 17)

Approved 2026-11-22 ([proposal 004](../proposals/004-automatic-test-network-trading.md), REQUIREMENTS revision 8); built in Phase 17. Details in [ADR 028](../adr/028-automatic-test-network-orders.md).

- **What it is.** For each user who switches it on, every automatic practice buy (§21, Phase 16) is also placed on Binance's Spot Test Network (§22), and the test exchange holds its exit. The practice trader's rules decide; nothing new decides.
- **Where it runs.** In the broker, which already has both parts under one lease: the auto-trader hands each automatic buy it places to the test-network desk. The auto-trader's decisions stay pure and replayable; the desk's part goes through the same state machine, journal and reconciliation as a manual test-network order.
- **Checks before the buy.** The user's switch and verified key, the pair listed on the test network, the gap between the test network's price and the live market's (at most 1 %), the test network's limits, the kill switch and the balance. A buy that fails one is not sent, and the decision log says why.
- **Orders.** The entry is a limit buy at the setup's entry, cancelled when the setup ends before it fills. Once it fills, in whole or in part, the exit is an order list on the venue: a stop that sells at market at the invalidation, and a limit sell (maker only) at target 1, one cancelling the other, for the quantity bought less the fee. If the venue refuses it because a level has passed, the desk sells at market.
- **Limits.** The test network's limits apply to buys only; an exit counts as one open order, and no limit refuses one. The stop control and the kill switch cancel exits, and sell nothing.
- **Cuts and restarts.** Order lists join the reconciliation. The exit's client id is derived from its entry's, so after any reconnect or restart a filled automatic buy without a live exit gets exactly one.
- **Hosts and checks.** Unchanged: only the fixed test hosts. The no-trading check allows the order-list endpoint only in the test-network adapter, as it does the other order endpoints; the stand-in gains order lists for the tests.

## 24. Simulated futures (Phase 18)

Approved 2026-11-25 ([proposal 005](../proposals/005-simulated-futures-long-and-short.md), REQUIREMENTS revision 9). ADR 029 settles the details at the start of Phase 18.

- **What it is.** Each user also has a futures practice account on Binance. On the Binance pairs they can open long or short positions with 1×–5× leverage on isolated margin, by hand or through automatic futures trading. Everything is simulated inside the platform, and no futures order reaches any test network or exchange.
- **`packages/paper-engine`** gains a futures account kind with:
  - positions: one per pair, long or short, with the leverage fixed at opening;
  - orders that open, add to or reduce a position, and stops and targets for both sides;
  - the margin and the liquidation price, and liquidation on a trade through that price, with the loss capped at the margin.

  It stays pure. Fills depend only on the recorded trades, books and orders, so a replay reproduces them, checked with a digest.
- **Prices.** Futures fill from the same inputs as spot practice: `md:trades:{instrumentId}` and `book:{id}` of the Binance pairs, so nothing new connects out. Funding is not simulated. The fees and the maintenance margin rate are admin settings, journalled like the spot fees.
- **The auto-trader** keeps one strategy per user and account kind.
  - A futures strategy also acts on confirmed bearish setups, as shorts, when its directions allow. While someone's futures strategy is on, the broker therefore journals confirmed bearish transitions too.
  - It has two new skip reasons: "direction" and "liquidation".
  - Its stop control cancels unfilled entries and keeps the open positions' stops and targets. "Close all" closes those positions through the engine.
- **The test network is untouched.** The test-network desk takes only spot strategies' buys, and a futures decision is never handed to it. `pnpm check:no-trading` is unchanged.
- **Data.** Practice accounts gain a kind. There is a new positions table, with order columns (reduce only, leverage), ledger reasons (margin, realised result, liquidation), strategy columns (kind, directions, leverage) and the decision's direction. Details are in the [data model](05-data-model.md).

> **As built in Phase 18** ([ADR 029](../adr/029-simulated-futures.md)):
>
> **In the engine**
>
> - **`FuturesBook`** (`packages/paper-engine/src/futures.ts`) holds the futures accounts, their live orders and their open positions. `PaperEngine` hands it every call for a futures account and merges its changes into one input's outputs, which gain `positions`. The engines share one arrival counter. A spot input's outputs are exactly what they were.
> - **On a trade**, liquidations go first, then resting limits and targets, then stops. A liquidation's market order is made by the engine (`liquidation: true`), and its fills are flagged `liquidation`.
> - **The auto-trader** runs a futures strategy through its own decider (`decideFutures`), stop (`stopFutures`) and `closeAll`. Spot strategies take the Phase 16 path unchanged, and their digest lines keep their shape. A futures decision line ends with its side.
>
> **In the broker**
>
> - It loads the open positions with the accounts and journals them in its `load` entry. Its configuration entries carry the futures fees and the maintenance margin rate.
> - It reads `close_auto` (journal kind `close_all`, with each pair's market as read).
> - It inserts the engine's liquidation orders before applying an input's changes, and upserts its positions.
> - It publishes `practice.position`. Spot messages keep their old shape: `kind` and `direction` go only on futures ones.
>
> **The api, the app and alerts**
>
> - **The api** serves `/practice/futures/*` and `/practice/automatic/futures/*` ([API contracts](06-api-contracts.md)). Every spot query reads spot accounts and strategies only.
> - **The app** has a "Futures (simulated)" tab (`/practice/futures`) with the ticket, its confirmation, the account, positions, orders, history and the automatic futures card. "Practise this setup" offers a futures short on a bearish setup, and a futures long beside the spot buy on a bullish one.
> - **Alerts:** `practice_exit` also covers `liquidation`; fills, exits and automatic orders on futures say long, short or closed.
