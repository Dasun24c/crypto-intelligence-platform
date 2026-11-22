# ADR 027: Test-network orders go through one desk inside the broker, the only code that may name an order endpoint, to a fixed list of test hosts; keys are made by the api and sealed to the broker; an order is marked as sending before it leaves and is never sent twice; the venue's word, from three sources, moves it only forward

- Status: accepted (Phase 15)
- Date: 2026-11-22
- Context:
  - [REQUIREMENTS §11](../../REQUIREMENTS.md) revision 7 ("Test-network orders"), §3.1 and §10; TRD-12–TRD-20 in the [requirements analysis](../phase-0/01-requirements-analysis.md);
  - [proposal 001](../proposals/001-trading.md) §5 (Stage B) and decision T5, approved 2026-11-22 with your choices: Binance's Spot Test Network, and Coinbase format checks only; one key pair per user, made by the server; limits of 100 USDT per order, 5 open orders and 200 USDT of losses a day; the broker container, and only it, may reach the test network and Coinbase's sandbox;
  - [ADR 021](021-practice-trading-engine-and-broker.md) (the broker, its lease and fenced writes; `check:no-trading`), [ADR 022](022-automatic-practice-trading.md) (automatic trading stays on practice balances);
  - risks R34–R36 ([risk register](../phase-0/04-risks-and-dependencies.md));
  - implementation plan Phase 15 (criteria 15.1–15.10).

## Context

Until now nothing in the platform sent an order anywhere: practice orders are simulated (ADR 021), and a CI check failed the build on any mention of an exchange's order, account or user-data endpoints. Phase 15 sends real orders, but only to Binance's Spot Test Network, which matches them with test funds that are worth nothing. Four things have to hold at once:

- **Only test hosts, ever.** A path to a production exchange must be impossible, not just unused, and the check has to stay useful once order endpoints exist in the code.
- **Keys that never leave the server.** Each user registers their own key on the test network; the private half must never reach a client, a log or the api's own memory for longer than it takes to seal it.
- **No duplicate and no lost order.** A cut connection, a lost answer or a restart must never send an order twice, and the platform's view must come back to the venue's.
- **Limits before an order leaves**, an admin kill switch, the venue's rate limits, and an audit of every request, answer and change.

What the test network offers (Binance's documentation, read on 2026-11-22): REST at `testnet.binance.vision`, the WebSocket API at `ws-api.testnet.binance.vision`, market streams at `stream.testnet.binance.vision`. Keys are registered on its site after a GitHub sign-in, and a key may trade only once that is allowed for it. The listen-key user-data stream was removed from the test network on 2026-02-04: a user's order updates now come over the WebSocket API after `session.logon` (Ed25519 keys) and `userDataStream.subscribe`. Its data is wiped about once a month without notice. Its prices are its own. Coinbase has no test exchange for our pairs; its Advanced Trade sandbox answers fixed, pre-defined responses without a key.

## Decision

### One desk, inside the broker, under its lease

`apps/broker/src/testnet/` holds everything that talks to a venue about orders: the host list, keys, signing, the rate budget, the order state machine, the REST and WebSocket clients, the Coinbase formats, the store and the desk that runs them. The desk starts and stops with the broker's lease (one active instance), and every write it makes is fenced by the lease epoch, as the practice engine's are.

- Rejected: a service of its own. It would need its own lease and roles, for no isolation the directory and its rules do not already give.
- It does nothing until a user has entered a key: no connection to the test network before that.
- Dependency rules: only the broker's `main`, `broker` and `cli` modules import the desk; only the adapter (and its stand-in) opens WebSockets in the broker; only the api's test-network module and the broker import the command stream's name, so setups, alerts, the AI and jobs cannot place a test-network order.

### A fixed list of hosts, checked before anything is sent (TRD-14)

`hosts.ts` lists the test network's three hosts and Coinbase's sandbox, over TLS only, plus a local stand-in by a loopback name or `testnet-sim`. Anything else is refused, with production addresses named as such. The broker refuses to start when its settings point anywhere else, and every REST request and WebSocket connection checks its address again before it is made.

`pnpm check:no-trading` is narrowed, not removed:

- Order, account and user-data endpoints, the WebSocket API's sign-in and the signing headers may appear only in the adapter and its tests and stand-in (`apps/broker/src/testnet/`, `apps/broker/test/testnet/`).
- The test hosts may appear only there too.
- A production exchange's order or account endpoints fail the build everywhere, the adapter included, and the adapter may not name any production exchange address. Its own tests build the production addresses they refuse from parts.
- `scripts/prove-checks-fail.sh` plants each kind of violation and shows the check fails.

### Keys: made by the api, sealed to the broker (TRD-13)

- The api makes the user's Ed25519 key pair, seals the private key (PKCS#8) at once to the broker's RSA key (OAEP with SHA-256, labelled `cip-testnet:v1:{kind}:{user}:{key pair}`), and keeps only the sealed value and the public key. When the user enters the API key the venue gave, it is sealed the same way. The label binds each sealed value to its row and column: moved anywhere else, it does not open.
- The broker's RSA private key is in `.secrets-broker`, a folder only the broker's container mounts; the api gets the public half (`.secrets/testnet-sealing-public.pem`). The development stack generates the pair on first start.
- The api's database role can insert and update the sealed columns but cannot read them. No endpoint returns a key: the api shows the public key, and a fingerprint of the API key (`sha256:` and 12 hex).
- The broker opens a user's keys into memory for their session only. Logs redact `apiKey`, `privateKey` and `signature` anywhere they appear, and the adapter logs no request parameters.
- Rejected: the broker making the key pair on a command. The API key would then have to reach the broker in clear, through Valkey.

### Orders: stored, checked twice, marked as sending, never sent twice (TRD-12, TRD-15, TRD-16)

1. The api checks the order (the pair on the test network, its steps and minimum, the limits, the kill switch, a verified key), stores it as `new` or `refused` (row-level security allows nothing else), audits it and appends a `place` command. A retried `clientOrderId` returns the stored order.
2. The desk, applying commands in order per user, checks it again against the venue's own rules and the limits, takes the rate budget, then stores it as `sending`, with its audit row, **before** the request leaves.
3. The order's id is its client order id on the venue. An answer applies the venue's state and fills. No answer (a timeout, a cut, a 5xx, `-1007`) makes the order `unknown`: it is never sent again, only asked about by its id, and becomes `not_placed` if the venue still does not know it 3 s after it was sent. A refusal before matching (a rule, the balance, the key, the clock) makes it `rejected`; a `-1021` (clock) is the only one sent once more, after measuring the venue's clock.
4. A crash after step 2 leaves the order `sending`: the next desk asks the venue, and does not send it.

**The state machine** (`orders.ts`, pure) applies a venue report only when it is newer: the filled quantity never goes down, and at the same quantity the status only moves forward. Reports arrive from three sources in any order (the answer, the user-data stream, reconciliation); a property test delivers them shuffled and repeated, and the order always ends where the venue's last report says. Fills are stored once per venue trade (the key is the order and the trade id).

**Limits** (`app.settings` key `testnet`; defaults 100 USDT per order, 5 open orders, 200 USDT of losses a day):

- An order's value: quantity × its limit price, or × the test network's best opposite price for a market order (refused if that price is not fresh).
- Open orders: `new`, `sending`, `unknown`, `open` and `partially_filled`.
- The day's loss: the realised result of the user's test-network sells since 00:00 UTC, by average cost over the platform's own earlier fills, fees included. Sells of test funds the venue gave (no cost to compare with) count only their fee. Only buys are refused once it is reached, so a user can always get out.

**The kill switch** (an admin's, audited) is stored in `trading.testnet_controls` and sent as a command; the desk also reads it every second. On: every live order of every user is cancelled on the venue (one not yet sent is refused), and nothing new is sent until it is switched off.

**Rate limits** (15.6): a budget counts request weight per minute (shared) and new orders per 10 seconds and per day (per account), in windows aligned to the clock as the venue's are, takes the venue's own counts from its response headers when higher, and spends at most 80 % of each limit, so a burst waits for the next window. A `429` or `418` stops everything until its `Retry-After`.

### The venue's word: the user-data stream and reconciliation

- Each user with a key has one WebSocket API connection, signed in with their Ed25519 key, subscribed to their user-data stream: execution reports and balance changes. It reconnects with a back-off.
- After any connect (the first, a reconnect, a broker restart) the desk reconciles the user: every live order is asked for by its id; fills the platform has not seen come from `myTrades`; the balances are read again; a cancel asked for while the order's fate was unknown is sent once the order is known to be open. It also reconciles every minute, and on request (`POST /testnet/sync`).
- **Resets** (TRD-18): an order the venue had acknowledged but no longer knows was lost in a reset of the test network. It becomes `reset` ("Reset by the venue"); the account records when, and the user is told on the page.
- **Checks** (15.1): `POST /testnet/orders/{id}/check` asks the venue for the order and stores the comparison (status, filled quantity and filled value); a mismatch is then taken from the venue.

### Audit (TRD-19)

In the hash-chained log, in the same transaction as the change: the request (method, path and parameters, never the signature or the key), the answer (HTTP status, the venue's status or its error), every user-data event, every change of state (from, to, cause, filled quantity), every fill once, every check and reconciliation; keys made, entered, verified, refused and removed (fingerprints only); limit changes, the kill switch and its effect, and resets noticed.

### The page

"Practice Trading → Binance test network" (`/practice/test-network`), beside "Practice balances (simulated)". It carries the test-network banner in its own colour (teal), never the practice one; the ticket shows the test network's own bid and ask, checks the venue's steps, minimum and the order limit, and confirms the venue, side, quantity, price, estimated cost and fee before anything is sent. The registration site's address comes from the broker's status, not from the page's code. Admins get the limits and the kill switch on the same page.

### Coinbase: formats only (TRD-20)

`coinbase.ts` builds Advanced Trade create, cancel, get, list and fills requests and reads their answers. `cip-broker coinbase-sandbox` sends them once to the sandbox (no key; fixed answers, including its documented error scenarios) and prints every request and answer, which are recorded as the unit tests' fixtures. Nothing sends a Coinbase order to a matching engine.

### A local stand-in of the test network

`apps/broker/test/testnet/sim.ts`, written independently from the documentation: REST and the WebSocket API with Ed25519 signatures, a matching engine with partial fills and self-trade prevention, the venue's rate limits and headers, market streams, resets, and chaos (a request lost, an answer lost, `-1007`, a 503, the user-data streams cut, a blackout). It runs in the broker's integration tests and, as the `testnet-sim` service, in the replay stack that CI's end-to-end tests use.

## Consequences

- The platform can send orders, but only through one directory, to four hosts, with test funds. Real money stays out (REQUIREMENTS §10), and production order endpoints remain impossible to write without failing the build.
- A user must sign in to the test network's site once and register the public key the page shows, allowing it to trade. The end-to-end test account needs the same, done by you, with its API key in `e2e/.auth/testnet-api-key.txt`.
- The test network's monthly wipes are expected: open orders become "Reset by the venue". If a wipe also removed the registered keys, the key is refused and the user registers it again.
- More moving parts in the broker: one WebSocket connection per connected user and one market stream, and a command loop. The broker's health line names them, and a failure there never stops practice trading.
- Not built: a stop and target on test-network buys (Binance's order lists), automatic trading on the test network (TRD-09 keeps it on practice balances), and "Practise this setup" there (setups come from live prices).

## Alternatives considered

- **Binance Demo Mode** (`demo-api.binance.com`): prices closer to the live market, but it needs a real Binance account, so that account's terms would apply. Refused by the host list and the check.
- **One key for the whole platform**: simpler, but every user would share one test account and its limits. Not chosen (2026-11-22).
- **Listen keys** for the user-data stream: removed by the venue.
- **Resending an unanswered order with the same client order id**: the venue rejects a duplicate only while the first is still open, so a filled one would be placed again. Asking first is the only safe way.

## As built (Phase 15)

Built on 2026-11-22 on `phase-15/test-networks`; see the [acceptance report](../phase-15/acceptance-report.md).

- **Code**: `apps/broker/src/testnet/` (`hosts`, `keys`, `budget`, `orders`, `binance-rest`, `binance-ws`, `coinbase`, `store`, `desk`); the api's `src/testnet/` (`/testnet/*`, `/admin/settings/testnet`, `/admin/testnet/kill-switch`); `packages/contracts/src/testnet.ts` and `testnet-commands.ts`; `packages/db/src/testnet.ts` (row mappings, the day's loss, the checks the api and the desk share, the sealing label); the page `packages/app/src/pages/practice-testnet.tsx` with `PracticeTabs` and `TestnetBanner`; migration `0017_testnet`.
- **Settings**: `TESTNET_ENABLED` (off in code; on in the development stack, where the broker still connects only once a key is entered), `TESTNET_SEALING_KEY_FILE` (the broker), `TESTNET_SEALING_PUBLIC_KEY_FILE` (the api), and `TESTNET_REST_URL`, `TESTNET_WS_API_URL`, `TESTNET_STREAMS_URL` for a stand-in, each checked against the host list at start-up. The development stack generates the 3072-bit sealing pair on first start.
- **Timings**: a request with no answer after 8 s is `unknown`; signed requests carry a 10 s receive window and the venue's clock (measured at connect and after a `-1021`); an unknown order missing at the venue 3 s after it was sent is `not_placed`; reconciliation after each connect and every 60 s; the kill switch read every second; a book older than 15 s is no price; the budget spends 80 % of each window.
- **The user-data stream**: one WebSocket API connection per connected user (`session.logon` with the Ed25519 key, then `userDataStream.subscribe`), reconnected with a back-off from 1 s to 30 s. Request ids keep to the venue's rule (an integer, or 1–36 letters, digits, `-` or `_`): it refuses any other id and closes the connection. The test network's books come from one combined market stream (`<pair>@depth10@100ms`), written to `testnet:book:{pair}` at most once a second.
- **Pairs**: the platform's monitored Binance pairs (switched-off ones too, so the replay stack trades on the stand-in) that the test network lists as trading; asked for together, or one at a time if the venue no longer lists one of them.
- **The stand-in** (`apps/broker/test/testnet/sim.ts`) runs in the broker's integration tests and as `testnet-sim` in `compose.replay.yaml`, through Node's TypeScript type stripping in the server image.
- **Coinbase's sandbox** answers a get by id with the gateway's error shape (`{ error, error_details, message }`), so the readers include `readCoinbaseError`; its "partly filled" orders are `OPEN`, read as `partially_filled`.
- **Measured** on the stand-in, end to end: a broker restart reconciled 62 ms after reconnecting; the kill switch cancelled two open orders in 324 ms. Integration: every kind of cut and a restart reconciled within the 10 s limit, everyone's open orders cancelled within 5 s, 45 orders in a burst at most 40 per 10 s window with no `429`.
- **First live connection** (07:01:07 UTC, after acceptance): the user's own analyst key. Its first sign-ins found the request-id rule above (fixed the same day; acceptance report, finding 8).
- **Not yet**: the end-to-end run of 15.1 on the live test network waits for the test account's API key.

## Changed 2026-11-22: automatic orders (approved, not built)

[proposal 004](../proposals/004-automatic-test-network-trading.md), approved on 2026-11-22 (REQUIREMENTS revision 8, TRD-21–TRD-23), adds automatic buys to this desk, for users who switch it on: each automatic practice buy ([ADR 022](022-automatic-practice-trading.md)) is also placed here, and once it fills the venue holds its exit as an order list (a stop and a target, one cancelling the other). This lifts "Not built: a stop and target on test-network buys … automatic trading on the test network" above for automatic buys only; manual orders stay as built, and "Practise this setup" stays off the test network. Proposal 004 also corrects this ADR's reason for that: on 2026-11-22 the test network's prices were within 0.005 % of the live market's. The order-list endpoint joins the adapter, its stand-in and the reconciliation. Phase 17 builds it, with ADR 028.
