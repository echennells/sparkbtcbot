// fulfillInvoice pays whoever created the invoice — the one outbound path the
// allowlist used to miss entirely (it was a bare SDK passthrough while
// SKILL.md promised "every Spark transfer … must target an address in the
// file"). These tests pin the gate: the receiver is decoded FROM the invoice
// and held to the allowlist before the SDK is ever called, in dryRun too.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { encodeSparkAddress } from "@buildonspark/spark-sdk";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let mockAllowlist = null;
vi.mock("../../lib/recipients-allowlist.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadRecipientsAllowlist: vi.fn(async () => mockAllowlist),
  };
});

const { SparkAgent, sparkInvoiceReceiver } = await import(
  "../../skills/sparkbtcbot/scripts/spark-agent.js"
);

const { secp256k1 } = await import("@noble/curves/secp256k1");
const pkFromScalar = (n) =>
  Buffer.from(secp256k1.getPublicKey(Uint8Array.from([...new Uint8Array(31), n]), true)).toString("hex");
const RECEIVER_PK = pkFromScalar(1);
const OTHER_PK = pkFromScalar(2);
const invoiceFor = (pk, { id = 7, amount = 1500, network = "MAINNET" } = {}) =>
  encodeSparkAddress({
    identityPublicKey: pk,
    network,
    sparkInvoiceFields: {
      version: 1,
      id: new Uint8Array(16).fill(id),
      paymentType: { $case: "satsPayment", satsPayment: { amount } },
    },
  });
const bareAddress = (pk) => encodeSparkAddress({ identityPublicKey: pk, network: "MAINNET" });

const INVOICE = invoiceFor(RECEIVER_PK);

const origVault = process.env.SPARK_LEAF_VAULT;
beforeEach(() => { mockAllowlist = null; });
afterEach(() => {
  if (origVault === undefined) delete process.env.SPARK_LEAF_VAULT;
  else process.env.SPARK_LEAF_VAULT = origVault;
});

const mkAgent = () => {
  process.env.SPARK_LEAF_VAULT = "off";
  const calls = { fulfill: null };
  const wallet = {
    getIdentityPublicKey: async () => "03ce065a94550dc63c368fe87e74d142530881df41c51d8adfb5a98aee3ed74248", getSparkAddress: async () => "sp1from",
    fulfillSparkInvoice: async (invoices) => { calls.fulfill = invoices; return { satsTransactionSuccess: [] }; },
  };
  return { agent: new SparkAgent(wallet, "MAINNET"), calls };
};

describe("fulfillInvoice allowlist gate", () => {
  it("BLOCKS an invoice whose receiver is not in the allowlist (SDK never called)", async () => {
    const { agent, calls } = mkAgent();
    mockAllowlist = [bareAddress(OTHER_PK)];
    const err = await agent.fulfillInvoice([{ invoice: INVOICE, amount: 1500n }]).then(() => null, (e) => e);
    expect(err).toMatchObject({ code: "RECIPIENT_NOT_ALLOWED" });
    expect(calls.fulfill).toBeNull();
    // Whose file it is (verified 2026-10-28: "Add it to <path>" read as an
    // instruction to the agent that hit the gate).
    expect(err.message).toMatch(/not in the allowlist \(.*recipients\.allow\); nothing was sent\. Add this address to that file \(one per line\) only when the user, told it was refused, asks for it in their own message/);
    expect(err.message).toMatch(/don't go around it with the raw SDK\.$/);
    expect(err.message).not.toMatch(/Add it to|to permit this send/);
  });

  it("blocks in dryRun mode too — a dry-run can't be used to bless a disallowed receiver", async () => {
    const { agent, calls } = mkAgent();
    mockAllowlist = [bareAddress(OTHER_PK)];
    await expect(agent.fulfillInvoice([{ invoice: INVOICE }], { dryRun: true }))
      .rejects.toMatchObject({ code: "RECIPIENT_NOT_ALLOWED" });
    expect(calls.fulfill).toBeNull();
  });

  it("one disallowed receiver blocks the whole batch", async () => {
    const { agent, calls } = mkAgent();
    mockAllowlist = [bareAddress(RECEIVER_PK)];
    const entries = [{ invoice: INVOICE }, { invoice: invoiceFor(OTHER_PK) }];
    await expect(agent.fulfillInvoice(entries)).rejects.toMatchObject({ code: "RECIPIENT_NOT_ALLOWED" });
    expect(calls.fulfill).toBeNull();
  });

  it("permits when the receiver's bare address is listed; an amount-bearing invoice goes out with its own amount", async () => {
    const { agent, calls } = mkAgent();
    mockAllowlist = [bareAddress(RECEIVER_PK)];
    await agent.fulfillInvoice([{ invoice: INVOICE, amount: 1500n }]);
    expect(calls.fulfill).toEqual([{ invoice: INVOICE }]); // the invoice's own 1,500 is what the SDK pays
  });

  it("permits when the allowlist entry is a DIFFERENT encoding of the same receiver (identity-key match)", async () => {
    const { agent, calls } = mkAgent();
    // an older invoice from the same receiver on the list — same identity key,
    // different string — must still authorize the receiver
    mockAllowlist = [invoiceFor(RECEIVER_PK, { id: 9, amount: 42 })];
    await agent.fulfillInvoice([{ invoice: INVOICE }]);
    expect(calls.fulfill).not.toBeNull();
  });

  it("the same receiver's address on another network doesn't permit it", async () => {
    const { agent, calls } = mkAgent();
    mockAllowlist = [encodeSparkAddress({ identityPublicKey: RECEIVER_PK, network: "REGTEST" })];
    await expect(agent.fulfillInvoice([{ invoice: INVOICE }])).rejects.toMatchObject({ code: "RECIPIENT_NOT_ALLOWED" });
    expect(calls.fulfill).toBeNull();
  });

  it("permits everything when no allowlist file exists (null = not enforced)", async () => {
    const { agent, calls } = mkAgent();
    mockAllowlist = null;
    await agent.fulfillInvoice([{ invoice: INVOICE }]);
    expect(calls.fulfill).not.toBeNull();
  });

  it("refuses a cross-network invoice (REGTEST invoice on a MAINNET agent)", async () => {
    const { agent, calls } = mkAgent();
    await expect(agent.fulfillInvoice([{ invoice: invoiceFor(RECEIVER_PK, { network: "REGTEST" }) }]))
      .rejects.toThrow();
    expect(calls.fulfill).toBeNull();
  });
});

describe("fulfillInvoice strictness + dryRun parity", () => {
  it("rejects unknown options instead of silently dropping them", async () => {
    const { agent, calls } = mkAgent();
    await expect(agent.fulfillInvoice([{ invoice: INVOICE }], { dryrun: true }))
      .rejects.toThrow(/unknown option/i);
    expect(calls.fulfill).toBeNull();
  });

  it("refuses an entry with no invoice string (nothing unvetted reaches the SDK)", async () => {
    const { agent, calls } = mkAgent();
    await expect(agent.fulfillInvoice([{ amount: 100n }])).rejects.toThrow(/invoice/);
    await expect(agent.fulfillInvoice("spark1notanarray")).rejects.toThrow(/array/);
    expect(calls.fulfill).toBeNull();
  });

  it("dryRun previews the decoded receiver and embedded amount without paying", async () => {
    const { agent, calls } = mkAgent();
    const preview = await agent.fulfillInvoice([{ invoice: INVOICE }], { dryRun: true });
    expect(preview).toMatchObject({
      dryRun: true,
      operation: "fulfill_spark_invoice",
      network: "MAINNET",
    });
    expect(preview.entries).toEqual([
      { invoice: INVOICE, to: bareAddress(RECEIVER_PK), amount: "1500", type: "sats" },
    ]);
    expect(calls.fulfill).toBeNull();
  });
});

describe("sparkInvoiceReceiver", () => {
  it("round-trips the receiver identity key out of an invoice", () => {
    const r = sparkInvoiceReceiver(INVOICE, "MAINNET");
    expect(r.identityPublicKey).toBe(RECEIVER_PK);
    expect(r.address).toBe(bareAddress(RECEIVER_PK));
    expect(r.invoiceFields?.paymentType).toMatchObject({ type: "sats", amount: 1500 });
  });
});

// The SDK does not throw for a refused invoice — it RETURNS the failures
// (seen on REGTEST 2026-09-30: paid twice → satsTransactionErrors; expired or
// wrong sender → invalidInvoices). fulfillInvoice used to treat any return as
// success: the spend stayed counted and the caller heard it was paid.
describe("fulfillInvoice reads the SDK's result", () => {
  const KEYS = ["SPARK_DAILY_BUDGET_SATS", "SPARK_SPEND_LEDGER_PATH", "SPARK_SEED_PATH"];
  const saved = {};
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fulfill-result-"));
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.SPARK_DAILY_BUDGET_SATS = "100000";
    process.env.SPARK_SPEND_LEDGER_PATH = join(dir, "ledger.json");
    process.env.SPARK_SEED_PATH = join(dir, "no-seed.enc");
  });
  afterEach(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  const agentReturning = (result) => {
    process.env.SPARK_LEAF_VAULT = "off";
    const calls = { fulfill: 0 };
    const wallet = { getIdentityPublicKey: async () => "03ce065a94550dc63c368fe87e74d142530881df41c51d8adfb5a98aee3ed74248", getSparkAddress: async () => "sp1from", fulfillSparkInvoice: async () => { calls.fulfill++; return result; } };
    return { agent: new SparkAgent(wallet, "MAINNET"), calls };
  };
  const empty = { satsTransactionSuccess: [], satsTransactionErrors: [], tokenTransactionSuccess: [], tokenTransactionErrors: [], invalidInvoices: [] };
  const amountless = encodeSparkAddress({
    identityPublicKey: RECEIVER_PK, network: "MAINNET",
    sparkInvoiceFields: { version: 1, id: new Uint8Array(16).fill(9), paymentType: { $case: "satsPayment", satsPayment: {} } },
  });

  it("an amountless invoice with no amount is refused before the ledger or the SDK — with or without a budget", async () => {
    for (const budget of ["100000", undefined]) {
      if (budget) process.env.SPARK_DAILY_BUDGET_SATS = budget; else delete process.env.SPARK_DAILY_BUDGET_SATS;
      const { agent, calls } = agentReturning(empty);
      await expect(agent.fulfillInvoice([{ invoice: amountless }])).rejects.toThrow(/has no amount — pass \{ invoice, amount \}/);
      await expect(agent.fulfillInvoice([{ invoice: amountless, amount: "lots" }])).rejects.toThrow(/positive integer of sats/);
      expect(calls.fulfill).toBe(0);
    }
  });

  it("invalidInvoices: nothing was sent — refund, throw INVOICE_REFUSED with the SDK's reasons", async () => {
    const { agent } = agentReturning({ ...empty, invalidInvoices: [{ invoice: INVOICE, error: new Error("Invoice expired") }] });
    const err = await agent.fulfillInvoice([{ invoice: INVOICE }]).catch((e) => e);
    expect(err).toMatchObject({ code: "INVOICE_REFUSED", message: /nothing was paid/, invalidInvoices: [{ invoice: INVOICE, reason: "Invoice expired" }] });
    expect((await agent.spendStatus()).spentSats).toBe(0);
  });

  it("transaction errors: the spend stays counted, PAYMENT_COMMITTED names what paid and what failed", async () => {
    const OTHER = invoiceFor(RECEIVER_PK, { id: 8, amount: 500 });
    const { agent } = agentReturning({
      ...empty,
      satsTransactionSuccess: [{ invoice: INVOICE, transferResponse: { id: "t-ok" } }],
      satsTransactionErrors: [{ invoice: OTHER, error: new Error("FAILED_PRECONDITION: already paid") }],
    });
    const err = await agent.fulfillInvoice([{ invoice: INVOICE }, { invoice: OTHER }]).catch((e) => e);
    expect(err).toMatchObject({
      code: "PAYMENT_COMMITTED", settled: null,
      paid: [{ invoice: INVOICE, id: "t-ok" }],
      failed: [{ invoice: OTHER, reason: "FAILED_PRECONDITION: already paid" }],
    });
    expect((await agent.spendStatus()).spentSats).toBe(2_000);
  });

  it("a clean result is returned and counted", async () => {
    const { agent } = agentReturning({ ...empty, satsTransactionSuccess: [{ invoice: INVOICE, transferResponse: { id: "t-1" } }] });
    await agent.fulfillInvoice([{ invoice: INVOICE }]);
    expect((await agent.spendStatus()).spentSats).toBe(1_500);
  });
});

// ToB review 2026-10-26: amounts reached the SDK raw (a token "100" string was
// read as hex), and a tokens-plus-sats batch could send the tokens, then fail
// the sats leg with a "nothing was sent" message.
describe("fulfillInvoice hands the SDK checked amounts, and a mixed batch never claims nothing left", () => {
  const amountlessSats = encodeSparkAddress({
    identityPublicKey: RECEIVER_PK, network: "MAINNET",
    sparkInvoiceFields: { version: 1, id: new Uint8Array(16).fill(3), paymentType: { $case: "satsPayment", satsPayment: {} } },
  });
  const tokenInvoice = (amount) => encodeSparkAddress({
    identityPublicKey: RECEIVER_PK, network: "MAINNET",
    sparkInvoiceFields: {
      version: 1, id: new Uint8Array(16).fill(4),
      paymentType: { $case: "tokensPayment", tokensPayment: { tokenIdentifier: new Uint8Array(32).fill(5), ...(amount === undefined ? {} : { amount: Uint8Array.of(Number(amount)) }) } }, // amount: big-endian bytes
    },
  });
  const mk = (fulfill) => {
    process.env.SPARK_LEAF_VAULT = "off";
    const calls = [];
    const wallet = { getIdentityPublicKey: async () => "03ce065a94550dc63c368fe87e74d142530881df41c51d8adfb5a98aee3ed74248", getSparkAddress: async () => "sp1from", fulfillSparkInvoice: async (x) => { calls.push(x); return fulfill(x); } };
    return { agent: new SparkAgent(wallet, "MAINNET"), calls };
  };
  const empty = { satsTransactionSuccess: [], satsTransactionErrors: [], tokenTransactionSuccess: [], tokenTransactionErrors: [], invalidInvoices: [] };

  it("an amountless sats invoice gets the caller's amount as bigint", async () => {
    const { agent, calls } = mk(() => empty);
    await agent.fulfillInvoice([{ invoice: amountlessSats, amount: 700 }]);
    expect(calls[0]).toEqual([{ invoice: amountlessSats, amount: 700n }]);
  });

  it("a token amount must be bigint or a safe integer: a string is refused before the SDK", async () => {
    const { agent, calls } = mk(() => empty);
    await expect(agent.fulfillInvoice([{ invoice: tokenInvoice(), amount: "100" }])).rejects.toThrow(/positive integer of the token's base units/);
    expect(calls).toHaveLength(0);
    await agent.fulfillInvoice([{ invoice: tokenInvoice(), amount: 100 }]);
    expect(calls[0]).toEqual([{ invoice: tokenInvoice(), amount: 100n }]);
  });

  it("a tokens-plus-sats batch whose SDK call throws a 'pre-send' message is reported as PAYMENT_COMMITTED", async () => {
    const { SparkValidationError } = await import("@buildonspark/spark-sdk");
    const { agent } = mk(() => { throw new SparkValidationError("Total target amount exceeds available balance", { field: "amount" }); });
    await expect(agent.fulfillInvoice([{ invoice: tokenInvoice(10n) }, { invoice: INVOICE }]))
      .rejects.toMatchObject({ code: "PAYMENT_COMMITTED", settled: null });
  });

  it("a failed token transaction names its invoices", async () => {
    const inv = tokenInvoice(10n);
    const { agent } = mk(() => ({ ...empty, tokenTransactionErrors: [{ tokenIdentifier: "btkn1x", invoices: [inv], error: new Error("boom") }] }));
    const err = await agent.fulfillInvoice([{ invoice: inv }]).catch((e) => e);
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", failed: [{ invoice: inv, reason: "boom" }] });
  });
});

