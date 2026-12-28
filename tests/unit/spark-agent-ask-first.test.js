// SparkAgent.transfer and the user's yes, end to end on the chat approver: the
// gate, the hold it leaves, the answer, the same call again. Payments are
// counted at a fake Spark that commits a transfer id once, as the operators
// do. D1, D8-D12, D15 and D17 are defects of the first ask-first build.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SparkSendOutcomeUnknownError, SparkTransferIdInUseError, SparkValidationError } from "@buildonspark/spark-sdk";

// Runs before the nth read of the limits file, so a rule can appear mid-call.
const reads = { n: 0, at: new Map() };
vi.mock("../../lib/spending-limits.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readLimits: async (...args) => {
    await reads.at.get(++reads.n)?.();
    return actual.readLimits(...args);
  } };
});

// The user's recipients.allow, or null: none.
const allow = { list: null };
vi.mock("../../lib/recipients-allowlist.js", async (importOriginal) => ({ ...(await importOriginal()), loadRecipientsAllowlist: async () => allow.list }));

const { SparkAgent } = await import("../../skills/sparkbtcbot/scripts/spark-agent.js");
const { writeLimits } = await import("../../lib/spending-limits.js");
const { answerHold } = await import("../../lib/approver.js");
const { createPaymentHolds } = await import("../../lib/payment-holds.js");
const { testSparkAddress, testSparkInvoice, TEST_IDENTITY_PUBKEY } = await import("../helpers/spark-address.js");

const NET = "REGTEST";
const TO = testSparkAddress(NET);
const ME = "03ce065a94550dc63c368fe87e74d142530881df41c51d8adfb5a98aee3ed74248";
const BOB = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
// In the past: a lock file's age is its real mtime against this clock, and a
// clock ahead of it would read every lock as abandoned and break it.
const T0 = 1_700_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const PAY = { to: TO, amount: 5000 };

const ENV = ["SPARK_LIMITS_PATH", "SPARK_LEAF_VAULT", "SPARK_DAILY_BUDGET_SATS", "SPARK_SPEND_LEDGER_PATH", "SPARK_LN_DEDUP_PATH", "SPARK_APPROVALS_PATH", "SPARK_RECIPIENTS_ALLOWLIST"];
const saved = {};
let dir;
let spark;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ask-first-"));
  for (const k of ENV) saved[k] = process.env[k];
  Object.assign(process.env, {
    SPARK_LIMITS_PATH: join(dir, "limits.json"),
    SPARK_LEAF_VAULT: "off",
    SPARK_DAILY_BUDGET_SATS: "100000",
    SPARK_SPEND_LEDGER_PATH: join(dir, "ledger.json"),
    SPARK_LN_DEDUP_PATH: join(dir, "ln-dedup"),
    SPARK_APPROVALS_PATH: join(dir, "approvals"),
  });
  reads.n = 0;
  reads.at.clear();
  spark = fakeWallet();
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  await rm(dir, { recursive: true, force: true });
});

// `next`: what the next sends do. "lost": paid, the reply never came. "never":
// not paid, and Spark doesn't know yet. An Error: thrown before sending.
function fakeWallet() {
  const w = { next: [], sends: [], ids: new Map(), gone: new Set(), paid: () => [...w.ids.values()].length };
  let made = 0;
  const receipt = (id, { receiverSparkAddress, amountSats }) => {
    const to = receiverSparkAddress === TO ? TEST_IDENTITY_PUBKEY : BOB;
    return { id, totalValue: amountSats, receiverIdentityPublicKey: to, receivers: [{ identityPublicKey: to, amountSats }] };
  };
  w.wallet = {
    getSparkAddress: async () => TO,
    getIdentityPublicKey: async () => ME,
    transfer: async (args) => {
      w.sends.push(args);
      const step = w.next.shift() ?? "ok";
      if (step instanceof Error) throw step;
      const id = args.transferId ?? `00000000-0000-7000-8000-${String(++made).padStart(12, "0")}`;
      if (w.ids.has(id)) throw new SparkTransferIdInUseError(id, w.ids.get(id), new Error("in use"));
      if (step === "never") throw new SparkSendOutcomeUnknownError(id, new Error("UNAVAILABLE"));
      w.ids.set(id, receipt(id, args));
      if (step === "lost") throw new SparkSendOutcomeUnknownError(id, new Error("UNAVAILABLE"));
      return w.ids.get(id);
    },
    resolveSendOutcome: async (id) => (w.ids.has(id) ? { kind: "committed", transfer: w.ids.get(id) } : { kind: w.gone.has(id) ? "notSent" : "unknown" }),
  };
  return w;
}

const agent = (network = NET) => new SparkAgent(spark.wallet, network);
const caught = (p) => p.then((v) => { throw new Error(`resolved: ${JSON.stringify(v)}`); }, (e) => e);
const yes = (id) => answerHold(id, { answer: "approve", userSaid: "yes, send it" });
const later = (ms) => vi.setSystemTime(Date.now() + ms);
const files = () => readdir(join(dir, "approvals")).then((n) => n.filter((f) => /^h_.*\.json$/.test(f)), () => []);
const spent = async () => (await agent().spendStatus()).spentSats;
const askAbove = (askAboveSats = 1000, more = {}) => writeLimits({ askAboveSats, ...more });
/** Ask, say yes; the hold's id. */
const approved = async (pay = PAY) => {
  const { holdId } = await caught(agent().transfer(pay));
  await yes(holdId);
  return holdId;
};

describe("no limits set: as before", () => {
  it("identical transfers all pay, without a transferId, and leave no hold", async () => {
    const a = agent();
    for (let i = 0; i < 3; i++) expect((await a.transfer(PAY)).alreadySent).toBeUndefined();
    expect(spark.sends).toEqual(Array(3).fill({ receiverSparkAddress: TO, amountSats: 5000 }));
    expect(await files()).toEqual([]);
  });

  it("one that ends in doubt leaves a hold; the same call finds it paid and sends nothing", async () => {
    spark.next = ["lost"];
    const err = await caught(agent().transfer(PAY));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: expect.stringMatching(/^h_/) });
    later(3 * MIN);
    expect(await agent().transfer(PAY)).toMatchObject({ alreadySent: true, id: err.transferId, holdId: err.holdId });
    expect(spark.paid()).toBe(1);
    expect(await spent()).toBe(5000);
  });

  it("still unknown: the retry goes out under the SDK's own id, unasked and charged once", async () => {
    spark.next = ["never"];
    const { transferId } = await caught(agent().transfer(PAY));
    later(3 * MIN);
    await agent().transfer(PAY);
    expect(spark.sends[1].transferId).toBe(transferId);
    expect(spark.paid()).toBe(1);
    expect(await spent()).toBe(5000);
  });

  it("in doubt with no id to check: never repeated by itself", async () => {
    spark.next = [new Error("socket hang up")];
    const { holdId } = await caught(agent().transfer(PAY));
    later(3 * MIN);
    expect(await caught(agent().transfer(PAY))).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    later(10 * MIN);
    const ask = await caught(agent().transfer(PAY));
    expect(ask.code).toBe("APPROVAL_REQUIRED");
    expect(ask.question).toMatch(/may still go through/);
    expect(spark.sends).toHaveLength(1);
  });

  it("networks an intent can't name still pay; a rule that asks refuses there", async () => {
    const to = testSparkAddress("SIGNET");
    await agent("SIGNET").transfer({ to, amount: 5000 });
    await askAbove();
    expect(await caught(agent("SIGNET").transfer({ to, amount: 5000 }))).toMatchObject({ code: "LIMIT_DENIED", rule: "askAboveSats" });
    expect(spark.sends).toHaveLength(1);
  });
});

describe("ask, yes, the same call", () => {
  it("asks with the whole payment, then sends it once; repeating it returns the first", async () => {
    await askAbove();
    const err = await caught(agent().transfer({ ...PAY, claims: { reason: "rent" } }));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", retryable: "no", reasons: ["above_limit"], expiresAt: expect.any(Number) });
    expect(err.question).toContain("5,000 sats");
    expect(err.question).toContain(TO);
    expect(err.question).not.toContain("rent");
    expect(spark.sends).toEqual([]);
    expect(await spent()).toBe(0);
    await yes(err.holdId);
    const first = await agent().transfer(PAY);
    expect(first).toMatchObject({ totalValue: 5000, receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY });
    expect(await agent().transfer(PAY)).toMatchObject({ id: first.id, alreadySent: true, sentAt: T0, holdId: err.holdId });
    expect(spark.paid()).toBe(1);
    expect(await spent()).toBe(5000);
  });

  it("another amount or recipient isn't covered by the yes", async () => {
    await askAbove();
    await approved();
    expect((await caught(agent().transfer({ ...PAY, amount: 5001 }))).code).toBe("APPROVAL_REQUIRED");
    expect((await caught(agent().transfer({ ...PAY, to: testSparkAddress(NET, BOB) }))).code).toBe("APPROVAL_REQUIRED");
    expect(spark.sends).toEqual([]);
  });

  it("again: true asks once more, and pays once more after the yes", async () => {
    await askAbove();
    await approved();
    await agent().transfer(PAY);
    const err = await caught(agent().transfer({ ...PAY, again: true }));
    expect(err.question).toMatch(/An earlier payment like this one went through/);
    await yes(err.holdId);
    await agent().transfer({ ...PAY, again: true });
    expect(spark.paid()).toBe(2);
  });

  it("a declined payment isn't asked again, and a cancelled question can't be approved", async () => {
    await askAbove();
    const { holdId } = await caught(agent().transfer(PAY));
    await answerHold(holdId, { answer: "decline", userSaid: "no" });
    expect((await caught(agent().transfer(PAY))).code).toBe("APPROVAL_DECLINED");
    const other = await caught(agent().transfer({ ...PAY, amount: 6000 }));
    expect(await agent().cancelHeld(other.holdId)).toMatchObject({ state: "closed" });
    await expect(yes(other.holdId)).rejects.toThrow();
    expect(spark.sends).toEqual([]);
  });

  it("askNewRecipients asks about a stranger once: after a paid yes they are known", async () => {
    await writeLimits({ askNewRecipients: true });
    await approved();
    await agent().transfer(PAY);
    await agent().transfer({ ...PAY, amount: 7 });
    expect(spark.paid()).toBe(2);
    expect((await caught(agent().transfer({ to: testSparkAddress(NET, BOB), amount: 7 }))).reasons).toEqual(["new_recipient"]);
  });

  it("known on one network is new on the other, and each is added and removed by itself", async () => {
    await writeLimits({ askNewRecipients: true });
    const store = createPaymentHolds();
    const on = (network) => ({ network, kind: "spark", id: TEST_IDENTITY_PUBKEY });
    const asks = async () => (await agent("MAINNET").transfer({ to: testSparkAddress("MAINNET"), amount: 5, dryRun: true })).approval.needed;
    await store.addKnown(on("REGTEST"), { userSaid: "yes" });
    expect(await asks()).toBe(true);
    expect(await store.addKnown(on("MAINNET"), { userSaid: "yes" })).toBe(true);
    expect(await asks()).toBe(false);
    expect(await store.removeKnown(on("MAINNET"))).toBe(true);
    expect(await store.known()).toEqual([on("REGTEST")]);
  });

  it("they stay known after their payment's hold is gone, until the user removes them; a list that can't be read refuses", async () => {
    await writeLimits({ askNewRecipients: true });
    await approved();
    await agent().transfer(PAY);
    const store = createPaymentHolds();
    for (const f of await readdir(process.env.SPARK_APPROVALS_PATH)) if (/^h_/.test(f)) await rm(join(process.env.SPARK_APPROVALS_PATH, f));
    later(40 * 24 * HOUR);
    await agent().transfer({ ...PAY, amount: 7 }); // no question
    const list = join(process.env.SPARK_APPROVALS_PATH, "known-recipients.json");
    const kept = await readFile(list, "utf8");
    await writeFile(list, "{");
    expect(await caught(agent().transfer({ ...PAY, amount: 8 }))).toMatchObject({ code: "APPROVALS_UNREADABLE", nextStep: expect.stringMatching(/counts as new again/) });
    await writeFile(list, kept);
    expect(await store.removeKnown((await store.known())[0])).toBe(true);
    expect((await caught(agent().transfer({ ...PAY, amount: 9 }))).reasons).toEqual(["new_recipient"]);
    expect(spark.paid()).toBe(2);
  });

  it("on MAINNET the question has a dollar figure, and goes without it when no price answers", async () => {
    await askAbove();
    const to = testSparkAddress("MAINNET");
    const bare = await caught(agent("MAINNET").transfer({ to, amount: 5000 }));
    expect(bare.code).toBe("APPROVAL_REQUIRED");
    expect(bare.question).not.toContain("$");
    vi.stubGlobal("fetch", async (url) => ({
      ok: true, status: 200,
      json: async () => (String(url).includes("coinbase") ? { data: { currency: "BTC", rates: { USD: "100000" } } } : { time: Math.floor(Date.now() / 1000), USD: 100000 }),
      text: async () => "",
    }));
    expect((await caught(agent("MAINNET").transfer({ to, amount: 5000 }))).question).toContain("$5");
  });
});

describe("the defects", () => {
  it("D1: nothing on the error or the agent approves, and a retry loop sends 0", async () => {
    await askAbove();
    const a = agent();
    let err;
    for (let i = 0; i < 20; i++) {
      err = await caught(a.transfer({ ...PAY, ...(err?.holdId ? { retryOf: i % 2 ? err.holdId : undefined } : {}) }));
      expect(err.code).toBe("APPROVAL_REQUIRED");
    }
    expect(spark.sends).toEqual([]);
    expect(await files()).toHaveLength(1);
    expect(Object.keys(err).sort()).toEqual(["code", "earlier", "expiresAt", "holdId", "nextStep", "question", "reasons", "retryable", "untrusted"]);
    expect(Object.values(err).filter((v) => typeof v === "function")).toEqual([]);
    expect(`${err.message} ${err.nextStep} ${err.question}`).not.toMatch(/sparkbtcbot approve|--user-said|answerHold/);
    const names = [...Object.getOwnPropertyNames(SparkAgent.prototype), ...Object.getOwnPropertyNames(a), ...Object.getOwnPropertyNames(SparkAgent)];
    expect(names.filter((n) => /approve|answer|confirm(?!ed)|holds/i.test(n))).toEqual([]);
    for (const option of ["approve", "confirm", "userSaid", "holdId"]) {
      expect((await caught(a.transfer({ ...PAY, [option]: err.holdId }))).code).toBe("BAD_INPUT");
    }
  });

  it("D8: what will be refused is refused, not asked about", async () => {
    await writeLimits({ askAboveSats: 1000, maxPaymentSats: 50_000, allowedOps: ["spark_transfer"], allowedRecipients: [TO] });
    const refused = async (pay, want) => {
      expect(await caught(agent().transfer(pay))).toMatchObject(want);
      expect(await files()).toEqual([]);
    };
    await refused({ to: TO, amount: 50_001 }, { code: "LIMIT_DENIED", rule: "maxPaymentSats" });
    await refused({ to: testSparkAddress(NET, BOB), amount: 5000 }, { code: "LIMIT_DENIED", rule: "allowedRecipients" });
    await refused({ to: "sparkrt1nonsense", amount: 5000 }, { name: "SparkValidationError" });
    await refused({ to: testSparkAddress("MAINNET"), amount: 5000 }, { name: "SparkValidationError" });
    await refused({ to: testSparkInvoice(NET, { amount: 5000 }), amount: 5000 }, { code: "RECIPIENT_INVALID" });
    await refused({ to: TO, amount: 0 }, { code: "BAD_INPUT", field: "amount" });
    process.env.SPARK_DAILY_BUDGET_SATS = "4000";
    await refused(PAY, { code: "SPEND_BUDGET_EXCEEDED" });
    process.env.SPARK_DAILY_BUDGET_SATS = "100000";
    await writeLimits({ askAboveSats: 1000, allowedOps: ["lightning_pay"] });
    await refused(PAY, { code: "LIMIT_DENIED", rule: "allowedOps" });
    expect(spark.sends).toEqual([]);
  });

  it.each([["paid", "lost", 1], ["not paid", "never", 2]])("D9: a reply lost on a payment that was %s: same id, no question, one charge", async (_, step, sends) => {
    await askAbove();
    const id = await approved();
    spark.next = [step];
    const err = await caught(agent().transfer(PAY));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: id });
    expect(`${err.message} ${err.nextStep}`).not.toMatch(/nothing was sent/i);
    if (step === "never") expect((await caught(agent().transfer(PAY))).code).toBe("CONCURRENT_PAYMENT_ATTEMPT");
    later(3 * MIN);
    await agent().transfer(PAY);
    expect(spark.sends).toHaveLength(sends);
    expect(new Set(spark.sends.map((s) => s.transferId)).size).toBe(1);
    expect(spark.paid()).toBe(1);
    expect(await spent()).toBe(5000);
  });

  it("D9: proven not sent: the next id pays, unasked", async () => {
    await askAbove();
    await approved();
    spark.next = ["never"];
    await caught(agent().transfer(PAY));
    spark.gone.add(spark.sends[0].transferId);
    later(3 * MIN);
    await agent().transfer(PAY);
    expect(spark.sends[1].transferId).not.toBe(spark.sends[0].transferId);
    expect(spark.paid()).toBe(1);
    expect(await spent()).toBe(10_000); // the dead try stays counted, as before
  });

  it("D9b, D9c: a certain failure and a budget refusal keep the yes", async () => {
    await askAbove();
    const id = await approved();
    spark.next = [new SparkValidationError("Total target amount exceeds available balance")];
    expect((await caught(agent().transfer(PAY))).code).toBe("INSUFFICIENT_FUNDS");
    expect(await spent()).toBe(0);
    process.env.SPARK_DAILY_BUDGET_SATS = "4000";
    expect((await caught(agent().transfer(PAY))).code).toBe("SPEND_BUDGET_EXCEEDED");
    process.env.SPARK_DAILY_BUDGET_SATS = "100000";
    expect((await agent().heldPayments())[0]).toMatchObject({ holdId: id, state: "approved" });
    await agent().transfer(PAY);
    expect(spark.paid()).toBe(1);
  });

  it("D10: asking again near the end gives the question its full time back", async () => {
    await askAbove();
    const first = await caught(agent().transfer(PAY));
    later(first.expiresAt - Date.now() - 1000);
    const again = await caught(agent().transfer(PAY));
    expect(again.holdId).toBe(first.holdId);
    expect(again.expiresAt - Date.now()).toBe(first.expiresAt - T0);
  });

  it("D11: newer questions never push one out; the 101st is refused", async () => {
    await askAbove();
    const { holdId } = await caught(agent().transfer(PAY));
    for (let i = 1; i < 100; i++) await caught(agent().transfer({ ...PAY, amount: 5000 + i }));
    expect((await caught(agent().transfer({ ...PAY, amount: 9000 }))).code).toBe("APPROVALS_FULL");
    await yes(holdId);
    await agent().transfer(PAY);
    expect(spark.paid()).toBe(1);
  }, 60_000);

  it("D12: four callers on one yes: one payment; a deleted limits file refuses", async () => {
    await askAbove();
    await approved();
    const all = await Promise.allSettled([1, 2, 3, 4].map(() => agent().transfer(PAY)));
    expect(spark.paid()).toBe(1);
    expect(await spent()).toBe(5000);
    for (const r of all) if (r.status === "rejected") expect(r.reason.code).toBe("CONCURRENT_PAYMENT_ATTEMPT");
    await rm(process.env.SPARK_LIMITS_PATH);
    expect((await caught(agent().transfer({ ...PAY, amount: 1 }))).code).toBe("LIMITS_UNREADABLE");
  });

  it("D15: heldPayments() shows where each one stands; a dry run stores nothing", async () => {
    await askAbove();
    const preview = await agent().transfer({ ...PAY, dryRun: true });
    expect(preview.approval).toEqual({ needed: true, reasons: ["above_limit"], question: expect.stringContaining("5,000 sats") });
    expect((await agent().transfer({ ...PAY, amount: 10, dryRun: true })).approval).toEqual({ needed: false, reasons: [], question: null });
    expect(await agent().heldPayments()).toEqual([]);
    const err = await caught(agent().transfer(PAY));
    expect(preview.approval.question).toBe(err.question);
    const state = async () => (await agent().heldPayments()).map((h) => h.state);
    expect(await state()).toEqual(["pending"]);
    await yes(err.holdId);
    expect(await state()).toEqual(["approved"]);
    await agent().transfer(PAY);
    expect(await state()).toEqual(["sent"]);
    const [held] = await agent().heldPayments({ state: "sent" });
    expect(held).toMatchObject({ holdId: err.holdId, op: "spark_transfer", sentAt: T0, parts: [{ state: "sent", transferId: spark.sends[0].transferId }] });
    expect(held.payment).toContain(TO);
    expect(await agent().heldPayments({ state: "pending" })).toEqual([]);
  });

  it("D17: a rule set while the call runs asks, and a refusal set then refuses", async () => {
    reads.at.set(2, () => askAbove()); // 1: the gate; 2: right before the send
    expect((await caught(agent().transfer(PAY))).code).toBe("APPROVAL_REQUIRED");
    expect(reads.n).toBeGreaterThan(2);
    expect(await spent()).toBe(0);
    await writeLimits({ maxPaymentSats: 50_000 });
    reads.n = 0;
    reads.at.set(2, () => writeLimits({ maxPaymentSats: 10 }));
    expect(await caught(agent().transfer({ ...PAY, amount: 6000 }))).toMatchObject({ code: "LIMIT_DENIED", rule: "maxPaymentSats" });
    expect(await spent()).toBe(0);
    expect(spark.sends).toEqual([]);
  });

  it("D17: the same for an approved payment, whose yes is kept", async () => {
    await askAbove();
    const id = await approved();
    reads.n = 0;
    reads.at.set(2, () => askAbove(1000, { maxPaymentSats: 10 }));
    expect((await caught(agent().transfer(PAY))).code).toBe("LIMIT_DENIED");
    expect(await spent()).toBe(0);
    expect(spark.sends).toEqual([]);
    reads.at.clear();
    await askAbove();
    await agent().transfer(PAY);
    expect((await agent().heldPayments())[0]).toMatchObject({ holdId: id, state: "sent" });
  });
});

describe("the read and cancel methods, and status()", () => {
  it("waitForHeld returns when an answer is recorded, or at its time limit", async () => {
    vi.useRealTimers();
    await askAbove();
    const { holdId } = await caught(agent().transfer(PAY));
    expect(await agent().waitForHeld(holdId, { timeoutMs: 0 })).toMatchObject({ state: "pending" });
    const waiting = agent().waitForHeld(holdId, { timeoutMs: 10_000 });
    await yes(holdId);
    expect(await waiting).toMatchObject({ holdId, state: "approved" });
    expect(await agent().cancelHeld(holdId)).toMatchObject({ state: "approved" }); // an answer stands
    for (const f of [(a) => a.waitForHeld("h_0000000000000000"), (a) => a.cancelHeld("nope"), (a) => a.heldPayments({ state: "blocked" }), (a) => a.waitForHeld(holdId, { timeoutMs: "soon" })]) {
      expect((await caught(f(agent()))).code).toBe("BAD_INPUT");
    }
  });

  it("status() counts open holds, and reports one in doubt or unreadable without blocking", async () => {
    spark.wallet.getBalance = async () => ({ satsBalance: { available: 1n, owned: 1n, incoming: 0n }, tokenBalances: new Map() });
    const look = async () => {
      const s = await agent().status();
      return { ...s.approvals, usable: s.usable, problems: s.problems.filter((p) => /^(APPROVALS|PAYMENT)_/.test(p)) };
    };
    const base = { mode: "chat", enforcement: "asks", usable: true };
    await askAbove();
    await caught(agent().transfer(PAY));
    expect(await look()).toEqual({ ...base, open: 1, problems: [] });
    await approved({ ...PAY, amount: 6000 });
    spark.next = ["never"];
    await caught(agent().transfer({ ...PAY, amount: 6000 }));
    expect(await look()).toEqual({ ...base, open: 2, problems: ["PAYMENT_UNKNOWN_HELD"] });
    await writeFile(join(dir, "approvals", "h_00000000000000aa.json"), "{");
    expect(await look()).toEqual({ ...base, open: null, problems: ["APPROVALS_UNREADABLE"] });
    expect((await caught(agent().transfer({ ...PAY, amount: 1 }))).code).toBe("APPROVALS_UNREADABLE");
  });

  it("a closed agent sends nothing, approved or not", async () => {
    await askAbove();
    await approved();
    const a = agent();
    spark.wallet.cleanup = async () => {};
    await a.cleanup();
    for (const pay of [PAY, { ...PAY, amount: 1 }, { ...PAY, dryRun: true }]) expect((await caught(a.transfer(pay))).code).toBe("AGENT_CLOSED");
    expect(spark.sends).toEqual([]);
    expect((await createPaymentHolds().list())[0].state).toBe("approved");
  });

  it("refuses bad hold options before anything else", async () => {
    for (const [bad, field] of [[{ claims: { note: "x" } }, "claims"], [{ claims: { reason: 5 } }, "claims"], [{ again: "yes" }, "again"], [{ retryOf: 7 }, "retryOf"], [{ retryOf: "h_0000000000000000" }, "retryOf"]]) {
      expect(await caught(agent().transfer({ ...PAY, ...bad }))).toMatchObject({ code: "BAD_INPUT", field });
    }
    expect(spark.sends).toEqual([]);
  });
});

describe("a payment in doubt that is sent again", () => {
  const mine = (n) => `0190aaaa-bbbb-7ccc-8ddd-${String(n).padStart(12, "0")}`;
  /** In doubt, with nothing charged: a retry under the caller's id that the balance refuses. */
  const uncharged = async (amount, n) => {
    spark.next = [new SparkValidationError("Total target amount exceeds available balance")];
    const err = await caught(agent().transfer({ to: TO, amount, transferId: mine(n) }));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "EARLIER_SEND_UNRESOLVED" });
    expect(await spent()).toBe(0);
    return err.holdId;
  };

  it("is counted by the budget if its first try wasn't, once, and refused past the budget", async () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "10000";
    const [, second] = [await uncharged(9001, 1), await uncharged(9002, 2)];
    later(3 * MIN);
    await agent().transfer({ to: TO, amount: 9001 });
    expect(await spent()).toBe(9001);
    const err = await caught(agent().transfer({ to: TO, amount: 9002 }));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: second });
    expect(err.message).toMatch(/It wasn't sent again: .*10000-sat budget/);
    // Refused, not sent: asked again at once it says the same, not "running".
    expect(await caught(agent().transfer({ to: TO, amount: 9002 }))).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: second });
    expect(spark.paid()).toBe(1);
    expect(await spent()).toBe(9001);
  });

  it("a kill between the claim and the budget entry: the retry is counted", async () => {
    await askAbove();
    const holdId = await approved();
    spark.next = ["never"];
    await caught(agent().transfer(PAY));
    await rm(join(dir, "ledger.json")); // as if it had died before writing it
    later(3 * MIN);
    await agent().transfer(PAY);
    expect(await spent()).toBe(5000);
    expect((await createPaymentHolds().get(holdId)).state).toBe("sent");
  });

  it.each([
    ["maxPaymentSats", { maxPaymentSats: 100 }], ["allowedOps", { allowedOps: ["lightning_pay"] }],
    ["allowedRecipients", { allowedRecipients: [testSparkAddress(NET, BOB)] }],
  ])("%s set since stops it, and the error names it", async (rule, limits) => {
    spark.next = ["never"];
    const { holdId } = await caught(agent().transfer(PAY));
    later(3 * MIN);
    await writeLimits(limits);
    const err = await caught(agent().transfer(PAY));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", retryable: "check-first", holdId, rule });
    expect(err.nextStep).toContain(`forget ${holdId}`);
    expect(spark.sends).toHaveLength(1);
    // Looking is still allowed: once it shows as paid, that is the answer.
    const id = String(err.transferId);
    spark.ids.set(id, { id, totalValue: 5000, receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY });
    expect(await agent().transfer(PAY)).toMatchObject({ alreadySent: true, holdId });
  });

  it("the recipients allowlist and a daily budget set since stop it too", async () => {
    delete process.env.SPARK_DAILY_BUDGET_SATS; // so the first try was never counted
    spark.next = ["never"];
    await caught(agent().transfer(PAY));
    later(3 * MIN);
    allow.list = [testSparkAddress(NET, BOB)];
    expect(await caught(agent().transfer(PAY)).finally(() => { allow.list = null; })).toMatchObject({ code: "PAYMENT_COMMITTED", retryable: "check-first" });
    await writeLimits({ dailyBudgetSats: 1 });
    expect((await caught(agent().transfer(PAY))).code).toBe("PAYMENT_COMMITTED");
    expect(spark.sends).toHaveLength(1);
  });

  it("a rule set since asks, with who is paid, and the yes finishes it under its id", async () => {
    spark.next = ["never"];
    const { holdId, transferId } = await caught(agent().transfer(PAY));
    later(3 * MIN);
    await askAbove(0);
    const ask = await caught(agent().transfer(PAY));
    expect(ask).toMatchObject({ code: "APPROVAL_REQUIRED", holdId, reasons: ["above_limit"] });
    expect(ask.question).toContain(`to ${TO}?`);
    expect(spark.sends).toHaveLength(1);
    await yes(holdId);
    await agent().transfer(PAY);
    expect(String(spark.sends[1].transferId)).toBe(transferId);
    expect(await spent()).toBe(5000);
  });

  it("one whose yes ran out is asked about by address and price, not by key", async () => {
    vi.stubGlobal("fetch", async (url) => ({
      ok: true, status: 200, text: async () => "",
      json: async () => (String(url).includes("coinbase") ? { data: { currency: "BTC", rates: { USD: "100000" } } } : { time: Math.floor(Date.now() / 1000), USD: 100000 }),
    }));
    const a = () => new SparkAgent(spark.wallet, "MAINNET");
    const pay = { to: testSparkAddress("MAINNET"), amount: 5000 };
    spark.next = ["never"];
    await caught(a().transfer(pay));
    later(2 * HOUR);
    const { question } = await caught(a().transfer(pay));
    expect(question).toMatch(/Finish it\?/);
    expect(question).toContain(pay.to);
    expect(question).toMatch(/Send \$5\S* \(5,000 sats\) to/);
    expect(question).not.toContain(TEST_IDENTITY_PUBKEY);
  });
});

it("a no doesn't make a stranger known: only a payment sent after a yes does", async () => {
  // Paid with no rule asking, then asked about again, and declined.
  spark.next = ["never"];
  const { holdId, transferId } = await caught(agent().transfer(PAY));
  await writeLimits({ askNewRecipients: true });
  spark.gone.add(transferId);
  later(3 * MIN);
  expect(await caught(agent().transfer(PAY))).toMatchObject({ code: "APPROVAL_REQUIRED", holdId, reasons: ["new_recipient"] });
  spark.ids.set(transferId, { id: transferId, totalValue: 5000, receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY });
  await answerHold(holdId, { answer: "decline", userSaid: "no, I don't know them" });
  const file = join(dir, "approvals", `${holdId}.json`);
  const hold = JSON.parse(await readFile(file, "utf8"));
  hold.parts[0].state = "sent"; // as the paid part of a list is
  await writeFile(file, JSON.stringify(hold));
  expect((await caught(agent().transfer({ ...PAY, amount: 7 }))).reasons).toEqual(["new_recipient"]);
});

describe("who becomes known when a payment in doubt turns out paid", () => {
  const PAYEE = { network: NET, kind: "spark", id: TEST_IDENTITY_PUBKEY };
  const asksNew = { askAboveSats: 100, askNewRecipients: true };
  const known = () => createPaymentHolds().known();
  /** The yes to `limits`' question is used, and the reply is lost. */
  const lostUnder = async (limits) => {
    await writeLimits(limits);
    await approved();
    spark.next = ["never"];
    return (await caught(agent().transfer(PAY))).transferId;
  };
  const lands = async (id) => {
    spark.ids.set(id, { id, totalValue: 5000, receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY });
    expect(await agent().transfer(PAY)).toMatchObject({ alreadySent: true });
  };

  it.each([["removed meanwhile", true], ["never known", false]])("asked about as someone new, unanswered (%s): not known", async (_name, wasKnown) => {
    if (wasKnown) await createPaymentHolds().addKnown(PAYEE, { userSaid: "I know them" });
    const id = await lostUnder(wasKnown ? asksNew : { askAboveSats: 100 });
    if (wasKnown) expect(await createPaymentHolds().removeKnown(PAYEE)).toBe(true);
    await writeLimits(asksNew);
    later(61 * MIN);
    expect((await caught(agent().transfer(PAY))).reasons).toEqual(["above_limit", "new_recipient"]);
    await lands(id);
    expect(await known()).toEqual([]);
  });

  it("a yes to someone new, then asked for another reason: known, unless removed meanwhile", async () => {
    for (const [i, remove] of [false, true].entries()) {
      process.env.SPARK_APPROVALS_PATH = join(dir, `approvals-${i}`);
      spark = fakeWallet();
      const id = await lostUnder({ askNewRecipients: true });
      await askAbove(100);
      later(61 * MIN);
      expect((await caught(agent().transfer(PAY))).reasons).toEqual(["above_limit"]);
      if (remove) await createPaymentHolds().removeKnown(PAYEE);
      await lands(id);
      expect(await known()).toHaveLength(remove ? 0 : 1);
    }
  });
});
