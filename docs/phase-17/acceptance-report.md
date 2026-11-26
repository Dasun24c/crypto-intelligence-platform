# Phase 17 · Automatic trading on the test network: acceptance report

| | |
|---|---|
| Status | **Accepted 2026-11-24** (you answered "Accept Phase 17"), with the runs of 17.1 and 17.2 on Binance’s real test network carried forward until the test account’s API key is entered and no other account trades automatically. Eight of the ten criteria are met on this machine; 17.1 and 17.2 are met on the local stand-in of the test network (the path CI’s end-to-end tests take), and their run on Binance’s real test network waits for the test account’s API key and for no other account trading automatically, as 15.1’s does. Not committed: on the branch `phase-17/auto-testnet`, cut from `phase-15/test-networks` at `e47a569` |
| Date | 2026-11-22 (built, verified, deployed); 2026-11-24 (the stand-in’s end-to-end run) |
| Scope | [Implementation plan, Phase 17](../phase-0/08-implementation-plan.md#phase-17--automatic-trading-on-the-test-network) (criteria 17.1–17.10), REQUIREMENTS §11 revision 8 (TRD-21–TRD-23, NFR-18), [proposal 004](../proposals/004-automatic-test-network-trading.md) (approved 2026-11-22), [ADR 028](../adr/028-automatic-test-network-orders.md) |
| Evidence | This machine (Dell Vostro 3500: Windows 11 Pro, Docker Desktop, Node.js 26.13); the local Compose stack streaming live public data from Binance and Coinbase, redeployed with Phase 17 on 2026-11-22; the local stand-in of the test network in the broker's integration tests and in a second, local copy of CI's replay stack |

## Summary

Your automatic practice trading can now trade on Binance's Spot Test Network too, with test funds. A second switch, **"Also on the test network"**, sits in the **Automatic trading (simulated)** card and on the **Binance test network** page. It is off until you switch it on, and it needs your automatic practice trading on, on the Binance account, and a verified test-network key.

- **The same orders**: each time your automatic practice trading places a buy, the same limit buy at the setup's entry goes to the test network, for the same amount (10 USDT with your rules). If the setup expires or fails before the buy fills, the buy is cancelled.
- **Exits held by the test exchange**: once the buy fills, the test network itself holds its exit: a stop at the setup's invalidation and a target at target 1, one cancelling the other. It works even while the platform is down.
- **Checked first**: a buy is not sent when the test network's price is more than 1 % from the live market's, when a test-network limit or the kill switch refuses it, or when the test balance is too low. The decision log says why, and the gap between the two prices is recorded either way.
- **Stopping**: "Stop automatic trading" stops both and cancels their automatic orders, exits included; the admin kill switch cancels every test-network order. What was bought stays in the test balance, and the trade shows "No exit".
- **Shown and told**: "Automatic" on every automatic test-network order, with its setup; each buy's exit, or why it has none; a new alert kind, "Automatic test-network trades". Every screen keeps the "Test network: test funds" banner.

Nothing new decides: the test network follows your practice rules. Production order endpoints stay forbidden everywhere, and no real money is involved.

## Acceptance criteria

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 17.1 | With both switches on, a setup the practice trader buys becomes a test-network limit buy at the setup's entry for the rule's amount, and its decision says so. With the test-network switch off, or no verified key, nothing is sent and the decision says why. End to end on the stand-in, and on the live test network as the test account | **Met on the stand-in; the live run waits for the test account’s API key** | End to end on a local copy of CI's replay stack: a stored decision taken up, its buy on the stand-in at the setup's entry for 0.001 BTC, the decision "sent" with a price gap of 0 %. Integration: the hand-off marked `pending` in the practice transaction with the copy on, and not with it off; the copy switched off gives "not sent" with the reason, as no verified key does in the checks’ unit tests. The live stack's run checks the switch and skips the rest, saying why |
| 17.2 | When the buy fills, in whole or in part, the test exchange holds the exit: a stop at the invalidation and a limit sell at target 1, one cancelling the other, for the quantity bought less the fee. When one half fills, the other is cancelled and the trade closes. On the stand-in and live | **Met on the stand-in; the live run waits for the test account’s API key** | End to end: the buy filled, its exit open on the stand-in (one list there), then a trade at the target: done, sold by the target. Integration: the target selling and the stop selling at market, the other half expired; a part fill; the exit for what was bought less the fee; a market sell when the venue refused the exit because a level had passed |
| 17.3 | A buy is cancelled when its setup expires or is invalidated before it fills. A part-filled buy's rest is cancelled, and its exit covers what was bought | **Met** | Integration: a resting buy cancelled when its setup ends, with no exit; a buy half filled, its rest cancelled, its exit for what it bought less the fee. End to end: a resting buy cancelled as soon as its setup’s end reached `an:events`, with no exit. |
| 17.4 | The checks hold: the 1 % price gap, the order value, the open orders and the day's loss for buys; no limit refuses an exit; nothing is sent while the kill switch is on (unit and property tests) | **Met** | Unit: every check in ADR 028's order, the 1 % boundary both ways, a risk-sized buy capped at 100 USDT, and a property test that no buy is ever worth more than the order value limit. Integration: too late, the price gap (recorded), below the minimum value, the copy switched off, the kill switch; one buy when taken up twice. End to end: a decision made at a live price 20 % from the stand-in’s: "not sent", and the decision log says why. |
| 17.5 | Cuts and restarts at each step (buy sent, buy filled, exit sent): never a second buy or a second exit, and a missing exit for a filled buy is placed (on the stand-in) | **Met** | Integration on the stand-in: the exit's answer lost, then found by asking the venue, one list there; the desk stopped while its buy rested, the buy filled meanwhile, and a new desk placed the missing exit once; derived ids for the buy and each half. |
| 17.6 | The stop button cancels every automatic order on both accounts, exits included, within 5 s. The kill switch cancels them and blocks new ones, and the trades show "No exit" | **Met** | Integration: the stop cancelled an exit and a resting buy within 5 s, both marked "No exit" (stopped); the kill switch cancelled an exit as one list, marked "No exit" (kill switch), and refused the next buy. End to end: the stop cancelled an exit and a resting buy on the stand-in within 5 s, and switched the copy off. |
| 17.7 | Every automatic test-network order is labelled "Automatic", linked to its setup, audited with the rules version and the price gap, and alerted | **Met** | Integration: the buy's request audited with its decision and the price gap, the exit sent and its states; the hash chain verifies. The api's and the analyzer's tests: the order fields and the alert kind's six steps. End to end: "Automatic" on the exit’s halves, the alerts "automatic test-network buy placed", "buy filled" and "target reached", and the request audited with its decision and the price gap. |
| 17.8 | NFR-18 is measured and met | **Met** | On the stand-in (integration), 20 buys and their exits: a buy sent p95 316 ms after its decision was handed over, its exit p95 424 ms after the buy filled (NFR-18: 3 s). In the running broker, two histograms (`cip_testnet_auto_latency_ms`, `cip_testnet_exit_latency_ms`). |
| 17.9 | Only the broker sends automatic orders, and only to the test hosts. The no-trading check allows the order-list endpoint only in the test-network adapter, and planted violations fail | **Met** | The database refuses an automatic buy for a user whose copy is off, and any manual order from the broker's role, and any automatic order from the api's role (integration). Two new planted violations (the order-list endpoint outside the adapter, a production order-list endpoint inside it) each fail the check; the tree passes it (938 files). |
| 17.10 | The switch and the labels carry the test-network banner. axe finds no serious violations, and they work from the keyboard, the switch's confirmation included | **Met** | End to end on the stand-in: the switch in its card under the banner, switched on from the keyboard through its confirmation (Space, Tab, Enter); axe clean before, with the confirmation open, and over the orders with their exits. On the live stack: shown off for the test analyst, with its reason, axe clean. The app’s tests: the switch in both places, its reasons, a 409 and a 422, the labels and the exit lines |

## Your decisions

On 2026-11-22: "Yes, plan it", then three choices (the same orders on the test network, held exits; your practice rules with a second switch; Phase 17 next, before Phase 13), then "Approve as written" for [proposal 004](../proposals/004-automatic-test-network-trading.md) (N1–N9; REQUIREMENTS revision 8), then "Start Phase 17" (you typed "Start Phase 1"; confirmed by button), and "Yes, docs only" for one read of Binance's API documentation on github.com (the order-list endpoints, their errors and events).

## Decisions made while building

1. **The hand-off is an outbox in the decision row.** The broker marks a placed decision `pending` in the same transaction as the practice buy, with the live best ask; the desk takes it up after a nudge, at each reconciliation and after a restart, so a crash cannot lose a buy or make two (ADR 028).
2. **Only Binance rules are copied.** A switch left on after the rules moved to another account copies nothing (found in review, below).
3. **The stop button also switches the copy off**, so a decision the desk has not taken up yet is not sent; it answers once both accounts' automatic orders are cancelled.
4. **A person cannot cancel an exit's half**: the api answers 409 and the page shows "Cancelled only by Stop automatic trading". The proposal names only the stop button and the kill switch for exits.
5. **The exit is placed once the buy has ended**: filled, or with its rest cancelled when its setup ends. A part-filled buy still waiting has no exit until then.
6. **An unanswered buy or exit the venue never had is sent again with the same ids**, 15 s after the first request (past its 10 s receive window), a buy only while its setup is on.
7. **The stand-in's end-to-end run stores the practice trader's decision itself.** CI's replay stack has no Binance market data, so the practice trader cannot decide on Binance pairs there. The hand-off from a live decision is covered by the broker's integration test.

## Found by verification and fixed

| # | Found | Effect | Fix |
|---|---|---|---|
| 1 | The open-order count left out every live target half, so an exit whose stop had ended while its target was still working counted as no order (review of the api) | One order too few against the limit of five | An exit counts once, however many halves are live |
| 2 | A switch left on after the rules moved off Binance would hand every automatic buy to the desk (review of the api) | Each would end "not sent", with an alert | The broker copies only Binance rules |
| 3 | Cancelling one half of an exit by hand would cancel the whole exit at the venue, which the proposal reserves for the stop button and the kill switch (review of the api) | An exit lost by a click | The api refuses it (409) and the page offers no button |
| 4 | A list cancel's answer names each half by `origClientOrderId`; the desk matched on `clientOrderId`, the cancel's own id (review of the stand-in) | The answer moved no half: only the user-data stream or reconciliation did | The desk matches on the half's own id, or the venue's order id |
| 5 | An exit showed "open" while its second half was still being applied (integration test) | A moment's wrong state on the page | Open only once neither half is still on its way |
| 6 | Phase 16's spec lists the notifications "Notify me of automatic trades" makes; the new kind was missing (review of the app) | Phase 16's spec would fail on the live stack | Added to the spec |
| 7 | Phase 15's spec cancels every open order of the test analyst before a test; an exit's half now answers 409 | Phase 15's spec would fail after a Phase 17 run | It leaves exits' halves alone |
| 8 | Two test files of one run shared automatic strategies and decisions: the new automatic-order tests' strategies were switched on, and a Phase 16 test picked another file's decision (the full integration run) | The Phase 16 test failed in the full run only | The new tests' strategies leave automatic practice trading off; the Phase 16 test reads its own strategy's decisions |

"No exit: you cancelled it" was removed from the contracts: nobody can cancel an exit by hand.

## Live

On the local stack (UTC):

- **2026-11-22 10:39–10:44**: `pnpm verify` passes on the final code.
- **10:51–10:59**: every integration suite with coverage, uncached; the broker's again at 11:00, after finding 8. All pass.
- **11:01–11:02**: the stack rebuilt with Phase 17 (`docker compose up --build --wait`, 63 s): migration `0018_auto_testnet` applied at 11:02:10, all 8 services healthy. Your analyst's automatic trading still on (version 6), its new switch off; its test-network key verified, and its connection back at once.
- **11:02–11:13**: every spec on the live stack: **33 passed, 18 skipped by design**, none failed. Skipped: Phase 15's seven and Phase 17's four without the test analyst's API key; Phase 16's five while your automatic trading is on; the two frame-rate measurements. Phase 17's switch test ran: the test analyst's switch shown off, with its reason, axe-clean.
- **11:31:35**: you switched your analyst's copy on, from your browser (`practice_auto.testnet_on`, version 7). Since then your automatic trading has decided two setups, both skipped by your rules, so nothing has been sent to the test network. The broker logged no errors up to 2026-11-24.
- **2026-11-24 17:52–18:01**: a second, local copy of CI’s replay stack beside the live one: its own project, ports and database, with the test network’s stand-in as `testnet-sim`; it contacts no venue. Its first start failed: Docker had emptied its build cache while keeping the cached `fetch` step, so the image’s offline install found no packages (see "Not covered, and limits"). The two images were rebuilt without the layer cache in 90 s. Then every spec: **29 passed, 22 skipped by design**, none failed; Phase 17’s five and Phase 15’s seven passed. The copy was removed afterwards; the live stack kept running throughout.
- **Your accounts**: since the deploy, the only audit event by your three accounts is your own switch above. The tests sign in only as the `e2e-*` accounts.

## Tests and coverage

2,709 automated tests: 1,808 unit, 850 integration and 51 end to end (Phase 15: 2,621). Of the 88 more, 4 came with the fix to the test network's sign-in after Phase 15 was accepted (commit `8db2508`); Phase 17 added 84: 42 unit, 37 integration and 5 end to end.

- `pnpm verify` passes on the final code (2026-11-22, 10:39–10:44 UTC): formatting, lint, typecheck, the dependency rules (611 modules), the no-trading check (938 files, 15 rules; order endpoints in 23 files, all in the test-network adapter, its tests and its stand-in), unit tests with coverage gates, the build (web and desktop bundles) and the artefact scan (42 files, 64 rules).
- The integration suites of all seven packages pass with coverage, run with Turbo's `--force` and `--continue` (10:51–10:59 UTC; the broker's again at 11:00 after finding 8). 850 integration tests: api 616, broker 78, jobs 59, db 50, analyzer 27, ingestor 16, observability 4.
- End to end: every spec on the live stack (2026-11-22, 11:02–11:13 UTC): **33 passed, 18 skipped by design**, none failed. On a local copy of CI’s replay stack with the test network’s stand-in (2026-11-24, 17:55–18:01 UTC): **29 passed**, Phase 15’s seven and Phase 17’s five included, 22 skipped by design (the specs that need the live venues, Phase 16, the measurements), none failed.

As before, the integration figures count only integration tests: each package's integration run also repeats its unit tests.

| Package | Tests (unit + integration; Phase 15 in brackets) | What is new in Phase 17 | Coverage gate | Measured (lines / branches) |
|---|---|---|---|---|
| app | 247 (227) | The switch in both places (its reason when it cannot be on, the confirmation from the keyboard, a 409, a 422), the decision log's test-network column, the orders' labels, exit lines and "No exit", the new alert kind (20) | none yet | 82.8 % / 71.8 % |
| api | 36 + 616 (36 + 603) | The switch's two routes (each reason, the version, the audit, the command), the stop's command to the desk, exits in the order listings, an exit counted once, a cancel of an exit's half refused, the database's policies (13, with 8 access cases) | 70 % | 91.5 % / 78.9 % |
| broker | 44 + 78 (33 + 54) | The checks in order with a property test, the derived ids, an exit's state (8); the stand-in's order lists (11); the desk's automatic orders against the stand-in (11); the hand-off in the practice transaction (1). Since Phase 15 also the sign-in fix (3 + 1) | 70 % | 88.2 % / 72.6 % |
| contracts | 110 (107) | Older orders and decisions read with defaults; every reason has its text; the new alert kind (3) | 90 % | 99.8 % / 93.3 % |
| db | 15 + 50 (11 + 50) | Steps, the price gap, the buy's quantity, the exit's quantity (4) | 70 % | 90.1 % / 71.4 % |
| alerts | 33 (29) | The new source and condition: each step, owner only, once each (4) | 90 % | 98.9 % / 94.5 % |
| analyzer | 8 + 27 (5 + 26) | Turning the desk's messages into alert sources (3), and one end to end through the alert service (1) | 70 % | 91.0 % / 76.6 % |
| jobs, ingestor, observability | unchanged | None | | jobs 92.7 % / 80.4 %; ingestor 92.5 % / 80.9 %; observability 88.3 % / 73.0 % |
| End to end | 51 (46) | `phase17.spec.ts` (5: 17.10; 17.1, 17.2 and 17.7; 17.3; 17.4; 17.6) | | |

## Not covered, and limits

- **The live test network**: the whole chain needs the test analyst's test-network API key, and no other account trading automatically (your analyst's is on). Until then the live stack checks only the switch: shown off, with the reason. Carried forward, like 15.1's live run.
- **Binance's limit on stop orders per pair** (`MAX_NUM_ALGO_ORDERS`, about five on the live exchange; not checked on the test network) is not modelled in the stand-in. A sixth live exit on one pair would be refused and show "No exit". With one automatic trade per pair, it should not arise.
- **No way to cancel a live exit after switching automatic trading off** (rather than stopping it): the stop button shows only while automatic practice trading is on or its practice orders are live. The exit stays on the test network and keeps protecting the trade. A follow-up: show the stop button while automatic test-network orders are live.
- **Docker's build cache, not Phase 17**: the images install their packages offline from a cache that the cached `fetch` step filled. When Docker empties that cache but keeps the step (as here, after two days), every image build fails until one is made without the layer cache. A lasting fix belongs in the Dockerfile, separately.
- **"Order would trigger immediately."** never comes from the stand-in (its price check comes first). The desk handles it as a level that has passed, as for the other two refusals.
