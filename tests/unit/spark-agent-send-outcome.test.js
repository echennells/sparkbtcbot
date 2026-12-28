// spark-sdk 0.16 settles a failed Spark send before it reports it:
// SparkSendOutcomeUnknownError (may still complete; carries the transferId),
// SparkTransferIdInUseError (a committed send already holds the id; carries
// it), or a bare SparkStartTransferError (the operators show it rolled back).
// These tests throw the SDK's REAL error classes from a stubbed wallet and pin
// what SparkAgent makes of each, on every path that sends over Spark:
// transfer, fulfillInvoice and Lightning's Spark fallback. Plus the new
// resolveSendOutcome read and the transferId options.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SparkSendOutcomeUnknownError,
  SparkTransferIdInUseError,
  SparkStartTransferError,
  SparkValidationError,
  SparkRequestError,
  SparkLightningSendRefusedError,
  encodeSparkAddress,
} from "@buildonspark/spark-sdk";
import { SparkAgent } from "../../skills/sparkbtcbot/scripts/spark-agent.js";
import { writeLimits } from "../../lib/spending-limits.js";
import { testSparkAddress, testSparkInvoice, TEST_IDENTITY_PUBKEY } from "../helpers/spark-address.js";
import { freshInvoice, amountlessInvoice } from "../helpers/bolt11.js";
import { createTransferIdStore } from "../../lib/transfer-ids.js";
import { invoiceSparkFallback } from "../../lib/bolt11.js";
import { secp256k1 } from "@noble/curves/secp256k1";

const NET = "REGTEST";
const TO = testSparkAddress(NET);
const ID = "3b6f1c2a-8d4e-4f6a-9c1b-2e7d5a4f8c90";
const OTHER_ID = "9a1e2b3c-4d5e-4f60-8a1b-2c3d4e5f6a7b";
const invoice2000 = async () => {
  const md = await readFile("node_modules/light-bolt11-decoder/README.md", "utf8");
  return freshInvoice(md.match(/lnbc20u[a-z0-9]+/)[0], undefined, { prefix: "lnbcrt20u" });
};
// A REGTEST Lightning invoice whose fallback is a Spark invoice for 1,234 sats
// (createLightningInvoice with includeSparkInvoice, 2026-11-28), re-stamped.
const EMBEDDING = "lnbcrt12340n1p4s4ah0pp53f9vn22hp3s5ccl29ulq8a9ehdxw7hwz06kwpcemj4etuc7x4t0ssp5dcaztc44sqg049y6qrnpx7krskvy96wz2achrfkzk9t7768ay54qxqzjcnp4qtlyk6hxw5h4hrdfdkd4nh2rv0mwyyqvdtakr3dv6m4vvsmfshvg6rzjqgp0s738klwqef7yr8yu54vv3wfuk4psv46x5laf6l6v5x4lwwahvqqqqrusum7gtyqqqqqqqqqqqqqq9qfv9lwdcxzuntwf6rzur8wdehsemnvucxsdphwquksared568yap5wy6x2dp4v3jx5wt6w5ekkvm3v4mkx6nhd36x5cmdveuhwcfhw4uh5un6vah8xum3va485ut3xeukw6e4x34xk6pevd6nv6m4wda8gar28qc8v7twx4e8zem9dejny6rtw9u85un3xq68wwfnw9mrxutc0fux5urev3uhqamtw4urwafevah8gwt50pnxumtwx3k82vekxp68xd3e0g68v7new3ehzcmxd43kc7nvxe4hvemww9hrxmrgv34x2cfsv3khzdtk09jx5cmsxdarw7rsdf4rgeesvauk2urkwvexgct8vuek2ctn0pa85umjddmkzmtswdmkc6m2x4eqcqzpudqgwpex7cn99qyyssqv59kytsv0z35hr0ntv8zk2x9t4zdj3lkn3h9kv7nvqaapahgxw29r2vre3y4c5meqwx7yuyzy7fj52lm5pxekxjsknhhd2t36e3t5sqqnkq3pf";
const embeddingInvoice = () => freshInvoice(EMBEDDING);
const ME = "03ce065a94550dc63c368fe87e74d142530881df41c51d8adfb5a98aee3ed74248";
const SOMEONE = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const uuidBytes = (id) => Uint8Array.from(Buffer.from(id.replace(/-/g, ""), "hex"));
// The operators' answer to querySparkInvoices for an invoice paid by transfer `id`.
const finalized = (invoice, id, status = 2) => ({ offset: 0, invoiceStatuses: [{ invoice, status, transferType: { $case: "satsTransfer", satsTransfer: { transferId: uuidBytes(id) } } }] });
const satsInvoice = (amount, idByte) => encodeSparkAddress({
  identityPublicKey: TEST_IDENTITY_PUBKEY,
  network: NET,
  sparkInvoiceFields: { version: 1, id: new Uint8Array(16).fill(idByte), paymentType: { $case: "satsPayment", satsPayment: { amount } } },
});
// A committed transfer as the SDK maps it (WalletTransfer).
const walletTransfer = ({ id = "tr-1", to = TEST_IDENTITY_PUBKEY, sats = 100 } = {}) => ({
  id, status: "TRANSFER_STATUS_COMPLETED", senderIdentityPublicKey: "02aa", receiverIdentityPublicKey: to,
  totalValue: sats, valueSentByWallet: sats, valueReceivedByWallet: 0, leaves: [],
  receivers: [{ id: "r1", identityPublicKey: to, amountSats: sats, status: "TRANSFER_RECEIVER_STATUS_COMPLETED" }],
});

const ENV = ["SPARK_LIMITS_PATH", "SPARK_LEAF_VAULT", "SPARK_DAILY_BUDGET_SATS", "SPARK_SPEND_LEDGER_PATH", "SPARK_LN_DEDUP_PATH"];
const saved = {};
let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "send-outcome-"));
  for (const k of ENV) saved[k] = process.env[k];
  Object.assign(process.env, {
    SPARK_LIMITS_PATH: join(dir, "limits.json"),
    SPARK_LEAF_VAULT: "off",
    SPARK_DAILY_BUDGET_SATS: "100000",
    SPARK_SPEND_LEDGER_PATH: join(dir, "ledger.json"),
    SPARK_LN_DEDUP_PATH: join(dir, "ln-dedup"),
  });
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  await rm(dir, { recursive: true, force: true });
});

const mkWallet = (over = {}) => ({
  getSparkAddress: vi.fn(async () => TO),
  getIdentityPublicKey: vi.fn(async () => ME),
  transfer: vi.fn(async () => walletTransfer()),
  getLightningSendFeeEstimate: vi.fn(async () => 5),
  payLightningInvoice: vi.fn(async () => ({ id: "ln1", paymentPreimage: "00".repeat(32) })),
  getLightningSendRequest: vi.fn(async () => null),
  fulfillSparkInvoice: vi.fn(async () => ({ satsTransactionSuccess: [], tokenTransactionSuccess: [], satsTransactionErrors: [], tokenTransactionErrors: [], invalidInvoices: [] })),
  resolveSendOutcome: vi.fn(async () => ({ kind: "unknown" })),
  ...over,
});
// A Lightning payment in doubt loses its hold here, as when its process is
// killed: these tests are about the retry that only the dedup store knows of.
// With the hold, see spark-agent-ask-first-lightning.test.js.
const caught = (p) => Promise.resolve().then(p).then(() => null, async (e) => {
  if (e?.op === "lightning_pay") await rm(process.env.SPARK_APPROVALS_PATH, { recursive: true, force: true });
  return e;
});
const spent = async (agent) => (await agent.spendStatus()).spentSats;

describe("transfer: spark-sdk 0.16 outcomes", () => {
  it("unknown: PAYMENT_COMMITTED carrying the transferId, the spend kept, resolveSendOutcome named", async () => {
    const wallet = mkWallet({ transfer: vi.fn(async () => { throw new SparkSendOutcomeUnknownError(ID, new Error("UNAVAILABLE")); }) });
    const agent = new SparkAgent(wallet, NET);
    const err = await caught(() => agent.transfer({ to: TO, amount: 100 }));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", retryable: "check-first", transferId: ID, settled: null, op: "spark_transfer" });
    expect(err.nextStep).toContain(`resolveSendOutcome("${ID}")`);
    expect(err.nextStep).toMatch(/send exactly the same payment again \(same method, recipient and amount\) with transferId/);
    expect(err.nextStep).toMatch(/"idInUse"/);
    expect(await spent(agent)).toBe(100);
  });

  it("passes a caller's transferId through, canonical; the retry that completes is a success", async () => {
    const wallet = mkWallet();
    await new SparkAgent(wallet, NET).transfer({ to: TO, amount: 100, transferId: ID.toUpperCase() });
    expect(wallet.transfer).toHaveBeenCalledWith({ receiverSparkAddress: TO, amountSats: 100, transferId: ID });
  });

  it("idInUse for the same payment: PAYMENT_ALREADY_SETTLED with the transfer, this call's spend undone", async () => {
    const wallet = mkWallet({ transfer: vi.fn(async () => { throw new SparkTransferIdInUseError(ID, walletTransfer({ sats: 100 }), new Error("x")); }) });
    const agent = new SparkAgent(wallet, NET);
    const err = await caught(() => agent.transfer({ to: TO, amount: 100, transferId: ID }));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", transferId: ID, transfer: { id: "tr-1", amountSats: 100, to: TEST_IDENTITY_PUBKEY } });
    expect(err.message).toMatch(/ALREADY WENT THROUGH.*Nothing new was sent/);
    expect(await spent(agent)).toBe(0);
  });

  it("idInUse for another payment (amount or recipient differs): TRANSFER_ID_CONFLICT, nothing sent", async () => {
    const other = testSparkAddress(NET, "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5");
    for (const t of [walletTransfer({ sats: 999 }), walletTransfer({ to: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5" })]) {
      const wallet = mkWallet({ transfer: vi.fn(async () => { throw new SparkTransferIdInUseError(ID, t, new Error("x")); }) });
      const agent = new SparkAgent(wallet, NET);
      const err = await caught(() => agent.transfer({ to: TO, amount: 100, transferId: ID }));
      expect(err).toMatchObject({ code: "TRANSFER_ID_CONFLICT", field: "transferId", transferId: ID });
      expect(err.message).toMatch(/held by a committed transfer from this wallet.*Nothing was sent by this call/);
      // A resend whose amount was worked out again is the likeliest story: the
      // safe reading comes first, "call again without transferId" last.
      expect(err.nextStep.indexOf("that earlier attempt went through")).toBeGreaterThan(-1);
      expect(err.nextStep.indexOf("that earlier attempt went through")).toBeLessThan(err.nextStep.indexOf("call again without transferId"));
      expect(await spent(agent)).toBe(0);
    }
    expect(other).toMatch(/^sparkrt1/);
  });

  it("a bare SparkStartTransferError (rolled back): SPARK_REFUSED, not retryable as is, spend undone", async () => {
    const wallet = mkWallet({ transfer: vi.fn(async () => { throw new SparkStartTransferError("Failed to start transfer", { method: "POST" }); }) });
    const agent = new SparkAgent(wallet, NET);
    const err = await caught(() => agent.transfer({ to: TO, amount: 100 }));
    expect(err).toMatchObject({ code: "SPARK_REFUSED", retryable: "no" });
    expect(err.nextStep).toMatch(/Nothing was sent.*call again without transferId/);
    expect(await spent(agent)).toBe(0);
  });

  it("the same payment read from a transfer with no receiver edges, or an uncompressed key, is still the same payment", async () => {
    const uncompressed = secp256k1.ProjectivePoint.fromHex(TEST_IDENTITY_PUBKEY).toHex(false);
    const edgeless = { ...walletTransfer({ sats: 100 }), receivers: [], valueSentByWallet: 0, totalValue: 100 };
    const longKey = walletTransfer({ sats: 100, to: uncompressed });
    for (const t of [edgeless, longKey]) {
      const wallet = mkWallet({ transfer: vi.fn(async () => { throw new SparkTransferIdInUseError(ID, t, new Error("x")); }) });
      const err = await caught(() => new SparkAgent(wallet, NET).transfer({ to: TO, amount: 100, transferId: ID }));
      expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", transfer: { amountSats: 100 } });
    }
  });

  it("a resend refused while the SDK still holds the earlier send: nothing sent, spend undone, wait and resend", async () => {
    const held = new SparkSendOutcomeUnknownError(ID, new Error(`an earlier send under transfer ${ID} is unresolved`));
    const wallet = mkWallet({ transfer: vi.fn(async () => { throw held; }) });
    const agent = new SparkAgent(wallet, NET);
    const before = await spent(agent);
    const err = await caught(() => agent.transfer({ to: TO, amount: 100, transferId: ID }));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "EARLIER_SEND_HELD", transferId: ID });
    expect(err.message).toMatch(/nothing was sent by this call/);
    expect(err.nextStep).toMatch(/Wait about two minutes/);
    expect(await spent(agent)).toBe(before);
    // The same text naming another id is not this send's hold.
    const other = new SparkSendOutcomeUnknownError(ID, new Error(`an earlier send under transfer ${OTHER_ID} is unresolved`));
    const err2 = await caught(() => new SparkAgent(mkWallet({ transfer: vi.fn(async () => { throw other; }) }), NET).transfer({ to: TO, amount: 101, transferId: ID }));
    expect(err2.reason).toBeUndefined();
    expect(await spent(agent)).toBe(before + 101);
  });

  it("a retry under a caller's transferId that fails before sending is not \"nothing was sent\" (a restarted SDK forgets the earlier send)", async () => {
    const wallet = mkWallet({ transfer: vi.fn(async () => { throw new SparkValidationError("Total target amount exceeds available balance"); }) });
    const agent = new SparkAgent(wallet, NET);
    const before = await spent(agent);
    const err = await caught(() => agent.transfer({ to: TO, amount: 100, transferId: ID }));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "EARLIER_SEND_UNRESOLVED", transferId: ID });
    expect(err.message).toMatch(/nothing was sent by this call \(INSUFFICIENT_FUNDS/);
    expect(err.nextStep).toContain(`resolveSendOutcome("${ID}")`);
    expect(await spent(agent)).toBe(before); // this call sent nothing
  });

  it("a transferId needs spark-sdk 0.16: an older wallet would drop it, so it is refused before any send", async () => {
    const wallet = mkWallet();
    delete wallet.resolveSendOutcome;
    const agent = new SparkAgent(wallet, NET);
    await expect(agent.transfer({ to: TO, amount: 100, transferId: ID })).rejects.toMatchObject({ code: "SDK_UNSUPPORTED", field: "transferId" });
    await expect(agent.fulfillInvoice([{ invoice: satsInvoice(100, 1), transferId: ID }])).rejects.toMatchObject({ code: "SDK_UNSUPPORTED" });
    expect(wallet.transfer).not.toHaveBeenCalled();
    expect(wallet.fulfillSparkInvoice).not.toHaveBeenCalled();
    await agent.transfer({ to: TO, amount: 100 }); // without one, as before
    expect(wallet.transfer).toHaveBeenCalledTimes(1);
  });

  it("a dry run echoes the transferId", async () => {
    const preview = await new SparkAgent(mkWallet(), NET).transfer({ to: TO, amount: 100, transferId: ID, dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, transferId: ID });
  });

  it("refuses an unreadable or nil transferId before any wallet call", async () => {
    for (const bad of ["nope", "00000000-0000-0000-0000-000000000000", 123, ""]) {
      const wallet = mkWallet();
      await expect(new SparkAgent(wallet, NET).transfer({ to: TO, amount: 100, transferId: bad })).rejects.toMatchObject({ code: "BAD_INPUT", field: "transferId" });
      expect(wallet.transfer).not.toHaveBeenCalled();
    }
  });

  it("errors the SDK doesn't settle keep the old rules: unknown without an id, pre-send proven", async () => {
    let wallet = mkWallet({ transfer: vi.fn(async () => { throw new Error("socket hang up"); }) });
    let agent = new SparkAgent(wallet, NET);
    const unknown = await caught(() => agent.transfer({ to: TO, amount: 100 }));
    expect(unknown).toMatchObject({ code: "PAYMENT_COMMITTED" });
    expect(unknown.transferId).toBeUndefined();
    expect(await spent(agent)).toBe(100);
    wallet = mkWallet({ transfer: vi.fn(async () => { throw new SparkValidationError("Total target amount exceeds available balance"); }) });
    agent = new SparkAgent(wallet, NET);
    const before = await spent(agent);
    // Another amount: the same payment again would meet the one in doubt.
    await expect(agent.transfer({ to: TO, amount: 101 })).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    expect(await spent(agent)).toBe(before);
  });
});

describe("payLightningInvoice: the Spark fallback under spark-sdk 0.16", () => {
  it("the fallback's invoice checks are INVOICE_INVALID with the preferSpark:false step; the spend and dedup id go", async () => {
    for (const e of [
      new SparkValidationError("Invoice expired", { field: "invoice" }),
      new SparkValidationError("Sender public key mismatch", { field: "invoice" }),
      new SparkValidationError("Invalid amount", { field: "invoice", value: 1, expected: "Safe for number" }),
      new Error("Failed to fulfill spark invoice"),
    ]) {
      process.env.SPARK_LN_DEDUP_PATH = await mkdtemp(join(dir, "dedup-")); // one invoice, one store: no earlier attempt
      const calls = [];
      const wallet = mkWallet({ payLightningInvoice: vi.fn(async (p) => { calls.push(String(p.transferId)); if (calls.length === 1) throw e; return { id: "ln1", paymentPreimage: "00".repeat(32) }; }) });
      const agent = new SparkAgent(wallet, NET);
      const inv = await invoice2000();
      const before = await spent(agent);
      const err = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
      expect(err, e.message).toMatchObject({ code: "INVOICE_INVALID", field: "bolt11" });
      expect(err.nextStep).toMatch(/preferSpark: false/);
      expect(await spent(agent)).toBe(before);
      await agent.payLightningInvoice(inv, { maxAmountSats: 3000 });
      expect(calls[1]).not.toBe(calls[0]); // the refused attempt's id was dropped
    }
  });

  it("payLightningInvoice's own \"Invalid amount\" (not an invoice check) stays BAD_INPUT", async () => {
    const wallet = mkWallet({ payLightningInvoice: vi.fn(async () => { throw new SparkValidationError("Invalid amount", { field: "amountSats", value: -1 }); }) });
    const err = await caught(async () => new SparkAgent(wallet, NET).payLightningInvoice(await invoice2000(), { maxAmountSats: 3000 }));
    expect(err).toMatchObject({ code: "BAD_INPUT", field: "amountSats" });
  });

  it("unknown: PAYMENT_COMMITTED on the dedup id; a retry reuses it, and idInUse then reads as already settled", async () => {
    const ids = [];
    let n = 0;
    const wallet = mkWallet({
      payLightningInvoice: vi.fn(async (p) => {
        ids.push(String(p.transferId));
        n++;
        if (n === 1) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("DEADLINE_EXCEEDED"));
        throw new SparkTransferIdInUseError(String(p.transferId), walletTransfer({ sats: 2000 }), new Error("x"));
      }),
    });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    const first = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(first).toMatchObject({ code: "PAYMENT_COMMITTED", transferId: ids[0] });
    expect(first.nextStep).toMatch(/Retrying THIS invoice through payLightningInvoice is safe/);
    const second = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(ids[1]).toBe(ids[0]);
    expect(second).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", transferId: ids[0], transfer: { amountSats: 2000 } });
  });

  it("idInUse on a caller's fresh transferId is TRANSFER_ID_CONFLICT, nothing sent", async () => {
    const wallet = mkWallet({ payLightningInvoice: vi.fn(async (p) => { throw new SparkTransferIdInUseError(String(p.transferId), walletTransfer({ sats: 7 }), new Error("x")); }) });
    const agent = new SparkAgent(wallet, NET);
    const err = await caught(async () => agent.payLightningInvoice(await invoice2000(), { maxAmountSats: 3000, transferId: OTHER_ID }));
    expect(err).toMatchObject({ code: "TRANSFER_ID_CONFLICT", field: "transferId" });
    expect(await spent(agent)).toBe(0);
  });

  it("rolled back (bare SparkStartTransferError): SPARK_REFUSED, and even a reused dedup id is dropped", async () => {
    const ids = [];
    let n = 0;
    const wallet = mkWallet({
      payLightningInvoice: vi.fn(async (p) => {
        ids.push(String(p.transferId));
        n++;
        if (n === 1) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("x"));
        if (n === 2) throw new SparkStartTransferError("Failed to start transfer", {});
        return { id: "ln1", paymentPreimage: "00".repeat(32) };
      }),
    });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    const second = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(ids[1]).toBe(ids[0]);
    expect(second).toMatchObject({ code: "SPARK_REFUSED", retryable: "no" });
    await agent.payLightningInvoice(inv, { maxAmountSats: 3000 });
    expect(ids[2]).not.toBe(ids[0]); // a new attempt, a new id: the operators keep the old one
  });

  it("refuses the nil UUID before any wallet call (spark-sdk 0.16 refuses it, and it stuck in the dedup store)", async () => {
    const wallet = mkWallet();
    const err = await caught(async () => new SparkAgent(wallet, NET).payLightningInvoice(await invoice2000(), { maxAmountSats: 3000, transferId: "00000000-0000-0000-0000-000000000000" }));
    expect(err).toMatchObject({ code: "BAD_INPUT", field: "transferId" });
    expect(wallet.payLightningInvoice).not.toHaveBeenCalled();
  });

  it("the SDK's notSent decides over the operators' \"already exists\" text: a rolled-back send isn't settled", async () => {
    const ids = [];
    let n = 0;
    const wallet = mkWallet({
      payLightningInvoice: vi.fn(async (p) => {
        ids.push(String(p.transferId));
        n++;
        if (n === 1) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("x"));
        throw new SparkStartTransferError("Failed to start transfer", { error: new Error(`ALREADY_EXISTS: transfer ${p.transferId} cannot be matched to this request`) });
      }),
    });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    const second = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(ids[1]).toBe(ids[0]);
    expect(second).toMatchObject({ code: "SPARK_REFUSED" });
    await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(ids[2]).not.toBe(ids[0]); // the dead id was dropped
  });

  it("a retry under a recorded id whose embedded Spark invoice now fails its check is PAYMENT_COMMITTED, not \"ask for a new invoice\"", async () => {
    let n = 0;
    const wallet = mkWallet({
      payLightningInvoice: vi.fn(async (p) => {
        n++;
        if (n === 1) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("x"));
        throw new SparkValidationError("Invoice expired", { field: "invoice" });
      }),
    });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    const first = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    const before = await spent(agent);
    const second = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(second).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "EARLIER_SEND_UNRESOLVED", transferId: first.transferId });
    expect(second.nextStep).toContain(`resolveSendOutcome("${first.transferId}")`);
    expect(await spent(agent)).toBe(before); // this attempt's own spend is undone
  });

  it("with dedup off, a resend under its own id that the SDK finds held reads safety-first, not \"call again without transferId\" first", async () => {
    process.env.SPARK_LN_DEDUP = "off";
    try {
      const wallet = mkWallet({ payLightningInvoice: vi.fn(async (p) => { throw new SparkTransferIdInUseError(String(p.transferId), walletTransfer({ sats: 2000 }), new Error("x")); }) });
      const err = await caught(async () => new SparkAgent(wallet, NET).payLightningInvoice(await invoice2000(), { maxAmountSats: 3000, transferId: ID }));
      expect(err).toMatchObject({ code: "TRANSFER_ID_CONFLICT" });
      expect(err.nextStep.indexOf("that earlier attempt went through")).toBeLessThan(err.nextStep.indexOf("call again without transferId"));
    } finally {
      delete process.env.SPARK_LN_DEDUP;
    }
  });

  it("after a restart, \"Failed to initiate preimage swap\" stays unknown and keeps the dedup id", async () => {
    const ids = [];
    const wallet = mkWallet({ payLightningInvoice: vi.fn(async (p) => { ids.push(String(p.transferId)); throw new SparkRequestError("Failed to initiate preimage swap"); }) });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    expect(await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }))).toMatchObject({ code: "PAYMENT_COMMITTED" });
    await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(ids[1]).toBe(ids[0]);
  });
});

describe("spark-sdk 0.17: a Lightning payment whose outcome is unknown, and the retry that resumes it", () => {
  const noSwap = () => new SparkValidationError("No Lightning swap from this wallet under the transfer id. The SSP was not asked: the send this was meant for is as unresolved as before, and its swap stays held", { field: "transferId" });
  const request = (status, id = "ln-held") => ({ id, status, encodedInvoice: "lnbc", paymentPreimage: status === "TRANSFER_COMPLETED" ? "00".repeat(32) : undefined });
  // First attempt: the operators took the swap, the SSP never answered.
  const unanswered = () => vi.fn(async (p) => { throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("SSP gave no answer")); });

  it("unknown over Lightning: PAYMENT_COMMITTED on the dedup id, saying it can still be in flight and how to retry", async () => {
    const wallet = mkWallet({ payLightningInvoice: unanswered(), resumeLightningSend: vi.fn() });
    const agent = new SparkAgent(wallet, NET);
    const err = await caught(async () => agent.payLightningInvoice(await invoice2000(), { maxAmountSats: 3000 }));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", retryable: "check-first" });
    expect(err.transferId).toBe(String(wallet.payLightningInvoice.mock.calls[0][0].transferId));
    expect(err.nextStep).toMatch(/can still be in flight: retry this same invoice with payLightningInvoice/);
    expect(err.nextStep).toMatch(/Never pay a new invoice for this purchase, or under a new transferId/);
    expect(wallet.resumeLightningSend).not.toHaveBeenCalled(); // a first attempt pays; it doesn't resume
    expect(await spent(agent)).toBeGreaterThan(0);
  });

  it("the retry resumes the held payment instead of paying anew: same id, this call's cap, nothing new counted", async () => {
    const wallet = mkWallet({ payLightningInvoice: unanswered(), resumeLightningSend: vi.fn(async () => request("LIGHTNING_PAYMENT_INITIATED")) });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    const first = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    const afterFirst = await spent(agent);
    const r = await agent.payLightningInvoice(inv, { maxAmountSats: 3000 });
    expect(wallet.resumeLightningSend).toHaveBeenCalledWith({ invoice: inv, transferId: first.transferId, maxFeeSats: 25 });
    expect(wallet.payLightningInvoice).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ id: "ln-held", resumed: true, dedupReused: true });
    expect(await spent(agent)).toBe(afterFirst);
  });

  it("no Lightning swap under the id (the earlier attempt went over Spark, or never swapped): pays as before", async () => {
    let n = 0;
    const wallet = mkWallet({
      payLightningInvoice: vi.fn(async (p) => { if (++n === 1) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("x")); return { id: "ln2", paymentPreimage: "00".repeat(32) }; }),
      resumeLightningSend: vi.fn(async () => { throw noSwap(); }),
    });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    const first = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    const r = await agent.payLightningInvoice(inv, { maxAmountSats: 3000 });
    expect(wallet.resumeLightningSend).toHaveBeenCalledTimes(1);
    expect(String(wallet.payLightningInvoice.mock.calls[1][0].transferId)).toBe(first.transferId);
    expect(r.resumed).toBeUndefined();
  });

  it("the resume still gets no answer: PAYMENT_COMMITTED, no new payment, this call not counted", async () => {
    const wallet = mkWallet({ payLightningInvoice: unanswered(), resumeLightningSend: vi.fn(async (p) => { throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("still nothing")); }) });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    const first = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    const afterFirst = await spent(agent);
    const err = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", transferId: first.transferId });
    expect(err.message).toMatch(/Nothing new was sent by this call/);
    expect(wallet.payLightningInvoice).toHaveBeenCalledTimes(1);
    expect(await spent(agent)).toBe(afterFirst);
  });

  it("a held swap the resume can't take (its fee is above this call's cap): PAYMENT_COMMITTED, the fee named, no new payment", async () => {
    const tooDear = new SparkValidationError("maxFeeSats does not cover what the swap holds above the amount. The SSP was not asked", { field: "maxFeeSats", value: 25, expected: "40 sats" });
    const wallet = mkWallet({ payLightningInvoice: unanswered(), resumeLightningSend: vi.fn(async () => { throw tooDear; }) });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    const err = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "EARLIER_SEND_UNRESOLVED" });
    expect(err.message).toMatch(/holds 40 sats in fees/);
    expect(err.nextStep).toMatch(/maxFeeSats of at least 40 sats.*ask them first/);
    expect(wallet.payLightningInvoice).toHaveBeenCalledTimes(1);
  });

  it("the resumed payment failed: LIGHTNING_PAYMENT_FAILED, and its dead id goes so a later payment can mint a new one", async () => {
    for (const [status, returned] of [["LIGHTNING_PAYMENT_FAILED", false], ["USER_SWAP_RETURNED", true]]) {
      process.env.SPARK_LN_DEDUP_PATH = await mkdtemp(join(dir, "ln-dedup-"));
      let n = 0;
      const wallet = mkWallet({
        payLightningInvoice: vi.fn(async (p) => { if (++n === 1) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("x")); return { id: "ln3", paymentPreimage: "00".repeat(32) }; }),
        resumeLightningSend: vi.fn(async () => request(status)),
      });
      const agent = new SparkAgent(wallet, NET);
      const inv = await invoice2000();
      const first = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
      const err = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
      expect(err).toMatchObject({ code: "LIGHTNING_PAYMENT_FAILED", status, fundsReturned: returned, retryable: returned ? "yes" : "check-first" });
      await agent.payLightningInvoice(inv, { maxAmountSats: 3000 });
      expect(String(wallet.payLightningInvoice.mock.calls[1][0].transferId)).not.toBe(first.transferId);
    }
  });

  it("an SDK without resumeLightningSend retries as before", async () => {
    let n = 0;
    const wallet = mkWallet({ payLightningInvoice: vi.fn(async (p) => { if (++n === 1) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("x")); return { id: "ln4", paymentPreimage: "00".repeat(32) }; }) });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    await agent.payLightningInvoice(inv, { maxAmountSats: 3000 });
    expect(wallet.payLightningInvoice).toHaveBeenCalledTimes(2);
  });

  it("the SSP's refusal under an id the SDK chose (dedup off): PAYMENT_COMMITTED (LIGHTNING_SEND_REFUSED), counted, resolve before paying", async () => {
    process.env.SPARK_LN_DEDUP = "off";
    try {
      const wallet = mkWallet({ payLightningInvoice: vi.fn(async () => { throw new SparkLightningSendRefusedError(ID, "InvalidInputException", new Error("refused")); }) });
      const agent = new SparkAgent(wallet, NET);
      const err = await caught(async () => agent.payLightningInvoice(await invoice2000(), { maxAmountSats: 3000 }));
      expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "LIGHTNING_SEND_REFUSED", transferId: ID, retryable: "check-first" });
      expect(err.nextStep).toContain(`resolveSendOutcome("${ID}")`);
      expect(await spent(agent)).toBeGreaterThan(0);
    } finally {
      delete process.env.SPARK_LN_DEDUP;
    }
  });
});

describe("a retry settles the earlier attempt first (review 2026-12-04)", () => {
  const noSwap = () => new SparkValidationError("No Lightning swap from this wallet under the transfer id. The SSP was not asked", { field: "transferId" });
  const unanswered = (n = 1) => { let k = 0; return vi.fn(async (p) => { if (++k <= n) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("SSP gave no answer")); return { id: "ln-new", paymentPreimage: "00".repeat(32) }; }); };

  it("notSent: the dead id goes, and the same call pays anew under a new id", async () => {
    const wallet = mkWallet({ payLightningInvoice: unanswered(1), resumeLightningSend: vi.fn(), resolveSendOutcome: vi.fn(async () => ({ kind: "notSent" })) });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    const first = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    const r = await agent.payLightningInvoice(inv, { maxAmountSats: 3000 });
    expect(wallet.resolveSendOutcome).toHaveBeenCalledWith(first.transferId);
    expect(wallet.resumeLightningSend).not.toHaveBeenCalled();
    expect(String(wallet.payLightningInvoice.mock.calls[1][0].transferId)).not.toBe(first.transferId);
    expect(r).toMatchObject({ id: "ln-new", dedupReused: false });
  });

  it("notSent with SPARK_LN_DEDUP off and the caller's id: LIGHTNING_PAYMENT_FAILED, sats back, call again without that id", async () => {
    process.env.SPARK_LN_DEDUP = "off";
    try {
      const wallet = mkWallet({ resolveSendOutcome: vi.fn(async () => ({ kind: "notSent" })), resumeLightningSend: vi.fn() });
      const err = await caught(async () => new SparkAgent(wallet, NET).payLightningInvoice(await invoice2000(), { maxAmountSats: 3000, transferId: ID }));
      expect(err).toMatchObject({ code: "LIGHTNING_PAYMENT_FAILED", fundsReturned: true, retryable: "yes", transferId: ID });
      expect(err.nextStep).toMatch(/without transferId/);
      expect(wallet.payLightningInvoice).not.toHaveBeenCalled();
    } finally {
      delete process.env.SPARK_LN_DEDUP;
    }
  });

  it("with SPARK_LN_DEDUP off and the caller's id, a held payment is resumed too", async () => {
    process.env.SPARK_LN_DEDUP = "off";
    try {
      const wallet = mkWallet({ resumeLightningSend: vi.fn(async () => ({ id: "ln-held", status: "LIGHTNING_PAYMENT_INITIATED" })) });
      const r = await new SparkAgent(wallet, NET).payLightningInvoice(await invoice2000(), { maxAmountSats: 3000, transferId: ID });
      expect(r).toMatchObject({ id: "ln-held", resumed: true });
      expect(wallet.payLightningInvoice).not.toHaveBeenCalled();
    } finally {
      delete process.env.SPARK_LN_DEDUP;
    }
  });

  it("the resume comes before the fee estimate and the budget, which don't apply to a payment already made", async () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "2500"; // room for one attempt, not two
    const wallet = mkWallet({ payLightningInvoice: unanswered(1), resumeLightningSend: vi.fn(async () => ({ id: "ln-held", status: "LIGHTNING_PAYMENT_INITIATED" })) });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    wallet.getLightningSendFeeEstimate.mockImplementation(async () => { throw new Error("SSP down"); });
    const r = await agent.payLightningInvoice(inv, { maxAmountSats: 3000 });
    expect(r).toMatchObject({ resumed: true });
  });

  it("the resume answers even after the invoice expired", async () => {
    const expired = freshInvoice((await invoice2000()), Math.floor(Date.now() / 1000) - 7 * 86400);
    const store = createTransferIdStore({ dir: process.env.SPARK_LN_DEDUP_PATH });
    const { transferId } = await store.idForInvoice(expired, () => OTHER_ID);
    const wallet = mkWallet({ resumeLightningSend: vi.fn(async () => ({ id: "ln-held", status: "TRANSFER_COMPLETED", paymentPreimage: "00".repeat(32) })) });
    const r = await new SparkAgent(wallet, NET).payLightningInvoice(expired, { maxAmountSats: 3000 });
    expect(wallet.resumeLightningSend).toHaveBeenCalledWith(expect.objectContaining({ transferId }));
    expect(r).toMatchObject({ resumed: true, status: "TRANSFER_COMPLETED" });
  });

  it("an amountless invoice resumes with the earlier attempt's amount, and a different amount is refused", async () => {
    const inv = amountlessInvoice(await invoice2000());
    const wallet = mkWallet({ payLightningInvoice: unanswered(1), resumeLightningSend: vi.fn(async () => ({ id: "ln-held", status: "LIGHTNING_PAYMENT_INITIATED" })) });
    const agent = new SparkAgent(wallet, NET);
    await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000, amountSats: 1000 }));
    const err = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000, amountSats: 990 }));
    expect(err).toMatchObject({ code: "AMOUNT_MISMATCH", field: "amountSats" });
    expect(err.nextStep).toMatch(/amountSats: 1000/);
    await agent.payLightningInvoice(inv, { maxAmountSats: 3000, amountSats: 1000 });
    expect(wallet.resumeLightningSend).toHaveBeenCalledWith(expect.objectContaining({ amountSatsToSend: 1000 }));
  });

  it("the operators' duplicate-id text alone isn't \"settled\": resolveSendOutcome has to agree", async () => {
    for (const [verdict, code] of [["unknown", "PAYMENT_COMMITTED"], ["committed", "PAYMENT_ALREADY_SETTLED"]]) {
      process.env.SPARK_LN_DEDUP_PATH = await mkdtemp(join(dir, "ln-dedup-"));
      let n = 0;
      const wallet = mkWallet({
        payLightningInvoice: vi.fn(async (p) => {
          if (++n === 1) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("x"));
          throw new SparkRequestError("Failed to initiate preimage swap", { error: new Error(`ALREADY_EXISTS: transfer ${p.transferId} cannot be matched to this request`) });
        }),
        resumeLightningSend: vi.fn(async () => { throw noSwap(); }),
        resolveSendOutcome: vi.fn(async () => ({ kind: verdict })),
      });
      const agent = new SparkAgent(wallet, NET);
      const inv = await invoice2000();
      await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
      const err = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
      expect(err.code).toBe(code);
    }
  });

  it("a retry under the recorded id that fails before sending is EARLIER_SEND_UNRESOLVED, not \"nothing was sent\"", async () => {
    let n = 0;
    const wallet = mkWallet({
      payLightningInvoice: vi.fn(async (p) => {
        if (++n === 1) throw new SparkSendOutcomeUnknownError(String(p.transferId), new Error("x"));
        throw new SparkValidationError("Total target amount exceeds available balance");
      }),
      resumeLightningSend: vi.fn(async () => { throw noSwap(); }),
    });
    const agent = new SparkAgent(wallet, NET);
    const inv = await invoice2000();
    const first = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    const err = await caught(() => agent.payLightningInvoice(inv, { maxAmountSats: 3000 }));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "EARLIER_SEND_UNRESOLVED", transferId: first.transferId });
  });

  it("with SPARK_LN_DEDUP off, the unknown step says to pass the transferId, and never \"can't pay twice\"", async () => {
    process.env.SPARK_LN_DEDUP = "off";
    try {
      const wallet = mkWallet({ payLightningInvoice: unanswered(1) });
      const err = await caught(async () => new SparkAgent(wallet, NET).payLightningInvoice(await invoice2000(), { maxAmountSats: 3000 }));
      expect(err.code).toBe("PAYMENT_COMMITTED");
      expect(err.nextStep).toContain(`transferId: "${err.transferId}"`);
      expect(err.nextStep).not.toMatch(/can't pay twice/);
    } finally {
      delete process.env.SPARK_LN_DEDUP;
    }
  });

  it("fulfillInvoice: a retry under an entry's transferId that fails before sending is EARLIER_SEND_UNRESOLVED", async () => {
    const wallet = mkWallet({ fulfillSparkInvoice: vi.fn(async () => { throw new SparkValidationError("Total target amount exceeds available balance"); }) });
    const err = await caught(() => new SparkAgent(wallet, NET).fulfillInvoice([{ invoice: satsInvoice(100, 1), transferId: ID }]));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "EARLIER_SEND_UNRESOLVED", transferId: ID });
  });
});

describe("fulfillInvoice: transferIds and spark-sdk 0.16 outcomes", () => {
  it("passes each sats invoice's transferId to the SDK; refuses one on a token invoice, a duplicate, or a bad one", async () => {
    const wallet = mkWallet();
    const agent = new SparkAgent(wallet, NET);
    await agent.fulfillInvoice([{ invoice: satsInvoice(100, 1), transferId: ID }, { invoice: satsInvoice(200, 2) }]);
    expect(wallet.fulfillSparkInvoice).toHaveBeenCalledWith([{ invoice: satsInvoice(100, 1), transferId: ID }, { invoice: satsInvoice(200, 2) }]);
    await expect(agent.fulfillInvoice([{ invoice: satsInvoice(100, 1), transferId: ID }, { invoice: satsInvoice(200, 2), transferId: ID }]))
      .rejects.toMatchObject({ code: "BAD_INPUT", field: "transferId" });
    await expect(agent.fulfillInvoice([{ invoice: satsInvoice(100, 1), transferId: "x" }])).rejects.toMatchObject({ code: "BAD_INPUT", field: "transferId" });
    await expect(agent.fulfillInvoice([{ invoice: testSparkInvoice(NET, { amount: 100 }), transferId: ID }])).resolves.toBeDefined();
    expect(wallet.fulfillSparkInvoice).toHaveBeenCalledTimes(2);
  });

  it("an invalid entry that is an unresolved earlier send is PAYMENT_COMMITTED, not \"nothing paid\"", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: vi.fn(async () => ({ satsTransactionSuccess: [], tokenTransactionSuccess: [], satsTransactionErrors: [], tokenTransactionErrors: [], invalidInvoices: [{ invoice: inv, error: new SparkSendOutcomeUnknownError(ID, new SparkValidationError("Invoice expired")) }] })) });
    const agent = new SparkAgent(wallet, NET);
    const err = await caught(() => agent.fulfillInvoice([{ invoice: inv, transferId: ID }]));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", transferId: ID, failed: [{ invoice: inv, outcome: "unknown", transferId: ID }] });
    expect(err.message).toMatch(/nothing was sent by this call/);
    expect(await spent(agent)).toBe(0);
  });

  it("after a restart the SDK forgets the earlier send: an invalid entry carrying a transferId is still PAYMENT_COMMITTED", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: vi.fn(async () => ({ satsTransactionSuccess: [], tokenTransactionSuccess: [], satsTransactionErrors: [], tokenTransactionErrors: [], invalidInvoices: [{ invoice: inv, error: new SparkValidationError("Invoice expired") }] })) });
    const agent = new SparkAgent(wallet, NET);
    const err = await caught(() => agent.fulfillInvoice([{ invoice: inv, transferId: ID }]));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", transferId: ID, failed: [{ invoice: inv, outcome: "unknown", transferId: ID }] });
    expect(await spent(agent)).toBe(0);
  });

  it("one invoice, one verdict: the codes transfer() gives (conflict, already paid, rolled back, held)", async () => {
    const inv = satsInvoice(100, 1);
    const one = (error) => mkWallet({ fulfillSparkInvoice: vi.fn(async () => ({ satsTransactionSuccess: [], tokenTransactionSuccess: [], tokenTransactionErrors: [], invalidInvoices: [], satsTransactionErrors: [{ invoice: inv, error }] })) });
    const cases = [
      [new SparkTransferIdInUseError(ID, walletTransfer({ sats: 999 }), new Error("x")), { code: "TRANSFER_ID_CONFLICT", transferId: ID, transfer: { amountSats: 999 } }],
      [new SparkTransferIdInUseError(ID, { ...walletTransfer({ id: "earlier", sats: 100 }), sparkInvoice: inv }, new Error("x")), { code: "PAYMENT_ALREADY_SETTLED", failed: [{ outcome: "alreadyPaid", paidBy: { id: "earlier" }, paidByThisCall: false }] }],
      [new SparkStartTransferError("Failed to start transfer", {}), { code: "SPARK_REFUSED" }],
      [new SparkSendOutcomeUnknownError(ID, new Error(`an earlier send under transfer ${ID} is unresolved`)), { code: "PAYMENT_COMMITTED", reason: "EARLIER_SEND_HELD", transferId: ID }],
    ];
    for (const [error, want] of cases) {
      const agent = new SparkAgent(one(error), NET);
      const err = await caught(() => agent.fulfillInvoice([{ invoice: inv, transferId: ID }]));
      expect(err).toMatchObject(want);
      expect(await spent(agent)).toBe(0); // this call sent nothing
    }
  });

  it("several unknown sends: no single err.transferId, and the step says to resolve each", async () => {
    const [a, b] = [satsInvoice(100, 1), satsInvoice(200, 2)];
    const wallet = mkWallet({ fulfillSparkInvoice: vi.fn(async () => ({ satsTransactionSuccess: [], tokenTransactionSuccess: [], tokenTransactionErrors: [], invalidInvoices: [], satsTransactionErrors: [
      { invoice: a, error: new SparkSendOutcomeUnknownError(ID, new Error("x")) },
      { invoice: b, error: new SparkSendOutcomeUnknownError(OTHER_ID, new Error("y")) },
    ] })) });
    const agent = new SparkAgent(wallet, NET);
    const err = await caught(() => agent.fulfillInvoice([{ invoice: a }, { invoice: b }]));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", failed: [{ transferId: ID }, { transferId: OTHER_ID }] });
    expect(err.transferId).toBeUndefined();
    expect(err.nextStep).toMatch(/For every entry with a transferId, call agent.resolveSendOutcome/);
    expect(await spent(agent)).toBe(300);
  });

  it("an upper-case invoice (from a QR code) is sent and matched in lower case", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet();
    await new SparkAgent(wallet, NET).fulfillInvoice([{ invoice: inv.toUpperCase() }]);
    expect(wallet.fulfillSparkInvoice).toHaveBeenCalledWith([{ invoice: inv }]);
  });

  it("a plain invalid invoice is still INVOICE_REFUSED with nothing paid", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: vi.fn(async () => ({ satsTransactionSuccess: [], tokenTransactionSuccess: [], satsTransactionErrors: [], tokenTransactionErrors: [], invalidInvoices: [{ invoice: inv, error: new SparkValidationError("Invoice expired") }] })) });
    await expect(new SparkAgent(wallet, NET).fulfillInvoice([{ invoice: inv }])).rejects.toMatchObject({ code: "INVOICE_REFUSED" });
  });

  it("failed sends say what became of each, with the operator's reason and transferId", async () => {
    const [a, b, c] = [satsInvoice(100, 1), satsInvoice(200, 2), satsInvoice(300, 3)];
    const wallet = mkWallet({
      fulfillSparkInvoice: vi.fn(async () => ({
        satsTransactionSuccess: [], tokenTransactionSuccess: [], tokenTransactionErrors: [], invalidInvoices: [],
        satsTransactionErrors: [
          { invoice: a, error: new SparkSendOutcomeUnknownError(ID, new Error("invoice already paid")) },
          { invoice: b, error: new SparkTransferIdInUseError(OTHER_ID, walletTransfer({ sats: 200 }), new Error("x")) },
          { invoice: c, error: new SparkStartTransferError("Failed to start transfer", {}) },
        ],
      })),
    });
    const err = await caught(() => new SparkAgent(wallet, NET).fulfillInvoice([{ invoice: a }, { invoice: b }, { invoice: c }]));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", retryable: "check-first" });
    expect(err.failed).toEqual([
      expect.objectContaining({ invoice: a, outcome: "unknown", transferId: ID, reason: expect.stringMatching(/operator: invoice already paid/) }),
      expect.objectContaining({ invoice: b, outcome: "idInUse", transferId: OTHER_ID, transfer: expect.objectContaining({ amountSats: 200 }) }),
      expect.objectContaining({ invoice: c, outcome: "notSent" }),
    ]);
    expect(err.nextStep).toContain(`resolveSendOutcome("${ID}")`);
  });
});

describe("an invoice that is already paid (spark-sdk 0.16 leaves it unknown)", () => {
  const paidRefusal = (id) => new SparkSendOutcomeUnknownError(id, new SparkStartTransferError(
    "Failed to start transfer: /spark.SparkService/start_transfer_v2 FAILED_PRECONDITION: consensus send transfer failed: prepare failed: rpc error: code = FailedPrecondition desc = failed to create transfer rows for x: unable to create and lock spark invoice: invoice has already been paid",
    {},
  ));
  const fulfilling = (inv, err) => vi.fn(async () => ({ satsTransactionSuccess: [], tokenTransactionSuccess: [], tokenTransactionErrors: [], invalidInvoices: [], satsTransactionErrors: [{ invoice: inv, error: err }] }));
  // The operators' record: paid by transfer `payId`, sent by `sender` (null: unreadable).
  const operators = (inv, payId, sender) => ({
    querySparkInvoices: vi.fn(async () => finalized(inv, payId)),
    getIdentityPublicKey: vi.fn(async () => ME),
    getTransfer: vi.fn(async () => (sender ? { ...walletTransfer({ id: payId }), senderIdentityPublicKey: sender } : undefined)),
  });

  it("paid by an earlier transfer of this wallet: PAYMENT_ALREADY_SETTLED naming it, this call's spend undone", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: fulfilling(inv, paidRefusal(ID)), ...operators(inv, OTHER_ID, ME) });
    const agent = new SparkAgent(wallet, NET);
    const before = await spent(agent);
    const err = await caught(() => agent.fulfillInvoice([{ invoice: inv }]));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", transferId: OTHER_ID, failed: [{ invoice: inv, outcome: "alreadyPaid", paidBy: { id: OTHER_ID }, paidByThisCall: false }] });
    expect(err.message).toMatch(/ALREADY PAID.*paid by this wallet's transfer/);
    expect(wallet.querySparkInvoices).toHaveBeenCalledWith([inv]);
    expect(await spent(agent)).toBe(before);
  });

  it("paid by another wallet, as the operators record it: paidBy null with that transfer's id, nothing counted", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: fulfilling(inv, paidRefusal(ID)), ...operators(inv, OTHER_ID, SOMEONE) });
    const agent = new SparkAgent(wallet, NET);
    const before = await spent(agent);
    const err = await caught(() => agent.fulfillInvoice([{ invoice: inv }]));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", failed: [{ outcome: "alreadyPaid", paidBy: null, paidByTransferId: OTHER_ID }] });
    expect(err.message).toMatch(/paid by another wallet's transfer/);
    expect(await spent(agent)).toBe(before);
  });

  it("the paying transfer can't be read: paid, payer unknown (not \"another wallet\"), PAYMENT_COMMITTED, the spend counted", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: fulfilling(inv, paidRefusal(ID)), ...operators(inv, OTHER_ID, null) });
    const agent = new SparkAgent(wallet, NET);
    const before = await spent(agent);
    const err = await caught(() => agent.fulfillInvoice([{ invoice: inv }]));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", failed: [{ outcome: "alreadyPaid", paidBy: undefined }] });
    expect(err.message).not.toMatch(/another wallet/);
    expect(await spent(agent)).toBe(before + 100);
  });

  it("paid by this call's own id but unreadable: settled by this call, never also \"another wallet\"", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: fulfilling(inv, paidRefusal(ID)), ...operators(inv, ID, null) });
    const err = await caught(() => new SparkAgent(wallet, NET).fulfillInvoice([{ invoice: inv }]));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", failed: [{ paidByThisCall: true }] });
    expect(err.failed[0].paidBy).not.toBeNull();
    expect(err.message).toMatch(/this call's own transfer/);
    expect(err.message).not.toMatch(/another wallet/);
  });

  it("reads the payer from senders, the SDK's authoritative field", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({
      fulfillSparkInvoice: fulfilling(inv, paidRefusal(ID)),
      ...operators(inv, OTHER_ID, SOMEONE),
      getTransfer: vi.fn(async () => ({ ...walletTransfer({ id: OTHER_ID }), senderIdentityPublicKey: SOMEONE, senders: [{ identityPublicKey: ME }] })),
    });
    const err = await caught(() => new SparkAgent(wallet, NET).fulfillInvoice([{ invoice: inv }]));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", failed: [{ paidBy: { id: OTHER_ID } }] });
  });

  it("paid by this very send (a resent copy committed): settled, and the spend stays counted", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: fulfilling(inv, paidRefusal(ID)), ...operators(inv, ID, ME) });
    const agent = new SparkAgent(wallet, NET);
    const before = await spent(agent);
    const err = await caught(() => agent.fulfillInvoice([{ invoice: inv }]));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", failed: [{ paidByThisCall: true }] });
    expect(await spent(agent)).toBe(before + 100);
  });

  it("an upper-case invoice is asked about in lower case, as the operators store it", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: fulfilling(inv, paidRefusal(ID)), ...operators(inv, OTHER_ID, ME) });
    const err = await caught(() => new SparkAgent(wallet, NET).fulfillInvoice([{ invoice: inv.toUpperCase() }]));
    expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", failed: [{ paidBy: { id: OTHER_ID } }] });
  });

  it("when the operators can't be asked, or don't show it finalized, it stays PAYMENT_COMMITTED and claims nothing about who paid", async () => {
    // An invoice each: a second try at one in doubt is refused.
    for (const [i, make] of [
      () => ({ querySparkInvoices: vi.fn(async () => { throw new Error("UNAVAILABLE"); }) }),
      (inv) => ({ ...operators(inv, OTHER_ID, ME), querySparkInvoices: vi.fn(async () => finalized(inv, OTHER_ID, 1)) }),
      (inv) => ({ ...operators(inv, OTHER_ID, ME), getTransfer: vi.fn(async () => { throw new Error("UNAVAILABLE"); }) }),
    ].entries()) {
      const inv = satsInvoice(100, i + 1);
      const over = make(inv);
      const wallet = mkWallet({ fulfillSparkInvoice: fulfilling(inv, paidRefusal(ID)), getIdentityPublicKey: vi.fn(async () => ME), ...over });
      const err = await caught(() => new SparkAgent(wallet, NET).fulfillInvoice([{ invoice: inv }]));
      expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", failed: [{ outcome: "alreadyPaid", paidBy: undefined }] });
    }
  });

  it("an unknown send with any other operator reason stays unknown", async () => {
    const inv = satsInvoice(100, 1);
    const wallet = mkWallet({ fulfillSparkInvoice: fulfilling(inv, new SparkSendOutcomeUnknownError(ID, new Error("RESOURCE_EXHAUSTED: busy"))), ...operators(inv, OTHER_ID, ME) });
    const err = await caught(() => new SparkAgent(wallet, NET).fulfillInvoice([{ invoice: inv }]));
    expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", transferId: ID, failed: [{ outcome: "unknown", transferId: ID }] });
    expect(wallet.querySparkInvoices).not.toHaveBeenCalled();
  });

  describe("Lightning's Spark route, when the Spark invoice inside is already paid", () => {
    const embedded = invoiceSparkFallback(EMBEDDING);
    const paying = (over) => mkWallet({ payLightningInvoice: vi.fn(async (p) => { throw paidRefusal(String(p.transferId)); }), ...over });

    it("decodes the Spark invoice from the fixture", () => {
      expect(embedded).toMatch(/^sparkrt1/);
    });

    it("paid by this wallet under another id (a payment for something else): not this invoice paid; INVOICE_INVALID naming it", async () => {
      const wallet = paying(operators(embedded, OTHER_ID, ME));
      const agent = new SparkAgent(wallet, NET);
      const before = await spent(agent);
      const err = await caught(() => agent.payLightningInvoice(embeddingInvoice(), { maxAmountSats: 3000 }));
      expect(err).toMatchObject({ code: "INVOICE_INVALID", reason: "EMBEDDED_SPARK_INVOICE_PAID", transfer: { id: OTHER_ID } });
      expect(err.message).toMatch(/wasn't a payment of this Lightning invoice/);
      expect(wallet.querySparkInvoices).toHaveBeenCalledWith([embedded]);
      expect(await spent(agent)).toBe(before);
    });

    it("paid by this attempt's own id (a resent copy committed): PAYMENT_ALREADY_SETTLED, this call's send, spend kept", async () => {
      let payingId;
      const wallet = paying({
        querySparkInvoices: vi.fn(async () => finalized(embedded, payingId)),
        getIdentityPublicKey: vi.fn(async () => ME),
        getTransfer: vi.fn(async () => ({ ...walletTransfer({ id: payingId }), senderIdentityPublicKey: ME })),
      });
      wallet.payLightningInvoice = vi.fn(async (p) => { payingId = String(p.transferId); throw paidRefusal(payingId); });
      const agent = new SparkAgent(wallet, NET);
      const before = await spent(agent);
      const err = await caught(() => agent.payLightningInvoice(embeddingInvoice(), { maxAmountSats: 3000 }));
      expect(err).toMatchObject({ code: "PAYMENT_ALREADY_SETTLED", transferId: payingId });
      expect(err.message).toMatch(/This call's own send paid it/);
      expect(await spent(agent)).toBeGreaterThan(before);
    });

    it("paid by another wallet: INVOICE_INVALID (EMBEDDED_SPARK_INVOICE_PAID), nothing sent, the Lightning rail offered", async () => {
      const wallet = paying(operators(embedded, OTHER_ID, SOMEONE));
      const agent = new SparkAgent(wallet, NET);
      const before = await spent(agent);
      const err = await caught(() => agent.payLightningInvoice(embeddingInvoice(), { maxAmountSats: 3000 }));
      expect(err).toMatchObject({ code: "INVOICE_INVALID", reason: "EMBEDDED_SPARK_INVOICE_PAID", retryable: "no" });
      expect(err.message).toMatch(/already paid by another wallet/);
      expect(err.nextStep).toMatch(/Ask the payee.*preferSpark: false/);
      expect(await spent(agent)).toBe(before);
    });

    it("who paid it can't be read: PAYMENT_COMMITTED (EMBEDDED_SPARK_INVOICE_PAID), the spend kept, not \"settled\"", async () => {
      for (const over of [{ querySparkInvoices: vi.fn(async () => { throw new Error("UNAVAILABLE"); }) }, operators(embedded, OTHER_ID, null)]) {
        // Each case a first attempt: its own dedup store (the invoice keeps its payment hash).
        process.env.SPARK_LN_DEDUP_PATH = await mkdtemp(join(dir, "ln-dedup-"));
        const wallet = paying(over);
        const agent = new SparkAgent(wallet, NET);
        const before = await spent(agent);
        const err = await caught(() => agent.payLightningInvoice(embeddingInvoice(), { maxAmountSats: 3000 }));
        expect(err).toMatchObject({ code: "PAYMENT_COMMITTED", reason: "EMBEDDED_SPARK_INVOICE_PAID" });
        expect(await spent(agent)).toBeGreaterThan(before);
      }
    });
  });
});

describe("resolveSendOutcome", () => {
  it("maps each SDK verdict, with the transfer where there is one", async () => {
    for (const [r, outcome, hasTransfer] of [
      [{ kind: "committed", transfer: walletTransfer() }, "committed", true],
      [{ kind: "idInUse", transfer: walletTransfer({ sats: 5 }) }, "idInUse", true],
      [{ kind: "notSent" }, "notSent", false],
      [{ kind: "unknown" }, "unknown", false],
      [{ kind: "something-new" }, "unknown", false],
    ]) {
      const wallet = mkWallet({ resolveSendOutcome: vi.fn(async () => r) });
      const got = await new SparkAgent(wallet, NET).resolveSendOutcome(ID.toUpperCase());
      expect(wallet.resolveSendOutcome).toHaveBeenCalledWith(ID);
      expect(got).toMatchObject({ transferId: ID, outcome });
      expect(got.transfer === null).toBe(!hasTransfer);
    }
  });

  it("refuses a missing or bad id, says when the SDK is too old, and classifies a dead connection", async () => {
    const agent = new SparkAgent(mkWallet(), NET);
    for (const bad of [undefined, "nope", "00000000-0000-0000-0000-000000000000"]) {
      await expect(agent.resolveSendOutcome(bad)).rejects.toMatchObject({ code: "BAD_INPUT", field: "transferId" });
    }
    const old = mkWallet(); delete old.resolveSendOutcome;
    await expect(new SparkAgent(old, NET).resolveSendOutcome(ID)).rejects.toMatchObject({ code: "SDK_UNSUPPORTED" });
    const down = mkWallet({ resolveSendOutcome: vi.fn(async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); }) });
    await expect(new SparkAgent(down, NET).resolveSendOutcome(ID)).rejects.toMatchObject({ code: "SPARK_UNAVAILABLE", retryable: "yes" });
  });
});

describe("the ask-first and limits gates still run first", () => {
  it("a limit refusal happens before any send, transferId or not", async () => {
    await writeLimits({ maxPaymentSats: 10 });
    const wallet = mkWallet();
    await expect(new SparkAgent(wallet, NET).transfer({ to: TO, amount: 100, transferId: ID })).rejects.toMatchObject({ code: "LIMIT_DENIED" });
    expect(wallet.transfer).not.toHaveBeenCalled();
  });
});
