// Lightning payments and the user's yes, through SparkAgent on the chat
// approver, at a fake Spark that keeps the measured rules
// (tests/helpers/fake-lightning.js). D3, D4, D8, D9, D16-D18 are defects of
// the first ask-first build.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bech32m } from "@scure/base";
import { encodeSparkAddress } from "@buildonspark/spark-sdk";

// Runs before the nth read of the limits file, so a rule can appear mid-call.
const reads = { n: 0, at: new Map() };
vi.mock("../../lib/spending-limits.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readLimits: async (...args) => {
    await reads.at.get(++reads.n)?.();
    return actual.readLimits(...args);
  } };
});

const { SparkAgent } = await import("../../skills/sparkbtcbot/scripts/spark-agent.js");
const { writeLimits } = await import("../../lib/spending-limits.js");
const { answerHold } = await import("../../lib/approver.js");
const { createPaymentHolds } = await import("../../lib/payment-holds.js");
const { fakeLightning, invoice, ME, SHOP } = await import("../helpers/fake-lightning.js");

const T0 = 1_700_000_000_000; // in the past: see spark-agent-ask-first.test.js
const MIN = 60_000;
const ENV = ["SPARK_LIMITS_PATH", "SPARK_LEAF_VAULT", "SPARK_DAILY_BUDGET_SATS", "SPARK_SPEND_LEDGER_PATH", "SPARK_LN_DEDUP_PATH", "SPARK_LN_DEDUP", "SPARK_APPROVALS_PATH"];
const saved = {};
let dir;
let ln;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ask-first-ln-"));
  for (const k of ENV) saved[k] = process.env[k];
  Object.assign(process.env, {
    SPARK_LIMITS_PATH: join(dir, "limits.json"), SPARK_LEAF_VAULT: "off", SPARK_DAILY_BUDGET_SATS: "100000",
    SPARK_SPEND_LEDGER_PATH: join(dir, "ledger.json"), SPARK_LN_DEDUP_PATH: join(dir, "ln-dedup"), SPARK_APPROVALS_PATH: join(dir, "approvals"),
  });
  reads.n = 0;
  reads.at.clear();
  ln = fakeLightning();
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  await rm(dir, { recursive: true, force: true });
});

const FAST = { pollMs: 1, maxPolls: 2 };
const agent = () => new SparkAgent(ln.wallet, "REGTEST"); // each one is a new process on the same disk
const pay = (bolt11, opts = {}) => agent().payAndSettle(bolt11, { ...FAST, ...opts });
const caught = (p) => p.then((v) => { throw new Error(`resolved: ${JSON.stringify(v)}`); }, (e) => e);
const yes = (id) => answerHold(id, { answer: "approve", userSaid: "yes, pay it" });
const forget = (id) => answerHold(id, { answer: "forget", userSaid: "forget it" });
const later = (ms) => vi.setSystemTime(Date.now() + ms);
const holds = (state) => createPaymentHolds().list({ state });
const files = () => readdir(join(dir, "approvals")).then((n) => n.filter((f) => /^h_.*\.json$/.test(f)), () => []);
const spent = async () => (await agent().spendStatus()).spentSats;
const askAbove = (askAboveSats = 1000, more = {}) => writeLimits({ askAboveSats, ...more });
const approved = async (bolt11, opts) => {
  const { holdId } = await caught(pay(bolt11, opts));
  await yes(holdId);
  return holdId;
};

describe("no limits set: as before", () => {
  it("pays without asking, leaves no hold, and gives the SDK's own answer", async () => {
    const r = await agent().payLightningInvoice(invoice("a"));
    expect(r).toMatchObject({ id: "send-1", status: "TRANSFER_COMPLETED" });
    expect(r.alreadySent).toBeUndefined();
    expect(await pay(invoice("b"))).toMatchObject({ settled: true, feeSats: expect.any(Number) });
    expect(await files()).toEqual([]);
  });

  it("one that ends in doubt leaves a hold; the same call finishes it under the same id, charged once", async () => {
    const inv = invoice("a");
    ln.next = ["never"];
    const err = await caught(pay(inv));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: expect.stringMatching(/^h_/) });
    later(3 * MIN);
    expect(await pay(inv)).toMatchObject({ settled: true });
    expect(String(ln.sends[1].transferId)).toBe(String(ln.sends[0].transferId));
    expect(ln.total()).toBe(5000);
    expect(await spent()).toBe(5004);
  });

  it("a retry whose process died mid-send, with no hold, still settles through the dedup store", async () => {
    const inv = invoice("a");
    ln.next = ["stuck"];
    await caught(pay(inv));
    await rm(join(dir, "approvals"), { recursive: true, force: true });
    expect(await pay(inv)).toMatchObject({ settled: true, resumed: true, dedupReused: true });
    expect(ln.sends).toHaveLength(1);
    expect(ln.total()).toBe(5000);
  });

  it("an invoice without an amount: the retry may leave the amount out", async () => {
    const inv = invoice("open", { sats: null });
    ln.next = ["stuck"];
    await caught(pay(inv, { amountSats: 62 }));
    later(3 * MIN);
    expect(await pay(inv)).toMatchObject({ settled: true });
    expect(ln.received).toMatchObject([{ sats: 62 }]);
  });

  it("SPARK_LN_DEDUP=off: a payment in doubt is still held, and not repeated by itself", async () => {
    process.env.SPARK_LN_DEDUP = "off";
    const inv = invoice("a");
    ln.next = [new Error("socket hang up")];
    const { holdId } = await caught(pay(inv));
    later(3 * MIN);
    expect(await caught(pay(inv))).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    expect(ln.sends).toHaveLength(1);
  });

  it("an earlier payment of the invoice that is still open, with no id to look up: refused, and no hold", async () => {
    const inv = invoice("a");
    ln.next = ["pending"];
    await ln.wallet.payLightningInvoice({ invoice: inv, transferId: "00000000-0000-7000-8000-0000000000aa" });
    expect(await caught(pay(inv))).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "EARLIER_ATTEMPT_OPEN" });
    expect(await files()).toEqual([]);
  });
});

describe("ask, yes, the same call", () => {
  it("one question, one yes, one payment, through either method; repeats return the first", async () => {
    await askAbove();
    const inv = invoice("a");
    const err = await caught(pay(inv, { claims: { reason: "coffee" } }));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", reasons: ["above_limit"] });
    expect(err.question).toContain("5,000 sats");
    expect(err.question).toContain("can't verify who is behind this invoice"); // D3
    expect(err.question).not.toContain("coffee");
    expect(err.untrusted).toMatchObject({ reason: "coffee", invoiceText: "sparkbtcbot test: known preimage" });
    expect(ln.sends).toEqual([]);
    expect(await spent()).toBe(0);
    await yes(err.holdId);
    const first = await pay(inv);
    expect(first).toMatchObject({ settled: true, paymentPreimage: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await pay(inv)).toMatchObject({ alreadySent: true, settled: true, id: first.id, paymentPreimage: first.paymentPreimage, holdId: err.holdId, sentAt: T0 });
    expect(await agent().payLightningInvoice(inv)).toMatchObject({ alreadySent: true, paymentPreimage: first.paymentPreimage });
    expect(ln.total()).toBe(5000);
    expect(await spent()).toBe(5004);
  });

  it("D3: a yes for one invoice doesn't pay another of the same amount", async () => {
    await askAbove();
    await approved(invoice("a"));
    expect((await caught(pay(invoice("b")))).code).toBe("APPROVAL_REQUIRED");
    expect(ln.sends).toEqual([]);
  });

  it("D4: askNewRecipients asks about every Lightning payment, also after a paid yes", async () => {
    await writeLimits({ askNewRecipients: true });
    const inv = invoice("a", { sats: 10 });
    const err = await caught(pay(inv));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", reasons: ["new_recipient"] });
    expect(err.question).toMatch(/a Lightning invoice doesn't show who that is/);
    await yes(err.holdId);
    await pay(inv);
    expect((await caught(pay(invoice("b", { sats: 10 })))).reasons).toEqual(["new_recipient"]);
    expect(ln.received).toHaveLength(1);
  });

  it("D8: what would be refused after the yes is refused before the question, and leaves no hold", async () => {
    await askAbove(1000, { maxPaymentSats: 20_000 });
    expect((await caught(pay(invoice("a"), { maxAmountSats: 4000 }))).code).toBe("AMOUNT_OVER_LIMIT");
    expect((await caught(pay(invoice("a"), { maxFeeSats: 3 }))).code).toBe("FEE_OVER_LIMIT");
    expect((await caught(pay(invoice("big", { sats: 30_000 }), { maxAmountSats: 50_000 }))).code).toBe("LIMIT_DENIED");
    const old = invoice("old");
    later(61 * MIN);
    expect((await caught(pay(old))).code).toBe("INVOICE_EXPIRED");
    process.env.SPARK_DAILY_BUDGET_SATS = "2000";
    expect((await caught(pay(invoice("b")))).code).toBe("SPEND_BUDGET_EXCEEDED");
    expect(await files()).toEqual([]);
    expect(ln.sends).toEqual([]);
  });

  it("the fee the user saw is the most that is paid: a higher estimate asks again", async () => {
    await askAbove();
    const inv = invoice("a");
    await approved(inv, { maxFeeSats: 10 });
    ln.fee = 12;
    const again = await caught(pay(inv));
    expect(again).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(again.question).toMatch(/fee changed from at most 10 sats to 12 sats/);
    ln.fee = 9;
    await yes(again.holdId);
    await pay(inv);
    expect(ln.sends).toMatchObject([{ maxFeeSats: 25 }]);
  });

  it("a send under a hold uses the approved ceiling, not the call's higher one", async () => {
    await askAbove();
    const inv = invoice("a");
    await approved(inv, { maxFeeSats: 10 });
    await pay(inv, { maxFeeSats: 500 });
    expect(ln.sends).toMatchObject([{ maxFeeSats: 10, preferSpark: false }]);
  });

  it("a dry run says it would ask, with the question, and stores nothing", async () => {
    await askAbove();
    const r = await agent().payLightningInvoice(invoice("a"), { dryRun: true });
    expect(r).toMatchObject({ dryRun: true, withinCap: true, approval: { needed: true, reasons: ["above_limit"] } });
    expect(r.approval.question).toMatch(/Pay 5,000 sats/);
    expect(await agent().payLightningInvoice(invoice("a"), { dryRun: true, maxFeeSats: 1 })).toMatchObject({ withinCap: false, approval: { needed: false } });
    expect(await files()).toEqual([]);
  });

  it("bad claims, again or retryOf are refused by name", async () => {
    expect(await caught(pay(invoice("a"), { claims: { nope: "x" } }))).toMatchObject({ code: "BAD_INPUT", field: "claims" });
    expect(await caught(pay(invoice("a"), { retryOf: "h_0000000000000000" }))).toMatchObject({ code: "BAD_INPUT", field: "retryOf" });
  });
});

describe("D9, D18: a yes, then a send in doubt", () => {
  it.each([["lost", 1], ["stuck", 1], ["never", 2]])("%s: the same call pays once, unasked, charged once", async (what, sends) => {
    await askAbove();
    const inv = invoice("a");
    const holdId = await approved(inv);
    ln.next = [what];
    expect(await caught(pay(inv))).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    later(3 * MIN);
    expect(await pay(inv)).toMatchObject({ settled: true });
    expect(ln.sends).toHaveLength(sends);
    expect(new Set(ln.sends.map((s) => String(s.transferId))).size).toBe(1);
    expect(ln.total()).toBe(5000);
    expect(await spent()).toBe(5004);
    expect(await holds("sent")).toHaveLength(1);
  });

  it("a payment with no proof yet comes back settled: false; the next call reads it by its send id", async () => {
    await askAbove();
    const inv = invoice("a");
    const holdId = await approved(inv);
    ln.next = ["pending"];
    expect(await pay(inv)).toMatchObject({ settled: false, id: "send-1", holdId });
    expect(await holds("unsettled")).toHaveLength(1);
    ln.settle();
    expect(await pay(inv)).toMatchObject({ alreadySent: true, settled: true, id: "send-1" });
    expect(ln.sends).toHaveLength(1);
    expect(ln.resumes).toEqual([]);
  });

  it("Spark says it was never sent: paid under a new id, on the same yes", async () => {
    await askAbove();
    const inv = invoice("a");
    await approved(inv);
    ln.next = ["never"];
    await caught(pay(inv));
    ln.gone.add(String(ln.sends[0].transferId));
    later(3 * MIN);
    await pay(inv);
    expect(String(ln.sends[1].transferId)).not.toBe(String(ln.sends[0].transferId));
    expect(ln.total()).toBe(5000);
  });

  it("after the invoice expired: checked, never paid; then shown never sent", async () => {
    await askAbove();
    const inv = invoice("a");
    await approved(inv);
    ln.next = ["never"];
    await caught(pay(inv));
    later(60 * MIN); // the invoice has just run out
    expect((await caught(pay(inv))).code).toBe("PAYMENT_COMMITTED");
    expect(ln.resumes).toEqual([]);
    later(3 * MIN);
    const err = await caught(pay(inv)); // "ask for a new one", not "it may have gone through"
    expect(err).toMatchObject({ code: "INVOICE_EXPIRED", retryable: "no", nextStep: expect.stringMatching(/^It was never sent\./) });
    expect(err.message).not.toMatch(/unclear outcome|getTransfers/);
    expect(ln.sends).toHaveLength(1);
    expect(ln.total()).toBe(0);
    expect(await holds("closed")).toMatchObject([{ why: "expired" }]);
  });

  it("failed, sats still coming back: the invoice isn't paid again; a new one with retryOf asks", async () => {
    await askAbove();
    const inv = invoice("a");
    const holdId = await approved(inv);
    ln.next = ["pending"];
    await pay(inv);
    ln.settle("LIGHTNING_PAYMENT_FAILED");
    expect(await caught(pay(inv))).toMatchObject({ code: "PAYMENT_RETURNING", holdId });
    const ask = await caught(pay(invoice("b"), { retryOf: holdId }));
    expect(ask).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(ask.question).toMatch(/Its sats are still coming back/);
    await yes(ask.holdId);
    await pay(invoice("b"), { retryOf: holdId });
    expect(ln.total()).toBe(5000);
  });

  it("forgotten: the next call asks, and neither pays nor resumes the old try before the yes", async () => {
    await askAbove();
    const inv = invoice("a");
    const holdId = await approved(inv);
    ln.next = ["stuck"];
    await caught(pay(inv));
    later(11 * MIN);
    await forget(holdId);
    const ask = await caught(pay(inv));
    expect(ask).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(ask.question).toMatch(/You told me to forget/);
    expect(ln.sends).toHaveLength(1);
    expect(ln.resumes).toEqual([]);
    expect(ln.total()).toBe(0);
  });
});

it("two processes with one yes: one payment", async () => {
  await askAbove();
  const inv = invoice("a");
  await approved(inv);
  await Promise.allSettled([pay(inv), pay(inv)]);
  expect(ln.total()).toBe(5000);
  expect(await spent()).toBe(5004);
});

describe("D16: an invoice without an amount", () => {
  it("62 in doubt, then 30: refused, and finished with 62", async () => {
    await askAbove(10);
    const inv = invoice("open", { sats: null });
    await approved(inv, { amountSats: 62 });
    ln.next = ["never"];
    await caught(pay(inv, { amountSats: 62 }));
    later(3 * MIN);
    const err = await caught(pay(inv, { amountSats: 30 }));
    expect(err).toMatchObject({ code: "AMOUNT_MISMATCH" });
    expect(err.message).toContain("62 sats");
    await pay(inv, { amountSats: 62 });
    expect(ln.received).toMatchObject([{ sats: 62 }]);
    expect(ln.sends.map((s) => s.amountSatsToSend)).toEqual([62, 62]);
  });

  it("a yes for 62 doesn't cover 30, and paid is paid whatever the amount", async () => {
    await askAbove(10);
    const inv = invoice("open", { sats: null });
    await approved(inv, { amountSats: 62 });
    const ask = await caught(pay(inv, { amountSats: 30 }));
    expect(ask.code).toBe("APPROVAL_REQUIRED");
    expect(ask.question).toContain("30 sats");
    await yes(ask.holdId);
    await pay(inv, { amountSats: 30 });
    expect(await pay(inv, { amountSats: 62 })).toMatchObject({ alreadySent: true });
    expect(ln.received).toMatchObject([{ sats: 30 }]);
  });
});

describe("an invoice with a Spark fallback", () => {
  it("is paid over Spark under the hold, and a lost answer is recognised by who was paid", async () => {
    await askAbove();
    const inv = invoice("a", { spark: SHOP });
    await approved(inv);
    ln.next = ["lost"];
    await caught(pay(inv));
    later(3 * MIN);
    expect(await pay(inv)).toMatchObject({ alreadySent: true, settled: true, sparkDirect: true, paymentPreimage: null, feeSats: 0 });
    expect(ln.received).toMatchObject([{ over: "spark", sats: 5000 }]);
  });

  it("settles at once, and preferSpark: false goes over Lightning instead", async () => {
    await askAbove();
    await approved(invoice("a", { spark: SHOP }));
    expect(await pay(invoice("a", { spark: SHOP }))).toMatchObject({ settled: true, sparkDirect: true });
    await approved(invoice("b", { spark: SHOP }), { preferSpark: false });
    expect(await pay(invoice("b", { spark: SHOP }), { preferSpark: false })).toMatchObject({ settled: true, paymentPreimage: expect.any(String) });
    expect(ln.received.map((r) => r.over)).toEqual(["spark", "lightning"]);
  });

  it("a Spark invoice inside it that is refused before sending leaves the yes usable", async () => {
    await askAbove();
    const inv = invoice("a", { spark: SHOP });
    await approved(inv);
    ln.next = [new Error("Failed to fulfill spark invoice")];
    expect(await caught(pay(inv))).toMatchObject({ code: "INVOICE_INVALID" });
    expect(await holds("approved")).toHaveLength(1);
    expect(await spent()).toBe(0);
  });
});

describe("D17: a limit set while the call runs", () => {
  it("nothing asked: a rule that appears before the send asks, with nothing sent or charged", async () => {
    reads.at.set(2, () => askAbove());
    expect((await caught(pay(invoice("a")))).code).toBe("APPROVAL_REQUIRED");
    expect(ln.sends).toEqual([]);
    expect(await spent()).toBe(0);
  });

  it("a rule that refuses stops it, approved or not", async () => {
    await askAbove();
    const inv = invoice("a");
    await approved(inv);
    reads.n = 0;
    reads.at.set(2, () => askAbove(1000, { maxPaymentSats: 10 }));
    expect((await caught(pay(inv))).code).toBe("LIMIT_DENIED");
    expect(ln.sends).toEqual([]);
    expect(await spent()).toBe(0);
  });
});

it("refused before by the balance, under the caller's id: the retry is counted by the budget", async () => {
  const { SparkValidationError } = await import("@buildonspark/spark-sdk");
  process.env.SPARK_DAILY_BUDGET_SATS = "9000";
  const list = [invoice("a"), invoice("b")];
  for (const [i, inv] of list.entries()) {
    ln.next = [new SparkValidationError("Total target amount exceeds available balance")];
    expect((await caught(pay(inv, { transferId: `0190aaaa-bbbb-7ccc-8ddd-00000000000${i}` }))).code).toBe("PAYMENT_COMMITTED");
  }
  expect(await spent()).toBe(0);
  later(3 * MIN);
  await pay(list[0]);
  expect(await spent()).toBe(5025); // the fee ceiling, as no estimate was read
  expect((await caught(pay(list[1]))).message).toMatch(/It wasn't sent again: .*budget/);
  expect(ln.total()).toBe(5000);
});

describe("a no to an invoice", () => {
  const no = (id) => answerHold(id, { answer: "decline" });
  it("stands for every route, and through a question asked and taken back since", async () => {
    await askAbove();
    const inv = invoice("a");
    const { holdId } = await caught(pay(inv));
    await no(holdId);
    expect(await caught(pay(inv, { preferSpark: false }))).toMatchObject({ code: "APPROVAL_DECLINED", holdId });
    const withKey = invoice("b", { spark: SHOP });
    await no((await caught(pay(withKey))).holdId);
    expect((await caught(pay(withKey, { preferSpark: false }))).code).toBe("APPROVAL_DECLINED");
    expect(ln.sends).toEqual([]);
  });

  it("stands for another amount of an invoice without one, until a later yes or ten minutes", async () => {
    await askAbove();
    const inv = invoice("open", { sats: null });
    const { holdId } = await caught(pay(inv, { amountSats: 5000 }));
    await no(holdId);
    await writeLimits(null);
    expect((await caught(pay(inv, { amountSats: 900 }))).code).toBe("APPROVAL_DECLINED");
    await yes(holdId); // "actually, do pay it"
    await pay(inv, { amountSats: 5000 });
    expect(ln.total()).toBe(5000);
  });
});

it("approved, refused by the balance, then expired: nothing is in doubt, and the user can get a new invoice", async () => {
  const { SparkValidationError } = await import("@buildonspark/spark-sdk");
  await askAbove();
  const inv = invoice("a");
  await approved(inv);
  ln.next = [new SparkValidationError("Total target amount exceeds available balance")];
  expect((await caught(pay(inv))).code).toBe("INSUFFICIENT_FUNDS");
  later(61 * MIN);
  expect(await caught(pay(inv))).toMatchObject({ code: "INVOICE_EXPIRED", retryable: "no" });
});

it("approved, refused by the budget right before the send: no attempt is left on record", async () => {
  await askAbove();
  const inv = invoice("a");
  await approved(inv);
  await writeLimits({ askAboveSats: 1000, dailyBudgetSats: 5001 });
  expect((await caught(pay(inv))).code).toBe("SPEND_BUDGET_EXCEEDED");
  expect(await readdir(join(dir, "ln-dedup")).catch(() => [])).toEqual([]);
});

describe("a failed payment that was replaced, and the replacement paid", () => {
  const replaced = async () => {
    await askAbove();
    const first = await approved(invoice("a"));
    ln.next = ["pending"];
    await pay(invoice("a"));
    ln.settle("LIGHTNING_PAYMENT_FAILED");
    expect((await caught(pay(invoice("a")))).code).toBe("PAYMENT_RETURNING");
    const { holdId } = await caught(pay(invoice("b"), { retryOf: first }));
    await yes(holdId);
    await pay(invoice("b"), { retryOf: first });
    return { first, second: holdId };
  };

  it("repeating the first call gives the replacement, never advice to get another invoice", async () => {
    const { second } = await replaced();
    expect(await pay(invoice("a"))).toMatchObject({ alreadySent: true, holdId: second });
    expect(ln.total()).toBe(5000);
  });

  it("another invoice naming the replacement itself never pays unasked", async () => {
    const { second } = await replaced();
    await writeLimits(null);
    expect(await pay(invoice("c"), { retryOf: second })).toMatchObject({ alreadySent: true, holdId: second });
    expect(ln.total()).toBe(5000);
  });

  it("another invoice naming the first gives the replacement; with again it asks, and names it", async () => {
    const { first, second } = await replaced();
    await writeLimits(null); // no rule asks any more
    expect(await pay(invoice("c"), { retryOf: first })).toMatchObject({ alreadySent: true, holdId: second });
    const ask = await caught(pay(invoice("c"), { retryOf: first, again: true }));
    expect(ask).toMatchObject({ code: "APPROVAL_REQUIRED", earlier: expect.arrayContaining([second]) });
    expect(ask.question).toMatch(/went through on 2023-11-14\. This would be another one\./);
    expect(ln.total()).toBe(5000);
  });
});

it("a dry run refuses an invoice for another network, as the send does", async () => {
  const { freshInvoice } = await import("../helpers/bolt11.js");
  const other = freshInvoice(invoice("a"), undefined, { prefix: "lnbc50000n" });
  for (const dryRun of [true, false]) {
    const err = await caught(agent().payLightningInvoice(other, { dryRun }));
    expect(err).toMatchObject({ code: "INVOICE_INVALID" });
    expect(err.message).toBe("This Lightning invoice is not for REGTEST, or not in its standard form. Nothing was sent.");
  }
  expect(ln.sends).toEqual([]);
});

describe("a caller's transferId that paid something else", () => {
  const X = "0190aaaa-bbbb-7ccc-8ddd-00000000000a";
  const toBob = () => ln.ids.set(X, { id: X, type: "TRANSFER", totalValue: 5000, receiverIdentityPublicKey: ME, receivers: [{ identityPublicKey: ME, amountSats: 5000 }], transferDirection: "OUTGOING", status: "TRANSFER_STATUS_COMPLETED" });
  const another = () => ln.wallet.payLightningInvoice({ invoice: invoice("other"), transferId: X });
  // What the operators answered on REGTEST to the second route under a used id.
  const plainRefusal = () => {
    const real = ln.wallet.payLightningInvoice;
    ln.wallet.payLightningInvoice = async (a) => {
      const before = ln.ids.get(String(a.transferId));
      if (!before || before.encodedInvoice === a.invoice) return real(a);
      ln.sends.push(a);
      throw new Error("Failed to initiate preimage swap");
    };
  };
  it.each([
    ["a transfer", toBob, {}, plainRefusal],
    ["a transfer, and the SDK names it", toBob, {}, () => {}],
    ["another invoice", another, {}, plainRefusal],
    ["a transfer, and this invoice has a Spark address", toBob, { spark: SHOP }, plainRefusal],
  ])("%s: refused as the wrong id, sent once, and payable without it", async (_name, use, more, refusal) => {
    await use();
    refusal();
    ln.sends.length = 0;
    const paidBefore = ln.total();
    await askAbove();
    const inv = invoice("a", more);
    await approved(inv, { transferId: X });
    await caught(pay(inv, { transferId: X }));
    later(3 * MIN);
    const err = await caught(pay(inv, { transferId: X }));
    expect(err).toMatchObject({ code: "TRANSFER_ID_CONFLICT", transferId: X });
    expect(err.message).toMatch(/or to another payment/);
    expect(ln.sends).toHaveLength(1);
    const ask = await caught(pay(inv));
    expect(ask).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(ask.question).toMatch(/id was already in use/);
    await yes(ask.holdId);
    expect(await pay(inv)).toMatchObject({ settled: true });
    expect(ln.total()).toBe(paidBefore + 5000);
    expect(String(ln.sends.at(-1).transferId)).not.toBe(X);
  });

  it("a swap whose request the payment service doesn't show yet proves nothing", async () => {
    await askAbove();
    const inv = invoice("a");
    const holdId = await approved(inv);
    ln.next = ["lost"];
    await caught(pay(inv));
    ln.wallet.getTransfer = async (id) => ({ id, type: "PREIMAGE_SWAP" });
    ln.wallet.resumeLightningSend = async () => { throw new Error("UNAVAILABLE"); };
    later(3 * MIN);
    expect(await caught(pay(inv))).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    expect(ln.sends).toHaveLength(1);
  });
});

describe("an invoice whose Spark fallback isn't a spark1 address", () => {
  const legacy = (() => {
    const { words } = bech32m.decode(encodeSparkAddress({ identityPublicKey: SHOP, network: "REGTEST" }), 1000);
    return bech32m.encode("sprt", words, 1000);
  })();
  it.each([["a bare key", SHOP], ["a bare key in capitals", SHOP.toUpperCase()], ["an older sprt1 address", legacy]])("%s: paid over Spark with the reply lost, it is found and not paid again", async (_name, fallback) => {
    const inv = invoice("fb", { fallback });
    ln.next = ["lost"];
    const { holdId } = await caught(pay(inv));
    later(3 * MIN);
    expect(await pay(inv)).toMatchObject({ alreadySent: true, holdId });
    expect(ln.received).toEqual([expect.objectContaining({ sats: 5000, over: "spark" })]);
    expect(ln.sends).toHaveLength(1);
  });

  it("one nobody can read: a transfer under its id proves nothing, so it stays in doubt", async () => {
    const inv = invoice("fb", { fallback: "something new" });
    ln.next = ["lost"];
    const { holdId } = await caught(pay(inv));
    for (let i = 0; i < 3; i++) {
      later(3 * MIN);
      expect(await caught(pay(inv))).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    }
    expect(new Set(ln.sends.map((a) => String(a.transferId))).size).toBe(1); // sent again, but under the id that can only pay once
    expect(ln.received).toHaveLength(1);
  });
});
