// Tokens, withdrawals and Spark invoices and the user's yes, end to end on the
// chat approver, as spark-agent-ask-first.test.js does it for transfer().
// Payments are counted at a fake Spark. Token sends and withdrawals have no id
// the sender chose: one in doubt is found in the history or not at all. The
// D numbers are defects of the first ask-first build.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SparkRequestError, SparkSendOutcomeUnknownError, SparkTransferIdInUseError, SparkValidationError, decodeBech32mTokenIdentifier, encodeBech32mTokenIdentifier, encodeSparkAddress } from "@buildonspark/spark-sdk";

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
const { CHECK_FIRST_TAIL } = await import("../../lib/agent-errors.js");
const { testSparkAddress, TEST_IDENTITY_PUBKEY } = await import("../helpers/spark-address.js");
const { exitTx, L1_ADDRESS, L1_SCRIPT, OTHER_SCRIPT } = await import("../helpers/exit-tx.js");

const NET = "REGTEST";
const ME = "03ce065a94550dc63c368fe87e74d142530881df41c51d8adfb5a98aee3ed74248";
const BOB = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const TO = testSparkAddress(NET);
const L1 = L1_ADDRESS[NET];
const token = (n) => encodeBech32mTokenIdentifier({ tokenIdentifier: new Uint8Array(32).fill(n), network: NET });
const [T7, T8] = [token(7), token(8)];
const T0 = 1_700_000_000_000; // in the past: see spark-agent-ask-first.test.js
const MIN = 60_000;
const HOUR = 60 * MIN;

const ENV = ["SPARK_LIMITS_PATH", "SPARK_LEAF_VAULT", "SPARK_DAILY_BUDGET_SATS", "SPARK_SPEND_LEDGER_PATH", "SPARK_APPROVALS_PATH"];
const saved = {};
let dir;
let spark;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ask-others-"));
  for (const k of ENV) saved[k] = process.env[k];
  Object.assign(process.env, {
    SPARK_LIMITS_PATH: join(dir, "limits.json"), SPARK_LEAF_VAULT: "off", SPARK_DAILY_BUDGET_SATS: "100000",
    SPARK_SPEND_LEDGER_PATH: join(dir, "ledger.json"), SPARK_APPROVALS_PATH: join(dir, "approvals"),
  });
  reads.n = 0;
  reads.at.clear();
  spark = fakeSpark();
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  await rm(dir, { recursive: true, force: true });
});

const bytes = (h) => new Uint8Array(Buffer.from(h, "hex"));
const hang = () => new Error("socket hang up");
const [MINE, BOBS] = ["d1".repeat(32), "d2".repeat(32)];
const spends = (h) => ({ $case: "transferInput", transferInput: { outputsToSpend: [{ prevTokenTransactionHash: bytes(h), prevTokenTransactionVout: 0 }] } });
const lowBalance = () => new SparkValidationError("Total target amount exceeds available balance", {});
const lowTokens = () => new SparkValidationError("Insufficient token amount", {});
const invoice = (n, { amount = 1000, asset, expiresAt, to = TEST_IDENTITY_PUBKEY } = {}) => encodeSparkAddress({
  identityPublicKey: to, network: NET,
  sparkInvoiceFields: {
    version: 1, id: new Uint8Array(16).fill(n), ...(expiresAt ? { expiryTime: new Date(expiresAt) } : {}),
    paymentType: asset
      ? { $case: "tokensPayment", tokensPayment: { tokenIdentifier: decodeBech32mTokenIdentifier(asset, NET).tokenIdentifier, amount: new Uint8Array([amount]) } }
      : { $case: "satsPayment", satsPayment: { amount } },
  },
});

// `next`: what the next sends do. "lost": it went through, the reply never
// came. "never": it didn't, and nobody knows. "open": it began and isn't
// finished. An Error: thrown before anything was sent.
function fakeSpark() {
  const w = { next: [], calls: [], tokenTxs: [], exits: [], ids: new Map(), invoices: new Map(), gone: new Set(), fee: 200, quotes: 0, feeAt: new Map(), attached: true };
  let made = 0;
  const hex = (n) => n.toString(16).padStart(64, "0");
  const step = () => {
    const s = w.next.shift() ?? "ok";
    if (s instanceof Error) throw s;
    return s;
  };
  const tokenSend = (outputs, invoices = []) => {
    w.calls.push(outputs);
    const s = step();
    if (s === "never") throw hang();
    const hash = hex(++made);
    w.tokenTxs.push({
      hash, status: s === "open" ? 1 : 2, invoices: w.attached ? invoices : [], for: invoices,
      outputs: outputs.map(([to, asset, amount]) => ({ ownerPublicKey: bytes(to), tokenIdentifier: decodeBech32mTokenIdentifier(asset, NET).tokenIdentifier, tokenAmount: bytes(BigInt(amount).toString(16).padStart(32, "0")) })),
    });
    if (s !== "ok") throw hang();
    return hash;
  };
  const keyOf = (address) => (address === TO ? TEST_IDENTITY_PUBKEY : BOB);
  w.wallet = {
    getSparkAddress: async () => testSparkAddress(NET, ME),
    getIdentityPublicKey: async () => ME,
    getBalance: async () => ({
      satsBalance: { available: 1_000_000n, owned: 1_000_000n, incoming: 0n },
      tokenBalances: new Map([[T7, { ownedBalance: 10n ** 20n, tokenMetadata: { tokenName: "Seven", tokenTicker: "SVN `ok`", decimals: 2 } }]]),
    }),
    transferTokens: async (o) => tokenSend([[keyOf(o.receiverSparkAddress), o.tokenIdentifier, o.tokenAmount]]),
    batchTransferTokens: async (list) => tokenSend(list.map((o) => [keyOf(o.receiverSparkAddress), o.tokenIdentifier, o.tokenAmount])),
    queryTokenTransactionsWithFilters: async () => ({
      tokenTransactionsWithStatus: w.tokenTxs.map((t) => ({ tokenTransactionHash: bytes(t.hash), status: t.status, tokenTransaction: { tokenInputs: spends(t.spends ?? MINE), tokenOutputs: t.outputs, invoiceAttachments: t.invoices.map((sparkInvoice) => ({ sparkInvoice })) } })),
      pageResponse: { hasPreviousPage: false },
    }),
    // What the sends above spend: one output of this wallet's, and one of Bob's.
    queryTokenTransactionsByTxHashes: async (list) => ({
      tokenTransactionsWithStatus: [[MINE, ME], [BOBS, BOB]].filter(([h]) => list.includes(h)).map(([h, owner]) => ({ tokenTransactionHash: bytes(h), status: 2, tokenTransaction: { tokenOutputs: [{ ownerPublicKey: bytes(owner) }] } })),
    }),

    getWithdrawalFeeQuote: async () => {
      const fee = w.feeAt.get(++w.quotes) ?? w.fee;
      if (fee instanceof Error) throw fee;
      const part = (n) => ({ originalValue: n });
      return { id: `q${w.quotes}`, ...Object.fromEntries(["Fast", "Medium", "Slow"].flatMap((s) => [[`userFee${s}`, part(fee)], [`l1BroadcastFee${s}`, part(0)]])) };
    },
    withdraw: async (args) => {
      w.calls.push(args);
      const s = step();
      if (s === "never") throw hang();
      const n = ++made;
      const tx = exitTx([[OTHER_SCRIPT, 999_999], [L1_SCRIPT, args.amountSats - args.feeAmountSats]], n);
      w.exits.unshift({ id: `r${n}`, status: s === "open" ? w.openStatus ?? "INITIATED" : "TX_BROADCASTED", ...tx, transfer: { sparkId: `t${n}` }, sats: args.amountSats });
      if (s !== "ok") throw hang();
      return w.exits[0];
    },
    getTransfers: async (limit, offset) => ({ transfers: w.exits.map((x) => ({ id: x.transfer.sparkId, type: "COOPERATIVE_EXIT", transferDirection: "OUTGOING", status: "TRANSFER_STATUS_COMPLETED", totalValue: x.sats })).slice(offset, offset + limit), offset }),
    getUserRequests: async () => ({ entities: w.exits, pageInfo: { hasNextPage: false } }),

    fulfillSparkInvoice: async (list) => {
      w.calls.push(list);
      const res = { satsTransactionSuccess: [], satsTransactionErrors: [], tokenTransactionSuccess: [], tokenTransactionErrors: [], invalidInvoices: [] };
      const read = list.map((e) => ({ ...e, ...spark.known.get(e.invoice) }));
      for (const e of read) if (e.expiresAt && e.expiresAt <= Date.now()) res.invalidInvoices.push({ invoice: e.invoice, error: new SparkValidationError("Invoice expired", {}) });
      if (res.invalidInvoices.length) return res;
      const tokens = new Map();
      for (const e of read) {
        if (e.asset) { tokens.set(e.asset, [...(tokens.get(e.asset) ?? []), e]); continue; }
        const s = step();
        const id = e.transferId ?? `00000000-0000-7000-8000-${String(++made).padStart(12, "0")}`;
        const receipt = { id, totalValue: e.amount, receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY, senders: [{ identityPublicKey: ME }], sparkInvoice: e.invoice };
        const fail = (error) => res.satsTransactionErrors.push({ invoice: e.invoice, error });
        if (w.ids.has(id)) fail(new SparkTransferIdInUseError(id, w.ids.get(id), hang()));
        else if (w.invoices.has(e.invoice)) fail(new SparkSendOutcomeUnknownError(id, new Error("FAILED_PRECONDITION: invoice has already been paid")));
        else if (s === "never") fail(new SparkSendOutcomeUnknownError(id, hang()));
        else {
          w.ids.set(id, receipt);
          w.invoices.set(e.invoice, id);
          if (s === "lost") fail(new SparkSendOutcomeUnknownError(id, hang()));
          else res.satsTransactionSuccess.push({ invoice: e.invoice, transferResponse: receipt });
        }
      }
      for (const [asset, es] of tokens) {
        try {
          const txid = tokenSend(es.map((e) => [TEST_IDENTITY_PUBKEY, asset, e.amount]), es.map((e) => e.invoice));
          w.calls.pop();
          res.tokenTransactionSuccess.push({ tokenIdentifier: asset, invoices: es.map((e) => e.invoice), txid });
        } catch (error) {
          w.calls.pop();
          res.tokenTransactionErrors.push({ tokenIdentifier: asset, invoices: es.map((e) => e.invoice), error });
        }
      }
      return res;
    },
    querySparkInvoices: async (list) => ({
      invoiceStatuses: list.flatMap((i) => w.tokenTxs.filter((t) => t.for.includes(i)).map((t) => ({ invoice: i, status: 2, transferType: { $case: "tokenTransfer", tokenTransfer: { finalTokenTransactionHash: bytes(t.hash) } } }))).concat(list.filter((i) => w.invoices.has(i)).map((i) => ({ invoice: i, status: 2, transferType: { $case: "satsTransfer", satsTransfer: { transferId: bytes(w.invoices.get(i).replaceAll("-", "")) } } }))),
    }),
    getTransfer: async (id) => w.ids.get(id),
    resolveSendOutcome: async (id) => (w.ids.has(id) ? { kind: "committed", transfer: w.ids.get(id) } : { kind: w.gone.has(id) ? "notSent" : "unknown" }),
  };
  w.known = new Map();
  return w;
}
/** An invoice the fake can read. */
const bill = (n, more = {}) => {
  const i = invoice(n, more);
  spark.known.set(i, { amount: more.amount ?? 1000, asset: more.asset, expiresAt: more.expiresAt });
  return { invoice: i };
};

const agent = () => new SparkAgent(spark.wallet, NET);
const caught = (p) => p.then((v) => { throw new Error(`resolved: ${JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x))}`); }, (e) => e);
const yes = (id) => answerHold(id, { answer: "approve", userSaid: "yes, send it" });
const later = (ms) => vi.setSystemTime(Date.now() + ms);
const files = () => readdir(join(dir, "approvals")).then((n) => n.filter((f) => /^h_.*\.json$/.test(f)), () => []);
const holdOf = (id) => createPaymentHolds().get(id);
const spent = async () => (await agent().spendStatus()).spentSats;
const approve = async (call) => {
  const err = await caught(call());
  expect(err.code).toBe("APPROVAL_REQUIRED");
  await yes(err.holdId);
  return err;
};

const SEVEN = { tokenIdentifier: T7, amount: 5n, to: TO };
const EXIT = { to: L1, amount: 50_000 };
// Each method, once: how it is called, how many payments left, and the limits that make it ask.
const CALLS = {
  transferTokens: { call: (o) => agent().transferTokens({ ...SEVEN, ...o }), left: () => spark.tokenTxs.length, low: lowTokens, id: (r) => r.id },
  batchTransferTokens: {
    call: (o) => agent().batchTransferTokens([{ tokenIdentifier: T7, amount: 5n, to: TO }, { tokenIdentifier: T8, amount: 6n, to: testSparkAddress(NET, BOB) }], o),
    left: () => spark.tokenTxs.length, low: lowTokens, id: (r) => r.id,
  },
  withdraw: { call: (o) => agent().withdraw({ ...EXIT, ...o }), left: () => spark.exits.length, low: lowBalance, id: (r) => r.coopExitTxid, sats: 50_000 },
  fulfillInvoice: { call: (o) => agent().fulfillInvoice([bill(1)], o), left: () => spark.ids.size, low: lowBalance, id: (r) => r.satsTransactionSuccess[0].transferResponse.id, sats: 1000 },
};
const NO_ID = ["transferTokens", "batchTransferTokens", "withdraw"];
const each = Object.keys(CALLS);
const askAll = () => writeLimits({ askAboveSats: 0, tokens: { [T7]: { askAbove: "0" }, [T8]: { askAbove: "0" } } });

describe.each(each)("%s: what every method does", (name) => {
  const { call, left, low, id, sats = 0 } = CALLS[name];

  it("no limits: pays each time it is called (an invoice: once), and leaves no hold", async () => {
    await call();
    if (name !== "fulfillInvoice") await call();
    expect(left()).toBe(name === "fulfillInvoice" ? 1 : 2);
    expect(await files()).toEqual([]);
  });

  it("D1, D15: asks, sends nothing until the yes, then pays once; a repeat gives the first payment", async () => {
    await askAll();
    const preview = await call({ dryRun: true });
    expect(preview.approval).toMatchObject({ needed: true, reasons: ["above_limit"] });
    expect(await files()).toEqual([]);
    const err = await caught(call({ claims: { reason: "rent" } }));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", retryable: "no", question: preview.approval.question });
    expect(JSON.stringify(err)).not.toMatch(/userSaid|confirmCode/);
    for (let i = 0; i < 3; i++) expect((await caught(call())).holdId).toBe(err.holdId);
    expect(spark.calls).toEqual([]);
    expect(await spent()).toBe(0);

    await yes(err.holdId);
    await call();
    later(MIN);
    const again = await call();
    expect(again).toMatchObject({ alreadySent: true, sentAt: T0, holdId: err.holdId });
    expect(id(again)).toEqual(expect.any(String));
    expect(left()).toBe(1);
    expect(await spent()).toBe(sats);
  });

  it.each([false, true])("D9: went through and the reply was lost: the same call finds it, sends nothing, asks nothing (asked before: %s)", async (asked) => {
    if (asked) {
      await askAll();
      await approve(call);
    }
    spark.next = ["lost"];
    const err = await caught(call());
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: expect.stringMatching(/^h_/) });
    later(3 * MIN);
    expect(await call()).toMatchObject({ alreadySent: true, holdId: err.holdId });
    expect(left()).toBe(1);
    expect(spark.calls).toHaveLength(1);
    expect(await spent()).toBe(sats);
  });

  it("D9b, D9c: low balance and a spent budget keep the yes: after a top-up the same call pays, once", async () => {
    await askAll();
    const { holdId } = await approve(call);
    spark.next = [low(), low()];
    for (let i = 0; i < 2; i++) expect((await caught(call())).code).toBe("INSUFFICIENT_FUNDS");
    expect(await holdOf(holdId)).toMatchObject({ state: "approved" });
    expect(await spent()).toBe(0);
    if (sats) {
      process.env.SPARK_DAILY_BUDGET_SATS = String(sats - 1);
      expect((await caught(call())).code).toBe("SPEND_BUDGET_EXCEEDED");
      process.env.SPARK_DAILY_BUDGET_SATS = "100000";
    }
    await call();
    expect(left()).toBe(1);
    expect(await spent()).toBe(sats);
  });

  it("D12: four callers on one yes: one payment", async () => {
    await askAll();
    await approve(call);
    const all = await Promise.allSettled([call(), call(), call(), call()]);
    expect(all.some((r) => r.status === "fulfilled")).toBe(true);
    expect(left()).toBe(1);
    expect(await spent()).toBe(sats);
  });

  it("D17: a rule set while the call runs asks, and sends nothing", async () => {
    reads.at.set(sats ? 3 : 2, askAll); // the last read before the send: a sats one also reads the daily limit
    expect((await caught(call())).code).toBe("APPROVAL_REQUIRED");
    expect(spark.calls).toEqual([]);
    expect(await spent()).toBe(0);
  });

  it("D8: a bad option or a disallowed recipient refuses, with no question", async () => {
    await askAll();
    for (const o of [{ again: "yes" }, { claims: { approved: "yes" } }, { retryOf: 5 }]) expect((await caught(call(o))).code).toBe("BAD_INPUT");
    await writeLimits({ askAboveSats: 0, allowedRecipients: [testSparkAddress(NET, ME)], tokens: { [T7]: { askAbove: "0" } } });
    for (const o of [{ dryRun: true }, {}]) expect(await caught(call(o))).toMatchObject({ code: "LIMIT_DENIED", rule: "allowedRecipients" });
    expect(await files()).toEqual([]);
    expect(spark.calls).toEqual([]);
  });

  it("repeated after payment, it gives the earlier result even when it could no longer be paid", async () => {
    await askAll();
    await approve(call);
    await call();
    process.env.SPARK_DAILY_BUDGET_SATS = "1";
    spark.fee = new Error("no quote");
    expect(await call()).toMatchObject({ alreadySent: true });
  });
});

describe.each(NO_ID)("%s: no id to look up", (name) => {
  const { call, left } = CALLS[name];

  it("began and isn't finished: found, never offered again, however long it takes", async () => {
    spark.next = ["open"];
    spark.openStatus = "FUTURE_VALUE";
    const { holdId } = await caught(call());
    for (const wait of [3 * MIN, 20 * MIN, 30 * HOUR]) {
      later(wait);
      const err = await caught(call());
      expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
      expect(err.message).toMatch(/was found, but it isn't finished/);
    }
    expect(left()).toBe(1);
    expect(spark.calls).toHaveLength(1);
  });

  it("not in the history: never sent again by itself; after ten minutes the user is asked", async () => {
    spark.next = ["never"];
    const { holdId } = await caught(call());
    later(3 * MIN);
    expect(await caught(call())).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    later(10 * MIN);
    const ask = await caught(call());
    expect(ask).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(ask.question).toMatch(/It may still go through, and then they would be paid twice\. Send it again anyway\?/);
    expect(spark.calls).toHaveLength(1);
    await yes(ask.holdId);
    await call();
    expect(left()).toBe(1);
  });

  it("killed between the claim and the hold: reads as unsettled, and isn't sent again", async () => {
    await askAll();
    const { holdId } = await approve(call);
    await writeFile(join(dir, "approvals", `${holdId}.0.1.claim`), JSON.stringify({ sender: { pid: 999_999_999, host: "gone", token: "x", at: Date.now() }, baseline: null }));
    later(3 * MIN);
    expect(await caught(call())).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    expect(spark.calls).toEqual([]);
  });

  it("a deliberate second payment isn't taken for the first one, nor the first for it", async () => {
    await call();
    spark.next = ["lost"];
    await caught(call({ again: true }));
    later(3 * MIN);
    const found = await call();
    expect(CALLS[name].id(found)).toBe(name === "withdraw" ? spark.exits[0].coopExitTxid : spark.tokenTxs[1].hash);
    expect(left()).toBe(2);
  });
});

describe("tokens", () => {
  it("D2: a yes for 5 of one token covers neither 6 of it nor another token; the question shows both", async () => {
    await askAll();
    const err = await approve(() => agent().transferTokens(SEVEN));
    expect(err.question).toContain(`0.05 of token ${T7} (5 base units) to ${TO}`);
    expect(err.untrusted).toEqual({ tokenTicker: "SVN ok" });
    expect(err.question).not.toContain("SVN");
    for (const other of [{ amount: 6n }, { tokenIdentifier: T8 }, { to: testSparkAddress(NET, BOB) }]) {
      expect((await caught(agent().transferTokens({ ...SEVEN, ...other }))).code).toBe("APPROVAL_REQUIRED");
    }
    expect(spark.calls).toEqual([]);
  });

  it("D14: with only a sats limit set, a token without a limit of its own asks", async () => {
    await writeLimits({ askAboveSats: 1000 });
    expect(await caught(agent().transferTokens(SEVEN))).toMatchObject({ code: "APPROVAL_REQUIRED", reasons: ["unlisted_token"] });
  });

  it("D14: a token's cap and ask-above work above 2^53, to the last unit, over the whole batch", async () => {
    await writeLimits({ tokens: { [T7]: { maxPayment: "9007199254740995", askAbove: "9007199254740993" } } });
    const batch = (...amounts) => agent().batchTransferTokens(amounts.map((amount) => ({ tokenIdentifier: T7, amount, to: TO })));
    await batch(9007199254740992n, 1n);
    expect((await caught(batch(9007199254740992n, 2n))).code).toBe("APPROVAL_REQUIRED");
    expect(await caught(batch(9007199254740992n, 4n))).toMatchObject({ code: "LIMIT_DENIED", rule: "tokens" });
    expect(spark.calls).toHaveLength(1);
    expect(spark.calls[0].map((o) => o[2])).toEqual([9007199254740992n, 1n]);
  });

  it("a batch is one question and one transaction, whatever tokens it moves", async () => {
    await askAll();
    const err = await approve(CALLS.batchTransferTokens.call);
    expect(err.question).toMatch(/^Send these 2 payments\?/);
    expect(await holdOf(err.holdId)).toMatchObject({ parts: [{ legs: [0, 1] }] });
    expect(await CALLS.batchTransferTokens.call()).toBe(spark.tokenTxs[0].hash);
    expect(spark.calls).toHaveLength(1);
  });

  it("an address that can't be read is refused before any question", async () => {
    await askAll();
    expect((await caught(agent().transferTokens({ ...SEVEN, to: `${TO}x` }))).code).toBe("RECIPIENT_INVALID");
    expect((await caught(agent().transferTokens({ ...SEVEN, to: invoice(1) }))).code).toBe("RECIPIENT_INVALID");
    expect(await files()).toEqual([]);
  });
});

describe("withdraw", () => {
  const exit = (o) => agent().withdraw({ ...EXIT, ...o });
  const askSats = (more) => writeLimits({ askAboveSats: 1000, ...more });

  it("D7: the quote comes before the question, which shows the fee, the most it may be and what arrives", async () => {
    await askSats();
    const err = await caught(exit());
    expect(err.question).toContain(`to ${L1}? The fee is about 200 sats and comes out of that, at most 250 sats, so they receive at least 49,750 sats.`);
    expect(await holdOf(err.holdId)).toMatchObject({ intent: { max: { feeSats: "250" }, rail: { speed: "MEDIUM", feeFrom: "amount" } } });
    // The caller's own cap is lower.
    expect((await caught(exit({ amount: 40_000, maxFeeSats: 220 }))).question).toContain("at most 220 sats");
  });

  it("D7, D7b: a fee above the one agreed to asks again, and the old yes is worth nothing", async () => {
    await askSats();
    for (const fee of [251, 4_500]) {
      spark.fee = 200;
      const { holdId } = await approve(exit);
      spark.fee = fee;
      const err = await caught(exit());
      expect(err).toMatchObject({ code: "APPROVAL_REQUIRED" });
      expect(err.holdId).not.toBe(holdId);
      expect(err.question).toMatch(/^The fee changed from at most \d+ sats to /);
      expect((await caught(yes(holdId))).code).toBe("APPROVAL_SUPERSEDED");
      later(MIN);
    }
    spark.fee = 45_000;
    expect((await caught(exit())).code).toBe("FEE_OVER_LIMIT");
    expect(spark.calls).toEqual([]);
  });

  it("a fee that rises within what was agreed is sent, bound to the new quote", async () => {
    await askSats();
    await approve(exit);
    spark.fee = 250;
    await exit();
    expect(spark.calls).toMatchObject([{ amountSats: 50_000, feeAmountSats: 250, feeQuoteId: `q${spark.quotes}`, exitSpeed: "MEDIUM", onchainAddress: L1 }]);
  });

  it("the fee is read once more right before sending: above the most agreed to, it asks", async () => {
    await askSats();
    await approve(exit);
    spark.feeAt.set(spark.quotes + 2, 300); // after the gate's
    spark.fee = 300;
    spark.feeAt.set(spark.quotes + 1, 200);
    const err = await caught(exit());
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(err.question).toMatch(/to 300 sats/);
    expect(spark.calls).toEqual([]);
    expect(await spent()).toBe(0);
  });

  it.each([true, false])("the payout check failing before anything is signed means a new quote, not a doubt (asked: %s)", async (asked) => {
    if (asked) { await askSats(); await approve(exit); }
    const moved = () => new SparkValidationError("SSP cooperative exit transaction does not pay the requested withdrawal address for the expected amount", {});
    spark.next = [moved()];
    await exit();
    expect(spark.calls).toHaveLength(2);
    expect(spark.calls[1].feeQuoteId).not.toBe(spark.calls[0].feeQuoteId);
    expect(await spent()).toBe(50_000);
    expect(spark.exits).toHaveLength(1);
  });

  it("other refusals before the signature are proven not sent, without a loop", async () => {
    spark.next = [new Error("Failed to request coop exit")];
    const err = await caught(exit());
    expect(err).toMatchObject({ code: "SPARK_REFUSED" });
    expect(err.nextStep).toMatch(/^Nothing was sent/);
    expect(spark.calls).toHaveLength(1);
    expect(await spent()).toBe(0);
    expect(await files()).toEqual([]);
  });

  // Hosted REGTEST, 2026-12-28: what the service answers while it still holds
  // the request whose payout check failed. It read as "may have gone through".
  it.each([true, false])("the service still holding the request with the old fee: not sent, not a doubt, and the same call pays later (asked: %s)", async (asked) => {
    const holdId = asked ? (await askSats(), (await approve(exit)).holdId) : undefined;
    const busy = () => new SparkRequestError("Failed to execute GraphQL query", {
      method: "POST", error: new Error('Request RequestCoopExit failed. [{"message":"One user can only have one coop exit request at a time.","extensions":{"error_name":"SparkRequestAlreadyExistException"}}]'),
    });
    spark.next = [new SparkValidationError("SSP cooperative exit transaction does not pay the requested withdrawal address for the expected amount", {}), busy()];
    const err = await caught(exit());
    expect(err).toMatchObject({ code: "SPARK_REFUSED", nextStep: expect.stringMatching(/^Nothing was sent by this call: .*one at a time/) });
    expect(spark.calls).toHaveLength(2);
    expect(await spent()).toBe(0);
    if (asked) expect(await holdOf(holdId)).toMatchObject({ state: "approved" });
    else expect(await files()).toEqual([]);
    await exit(); // no wait, no second yes
    expect(spark.exits).toHaveLength(1);
    expect(await spent()).toBe(50_000);
  });

  // Funded REGTEST, 2026-12-28: it said "payment intent: legs[0].to.id is not a valid l1 recipient".
  it.each([true, false])("another network's address is refused in the caller's words, before a quote (asking: %s)", async (asking) => {
    if (asking) await askSats();
    for (const to of [L1_ADDRESS.MAINNET, `sp1q${"q".repeat(112)}`]) {
      expect(await caught(exit({ to }))).toMatchObject({ code: "RECIPIENT_INVALID", field: "to", message: `SparkAgent.withdraw: "${to}" is not a REGTEST Bitcoin address. Nothing was sent.` });
    }
    expect(spark.quotes).toBe(0);
    expect(spark.calls).toEqual([]);
  });

  it("in doubt, then the same with another speed: the first one is looked for, and no second is sent", async () => {
    await askSats();
    await approve(exit);
    spark.next = ["never"];
    const { holdId } = await caught(exit());
    later(3 * MIN);
    expect(await caught(exit({ speed: "FAST" }))).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    expect(spark.calls).toHaveLength(1);
  });

  it("no exit record comes back: in doubt, and found afterwards", async () => {
    await askSats();
    await approve(exit);
    const real = spark.wallet.withdraw;
    spark.wallet.withdraw = async (a) => { await real(a); return null; };
    expect((await caught(exit())).code).toBe("PAYMENT_COMMITTED");
    later(3 * MIN);
    expect(await exit()).toMatchObject({ alreadySent: true, coopExitTxid: spark.exits[0].coopExitTxid, transferId: spark.exits[0].transfer.sparkId });
  });

  it("D8: an address the SDK can't read is refused, not asked about; a silent payment address may ask", async () => {
    await askSats();
    expect((await caught(exit({ to: `${L1.slice(0, -1)}q` }))).code).toBe("RECIPIENT_INVALID");
    expect((await caught(exit({ to: L1_ADDRESS.MAINNET }))).code).toBe("RECIPIENT_INVALID");
    expect(await files()).toEqual([]);
    const silent = `sprt1q${"q".repeat(110)}`;
    expect((await caught(exit({ to: silent }))).question).toContain(silent);
  });

  it("a dry run over the cap shows the fee and asks nothing", async () => {
    await askSats();
    spark.fee = 20_000;
    expect(await exit({ dryRun: true })).toMatchObject({ withinCap: false, estimatedFee: "20000", approval: { needed: false, question: null } });
  });
});

describe("fulfillInvoice", () => {
  const pay = (list, o) => agent().fulfillInvoice(list, o);

  it("D5: what a list adds up to is what asks; the yes pays each one under its own id", async () => {
    await writeLimits({ askAboveSats: 10_000 });
    const list = Array.from({ length: 11 }, (_, i) => bill(i + 1));
    const err = await approve(() => pay(list));
    expect(err.question).toMatch(/^Send these 11 payments\?[\s\S]*In total: 11,000 sats/);
    const res = await pay(list);
    expect(res.satsTransactionSuccess.map((x) => x.invoice)).toEqual(list.map((x) => x.invoice));
    expect(new Set(res.satsTransactionSuccess.map((x) => x.transferResponse.id)).size).toBe(11);
    expect(spark.ids.size).toBe(11);
    expect(await spent()).toBe(11_000);
    expect(await pay([...list].reverse())).toMatchObject({ alreadySent: true });
  });

  it("no limits: the whole list goes in one call, as before", async () => {
    const list = [bill(1), bill(2)];
    await pay(list);
    expect(spark.calls).toEqual([list]);
  });

  it("D6: sats and tokens in one list are refused when it would ask, in a dry run too", async () => {
    const mixed = [bill(1), bill(2, { asset: T7, amount: 5 })];
    await askAll();
    for (const o of [{ dryRun: true }, {}]) expect(await caught(pay(mixed, o))).toMatchObject({ code: "BAD_INPUT", field: "invoices" });
    expect(await files()).toEqual([]);
    await writeLimits(null);
    expect(await pay(mixed)).toMatchObject({ satsTransactionSuccess: [{}], tokenTransactionSuccess: [{ tokenIdentifier: T7 }] });
  });

  it("the tokens of a list are one transaction per token", async () => {
    await askAll();
    const list = [bill(1, { asset: T7, amount: 5 }), bill(2, { asset: T8, amount: 6 }), bill(3, { asset: T7, amount: 7 })];
    await approve(() => pay(list));
    const res = await pay(list);
    expect(res.tokenTransactionSuccess).toEqual([
      { tokenIdentifier: T7, invoices: [list[0].invoice, list[2].invoice], txid: spark.tokenTxs[0].hash },
      { tokenIdentifier: T8, invoices: [list[1].invoice], txid: spark.tokenTxs[1].hash },
    ]);
    expect(await pay(list)).toMatchObject({ alreadySent: true, tokenTransactionSuccess: res.tokenTransactionSuccess });
  });

  it("no limits, one paid and one in doubt: the same call pays the other once, the first never again", async () => {
    const list = [bill(1), bill(2)];
    spark.next = ["ok", "never"];
    const err = await caught(pay(list));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", paid: [{ invoice: list[0].invoice }], failed: [{ outcome: "unknown" }] });
    expect(err.nextStep).toContain(" The same call again checks the failed ones first and pays none twice. ");
    expect(err.nextStep.endsWith(CHECK_FIRST_TAIL)).toBe(true);
    expect(err.nextStep.split(CHECK_FIRST_TAIL)).toHaveLength(2);
    expect(await holdOf(err.holdId)).toMatchObject({ parts: [{ state: "sent" }, { state: "unsettled", transferId: err.failed[0].transferId }] });
    spark.gone.add(err.failed[0].transferId); // the operators now say it never will
    later(3 * MIN);
    const res = await pay(list);
    expect(res.satsTransactionSuccess.map((x) => x.invoice)).toEqual(list.map((x) => x.invoice));
    expect(spark.invoices.size).toBe(2);
    expect(await spent()).toBe(3000); // the one in doubt stays counted, and is counted again when sent
    // One of them in another list: refused by name, whatever else is in it.
    expect(await caught(pay([list[1], bill(3)]))).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED" });
    expect(spark.invoices.size).toBe(2);
  });

  it("asked: a failure stops the list, and the same call sends only the rest", async () => {
    await askAll();
    const list = [bill(1), bill(2), bill(3)];
    await approve(() => pay(list));
    spark.next = ["ok", lowBalance()];
    const err = await caught(pay(list));
    expect(err).toMatchObject({ code: "INSUFFICIENT_FUNDS", paidParts: [{ legs: [0] }] });
    await pay(list);
    expect(spark.invoices.size).toBe(3);
    expect(spark.calls).toHaveLength(4);
    expect(await spent()).toBe(3000);
  });

  it("paid by another wallet: refused as paid, nothing counted; paid under this try's own id: that is the payment", async () => {
    await askAll();
    const [b] = [bill(1)];
    await approve(() => pay([b]));
    const other = "11111111-2222-7333-8444-555555555555";
    spark.invoices.set(b.invoice, other);
    spark.ids.set(other, { id: other, senders: [{ identityPublicKey: BOB }], receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY, totalValue: 1000 });
    const err = await caught(pay([b]));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", transferId: other });
    expect(err.nextStep).toMatch(/paid by another wallet/);
    expect(await spent()).toBe(0);
  });

  it("an expired invoice isn't asked about; without limits the SDK refuses it, as before", async () => {
    const old = bill(1, { expiresAt: T0 - MIN });
    expect((await caught(pay([old]))).code).toBe("INVOICE_REFUSED");
    await askAll();
    expect((await caught(pay([old]))).code).toBe("INVOICE_EXPIRED");
    expect(await files()).toEqual([]);
  });

  it("a yes ends with the invoice; once paid, the repeat still gives the payment after it expired", async () => {
    await askAll();
    const b = bill(1, { expiresAt: T0 + 10 * MIN });
    const err = await approve(() => pay([b]));
    expect((await holdOf(err.holdId)).approvedUntil).toBe(T0 + 10 * MIN);
    await pay([b]);
    later(HOUR);
    expect(await pay([b])).toMatchObject({ alreadySent: true });
  });

  it("the caller's transferId: kept for one invoice, refused in a list that asks", async () => {
    const mine = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
    await askAll();
    const one = [{ ...bill(1), transferId: mine }];
    expect(await caught(pay([one[0], bill(2)]))).toMatchObject({ code: "BAD_INPUT", field: "transferId" });
    await approve(() => pay(one));
    await pay(one);
    expect(spark.invoices.get(one[0].invoice)).toBe(mine);
  });

  it("the caller's transferId already holds another payment: nothing is sent, and it isn't taken for this one", async () => {
    const mine = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
    const other = bill(9);
    spark.ids.set(mine, { id: mine, totalValue: 1000, receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY, sparkInvoice: other.invoice });
    await askAll();
    const one = [{ ...bill(1), transferId: mine }];
    await approve(() => pay(one));
    expect((await caught(pay(one))).code).toBe("TRANSFER_ID_CONFLICT");
    expect(spark.invoices.size).toBe(0);
  });
});

describe("fulfillInvoice: retries, refusals and lists", () => {
  const pay = (list, o) => agent().fulfillInvoice(list, o);

  it("refused before by the balance, under the caller's id: the retry is counted by the budget", async () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "1500";
    const list = [bill(1), bill(2)];
    for (const [i, b] of list.entries()) {
      spark.next = [];
      const real = spark.wallet.fulfillSparkInvoice;
      spark.wallet.fulfillSparkInvoice = async () => { throw lowBalance(); };
      expect((await caught(pay([{ ...b, transferId: `0190aaaa-bbbb-7ccc-8ddd-00000000000${i}` }]))).code).toBe("PAYMENT_COMMITTED");
      spark.wallet.fulfillSparkInvoice = real;
    }
    expect(await spent()).toBe(0);
    later(3 * MIN);
    await pay([list[0]]);
    expect(await spent()).toBe(1000);
    expect((await caught(pay([list[1]]))).message).toMatch(/It wasn't sent again: .*budget/);
    expect(spark.invoices.size).toBe(1);
  });

  it("a list in doubt is counted once, however many of it are sent again", async () => {
    const list = [bill(1), bill(2)];
    spark.next = ["never", "never"];
    await caught(pay(list));
    expect(await spent()).toBe(2000);
    later(3 * MIN);
    await pay(list);
    expect(spark.invoices.size).toBe(2);
    expect(await spent()).toBe(2000);
  });

  it("a no to a list: an invoice of it asks, and says so, even when no rule would", async () => {
    await writeLimits({ askAboveSats: 1500 });
    const list = [bill(1), bill(2)];
    const { holdId } = await caught(pay(list));
    await answerHold(holdId, { answer: "decline" });
    const ask = await caught(pay([list[0]]));
    expect(ask).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(ask.question).toMatch(/^You just said no to a payment that shares an invoice with this one\. Send 1,000 sats/);
    expect((await caught(pay([list[0]]))).question).toBe(ask.question);
    await yes(ask.holdId); // "just the first one"
    await pay([list[0]]);
    expect([...spark.invoices.keys()]).toEqual([list[0].invoice]);
  });

  it("sats and tokens together in doubt: the way out is to forget it, never two calls while it is open", async () => {
    const list = [bill(1), bill(2, { asset: T7, amount: 5 })];
    spark.next = ["never", "never"];
    const { holdId } = await caught(pay(list));
    later(11 * MIN);
    const err = await caught(pay(list));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
    expect(err.nextStep).toContain(`Ask the user whether to forget hold ${holdId}`);
    expect(err.message).not.toMatch(/two calls/);
    await answerHold(holdId, { answer: "forget", userSaid: "forget it" });
    for (const b of list) {
      const ask = await caught(pay([b]));
      expect(ask.question).toMatch(/You told me to forget/);
      await yes(ask.holdId);
      await pay([b]);
    }
    expect([spark.invoices.size, spark.tokenTxs.length]).toEqual([1, 1]);
  });
});

it.each(["transferTokens", "withdraw"])("%s: one in doubt isn't taken for an identical one sent at the same time", async (name) => {
  const { call, left } = CALLS[name];
  process.env.SPARK_DAILY_BUDGET_SATS = "1000000";
  spark.next = ["ok", "never"];
  const both = await Promise.allSettled([call(), call()]);
  expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  later(3 * MIN);
  expect((await caught(call())).code).toBe("PAYMENT_COMMITTED");
  later(10 * MIN);
  expect((await caught(call())).code).toBe("APPROVAL_REQUIRED");
  expect(left()).toBe(1);
});

it("a token batch in another order is the same payment", async () => {
  const list = [{ tokenIdentifier: T7, amount: 5n, to: TO }, { tokenIdentifier: T8, amount: 6n, to: testSparkAddress(NET, BOB) }];
  const pay = (l) => agent().batchTransferTokens(l);
  spark.next = ["never"];
  await caught(pay(list));
  later(11 * MIN);
  const ask = await caught(pay([...list].reverse()));
  expect(ask.question).toMatch(/^I can't find an earlier payment like this one/);
  expect((await caught(pay(list))).question.match(/sprt1\w+|sparkrt1\w+/g).sort()).toEqual([TO, testSparkAddress(NET, BOB)].sort());
  expect(spark.calls).toHaveLength(1);
});

it("send again after one that can't be found is a yes or no, and the error names the earlier one", async () => {
  const call = () => agent().transferTokens(SEVEN);
  spark.next = ["never"];
  const { holdId } = await caught(call());
  later(11 * MIN);
  const ask = await caught(call());
  expect(ask).toMatchObject({ code: "APPROVAL_REQUIRED", earlier: [holdId] });
  expect(ask.question).not.toMatch(/forget/i);
  await answerHold(ask.earlier[0], { answer: "forget", userSaid: "forget the earlier one" });
  await answerHold(ask.holdId, { answer: "decline", userSaid: "no" });
  later(11 * MIN);
  expect((await caught(call())).question).toMatch(/You told me to forget/);
  expect(spark.calls).toHaveLength(1);
});

describe("a list whose invoices end at different times", () => {
  const pay = (list) => agent().fulfillInvoice(list);
  const list = (second = T0 + 2 * HOUR) => [bill(1, { expiresAt: T0 + 10 * MIN }), bill(2, { expiresAt: second })];

  it.each([["two hours", T0 + 2 * HOUR], ["no expiry", undefined]])("the first paid and expired since, the second (%s) not sent: its yes counts, and pays it once", async (_name, second) => {
    await askAll();
    const l = list(second);
    await approve(() => pay(l));
    spark.next = ["ok", lowBalance()];
    const { holdId } = await caught(pay(l));
    later(65 * MIN); // the yes is over too
    const err = await caught(pay(l));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", holdId });
    expect(err.expiresAt).toBeGreaterThan(Date.now());
    await yes(holdId);
    expect((await pay(l)).satsTransactionSuccess).toHaveLength(2);
    expect(spark.invoices.size).toBe(2);
  });

  it("a yes ends with the first invoice only until that one is paid", async () => {
    await askAll();
    const l = list();
    const { holdId } = await approve(() => pay(l));
    expect((await holdOf(holdId)).approvedUntil).toBe(T0 + 10 * MIN);
    spark.next = ["ok", lowBalance()];
    await caught(pay(l));
    later(15 * MIN);
    expect((await caught(pay(l))).expiresAt).toBe(T0 + 2 * HOUR);
  });

  it.each([["two hours", T0 + 2 * HOUR], ["no expiry", undefined]])("no limits, the second (%s) in doubt: finished under its own id, whatever the first one's expiry", async (_name, second) => {
    const l = list(second);
    spark.next = ["ok", "never"];
    const first = await caught(pay(l));
    later(15 * MIN);
    const err = await caught(pay(l));
    expect(err.question ?? err.message).toMatch(/Finish it\?/); // the yes nobody gave ended with the first invoice
    await yes(err.holdId);
    await pay(l);
    expect(spark.invoices.get(l[1].invoice)).toBe(first.failed[0].transferId);
    expect(spark.invoices.size).toBe(2);
  });
});

describe("a list with an invoice that another wallet paid", () => {
  const pay = (list) => agent().fulfillInvoice(list);
  const other = "11111111-2222-7333-8444-555555555555";
  const paidElsewhere = ({ invoice: i }) => {
    spark.invoices.set(i, other);
    spark.ids.set(other, { id: other, senders: [{ identityPublicKey: BOB }], receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY, totalValue: 1000 });
  };

  it("the other one in doubt is finished first", async () => {
    const list = [bill(1), bill(2)];
    paidElsewhere(list[0]);
    spark.next = ["ok", "never"];
    await caught(pay(list));
    later(3 * MIN);
    const err = await caught(pay(list));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", transferId: other, paidParts: [{ legs: [1] }] });
    expect(err.message).toContain(`invoice 1 of this call's list (…${list[0].invoice.slice(-12)}) is ALREADY PAID`);
    expect(err.message).not.toMatch(/NOT paid yet/);
    expect(spark.invoices.has(list[1].invoice)).toBe(true);
  });

  it("the error names it and the ones not paid yet, and those go through in a call of their own", async () => {
    await askAll();
    const list = [bill(1), bill(2), bill(3)];
    await approve(() => pay(list));
    paidElsewhere(list[1]);
    const err = await caught(pay(list));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", transferId: other, paidParts: [{ legs: [0] }] });
    expect(err.message).toMatch(/invoice 2 of this call's list .* NOT paid yet from this list: 3\./);
    expect(err.nextStep).toMatch(/Pay the rest in a call of their own/);
    await approve(() => pay([list[2]]));
    await pay([list[2]]);
    expect(spark.invoices.size).toBe(3);
  });
});

it("a list with a caller's id that Spark says was never sent: the question says another wallet may have used it, each time", async () => {
  const mine = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
  const list = [bill(1), { ...bill(2), transferId: mine }];
  spark.next = ["ok", "never"];
  await caught(agent().fulfillInvoice(list));
  spark.gone.add(mine);
  later(3 * MIN);
  const plain = [list[0], { invoice: list[1].invoice }];
  for (let i = 0; i < 2; i++) {
    const err = await caught(agent().fulfillInvoice(plain));
    expect(err).toMatchObject({ code: "APPROVAL_REQUIRED" });
    expect(err.question).toMatch(/Already paid from this list: 1\..*id was already in use before I tried it/);
  }
});

it("the limit that asks was swapped while the question was open: today's reason is asked, kept, and acted on", async () => {
  spark.wallet.transfer = async (a) => {
    const t = { id: a.transferId, totalValue: a.amountSats, receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY, senders: [{ identityPublicKey: ME }] };
    spark.ids.set(a.transferId, t);
    return t;
  };
  const send = () => agent().transfer({ to: TO, amount: 1000 });
  await writeLimits({ askAboveSats: 100 });
  expect((await caught(send())).reasons).toEqual(["above_limit"]);
  await writeLimits({ askNewRecipients: true });
  const err = await caught(send());
  expect(err.reasons).toEqual(["new_recipient"]);
  expect(err.question).toMatch(/before paying someone new/);
  await yes(err.holdId);
  await send();
  expect(await createPaymentHolds().known()).toHaveLength(1);
});

it("a list in doubt with one invoice expired unsent: the other is finished, then the call says what expired", async () => {
  const list = [bill(1, { expiresAt: T0 + 10 * MIN }), bill(2)];
  spark.next = ["never", "never"];
  const err = await caught(agent().fulfillInvoice(list));
  spark.gone.add(err.failed[0].transferId);
  later(15 * MIN);
  const ask = await caught(agent().fulfillInvoice(list));
  expect(ask.question).toMatch(/Finish it\?/);
  await yes(ask.holdId);
  expect(await caught(agent().fulfillInvoice(list))).toMatchObject({ code: "INVOICE_EXPIRED", paidParts: [{ legs: [1] }] });
  expect([...spark.invoices]).toEqual([[list[1].invoice, err.failed[1].transferId]]);
});

describe("a token transaction that looks like the one in doubt", () => {
  const send = () => agent().transferTokens(SEVEN);
  const bill7 = () => agent().fulfillInvoice([bill(9, { asset: T7, amount: 5 })]);
  // Bob pays the same payee the same amount, and this wallet one unit.
  const lookalike = () => {
    const out = (to, amount) => ({ ownerPublicKey: bytes(to), tokenIdentifier: decodeBech32mTokenIdentifier(T7, NET).tokenIdentifier, tokenAmount: bytes(amount.toString(16).padStart(32, "0")) });
    spark.tokenTxs.push({ hash: "ee".repeat(32), status: 2, invoices: [], for: [], spends: BOBS, outputs: [out(TEST_IDENTITY_PUBKEY, 5), out(ME, 1)] });
  };

  it("someone else's: a send that never left isn't reported as paid", async () => {
    spark.next = ["never"];
    await caught(send());
    lookalike();
    later(3 * MIN);
    expect((await caught(send())).code).toBe("PAYMENT_COMMITTED");
  });

  it("someone else's beside our own: ours is found, and nothing is asked", async () => {
    spark.next = ["lost"];
    await caught(send());
    lookalike();
    later(3 * MIN);
    expect(await send()).toMatchObject({ alreadySent: true, id: spark.tokenTxs[0].hash });
  });

  it.each([true, false])("a plain send and a token invoice of the same amount settle separately (transactions name their invoices: %s)", async (attached) => {
    spark.attached = attached;
    spark.next = ["never"];
    await caught(bill7());
    spark.next = [attached ? "lost" : "never"];
    await caught(send());
    later(3 * MIN);
    expect((await caught(bill7())).code).toBe("PAYMENT_COMMITTED");
    if (attached) expect(await send()).toMatchObject({ alreadySent: true, id: spark.tokenTxs[0].hash });
  });

  it.each([true, false])("a token invoice whose reply was lost is found (transactions name their invoices: %s)", async (attached) => {
    spark.attached = attached;
    spark.next = ["lost"];
    await caught(bill7());
    later(3 * MIN);
    expect(await bill7()).toMatchObject({ alreadySent: true, tokenTransactionSuccess: [{ txid: spark.tokenTxs[0].hash }] });
  });
});

describe("a withdrawal whose records say less than hoped", () => {
  const OTHER = "bcrt1qyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zs4w3j0"; // pays OTHER_SCRIPT
  const a = () => agent().withdraw(EXIT);
  const b = () => agent().withdraw({ ...EXIT, to: OTHER });
  const exit = (id, more = {}) => ({ id, type: "COOPERATIVE_EXIT", transferDirection: "OUTGOING", status: "TRANSFER_STATUS_COMPLETED", totalValue: 50_000, ...more });
  const pays = (script, salt) => exitTx([[script, 49_800]], salt);
  const history = (transfers, requests) => {
    spark.wallet.getTransfers = async (limit, offset) => ({ transfers: transfers.slice(offset, offset + limit), offset });
    spark.wallet.getUserRequests = async () => ({ entities: requests, pageInfo: { hasNextPage: false } });
  };
  const bothInDoubt = async () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "1000000";
    spark.next = ["never", "never"];
    const held = [(await caught(a())).holdId, (await caught(b())).holdId];
    later(3 * MIN);
    return held;
  };

  it("another payment's transfer isn't given as this one's, and that payment isn't sent again", async () => {
    await bothInDoubt();
    history([exit("tB")], [{ id: "rB", status: "FAILED", ...pays(OTHER_SCRIPT, 2) }, { id: "rA", status: "TX_BROADCASTED", ...pays(L1_SCRIPT, 1) }]);
    const paid = await a();
    expect(paid).toMatchObject({ alreadySent: true, coopExitTxid: pays(L1_SCRIPT, 1).coopExitTxid });
    expect(paid.transferId ?? null).toBeNull();
    expect((await caught(b())).code).toBe("PAYMENT_COMMITTED");
    expect(spark.calls).toHaveLength(2);
  });

  it("an exit that can't be read yet blocks both, and once it can, settles the right one and frees the other", async () => {
    const [holdA] = await bothInDoubt();
    history([exit("tB")], [{ id: "rB", status: "FUTURE_VALUE", ...pays(OTHER_SCRIPT, 2) }]);
    const err = await caught(a());
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", holdId: holdA });
    expect(err.message).toMatch(/can't be read yet/);
    history([exit("tB")], [{ id: "rB", status: "SUCCEEDED", transfer: { sparkId: "tB" }, ...pays(OTHER_SCRIPT, 2) }]);
    expect(await b()).toMatchObject({ alreadySent: true, transferId: "tB" });
    later(10 * MIN);
    expect((await caught(a())).question).toMatch(/^I can't find an earlier payment like this one/);
  });

  describe("to a silent payment address", () => {
    const silent = () => agent().withdraw({ ...EXIT, to: `sprt1q${"q".repeat(110)}` });

    it("broadcast: says so with the transaction, claims neither payment nor return, and can be forgotten", async () => {
      spark.next = ["lost"];
      const { holdId } = await caught(silent());
      spark.exits[0].status = "SUCCEEDED";
      for (const wait of [3 * MIN, 8 * 24 * HOUR]) {
        later(wait);
        const err = await caught(silent());
        expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", holdId });
        expect(err.message).toContain(`was broadcast (Bitcoin transaction ${spark.exits[0].coopExitTxid}`);
        expect(err.message).toMatch(/I can't check that it went to this address/);
        expect(err.message + err.nextStep).not.toMatch(/come back|isn't finished/);
      }
      await answerHold(holdId, { answer: "forget", userSaid: "it arrived, forget it" });
      expect(spark.calls).toHaveLength(1);
    });

    it("failed and the sats are back: the block an earlier look made ends, and the user is asked", async () => {
      spark.next = ["lost"];
      await caught(silent());
      spark.exits[0].status = "INITIATED";
      later(3 * MIN);
      expect((await caught(silent())).message).toMatch(/can't be read yet/);
      history([exit("t1", { status: "TRANSFER_STATUS_RETURNED" })], [{ ...spark.exits[0], status: "FAILED" }]);
      later(10 * MIN);
      expect((await caught(silent())).question).toMatch(/^I can't find an earlier payment like this one/);
      expect(spark.calls).toHaveLength(1);
    });
  });
});

it("a token send seen open, then cancelled with its inputs gone: it was never made, and the same call pays once", async () => {
  spark.next = ["open"];
  await caught(agent().transferTokens(SEVEN));
  later(3 * MIN);
  expect((await caught(agent().transferTokens(SEVEN))).message).toMatch(/was found, but it isn't finished/);
  spark.tokenTxs[0].status = 3;
  const read = spark.wallet.queryTokenTransactionsWithFilters;
  spark.wallet.queryTokenTransactionsWithFilters = async (o) => {
    const res = await read(o);
    res.tokenTransactionsWithStatus.find((t) => t.status === 3).tokenTransaction.tokenInputs = { $case: "transferInput", transferInput: { outputsToSpend: [] } };
    return res;
  };
  later(3 * MIN);
  await agent().transferTokens(SEVEN);
  expect(spark.tokenTxs.map((t) => t.status)).toEqual([3, 2]);
});

it("batchTransferTokens to a Spark invoice that expires in ten minutes: so does the question", async () => {
  await askAll();
  const to = invoice(9, { asset: T7, amount: 5, expiresAt: T0 + 10 * MIN });
  const err = await caught(agent().batchTransferTokens([{ tokenIdentifier: T7, amount: 5n, to }, { tokenIdentifier: T7, amount: 5n, to: testSparkAddress(NET, BOB) }]));
  expect(err).toMatchObject({ code: "APPROVAL_REQUIRED", expiresAt: T0 + 10 * MIN });
});
