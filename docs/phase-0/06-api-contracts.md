# 06 · API contracts

| | |
|---|---|
| Status | Approved 2026-11-10 (Phase 0 sign-off, recommended defaults). Amended 2026-11-13: practice trading (Phase 14). Amended 2026-11-22: automatic trading on the test network (Phase 17, planned). Amended 2026-11-25: simulated futures (Phase 18, planned). |
| Date | 2026-11-09 |
| Source of truth | zod schemas in `packages/contracts`. OpenAPI 3.1 is generated from them. |

## 1. Conventions

| Topic | Rule |
|---|---|
| Base path | REST under `/api/v1`. WebSocket: Socket.IO namespace `/v1`, WebSocket transport only. |
| Format | JSON, camelCase field names |
| Time | Epoch milliseconds (UTC) as numbers, everywhere: REST, WebSocket and AI context |
| Prices and quantities | Decimal **strings** (`"4106.99"`). Derived ratios and indicator values are numbers. |
| IDs | UUIDv7 strings |
| Errors | RFC 9457 `application/problem+json`: `{type, title, status, detail, code, errors?}` with the codes in §7 |
| Pagination | Cursor-based: `?cursor=&limit=` (default 100, max 1000) → `{items, nextCursor}` |
| Run selection | SMC and indicator endpoints default to the instrument's current **live** run. `?runId=` selects a replay. |
| Versioning | Breaking changes need a new major path (`/api/v2`). CI compares the generated OpenAPI with `main` and fails on breaking changes. |
| Validation | Every request body, query string and WebSocket message is parsed with its zod schema. Unknown fields are rejected. |

## 2. Authentication

| Method | Path | Body → response |
|---|---|---|
| POST | `/auth/login` | `{email, password}` → `{mfaRequired: true, mfaToken, enrollmentRequired}` or `TokenResponse` |
| POST | `/auth/mfa/enroll` | `{mfaToken}` → `{secret, otpauthUri}`. Only when `enrollmentRequired` is true: first sign-in of an account that must use MFA (admins) |
| POST | `/auth/mfa` | `{mfaToken, code}` → `TokenResponse`. With `enrollmentRequired`, the code also confirms the new authenticator |
| POST | `/auth/refresh` | Web: refresh cookie. Desktop: `{refreshToken}` → `TokenResponse` |
| POST | `/auth/logout` | Revokes the current refresh-token family |
| GET | `/me` | `{user, role, preferences}` |
| PUT | `/me/preferences` | `{displayTimeZone, watchlist, layouts}` |
| PUT | `/me/password` | `{currentPassword, newPassword}`. Signs the account out everywhere (all refresh tokens revoked, older access tokens refused) |
| POST | `/me/mfa/setup`, `/me/mfa/confirm` | Optional TOTP enrolment for other roles: `setup` → `{secret, otpauthUri}`, `confirm` `{code}` → 204 |

```ts
interface TokenResponse {
  accessToken: string;          // JWT, 15 min
  expiresAt: number;
  refreshToken?: string;        // desktop only; web receives an httpOnly cookie instead
  user: { id: string; email: string; displayName: string; role: 'admin' | 'analyst' | 'viewer' };
}
```

Desktop clients send `X-Client: desktop` to receive the refresh token in the body.

Implementation notes (Phase 1):

- `mfaToken` is a 5-minute token with its own audience; it is never accepted as an access token, and each one completes a sign-in once.
- A wrong TOTP code returns `401 MFA_REQUIRED`; an expired `mfaToken` returns `401 AUTH_EXPIRED`. Codes are 6 digits, SHA-1, 30 s steps, ±1 step, and a step already used by the account is refused.
- The web refresh cookie is `cip_refresh`: `HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`, 14 days, rotated on every use. Cookie-authenticated `refresh` and `logout` also check the `Origin` header against the CORS allowlist.
- Presenting a refresh token that was already rotated revokes its whole family (`auth.refresh.reuse_detected` in the audit log).
- Failed sign-ins lock an account for 1 min after 5 failures, 5 min after 10, 15 min after 15 and 1 h after every further 5. The response does not reveal whether an account exists or is locked.

## 3. REST endpoints

Roles: **V** viewer, **A** analyst, **Ad** admin. Every endpoint needs authentication.

### Market data

| Method | Path | Role | Returns |
|---|---|---|---|
| GET | `/instruments` | V | `Instrument[]` |
| GET | `/market/{instrumentId}/candles?tf&from&to&limit` | V | `Candle[]` (max 5,000 per call) |
| GET | `/market/{instrumentId}/ticker` | V | `Ticker` |
| GET | `/market/{instrumentId}/book?depth=50` | V | `BookSnapshot` |
| GET | `/market/{instrumentId}/book/metrics?from&to` | V | `BookMetrics[]` |
| GET | `/market/{instrumentId}/large-trades?from&to&cursor` | V | `Page<LargeTrade>` |
| GET | `/market/{instrumentId}/walls?from&to&active` | V | `Wall[]` |
| GET | `/market/spreads/{baseAsset}?from&to` | V | `CrossVenueSpread[]` |
| GET | `/market/gaps?instrumentId&status&cursor` | V | `Page<DataGap>` |
| GET | `/market/closures?calendar=gold&from&to` | V | `Closure[]` |

### Indicators and SMC

| Method | Path | Role | Returns |
|---|---|---|---|
| GET | `/indicators/{instrumentId}?tf&from&to` | V | `IndicatorPoint[]` |
| GET | `/smc/{instrumentId}/overlay?tf&from&to` | V | `ChartOverlay`: everything a chart needs in one call |
| GET | `/smc/{instrumentId}/swings?tf&from&to&level` | V | `SwingPoint[]` |
| GET | `/smc/{instrumentId}/structure?tf&from&to` | V | `StructureEvent[]` |
| GET | `/smc/{instrumentId}/ranges?tf&from&to` | V | `TradingRange[]` |
| GET | `/smc/{instrumentId}/levels?tf&status&types` | V | `LiquidityLevel[]` |
| GET | `/smc/{instrumentId}/sweeps?tf&from&to` | V | `Sweep[]` |
| GET | `/smc/{instrumentId}/zones?tf&types&status` | V | `PoiZone[]` |

> **As implemented in Phase 3.** `GET /indicators/{instrumentId}?tf&from&to&limit` returns an `IndicatorSeries` rather than a bare `IndicatorPoint[]`:
>
> - **Shape**: `{ instrumentId, tf, run, params, points }`. `run` is `{ id, status, from, profile: { name, version } }` for the instrument's open live run (else its latest run), or `null` if it was never analysed. `params` holds the run's indicator settings, so a chart can label "EMA 20" without hard-coding periods.
> - **Points**: oldest first; by default the latest 1,000 (`limit` up to 5,000). With `from`, the first `limit` from there.
> - **`IndicatorPoint`**: `{ t, rsi, macd, macdSignal, macdHist, emaFast, emaMid, emaSlow, vwap, atr, volumeZ, volumeAnomaly, trend, trendStrength, warmup }`. Values are null during each indicator's own warm-up. `warmup` is true for candles before the run's start.
> - **Schemas**: all in `packages/contracts/src/analysis.ts`.

> **As implemented in Phase 4.** The SMC endpoints read one run: the instrument's open live run (else its latest), or the run named by an optional `runId` (for example a replay's). An instrument never analysed gives empty lists and `run: null`.
>
> - **Windows**: swings, structure, ranges and sweeps take `from`, `to` and `limit` (default 1,000, at most 5,000). With `from` a list gives the first `limit` from there; without it, the latest `limit`.
>   - Swings are windowed by their candle, structure by its break candle, sweeps by their confirming candle.
>   - Ranges give what was alive in the window: detected by `to` and not ended before `from`.
> - **Levels**: `?tf` shows levels whose origin timeframe is `tf` or longer. `status` (comma-separated, default `active`) and `types` filter them; `/levels` takes no window. The overlay's levels are those known by its end and still active at its start.
> - **Overlay**: `GET /smc/{id}/overlay?tf` covers the latest 300 candles of `tf` unless `from`/`to` are given. Its shape is `{ instrumentId, tf, run, swings, structure, ranges, levels, sweeps, zones, setups, closures }`.
>   - `zones` and `setups` stay empty until Phases 5 and 6.
>   - `closures` lists the gold-market closures in the window (gold instruments only).
> - **Times**: candle times (`candleTime`, `breakCandleTime`, `windowStart`, `breachAt`) are open times. Decision times (`confirmedAt`, `detectedAt`, `knownAt`, `endedAt`, `statusChangedAt`) are the close of the deciding candle.
> - **Flags**: `flags` holds the engine's flags (`deep`, `thin_book`, `liquidity_unverified`, `underlying_closed`, `data_gap`) and the run's: `warmup` (decided before the run started) and `late_detection` (decided more than 120 s after its candle closed).
> - **Not yet**: `/smc/{id}/zones` arrives with Phase 5.
> - **Schemas**: all in `packages/contracts/src/smc.ts`.

> **As implemented in Phase 5.** Points of interest (rulebook §4):
>
> - **`GET /smc/{id}/zones?tf&status&types&runId&limit`** returns `PoiZone[]`, oldest first. It covers zones whose timeframe is `tf` or longer. `status` and `types` are comma-separated; `status` defaults to the live statuses (`untouched`, `partially_filled`, `filled`).
> - **Overlay**: `zones` now holds the zones known by the window's end that were still live at its start, so a zone shows until it ended.
> - **`PoiZone`** is the shape above, plus five fields:
>   - `firstTouchAt` and `statusChangedAt`: decision times, null until they happen.
>   - `structureEventId`: for an order block, the break whose leg it starts.
>   - `linkedZoneId`: an order block, or supply/demand zone, of the other kind that it overlaps by more than half (set on both).
>   - `sweptLiquidityAtOrigin`: for an order block.
> - **`fillPct`** is a number with at most two decimals, the deepest penetration from the proximal edge (a bullish zone's top, a bearish zone's bottom).

### Setups and replays

| Method | Path | Role | Returns |
|---|---|---|---|
| GET | `/setups?instrumentId&pattern&direction&state&minScore&from&to&cursor` | V | `Page<SetupSummary>` |
| GET | `/setups/{id}` | V | `SetupDetail` (transitions, checklist, outcome, referenced detections) |
| GET | `/setups/stats?groupBy&from&to` | V | `SetupStats` (groupBy: pattern, variant, direction, tfPair, instrument, session) |
| POST | `/replays` | A | `{instrumentId, from, to, profileVersion?}` → `202 {runId}` |
| GET | `/replays/{runId}` | V | `ReplayStatus`, including the digest comparison with the live run where the periods overlap |

> **As implemented in Phase 4** ([ADR 017](../adr/017-smc-runtime-boundaries-ids-digests-replays.md)). The setup endpoints arrive with Phase 6.
>
> - **`POST /replays`**: the body is `{ instrumentId, from, to }`, at most 31 days, ending in the past. It returns `202 { runId }` and puts a job on the `replay` queue, which the analyzer takes one at a time. `profileVersion` is not accepted.
>   - The replay uses the profile and series origins of the live run that covers the period (see ADR 017), else the instrument's current profile.
>   - It answers 429 when the user already has two replays waiting or running.
>   - It needs the `replays.run` capability and writes the audit entry `replay.requested`.
> - **`ReplayStatus`**: `{ runId, instrumentId, status, from, to, digest, events, comparison, error }`, with `status` one of `queued`, `running`, `completed` or `failed`.
>   - Once completed, `comparison` holds `{ liveRunId, from, to, liveEvents, replayEvents, liveDigest, replayDigest, equal }`. The live run is the one the replay copied.
>   - The digests cover the events decided in (`from`, `to`].
>   - `comparison` is `null` when no live run covered the period.

> **As implemented in Phase 6.** Setups (rulebook §6–§8). `GET /setups/stats` arrives with Phase 12, with the statistics.
>
> - **`GET /setups?instrumentId&pattern&direction&state&minScore&from&to&runId&cursor&limit`** returns `Page<SetupSummary>`, newest change first (keyset on the latest transition's time). `pattern` and `state` are comma-separated. `from` and `to` bound the latest transition's decision time. Without `runId` it reads each instrument's live run (else its latest live run).
> - **`GET /setups/{id}`** returns `SetupDetail`: the summary plus `transitions` (oldest first), `checklist` (as evaluated at the current state) and `checklistByState`, `outcome` (setups that confirmed, once resolved), `targets` (`{kind, id, price}`) and `refs`:
>   - `sweeps`, `entryZone`, `levels`, `range` and `poi` as the SMC endpoints give them;
>   - `mss` is the sweep-anchored MSS: `{ anchorId, anchorPrice, breakCandleTime, displacement, structureEvent }`, with the engine's structure event at its break when there is one (rulebook I31).
> - **`SetupSummary`** is the shape in §4, with these differences: it adds `runId`, `flags` (the run's: `warmup`, `late_detection`) and `resolvedAt`; `score` is never null (the checklist is evaluated at every transition); `resolution` can also be `expired` (rulebook I26).
> - **Transitions**: `{ from, to, reason, candleTime, decidedAt, processedAt, late, evidence }`. `candleTime` is the deciding candle's open time and `decidedAt` its close; `late` is true when a live run stored it more than 120 s after `decidedAt`. `evidence` names what decided it, never empty (rulebook I37).
> - **Overlay**: `setups` holds the run's setups whose setup timeframe is `tf` and that were alive in the window (formed by its end, not resolved before its start).
> - **Position size** (SMC-06): the calculator is `positionSize` in `packages/domain`, for the UI to call; there is no endpoint.

> **As implemented in Phase 12** ([ADR 026](../adr/026-historical-analytics-and-replay-ui.md)):
>
> - **`GET /setups/stats?groupBy&from&to&instrumentId&found&runId`** (V) returns `SetupStats`: `{ label: "Historical observations", notice, groupBy, from, to, instrumentId, found, runId, runs, totals, rows }`. `groupBy` is comma-separated, any of `pattern`, `variant`, `direction`, `tfPair`, `instrument`, `session` and `rules` (default `pattern`). It counts the setups of every live run (or of the run `runId` names) that started forming in (`from`, `to`], each once (the newer of two live runs under the same rules); `found` is `all` (default), `live` or `warmup` (decided at or before the run's start). Each row: `key` (the dimensions grouped by), `detected`, `warmup`, `confirmed`, `open`, `resolved`, `entered`, `outcomes` (by result) and `avgMfeR` / `avgMaeR` (resolved setups whose entry was touched). Most setups first.
> - **`POST /replays`** takes an optional `settings` (`ReplaySettings`): any of `patterns`, `minRR`, `mandatory`, `requireDisplacement`, `entryExpiryBars`, `maxHoldBars`, `newsBlackoutMin` and `blockConfirmOnLowLiquidity`, at least one. It answers 400 when they do not make a valid profile. `profileVersion` is still not accepted. The audit entry `replay.requested` records the settings.
> - **`GET /replays?instrumentId&limit`** (V): replays newest first, queued and failed jobs included: `{ runId, instrumentId, status, from, to, settings, sourceRunId, digest, requestedAt, finishedAt, mine, error }`.
> - **`GET /replays/settings?instrumentId`** (V): `{ instrumentId, profile, settings }`, the instrument's profile and its values of the replay settings.
> - **`GET /replays/{runId}?compareWith`**: `ReplayStatus` adds `settings`, `sourceRunId`, `requestedAt` and `finishedAt`, and `comparison` is now `RunComparison`: `{ base, other, from, to, equal, sameOrigins, incomplete, settings, eventTypes, onlyInBase, onlyInOther, changed, setups, setupsTotal }`. `base` is the live run the replay started from, or the run `compareWith` names (any run of the instrument); `other` is the replay; each side is `{ runId, mode, profile, rulesetVersion, digest, events, settings }`. `settings` lists `{ path, base, other }` for the rules version, the profile and every setting that differs. Events are matched by type, timeframe, natural key and decision time; `setups` lists up to 200 setups whose transitions differ, as each run left them. This replaces Phase 4's `{ liveRunId, liveEvents, replayEvents, liveDigest, replayDigest, equal }`.
> - **CSV exports** (V), each audited as `export.downloaded`: `GET /exports/setup-stats.csv` (the statistics' query), `GET /exports/setups.csv?from&to&instrumentId&found&runId` (one line per counted setup; more than 100,000 is a 400) and `GET /exports/run-comparison.csv?runId&compareWith`. `text/csv; charset=utf-8`, with `content-disposition` naming the file (`…-historical-observations-…` for the first two).

### Calendar, AI, alerts, whales

| Method | Path | Role | Returns |
|---|---|---|---|
| GET | `/calendar/events?from&to&minImpact` | V | `EconomicEvent[]` |
| POST / PATCH / DELETE | `/calendar/events[/{id}]` | Ad | Manual entries (for example FOMC dates) |
| GET | `/ai/analyses?instrumentId&status&from&to&cursor` | V | `Page<AiAnalysisSummary>` |
| GET | `/ai/analyses/{id}` | V | `AiAnalysisDetail` (context sent, response, validation, usage) |
| POST | `/ai/analyses` | A | `{instrumentId, reason: 'market_summary' \| 'setup_review' \| 'refresh', setupId?}` → `202 {analysisId}` or `409 BUDGET_EXHAUSTED` |
| GET | `/ai/usage?from&to` | V | Daily calls, tokens, cost, budget status |
| GET / POST | `/alerts/rules` | V | Own rules (admins can filter by owner) |
| GET / PATCH / DELETE | `/alerts/rules/{id}` | V (owner) | |
| POST | `/alerts/rules/{id}/test?hours=24` | V (owner) | Dry run against stored events: what would have fired |
| GET | `/alerts/events?cursor` | V | `Page<AlertEvent>` (own rules) |
| GET | `/notifications?unread&cursor` | V | `Page<Notification>` |
| POST | `/notifications/{id}/read`, `/notifications/read-all` | V | |
| GET | `/whales/exchange?instrumentId&from&to` | V | Large trades and wall summary |
| GET | `/whales/onchain?asset&from&to` | V | Phase 11 |

> **As implemented in Phase 7.** The economic calendar (feasibility §6.1, ADR 019). Schemas in `packages/contracts/src/calendar.ts`.

> **As implemented in Phase 9** (ADR 023; schemas in `packages/contracts/src/ai.ts`).
>
> - **`GET /ai/analyses`** filters by `instrumentId`, `status` (comma-separated) and `from`/`to` (epoch ms, `to` exclusive), newest first, with the usual cursor. A rejected analysis's summary has no headline, stance or confidence: it is never shown as an analysis.
> - **`GET /ai/analyses/{id}`** answers `AiAnalysisDetail`: the summary with `triggerRefs`, `setupId`, `requestedBy`, `context` (null when it could not be built), `contextHash`, `promptVersion`, `modelRequested`, `response`, `validation` (`errors`, `warnings`, `firstAttemptErrors`), `repairAttempted` and `usage` (tokens, cost, latency).
> - **`POST /ai/analyses`** (`ai.request`) takes `{ instrumentId, reason, setupId? }` (`setupId` exactly for `setup_review`, and on that pair) and answers `202 { analysisId }`. It refuses, in order: an unknown pair (404) or one without an analysis profile (400); a setup on another pair (400); analyses switched off (`409 CONFLICT`); no Grok key, as the jobs service reports it (`503 UNAVAILABLE`); the budget exhausted (`409 BUDGET_EXHAUSTED`, "AI budget reached"); more than 10 requests in an hour (`429` with `Retry-After`). Audited as `ai.requested`.
> - **`GET /ai/usage?from&to`** (default: the last 30 days; at most 400) answers `{ days, budget }`: per UTC day the calls, each outcome's count, the tokens and the cost; and `AiBudgetStatus` now (`ok`, `throttled` at 80 % of a cap, `exhausted` when a typical call no longer fits).
> - **`GET` and `PUT /admin/settings/ai`** (`settings.manage`): `AiSettings` (`enabled`, `model`, `fallbackModel`, `reasoningEffort`, `maxCompletionTokens`, `reasoningAllowanceTokens`, `dailyCapUsd`, `monthlyCapUsd`, `prices` per model); both models need prices. Audited as `settings.updated`.

> **As implemented in Phase 8** (ADR 020; schemas in `packages/contracts/src/alerts.ts`). The alert routes need `alerts.own`, which every role has.
>
> - **Rules are personal.** Another user's rule answers 404; admins may list a user's rules with `?ownerId=`.
> - **Changes are audited** (`alert_rule.created`, `.updated`, `.deleted`).
> - **`PATCH`** takes the rule's `version` and answers 409 when the rule changed meanwhile.
> - **`DELETE`** keeps the row (`deleted_at`): the rule's alerts stay in the inbox.
> - **`POST /alerts/rules/{id}/test?hours=24`** (1–168 hours) answers `AlertRuleTestResult`:
>   - `evaluated` and `suppressed` (dropped by the cooldown);
>   - `wouldHaveFired`, with the `dedupeKey` and source references of each;
>   - `note` where stored history is coarser than the live source (prices from 1m candles; feed delays and disconnections are not stored).
> - **`GET /notifications`** returns the user's `in_app` items, newest first, with `unread`, the count whatever the page holds.
> - **`POST /notifications/read-all`** takes `{ before? }`.
> - **Limits.** A user has at most 100 rules.
>
> - **`GET /calendar/events?from&to&minImpact`** returns the scheduled events of the window, by time: by default the last day and the next 60, at most 400 days. `EconomicEvent` is the shape in §4 plus `sourceRef`, `release` (`cpi`, `employment_situation`, `gdp`, `personal_income_outlays`, `fomc` or null) and `updatedAt`; `source` is `fred`, `bea` or `manual`. `timeConfirmed` is false when only the date is published and the time is the release's standard one (08:30 New York).
> - **`GET /calendar/status`** (new, V): whether checklist item 8 can use the calendar (`available`, from `availableFrom`, the first complete FRED sync), `status` and `detail`, each source's last sync and last success, and each profile's blackout window (`beforeMin`, `afterMin`, `currencies`, `instrumentIds`).
> - **`POST /calendar/events`**, **`PATCH`** and **`DELETE /calendar/events/{id}`** (`settings.manage`): an admin's own entries, such as FOMC statements; audited (`calendar_event.created`, `.updated`, `.cancelled`). Synced entries follow their source: editing or removing one answers 409. Removing cancels the entry; the engine's history keeps it.
> - **`POST /calendar/sync`** (new, `settings.manage`): queues a sync on the jobs service; `202 { queued: true }`, audited as `calendar.sync_requested`.

### Practice trading (Phase 14)

| Method | Path | Role | Returns |
|---|---|---|---|
| GET | `/practice/account` | V (own) | Balances per venue, starting balances, resets |
| POST | `/practice/account/reset` | V (own) | The account at its starting balances |
| GET | `/practice/orders?status&instrumentId&cursor` | V (own) | `Page<PracticeOrder>` |
| POST | `/practice/orders` | V (own) | `{clientOrderId, instrumentId, side, type, quantity, limitPrice?, stop?, target?, setupId?}` → `201 PracticeOrder`, or `422 ORDER_REFUSED` with the reason |
| POST | `/practice/orders/{id}/cancel` | V (own) | The cancelled order |
| GET | `/practice/fills?orderId&cursor` | V (own) | `Page<PracticeFill>`, each with the market data it was based on |
| GET | `/practice/positions` | V (own) | Positions, with realised and unrealised profit and loss after fees |

> **Planned** with [proposal 001](../proposals/001-trading.md), approved 2026-11-13; ADR 021 fixes the final shapes at the start of Phase 14.
>
> - **Own account only.** The routes need a new `practice.own` permission, which every role has. Nobody, admins included, can read another user's account.
> - **Idempotent.** `POST /practice/orders` returns the existing order when its `clientOrderId` was used before.
> - **Audited**: orders placed, cancelled, refused and filled, and account resets.
> - **Settings.** Admins set the fees per venue and the default starting balances under `/admin/settings/practice`.

> **As implemented in Phase 14** ([ADR 021](../adr/021-practice-trading-engine-and-broker.md)):
>
> - **`GET /practice/account`** → `{ accounts, fees }`. One account per venue (Binance, Coinbase, and the replay venue), opened with the starting balances on first use. Each balance shows what is free and what open orders hold. `fees` gives each venue's maker and taker rates as fractions.
> - **`GET /practice/orders/{id}`** (added): one of the user's orders.
> - **`POST /practice/orders`**:
>   - `201` with the new order, `new` until the broker takes it up (usually well within a second; the `practice` channel brings the rest).
>   - `200` with the original order for a retried `clientOrderId`; `409` if that key was used for a different order.
>   - `400` for a stop not below, or a target not above, the price it buys at.
>   - `422 ORDER_REFUSED` with `reason`. The refused order is kept, with its reason, in the history.
>   - The api checks, in the broker's order: the pair, its live data, the open-order limit, a market to fill against, the venue's rules, and the balance with fees. The broker checks again when it takes the order up; if it refuses then, the order shows as refused with the reason.
> - **`POST /practice/orders/{id}/cancel`** and **`POST /practice/account/reset`** (`{ venue }`) send a command to the broker. They answer `200` with the outcome once the broker has applied it (they wait up to 2 s), else `202` with the order or account as it is. Cancelling a finished order answers `409`.
> - **`GET /practice/positions`** → `PracticePosition[]`, for each account's current period, by average cost. A buy adds its cost and fee; a sell realises its proceeds less its fee and the average cost of what it sold. Unrealised profit values what is held at the last trade price, against its cost with fees.
> - **`GET` and `PUT /admin/settings/practice`** (`settings.manage`): `{ fees, startingBalances }`, audited as `settings.updated`.
> - **Audit actions**: `practice_order.placed`, `.refused` (`by`: `api` or `broker`), `.cancel_requested`, `.cancelled` (with its `cause`) and `.filled`; `practice_account.reset_requested` and `.reset`.
> - **Rate limit**: 5 orders per second per user (a token bucket in Redis); at most 200 open orders per account, attached stops and targets included.

> **As implemented in Phase 16**, automatic practice trading ([ADR 022](../adr/022-automatic-practice-trading.md)). All need `practice.own` and reach only the caller's own rules:
>
> - `GET /practice/automatic` → `PracticeStrategy`: `enabled`, `rules`, `version`, `pausedUntil` (while paused), `updatedAt`, and `today` (`orders`, `result`, `asset`: automatic buys since 00:00 UTC and the result of the automatic trades closed, on the rules' account). Before the first save: the recommended rules, off, version 0.
> - `PUT /practice/automatic` (`{ version, rules }`) → `200` with the new state; `409 CONFLICT` when the version moved on; `400` for rules out of bounds or pairs that are not practice pairs on the rules' venue. Audited as `practice_auto.rules_changed` (with the rules before and after).
> - `POST /practice/automatic/on` (`{ version }`: switching on confirms the rules the user saw) → `200`, `409` when they changed; it opens the practice accounts on first use. `POST /practice/automatic/off` → `200`; already off changes nothing. Audited as `practice_auto.switched_on` and `.switched_off`.
> - `POST /practice/automatic/stop` → `200` once its automatic orders are cancelled, or `202` while the broker has not finished (it waits up to 2 s). Audited as `practice_auto.stopped`, with the number of working orders.
> - `GET /practice/automatic/decisions?cursor&limit` → `Page<AutoDecision>`, newest first: the setup, pair, pattern, outcome, reason, the order (its size, limit, stop and target) and the rules' version.
> - Every change appends a `strategy` command (`stop_auto` for the stop) to `practice:commands`. Automatic orders appear in the order history with `source: 'auto'`; the broker audits each as `practice_order.placed` (actor `system`, with the strategy, its version, the setup and the run), and a pause as `practice_auto.paused`. Order keys starting `auto:` are kept for automatic orders (`400` otherwise).
> - The `practice` channel carries `practice.automatic`: `{ event: 'decision', decision }`, `{ event: 'paused', at, until, result, asset }` or `{ event: 'stopped', cancelled }`. Two alert kinds read it: `practice_auto_order` (a buy placed) and `practice_auto_paused`.

### Test network (Phase 15)

All need `practice.own` (every role) and reach only the caller's own key, orders and balances ([ADR 027](../adr/027-exchange-test-networks.md)). Nothing here contacts the venue: the broker does.

| Method | Path | Role | Returns |
|---|---|---|---|
| GET | `/testnet` | V (own) | `TestnetOverview`: the venue's state (from the broker), the user's key (public half only), the connection, the kill switch and the limits |
| POST | `/testnet/key` | V (own) | `{replace?}`: `201 TestnetKey` (a new pair; `200` with the existing one); `409` when replacing while orders are open; `503` without the broker's sealing key |
| PUT | `/testnet/key/api-key` | V (own) | `{apiKey}`: `200 TestnetKey` once the broker signed in (verified or refused), `202` while it has not; the API key is never returned |
| DELETE | `/testnet/key` | V (own) | `204`; `409` while orders are open |
| GET | `/testnet/pairs`, `/testnet/book/{symbol}` | V (own) | The test network's pairs with their rules; a pair's book there (its own prices) |
| GET | `/testnet/account` | V (own) | `TestnetAccount`: balances, commission, today's loss, open orders, a reset noticed |
| POST | `/testnet/sync` | V (own) | `202`: the broker reconciles the user's orders and balances now |
| GET | `/testnet/orders?status=open or all&cursor` | V (own) | `Page<TestnetOrder>` |
| POST | `/testnet/orders` | V (own) | `{clientOrderId, symbol, side, type, quantity, limitPrice?}`: `201`; `200` for a retried `clientOrderId` (`409` if used for another order); `422 ORDER_REFUSED` with a `TestnetRefusalReason` |
| GET | `/testnet/orders/{id}` | V (own) | `TestnetOrder` |
| POST | `/testnet/orders/{id}/cancel` | V (own) | `200` once final, `202` with it as it is |
| POST | `/testnet/orders/{id}/check` | V (own) | `200` with `check` (the comparison with the venue's own record), `202` while the venue has not answered |
| GET | `/testnet/fills?cursor` | V (own) | `Page<TestnetFill>` |
| GET, PUT | `/admin/settings/testnet` | A (`settings.manage`) | `{limits}`, audited as `settings.updated` |
| GET, POST | `/admin/testnet/kill-switch` | A (`settings.manage`) | `{on}`, audited as `testnet.kill_switch` |

- The `practice` channel also carries `testnet.order`, `testnet.fill`, `testnet.account` and `testnet.status` (the key, the connection, and a reset with the orders it lost).
- Audit actions: `testnet_key.created`, `.api_key_entered` (fingerprint only), `.verified`, `.rejected`, `.deleted`; `testnet_order.requested`, `.refused`, `.sent` (the request without its signature), `.response`, `.event`, `.state`, `.filled`, `.cancel_requested`, `.cancel_pending`, `.cancel_sent`, `.check_requested`, `.checked`, `.reconciled`; `testnet.kill_switch`, `testnet.kill_switch_applied`, `testnet.reset_detected`.
- Rate limit: 5 orders per second per user, as for practice orders.

> **As implemented in Phase 17**, automatic trading on the test network ([proposal 004](../proposals/004-automatic-test-network-trading.md), [ADR 028](../adr/028-automatic-test-network-orders.md)). All need `practice.own` and reach only the caller's own rules and orders:
>
> - `POST /practice/automatic/testnet/on` (`{ version }`, the rules' version the user saw) → `200` with the new `PracticeStrategy`; `409 CONFLICT` when the version moved on (checked first); `422 ORDER_REFUSED` with `reason` from `AUTO_TESTNET_UNAVAILABLE`, checked in this order: `automatic_off`, `not_binance`, `no_key` (the key is not verified), `test_network_off` (as `GET /testnet` reports the venue). Audited as `practice_auto.testnet_on`; appends a `strategy` command, so the broker reads the switch in order.
> - `POST /practice/automatic/testnet/off` → `200`, always: switches the copy off if it was on (audited as `practice_auto.testnet_off`, with a `strategy` command). Buys already on the test network stay, with their exits.
> - `GET /practice/automatic` gains `testnet` (`enabled`, `available`, `unavailableReason`). `AutoDecision` gains `testnet` (`state`: `pending`, `sent` or `not_sent`, `reason` from `TESTNET_AUTO_REASONS`, `orderId`, `priceGapPct`), null when the copy was off.
> - `TestnetOrder` gains `source` (`manual` or `auto`), `role` (`entry`, `exit_stop`, `exit_target`, `exit_market`), `stopPrice`, `setupId`, `decisionId`, `orderListId`, and on an automatic buy its `exit` (the list's status, quantity, stop and target, which half sold) or `noExit` (why it has none). Its `type` may be `stop_loss` or `limit_maker` for an exit's halves. `POST /testnet/orders` still stores only manual orders; `POST /testnet/orders/{id}/cancel` on an exit's half answers `409`: only "Stop automatic trading" and the kill switch cancel exits.
> - `POST /practice/automatic/stop` also switches the copy off and appends `stop_auto` to `testnet:commands`: the desk cancels the user's automatic test-network buys and exits. It answers `200` once both accounts' automatic orders are cancelled, or `202`.
> - The open-order count (the limit, and `TestnetAccount.openOrders`) counts an exit once, however many of its halves are live.
> - A new alert kind, `testnet_auto_order`, from `practice:events`: a buy placed or filled, an exit's stop, target or market sell filled, a buy with no exit, and a decision not sent (with its reason); once per order or decision and step, owner only. "Notify me of automatic trades" also makes its rule.

### Simulated futures (Phase 18)

> **Planned** with [proposal 005](../proposals/005-simulated-futures-long-and-short.md), approved 2026-11-25. ADR 029 fixes the final shapes, the refusal reasons and the audit actions at the start of Phase 18. All routes need `practice.own` and reach only the caller's own futures account and rules. Nothing here contacts a venue.

| Method | Path | Role | Returns |
|---|---|---|---|
| GET | `/practice/futures/account` | V (own) | The futures balance, the margin in use, the free balance, the starting balance and the resets |
| POST | `/practice/futures/account/reset` | V (own) | The futures account at its starting balance |
| GET | `/practice/futures/positions` | V (own) | Open positions, each with its side, quantity, entry, leverage, margin, liquidation price and unrealised result; closed ones with their realised result and how they ended (closed or liquidated) |
| POST | `/practice/futures/orders` | V (own) | `{clientOrderId, instrumentId, side: long or short, type, quantity or margin, leverage, limitPrice?, stop?, target?, setupId?}`, which opens or adds to a position → `201`, or `422 ORDER_REFUSED` with the reason |
| POST | `/practice/futures/positions/{id}/close` | V (own) | `{clientOrderId, type, quantity?, limitPrice?}`, a reduce-only order for all or part of the position → `201` |
| GET | `/practice/futures/orders?status&cursor`, `/practice/futures/fills?cursor` | V (own) | Pages of futures orders and fills |
| POST | `/practice/futures/orders/{id}/cancel` | V (own) | The cancelled order |
| GET, PUT | `/practice/automatic/futures` | V (own) | The futures strategy: the switch, the rules (with the directions and the leverage) and the version, as `/practice/automatic` |
| POST | `/practice/automatic/futures/on`, `/off`, `/stop`, `/close-all` | V (own) | As the spot routes. `stop` cancels unfilled entries and keeps open positions' stops and targets; `close-all` closes the automatic positions at market |

- `POST /practice/futures/orders` is idempotent on `clientOrderId`, like `POST /practice/orders`.
- The `practice` channel carries futures orders, fills and positions. The practice alert kinds for fills, stops and targets cover futures too, and a liquidation raises an alert of its own.
- `/admin/settings/practice` gains the futures fees and the maintenance margin rate.

> **As implemented in Phase 18** ([ADR 029](../adr/029-simulated-futures.md)). All routes need `practice.own` and reach only the caller's own data.
>
> **The account**
>
> - **`GET /practice/futures/account?venue=binance|replay`** (default `binance`) → `FuturesAccountView`. It opens the futures account on first use, with `{USDT: startingBalance}` and its `start` entry. Any other venue answers `400`.
> - **`POST /practice/futures/account/reset`** (`{ venue }`) appends `reset`. It answers `200` with the account once the broker has applied it (it waits up to 2 s), else `202`.
> - **`GET /practice/futures/positions?status=open|done|all&cursor&limit`** (default `open`) → `Page<FuturesPosition>`, newest first. Open positions are valued at the ticker's last price, as spot positions are.
>
> **Orders**
>
> - **`POST /practice/futures/orders`**: the account is the user's futures account on the pair's venue.
>   - It checks in the futures book's order: the pair, the data health, the open-order limit, side and leverage, a market, the order rules, and the balance. For a limit order, what trades at once pays its margin and the taker fee, and the rest holds its margin and the higher fee at the limit. So the api gives the same reason the broker would.
>   - `201`, or `200` for a retried `clientOrderId`; `409` when that key was used for another order.
>   - `400` for the schema, a stop or target on the wrong side of the price (long: stop < price < target; short: target < price < stop), or a bad setup.
>   - `404` for an unknown pair; `429` over the rate limit, which is the same 5-a-second bucket as spot.
>   - `422 ORDER_REFUSED` with the reason, and the refused row is kept. A pair on a venue with no futures account (Coinbase) answers `422 not_practice_pair` without a row.
> - **`POST /practice/futures/positions/{id}/close`** stores a reduce-only order (no leverage, no stop or target) for `quantity`, or all of the position.
>   - `201`, or `200` for a retry.
>   - `400` when the quantity is more than the position holds; `404` for someone else's or an unknown position; `409` once it is closed or liquidated; `422` refused, with the row kept.
> - **`GET /practice/futures/orders`** and **`/fills`** take spot's queries and cover futures accounts only.
> - **`POST /practice/futures/orders/{id}/cancel`** answers as the spot cancel.
>
> **Automatic futures trading**
>
> - **`GET`** and **`PUT /practice/automatic/futures`** return a `PracticeStrategy` with `kind: 'futures'`.
>   - Before the first save, it shows `DEFAULT_FUTURES_AUTO_RULES`, off.
>   - Missing `directions` or `leverage` are filled from the defaults. The venue must be in `FUTURES_VENUES`, and the pairs practice pairs quoted in USDT.
>   - The test-network copy is never available.
> - **`POST .../on`** and **`.../off`** work as the spot routes; switching on opens the futures account.
> - **`POST .../stop`** answers `200` once the unfilled automatic entries are cancelled, else `202`.
> - **`POST .../close-all`** appends `close_auto`. It answers `200` once the broker's `practice_auto.closed_all` row appears or nothing automatic is left open, else `202` after 2 s.
> - **`GET .../decisions`** lists the futures decisions, each with `kind` and `direction`.
> - Every change appends `strategy` with `kind=futures`. Spot rules that name `directions` or `leverage` now answer `400`.
>
> **Audit, the channel and the admin settings**
>
> - **Audit:** the spot actions, with `kind`, `side` (long or short), `leverage`, `reduceOnly` and, on closes, `positionId` in their details. New actions: `practice_auto.close_all_requested` (api), and from the broker `practice_auto.closed_all` and `practice_position.liquidated`.
> - **The `practice` channel** carries `practice.position`. Its reconnect snapshot stays spot-only, so the futures screens fetch their own data again after a resync.
> - **`GET /admin/settings/practice`** fills in `futures`. A `PUT` without `futures` keeps the futures settings already saved.
> - **Spot responses** gain the defaulted fields: `kind: 'spot'` on accounts; `reduceOnly` and `leverage` on orders; `kind` and `direction: null` on decisions.

### System and administration

| Method | Path | Role | Returns |
|---|---|---|---|
| GET | `/system/health` | V | `SystemHealth` |
| GET | `/system/feeds` | V | `FeedStatus[]` |
| GET | `/system/runs` | V | Live and replay runs with status and lag |

> **As implemented in Phase 3.** `GET /system/runs?instrumentId&limit` returns `DetectionRun[]`, newest first: `{ id, mode, instrumentId, profile, rulesetVersion, paramsHash, from, to, status, startedAt, finishedAt, lagSec, paused, pauseReason }`. The last three come from the analyzer's live state and are `null`/`false` for closed runs. Profiles are not editable yet. Migration 0006 seeds version 1 of `crypto-majors` and `gold`, and new instruments get their asset class's profile.
| GET / POST / PATCH | `/admin/users[/{id}]` | Ad | User management; `POST /admin/users/{id}/reset-mfa` |
| POST / PATCH | `/admin/instruments[/{id}]` | Ad | Add an instrument (triggers backfill), enable/disable, assign profile, primary venue |
| GET / POST | `/admin/profiles[/{name}/versions]` | Ad | Create a new profile version (starts a new live run with warm-up) |
| GET / PUT | `/admin/settings/{key}` | Ad | AI budget, model ids, alert defaults, thresholds |
| POST / DELETE | `/admin/closures` | Ad | Gold-market holidays |
| GET | `/admin/audit?actor&action&from&to&cursor` | Ad | `Page<AuditEntry>` (newest first; `action` matches a prefix) |
| GET | `/admin/audit/verify` | Ad | `{ok, checkedRows, firstBrokenSeq}`: walks the hash chain |
| GET | `/healthz`, `/readyz` | none | Liveness and readiness probes, outside `/api/v1` and not routed by Caddy |

Every POST, PATCH, PUT and DELETE under `/admin`, plus `/replays` and `/ai/analyses`, writes an audit entry.

## 4. Key schemas

```ts
type Ts = number;                 // epoch ms, UTC
type Decimal = string;
type Tf = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';
type Direction = 'bullish' | 'bearish';

interface Instrument {
  id: string; venue: 'binance' | 'coinbase' | 'replay'; venueSymbol: string;
  base: string; quote: string;
  assetClass: 'crypto' | 'tokenised_gold' | 'stablecoin';
  role: 'monitored' | 'reference';
  displayName: string;            // e.g. 'PAXG (gold-backed token) · Binance PAXG/USDT'
  priceTick: Decimal; qtyStep: Decimal; isPrimaryVenue: boolean;   // qtyStep: Phase 2
  venueStatus: 'trading' | 'halted' | 'delisted' | 'unknown';
  enabled: boolean;               // Phase 2; GET /instruments lists enabled ones, /admin/instruments all
  profile: { name: string; version: number } | null;
  underlyingCalendar: 'gold' | null;
}

interface Candle {
  t: Ts; o: Decimal; h: Decimal; l: Decimal; c: Decimal; v: Decimal; qv: Decimal; n: number | null;
  quality: 'complete' | 'repaired' | 'partial';
  underlyingClosed: boolean;
}

interface Ticker { instrumentId: string; ts: Ts; last: Decimal; bid: Decimal; ask: Decimal; change24hPct: number; volume24hQuote: Decimal; }
interface BookSnapshot { instrumentId: string; ts: Ts; bids: [Decimal, Decimal][]; asks: [Decimal, Decimal][]; coverageBps: number; }

// Market data detail (as implemented in Phase 2; zod schemas in packages/contracts/src/market.ts)
interface BookMetrics {           // 1 Hz; depth is quote-currency notional within ±0.1/0.5/1% of mid
  ts: Ts; mid: Decimal; spreadBps: number;
  bidDepth10bp: number | null; askDepth10bp: number | null; bidDepth50bp: number | null; askDepth50bp: number | null;
  bidDepth100bp: number | null; askDepth100bp: number | null;
  imbalance10bp: number | null; imbalance50bp: number | null; imbalance100bp: number | null; coverageBps: number | null;
}
interface LargeTrade {            // one taker order (architecture §5.6)
  id: string; instrumentId: string; ts: Ts; takerSide: 'buy' | 'sell';
  avgPrice: Decimal; qty: Decimal; notionalUsd: Decimal;
  grouping: 'single' | 'taker_order' | 'burst'; fillCount: number; priceLevels: number;
  thresholdUsd: Decimal;          // the threshold in force when the order completed
}
interface Wall {
  id: string; instrumentId: string; side: 'bid' | 'ask'; price: Decimal;
  firstSeen: Ts; lastSeen: Ts; maxNotionalUsd: Decimal;
  endedReason: 'filled' | 'pulled' | 'unknown' | null;   // null while it stands
}
interface CrossVenueSpread {      // stored every 10 s; published at 1 Hz on the market channels
  baseAsset: string; ts: Ts; primaryInstrumentId: string; secondaryInstrumentId: string;
  primaryUsd: Decimal;            // primary venue price × USDT-USD
  secondaryUsd: Decimal; usdtUsd: Decimal; spreadBps: number;   // (secondary − primary) / primary
}
interface DataGap {
  id: string; instrumentId: string; stream: 'trades' | 'depth' | 'kline' | 'ticker';
  from: Ts; to: Ts | null; detectedAt: Ts;
  detectedBy: 'sequence' | 'heartbeat' | 'timer' | 'reconnect' | 'consistency_check';
  status: 'open' | 'backfilling' | 'repaired' | 'unrepairable'; resolvedAt: Ts | null;
  details: Record<string, unknown>;   // reason, and the repair's outcome (inserted, aggregates)
}
interface Closure { calendar: 'gold'; from: Ts; to: Ts; reason: 'weekend' | 'daily_break' | 'holiday'; source: 'generated' | 'manual'; }

interface LiquidityLevel {
  id: string; tf: Tf; type: LevelType; side: 'buy_side' | 'sell_side'; price: Decimal;
  touches: number; location: 'internal' | 'external' | 'straddling' | 'none';
  knownAt: Ts; status: 'active' | 'swept' | 'broken' | 'expired'; flags: string[];
}
type LevelType = 'eqh' | 'eql' | 'pdh' | 'pdl' | 'pwh' | 'pwl' | 'pmh' | 'pml' | 'session_high' | 'session_low'
  | 'range_high' | 'range_low' | 'weekend_high' | 'weekend_low' | 'swing_high' | 'swing_low' | 'sweep_extreme';

interface Sweep {
  id: string; tf: Tf; levelId: string; groupId: string; kind: 'wick' | 'false_breakout';
  levelPrice: Decimal; extremePrice: Decimal; penetrationAtr: number;
  breachAt: Ts; confirmedAt: Ts; notionalBeyondUsd: Decimal | null; flags: string[];
}

interface PoiZone {
  id: string; tf: Tf; type: 'order_block' | 'fvg' | 'supply' | 'demand'; direction: Direction;
  top: Decimal; bottom: Decimal; originFrom: Ts; originTo: Ts; knownAt: Ts; htf: boolean;
  location: 'internal' | 'external' | 'straddling' | 'none';
  status: 'untouched' | 'partially_filled' | 'filled' | 'invalidated' | 'expired'; fillPct: number; flags: string[];
}

interface ChartOverlay {
  runId: string; tf: Tf;
  swings: SwingPoint[]; structure: StructureEvent[]; ranges: TradingRange[];
  levels: LiquidityLevel[]; sweeps: Sweep[]; zones: PoiZone[];
  closures: { from: Ts; to: Ts; reason: string }[];   // gold instruments only
  setups: SetupSummary[];
}

type Pattern = 'double_liquidity_trap' | 'eq_near_poi' | 'htf_order_block' | 'sweep_outside_fill_inside';
type SetupState = 'forming' | 'triggered' | 'confirmed' | 'entry_active' | 'resolved';

interface SetupSummary {
  id: string; instrumentId: string; pattern: Pattern; variant: string | null; direction: Direction;
  contextTf: Tf; setupTf: Tf; state: SetupState;
  resolution: 'target_reached' | 'invalidated' | 'expired_no_entry' | 'expired_open' | 'ambiguous' | null;
  displayLabel: 'Watching' | 'Confirmed' | 'Entry reached' | 'Resolved';
  levels: { entry: Decimal | null; invalidation: Decimal | null; target1: Decimal | null; target2: Decimal | null; rr: number | null };
  score: number | null; mandatoryPassed: boolean; qualityFlags: string[];
  createdAt: Ts; updatedAt: Ts;
  disclaimer: 'Educational analysis — not financial advice';
}

interface SetupDetail extends SetupSummary {
  transitions: { from: SetupState | null; to: SetupState; candleTime: Ts; processedAt: Ts; reason: string; late: boolean }[];
  checklist: { item: ChecklistItem; credit: 0 | 0.5 | 1; weight: number; mandatory: boolean; evidence: Record<string, unknown> }[];
  outcome: { result: string; mfeR: number | null; maeR: number | null; barsHeld: number | null } | null;
  refs: { sweeps: Sweep[]; mss: StructureEvent | null; entryZone: PoiZone | null; levels: LiquidityLevel[]; range: TradingRange | null; poi: PoiZone | null };
}
type ChecklistItem = 'htf_bias' | 'liquidity_marked' | 'poi_present' | 'sweep' | 'mss' | 'levels_defined' | 'risk_reward' | 'news_clear';

interface EconomicEvent { id: string; scheduledAt: Ts; timeConfirmed: boolean; title: string; country: string; currency: string; category: string; impact: 'low' | 'medium' | 'high'; actual: string | null; forecast: string | null; previous: string | null; source: string; }

interface SystemHealth {
  status: 'ok' | 'degraded' | 'down'; ts: Ts;
  components: { name: 'api' | 'ingestor' | 'analyzer' | 'jobs' | 'database' | 'redis' | 'grok' | 'calendar'; status: 'ok' | 'degraded' | 'down'; detail?: string; lastHeartbeat: Ts }[];
  feeds: FeedStatus[];
  analysis: { instrumentId: string; runId: string; lagSec: number; paused: boolean; pauseReason?: 'data_gap' | 'warming_up' }[];
  ai: { budgetUsedPct: number; state: 'ok' | 'throttled' | 'exhausted' };
}

interface FeedStatus { instrumentId: string; stream: 'trades' | 'depth' | 'kline' | 'ticker'; state: 'connected' | 'degraded' | 'disconnected'; lastMessageAt: Ts; lagMsP50: number; lagMsP95: number; openGaps: number; }
```

> **As implemented through Phase 2.** `SystemHealth` is built up phase by phase. Today it is `{ status, checkedAt, dependencies: {name: 'database' | 'redis', status, latencyMs, detail}[], services: {service, status, instances[]}[], feeds: FeedStatus[], analysis: AnalysisStatus[] }`; `ai` arrives with Phase 6. `FeedStatus` also carries `detail` (`streaming`, `no messages`, `delayed`, `disconnected`, `not streaming`, `halted`, `delisted`), and `lastMessageAt`, `lagMsP50` and `lagMsP95` are `null` when unknown. Lag is measured against venue time corrected for the measured clock offset of the host (architecture §5.4).

> **As implemented in Phase 3.** `analysis` arrived a phase early, with the indicators. Each entry is `AnalysisStatus`: `{ instrumentId, runId, status, lagSec, paused, pauseReason?, detail, updatedAt }`.
>
> - **Where it comes from**: the analyzer holding the instrument's lease writes it to `analysis:status:{instrumentId}` every 5 s, with a 15 s TTL.
> - **`detail`**: names the timeframes held back, for example "1m: missing 2026-11-10 12:01 (backfill running)".
> - **`lagSec`**: the newest stored candle minus the newest analysed one, worst timeframe.
> - **Effect on `status`**: while any instrument is paused, the overall status is `degraded`.

### Alert conditions

```ts
type AlertCondition =
  | { kind: 'price_cross'; price: Decimal; direction: 'above' | 'below' }
  | { kind: 'price_change_pct'; windowMin: number; pct: number }
  | { kind: 'indicator_threshold'; tf: Tf; indicator: 'rsi' | 'macd_hist' | 'volume_z' | 'atr'; op: '>' | '<' | 'cross_above' | 'cross_below'; value: number }
  | { kind: 'volume_anomaly'; tf: Tf; minZ: number }
  | { kind: 'smc_event'; tfs: Tf[]; events: ('sweep' | 'false_breakout' | 'bos' | 'choch' | 'mss' | 'poi_entry')[]; levelTypes?: LevelType[]; zoneTypes?: PoiZone['type'][] }
  | { kind: 'setup_transition'; patterns?: Pattern[]; directions?: Direction[]; toStates: SetupState[]; minScore?: number }
  | { kind: 'spread_threshold'; baseAsset: 'PAXG'; absBps: number }
  | { kind: 'economic_event_upcoming'; minImpact: 'medium' | 'high'; minutesBefore: number }
  | { kind: 'gold_market_session'; on: ('open' | 'close')[] }
  | { kind: 'large_trade'; minUsd?: Decimal; sides?: ('buy' | 'sell')[] }
  | { kind: 'wall'; minUsd?: Decimal; events: ('appeared' | 'pulled' | 'filled')[] }
  | { kind: 'feed_health'; events: ('gap' | 'delayed' | 'halted' | 'delisted' | 'disconnected')[] }
  | { kind: 'practice_order_filled' }                         // Phase 14: the user's own practice orders
  | { kind: 'practice_exit'; on: ('stop' | 'target')[] };    // Phase 14
```

## 5. WebSocket protocol

### 5.1 Connection

- Connect to the Socket.IO namespace `/v1` at `wss://<host>` (HTTP path `/socket.io`, `transports: ['websocket']`) with `auth: { token: <accessToken> }`. A refused handshake fails with `connect_error` whose message is `AUTH_REQUIRED`, `AUTH_EXPIRED` or `FORBIDDEN`.
- About 60 s before the token expires, the server emits `auth:expired`. The client refreshes and sends `auth:renew { token }` (acknowledged with `{ ok }`) without reconnecting. Without a valid renewal the server disconnects 30 s after expiry.
- Fan-out (ADR 014): non-durable messages reach every `api` instance over Redis pub/sub (`live:{channel}`), durable ones from the `md:events` stream; each instance serves its own sockets.

### 5.2 Messages

```ts
// client → server
socket.emit('subscribe', { channels: string[], since?: Record<string, string> }, ack);
socket.emit('unsubscribe', { channels: string[] });

// ack for subscribe
interface SubscribeAck {
  ok: boolean;
  results: Record<string, {
    mode: 'replayed' | 'snapshot' | 'live';
    seq?: string;                 // latest seq for durable channels
    snapshot?: unknown;           // channel-specific snapshot
    error?: ErrorCode;
  }>;
}

// server → client, on event 'message'
interface Envelope<T> { ch: string; seq?: string; ts: Ts; type: string; data: T; }
```

### 5.3 Channels

| Channel | Message types | Durable | Rate |
|---|---|---|---|
| `ticker:{instrumentId}` | `ticker` | No | 4 Hz |
| `book:{instrumentId}` | `book.snapshot` (top 50) | No | 10 Hz |
| `candles:{instrumentId}:{tf}` | `candle.update`, `candle.closed` | No | 1 Hz + on close |
| `trades:{instrumentId}` | `trade.large` | Yes | On event |
| `market:{instrumentId}` | `gap.opened`, `gap.closed`, `feed.status`, `wall.appeared`, `wall.ended`, `spread` (PAXG, 1 Hz) | Yes, except `spread` | On event |
| `indicators:{instrumentId}:{tf}` | `indicators.closed` | Yes | On candle close |
| `smc:{instrumentId}` | `swing.confirmed`, `structure`, `range.detected`, `range.ended`, `level.created`, `level.status`, `sweep`, `zone.created`, `zone.status` | Yes | On event |
| `setups`, `setups:{instrumentId}` | `setup.transition` (carries a full `SetupSummary`) | Yes | On event |
| `ai` | `ai.queued`, `ai.started`, `ai.completed`, `ai.rejected`, `ai.failed`, `ai.budget` | Yes | On event |
| `alerts` (implicit, per user) | `alert.fired`, `notification.read` | Yes | On event |
| `practice` (implicit, per user; Phase 14) | `practice.order` (`{ order }`), `practice.fill` (`{ fill, order }`), `practice.account` (`{ account }`); the snapshot is `{ accounts, openOrders }` | Yes | On event |
| `calendar` | `calendar.updated` | Yes (as implemented: no, see below) | On change |
| `system:activity` | `activity.snapshot`, `activity.pulse` | No | ≤ 4 Hz + pulses |
| `system:health` | `health.update` | No | On change, at least every 10 s |

```ts
interface ActivitySnapshot {
  ts: Ts;
  ingest: { msgsPerSec: number; perVenue: Record<string, number>; state: 'ok' | 'degraded' | 'down' };
  analysis: { candlesPerSec: number; activeJobs: number; backlog: number; paused: number };
  ai: { inflight: number; queued: number; lastCompletedAt: Ts | null; lastResult: 'accepted' | 'rejected' | 'failed' | null };
  alerts: { firedLastMin: number };
  errors: { component: string; severity: 'warning' | 'critical' }[];
}
interface ActivityPulse { ts: Ts; kind: 'pattern' | 'sweep' | 'mss' | 'ai_completed' | 'alert'; refId: string; instrumentId?: string; }
```

> **As implemented in Phase 10** ([ADR 024](../adr/024-activity-feed-and-3d-brain.md)). `system:activity` is a global, non-durable channel for every role (all have `dashboards.view`):
>
> - **Source**: each ingestor, analyzer and jobs instance appends a report a second to the Redis stream `sys:activity` (`type` `activity`, `data` an `ActivityReport`: `{ service, instance, at, ingest?, analysis?, ai? }`, what it did during that second). The api keeps each instance's latest report for 5 s and adds what it reads on its other streams: alerts fired in the last minute (`alerts:events`), the AI's last result (`ai:events`, and the database at start) and the errors (System Health, every 5 s while anyone watches).
> - **`activity.snapshot`**: every 500 ms while anyone is subscribed; a subscribe answers with the current one. `analysis.activeJobs` is the instruments that analysed candles during the reporting second (a routine wake-up that finds nothing due does not count), and `ai.inflight` the most AI calls at once during it. `ingest.state` is `ok` when every venue is held by an instance and open, `degraded` when one is not, `down` when no ingestor reports. Each error may carry a `detail` (what System Health says): `critical` for the database or Redis down, or a service with no live instance; `warning` for a degraded service.
> - **`activity.pulse`**: at once, at most 20 a second per api instance: `pattern` (a setup transition; `refId` the setup), `sweep` and `mss` (SMC detections), `ai_completed` (`ai.completed`; `refId` the analysis), `alert` (`alert.fired`; `refId` the stream entry, with no user or instrument: alerts are private).

> **As implemented in Phase 3.** The `indicators:{instrumentId}:{tf}` channel works as follows:
>
> - **Source**: it is read from the `an:events` stream, which the analyzer writes. Its `seq` is that stream's entry id, so it is compared only with other `indicators:` seqs.
> - **Message**: `indicators.closed` carries `{ instrumentId, tf, runId, point: IndicatorPoint }`, once for each candle the analyzer stores for the first time. Warm-up points and values recomputed after a restart are not sent.
> - **Snapshot**: when a resync cannot replay, the snapshot is `{ series: IndicatorSeries }` holding the latest 500 points.

> **As implemented in Phase 4.** The `smc:{instrumentId}` channel works as follows:
>
> - **Source**: it is read from `an:events`, like `indicators:`.
> - **Message types**: `swing.confirmed`, `structure`, `range.detected`, `range.ended`, `level.created`, `level.status` and `sweep`. `zone.*` arrives with Phase 5.
> - **Message data**: the entity in its REST form. Two types carry only what changed:
>   - `level.status` carries `{ id, status, price, touches, sweepCount, statusChangedAt }`, to merge into the level with that id.
>   - `range.ended` carries `{ id, endedAt, endReason }`.
> - **What is sent**: each detection once, when the live run first stores it. Warm-up detections and those recomputed after a restart are not sent. A new lease holder first publishes what a dead holder stored but did not publish.
> - **Snapshot**: `{ run, levels, ranges }`, holding the live run's active levels and ranges. History comes from `GET /smc/{id}/overlay`.
>
> Phase 5 adds `zone.created` (a `PoiZone`) and `zone.status` (`{ id, status, fillPct, firstTouchAt, statusChangedAt }`, to merge into the zone with that id). The snapshot adds `zones`, the live run's live zones.

> **As implemented in Phase 6.** The `setups` and `setups:{instrumentId}` channels:
>
> - **Source**: `an:events` entries of type `setup`, which the analyzer writes for each setup transition a live run stores for the first time (never warm-up ones). Each entry reaches its instrument's `setups:{id}` and `setups`, with the same `seq`.
> - **Message**: `setup.transition` carries a `SetupSummary` after the transition, with the transition itself in `transition`.
> - **Snapshot**: `{ setups, transitions }`: the setups of the current live runs that are not resolved, and their latest 50 transitions, each with its `setupId`.
> - **Subscribing**: `setups` needs no instrument id; `setups:{id}` needs an enabled instrument, like the other channels.

> **As implemented in Phase 8.** `alerts` is implicit per user: the name carries no id, and each user's sockets share a private room.
>
> - **Durable.** `seq` is the `alerts:events` entry. A resubscribe replays only the user's own messages; when they are no longer in the stream, the snapshot is `{ unread, latest }` (the 20 latest inbox items).
> - **`alert.fired`** carries `{ notification, channels, quiet }`. `channels` are the native notifications the rule asked for; `quiet` means inbox only.
> - **`notification.read`** carries `{ ids }` or `{ all: true, before }`.

> **As implemented in Phase 9.** `ai` is one durable channel for every role with `dashboards.view`, from the `ai:events` stream. `ai.queued` and `ai.started` carry `{ analysisId, instrumentId, trigger }` (`ai.queued` adds `reason` and `queuedAt`); `ai.completed` (accepted or from cache), `ai.rejected` and `ai.failed` (failed or not called for the budget) carry `{ analysis }`, an `AiAnalysisSummary`; `ai.budget` carries `{ budget }` when the budget's state changes or a call was skipped for it. The snapshot is `{ budget, latest }` (the 20 latest analyses). `SystemHealth` gains `ai`, the jobs service's report (`status`, `detail`, `keyConfigured`, `model`, `budget`, `checkedAt`), absent when it has not reported in the last 120 s; it does not change the overall status.

> **As implemented in Phase 7.** The `calendar` channel is not durable: `calendar.updated` (`{ at, reason: 'sync' | 'manual', changed }`) tells clients to reload the calendar from REST, and a subscribe answers with the latest change as its snapshot. A change comes from the jobs service's sync or an admin's entry, over Redis `config:calendar`. `SystemHealth` gains `calendar: { status, available, detail }`, shown on its own: it does not change the overall status.

### 5.4 Sequencing and resync

1. Durable channels carry `seq`: the id of the Redis stream entry that produced the message. It increases monotonically but not contiguously. Within one connection, Socket.IO preserves order, so messages can only be lost across a disconnect.
2. The client remembers the last `seq` per durable channel.
3. After reconnecting, the client subscribes with `since: { [channel]: lastSeq }`.
4. If the stream still holds entries after `lastSeq`, the server replays them in order (`mode: 'replayed'`) and then continues live.
5. Otherwise the server returns `mode: 'snapshot'` with the current state (for example, all non-resolved setups and the latest 50 transitions), and the client replaces its local state. Phase 2 snapshots: `trades:{id}` → `{ largeTrades: LargeTrade[] }` (latest 50); `market:{id}` → `{ openGaps: DataGap[], activeWalls: Wall[] }`. A subscribe without `since` answers `mode: 'live'` with the current `seq`. Around a resubscribe a message can arrive twice: clients drop durable messages whose `seq` is not newer than the last one they applied.
6. Non-durable channels always return a snapshot on subscribe. Candle charts reload missing closed candles over REST.

## 6. AI contract

### 6.1 Context sent to Grok

Every item has an `id` the model must cite. Prices are decimal strings copied from the database.

```ts
interface AiContext {
  contextVersion: '1';
  asOf: Ts;
  instrument: { id: 'instr'; displayName: string; assetClass: string; venue: string };
  market: { id: 'mkt'; last: Decimal; change24hPct: number; volume24hUsd: number; spreadBps: number };
  goldMarket?: { id: 'gold'; status: 'open' | 'closed'; nextChangeAt: Ts; crossVenueSpreadBps: number };
  indicators: { id: string; tf: Tf; name: string; value: number }[];           // id e.g. 'ind:1h:rsi'
  structure: { id: string; tf: Tf; trend: 'bullish' | 'bearish' | 'undefined'; lastEvent?: { type: string; direction: Direction; price: Decimal; at: Ts } }[];
  levels: { id: string; tf: Tf; type: LevelType; price: Decimal; distanceAtr: number; status: string }[];
  zones: { id: string; tf: Tf; type: string; direction: Direction; top: Decimal; bottom: Decimal; status: string; fillPct: number }[];
  setups: { id: string; pattern: Pattern; direction: Direction; state: SetupState; entry?: Decimal; invalidation?: Decimal; target1?: Decimal; rr?: number; score: number; checklist: { item: ChecklistItem; credit: number }[]; flags: string[] }[];
  recentEvents: { id: string; at: Ts; type: string; summary: string }[];      // last 6 h
  calendar: { id: string; at: Ts; title: string; impact: string }[];          // next 48 h
  dataQuality: { id: string; code: string; detail: string }[];
}
```

### 6.2 Response schema (structured output)

The JSON Schema is generated from this zod schema and stays inside Grok's guaranteed subset: string, number, integer, boolean, enum, array and object; no `not` or `if/then/else`; string limits ≤ 2,048; arrays ≤ 256 items; ≤ 64 properties per object.

```ts
interface AiResponse {
  stance: 'bullish' | 'bearish' | 'neutral';
  confidence: 'low' | 'medium' | 'high';
  headline: string;                                              // ≤ 120 chars
  summary: string;                                               // ≤ 800 chars
  observations: { text: string; refs: string[] }[];              // 1–6 items; text ≤ 300; 1–6 refs each
  supportingIndicators: { ref: string; reading: string }[];      // 0–6 items; reading ≤ 160
  risks: { text: string; refs: string[] }[];                     // 1–5 items; text ≤ 240
  invalidation: { text: string; refs: string[] };                // text ≤ 240
  competingScenario: { text: string; refs: string[] };           // text ≤ 240
  dataQualityNotes: string[];                                    // 0–4 items; ≤ 160 each
}
```

### 6.3 Server-side validation

Applied in this order. Any failure in V1–V5 rejects the response (after one repair attempt).

| # | Rule |
|---|---|
| V1 | Parses against the zod schema, including lengths and item counts |
| V2 | Every `ref`/`refs` id exists in the context |
| V3 | Numbers in text are grounded: a percentage must match a context percentage within 0.1 points; any other number with 3+ significant digits must match a context value within 0.05%. Small counts (≤ 10) are ignored. |
| V4 | Policy lint: no guarantee or certainty language ("guaranteed", "will definitely", "risk-free", "can't lose") and no instructions ("buy now", "you should sell", "enter long") |
| V5 | Gold rules: the text never says "XAUUSD"; when `goldMarket.status = 'closed'`, at least one observation or risk cites `gold` |
| V6 | Warning only (shown in the UI): the stance contradicts every confirmed setup's direction |

## 7. Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `AUTH_REQUIRED` | 401 | No or invalid token |
| `AUTH_EXPIRED` | 401 | Access token expired |
| `MFA_REQUIRED` | 401 | Second factor needed |
| `FORBIDDEN` | 403 | Role not allowed |
| `NOT_FOUND` | 404 | Unknown resource |
| `VALIDATION_FAILED` | 400 | Request failed schema validation; `errors[]` lists the fields |
| `CONFLICT` | 409 | State conflict, for example a replay already running for that range |
| `BUDGET_EXHAUSTED` | 409 | AI spending cap reached |
| `ORDER_REFUSED` | 422 | A practice order was refused; `reason` is `data_delayed`, `data_gap`, `pair_halted`, `no_market`, `insufficient_balance`, `price_step`, `quantity_step`, `min_value`, `not_practice_pair` or `too_many_open_orders` (Phase 14; as implemented, the planned `venue_rule` is the three venue-rule reasons) |
| `RATE_LIMITED` | 429 | Too many requests; `Retry-After` header set |
| `CHANNEL_UNKNOWN` | — | WebSocket subscribe to an unknown channel |
| `UNAVAILABLE` | 503 | Dependency down, for example the database |
| `INTERNAL` | 500 | Unexpected error; carries a correlation id |

## 8. API rate limits

| Scope | Limit |
|---|---|
| `/auth/login`, `/auth/mfa` | 5 per minute per IP and per account, with progressive lockout |
| REST per user | 20 requests/s sustained, burst 60 |
| WebSocket subscribe | 20 channel changes per second per connection |
| `POST /ai/analyses` | 10 per hour per user, plus the global budget |
| `POST /replays` | 2 running per user |
| `POST /practice/orders` | 5 per second per user, at most 200 open orders (Phase 14) |
