# Phase 15 · Exchange test networks: acceptance report

| | |
|---|---|
| Status | **Accepted 2026-11-22** (you answered "Accept Phase 15"), with the run of 15.1 on Binance's real test network carried forward until the test account's API key is entered. Nine of the ten criteria are met on this machine; 15.1 is met on the local stand-in of the test network (the path CI's end-to-end tests take), and its run on Binance's real test network waits for the test account's API key (see [15.1](#151-an-orders-whole-life)). Committed on 2026-11-22 at your request, on the branch `phase-15/test-networks` (cut from `phase-12/historical-analytics` at `886f998`); not pushed |
| Date | 2026-11-22 |
| Scope | [Implementation plan, Phase 15](../phase-0/08-implementation-plan.md#phase-15--exchange-test-networks) (criteria 15.1–15.10), REQUIREMENTS §11 revision 7 (TRD-12–TRD-20), [proposal 001](../proposals/001-trading.md) decision T5, [ADR 027](../adr/027-exchange-test-networks.md); your choices of 2026-11-22 (below) |
| Evidence | This machine (Dell Vostro 3500: Windows 11 Pro, Docker Desktop 4.99, Node.js 26.13); the local Compose stack streaming live public data from Binance and Coinbase, redeployed with Phase 15 on 2026-11-22 at 03:59 UTC; a local stand-in of the test network in the integration tests and in a second, local copy of CI's replay stack |

## Summary

**Practice Trading** now has two tabs: **Practice balances (simulated)**, as before, and **Binance test network**. On the second, each user sends real orders to Binance's Spot Test Network, Binance's test exchange, which matches them with test funds that are worth nothing. No order can reach a production exchange, and no real money is involved.

- **Connecting** (once per user): the page makes the user's key pair on the server and shows only its public half. The user registers it on [testnet.binance.vision](https://testnet.binance.vision) (sign-in with GitHub; allow the key to trade) and enters the API key the site gives back. The server keeps both keys sealed to the broker's own key, which no other service holds; no page, answer or log ever shows them again.
- **Orders**: market and limit orders, to buy or sell, on BTC, ETH, SOL and PAXG against USDT, and cancelling. The ticket shows the test network's own prices (they differ from the live market's) and a confirmation with the venue, side, quantity, price, estimated cost and fee before anything is sent.
- **Kept in step with the venue**: the broker receives the user's order updates from the test network as they happen, and after any cut or restart it asks the venue for every open order before trusting its own records. "Check" on an order compares it with the venue's own record.
- **Limits**, checked before an order leaves: at most 100 USDT per order, 5 open orders, and 200 USDT of losses a day (your choice; admins can change them). An admin **kill switch** cancels every open test-network order, everyone's, and blocks new ones.
- **Labelled**: a teal "Test network: test funds" banner on every test-network screen, never the practice banner.
- **Resets**: when the test network wipes its data (about monthly), the orders it lost show "Reset by the venue", and the page says so.
- **Coinbase**: the platform's Coinbase order requests and its readers of Coinbase's answers are checked against Coinbase's sandbox, recorded once. No Coinbase order is sent anywhere.

Only the broker's test-network desk sends orders, only to the test network's three addresses (or a local stand-in in tests and CI). The build's no-trading check now allows order endpoints in that one folder only, and still fails on any production order endpoint anywhere.

## Acceptance criteria

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 15.1 | An order goes through its whole life on Binance's Spot Test Network (placed, partly filled, filled, cancelled), and the platform's state equals the venue's after each step. Shown end to end on the live stack with a test account's key, and on a local stand-in of the test network in CI | **Met on the stand-in; the live run waits for the test account's API key** | End to end on a local copy of CI's replay stack: placed (open = NEW), partly filled (0.0005 = PARTIALLY_FILLED 0.0005), filled (0.001 = FILLED 0.001), cancelled (= CANCELED), each compared with the venue's own record. The broker's integration tests, the same and more. The live stack's run is ready and skips, saying why, until the key is entered. [15.1](#151-an-orders-whole-life) |
| 15.2 | A retried submission never creates a second order. After a network cut in the middle of an order (the request lost, the answer lost, the user-data stream cut) and after a broker restart, state is reconciled within 10 s of reconnecting, with no duplicate or lost order | **Met** | Integration: each kind of cut, a 5xx, a blackout and a restart, with one order or none on the venue; end to end: a broker restart reconciled 62 ms after reconnecting, the order filled meanwhile, equal to the venue. [15.2](#152-no-duplicate-and-no-lost-order) |
| 15.3 | Scans find no key in logs, bundles or images; no endpoint returns one; keys are stored encrypted; the private key never leaves the server | **Met** | Logs, events, audit and Valkey scanned in the broker's tests; the services' logs end to end on the stand-in's stack; the image scan (now with the broker's sealing key) and the bundle scan; every answer of the api's tests; the api's database role cannot read the sealed columns. [15.3](#153-keys) |
| 15.4 | The broker refuses production hosts (startup and runtime tests). The CI check fails on a production order endpoint anywhere, and on any order endpoint outside the broker's test-network adapter | **Met** | Unit tests of the host list and the clients; six planted violations each fail the check, and the tree passes it (929 files). [15.4](#154-test-hosts-only) |
| 15.5 | An order over a limit is refused before it leaves. The kill switch cancels every open test order and blocks new ones within 5 s | **Met** | Refused by the api and again by the broker, never sent; the kill switch cancelled two open orders in 324 ms end to end, and every user's orders within 5 s in the integration test. [15.5](#155-limits-and-the-kill-switch) |
| 15.6 | A burst of orders stays within the venue's rate limits | **Met** | 45 orders sent as fast as the budget allows: at most 40 in any 10 s window, never a 429; 20 end to end, never a 429. [15.6](#156-rate-limits) |
| 15.7 | Every order request, venue response and state change is audited, and the hash chain verifies | **Met** | Integration and end to end: the request (without its signature), the answer, each event and change of state, each fill once; the chain verifies. [15.7](#157-audit) |
| 15.8 | The banner is on every test-network screen; the ticket shows the test network's price and the confirmation; axe finds no serious violations and it works from the keyboard | **Met** | End to end and unit: the banner and never the practice one; the test network's bid and ask; the confirmation focused, Escape going back with nothing sent; axe clean. [15.8](#158-the-page) |
| 15.9 | A venue reset (simulated on the stand-in) marks the lost open orders "reset by the venue" and tells the user | **Met** | Integration and end to end on the stand-in: the order marked "Reset by the venue", the account's reset time, the notice on the page and the announcement. [15.9](#159-resets) |
| 15.10 | The Coinbase order requests and the sandbox's responses match the formats the adapter reads and writes (recorded once from the sandbox, then checked in unit tests) | **Met** | Recorded from the broker's container on 2026-11-22 at 04:00 UTC: 8 requests, all answered; every answer read by the platform's readers. [15.10](#1510-coinbase-formats) |

### 15.1 An order's whole life

**The stand-in.** `apps/broker/test/testnet/sim.ts` is a local stand-in of Binance's Spot Test Network, written separately from the adapter, from Binance's documentation: the same REST and WebSocket API, Ed25519 signatures, a matching engine with partial fills, the venue's rate limits and headers, and its error answers. It runs in the broker's integration tests and as the `testnet-sim` service of the replay stack, which CI's end-to-end tests use.

**End to end on the stand-in** (`e2e/tests/phase15.spec.ts`, on a local copy of CI's replay stack beside the live one, 2026-11-22), signed in as the test analyst:

| Step | The platform | The venue's own record |
|---|---|---|
| Placed from the page (ticket, confirmation, "Send to the test network") | open, 0 filled | NEW, 0 |
| Partly filled (the stand-in's traders sell into it) | partly filled, 0.0005 | PARTIALLY_FILLED, 0.0005 |
| Filled | filled, 0.001 | FILLED, 0.001 |
| Another order, cancelled from the page | cancelled, 0 filled | CANCELED, 0 |

After each step the test pressed "Check" (`POST /testnet/orders/{id}/check`): the broker asked the venue for the order and the comparison (status, filled quantity, filled value) matched.

**Integration** (`apps/broker/test/testnet/desk.int.test.ts`, the desk with the real database and Valkey, against the stand-in): placed, partly filled, filled; placed, partly filled, cancelled with what had filled; a market order filled at once whose fills arrive twice (in the answer and on the stream) and are stored once. After each step the platform's row equals the stand-in's order (status, filled quantity and value, the venue's order id), and the stand-in holds exactly one order of that id. All 19 tests pass.

**On Binance's real test network.** The live stack's broker connects to the test network only once a user has entered a key. The test analyst's key pair was made at 04:02 UTC and its public half written to `e2e/.auth/testnet-public-key.pem`; until its API key is entered (in `e2e/.auth/testnet-api-key.txt`, or on the page as the test analyst), the live parts of the spec skip, saying so, and nothing has connected to the test network. With the key, the same spec places a resting buy from the page, takes a price level at the best ask for a little more than it holds (partly filled at once), cancels the rest, makes a small market buy (filled), and checks every step against the venue.

### 15.2 No duplicate and no lost order

**A retried submission.** The api answers a repeated `clientOrderId` with the order it stored the first time (three at once give one order; the same key for another order is refused, `409`). The desk applies only an order still `new`, so a `place` command delivered twice sends one order (integration: one order on the stand-in). End to end, two submissions at once gave one order, and the stand-in held exactly one with its id.

**Never sent twice.** The desk stores the order as `sending`, with its audit row, before the request leaves. An order with no answer becomes `unknown` and is only ever asked about by its id, which is the venue's client order id; it becomes `not_placed` when the venue still does not know it 3 s after it was sent.

**The broker's integration tests**, against the stand-in's chaos modes:

| Cut | What happened | Outcome |
|---|---|---|
| The request lost before the venue saw it | No answer: `unknown`, then the venue has no such order | `not_placed`; the venue holds none |
| The answer lost after the venue filled it | No answer: `unknown`; the user-data stream reported the fill; the reconciliation agreed | `filled`, equal to the venue, its fills stored once; the order was sent once |
| The venue's `-1007` ("execution status unknown") | As above | As above |
| A `503` | Not processed: `unknown`, then `not_placed` | The venue holds none |
| The user-data stream cut while the order filled | Reconnected and reconciled within 10 s of reconnecting (asserted) | `filled`, equal to the venue |
| A 3 s blackout of the venue | Requests timed out; the next ones went through | Nothing lost or doubled |
| A broker restart while the order filled | The new desk reconciled within 10 s of connecting (asserted) | `filled`, equal to the venue |

**End to end on the stand-in**: the broker container stopped while an order rested, the stand-in filled it meanwhile, the broker started again: reconciled **62 ms** after it reconnected, the order `filled`, equal to the venue's record.

**The state machine** (`orders.ts`) applies a venue report only when it is newer. A property test delivers every report of an order's life (open, partial fills, then filled or cancelled) shuffled, some twice, 500 times: the filled quantity never goes down, and the order always ends where the venue's last report says.

### 15.3 Keys

- **Made and sealed on the server.** The api makes the user's Ed25519 pair and seals the private key at once to the broker's RSA key (OAEP, SHA-256), with a label naming the user, the key pair and the kind: the api's tests open it with the broker's key and sign with it, and a value moved to another user, key pair or column does not open (broker unit tests). The API key is sealed the same way; the api keeps a fingerprint (`sha256:` and 12 hex) to show.
- **The api cannot read them back**: its database role is refused the two sealed columns (`permission denied`), and it can store an order only as submitted or refused, never change one (database policy, api integration test).
- **No endpoint returns them**: every answer in the api's test-network tests, collected and searched, holds neither the API key nor a private key; the page shows the public key, and the API key only as typed (a password field, emptied after Connect).
- **Never logged or published**: the broker's integration test searched everything the desk logged, every message it published, every audit row and every `testnet:*` value in Valkey for the API keys, the private keys and `signature=`; none. Logs also redact `apiKey`, `privateKey` and `signature` wherever they appear. End to end on the stand-in's stack, the api's and the broker's container logs hold neither the API key nor a private key nor a signature.
- **Not in the images or bundles**: `scripts/scan-images.mjs` now also looks for the broker's sealing key (a line of its PEM body) and the test analyst's API key, by value: `cip-server:dev` (16,452 files) and `cip-web:dev` passed. Its container check: only the broker mounts `.secrets-broker` (and the one-off service that creates it). The web bundle's artefact scan (no PEM private key, no server setting names, the six new ones included) passed in `pnpm verify`.

### 15.4 Test hosts only

- **Unit** (`hosts.test.ts`): the test network's three hosts and Coinbase's sandbox over TLS, and a local stand-in, are accepted; every production address is refused by name (Binance's API, API clusters, WebSocket API, streams, the data API, Demo Mode, Binance.US, Coinbase's Advanced Trade and Exchange APIs), as are plain-text test hosts, look-alike names and addresses with credentials. The broker's start-up refuses a production REST, WebSocket API or stream address. The REST client refuses a production base before any request, and so does the Coinbase format check.
- **Runtime**: every request and WebSocket connection checks its address again before it is made (`assertTestUrl` in the clients). The broker's integration tests recorded every connection the process opened: all to this computer.
- **The CI check** (`scripts/check-no-trading.mjs`): order, account and user-data endpoints only in `apps/broker/src/testnet/` and `apps/broker/test/testnet/`; production order endpoints nowhere; production addresses nowhere in the adapter; test hosts nowhere else. Planted one at a time (the cases are also in `scripts/prove-checks-fail.sh`):

| Planted violation | File | Exit code | Caught |
|---|---|---|---|
| A production Binance order endpoint | `packages/contracts/src/zz-trade.ts` | 1 | yes |
| An order endpoint outside the test-network adapter | `apps/broker/src/zz-trade.ts` | 1 | yes |
| A production order endpoint in the adapter | `apps/broker/src/testnet/zz-trade.ts` | 1 | yes |
| A production address in the adapter | `apps/broker/src/testnet/zz-host.ts` | 1 | yes |
| A test-network host outside the adapter | `packages/contracts/src/zz-host.ts` | 1 | yes |
| A production Coinbase order endpoint in the adapter | `apps/broker/src/testnet/zz-cb.ts` | 1 | yes |

  The tree itself passes: 929 files, 15 rules, order endpoints in 19 files, all in the adapter, its tests and its stand-in. Dependency rules add that only the broker's start-up, lease and command-line modules start the adapter, that only the adapter opens WebSockets in the broker, and that only the api's test-network module and the broker can send test-network commands.

### 15.5 Limits and the kill switch

- **Before it leaves**: the api refuses an order over the order value (100 USDT by default), past the open orders (5) or, for a buy, past the day's loss (200 USDT), and orders that break the test network's steps, quantity range or minimum value, or that it cannot value (a market order without a fresh test-network price). The refused order is kept with its reason (`422 ORDER_REFUSED`). The broker checks the same again: an order over the limit stored as the api would never accept it was refused by the broker, and the stand-in never saw it (integration).
- **The day's loss** is realised by average cost: unit tests with fees in either asset or in BNB, sells of test funds the platform did not buy, and two pairs; the api test refuses a buy after a 210 USDT loss and still accepts a sell.
- **The kill switch**: end to end on the stand-in, two open orders cancelled on the venue **324 ms** after the admin switched it on, each equal to the venue's record, and a new order refused (`kill_switch`); switched off again afterwards. Integration: two users' open orders, everyone's, cancelled within 5 s (asserted, with the time audited as `testnet.kill_switch_applied`), and new orders refused. Admins only (`settings.manage`), audited both ways.

### 15.6 Rate limits

- The budget counts request weight per minute and orders per 10 s and per day, in windows aligned to the clock as the venue's are, takes the venue's own counts from its response headers, spends at most 80 % of each, and waits for the next window; a `429` or `418` stops everything until its `Retry-After` (unit tests, with a moved clock: 120 orders spread 40, 40, 40 across three windows).
- **Integration**: 45 market orders sent as fast as the budget allowed to the stand-in (which answers `429` past 50 orders in 10 s and records it): never more than 40 in a window, **no 429**.
- **End to end on the stand-in**: 20 orders (the api's own limit is 5 a second per user): no 429.
- Only the stand-in gets a burst: none is sent to Binance's test network.

### 15.7 Audit

Every request, answer and change is written in the same transaction as the change: `testnet_order.sent` (the request: method, path and parameters, without the signature or the timestamp), `.response` (the HTTP status and the venue's status, or its error), `.event` (each user-data report), `.state` (from, to, cause, filled quantity), `.filled` (each trade once), `.reconciled`, `.checked`, `.cancel_sent`; the api's `.requested`, `.refused`, `.cancel_requested` and `.check_requested`; the keys (`testnet_key.created`, `.api_key_entered` with the fingerprint, `.verified`, `.rejected`, `.deleted`), the limits (`settings.updated`), the kill switch and its effect, and resets noticed. Integration: an order's rows run from `sending` to `filled`, and the chain verifies; end to end, the order placed from the page has its rows, and `GET /admin/audit/verify` says the chain is intact.

### 15.8 The page

**Practice Trading → Binance test network** (`/practice/test-network`): the teal "Test network: test funds" banner and never the practice one; the account tabs; the key card (make, register, connect, replace, remove); the ticket with the test network's own bid and ask ("not the live market's"), the steps, the minimum, the order limit and an estimate of the value and fee, then the confirmation (venue, pair, side, type, quantity, price, estimated cost and fee) with focus on its heading and Escape going back, nothing sent before "Send to the test network"; balances, the day's loss and fees; open orders with "Check" and "Cancel"; the history and fills; for admins, the limits and the kill switch with its confirmation. Unit tests (7) and end to end on the stand-in: axe (WCAG 2.0 and 2.1, A and AA) finds nothing serious, and the confirmation works from the keyboard.

### 15.9 Resets

On the stand-in's reset (orders and balances wiped, keys kept, connections closed), the desk reconnected, asked for its open order, and the venue no longer knew it: the order became `reset` ("Reset by the venue: the test network no longer has this order"), the account recorded when, the audit log has `testnet.reset_detected`, and the user was told (`testnet.status` with the lost orders). End to end, the page showed the notice "The test network was reset" and announced "The test network was reset: 1 open order was lost.", and the test analyst was connected again.

### 15.10 Coinbase formats

`cip-broker coinbase-sandbox`, run once from the broker's container on 2026-11-22 at 04:00 UTC, sent the platform's requests to Coinbase's sandbox (no key; its answers are fixed) and recorded every request and answer in `apps/broker/src/testnet/fixtures/coinbase-sandbox.json`: a limit buy and a market sell (accepted), the documented insufficient-funds case (refused, `INSUFFICIENT_FUND`), a cancel and a refused cancel (`UNKNOWN_CANCEL_ORDER`), a get by id (the gateway's error shape: the sandbox has no such order), a list of orders (four, open, partly filled, filled and cancelled) and a list of fills. Unit tests check that the requests sent match the documented create-order body and that every answer reads with the platform's readers (a partly filled Coinbase order is `OPEN` there and `partially_filled` here). Nothing sends a Coinbase order to a matching engine.

## Your decisions

Asked on 2026-11-22:

1. **"Yes, build it"**: Phase 15 (Stage B of proposal 001, decision T5).
2. **"Yes, format checks"**: Coinbase is checked against its sandbox for formats only; it has no test exchange that trades our pairs.
3. **"One per user"**: the server makes a key pair for each user and shows only the public half; the user registers it on the test network.
4. **"Small"**: at most 100 USDT per order, 5 open orders, 200 USDT of losses a day; admins can change them.
5. **"Approve as written"**: requirements TRD-12 to TRD-20 and criteria 15.1 to 15.10 (now in REQUIREMENTS revision 7, the requirements analysis and the plan). Left out: a stop and target on test-network buys, automatic trading on the test network, and "Practise this setup" there.
6. **"Yes, broker only"**: only the broker container may connect to the test network and, once, to Coinbase's sandbox. Nothing on the laptop itself connects to them.
7. **"Yes, docs only"**: a one-off read of Binance's API documentation on GitHub and Coinbase's on docs.cdp.coinbase.com.

## Decisions made while building it

Recorded in [ADR 027](../adr/027-exchange-test-networks.md). The ones you may want to know about:

1. **The desk lives inside the broker**, under its lease, rather than in a service of its own: one active instance, fenced writes, and a failure there never stops practice trading.
2. **The api makes the key pair and seals it to the broker at once.** Making it in the broker would have sent the API key to it in clear through Valkey. The api's database role cannot even read the sealed columns.
3. **An order is stored as "sending" before it leaves, and an order without an answer is never sent again**: only asked about by its id. The venue rejects a duplicate client order id only while the first order is open, so resending could buy twice.
4. **The user-data stream comes over Binance's WebSocket API** (`session.logon`, `userDataStream.subscribe`): the test network removed the older listen keys on 2026-02-04.
5. **The day's loss is realised by average cost** over the platform's own test-network fills, fees included. Test funds the venue gave have no cost to compare with, so selling them counts only its fee. Only buys are refused once the limit is reached, so a user can always get out.
6. **The rate budget spends at most 80 %** of each of the venue's windows and waits for the next one, rather than letting the venue refuse.
7. **The broker connects to the test network only once someone has entered a key.** Until then, nothing new connects out.
8. **The page's registration link comes from the broker's status**, not from the page's code, so the test hosts stay inside the adapter (the build's check enforces it).

## Live

On the local stack (2026-11-22, UTC):

- **03:58–03:59**: the stack rebuilt with Phase 15 (`docker compose up --build --wait`, 71 s): migration `0017_testnet` applied, the broker's sealing key pair generated (`.secrets-broker/`, with its public half in `.secrets/`), all 8 services healthy. Your analyst's automatic trading was off (rules version 5, stopped on 2026-11-21 at 19:24:34), as before the deploy. The broker reported the test network as "disconnected", with no key: nothing connected to it.
- **04:00:27**: the Coinbase sandbox, once, from the broker's container (15.10): the only connection to it.
- **04:02**: the Phase 15 spec made the test analyst's key pair and wrote its public half to `e2e/.auth/testnet-public-key.pem`; its live parts skipped, waiting for the API key.
- **05:16:52**: you switched your analyst's automatic trading **on** from your browser (rules version 6).
- **05:23–05:24**: the stack rebuilt again with the final broker (the pairs fallback, below): healthy; your automatic trading still on, as you had set it.
- **05:25–05:34**: every spec on the live stack: 30 passed, 14 skipped by design (Phase 15's seven without the key, Phase 16's five while your automatic trading is on, the two frame-rate measurements), and 1 failed: Phase 12's axe check found the alerts bell's name not matching its badge (finding 1). Fixed; the web container rebuilt at 05:35, and the Phase 12 spec passed 3 of 3.
- **05:36–05:59**: a second, local copy of CI's replay stack beside the live one (its own project, ports and database; the test network's stand-in as the `testnet-sim` service), for the stand-in end-to-end runs. Its admin spec overwrote the live test admin's authenticator file (finding 2), repaired at 05:41. Final run there: **24 passed** (the admin spec on a second run, after the 30-second code step it had just used), 22 skipped by design; Phase 15's seven tests passed. The copy was removed afterwards; the live stack kept running throughout.
- **06:09**: the stack rebuilt with the final broker (finding 7): healthy; your automatic trading still on (version 6).
- **Nothing had connected to Binance's test network yet**: no API key had been entered.

- **06:10–06:19**: `pnpm verify`, then every integration suite: all pass (see Tests and coverage).
- **06:13:36**: you made your own analyst's test-network key pair on the page (`testnet_key.created`, from your browser).
- **06:19–06:31**: every spec on the live stack, final: 32 passed, 14 skipped by design, none failed.
- **Your accounts**: the only audit events by your three accounts since the deploy are your own two above. The tests sign in only as the `e2e-*` accounts. Your analyst's automatic trading is on (version 6), as you set it at 05:16:52.

After acceptance:

- **06:46:16**: you entered your analyst's API key on the page (`testnet_key.api_key_entered`), and the broker made the platform's first connection to Binance's test network. Its REST API and market streams answered, but its WebSocket API refused every sign-in and closed the connection (1008), and the broker retried every 30 s without saying why (finding 8).
- **07:00–07:01**: the stack rebuilt with the fix (`docker compose up --build --wait`): healthy; your automatic trading still on (version 6).
- **07:01:07**: your analyst signed in to the test network: the key verified, the user-data stream connected and reconciled.

## Found by verification and fixed

| # | Found | Effect | Fix |
|---|---|---|---|
| 1 | The alerts bell, in every page's header (Phase 8): past 99 unread, its accessible name said "Alerts, 122 unread" while its badge said "99+". axe's "label-content-name-mismatch", serious (found by Phase 12's axe check in the full end-to-end run: the test analyst has 122 unread notifications) | A screen-reader user and a voice-control user could not name the button by what it shows | The name carries the badge's own text ("Alerts, 99+ unread"); a unit test |
| 2 | The admin end-to-end spec kept its own fixed path for the test admin's authenticator secret, so a second stack on this computer wrote over the live stack's (found when the replay copy ran) | The live stack's test admin could no longer sign in from the tests | The spec uses the shared helper's path, which `E2E_ADMIN_TOTP_FILE` can point elsewhere. The live test admin was enrolled again: its enrolment cleared in the database (that test account only) and the admin spec run on the live stack |
| 3 | The host list refused Coinbase's sandbox: its name ends in `coinbase.com`, like the production API's (found by the unit test) | The Coinbase format check could not run | The exact test hosts are checked before the production patterns |
| 4 | Asking the test network for the four pairs together fails as a whole if it stops listing one of them (`-1121`) (found while checking the adapter against Binance's documentation, before any connection) | The desk would never connect | It then asks for each pair alone and leaves out the unlisted ones |
| 5 | The narrowed no-trading check failed on the adapter's own tests, which name the production addresses they refuse, and on two tests using the test network's site as a sample (found by `pnpm verify`) | The build failed | The refusal tests build those addresses from parts; the desk's integration test moved into the adapter's test folder; the samples use a neutral address. The check itself is unchanged |
| 6 | The database's migration test lists every migration, and not 0017 (found by the integration run) | The integration run failed | Added |
| 8 | The WebSocket API's request ids (`session.logon-1`) contained a dot. The venue refuses such an id (`-1135`: "expected an integer, a string matching `^[a-zA-Z0-9-_]{1,36}$`, or null") and closes the connection (1008, "disconnected"); the stand-in took any id (found after acceptance, by your analyst's first sign-in) | Nobody could sign in to the test network's WebSocket API, so no key could be verified; the broker logged nothing and kept retrying | Ids keep to the venue's rule (`session-logon-1`); a close now carries the venue's reason, the request in flight and any answer that matched no request, and the desk logs each new kind of failure; the stand-in enforces the rule as the venue does; three unit tests and one integration test (with the old ids, the desk's integration test fails: the key is never verified) |
| 7 | After a reset, the account's reset time and the message to the user were written only after the balances had been read again (found by the final integration run, where the test read the account in between) | The notice could trail the orders marked "Reset by the venue" by a request | The reset is recorded, and the user told, before the balances are read; the test waits for it |

My new tests needed corrections, none a product defect: the desk's test read the audit log before the delayed reconciliation had run (the user-data stream had already reported the fill); three end-to-end text matches found both the visible notice and its screen-reader announcement; and the restart test's buy rested below the stand-in's market makers, so its seller never reached it. While reviewing, the live "partly filled" step was also changed to take the best ask's level rather than to sell into the analyst's own resting buy, which the venue's self-trade prevention may stop.

## Tests and coverage

2,621 automated tests: 1,763 unit, 812 integration and 46 end to end (Phase 12: 2,442). Phase 15 added 179 of them: 51 unit, 121 integration and 7 end to end.

- `pnpm verify` passes on the final code (2026-11-22, 06:10–06:12 UTC): formatting, lint, typecheck, the dependency rules (602 modules, with the three new rules), the narrowed no-trading check (929 files, 15 rules; order endpoints in 19 files, all in the adapter, its tests and its stand-in), unit tests with coverage gates, the build (web and desktop bundles) and the artefact scan of the web app (42 files, 64 rules, 57 of them server setting names, the six new ones included).
- The integration suites of all seven packages that have them pass with coverage (06:12–06:19 UTC; run with Turbo's `--force` and `--continue`, so none came from its cache): 812 integration tests: api 603, broker 54, db 50, jobs 59, ingestor 16, analyzer 26, observability 4.
- End to end: every spec on the live stack (06:19–06:31 UTC): **32 passed, 14 skipped by design** (Phase 15's seven until the test account's API key is entered, Phase 16's five while your automatic trading is on, the two frame-rate measurements), none failed. On the local copy of CI's replay stack, with the test network's stand-in: **24 passed**, Phase 15's seven included, and 22 skipped by design (the specs that need the live venues, Phase 16 and the measurements).
- The image and container scans (`scripts/scan-images.mjs`) pass (15.3), and the six planted violations each fail the no-trading check (15.4).

As before, the integration figures count only integration tests: each package's integration run also repeats its unit tests.

| Package | Tests (unit + integration; Phase 12 in brackets) | What is new in Phase 15 | Coverage gate | Measured (lines / branches) |
|---|---|---|---|---|
| app | 227 (219) | The test-network page (7: the banner and tabs; the key made, registered and connected; the ticket with the test network's price, the checks and the confirmation; a refusal; open orders checked and cancelled; a reset told; the admin's limits and kill switch); the alerts bell past 99 unread (1, finding 1) | none yet | 82.4 % / 70.9 % (the page: 87.6 % / 74.6 %) |
| api | 36 + 603 (36 + 519) | The test network (12: keys made and sealed, the API key sealed and never returned, 202 while the broker signs in, no sealing key; orders stored, retried and refused for each limit and rule; the day's loss; cancel and check; nobody else's orders; the admin's limits and kill switch; the database's policies); the access matrix's 18 new routes (72) | 70 % | 91.2 % / 78.3 % (`src/testnet`: 90.7 % / 81.0 %) |
| broker | 33 + 54 (3 + 17) | The host list (4), keys and signing (4), the rate budget (4), the state machine with its property test (6), the REST client (5), Coinbase's formats with the recorded sandbox (7); the stand-in's own tests (18); the desk against the stand-in (19) | 70 % | 89.7 % / 73.4 % (`src/testnet`: 86.7 % / 71.3 %) |
| contracts | 107 (103) | The test-network contracts (4) | 90 % | 99.8 % / 93.3 % |
| db | 11 + 50 (2 + 50) | The day's loss, the checks before an order leaves, the sealing label (9) | 70 % | 91.6 % / 73.6 % |
| jobs, ingestor, analyzer, observability, ui | unchanged | None (observability: the log redaction only) | | jobs 92.7 % / 80.4 %; ingestor 92.5 % / 80.4 %; analyzer 90.8 % / 76.6 %; observability 88.3 % / 73.0 % |
| End to end | 46 (39) | `phase15.spec.ts` (7: 15.1, 15.2, 15.3, 15.5, 15.6, 15.8, 15.9; on the live stack or the stand-in, whichever the broker uses); the admin spec's secret path (finding 2) | | |

## Not covered, and limits

- **15.1 on Binance's real test network** waits for the test account's API key. To finish it: on [testnet.binance.vision](https://testnet.binance.vision) (sign-in with GitHub), register the public key in `e2e/.auth/testnet-public-key.pem` as an Ed25519 key and allow it to trade; put the API key it gives, alone, in `e2e/.auth/testnet-api-key.txt` (or enter it on the page signed in as `e2e-analyst@cip.test`); then run `pnpm e2e phase15`. Until then, nothing connects to the test network.
- **The stand-in is our reading of Binance's documentation.** CI proves the platform against it; only the live run proves it against Binance's own test network.
- **The test network's market**: its prices are its own, and a market order is valued at its best opposite price there. Partial fills on it depend on other people's orders.
- **Resets** are noticed when an order the venue acknowledged is missing. If a wipe also removed the keys, the key shows "refused" and must be registered again.
- **The day's loss** leaves out fees paid in BNB (the platform has no price for them), and counts only the fee of a sell of test funds the platform did not buy.
- **The kill switch is everyone's**: the live end-to-end test runs it only when no other user has an open test-network order.
- **Coinbase**: formats only, against a sandbox whose answers are fixed.
- **The desktop app** was not rebuilt. The page is in `packages/app`, shared with it, but not checked in its webview.
- **Images**: the server image contains the stand-in's source (`apps/broker/test/testnet/sim.ts`), as it contains every package's tests; only the replay stack starts it.
- **Committed, not pushed**: on `phase-15/test-networks`, cut from `phase-12/historical-analytics` at `886f998` (Phase 12 is not in `main` yet). CI has not run.
