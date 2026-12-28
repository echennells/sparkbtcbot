// fetchL402 and the user's yes: the payment hold says whether money left, the
// L402 record keeps the pass, and each agent here is a new process on the same
// disk. D13 is a defect of the first ask-first build: a yes for one page paid
// for another.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
const { l402HoldFileName } = await import("../../lib/l402-holds.js");
const { fakeLightning, invoice } = await import("../helpers/fake-lightning.js");

const T0 = 1_700_000_000_000; // in the past: see spark-agent-ask-first.test.js
const MIN = 60_000;
const URL_ = "https://api.example/paid?apiKey=SECRET";
const ENV = ["SPARK_LIMITS_PATH", "SPARK_LEAF_VAULT", "SPARK_DAILY_BUDGET_SATS", "SPARK_SPEND_LEDGER_PATH", "SPARK_LN_DEDUP_PATH", "SPARK_APPROVALS_PATH"];
const saved = {};
let dir;
let ln;
let site;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ask-first-l402-"));
  for (const k of ENV) saved[k] = process.env[k];
  Object.assign(process.env, {
    SPARK_LIMITS_PATH: join(dir, "limits.json"), SPARK_LEAF_VAULT: "off", SPARK_DAILY_BUDGET_SATS: "100000",
    SPARK_SPEND_LEDGER_PATH: join(dir, "ledger.json"), SPARK_LN_DEDUP_PATH: join(dir, "ln-dedup"), SPARK_APPROVALS_PATH: join(dir, "approvals"),
  });
  reads.n = 0;
  reads.at.clear();
  ln = fakeLightning();
  // A site that sells one request per pass, a fresh invoice per challenge.
  site = { price: 100, challenges: 0, passes: [], slow: [], down: 0, free: false };
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  vi.stubGlobal("fetch", async (_url, opts) => {
    const auth = opts?.headers?.Authorization;
    const resp = (status, body) => ({ status, headers: { get: () => "application/json" }, json: async () => body, text: async () => JSON.stringify(body) });
    if (site.free) return resp(200, { free: true });
    if (!auth) {
      const n = ++site.challenges;
      return resp(402, { invoice: invoice(`site ${n}`, { sats: site.price }), macaroon: `mac${n}` });
    }
    await site.slow.shift();
    site.passes.push(auth.split(" ")[1].split(":")[0]);
    return site.down-- > 0 ? resp(500, {}) : resp(200, { content: site.passes.length });
  });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  await rm(dir, { recursive: true, force: true });
});

const agent = () => new SparkAgent(ln.wallet, "REGTEST");
const get = (url = URL_, opts = {}) => agent().fetchL402(url, opts);
const caught = (p) => p.then((v) => { throw new Error(`resolved: ${JSON.stringify(v)}`); }, (e) => e);
const yes = (id) => answerHold(id, { answer: "approve", userSaid: "yes, buy it" });
const later = (ms) => vi.setSystemTime(Date.now() + ms);
const holds = (state) => createPaymentHolds().list({ state });
const spent = async () => (await agent().spendStatus()).spentSats;
const askAbove = (askAboveSats = 50, more = {}) => writeLimits({ askAboveSats, ...more });
const records = () => readdir(process.env.SPARK_L402_HOLDS_PATH).then((n) => n.filter((f) => f.endsWith(".json")), () => []);
const record = async (key = `GET ${URL_}`) => JSON.parse(await readFile(join(process.env.SPARK_L402_HOLDS_PATH, l402HoldFileName(key)), "utf8"));
const approved = async (...args) => {
  const { holdId } = await caught(get(...args));
  await yes(holdId);
  return holdId;
};
/** Approve, then pay with the answer lost in the way `what` says. */
const inDoubt = async (what) => {
  const holdId = await approved();
  ln.next = [what];
  expect(await caught(get())).toMatchObject({ code: "PAYMENT_COMMITTED", holdId, paid: true });
  return holdId;
};

describe("fetchL402, asking first", () => {
  it("no rule asks: bought as before, with no payment hold and no record left", async () => {
    await writeLimits({ allowedOps: ["lightning_pay"] });
    expect(await get()).toMatchObject({ paid: true, status: 200, amountSats: 100 });
    expect(await get()).toMatchObject({ paid: true });
    expect(await holds()).toEqual([]);
    expect(await records()).toEqual([]);
    expect(ln.received).toHaveLength(2);
  });

  it("one question, one yes, one payment; the query string is in no hold", async () => {
    await askAbove();
    const err = await caught(get(URL_, { claims: { reason: "weather" } }));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", reasons: ["above_limit"] });
    expect(err.question).toContain("Pay https://api.example for one GET request, plus request details?");
    expect(err.question).toContain("The price is 100 sats, at most 105 sats");
    expect(err.untrusted).toMatchObject({ path: "/paid", reason: "weather" });
    expect(await records()).toEqual([]);
    expect(await spent()).toBe(0);
    await yes(err.holdId);
    expect(await get()).toMatchObject({ paid: true, status: 200, amountSats: 100, data: { content: 1 } });
    expect(ln.received).toMatchObject([{ sats: 100 }]);
    expect(await spent()).toBe(104);
    expect(await records()).toEqual([]);
    const [hold] = await holds("sent");
    const file = await readFile(join(dir, "approvals", `${hold.id}.json`), "utf8");
    expect(file).not.toMatch(/SECRET|apiKey|mac\d|preimage/);
  });

  it("D13: the yes is for this request: another site, path, query, method or body asks", async () => {
    await askAbove();
    await approved();
    const others = [["https://other.example/paid?apiKey=SECRET"], ["https://api.example/other?apiKey=SECRET"], ["https://api.example/paid?item=B"],
      [URL_, { method: "POST" }], [URL_, { body: { item: "B" } }]];
    for (const args of others) expect((await caught(get(...args))).code).toBe("APPROVAL_REQUIRED");
    expect(ln.sends).toEqual([]);
  });

  it("the price may rise 5% on the same yes; more asks again and says so", async () => {
    await askAbove();
    await approved();
    site.price = 106;
    const err = await caught(get());
    expect(err.code).toBe("APPROVAL_REQUIRED");
    expect(err.question).toMatch(/price changed from at most 105 sats to 106 sats/);
    await yes(err.holdId);
    site.price = 111;
    expect(await get()).toMatchObject({ paid: true, amountSats: 111 });
  });

  it("D8: over maxAmountSats, over the fee cap or over the budget is refused before asking", async () => {
    await askAbove();
    expect((await caught(get(URL_, { maxAmountSats: 99 }))).code).toBe("AMOUNT_OVER_LIMIT");
    expect((await caught(get(URL_, { maxFeeSats: 1 }))).code).toBe("FEE_OVER_LIMIT");
    process.env.SPARK_DAILY_BUDGET_SATS = "50";
    expect((await caught(get())).code).toBe("SPEND_BUDGET_EXCEEDED");
    expect(await holds()).toEqual([]);
    expect(await records()).toEqual([]);
  });

  it("the ceiling never passes the caller's maxAmountSats", async () => {
    await askAbove();
    const err = await caught(get(URL_, { maxAmountSats: 102 }));
    expect(err.question).toContain("at most 102 sats");
  });

  it("free after all: the content, and no payment", async () => {
    await askAbove();
    await approved();
    site.free = true;
    expect(await get()).toEqual({ paid: false, data: { free: true } });
    expect(ln.sends).toEqual([]);
  });

  it("askNewRecipients asks about a site once; allowedRecipients still never refuses one", async () => {
    await writeLimits({ askNewRecipients: true, allowedRecipients: ["https://listed.example"] });
    expect(await get("https://listed.example/x")).toMatchObject({ paid: true });
    const err = await caught(get());
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", reasons: ["new_recipient"] });
    await yes(err.holdId);
    await get();
    expect(await get("https://api.example/another")).toMatchObject({ paid: true });
    await writeLimits({ allowedRecipients: ["sprt1someone"] });
    expect(await get("https://third.example/x")).toMatchObject({ paid: true });
  });

  it("the same page two minutes after delivery asks", async () => {
    await writeLimits({ askNewRecipients: true });
    await approved();
    await get();
    later(2 * MIN);
    const err = await caught(get());
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(err.question).toMatch(/You bought this 2 minutes ago\. Buy it again\?/);
    expect(ln.received).toHaveLength(1);
  });

  it("an hour later it is a new purchase with fresh content, from a site that is known by now", async () => {
    await writeLimits({ askNewRecipients: true });
    await approved();
    await get();
    later(60 * MIN);
    const again = await get();
    expect(again).toMatchObject({ paid: true, data: { content: 2 } });
    expect(again.alreadySent).toBeUndefined();
    expect(ln.received).toHaveLength(2);
  });
});

describe("a purchase that didn't finish", () => {
  it("paid, the site answered 500: the next process presents the pass and pays nothing", async () => {
    await askAbove();
    await approved();
    site.down = 3;
    expect(await caught(get())).toMatchObject({ code: "PAYMENT_COMMITTED", settled: true });
    expect(await records()).toHaveLength(1);
    expect(await get()).toMatchObject({ paid: false, recovered: true, status: 200 });
    expect(new Set(site.passes).size).toBe(1);
    expect(ln.received).toHaveLength(1);
    expect(await records()).toEqual([]);
  });

  it.each([["lost", 1], ["stuck", 1], ["never", 2]])("%s: the next process finishes the same invoice, no new challenge, charged once", async (what, sends) => {
    await askAbove();
    await inDoubt(what);
    const { challenges } = site;
    expect(await record()).toMatchObject({ state: "held" });
    later(3 * MIN);
    expect(await get()).toMatchObject({ status: 200, data: { content: 1 } });
    expect(site.challenges).toBe(challenges);
    expect(ln.sends).toHaveLength(sends);
    expect(ln.received).toHaveLength(1);
    expect(await spent()).toBe(104);
    expect(await records()).toEqual([]);
  });

  it("a payment still pending is held by its send id, and delivered once it settles", async () => {
    const { setTimeout: real } = globalThis;
    vi.stubGlobal("setTimeout", (fn) => real(fn, 0)); // it polls for a minute
    await askAbove();
    await approved();
    ln.next = ["pending"];
    expect(await caught(get())).toMatchObject({ code: "PAYMENT_COMMITTED" });
    expect(await record()).toMatchObject({ state: "held", sendId: "send-1" });
    ln.settle();
    expect(await get()).toMatchObject({ recovered: true, status: 200 });
    expect(ln.sends).toHaveLength(1);
  });

  it("the invoice expired unpaid: never paid; a new purchase asks", async () => {
    await askAbove();
    await inDoubt("never");
    later(63 * MIN);
    const err = await caught(get());
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(err.question).toMatch(/An earlier try at this payment didn't go through/);
    expect(ln.sends).toHaveLength(1);
    expect(await records()).toEqual([]);
  });

  it("a body that differs from the unfinished purchase's is refused, not paid for", async () => {
    await askAbove();
    await inDoubt("stuck");
    later(3 * MIN);
    expect(await caught(get(URL_, { body: { item: "B" } }))).toMatchObject({ code: "BAD_INPUT", field: "body" });
    expect(ln.received).toEqual([]);
  });

  it("refused before sending: nothing charged, no record left, the yes still good", async () => {
    await askAbove();
    await approved();
    const { SparkValidationError } = await import("@buildonspark/spark-sdk");
    ln.next = [new SparkValidationError("Total target amount exceeds available balance")];
    await caught(get());
    expect(await records()).toEqual([]);
    expect(await spent()).toBe(0);
    expect(await get()).toMatchObject({ paid: true });
  });

  it.each([["lost", 1], ["stuck", 0]])("the record is gone and Spark shows the payment (%s): not bought again", async (what, received) => {
    await askAbove();
    const holdId = await inDoubt(what);
    await unlink(join(process.env.SPARK_L402_HOLDS_PATH, l402HoldFileName(`GET ${URL_}`)));
    later(3 * MIN);
    expect(await caught(get())).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    expect(ln.received).toHaveLength(received);
    expect(ln.sends).toHaveLength(1);
  });

  it("the record is gone after it was written, and Spark knows nothing: that proves nothing, so no second invoice", async () => {
    await askAbove();
    const holdId = await inDoubt("never");
    await unlink(join(process.env.SPARK_L402_HOLDS_PATH, l402HoldFileName(`GET ${URL_}`)));
    later(3 * MIN);
    expect(await caught(get())).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    expect(ln.sends).toHaveLength(1);
  });

  it("no record was ever written (killed before it): nothing was sent, so the yes buys it", async () => {
    await askAbove();
    const holdId = await inDoubt("never");
    await unlink(join(process.env.SPARK_L402_HOLDS_PATH, l402HoldFileName(`GET ${URL_}`)));
    const file = join(process.env.SPARK_APPROVALS_PATH, `${holdId}.json`);
    const hold = JSON.parse(await readFile(file, "utf8"));
    delete hold.parts[0].recorded;
    await writeFile(file, JSON.stringify(hold));
    later(3 * MIN);
    expect(await get()).toMatchObject({ paid: true });
    expect(ln.received).toHaveLength(1);
  });

  it("two agents with one yes: one payment", async () => {
    await askAbove();
    await approved();
    const both = await Promise.allSettled([get(), get()]);
    expect(both.some((r) => r.status === "fulfilled" && r.value.status === 200)).toBe(true);
    expect(ln.received).toHaveLength(1);
  });

  it("a limit that asks appears right before an unasked payment: nothing sent, and it asks", async () => {
    // 1: the gate; 2: the payment's own check; 3: right before the send
    reads.at.set(3, () => askAbove());
    expect((await caught(get())).code).toBe("APPROVAL_REQUIRED");
    expect(ln.sends).toEqual([]);
    expect(await records()).toEqual([]);
    expect(await spent()).toBe(0);
  });

  it("in doubt with no limits set, then a rule: finished under its old id without a question", async () => {
    ln.next = ["stuck"];
    await caught(get());
    await askAbove();
    later(3 * MIN);
    expect(await get()).toMatchObject({ status: 200 });
    expect(ln.received).toHaveLength(1);
    expect(await holds()).toEqual([]);
  });
});

describe("forgetting", () => {
  const ways = [
    ["sparkbtcbot forget", (id) => answerHold(id, { answer: "forget", userSaid: "forget it" })],
    ["forgetL402(url)", () => expect(agent().forgetL402(URL_)).toBe(true)],
  ];
  it.each(ways)("%s: the next call asks, and nothing pays the old invoice", async (_name, forget) => {
    await askAbove();
    const holdId = await inDoubt("stuck");
    later(11 * MIN);
    await forget(holdId);
    const err = await caught(get());
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(err.question).toMatch(/You told me to forget/);
    expect((await createPaymentHolds().get(holdId)).why).toBe("forgotten");
    expect(ln.resumes.length + ln.received.length).toBe(0);
    expect(ln.sends).toHaveLength(1);
    await yes(err.holdId);
    expect(await get()).toMatchObject({ paid: true, macaroon: expect.not.stringMatching(/^mac2$/) });
    expect(ln.received).toHaveLength(1);
  });

  it.each(ways)("%s, and it turns out paid: its pass is presented, nothing is bought", async (_name, forget) => {
    await askAbove();
    const holdId = await inDoubt("stuck");
    later(11 * MIN);
    await forget(holdId);
    ln.settle(); // the payment service delivers it after all
    expect(await get()).toMatchObject({ paid: false, recovered: true, status: 200 });
    expect(ln.received).toHaveLength(1);
    expect(await records()).toEqual([]);
  });

  it("forgetL402 within ten minutes: still in doubt, never paid", async () => {
    await askAbove();
    await inDoubt("stuck");
    later(3 * MIN);
    expect(agent().forgetL402(URL_)).toBe(true);
    expect((await caught(get())).code).toBe("PAYMENT_COMMITTED");
    expect(ln.received).toEqual([]);
  });

  it("a paid pass the user dropped is bought again only on a new yes", async () => {
    await askAbove();
    await approved();
    site.down = 3;
    await caught(get());
    agent().forgetL402(URL_);
    expect((await caught(get())).code).toBe("APPROVAL_REQUIRED");
    expect(await records()).toEqual([]);
    expect(ln.received).toHaveLength(1);
  });
});

it("two purchases of one URL given up on keep a record each: neither yes buys twice", async () => {
  await askAbove();
  const buy = (item) => get(URL_, { method: "POST", body: { item } });
  for (const item of ["A", "B"]) {
    await yes((await caught(buy(item))).holdId);
    ln.next = ["never"];
    expect((await caught(buy(item))).code).toBe("PAYMENT_COMMITTED");
    expect(agent().forgetL402(URL_, { method: "POST" })).toBe(true);
    later(MIN);
  }
  expect((await records()).filter((f) => f.endsWith(".aside.json"))).toHaveLength(2);
  later(3 * MIN);
  expect((await caught(buy("A"))).code).toBe("PAYMENT_COMMITTED");
  expect(ln.sends).toHaveLength(2);
});

it("a slow delivery that ends late leaves the record of a purchase begun since alone", async () => {
  await askAbove();
  await approved();
  let arrive;
  site.slow = [new Promise((r) => { arrive = r; })];
  const slow = get();
  await vi.waitFor(() => expect(site.slow).toEqual([]));
  expect(await get()).toMatchObject({ recovered: true, status: 200 });
  later(MIN);
  await yes((await caught(get())).holdId);
  ln.next = ["never"];
  const { holdId } = await caught(get());
  const { invoice: second } = await record();
  arrive();
  expect(await slow).toMatchObject({ status: 200 });
  expect(await record()).toMatchObject({ holdId, invoice: second });
  later(3 * MIN);
  expect(await get()).toMatchObject({ status: 200 });
  expect(new Set(ln.sends.map((s) => s.invoice)).size).toBe(2);
  expect(ln.received).toHaveLength(2);
});

it("the yes covers the caller's headers, whose values are never stored or shown", async () => {
  await askAbove();
  const buy = (headers) => get("https://api.example/order", { headers });
  const ask = await caught(buy({ "X-Ship-To": "home", "X-Api-Key": "SECRETKEY" }));
  expect(ask.question).toContain("plus request details");
  expect(JSON.stringify([ask.question, ask.untrusted, await holds()])).not.toMatch(/SECRETKEY|X-Ship-To/i);
  await yes(ask.holdId);
  expect((await caught(buy({ "X-Ship-To": "elsewhere", "X-Api-Key": "SECRETKEY" }))).code).toBe("APPROVAL_REQUIRED");
  expect(await buy({ "x-api-key": "SECRETKEY", "x-ship-to": "home" })).toMatchObject({ paid: true });
  expect(ln.received).toHaveLength(1);
});

it("other headers finish a purchase already begun, and never start one on its yes", async () => {
  await askAbove();
  const buy = (n) => get("https://api.example/order", { headers: { "X-Nonce": String(n) } });
  await yes((await caught(buy(1))).holdId);
  ln.next = ["stuck"];
  const { transferId } = await caught(buy(1));
  later(3 * MIN);
  ln.next = [];
  expect(await buy(2)).toMatchObject({ status: 200 });
  expect(ln.sends).toHaveLength(1);
  later(10 * MIN);

  await yes((await caught(buy(3))).holdId);
  ln.next = ["never"];
  const err = await caught(buy(3));
  expect(err.transferId).not.toBe(transferId);
  ln.gone.add(err.transferId);
  later(3 * MIN);
  expect((await caught(buy(4))).code).toBe("CONCURRENT_PAYMENT_ATTEMPT");
  expect((await caught(buy(4))).code).toBe("APPROVAL_REQUIRED");
  expect(ln.sends).toHaveLength(2);
});
