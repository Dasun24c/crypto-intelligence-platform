# Proposal 004 · Automatic trading on the test network

| | |
|---|---|
| Status | **Approved 2026-11-22** ("Approve as written"), with your three answers (N2, N3, N8) and the recommended choice for each other decision, and applied to REQUIREMENTS.md (revision 8) and the Phase 0 documents. Phase 17 was built and accepted on 2026-11-24 ([acceptance report](../phase-17/acceptance-report.md)), with its runs on the live test network (17.1, 17.2) carried forward. |
| Date | 2026-11-22 |
| Changed | [REQUIREMENTS.md](../../REQUIREMENTS.md) (revision 8), the [requirements analysis](../phase-0/01-requirements-analysis.md), the [implementation plan](../phase-0/08-implementation-plan.md), the [architecture](../phase-0/03-architecture.md), the [risk register](../phase-0/04-risks-and-dependencies.md), the [data model](../phase-0/05-data-model.md), the [API contracts](../phase-0/06-api-contracts.md), a note in [ADR 022](../adr/022-automatic-practice-trading.md) and [ADR 027](../adr/027-exchange-test-networks.md), and [proposal 001](001-trading.md)'s rule 2 |
| Decisions | N1–N9, in [§9](#9-decisions-for-you) |

## 1. What you asked for

On 2026-11-22, after Phase 15 was accepted, you asked whether the test network trades automatically. It doesn't: it sends only the orders you place yourself on the test-network page. Revision 7 of the requirements left out "automatic trading on the test network (it stays on practice balances)" and "a stop and target attached to a test-network buy". You then asked for a plan to add it.

You answered three questions with the recommended choice:

- **How (N2):** the test network gets the same orders as your automatic practice trades. Binance's test exchange itself holds each trade's stop and target.
- **Rules (N3):** your automatic practice rules decide. A second switch sends their trades to the test network too.
- **When (N8):** next, as Phase 17, before Phase 13.

## 2. Summary

| | Proposed |
|---|---|
| **What** | For each user who also switches it on, every automatic practice buy is placed on Binance's Spot Test Network too: the same limit buy at the setup's entry. When it fills, the test exchange holds the exit: a stop at the setup's invalidation and a target at target 1, one cancelling the other. The buy is cancelled if the setup expires or fails first. |
| **Money** | Test funds on Binance's test network, worth nothing. The practice account keeps its own automatic trades, as now. No real money. |
| **Who decides** | Your automatic practice rules: patterns, pairs, checklist score, reward for the risk, amount and limits. Nothing new decides. The test network follows the practice trader's decisions. |
| **Control** | Off until you switch it on, and only with a verified test-network key. The test network's limits (100 USDT an order, 5 open orders, 200 USDT of losses a day) and the admin kill switch apply. The stop button stops both. |
| **Visibility** | "Automatic" on every automatic test-network order, linked to its setup. Each practice decision says whether it went to the test network, or why not. Audit and alerts as for practice. |
| **When** | A new **Phase 17**, next, before Phase 13 (N8). Relative size: M. |

**Recommendation:** approve it with the defaults in §9.

## 3. What the platform's data shows so far

- **The test network's prices are close to the live market's right now.** At 07:33 UTC on 2026-11-22, its best bid and ask were within 0.005 % of Binance's live prices on all four pairs. BTCUSDT was 59,201.12 / 59,201.13 against 59,203.98 / 59,203.99 live; ETHUSDT, SOLUSDT and PAXGUSDT matched to the cent. Its top ten levels held about 240,000–1,680,000 USDT on BTCUSDT, 270,000–280,000 on ETHUSDT, 2.0–3.1 million on SOLUSDT and 59,000–127,000 on PAXGUSDT: far more than a 10 USDT order needs.
- This corrects the reason revision 7 gave for leaving setups off the test network ("setups come from live prices, which the test network does not follow"). It is still one reading, not a promise: the test network can drift, and it is reset about once a month. So each automatic buy records the gap between the two prices, and is skipped when the gap is too wide (N5).
- **Automatic trades are rare.** On the four Binance pairs, 196 bullish setups were confirmed between 17 August and 21 November 2026 (the live runs and the deep-history replays, each setup counted once). 15 of them met the default rules (a checklist score of at least 70, and target 1 at least twice the risk): about one a week. Your automatic practice trading has placed nothing since you switched it on at 05:16 UTC today. [Proposal 002](002-automatic-practice-trading.md#3-what-the-platforms-data-shows-so-far) found that most such buys expire before their entry is touched.

So automatic test-network orders will be few. Their value is to run the automatic path against a real exchange's rules: limit buys that may fill in part, exits the exchange holds, cancels when a setup ends, cuts, restarts and resets. These are the things a real-money trader would have to get right, tested with money that is worth nothing.

## 4. How it would work

### 4.1 The switch

The **"Automatic trading (simulated)"** card keeps your rules, as now. A second switch, **"Also on the test network"**, appears on the test-network page and in that card:

- Off until you switch it on, with a confirmation.
- Available when your automatic practice trading uses the Binance account, and your test-network key is verified. The test network has only Binance's pairs.
- It adds nothing to decide: the test network gets a buy only when the practice trader places one.

### 4.2 What it does

1. **When the practice trader places an automatic buy**, the broker also checks the test network, for users with the switch on:
   - the test network lists the pair, and its price is within 1 % of the live market's (N5);
   - the test network's limits allow it: the order's value, the open orders and the day's loss;
   - the kill switch is off, and the free test USDT covers the buy with its fee.
2. **If all hold, it places the same limit buy on the test network**: at the setup's entry, rounded to the test network's price step, for the rule's amount (N4), rounded down to its quantity step. Otherwise it records "not sent" with the reason, in the practice decision log.
3. **It cancels the buy** if the setup expires or is invalidated before the buy fills. If only part has filled, it cancels the rest and protects what was bought.
4. **Once the buy fills, in whole or in part, it places the exit on the test exchange.** The exit is one order of two halves, one cancelling the other (an OCO order):
   - a **stop**: once the test network's price falls to the setup's invalidation, it sells at market;
   - a **target**: a limit sell at target 1.

   The exit sells the quantity bought, less the fee. The test exchange holds it, so it works even while the platform is down.
5. **When the stop or the target fills, the trade is over.** The other half is cancelled by the exchange. If the exchange refuses the exit because its price has already passed the stop or the target, the broker sells at market and records why.

The practice trade and the test-network trade are separate. Each fills on its own market: the practice engine on live trades, the test exchange on its own order book. They may differ in whether they fill, at what price, with what fee, and in parts. The platform shows both and doesn't try to make them equal.

### 4.3 Limits that never block an exit

The test network's limits and the price-gap check apply to buys only. **An exit is never refused by a limit**: it only sells what an automatic buy bought. On the platform's own count, an exit is one open order, not two. Only the kill switch and the stop button cancel exits. When they do, what was bought stays in the test balance, and the page lists the trade as **"No exit"** so you can sell it yourself.

### 4.4 Where it runs

In the broker, where both parts already are: the automatic practice trader (Phase 16) and the test-network desk (Phase 15).

- The practice trader's decisions stay pure and replayable, as now (TRD-11).
- The desk carries out the test-network part. It goes through the same state machine, journal and reconciliation as a manual test-network order, with order lists (the OCO exit) added.
- Nothing else can send an automatic order: setups, alerts, the AI and scheduled jobs still can't. The no-trading check lets the order-list endpoint appear only in the test-network adapter, like the other order endpoints.

### 4.5 What you see

- On the **test-network page**: the switch, **"Automatic"** on automatic orders and their exits, linked to the setup, each trade's exit, and "No exit" when one is missing.
- In the **automatic trading card's decision log**: for each buy, "also sent to the test network", or "not sent" with the reason.
- **Alerts**: new alert kinds for the test network's automatic trades: a buy placed, a buy filled, a stop or target filled, and "not sent". Phase 16's "Notify me of automatic trades" also makes their rules.
- Every screen keeps the test-network banner: "Test network: test funds".

## 5. What stays forbidden

| | Why |
|---|---|
| **Real money** | REQUIREMENTS §10: no real-money trading in the initial release. Proposal 001's stage C conditions would all still apply, and automatic real-money trading would need a proposal of its own. |
| **Production order endpoints** | They stay forbidden everywhere. The broker sends orders only to the fixed list of test hosts (TRD-14). |
| **The AI deciding trades** | Unchanged from proposal 002: the AI may explain a trade, never make one. |
| **Short selling, margin, leverage** | Spot only. Bearish setups are still skipped. |
| **Trading for other users** | Each user's switch trades only their own test-network account. Nobody, admins included, can switch it on for someone else. |
| **A stop and target on a manual test-network buy, and "Practise this setup" there** | Not in this proposal. Manual test-network orders stay as Phase 15 built them. |

## 6. Requirement changes (revision 8)

| Where | Today (revision 7) | Proposed |
|---|---|---|
| §3.1 | "… A person places each manual order; automatic practice orders are placed only for a user who has switched automatic trading on, only on their own practice account, under the rules and limits they set (see 11)." | "… A person places each manual order. Automatic practice orders are placed only for a user who has switched automatic trading on, only on their own practice account, under the rules and limits they set. If that user also switches it on for the test network, the same orders are placed on their own test-network account (see 11)." |
| TRD-05 | "… Automatic practice trading (TRD-09) places orders only under a user's own rules, switched on by them. Setups, alerts, the AI and jobs never place orders." | "… Automatic practice trading (TRD-09) places orders only under a user's own rules, switched on by them, and, if they switch it on, the same orders on their test-network account (TRD-21). Setups, alerts, the AI and jobs never place orders." |
| §11, test-network orders | "Not in revision 7: a stop and target attached to a test-network buy, automatic trading on the test network (it stays on practice balances), and "Practise this setup" there (setups come from live prices, which the test network does not follow)." | A bullet for automatic trading on the test network (TRD-21–TRD-23), and: "Not in revision 8: a stop and target attached to a manual test-network buy, and "Practise this setup" on the test network." |
| New TRD-21 | — | Automatic trading on the test network: a per-user switch, off by default, needing automatic practice trading on the Binance account and a verified key. Each automatic practice buy is also placed there: the same limit buy at the setup's entry, for the rule's amount (N4), unless the price gap is over 1 % or a test-network limit refuses it. Cancelled when the setup ends before it fills. Once filled, a venue-held exit (a stop at the invalidation, a target at target 1, one cancelling the other) for the quantity bought after fees. Limits never refuse an exit; the stop button and the kill switch cancel exits. |
| New TRD-22 | — | Every automatic test-network order is labelled "Automatic", linked to its setup and practice decision, and audited with the rules version and the price gap. Each practice decision records whether it went to the test network, or why not. Its orders, fills and refusals raise alerts. |
| New TRD-23 | — | Cuts and restarts never make a second automatic buy or a second exit, nor lose an exit. After any reconnect or restart, the platform reconciles order lists too, and places an exit that is missing for a filled automatic buy. A venue reset marks automatic trades "reset by the venue". |
| New NFR-18 | — | An automatic test-network buy is sent p95 ≤ 3 s after its setup is confirmed, and its exit p95 ≤ 3 s after the buy's fill is reported. |
| §10 | "Do not implement real-money trading in the initial release." | Unchanged |

Proposal 001's rule 2 would read: "Nothing trades automatically except a user's own automatic practice trading, under their rules (TRD-09), and, if they switch it on, its copy on their test-network account (TRD-21)."

## 7. Phase 17 in the implementation plan

Order of work: 0–8, then 14, then 16, then 9–12, then 15, then **17**, then 13.

| # | Criterion | Covers |
|---|---|---|
| 17.1 | With both switches on, a setup the practice trader buys becomes a test-network limit buy at the setup's entry for the rule's amount, and its decision says so. With the test-network switch off, or no verified key, nothing is sent and the decision says why. End to end on the stand-in, and on the live test network as the test account. | TRD-21, TRD-22 |
| 17.2 | When the buy fills, in whole or in part, the test exchange holds the exit: a stop at the invalidation and a limit sell at target 1, one cancelling the other, for the quantity bought after fees. When one half fills, the other is cancelled and the trade closes. On the stand-in and live. | TRD-21 |
| 17.3 | A buy is cancelled when its setup expires or is invalidated before it fills. A part-filled buy's rest is cancelled, and its exit covers what was bought. | TRD-21 |
| 17.4 | The checks hold: the 1 % price gap, the order value, the open orders and the day's loss for buys; no limit refuses an exit; nothing is sent while the kill switch is on (unit and property tests). | TRD-21 |
| 17.5 | Cuts and restarts at each step (buy sent, buy filled, exit sent): never a second buy or a second exit, and a missing exit for a filled buy is placed (on the stand-in). | TRD-23 |
| 17.6 | The stop button cancels every automatic order on both accounts, exits included, within 5 s. The kill switch cancels them and blocks new ones, and the trades show "No exit". | TRD-21 |
| 17.7 | Every automatic test-network order is labelled "Automatic", linked to its setup, audited with the rules version and the price gap, and alerted. | TRD-22 |
| 17.8 | NFR-18 is measured and met. | NFR-18 |
| 17.9 | Only the broker sends automatic orders, and only to the test hosts. The no-trading check allows the order-list endpoint only in the test-network adapter, and planted violations fail. | TRD-05, TRD-14 |
| 17.10 | The switch and the labels carry the test-network banner. axe finds no serious violations, and they work from the keyboard, the switch's confirmation included. | TRD-17, NFR-10 |

The live parts of 17.1 and 17.2 need the test account's API key, as Phase 15's live run does.

## 8. New risks

| ID | Risk | L | I | Mitigation |
|---|---|---|---|---|
| R43 | The test network's prices drift from the live market's, so its automatic trades fill and exit unlike the setups | M | L | The 1 % gap check; the gap recorded with every buy; results labelled test funds, never presented as performance |
| R44 | A filled automatic buy is left without its exit: the exit refused, lost in a cut, or cancelled by the stop or the kill switch | M | L | The exchange holds the exit; a missing exit is placed again after any reconnect or restart (TRD-23); "No exit" on the page; an alert |
| R45 | Automatic test-network trading is taken as a step toward automatic real money | M | H | Real money stays out (§5); it would need proposal 001's stage C conditions and a proposal of its own |
| R46 | A test-network reset wipes automatic orders and balances mid-trade | H | L | Phase 15's reset handling; such trades marked "reset by the venue"; nothing sent again by itself |

## 9. Decisions for you

All nine were approved on 2026-11-22: N2, N3 and N8 as you had chosen them, the others as recommended.

| # | Decision | Recommendation |
|---|---|---|
| N1 | Add automatic trading on the test network, with the requirement changes in §6 | Yes, with test funds only |
| N2 | The orders | **Chosen 2026-11-22:** the same limit buy at the setup's entry. Once it fills, an exit held by the test exchange: a stop that sells at market at the invalidation and a limit sell at target 1, one cancelling the other. Cancelled if the setup ends before the buy fills |
| N3 | Who decides | **Chosen 2026-11-22:** your automatic practice rules, with a second switch, "Also on the test network" |
| N4 | The amount | The rule's own: a fixed amount (yours is 10 USDT) is spent as is. Risk-based sizing gives the calculator's quantity, capped by the test network's order value limit (100 USDT) |
| N5 | The price-gap check | Skip the test-network buy when its price is more than 1 % from the live market's, and record why |
| N6 | Who can use it | Every role, as test-network trading today, each on their own account, with a verified key; off until they switch it on |
| N7 | The stop button and the kill switch | The stop button stops both and cancels their automatic orders, exits included, within 5 s. The kill switch cancels every test-network order, exits included. Neither sells what was bought, and exits aren't put back by themselves |
| N8 | When | **Chosen 2026-11-22:** a new Phase 17, next, before Phase 13 |
| N9 | Real money | Unchanged: not in the initial release. Automatic real-money trading would be a separate proposal |

## 10. What happens when you approve

1. Done on 2026-11-22: REQUIREMENTS.md is at revision 8 with the changes in §6, the Phase 0 documents listed at the top are updated, ADR 022 and ADR 027 have a note pointing here, and proposal 001's rule 2 is amended.
2. Phase 17 starts when you say "Start Phase 17". It begins with ADR 028 (automatic orders on the test network: the exit order, its reconciliation, the price-gap check), and ends with an acceptance report, like every other phase.
