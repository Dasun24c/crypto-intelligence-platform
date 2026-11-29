# Architecture Decision Records

An Architecture Decision Record (ADR) records one significant decision: the context, what was decided, the consequences and the alternatives that were considered. The first twelve ADRs come from the Phase 0 design, which the project owner approved on 2026-11-10 ([architecture §20](../phase-0/03-architecture.md#20-architecture-decisions-summary)). Status values are **Proposed**, **Accepted** and **Superseded by NNN**. A new ADR gets the next number. An ADR is never edited to reverse a decision: a new ADR supersedes it, and the old one only has its status changed to "Superseded by NNN".

| # | Title | Status | Date |
|---|---|---|---|
| [001](001-pnpm-turborepo-monorepo.md) | pnpm workspaces and Turborepo monorepo | Accepted (project-references detail replaced by 013) | 2026-11-10 |
| [002](002-four-nestjs-apps-shared-packages.md) | Four NestJS apps sharing framework-free packages | Accepted | 2026-11-10 |
| [003](003-redis-streams-and-bullmq.md) | Redis Streams for data flow, BullMQ for units of work | Accepted | 2026-11-10 |
| [004](004-smc-engine-event-sourced-reducer.md) | SMC engine as an event-sourced pure reducer with checkpoints | Accepted | 2026-11-10 |
| [005](005-analysis-pauses-at-data-gaps.md) | Analysis pauses at data gaps | Accepted | 2026-11-10 |
| [006](006-kysely-sql-first-migrations.md) | Kysely with SQL-first migrations | Accepted | 2026-11-10 |
| [007](007-socketio-websocket-only.md) | Socket.IO, WebSocket-only, with Redis adapter and emitter | Accepted (adapter and emitter superseded by 014) | 2026-11-10 |
| [008](008-desktop-thin-tauri-client.md) | Desktop as a thin Tauri client | Accepted | 2026-11-10 |
| [009](009-built-in-auth.md) | Built-in authentication (argon2id, TOTP, rotating refresh tokens) | Accepted | 2026-11-10 |
| [010](010-valkey-redis-compatible-store.md) | Valkey as the Redis-compatible store | Accepted, verified in Phase 1 | 2026-11-10 |
| [011](011-ai-grounded-citations.md) | AI cites ids from a provided context and the server validates grounding | Accepted | 2026-11-10 |
| [012](012-ta-lib-reference-data.md) | Indicator reference data generated with TA-Lib in a dev-only Python tool | Accepted (TA-Lib's arithmetic settled in 016) | 2026-11-10 |
| [013](013-toolchain-pins.md) | Toolchain pins confirmed in Phase 1 | Accepted | 2026-11-10 |
| [014](014-live-fan-out-without-socketio-adapter.md) | Live fan-out over Redis pub/sub and `md:events`, without the Socket.IO Redis adapter | Accepted | 2026-11-10 |
| [015](015-replay-venue.md) | The replay venue plays recordings through the production adapters | Accepted | 2026-11-10 |
| [016](016-indicators-match-ta-lib-fma-arithmetic.md) | Indicators match TA-Lib 0.8's arithmetic, fused multiply-add included | Accepted | 2026-11-10 |
| [017](017-smc-runtime-boundaries-ids-digests-replays.md) | The SMC runtime steps boundaries, derives ids from natural keys, and runs replays in the analyzer | Accepted | 2026-11-11 |
| [018](018-charts-on-lightweight-charts.md) | Charts are Lightweight Charts with our own overlay primitives, and report what they drew | Accepted | 2026-11-12 |
| [019](019-economic-calendar-as-known.md) | The economic calendar keeps every version, and the engine reads it as it was known | Accepted | 2026-11-12 |
| [020](020-alerts-evaluation-and-delivery.md) | Alerts are evaluated in the analyzer by one shared evaluator and delivered through the notifications queue | Accepted | 2026-11-12 |
| [021](021-practice-trading-engine-and-broker.md) | Practice trading is a pure fill engine run by one broker service on the platform's own live data, never a venue | Accepted | 2026-11-14 |
| [022](022-automatic-practice-trading.md) | Automatic practice trading is a pure decider inside the broker, acting on confirmed setups under each user's rules, journalled with every input | Accepted | 2026-11-15 |
| [023](023-ai-pipeline.md) | The AI pipeline runs in the jobs service: event triggers, a server-built context, Grok over HTTPS with structured outputs, grounding validation, a reserved budget, and every analysis stored | Accepted | 2026-11-15 |
| [024](024-activity-feed-and-3d-brain.md) | The 3D brain is driven by an activity feed the services report to: per-second counters on `sys:activity`, snapshots and pulses on `system:activity`, deterministic mappings, and a React Three Fiber scene with adaptive quality and a 2D fallback | Accepted | 2026-11-16 |
| [025](025-whale-tracker.md) | The Whale Tracker keeps exchange flow and on-chain events apart; on-chain events are pushed over outbound WebSockets, read from the chain in the jobs service, stored once per transaction and position, and labelled from our own list; the watcher stays off unless switched on | Accepted | 2026-11-21 |
| [026](026-historical-analytics-and-replay-ui.md) | Outcome statistics are read straight from the setup projections and labelled as historical observations; a replay may change a curated set of settings, kept on its own run; runs are compared by digest, settings and natural keys; CSV exports are generated on the server and audited | Accepted | 2026-11-22 |
| [027](027-exchange-test-networks.md) | Test-network orders go through one desk inside the broker, the only code that may name an order endpoint, to a fixed list of test hosts; keys are made by the api and sealed to the broker; an order is marked as sending before it leaves and is never sent twice; the venue's word moves it only forward | Accepted | 2026-11-22 |
| [028](028-automatic-test-network-orders.md) | Automatic test-network orders follow the practice trader through a durable hand-off in the decision row; the desk places the same limit buy and, once it fills, an exit the venue holds as an OCO order list | Accepted | 2026-11-22 |
| [029](029-simulated-futures.md) | Simulated futures live inside the paper engine as a futures book for futures accounts: isolated-margin positions, one per pair, long or short at 1×–5×, filled from spot data with ADR 021's model; liquidation closes at market with the loss capped at the margin; automatic futures trading is a second strategy per user that may go short | Accepted | 2026-11-26 |
