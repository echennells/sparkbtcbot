# Lightning Interop (BOLT11)

Load for any task involving Lightning Network — creating BOLT11 invoices, paying BOLT11 invoices, fee estimation. Spark wallets are fully BOLT11-compatible, so they interoperate with the entire Lightning Network.

Receiving from Lightning costs **0.15%** (charged via route hints) — though a live 6,500-sat mainnet receive (2026-08-03) was credited in full with no fee taken; treat 0.15% as the worst case, not a guarantee of the charge. Sending to Lightning costs **0.25% + routing fees** (live-measured 0.32% all-in on a 5,000-sat send).

**When the payee is also Spark-backed, a BOLT11 settles Spark-direct: instant and free.** Live-measured: a 10,000-sat invoice from a Spark-backed wallet cost exactly 0 (the 26-sat Lightning estimate was never charged). The payment then completes as a *Spark transfer* — `getLightningSendRequest` has **no record of it**, so a missing send-request is not a failed payment; check the balance delta or transfer list before concluding failure (and never retry-pay on that evidence alone).

**Spark-direct ignores the payment hash**, so `SparkAgent` pays over Lightning whenever the hash has to mean something. The Spark fallback is paid as a plain transfer to its key, and no preimage comes back. A fallback added to someone else's invoice keeps its hash, amount and description (the SDK checks the signature only when the invoice has an `n` tag). Any Spark user can also get a properly signed invoice that carries a hash they choose and their own fallback. So a check that pins the hash, like a merchant checkout's, checks nothing on that route. Pass `expectedPaymentHash` to `payLightningInvoice`/`payAndSettle`: the wrapper refuses an invoice without that hash before anything is sent, and pays over Lightning, where the payment completes only against the hash's preimage. `preferSpark: false` turns Spark-direct off without a binding. `fetchL402` and the merchant helper (`references/merchant-spending.md`) always pay over Lightning; everything else stays Spark-direct. The dry-run preview reports which one applies (`preferSpark`).

## Create Lightning Invoice (Receive)

```javascript
const invoiceRequest = await wallet.createLightningInvoice({
  amountSats: 1000,
  memo: "Payment for AI service",
  expirySeconds: 3600,
});
console.log("BOLT11:", invoiceRequest.invoice.encodedInvoice);
```

Pass `includeSparkAddress: true` to embed a Spark address in the invoice's route hints. Spark-aware payers will then route via Spark (instant, free) instead of Lightning (0.15% + routing).

Mind the expiry divergence: the **raw SDK's default `expirySeconds` is 30 days** (`3600 * 24 * 30`, verified in source through 0.15.0), while the `SparkAgent` wrapper pins 1 hour. An agent calling the raw wallet without `expirySeconds` hands out a month-lived invoice — pass it explicitly, as the example above does.

Lightning receives are **fee-free for the receiver** — the signing operators refuse any fee on a receive preimage swap and release the preimage shares only against a transfer worth at least the invoice you deposited, so the full invoice amount lands. `getLightningReceiveQuote` (SDK ≥0.10) is not a fee *defence*; it is how a **Lightspark partner** holding a partner JWT adds a signed, receiver-consented markup to an invoice (`createLightningInvoice({ ..., quote })`). Without a JWT it returns a feeless manifest and the invoice is identical to an unquoted one, and on SDK 0.12 it throws on MAINNET unless the wallet was initialized with `sspClientOptions: { schemaEndpoint: MANIFEST_SCHEMA_ENDPOINT }`. Don't call it by default. If a user wires in a partner JWT, the agent's signature on the quote is the only consent in the flow (the payer never sees the fee — a NET-basis quote just issues a larger invoice), so never sign a quote whose `manifest.fees` is non-empty unless the user explicitly opted into that fee.

## Pay Lightning Invoice (Send)

A BOLT11 is **time-bounded** — it carries an expiry (default 3600s from creation; often shorter). **Paying an expired invoice through the raw SDK doesn't just fail: it locks the amount.** On hosted REGTEST (2026-10-26) the SDK moved 303 sats into a Lightning transfer to the SSP, then the SSP refused the send (`RequestLightningSend failed`), and the transfer sat at `TRANSFER_STATUS_SENDER_KEY_TWEAK_PENDING` with an expiry 16 days out and no call to cancel it: the sats were neither spent nor available (`getBalance().lockedSats` shows them). The SSP returned both transfers this produced (`TRANSFER_STATUS_RETURNED`) about an hour later, 66 minutes for the deliberate repro; that is REGTEST only, mainnet is untested. Spark documents the lock ([Check expiry before paying](https://docs.spark.money/wallets/withdraw-to-lightning#check-expiry-before-paying)) and says the 16-day expiry "is not a guaranteed refund time", so don't promise a user when the sats come back. So check the expiry before every raw `payLightningInvoice`, as the snippets here do. `SparkAgent.payLightningInvoice` (and so `payAndSettle`, `fetchL402` and the merchant helpers) refuses an invoice that has expired or has under 30 seconds left, before any SDK call, with code `INVOICE_EXPIRED`: ask the payee for a new invoice; nothing was sent. **Except after an earlier attempt:** if the dedup store holds an attempt to pay that same invoice (a retry after an unclear outcome), the refusal is a `PAYMENT_COMMITTED` with `reason: "INVOICE_EXPIRED_AFTER_ATTEMPT"`, because that attempt may have paid, and paying the payee's new invoice would be a second payment. Check `agent.getTransfers()` first. The other hazard is a flow that spends time or money *before* the pay call (the L1 on-ramp below, a confirm-with-the-user pause, a queued job): the invoice can lapse in that gap. Cheap insurance — decode the remaining life and refuse early rather than after you've committed:

```javascript
import { invoiceSecondsRemaining, invoiceIsExpired } from "sparkbtcbot-skill";
if (invoiceIsExpired(bolt11)) throw new Error("invoice already expired — ask for a fresh one");
// or, when a delay is coming, gate on a buffer: invoiceSecondsRemaining(bolt11) < BUFFER
```

### Estimate Fee First

```javascript
const fee = await wallet.getLightningSendFeeEstimate({
  encodedInvoice: "lnbc...",
});
console.log("Estimated fee:", fee, "sats");
```

For zero-amount invoices, also pass `amountSats`.

### Pay

> **⚠️ Raw wallet and `SparkAgent` wrapper take DIFFERENT argument shapes — they are NOT interchangeable.**
>
> ```javascript
> await wallet.payLightningInvoice({ invoice: "lnbc...", maxFeeSats: 30 }); // raw SDK: ONE object, invoice is a KEY
> await agent.payLightningInvoice("lnbc...", { maxFeeSats: 30 });           // wrapper: bare BOLT11 string + options
> ```
>
> A bare string at the **raw** layer crashes with the opaque `Cannot read properties of undefined (reading 'toLowerCase')` — the SDK destructures its argument with no validation (verified through 0.12.0), so the string becomes `invoice: undefined` and dies on the first line. **If you see that exact error from `payLightningInvoice`, this mis-shape is the cause.** It throws before any payment request leaves the process, so the invoice is **unpaid** — re-calling with the correct shape is safe and is not a double-pay risk. The reverse mix-up (`agent.payLightningInvoice({ invoice })`) fails loud: the wrapper throws a `TypeError` naming both shapes.

```javascript
// Raw SDK: check the expiry first, every time (Spark's docs say the same).
const secondsLeft = invoiceSecondsRemaining(bolt11); // from "sparkbtcbot-skill"
if (secondsLeft !== null && secondsLeft < 30) throw new Error("invoice expired or about to: ask for a new one");
const result = await wallet.payLightningInvoice({
  invoice: "lnbc...",
  maxFeeSats: 30,     // size to the payment — Spark→Lightning is ~0.25% PLUS a
                      // flat component (a live 4,464-sat send estimated 25 sats),
                      // so a flat 10 rejects mid-size sends and a pure 0.5% can
                      // too. Rule of thumb: max(25, ceil(amountSats * 0.005)),
                      // or better, estimate first and cap at estimate + headroom.
  preferSpark: true,  // route via Spark when invoice has embedded Spark address;
                      // never when you check the payment hash or need the
                      // preimage: Spark-direct ignores both (top of this file)
});
```

**Zero-amount (amountless) invoices:** the raw call above takes `amountSatsToSend` — NOT `amountSats` — and the SDK enforces it both ways: it throws `"must specify amountSatsToSend"` for a zero-amount invoice without it, and throws `"can only specify amountSatsToSend"` if you pass it for an invoice that already carries an amount. (Note the estimate call above uses a *different* name, `amountSats`.) The `SparkAgent` wrapper takes `amountSats` in both cases and forwards `amountSatsToSend` only when the invoice is amountless.

The `SparkAgent` wrapper sizes `maxFeeSats` automatically (`lib/fee-guards.js` → `lightningFeeCap`) and, on a dry run, reports `withinCap` / `capReason` so an over-cap send is previewed rather than failing opaquely.

### Polling for Async Completion

If `payLightningInvoice` returns immediately with `status === "LIGHTNING_PAYMENT_INITIATED"` and no preimage, poll:

```javascript
let preimage = result.paymentPreimage;
if (!preimage && result.id) {
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const status = await wallet.getLightningSendRequest(result.id);
    if (status?.paymentPreimage) { preimage = status.paymentPreimage; break; }
    // The payee wasn't paid, but the sats stay locked until the SSP returns
    // them (USER_SWAP_RETURNED): check the balance before paying again.
    if (status?.status === "LIGHTNING_PAYMENT_FAILED") throw new Error("Payment failed: the sats may still be locked");
  }
}
```

### Retry Dedup: `transferId` (SDK ≥0.10)

The raw call accepts an optional `transferId` (the SDK's exported `UUID` type — mint with `generateTransferId()`, re-hydrate a stored string with `UUID.parse(str)`; a plain string throws `Transfer ID must be a UUID`). It is the payment's dedup identity across **every** rail — Spark fallback transfer, preimage swap, SSP admission — so re-calling `payLightningInvoice` with the *same* `transferId` cannot produce a second payment. It replaced `idempotencyKey` in 0.10.0, and that replacement was itself a bug fix: `idempotencyKey` only ever deduplicated the preimage-swap RPC and was ignored entirely on the Spark-fallback path. **Code still passing `idempotencyKey` gets NO dedup and no error** — the SDK destructures unknown keys away silently (the same silent-drop class as `dryRun` on raw sends).

**The `SparkAgent` wrapper makes this automatic and durable.** Before its first pay attempt for an invoice it mints a `transferId` and persists it — one file per invoice, keyed by payment hash, at `~/.spark/ln-dedup/` (`SPARK_LN_DEDUP_PATH` to relocate; `SPARK_LN_DEDUP=off` to opt out) — written **write-ahead**, so any later `agent.payLightningInvoice`/`payAndSettle` of the *same* invoice reuses the same ID: after a timeout, after a crash, from a restarted process, even from two processes racing (the store publishes via kernel-atomic exclusive link, so racers converge on one ID). The store fails closed — an unreadable entry refuses to pay rather than minting a fresh ID for an invoice that may already have a payment in flight; that entry file is deleted only when the user asks in their own message, and only once `getTransfers()` shows no attempt pending. You can also pass `agent.payLightningInvoice(bolt11, { transferId })` (a UUID *string* here — the wrapper parses) to manage the identity yourself; one that disagrees with the recorded ID is refused.

**When the user's limits say to ask first**, the call throws `APPROVAL_REQUIRED` with the question. After the user's yes, the same call pays under one id, with the amount and fee ceiling the user saw, and waits up to a minute for the proof. Making the same call again is always safe: it finishes a payment in doubt, or returns the paid one (`alreadySent: true`). `PAYMENT_RETURNING` means it failed and its sats are on their way back: get a fresh invoice and pass `retryOf: err.holdId`, which asks.

This does not soften the retry doctrine above — after a timeout, still check `getLightningSendRequest` (and the balance/transfer list for Spark-direct settles) *first*, and never hammer a hold invoice that is legitimately pending. What changes is the failure cost when a retry **is** warranted: through the wrapper it cannot double-pay while the store is intact. The residual hazard is exactly a missing store — deleted state, a different machine, or `SPARK_LN_DEDUP=off` — where a retry is the old gamble again.

**What a deduped retry RETURNS differs by rail** (live-validated on mainnet, 2026-08-31 — one debit in both cases):

- **Lightning rail: a clean replay.** The retry returns the original result — same `id`, same `paymentPreimage`, `TRANSFER_COMPLETED`. It reads as an ordinary success, because it is one: the original payment's proof, handed back.
- **Spark-fallback rail: it THROWS.** Raw SDK callers see `ALREADY_EXISTS: transfer <id> cannot be matched to this request; query it by id before sending again` (earlier wording: `rpc error: code = AlreadyExists … transfer already exists … duplicate key value violates unique constraint "transfers_pkey"`). **On a retry under the recorded id this error means the payment already happened** — the operators refused a second transfer under the same `transferId` — it does NOT mean the payment failed. (Under spark-sdk 0.16 the same text can also come back on a send the SDK found rolled back; the wrapper then follows the SDK's verdict, `SPARK_REFUSED`, and drops the id.) **Through the `SparkAgent` wrapper this is now translated**: when the store proves the id was reused, the wrapper throws a domain error with `code: "PAYMENT_ALREADY_SETTLED"` that says all of this in the message. From spark-sdk 0.16 the SDK settles this itself and throws `SparkTransferIdInUseError`, carrying the committed transfer; the wrapper reads either form, and `err.transfer` then summarizes that transfer. Either way: confirm via the balance delta or transfer list (a Spark-direct settle leaves no send-request record — see the top of this file), and treat the invoice as paid.

**The rule on `AlreadyExists` / `PAYMENT_ALREADY_SETTLED`: the payment is SETTLED — do not retry on any rail, by any path.** To confirm it, find the transfer whose `id` is `err.transferId` in `agent.getTransfers()`: the operators refused that id as a duplicate transfer key, so it is the payment's own id (a transfer record carries no invoice to match on). The dangerous move isn't re-calling the wrapper (the store blocks that); it's the workaround an agent reaches for after misreading the error as failure: **asking the payee for a fresh invoice** (a new payment hash means a new dedup entry — the store cannot connect it to the payment that already settled, so paying it is a genuine second payment), or dropping to the raw SDK (which bypasses the store entirely). Both convert a successfully-deduped retry into the exact double-pay the dedup just prevented.

**An unknown Lightning outcome (spark-sdk 0.17).** When Spark's Lightning service (the SSP) gives no answer that shows what it did with a payment after the operators took its sats, the SDK throws `SparkSendOutcomeUnknownError` with the swap's transfer id, where it used to fail outright. The wrapper throws `PAYMENT_COMMITTED` with `err.transferId` (the dedup id). The invoice may have been paid, and the SDK keeps no hold for a Lightning send, so only the agent stops a second payment. `agent.resolveSendOutcome(err.transferId)`: `committed` once the SSP has claimed the sats (it does so only after paying the invoice), `notSent` once they came back, `unknown` while the payment is in flight: keep waiting, never a new invoice or a new id, and don't promise the user a time it will settle.

**A retry of the same invoice settles the earlier attempt first.** When an earlier attempt at this invoice is on record (the dedup store's id, or the `transferId` you pass with `SPARK_LN_DEDUP=off`), the wrapper settles it before anything else, ahead of the expiry, fee and budget checks, which don't apply to a payment already made:
1. `resolveSendOutcome(id)`. `notSent` means it didn't go through and its sats came back: the id is dropped and the same call pays anew under a new one (with `SPARK_LN_DEDUP=off`, `LIGHTNING_PAYMENT_FAILED` with `fundsReturned: true`: call again without that `transferId`).
2. Otherwise, a held Lightning payment is resumed (`wallet.resumeLightningSend`, 0.17): no new leaves, no new swap, so it can't fail on balance and can't pay twice, and it answers even after the invoice expired. The result is that payment's request, marked `resumed: true`; read its `status`, or use `payAndSettle`. A resumed payment that failed is `LIGHTNING_PAYMENT_FAILED`, with its dead id dropped.
3. When the operators hold no Lightning swap under the id (the earlier attempt went over Spark), the retry pays as before under the same id.

An amountless invoice resumes with the amount of its earlier attempt (the store records it): pass that same `amountSats`, or the retry is `AMOUNT_MISMATCH`, nothing sent. A held swap the resume can't take (it holds more in fees than this call's `maxFeeSats`) is `PAYMENT_COMMITTED` with `reason: "EARLIER_SEND_UNRESOLVED"`, naming the fee. Under the dedup id (the default), a refusal by the SSP also comes back as unknown, and stays so until the swap comes back; only with `SPARK_LN_DEDUP=off` and no `transferId` is it `PAYMENT_COMMITTED` with `reason: "LIGHTNING_SEND_REFUSED"`: almost certainly not paid, but its sats stay held until `resolveSendOutcome` says `notSent`. The Spark invoice inside a Lightning invoice, paid by this wallet under another transfer, isn't this invoice paid: `INVOICE_INVALID` with `reason: "EMBEDDED_SPARK_INVOICE_PAID"` and `err.transfer`.

**An unknown Spark-fallback outcome (spark-sdk 0.16).** When the Spark-direct transfer's outcome can't be established, the SDK throws `SparkSendOutcomeUnknownError` and the wrapper throws `PAYMENT_COMMITTED` with `err.transferId` (the dedup store's id for this invoice). `agent.resolveSendOutcome(err.transferId)` answers it: `committed` (paid), `notSent` (it won't complete), `unknown`. Retrying the same invoice reuses that id, so it can't pay twice; for about two minutes after the failure the SDK still holds the send and the retry comes back unknown again. After a restart, a Lightning retry under an id whose Spark send was unknown fails as a plain `Failed to initiate preimage swap`: still unknown, never a reason to pay a new invoice. When the SDK shows the send rolled back (`notSent`), the wrapper drops the recorded id, since the operators keep it, and the next attempt mints a new one. A refused embedded Spark invoice (`Invoice expired`, `Sender public key mismatch`, …) is `INVOICE_INVALID`: pay it over Lightning with `{ preferSpark: false }`. On a retry under the recorded id it is `PAYMENT_COMMITTED` instead (`reason: "EARLIER_SEND_UNRESOLVED"`): the earlier attempt may have paid, so `resolveSendOutcome(err.transferId)` comes first, and no new invoice.

**The Spark invoice inside is already paid.** The operators refuse it, and the wrapper asks them which transfer paid it. This wallet's → `PAYMENT_ALREADY_SETTLED` with that transfer. Another wallet's → `INVOICE_INVALID` with `reason: "EMBEDDED_SPARK_INVOICE_PAID"`, nothing sent: that says nothing about the Lightning invoice itself (anyone can embed a Spark invoice someone already paid), so ask the payee; if they want it paid, `{ preferSpark: false }` pays its Lightning payment hash. Who paid it unreadable → `PAYMENT_COMMITTED` with the same reason.

**A different `AlreadyExists` is NOT settlement: `preimage request already exists`.** The operators refuse a second live Lightning payment of one payment hash before they create any transfer, so nothing new was sent, but an earlier payment of this invoice is still open: its sats are locked to the SSP, or already paid out. Through the wrapper it is `PAYMENT_COMMITTED` with `reason: "EARLIER_ATTEMPT_OPEN"` (the spend is not counted again). Check `getBalance().lockedSats` and `getTransfers()`, and don't pay this invoice or another for the same thing until the earlier payment has resolved.

**Wrapper hardening from the 2026-08-31 security review** (Trail of Bits differential + sharp-edges skills, run against these changes):

- **Successful pays carry a `dedupReused` flag.** `false` = a fresh debit; `true` = this "success" is the *original* payment's result replayed under the recorded id — no new money moved. Check it before telling a user "paid again."
- **`payAndSettle` verifies the proof**: `sha256(preimage)` must equal the invoice's payment hash, or it refuses to report settled. A non-matching preimage is the signature of a `transferId` wrongly shared with a *different* payment (the SDK then replays that payment's result as this one's "success" while this invoice was never paid). Corollary: **never reuse one `transferId` across invoices** — it is not a Stripe-style idempotency key for "the operation"; it is one payment's identity. The store refuses an `explicitId` already recorded for another invoice.
- **A TERMINAL payment failure resets the entry** (`payAndSettle` deletes it on a status that proves the payee wasn't paid: `LIGHTNING_PAYMENT_FAILED`, `USER_TRANSFER_VALIDATION_FAILED` and the swap-return statuses, and throws `LIGHTNING_PAYMENT_FAILED` with `status`, `sendId`, `invoiceHash` and `fundsReturned`). The payee wasn't paid, but only `USER_SWAP_RETURNED` says the sats are back (`fundsReturned: true`, `retryable: "yes"`). In the other statuses a Lightning send's sats can still be locked to the SSP (`fundsReturned: false`, `retryable: "check-first"`), so before paying again check `getBalance()` until `lockedSats` no longer holds them and `sats` has risen by about that much. Judge by the balance, not the status: the SSP can leave a refunded send at `LIGHTNING_PAYMENT_FAILED`, so waiting for `USER_SWAP_RETURNED` can wait forever. A legitimate re-pay of the still-valid invoice then mints fresh instead of replaying the failure forever, and one made while the sats are still locked is refused by the operators (`EARLIER_ATTEMPT_OPEN`, above), so it can't pay twice. Not on `PREIMAGE_PROVIDING_FAILED` or `TRANSFER_FAILED`: those come after the Lightning payment succeeded, so the entry stays and `payAndSettle` throws `PAYMENT_COMMITTED`.
- **Store entries expire** at the invoice's expiry **+ 24h** (7 days + 24h when the expiry is unreadable) and are then pruned — generous because the SDK does not refuse an expired BOLT11 client-side and a hold-invoice HTLC can pend past expiry. After pruning, "while the store is intact" no longer covers that invoice.
- **The cross-process guarantee needs the same store**: two processes converge on one id only when they resolve the same directory — same `$HOME`/`SPARK_LN_DEDUP_PATH` and the same volume. Containers, `sudo`, or per-user services that see different homes are effectively different machines.
- **`UUID` must be the SDK's own export.** The raw call checks `instanceof` — a `UUID` from a self-installed `uuidv7` package is a different class and throws `Transfer ID must be a UUID` even for a perfectly valid id. Import `UUID` and `generateTransferId` from `@buildonspark/spark-sdk`, nowhere else.

## Lightning → L1 Off-Ramp (via Spark)

Load this pattern when someone holding sats on Lightning wants them on-chain. With third-party submarine-swap services unreliable (Boltz disabled all swaps indefinitely in August 2026), Spark itself is a Lightning→L1 bridge: **receive over Lightning into Spark, then cooperative-exit to L1.**

> **Who actually moves the funds — say this plainly, don't overclaim.** This is **not** a trustless atomic swap. The **SSP** (the Spark Service Provider / Signing Operators — currently Lightspark and Flashnet) is the party that credits your deposit and co-signs your cooperative exit. You rely on them for the cooperative path: they can **delay or censor** a transfer, but they **cannot steal** — your fallback is **unilateral exit** (which needs the locally-backed-up leaf material; see `references/unilateral-exit.md`). So "no external swap provider" means there's no third-party swap *service* that can go down mid-route (the Boltz failure mode) — it does **not** mean "no trusted party." Spark's trust model is **1-of-n honest operators**, not trustlessness (`references/architecture.md`). Don't tell a user this route is trustless or has "no third party"; tell them it depends on the Spark operators, whom they don't have to trust *not to steal* (exit protects that) but do depend on for cooperative speed and liveness.

Route and costs (two legs):

1. **Lightning → Spark**: pay a Spark-created BOLT11 from any Lightning wallet. Fee: 0.15% worst case (see above).
2. **Spark → L1**: cooperative exit. Fee: flat, amount-independent — see `references/wallet.md` for the fee structure, the quote-first pattern, and the `feeQuoteId` binding. Live 2026-08 quotes: ~2,000–2,700 sats at MEDIUM, deducted from the amount.

Worked example at 100,000 sats: ~150 + ~2,430 ≈ **2.6% total**; at 1M sats ≈ **0.4%**. The flat exit fee makes this route uneconomical below ~25,000 sats and cheap at size — batch small amounts before bridging. Use the `SparkAgent` wrapper for both legs (`createLightningInvoice`, then `withdraw` with its built-in quote vetting, allowlist, and spend-budget gates).

## L1 → Lightning On-Ramp (via Spark)

The reverse direction — on-chain sats becoming Lightning spending power without opening a channel (the other job swap services used to do). **This is also the flow for the very common case "the Spark wallet is empty; fund it from L1, then pay."** Whenever you're about to tell a user how much on-chain BTC to send in order to cover a downstream payment, you are in this section — size the deposit with `estimateOnrampDeposit` (below), not "invoice + fee".

**This is FUNDING, not a swap — and it is the wrong tool for paying a specific time-bounded invoice from cold L1.** The on-ramp waits ~3 confirmations, which is a *variable* 10–90+ minutes (block times are random). The BOLT11 you mean to pay is a **depreciating asset**: its expiry clock started when it was created, before you ever send the deposit. Most invoices default to a 1-hour expiry and interactive/POS ones are often 10 minutes or less — so the common outcome of "pay this invoice from on-chain via Spark" is: you send L1, wait for confirmations, and **the invoice expires mid-flow, leaving you with miner fees spent and sats stranded in Spark against a dead invoice.**

**So the FIRST step is a precheck, before you hand out any deposit address:**

```javascript
import { invoiceSecondsRemaining } from "sparkbtcbot-skill";

const remaining = invoiceSecondsRemaining(bolt11); // seconds; null if undecodable
// Refuse (or loudly warn) if the invoice can't survive a worst-case confirmation
// window. 3 L1 confirmations can take well over an hour; require a real buffer.
const SAFE_BUFFER_SECONDS = 2 * 60 * 60; // 2h — 3 confs + claim + slack
if (remaining == null || remaining < SAFE_BUFFER_SECONDS) {
  throw new Error(
    `Invoice expires in ${remaining == null ? "unknown time" : Math.round(remaining / 60) + " min"} — ` +
    `too soon to fund via the L1 on-ramp (3 confirmations can take 60+ min). ` +
    `Ask for an invoice with a longer expiry, or fund Spark from L1 FIRST and pay once the balance lands.`,
  );
}
```

**How much to deposit — sum BOTH fee legs, never just one.** The flow crosses two fee boundaries, so "deposit = invoice + Lightning fee" *under-funds every time*: the SSP takes a **claim spread** when the deposit is credited, so what lands on Spark is `deposit − spread`, not `deposit`. A 5,000-sat invoice is NOT funded by a 5,019-sat deposit — after a ~300-sat spread only ~4,719 credits, and the payment fails with the on-chain fee already spent. And the spread isn't knowable until 3 confirmations, so there is no exact figure to quote up front. Deposit with a buffer, then pay from what actually credited:

```javascript
import { estimateOnrampDeposit } from "sparkbtcbot-skill";

const lnFee = /* agent.estimateLightningFee(bolt11) result in sats */;
const { depositSats } = estimateOnrampDeposit({
  invoiceSats: 5000,
  lightningFeeSats: lnFee,      // the Spark→Lightning leg (defaults to the amount cap if omitted)
  // claimSpreadBufferSats defaults to max(500, 5% of target) — the SSP claim
  // leg is percentage-shaped, so a flat buffer under-covers large deposits.
  slackSats: 200,              // headroom for feerate drift in the spread
});
// Tell the user "send AT LEAST depositSats" — never a single exact number that
// omits a leg. Then, after the claim, verify the REAL credited amount —
// `quote.creditAmountSats` (what the SSP credited; NOT `deposit − creditAmountSats`,
// which is the spread) — covers invoice + Lightning fee before paying. If a fee
// spike ate the buffer, ask for a top-up rather than attempting a short pay.
```

Only if the invoice comfortably outlasts the window do the two legs:

1. **L1 → Spark**: send **at least `depositSats`** (above) to `getStaticDepositAddress()` — note this is an **L1 `bc1p…`/`bcrt1p…` address, on-chain, NOT a Spark `sp1…` address**. Wait **3 confirmations** (the SSP refuses to quote before then).
   - **To check whether the deposit has arrived, call `agent.listPendingDeposits()` — NOT `getBalance()`.** `getBalance()` reflects only *claimed* Spark balance, so it returns `0` for a deposit that confirmed an hour ago but isn't claimed yet — the classic "did it arrive?" → wrongly "no". `listPendingDeposits()` returns the confirmed-but-unclaimed UTXOs as `{ address, txid, vout }`; an empty array means nothing has landed yet (keep waiting), and each entry feeds straight into the claim. (It reads `queryStaticDepositAddresses()` + `getUtxosForDepositAddress(…, excludeClaimed=true)` under the hood; those give no amount, so dry-run a claim to learn the credited value.)
   - Then **claim** with a fee ceiling — `agent.claimDeposit({ txid, vout, dryRun })` previews the quoted credit, and the claim enforces a size-aware ceiling (the lower of `maxFeePct`, default 10%, of the quoted credit and 25,000 sats; `maxFeeSats` overrides). Costs: your miner fee plus the SSP claim spread (live-measured 297 sats on a 10,350-sat deposit; quote honored exactly). The credit is **asynchronous** (~30s after the claim returns).
2. **Spark → Lightning**: confirm the **actual credited balance** covers `invoiceSats + Lightning fee` (it will if the deposit had margin; if a fee spike ate the buffer, ask for a top-up rather than a failed pay), then pay via `agent.payLightningInvoice` (0.25% + routing worst case; free if the payee is Spark-backed). Re-check `invoiceIsExpired(bolt11)` right before paying — the clock kept running through leg 1.

**The sustainable pattern is "fund the Spark wallet from L1 once, then pay invoices instantly from the balance"** — the two-step nature is correct there, and the balance sitting in Spark has no clock. Reserve one-shot "pay this invoice starting from on-chain" for invoices with generous (multi-hour) expiries; for genuinely time-critical invoices from cold L1, a submarine swap that fronts the Lightning payment is the right tool, not this. Tell the user up front: the on-ramp is slower than it looks, the claim spread is only knowable at quote time, and the invoice must outlive the confirmation wait.

## Receive on REGTEST

REGTEST Lightning invoices have prefix `lnbcrt` (instead of `lnbc` for mainnet, `lntb` for testnet). The funded REGTEST test wallet can pay these via Spark's hosted REGTEST.
