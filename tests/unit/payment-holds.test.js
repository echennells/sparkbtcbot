// lib/payment-holds.js: one yes, at most one payment. The sender, the clock
// and the history are fakes (tests/helpers/fake-spark.js), and payments are
// counted at the receiver. "row N" is the transition table of the design.
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBech32mTokenIdentifier } from "@buildonspark/spark-sdk";
import { intentHash } from "../../lib/payment-holds.js";
import { buildIntent } from "../../lib/payment-intent.js";
import { PaymentCommittedError } from "../../lib/payment-outcome.js";
import { A, ANA, B, DAY, HOUR, Killed, MIN, fakeSpark, invoice, lowBalance, sdkError } from "../helpers/fake-spark.js";

const token = (byte) => encodeBech32mTokenIdentifier({ tokenIdentifier: new Uint8Array(32).fill(byte), network: "MAINNET" });
const T7 = token(7);
const T8 = token(8);
const L1 = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const SI = ["spark1pqqqqsyqcyq5rqwzqf", "spark1pqqqqsyqcyq5rqwzqg", "spark1pqqqqsyqcyq5rqwzqh", "spark1pqqqqsyqcyq5rqwzqj"];
const to = { kind: "spark", id: ANA };
const SITE = "https://api.example.com";

let w, holds, dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "holds-"));
  w = fakeSpark(dir);
  holds = w.start();
});

// What a rule asking for a yes looks like to pay(), or none asking.
const askGate = (max = { feeSats: "0" }, more = {}) => () => ({ max, reasons: ["above_limit"], context: { limits: { askAboveSats: 1000, tokens: { [T7]: { askAbove: "1" } } } }, ...more });
const freeGate = (max = { feeSats: "0" }, more = {}) => () => ({ max, ...more });
const refuse = () => { throw Object.assign(new Error("refused"), { code: "LIMIT_DENIED" }); };

const base = { network: "MAINNET", payer: A };
const drafts = {
  transfer: { ...base, op: "spark_transfer", legs: [{ asset: "sats", amount: 5000, to }] },
  token: { ...base, op: "token_transfer", legs: [{ asset: T7, amount: 5, to }] },
  withdraw: { ...base, op: "l1_withdraw", legs: [{ asset: "sats", amount: 50_000, to: { kind: "l1", id: L1 } }], rail: { speed: "MEDIUM", feeFrom: "amount" } },
};
const lightning = (inv, amount = 2000, over = {}) => {
  w.preimages.set(inv.paymentHash, inv.preimage);
  return { ...base, op: "lightning_pay", legs: [{ asset: "sats", amount, invoice: inv.bolt11 }], rail: { route: "lightning" }, ...over };
};
const fulfil = (...legs) => ({ ...base, op: "fulfill_spark_invoice", legs: legs.map(([i, asset = "sats"]) => ({ asset, amount: 30 + i, to, invoice: SI[i] })) });
const feeOf = (draft) => (["l1_withdraw", "lightning_pay"].includes(draft.op) ? { feeSats: "250" } : { feeSats: "0" });

const call = (draft, over = {}) => holds.pay({ draft, gate: askGate(feeOf(draft)), rail: w.rail, ...over });
const free = (draft, over = {}) => call(draft, { gate: freeGate(feeOf(draft)), ...over });
const caught = async (promise) => {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
};
const codeOf = async (promise) => (await caught(promise)).code;
const yes = (id) => holds.approve(id, { userSaid: "yes, send it" });
/** Ask, and record the user's yes. */
const approved = async (draft, over) => {
  const { code, holdId } = await caught(call(draft, over));
  expect(code).toBe("APPROVAL_REQUIRED");
  await yes(holdId);
  return holdId;
};
const state = async (id) => (await holds.get(id)).state;

describe("asking and answering (rows 1-5)", () => {
  it("asks, sends once after the yes, and gives the same result again", async () => {
    const err = await caught(call(drafts.transfer, { claims: { payeeName: "Ana `x`", serviceUrl: `${SITE}/a?key=secret` } }));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", retryable: "no", reasons: ["above_limit"], expiresAt: w.now + DAY });
    expect(err.question).toMatch(/^Send 5,000 sats .*above 1,000 sats\.$/);
    expect(JSON.stringify(err)).not.toMatch(/userSaid|confirmCode/);
    expect(w.received).toEqual([]);

    expect(await yes(err.holdId)).toMatchObject({ state: "approved", userSaid: "yes, send it", approvedUntil: w.now + HOUR, claims: { payeeName: "Ana x", serviceUrl: `${SITE}/a` } });
    expect(await call(drafts.transfer)).toMatchObject({ alreadySent: false, holdId: err.holdId });
    expect(await call(drafts.transfer)).toMatchObject({ alreadySent: true, holdId: err.holdId });
    expect(w.received).toHaveLength(1);
  });

  it("a loop without a yes sends nothing and keeps one hold, whose time is renewed", async () => {
    const first = await caught(call(drafts.transfer));
    w.tick(HOUR);
    for (let i = 0; i < 5; i++) expect(await caught(call(drafts.transfer))).toMatchObject({ holdId: first.holdId, expiresAt: w.now + DAY });
    expect(await holds.list()).toHaveLength(1);
    expect(w.sends).toEqual([]);
  });

  it("a file is 0600, holds no query string, and each kind of payment yields one", async () => {
    for (const d of [drafts.transfer, drafts.token, drafts.withdraw, lightning(invoice("a")), fulfil([0])]) await caught(call(d));
    const files = (await readdir(holds.dir)).filter((n) => n.endsWith(".json"));
    expect(files).toHaveLength(5);
    for (const f of files) expect((await stat(join(holds.dir, f))).mode & 0o777).toBe(0o600);
  });

  it("no: refused for ten minutes, may be revived for a day, then asks afresh (row 3)", async () => {
    const { holdId } = await caught(call(drafts.transfer));
    await holds.decline(holdId);
    expect(await caught(call(drafts.transfer))).toMatchObject({ code: "APPROVAL_DECLINED", holdId });
    await yes(holdId); // changed their mind (row 2)
    expect(await state(holdId)).toBe("approved");
    await holds.decline(holdId); // and back, before anything was sent
    w.tick(11 * MIN);
    const next = await caught(call(drafts.transfer));
    expect(next.code).toBe("APPROVAL_REQUIRED");
    expect(next.holdId).not.toBe(holdId);
    expect(await codeOf(yes(holdId))).toBe("APPROVAL_SUPERSEDED"); // there is a newer question
    expect(w.sends).toEqual([]);
  });

  it("a yes needs the user's words, a hold, and one that is still open", async () => {
    const { holdId } = await caught(call(drafts.transfer));
    expect(await codeOf(holds.approve(holdId, { userSaid: " " }))).toBe("BAD_INPUT");
    expect(await codeOf(holds.approve(holdId))).toBe("BAD_INPUT");
    expect(await codeOf(yes("h_0000000000000000"))).toBe("BAD_INPUT");
    w.tick(DAY);
    expect(await holds.get(holdId)).toMatchObject({ state: "closed", why: "expired" });
    expect(await codeOf(yes(holdId))).toBe("BAD_INPUT");
  });

  it("a yes runs out after an hour, or with the invoice", async () => {
    const id = await approved(drafts.transfer);
    w.tick(HOUR);
    const again = await caught(call(drafts.transfer));
    expect(again.code).toBe("APPROVAL_REQUIRED");
    expect(again.holdId).not.toBe(id);
    const inv = invoice("short", { at: w.now });
    const { holdId, expiresAt } = await caught(call(lightning(inv)));
    const hold = await holds.get(holdId);
    expect(expiresAt).toBe(Math.min(w.now + DAY, hold.intent.rail.expiresAt));
  });

  it("a higher price replaces the question; the old one can't be approved (row 4)", async () => {
    const id = await approved(drafts.withdraw);
    const dear = await caught(call(drafts.withdraw, { gate: askGate({ feeSats: "9000" }) }));
    expect(dear).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(dear.question).toContain("The fee changed from at most 250 sats to 9,000 sats.");
    expect(await holds.get(id)).toMatchObject({ state: "closed", why: "superseded" });
    expect(await codeOf(yes(id))).toBe("APPROVAL_SUPERSEDED");
    expect(w.sends).toEqual([]);
  });

  it("a cost within the ceiling sends, with the ceiling that was approved", async () => {
    await approved(drafts.withdraw);
    await call(drafts.withdraw, { gate: askGate({ feeSats: "260" }, { cost: { feeSats: "249" } }) });
    expect(w.sends[0].max).toEqual({ feeSats: "250" });
  });

  it("another speed or paying wallet is a new question", async () => {
    const id = await approved(drafts.withdraw);
    expect(await codeOf(call({ ...drafts.withdraw, rail: { speed: "FAST", feeFrom: "amount" } }))).toBe("APPROVAL_REQUIRED");
    expect((await holds.get(id)).why).toBe("superseded");
    const t = await approved(drafts.transfer);
    expect(await codeOf(call({ ...drafts.transfer, payer: B }))).toBe("APPROVAL_REQUIRED");
    expect((await holds.get(t)).why).toBe("superseded");
  });

  it("refusals come before questions, and don't use up a yes (row 5)", async () => {
    expect(await codeOf(call(drafts.transfer, { gate: refuse }))).toBe("LIMIT_DENIED");
    expect(await holds.list()).toEqual([]);
    const id = await approved(drafts.transfer);
    expect(await codeOf(call(drafts.transfer, { gate: refuse }))).toBe("LIMIT_DENIED");
    expect(await state(id)).toBe("approved");
  });

  it("a mixed batch that needs a yes is refused; one that doesn't is paid", async () => {
    const mixed = fulfil([0], [1, T7]);
    expect(await codeOf(call(mixed))).toBe("BAD_INPUT");
    expect(await holds.list()).toEqual([]);
    await free(mixed);
    expect(w.received).toHaveLength(2);
  });

  it("holds 100 open ones and refuses the next, dropping none", async () => {
    const nth = (i) => ({ ...drafts.transfer, legs: [{ asset: "sats", amount: 5000 + i, to }] });
    for (let i = 0; i < 100; i++) await caught(call(nth(i)));
    expect(await codeOf(call(nth(100)))).toBe("APPROVALS_FULL");
    expect(await codeOf(call(nth(0)))).toBe("APPROVAL_REQUIRED");
    expect(await holds.list({ state: "pending" })).toHaveLength(100);
  }, 120_000);

  it("a hold that can't be read stops every payment", async () => {
    const { holdId } = await caught(call(drafts.transfer));
    const path = join(holds.dir, `${holdId}.json`);
    const raw = await readFile(path, "utf8");
    for (const broken of ["{", raw.replace('"5000"', '"6000"')]) {
      await writeFile(path, broken);
      expect(await caught(free(drafts.token))).toMatchObject({ code: "APPROVALS_UNREADABLE", retryable: "check-first" });
    }
    expect(w.sends).toEqual([]);
  });
});

describe("what a send's end means (rows 6-13)", () => {
  it("nothing sent on a first try keeps the yes and the id; a new number without an id (row 7)", async () => {
    for (const [name, sameId] of [["transfer", true], ["withdraw", false]]) {
      const id = await approved(drafts[name]);
      w.next = [lowBalance(), lowBalance()];
      expect(await codeOf(call(drafts[name]))).toBe("INSUFFICIENT_FUNDS");
      expect(await codeOf(call(drafts[name]))).toBe("INSUFFICIENT_FUNDS");
      expect(await state(id)).toBe("approved");
      expect(await call(drafts[name])).toMatchObject({ alreadySent: false, holdId: id });
      const [first, , last] = w.sends.splice(0);
      if (sameId) expect(last.transferId).toBe(first.transferId);
      expect(last.n).toBe(sameId ? 1 : 3);
    }
    expect(w.received).toHaveLength(2);
  });

  it("a low balance on a retry proves nothing: top up, and the same id settles it (row 8)", async () => {
    const id = await approved(drafts.transfer);
    w.next = ["lost", lowBalance()];
    w.checkResult = { state: "none" }; // Spark can't say yet
    expect(await caught(call(drafts.transfer))).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: id });
    w.tick(3 * MIN);
    expect(await codeOf(call(drafts.transfer))).toBe("PAYMENT_COMMITTED");
    expect(await holds.get(id)).toMatchObject({ state: "unsettled", doubted: true, parts: [{ n: 1 }] });
    w.tick(3 * MIN);
    await call(drafts.transfer);
    expect(new Set(w.sends.map((s) => s.transferId)).size).toBe(1);
    expect(w.sends.map((s) => s.resend)).toEqual([false, true, true]);
    expect(w.received).toHaveLength(1);
    expect(await state(id)).toBe("sent");
  });

  it("any other error leaves it unsettled, even when a success can't be tied to this payment (rows 6, 9)", async () => {
    await approved(drafts.transfer);
    w.next = [sdkError("SparkRequestError", "Failed to initiate preimage swap")];
    expect(await caught(call(drafts.transfer))).toBeInstanceOf(PaymentCommittedError);
    const inv = invoice("bad proof");
    const id = await approved(lightning(inv));
    w.preimages.set(inv.paymentHash, "00".repeat(32)); // not this invoice's
    expect(await codeOf(call(lightningDraft(inv)))).toBe("PAYMENT_COMMITTED");
    expect(await holds.get(id)).toMatchObject({ state: "unsettled", parts: [{ sendId: "send-1" }] });
  });
  const lightningDraft = (inv) => ({ ...base, op: "lightning_pay", legs: [{ asset: "sats", amount: 2000, invoice: inv.bolt11 }], rail: { route: "lightning" } });

  it("found paid later: the first result, and nothing sent (row 10)", async () => {
    for (const make of [() => drafts.transfer, () => lightning(invoice("lost reply", { at: w.now })), () => drafts.token, () => drafts.withdraw]) {
      const d = make();
      const id = await approved(d);
      w.next = ["lost"];
      expect(await codeOf(call(d))).toBe("PAYMENT_COMMITTED");
      const sends = w.sends.length;
      // whatever changed since: limits, quote, days
      w.tick(5 * DAY);
      expect(await call(d, { gate: refuse })).toMatchObject({ alreadySent: true, holdId: id, sentAt: w.now });
      w.tick(5 * DAY);
      expect(await call(d, { gate: refuse })).toMatchObject({ alreadySent: true }); // doubted: no time limit
      expect(w.sends).toHaveLength(sends);
    }
    expect(w.received).toHaveLength(4);
  });

  it("an id that holds another payment is never this one's proof (rows 7, 11)", async () => {
    const mine = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
    w.ids.set(mine, { id: mine, to: ANA, amount: "777" });
    const id = await approved(drafts.transfer);
    expect(await codeOf(call(drafts.transfer, { transferId: mine }))).toBe("TRANSFER_ID_CONFLICT");
    expect(await holds.get(id)).toMatchObject({ state: "approved", parts: [{ transferId: null }] });

    w.next = ["never"]; // the same after a crash or a lost reply
    expect(await codeOf(call(drafts.transfer, { transferId: mine.replace("e", "f") }))).toBe("PAYMENT_COMMITTED");
    w.ids.set(mine.replace("e", "f"), { id: "x", to: B, amount: "5000" });
    w.tick(3 * MIN);
    expect(await codeOf(call(drafts.transfer))).toBe("TRANSFER_ID_CONFLICT");
    expect(await state(id)).toBe("unsettled");
    expect(w.received).toEqual([]);
  });

  it("a low balance under a caller's own id isn't proof, and another id for it is refused", async () => {
    const mine = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
    const id = await approved(drafts.transfer);
    w.next = [lowBalance()];
    expect(await codeOf(call(drafts.transfer, { transferId: mine }))).toBe("PAYMENT_COMMITTED");
    expect(await holds.get(id)).toMatchObject({ state: "unsettled", parts: [{ transferId: mine, idReused: true }] });
    w.tick(3 * MIN);
    expect(await codeOf(call(drafts.transfer, { transferId: mine.replace("a", "b") }))).toBe("TRANSFER_ID_CONFLICT");
    expect(await codeOf(call(drafts.token, { transferId: mine }))).toBe("BAD_INPUT");
  });

  it("a dead id: the next number pays once (row 12)", async () => {
    for (const d of [drafts.transfer, lightning(invoice("rolled back"))]) {
      await approved(d);
      w.next = ["rolledBack"];
      expect(await codeOf(call(d))).toBe("SPARK_REFUSED");
      await call(d);
      const [first, second] = w.sends.splice(0);
      expect(second).toMatchObject({ n: 2, resend: false });
      expect(second.transferId).not.toBe(first.transferId);
    }
    // the same, found out by looking: the yes still counts, so the call goes on
    const d = { ...drafts.transfer, legs: [{ asset: "sats", amount: 6000, to }] };
    await approved(d);
    w.next = ["never"];
    await caught(call(d));
    w.deadIds.add(w.sends[0].transferId);
    w.tick(3 * MIN);
    expect(await call(d)).toMatchObject({ alreadySent: false });
    expect(w.received).toHaveLength(3);
  });

  it("a payment from last week proven not sent asks, with or without a rule", async () => {
    await caught(free(drafts.transfer, { rail: { ...w.rail, send: async (ctx) => { w.deadIds.add(ctx.transferId); throw new Error("timeout"); } } }));
    w.tick(7 * DAY);
    const err = await caught(free(drafts.transfer));
    expect(err.code).toBe("APPROVAL_REQUIRED");
    expect(err.question).toContain("An earlier try at this payment didn't go through.");
    expect(w.received).toEqual([]);
  });

  it("Lightning that failed is on its way back: never paid again meanwhile (row 13)", async () => {
    const d = lightning(invoice("failed"));
    const id = await approved(d);
    w.next = [Object.assign(new Error("failed"), { code: "LIGHTNING_PAYMENT_FAILED" })];
    expect(await caught(call(d))).toMatchObject({ code: "PAYMENT_RETURNING", retryable: "check-first", holdId: id });
    w.checkResult = { state: "failed" };
    w.tick(3 * MIN);
    expect(await codeOf(call(d))).toBe("PAYMENT_RETURNING");

    // a fresh invoice, linked: asks behind the warning, then pays
    const fresh = lightning(invoice("fresh"));
    const ask = await caught(free(fresh, { retryOf: id }));
    expect(ask.question).toMatch(/^The earlier payment failed\. .* Pay this one now\?/);
    await yes(ask.holdId);
    await free(fresh, { retryOf: id });
    expect(w.received).toHaveLength(1);

    // the sats come back within the hour: the old yes is over (invariant 4),
    // and what was paid in its place is the payment
    w.checkResult = { state: "notSent" };
    expect(await free(d)).toMatchObject({ alreadySent: true, holdId: ask.holdId });
    expect(w.received).toHaveLength(1);
  });

  it("a budget refusal right before sending keeps the yes; proof of no send gives the budget back", async () => {
    const id = await approved(drafts.transfer);
    const over = Object.assign(new Error("budget"), { code: "SPEND_BUDGET_EXCEEDED", retryable: "no" });
    expect(await codeOf(call(drafts.transfer, { rail: { ...w.rail, before: async () => { throw over; } } }))).toBe("SPEND_BUDGET_EXCEEDED");
    expect(await state(id)).toBe("approved");
    let charged = 0;
    const before = async () => { charged++; return () => { charged--; }; };
    w.next = [lowBalance(), "lost"];
    await caught(call(drafts.transfer, { rail: { ...w.rail, before } }));
    expect(charged).toBe(0);
    await caught(call(drafts.transfer, { rail: { ...w.rail, before } }));
    expect(charged).toBe(1);
  });
});

describe("Lightning invoices (row 14 and one invoice, one payment)", () => {
  const expiry = async (id) => (await holds.get(id)).intent.rail.expiresAt;

  it("an expired invoice is never paid: closed only once the swap is known not to exist", async () => {
    const d = lightning(invoice("expires"));
    const id = await approved(d);
    w.next = ["never"];
    await caught(call(d));
    w.checkResult = { state: "noSwap" };
    w.now = (await expiry(id)) - 10_000; // 10 s left
    expect(await codeOf(call(d))).toBe("PAYMENT_COMMITTED");
    w.now = (await expiry(id)) + MIN; // too early to be proof
    expect(await codeOf(call(d))).toBe("PAYMENT_COMMITTED");
    expect(await state(id)).toBe("unsettled");
    w.now = (await expiry(id)) + 2 * MIN;
    // The gate's own words can't know what the look proved. A repeat says the same.
    const gate = () => { throw Object.assign(new Error("expired; check getTransfers()"), { code: "INVOICE_EXPIRED" }); };
    for (let i = 0; i < 2; i++) {
      const err = await caught(call(d, { gate }));
      expect(err).toMatchObject({ code: "INVOICE_EXPIRED", retryable: "no", holdId: id, message: expect.stringMatching(/It was never sent/), nextStep: expect.stringMatching(/^It was never sent\./) });
      expect(`${err.message} ${err.nextStep}`).not.toMatch(/getTransfers|earlier attempt/);
    }
    expect(await holds.get(id)).toMatchObject({ state: "closed", why: "expired" });
    expect(w.sends).toHaveLength(1);
  });

  it("a first send needs 30 seconds too", async () => {
    const d = lightning(invoice("late"));
    const id = await approved(d);
    w.now = (await expiry(id)) - 29_000;
    expect((await caught(call(d))).message).toMatch(/Nothing was sent by this call/); // never tried: nothing was looked up
    expect(w.sends).toEqual([]);
  });

  it("another amount for an invoice in progress is refused, then the first is finished", async () => {
    const inv = invoice("open", { open: true });
    await approved(lightning(inv, 62));
    w.next = ["never"];
    await caught(call(lightning(inv, 62)));
    w.tick(3 * MIN);
    const err = await caught(call(lightning(inv, 30)));
    expect(err).toMatchObject({ code: "AMOUNT_MISMATCH" });
    expect(err.message).toContain("62 sats");
    await call(lightning(inv, 62));
    expect(w.received).toMatchObject([{ amount: "62" }]);
    expect(await call(lightning(inv, 30))).toMatchObject({ alreadySent: true });
    expect(await call(lightning(inv, 62), { again: true })).toMatchObject({ alreadySent: true }); // an invoice is paid once
  });

  it("the invoice's one id comes from the dedup store; one already there isn't new", async () => {
    const inv = invoice("known id");
    const { createTransferIdStore } = await import("../../lib/transfer-ids.js");
    const known = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
    await createTransferIdStore({ dir: `${dir}/ln`, clock: () => w.now }).idForInvoice(inv.bolt11, () => known);
    const id = await approved(lightning(inv));
    w.next = [lowBalance()];
    expect(await codeOf(call(lightning(inv)))).toBe("PAYMENT_COMMITTED"); // something earlier may have used it
    expect(await holds.get(id)).toMatchObject({ parts: [{ transferId: known, idReused: true }] });
  });

  it("paid over the invoice's Spark address counts only for its receiver and amount", async () => {
    const inv = invoice("fallback");
    const d = lightning(inv, 2000, { rail: { route: "spark_fallback" } });
    const rail = (amount) => ({ ...w.rail, sparkReceiver: () => ANA, send: async () => ({ proof: { receiver: ANA, amount } }) });
    const id = await approved(d);
    expect(await codeOf(call(d, { rail: rail(1999) }))).toBe("PAYMENT_COMMITTED");
    w.tick(3 * MIN);
    expect(await call(d, { rail: rail(2000) })).toMatchObject({ holdId: id, alreadySent: false });
  });
});

describe("tokens and withdrawals: no id (rows 15-18, 21)", () => {
  it("not found: waits ten minutes, then asks to send again or forget; never by itself", async () => {
    for (const d of [drafts.token, drafts.withdraw]) {
      const id = await approved(d);
      w.next = ["never"];
      await caught(call(d));
      w.tick(MIN);
      expect(await codeOf(call(d))).toBe("CONCURRENT_PAYMENT_ATTEMPT");
      w.tick(2 * MIN);
      expect(await codeOf(call(d))).toBe("PAYMENT_COMMITTED");
      w.tick(8 * MIN);
      const err = await caught(free(d));
      expect(err.code).toBe("APPROVAL_REQUIRED");
      expect(err.question).toContain("Send it again anyway?");
      expect(await holds.get(err.holdId)).toMatchObject({ earlier: [id] });
      expect((await caught(free(d))).question).toBe(err.question); // asked again: the warning stays
      expect(await codeOf(yes(id))).toBe("BAD_INPUT"); // the old one has no safe second try
      const sends = w.sends.length;
      await yes(err.holdId);
      await free(d);
      expect(w.sends).toHaveLength(sends + 1);
    }
    expect(w.received).toHaveLength(2);
  });

  it("a deliberate second send isn't taken for the first", async () => {
    const id = await approved(drafts.token);
    w.next = ["never"];
    await caught(call(drafts.token));
    w.tick(11 * MIN);
    const second = await caught(call(drafts.token));
    await yes(second.holdId);
    await call(drafts.token);
    w.tick(DAY);
    w.checkResult = { state: "paid", result: { txId: "tx1" } }; // the second one's transaction
    await caught(call(drafts.token)); // looks at the first again
    expect(await state(id)).toBe("unsettled");
  });

  it("the late first one is reported, and says a second was paid too (row 22)", async () => {
    const id = await approved(drafts.token);
    w.next = ["never"];
    await caught(call(drafts.token));
    w.tick(11 * MIN);
    const second = await caught(call(drafts.token));
    await yes(second.holdId);
    await call(drafts.token);
    w.history.push({ id: "tx-late", state: "final", to: ANA, amount: "5" });
    expect(await call(drafts.token)).toMatchObject({ alreadySent: true, holdId: id, alsoSent: [second.holdId] });
  });

  it("found paid closes a question or a yes that would replace it", async () => {
    await approved(drafts.token);
    w.next = ["never"];
    await caught(call(drafts.token));
    w.tick(11 * MIN);
    const second = await caught(call(drafts.token));
    await yes(second.holdId);
    w.history.push({ id: "tx-late", state: "final", to: ANA, amount: "5" });
    expect(await call(drafts.token)).toMatchObject({ alreadySent: true });
    expect(await holds.get(second.holdId)).toMatchObject({ state: "closed", why: "superseded" });
    expect(w.received).toEqual([]);
  });

  it("found but not final is never offered again, whatever the speed (row 17)", async () => {
    await approved(drafts.withdraw);
    w.next = ["pending"];
    await caught(call(drafts.withdraw));
    w.tick(DAY);
    for (const speed of ["MEDIUM", "FAST"]) {
      const err = await caught(call({ ...drafts.withdraw, rail: { speed, feeFrom: "amount" } }));
      expect(err.code).toBe("PAYMENT_COMMITTED");
      expect(err.message).toContain("may take about 7 days");
    }
    expect(w.sends).toHaveLength(1);
  });

  it("cancelled: approved under the next number while the yes lasts (row 15)", async () => {
    const id = await approved(drafts.token);
    w.next = ["pending"];
    await caught(call(drafts.token));
    w.history[0].amount = "5";
    w.history[0].state = "cancelled";
    w.tick(3 * MIN);
    await call(drafts.token);
    expect(await holds.get(id)).toMatchObject({ state: "sent", parts: [{ n: 2 }] });
    expect(w.received).toHaveLength(1);
  });

  it("forgotten: only with the user's words, after ten minutes, and never resent (row 21)", async () => {
    for (const d of [drafts.transfer, drafts.token]) {
      const id = await approved(d);
      w.next = ["never"];
      await caught(call(d));
      expect(await codeOf(holds.forget(id, { userSaid: "forget it" }))).toBe("PAYMENT_COMMITTED");
      w.tick(10 * MIN);
      expect(await codeOf(holds.forget(id))).toBe("BAD_INPUT");
      expect(await holds.forget(id, { userSaid: "forget it" })).toMatchObject({ state: "closed", why: "forgotten" });
      const err = await caught(free(d)); // no rule asks, but this does
      expect(err.code).toBe("APPROVAL_REQUIRED");
      expect(err.question).toContain("You told me to forget an earlier payment like this one");
      expect(w.sends.splice(0)).toHaveLength(1);
    }
  });

  it("history that can't be read stops the call: not read is not \"not found\"", async () => {
    await approved(drafts.token);
    w.next = ["never"];
    await caught(call(drafts.token));
    w.tick(HOUR);
    w.checkResult = () => { throw new Error("operators down"); };
    expect(await codeOf(call(drafts.token))).toBe("PAYMENT_COMMITTED");
    expect(await holds.list()).toHaveLength(1);
  });
});

describe("repeats after success", () => {
  it("an ordinary payment: the stored result for 24 hours, then a new payment", async () => {
    await approved(drafts.transfer);
    await call(drafts.transfer);
    w.tick(DAY - 1);
    expect(await call(drafts.transfer, { gate: refuse })).toMatchObject({ alreadySent: true });
    w.tick(1);
    expect(await codeOf(call(drafts.transfer))).toBe("APPROVAL_REQUIRED");
  });

  it("again: one question, one yes, one more payment, with or without the flag on the repeat", async () => {
    await approved(drafts.transfer);
    await call(drafts.transfer);
    const ask = await caught(free(drafts.transfer, { again: true }));
    expect(ask.question).toMatch(/^An earlier payment like this one went through on \d{4}-\d\d-\d\d\./);
    await yes(ask.holdId);
    await free(drafts.transfer, { again: true });
    expect(w.received).toHaveLength(2);
    expect(await free(drafts.transfer)).toMatchObject({ alreadySent: true, holdId: ask.holdId });
    expect(await codeOf(free(drafts.transfer, { again: true }))).toBe("APPROVAL_REQUIRED");
    expect(w.received).toHaveLength(2);
  });

  it("sent holds go after 30 days, with their claim files", async () => {
    await approved(drafts.token);
    await call(drafts.token);
    expect((await readdir(holds.dir)).filter((n) => n.endsWith(".claim"))).toHaveLength(1);
    w.tick(31 * DAY);
    await caught(call(drafts.transfer));
    expect(await readdir(holds.dir)).toHaveLength(1);
  });
});

describe("known recipients", () => {
  const newGate = () => ({ max: { feeSats: "0" }, reasons: ["new_recipient"] });
  const ANA_KNOWN = [{ network: "MAINNET", kind: "spark", id: ANA }];
  const file = () => join(holds.dir, "known-recipients.json");

  it("paid after a yes to that question: kept past the hold, once, and only who", async () => {
    await approved(drafts.transfer, { gate: newGate });
    expect(await holds.known()).toEqual([]); // a yes alone pays nobody
    await call(drafts.transfer, { gate: newGate });
    w.tick(31 * DAY);
    await approved(drafts.transfer, { gate: newGate }); // prunes the first
    await call(drafts.transfer, { gate: newGate });
    expect(await holds.list()).toHaveLength(1);
    expect(JSON.parse(await readFile(file(), "utf8"))).toEqual({ v: 1, recipients: ANA_KNOWN });
    expect((await stat(file())).mode & 0o777).toBe(0o600);
  });

  it("another reason, no yes, or a Lightning invoice makes nobody known", async () => {
    await approved(drafts.transfer);
    await call(drafts.transfer);
    await free(drafts.token);
    const d = lightning(invoice("a"));
    const gate = () => ({ max: { feeSats: "250" }, reasons: ["new_recipient"] });
    await approved(d, { gate });
    await call(d, { gate });
    expect(w.received).toHaveLength(3);
    expect(await holds.known()).toEqual([]);
  });

  it("a payment proven later counts, unless the user removed them meanwhile", async () => {
    for (const [amount, removed, known] of [[1, true, []], [2, false, ANA_KNOWN]]) {
      const d = { ...drafts.transfer, legs: [{ asset: "sats", amount, to }] };
      await approved(d, { gate: newGate });
      w.next = ["lost"];
      await caught(call(d, { gate: newGate }));
      if (removed) expect(await holds.removeKnown(ANA_KNOWN[0])).toBe(false);
      w.tick(3 * MIN);
      expect(await call(d, { gate: newGate })).toMatchObject({ alreadySent: true });
      expect(await holds.known()).toEqual(known);
    }
  });

  it("adding needs the user's words, removing doesn't; a file that can't be read is refused and never replaced", async () => {
    expect(await codeOf(holds.addKnown(ANA_KNOWN[0], { userSaid: " " }))).toBe("LIMIT_CHANGE_NEEDS_USER");
    expect(await holds.addKnown(ANA_KNOWN[0], { userSaid: "ana is fine" })).toBe(true);
    expect(await holds.addKnown(ANA_KNOWN[0])).toBe(false);
    expect(await codeOf(holds.addKnown({ network: "MAINNET", kind: "l1", id: "nope" }, { userSaid: "x" }))).toBe("RECIPIENT_INVALID");
    expect(await codeOf(holds.addKnown({ network: "MAINNET", kind: "lightning", id: "0".repeat(64) }, { userSaid: "x" }))).toBe("RECIPIENT_INVALID");
    expect(await holds.removeKnown(ANA_KNOWN[0])).toBe(true);
    expect(await holds.known()).toEqual([]);
    for (const bad of ["{", "[]", '{"v":2,"recipients":[]}', '{"v":1,"recipients":[{"network":"MAINNET","kind":"spark","id":"ana"}]}', '{"v":1,"recipients":[null]}']) {
      await writeFile(file(), bad);
      expect(await codeOf(holds.known()), bad).toBe("APPROVALS_UNREADABLE");
      expect(await codeOf(holds.addKnown(ANA_KNOWN[0], { userSaid: "x" })), bad).toBe("APPROVALS_UNREADABLE");
      expect(await codeOf(holds.removeKnown(ANA_KNOWN[0])), bad).toBe("APPROVALS_UNREADABLE");
    }
    await writeFile(file(), "{");
    await approved(drafts.transfer, { gate: newGate });
    expect(await call(drafts.transfer, { gate: newGate })).toMatchObject({ alreadySent: false }); // the send still counts
    expect(await readFile(file(), "utf8")).toBe("{");
  });
});

describe("payments no rule asks about", () => {
  it("leave nothing behind when they work or fail cleanly", async () => {
    expect(await free(drafts.transfer)).toMatchObject({ alreadySent: false, holdId: null, parts: [{ raw: { proof: { receiver: ANA } } }] });
    w.next = [lowBalance()];
    expect(await codeOf(free(drafts.transfer))).toBe("INSUFFICIENT_FUNDS");
    expect(await holds.list()).toEqual([]);
  });

  it("save an unsettled hold when they end in doubt, and the next call finds it", async () => {
    w.next = ["lost"];
    const err = await caught(free(drafts.transfer));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", transferId: w.sends[0].transferId });
    expect(await holds.get(err.holdId)).toMatchObject({ state: "unsettled", approvedUntil: w.now + HOUR });
    w.tick(3 * MIN);
    expect(await free(drafts.transfer)).toMatchObject({ alreadySent: true });
    expect(w.received).toHaveLength(1);
  });

  it("say so when even that file can't be written", async () => {
    w.next = ["lost"];
    const rail = { ...w.rail, send: async (ctx) => { await writeFile(join(dir, "approvals"), "not a directory"); return w.rail.send(ctx); } };
    expect(await caught(free(drafts.transfer, { rail }))).toMatchObject({ code: "PAYMENT_COMMITTED", holdSaved: false });
  });
});

describe("other wallets and replaced payments", () => {
  it("a doubtful payment from another wallet is not checked from here, not sent, and asked about", async () => {
    const id = await approved({ ...drafts.transfer, payer: B });
    w.next = ["never"];
    await caught(call({ ...drafts.transfer, payer: B }));
    w.tick(3 * MIN);
    w.checkResult = { state: "notSent" }; // what Spark says about another wallet's id
    const { checks } = w;
    const err = await caught(free(drafts.transfer));
    expect(err.question).toContain("from another wallet");
    expect(w.checks).toBe(checks);
    expect(await holds.get(id)).toMatchObject({ state: "unsettled", approvedUntil: w.now }); // its yes is over
    await yes(err.holdId);
    await free(drafts.transfer);
    expect(w.received).toHaveLength(1);
  });

  it("retryOf an unsettled one is refused, of a paid one returns its result", async () => {
    const old = lightning(invoice("old"));
    const id = await approved(old);
    w.next = ["never"];
    await caught(call(old));
    w.tick(3 * MIN);
    const fresh = lightning(invoice("new"));
    expect(await caught(free(fresh, { retryOf: id }))).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: id });
    await call(old);
    expect(await free(fresh, { retryOf: id })).toMatchObject({ alreadySent: true, holdId: id });
    expect(await codeOf(free(fresh, { retryOf: "h_0000000000000000" }))).toBe("BAD_INPUT");
    expect(w.received).toHaveLength(1);
  });

  it("an id whose yes ran out: the same hold asks to finish it, under the same id", async () => {
    const id = await approved(drafts.transfer);
    w.next = ["never"];
    await caught(call(drafts.transfer));
    w.tick(2 * HOUR);
    const err = await caught(free(drafts.transfer));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", holdId: id });
    expect(err.question).toContain("Finish it? It can't pay twice. Or forget it?");
    await yes(id);
    expect(await state(id)).toBe("unsettled");
    await free(drafts.transfer);
    expect(w.sends[1].transferId).toBe(w.sends[0].transferId);
    expect(w.received).toHaveLength(1);
  });
});

describe("several invoices in one call", () => {
  it("each has its own id; a retry keeps the unsettled one's and renews the dead one's", async () => {
    const d = fulfil([0], [1]);
    const id = await approved(d);
    w.next = ["never"];
    await caught(call(d));
    w.tick(3 * MIN);
    w.next = ["ok", "rolledBack"];
    expect(await codeOf(call(d))).toBe("SPARK_REFUSED");
    expect(await holds.get(id)).toMatchObject({ state: "approved", parts: [{ state: "sent", n: 1 }, { state: "approved", n: 2 }] });
    await call(d);
    expect(w.received.map((r) => r.amount)).toEqual(["30", "31"]);
    expect(await call(d)).toMatchObject({ alreadySent: true, holdId: id });
    expect(w.sends[0].transferId).toBe(w.sends[1].transferId);
  });

  it("the rest of a part-paid call asks again on the same hold, for the rest only", async () => {
    const d = fulfil([0], [1]);
    const id = await approved(d);
    w.next = ["ok", lowBalance()];
    await caught(call(d));
    w.tick(2 * HOUR);
    const err = await caught(call(d));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", holdId: id });
    expect(err.question).toContain("Already paid from this list: 1.");
    await yes(id);
    await call(d);
    expect(w.received).toHaveLength(2);
  });

  it("another call with an invoice that is paid or in doubt is refused, naming it", async () => {
    const d = fulfil([0], [1]);
    await approved(d);
    w.next = ["ok", "never"];
    await caught(call(d));
    w.tick(3 * MIN);
    const paid = await caught(call(fulfil([0], [2])));
    expect(paid).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED" });
    expect(paid.message).toContain(SI[0]);
    expect(await codeOf(call(fulfil([1], [2])))).toBe("PAYMENT_COMMITTED");
    expect(await holds.list()).toHaveLength(1);
  });

  it("a smaller call replaces an open question for the larger one", async () => {
    const id = await approved(fulfil([0], [1]));
    await caught(call(fulfil([0])));
    expect(await holds.get(id)).toMatchObject({ state: "closed", why: "superseded" });
  });

  it("tokens of one kind settle together", async () => {
    const d = { ...base, op: "token_transfer", legs: [{ asset: T7, amount: 1, to }, { asset: T7, amount: 2, to: { kind: "spark", id: B } }] };
    await approved(d);
    await call(d);
    expect(w.sends).toHaveLength(1);
    expect(w.sends[0]).toMatchObject({ amount: null, transferId: null, legs: [{ amount: "1" }, { amount: "2" }] });
  });
});

describe("paid websites", () => {
  const draft = { ...base, op: "l402", legs: [{ asset: "sats", to: { kind: "l402", id: SITE } }], rail: { requestHash: "ab".repeat(32), method: "GET", origin: SITE, path: "/v1", bodyHash: "cd".repeat(32) } };
  const buy = (inv, price = "2000", most = "2100") => {
    w.preimages.set(inv.paymentHash, inv.preimage);
    return call(draft, { gate: askGate({ feeSats: "20", priceSats: most }, { cost: { feeSats: "20", priceSats: price }, invoice: inv.bolt11 }) });
  };

  it("a yes covers a fresh invoice within the price; the pass's preimage is not kept", async () => {
    const { holdId } = await caught(buy(invoice("quote 1")));
    await yes(holdId);
    expect(await codeOf(buy(invoice("quote 2", { sats: 2101 }), "2101", "2206"))).toBe("APPROVAL_REQUIRED"); // the price went past the ceiling
    const next = (await holds.list({ state: "pending" }))[0];
    await yes(next.id);
    await buy(invoice("quote 3", { sats: 2206 }), "2206", "2300");
    expect(await holds.get(next.id)).toMatchObject({ state: "sent", parts: [{ amount: "2206", paymentHash: invoice("quote 3").paymentHash }] });
    expect(await readFile(join(holds.dir, `${next.id}.json`), "utf8")).not.toContain(invoice("quote 3").preimage);
  });

  it("the price is what the invoice asks, not what the gate says", async () => {
    const { holdId } = await caught(buy(invoice("honest")));
    await yes(holdId);
    // a gate that got the price wrong: the yes was for at most 2,100
    const err = await caught(buy(invoice("dear", { sats: 9000 }), "2000", "2100"));
    expect(err).toMatchObject({ code: "AMOUNT_MISMATCH" });
    expect(await codeOf(buy(invoice("dear", { sats: 9000 }), "2000", "9000"))).toBe("APPROVAL_REQUIRED");
    expect(await codeOf(buy(invoice("none", { open: true })))).toBe("INVOICE_INVALID");
    expect(w.sends).toEqual([]);
  });

  it("the next call is a new purchase, asked about within five minutes", async () => {
    const gate = (inv) => { w.preimages.set(inv.paymentHash, inv.preimage); return freeGate({ feeSats: "20", priceSats: "2100" }, { invoice: inv.bolt11 }); };
    const { holdId } = await caught(buy(invoice("one")));
    await yes(holdId);
    await buy(invoice("one"));
    w.tick(2 * MIN);
    expect((await caught(call(draft, { gate: gate(invoice("two")) }))).question).toMatch(/^You bought this 2 minutes ago\. Buy it again\?/);
  });
});

describe("a call that was partly paid", () => {
  const pair = fulfil([0, T7], [1, T8]); // one transaction per token
  const amounts = () => w.received.map((r) => r.amount);

  it("no rule: whatever stops the second part, the first is on disk and the repeat sends only the rest", async () => {
    let reads = 0;
    const baseline = async (ctx) => {
      if (++reads === 2) throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
      return w.rail.baseline(ctx);
    };
    const err = await caught(free(pair, { rail: { ...w.rail, baseline } }));
    expect(err).toMatchObject({ code: "SPARK_UNAVAILABLE", retryable: "yes", paidParts: [{ legs: [0], result: { txId: "tx1" } }] });
    expect(err.message).toBe("Number 1 of this call's list was paid. Then: fetch failed");
    expect(err.nextStep).toMatch(/^Number 1 .* don't pay it again\. The same call again sends only the rest\. Spark couldn't be reached/);
    expect(await holds.get(err.holdId)).toMatchObject({ state: "approved", parts: [{ state: "sent" }, { state: "approved" }] });
    await free(pair);
    expect(amounts()).toEqual(["30", "31"]);
  });

  it("the same when the second invoice runs out of time, and when it is short of balance", async () => {
    const d = fulfil([2], [3]);
    const gate = freeGate({ feeSats: "0" }, { invoiceExpiries: { [SI[3]]: w.now + MIN } });
    const send = async (ctx) => { const r = await w.rail.send(ctx); w.tick(MIN); return r; };
    const late = await caught(holds.pay({ draft: d, gate, rail: { ...w.rail, send } }));
    expect(late).toMatchObject({ code: "INVOICE_EXPIRED", paidParts: [{ legs: [0] }] });
    expect(`${late.message} ${late.nextStep}`).not.toMatch(/Nothing was sent/);
    expect(await holds.get(late.holdId)).toMatchObject({ parts: [{ state: "sent" }, { state: "approved" }] });

    w.next = ["ok", lowBalance()];
    const low = await caught(free(pair));
    expect(low).toMatchObject({ code: "INSUFFICIENT_FUNDS", paidParts: [{ legs: [0] }] });
    expect(low.nextStep).not.toMatch(/Nothing was sent/);
  });

  it("and when even that can't be saved, it says not to repeat the call", async () => {
    w.next = ["ok", lowBalance()];
    const rail = { ...w.rail, send: async (ctx) => { if (w.sends.length) await writeFile(join(dir, "approvals"), "not a directory"); return w.rail.send(ctx); } };
    const err = await caught(free(pair, { rail }));
    expect(err).toMatchObject({ code: "INSUFFICIENT_FUNDS", holdSaved: false });
    expect(err.nextStep).toContain("don't repeat this call");
  });

  it("the rest declined or forgotten: the paid invoice is refused by name", async () => {
    w.next = ["ok", lowBalance()];
    const { holdId } = await caught(free(pair));
    await holds.decline(holdId);
    w.tick(11 * MIN);
    expect(await caught(free(pair))).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", holdId });
    expect(amounts()).toEqual(["30"]);

    const other = fulfil([2, T7], [3, T8]);
    w.next = ["ok", "never"];
    const { holdId: second } = await caught(free(other));
    w.tick(11 * MIN);
    const stuck = await caught(free(other)); // the way out of a batch in doubt
    expect(stuck).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: second });
    expect(stuck.nextStep).toContain(`Ask the user whether to forget hold ${second}`);
    await holds.forget(second, { userSaid: "forget it" });
    expect(await caught(free(other))).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", holdId: second });
    expect(amounts()).toEqual(["30", "32"]);
  });

  it("a token batch is one transaction, whatever tokens it moves", async () => {
    const d = { ...base, op: "token_transfer", legs: [{ asset: T7, amount: 5, to }, { asset: T8, amount: 6, to }] };
    await approved(d);
    await call(d);
    expect(w.sends).toHaveLength(1);
    expect(w.sends[0]).toMatchObject({ amount: null, legs: [{ asset: T7 }, { asset: T8 }] });
  });

  it("a no given while it runs stops the rest", async () => {
    const id = await approved(pair);
    let looks = 0;
    const baseline = async (ctx) => { // right before the second part is claimed
      if (++looks === 2) await w.start().decline(id);
      return w.rail.baseline(ctx);
    };
    expect(await caught(call(pair, { rail: { ...w.rail, baseline } }))).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", paidParts: [{ legs: [0] }] });
    expect(amounts()).toEqual(["30"]);
    expect(await holds.get(id)).toMatchObject({ parts: [{ state: "sent" }, { state: "closed" }] });
  });
});

describe("rules and answers that change in between", () => {
  it("a no holds for ten minutes even if no rule asks any more", async () => {
    const { holdId } = await caught(call(drafts.withdraw));
    await holds.decline(holdId);
    w.tick(MIN);
    expect(await codeOf(free(drafts.withdraw))).toBe("APPROVAL_DECLINED");
    w.tick(10 * MIN);
    await free(drafts.withdraw);
    expect(w.received).toHaveLength(1);
  });

  it("a rule set after a payment no rule asked about: the next try asks, under that rule", async () => {
    w.next = ["never"];
    const { holdId } = await caught(free(drafts.transfer));
    w.deadIds.add(w.sends[0].transferId);
    w.tick(5 * MIN);
    const err = await caught(call(drafts.transfer));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", holdId, reasons: ["above_limit"] });
    expect(err.question).toMatch(/above 1,000 sats\.$/);
    expect(w.received).toEqual([]);
    await yes(holdId);
    await call(drafts.transfer);
    expect(w.received).toHaveLength(1);
  });

  it("Lightning, no rule: two low balances, a top-up, and it is simply sent", async () => {
    const d = lightning(invoice("poor"));
    w.next = [lowBalance(), lowBalance()];
    for (let i = 0; i < 2; i++) expect(await codeOf(free(d))).toBe("INSUFFICIENT_FUNDS");
    expect(await free(d)).toMatchObject({ alreadySent: false, holdId: null });
    expect(w.received).toHaveLength(1);
  });

  it("a caller's id that turned out dead: the next call says to leave it out", async () => {
    const mine = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
    w.deadIds.add(mine);
    expect(await codeOf(free(drafts.transfer, { transferId: mine }))).toBe("PAYMENT_COMMITTED");
    w.tick(3 * MIN);
    const err = await caught(free(drafts.transfer, { transferId: mine.toUpperCase() }));
    expect(err).toMatchObject({ code: "TRANSFER_ID_CONFLICT", field: "transferId" });
    expect(err.nextStep).toContain("without transferId");
    const ask = await caught(free(drafts.transfer));
    expect(ask.question).toContain("id was already in use before I tried it");
    await yes(ask.holdId);
    await free(drafts.transfer);
    expect(w.received).toHaveLength(1);
    expect(w.sends).toHaveLength(2);
  });

  it("a caller's own id refused by the budget: the claim is given back", async () => {
    const mine = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
    await approved(drafts.transfer);
    const before = async () => { throw Object.assign(new Error("budget"), { code: "SPEND_BUDGET_EXCEEDED", retryable: "no" }); };
    expect(await codeOf(call(drafts.transfer, { transferId: mine, rail: { ...w.rail, before } }))).toBe("SPEND_BUDGET_EXCEEDED");
    expect(await call(drafts.transfer)).toMatchObject({ alreadySent: false });
    expect(w.received).toHaveLength(1);
  });

  it("an invoice that runs out while the budget is reserved isn't sent, and the budget comes back", async () => {
    const d = lightning(invoice("slow budget"));
    const id = await approved(d);
    let charged = 0;
    const before = async () => { charged++; w.now = (await holds.get(id)).intent.rail.expiresAt - 20_000; return () => { charged--; }; };
    expect(await codeOf(call(d, { rail: { ...w.rail, before } }))).toBe("INVOICE_EXPIRED");
    expect(charged).toBe(0);
    expect(w.sends).toEqual([]);
  });

  it("a pid that is still in use an hour later is another program's", async () => {
    w.next = ["never"];
    const { holdId } = await caught(free(drafts.transfer));
    const path = join(holds.dir, `${holdId}.json`);
    const hold = JSON.parse(await readFile(path, "utf8")); // as a kill in the middle of the send leaves it
    hold.parts[0].sender.pid = process.ppid;
    delete hold.parts[0].sender.ended;
    await writeFile(path, JSON.stringify(hold));
    w.tick(59 * MIN);
    expect(await codeOf(free(drafts.transfer))).toBe("CONCURRENT_PAYMENT_ATTEMPT");
    w.tick(MIN);
    expect(await codeOf(free(drafts.transfer))).toBe("APPROVAL_REQUIRED");
  });

  it("a cancelled transaction that two tries could own proves nothing about either", async () => {
    const id = await approved(drafts.token);
    w.next = ["never"];
    await caught(call(drafts.token));
    w.tick(11 * MIN);
    const second = await caught(call(drafts.token));
    await yes(second.holdId);
    w.next = ["never"];
    await caught(call(drafts.token));
    w.history.push({ id: "tx-a", state: "cancelled", to: ANA, amount: "5" });
    w.tick(11 * MIN);
    const err = await caught(call(drafts.token));
    expect(err.question).toContain("Send it again anyway?");
    expect(await state(id)).toBe("unsettled");
    expect(await state(second.holdId)).toBe("unsettled");
  });

  it("nor when the other try was forgotten: it may still be the one that was cancelled", async () => {
    const id = await approved(drafts.token);
    w.next = ["never"];
    await caught(call(drafts.token));
    w.tick(11 * MIN);
    await holds.forget(id, { userSaid: "forget it" });
    const second = await caught(call(drafts.token));
    await yes(second.holdId);
    w.next = ["never"];
    await caught(call(drafts.token));
    w.history.push({ id: "tx-a", state: "cancelled", to: ANA, amount: "5" });
    w.tick(3 * MIN);
    expect(await codeOf(call(drafts.token))).toBe("PAYMENT_COMMITTED");
    expect(w.sends).toHaveLength(2);
  });

  it("a send counts from when it was claimed, not from when the call began to prepare it", async () => {
    await approved(drafts.token);
    w.next = ["never"];
    const baseline = async (ctx) => { w.tick(3 * MIN); return w.rail.baseline(ctx); };
    await caught(call(drafts.token, { rail: { ...w.rail, baseline } }));
    w.tick(MIN);
    expect(await codeOf(call(drafts.token))).toBe("CONCURRENT_PAYMENT_ATTEMPT");
  });
});

describe("two processes at once", () => {
  it("one yes, one payment, whichever way they interleave", async () => {
    for (const d of [drafts.transfer, drafts.token, drafts.withdraw, lightning(invoice("race"))]) {
      const before = w.received.length;
      await approved(d);
      const others = [holds, w.start(), w.start(), w.start()];
      const ends = await Promise.allSettled(others.map((h) => h.pay({ draft: d, gate: askGate(feeOf(d)), rail: w.rail })));
      for (const e of ends) if (e.status === "rejected") expect(e.reason.code).toBe("CONCURRENT_PAYMENT_ATTEMPT");
      expect(w.received.length - before).toBe(1);
      w.tick(3 * MIN);
      expect(await call(d)).toMatchObject({ alreadySent: true });
    }
  });

  it("the lock broken while it is held: still one payment", async () => {
    for (const d of [drafts.transfer, drafts.token, drafts.withdraw]) {
      const before = w.received.length;
      await approved(d);
      w.onWrite = async () => { // the first process stalls inside its claim; a second takes the lock and pays
        w.onWrite = null;
        await unlink(join(holds.dir, "holds.lock"));
        await w.start().pay({ draft: d, gate: askGate(feeOf(d)), rail: w.rail });
      };
      await call(d).catch((e) => expect(e.code).toBe("CONCURRENT_PAYMENT_ATTEMPT"));
      expect(w.received.length - before).toBe(1);
      w.tick(3 * MIN);
      expect(await call(d)).toMatchObject({ alreadySent: true });
    }
  });

  it("two first calls ask one question", async () => {
    const errs = await Promise.all([holds, w.start(), w.start()].map((h) => caught(h.pay({ draft: drafts.transfer, gate: askGate(), rail: w.rail }))));
    expect(new Set(errs.map((e) => e.holdId)).size).toBe(1);
  });

  // A send that hangs; then a process that can't see it (another host) takes over and is left in doubt.
  async function takenOver() {
    const id = await approved(drafts.transfer);
    const slow = {};
    const reached = new Promise((started) => {
      slow.send = () => new Promise((resolve, reject) => { Object.assign(slow, { resolve, reject }); started(); });
    });
    slow.done = call(drafts.transfer, { rail: { ...w.rail, send: slow.send } });
    slow.done.catch(() => {});
    await reached;
    w.tick(HOUR / 2);
    w.checkResult = { state: "notSent" }; // too early to believe: the send is still running
    expect(await codeOf(call(drafts.transfer))).toBe("CONCURRENT_PAYMENT_ATTEMPT");
    expect(await holds.get(id)).toMatchObject({ state: "unsettled", parts: [{ n: 1 }] });
    w.checkResult = null;
    const path = join(holds.dir, `${id}.json`);
    const hold = JSON.parse(await readFile(path, "utf8"));
    hold.parts[0].sender.host = "elsewhere";
    await writeFile(path, JSON.stringify(hold));
    w.next = ["never"];
    expect(await codeOf(call(drafts.transfer))).toBe("PAYMENT_COMMITTED");
    return { id, slow };
  }

  it("a running send blocks the others; its failure is ignored once someone else took over", async () => {
    const { id, slow } = await takenOver();
    const now = await holds.get(id);
    slow.reject(lowBalance());
    await caught(slow.done);
    expect(await holds.get(id)).toMatchObject({ state: "unsettled", parts: [{ n: 1, sender: now.parts[0].sender }] });
  });

  it("but its proof of payment is kept", async () => {
    const { id, slow } = await takenOver();
    slow.resolve({ proof: { receiver: ANA, amount: 5000 } });
    expect(await slow.done).toMatchObject({ alreadySent: false });
    expect(await state(id)).toBe("sent");
  });

  it("a claim made while another process was deciding is seen: the doubtful one is named first", async () => {
    // No rule: both go out; both end in doubt. The next call may not pick one and send past the other.
    w.next = ["never", "never"];
    await Promise.allSettled([free(drafts.transfer), free(drafts.transfer)]);
    expect(await holds.list({ state: "unsettled" })).toHaveLength(2);
    w.tick(3 * MIN);
    const { checks } = w;
    expect(await codeOf(free(drafts.transfer))).toBe("APPROVAL_REQUIRED");
    expect(w.checks - checks).toBe(2);
    expect(w.sends).toHaveLength(2);
  });
});

describe("killed at every write and every call", () => {
  // One approved payment, killed at step k, then a new process that repeats
  // the call. `gap`: how long it waits first.
  const scenarios = {
    transfer: () => drafts.transfer,
    lightning: () => lightning(invoice("kill")),
    token: () => drafts.token,
    withdraw: () => drafts.withdraw,
    "two invoices": () => fulfil([0], [1]),
  };
  for (const [name, make] of Object.entries(scenarios)) {
    it(`${name}: never paid twice, and always settled in the end`, async () => {
      let steps = 0;
      for (let kill = 1; ; kill++) {
        dir = await mkdtemp(join(tmpdir(), "holds-kill-"));
        w = fakeSpark(dir);
        holds = w.start();
        const d = make();
        const wanted = d.legs.length;
        const first = await approved(d);
        w.steps = [];
        w.kill = kill;
        const run = await call(d).then(() => "done", (e) => e);
        if (run === "done" && !w.dead) {
          steps = w.steps.length;
          break;
        }
        const at = w.steps.at(-1);
        expect(w.dead, at).toBe(true);
        const paidBefore = w.received.length;

        holds = w.start();
        w.tick(MIN);
        await call(d).catch((e) => expect(e, at).not.toBeInstanceOf(Killed));
        expect(w.received.length, `${at}: within two minutes`).toBeLessThanOrEqual(wanted);
        // Tokens and withdrawals are looked for, and asked about, never resent alone.
        w.tick(12 * MIN);
        const next = await call(d).catch((e) => e);
        if (next.code === "APPROVAL_REQUIRED") {
          expect(next.holdId, at).not.toBe(first);
          expect(next.question, at).toContain("Send it again anyway?");
          expect(paidBefore, `${at}: asked again although it was paid`).toBe(0);
          await yes(next.holdId);
          await call(d);
        } else expect(next, at).toHaveProperty("alreadySent");
        expect(w.received, at).toHaveLength(wanted);
        expect(await call(d), at).toMatchObject({ alreadySent: true });
        expect(w.received, at).toHaveLength(wanted);
      }
      expect(steps).toBeGreaterThanOrEqual(6);
    });
  }

  it("while a replacement question is written: less approved than before, never more", async () => {
    for (let kill = 1; ; kill++) {
      dir = await mkdtemp(join(tmpdir(), "holds-kill-"));
      w = fakeSpark(dir);
      holds = w.start();
      const id = await approved(drafts.withdraw);
      w.steps = [];
      w.kill = kill;
      const dear = { gate: askGate({ feeSats: "9000" }) };
      const err = await caught(call(drafts.withdraw, dear));
      if (!w.dead) {
        expect(err.code).toBe("APPROVAL_REQUIRED");
        break;
      }
      holds = w.start();
      expect(await codeOf(call(drafts.withdraw, dear)), w.steps.at(-1)).toBe("APPROVAL_REQUIRED");
      expect(await state(id)).toBe("closed");
      expect(w.sends).toEqual([]);
    }
  });

  it("while a late proof is recorded: the approved replacement never goes out", async () => {
    for (let kill = 1; ; kill++) {
      dir = await mkdtemp(join(tmpdir(), "holds-kill-"));
      w = fakeSpark(dir);
      holds = w.start();
      await approved(drafts.token);
      w.next = ["never"];
      await caught(call(drafts.token));
      w.tick(11 * MIN);
      await yes((await caught(call(drafts.token))).holdId);
      w.history.push({ id: "tx-late", state: "final", to: ANA, amount: "5" });
      w.steps = [];
      w.kill = kill;
      await call(drafts.token).catch(() => {});
      const { dead } = w;
      holds = w.start();
      expect(await call(drafts.token)).toMatchObject({ alreadySent: true });
      expect(w.received).toEqual([]);
      if (!dead) break;
    }
  });
});

it("two tries in doubt that don't know of each other: every question about one names the other, not only the first", async () => {
  const race = [1, 2].map((i) => w.start().pay({
    draft: drafts.transfer, gate: freeGate(), rail: w.rail,
    unheld: async () => {
      await new Promise((r) => { setTimeout(r, 50); });
      throw new PaymentCommittedError("timeout", { op: "spark_transfer", transferId: `0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeee${i}` });
    },
  }));
  await Promise.allSettled(race);
  expect(await holds.list({ state: "unsettled" })).toHaveLength(2);
  w.tick(2 * HOUR);
  w.checkResult = { state: "none" };
  for (let i = 0; i < 2; i++) {
    const err = await caught(call(drafts.transfer));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", earlier: [expect.any(String)] });
    expect(err.question).toMatch(/Finish it\?.* An earlier payment like this one, from .*, may have gone through\./);
  }
});

describe("looking again at a list that was given up on", () => {
  const giveUp = async (d) => {
    const id = await approved(d);
    return async (...next) => {
      w.next = next;
      await caught(call(d));
      w.tick(11 * MIN);
      w.checkResult = { state: "none" };
      await holds.forget(id, { userSaid: "forget it" });
      w.checkResult = null;
      return id;
    };
  };

  it("the second part turns out paid: all of it is, and it reads sent", async () => {
    const id = await (await giveUp(fulfil([0], [1])))("ok", "lost");
    expect(await holds.recheck(id, w.rail)).toBe(true);
    expect(await state(id)).toBe("sent");
  });

  it("the first turns out paid and the second was never tried: not all of it, and the parts say which", async () => {
    const id = await (await giveUp(fulfil([0], [1])))("lost");
    expect(await holds.recheck(id, w.rail)).toBe(false);
    expect(await holds.get(id)).toMatchObject({ state: "closed", parts: [{ state: "sent" }, { state: "closed" }] });
  });
});

it("store() refuses a time that isn't one, before it can make the folder unreadable", async () => {
  const intent = buildIntent({ ...drafts.transfer, max: { feeSats: "0" } });
  const question = { holdId: "h_0123456789abcdef", intent, intentHash: intentHash(intent) };
  for (const bad of [{ createdAt: new Date(w.now).toISOString() }, { createdAt: NaN }, { expiresAt: NaN }]) {
    expect(await caught(holds.store({ ...question, ...bad }))).toMatchObject({ code: "BAD_INPUT", field: Object.keys(bad)[0] });
  }
  expect(await holds.list()).toEqual([]);
  expect(await holds.store({ ...question, createdAt: w.now, expiresAt: w.now + MIN })).toMatchObject({ state: "pending", expiresAt: w.now + MIN });
});

it("a list with one part in doubt, and the rest refused by now: the one in doubt is finished, and the rest isn't sent", async () => {
  const d = fulfil([0], [1]);
  const id = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
  await caught(free(d, {
    unheld: async () => { throw new PaymentCommittedError("part of the list", { op: d.op }); },
    unheldParts: () => [{ state: "approved" }, { transferId: id }],
  }));
  w.tick(3 * MIN);
  expect(await caught(free(d, { gate: refuse }))).toMatchObject({ code: "LIMIT_DENIED" });
  expect(w.received).toMatchObject([{ id, amount: "31" }]);
});
