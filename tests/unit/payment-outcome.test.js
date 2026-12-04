// What a failed payment means (lib/payment-outcome.js). A spend is recorded
// before the SDK call; when the call throws, only an error that PROVES no
// funds left may undo it. Before 2026-09-26 every SDK error undid the spend,
// so a loop of ambiguous failures — each of which may have paid — was never
// counted, and the daily budget could not stop it.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SparkValidationError, SparkRequestError, decodeSparkAddress, encodeSparkAddress } from "@buildonspark/spark-sdk";
import { PRE_SEND_VALIDATION_MESSAGES, SPARK_INVOICE_CHECK_MESSAGES, NO_LIGHTNING_SWAP, provesNothingSent, preSendCode, sparkInvoiceCheck, sendOutcomeOf, PaymentCommittedError } from "../../lib/payment-outcome.js";
import { SparkAgent } from "../../skills/sparkbtcbot/scripts/spark-agent.js";
import { freshInvoice } from "../helpers/bolt11.js";

// Raised AFTER a request has gone out, while reading an operator's reply.
const POST_SEND_VALIDATION_MESSAGES = [
  "No transfer response from operator",
  "SSP coop exit response missing L1 transaction fields",
];

const sdkSource = async () => {
  const dist = join("node_modules", "@buildonspark", "spark-sdk", "dist");
  const files = (await readdir(dist)).filter((f) => f.endsWith(".js"));
  return (await Promise.all(files.map((f) => readFile(join(dist, f), "utf8")))).join("\n");
};

describe("provesNothingSent", () => {
  it("is true only for an allowlisted pre-send SparkValidationError", () => {
    expect(provesNothingSent(new SparkValidationError("Total target amount exceeds available balance", { field: "targetAmounts" }))).toBe(true);
    expect(provesNothingSent(new SparkValidationError("Invoice network: REGTEST does not match wallet network: MAINNET"))).toBe(true);
    expect(provesNothingSent(new SparkValidationError("maxFeeSats does not cover fee estimate"))).toBe(true);
  });

  it("is false for anything that may have sent: post-send validation, request and plain errors", () => {
    for (const m of POST_SEND_VALIDATION_MESSAGES) expect(provesNothingSent(new SparkValidationError(m))).toBe(false);
    expect(provesNothingSent(new SparkRequestError("Failed to initiate preimage swap", {}))).toBe(false);
    expect(provesNothingSent(new Error("Total target amount exceeds available balance"))).toBe(false); // right words, wrong type
    expect(provesNothingSent(new Error("deadline exceeded"))).toBe(false);
    expect(provesNothingSent(undefined)).toBe(false);
  });

  // Review 2026-10-28 (F36): the SDK formats a wrapped error as
  // `${message}: ${originalError.message} [context]`, so an error raised
  // after a request went out can quote a pre-send phrase mid-message. Only a
  // message that STARTS with a listed phrase is proof.
  it("matches a listed phrase only at the start, not quoted inside a post-send error", () => {
    const quoting = [
      new SparkValidationError("No transfer response from operator", { error: new Error("Total target amount exceeds available balance") }),
      new SparkValidationError("No transfer response from operator: Invalid amount"),
      new SparkValidationError("SSP coop exit response missing L1 transaction fields", { value: "Invalid exit speed" }),
    ];
    // the SDK's own formatter really puts the phrase after other text
    expect(quoting[0].message).toMatch(/^No transfer response from operator: Total target amount exceeds available balance/);
    expect(quoting[2].message).toMatch(/^SSP coop exit response missing L1 transaction fields \[value: Invalid exit speed/);
    for (const err of quoting) {
      expect(provesNothingSent(err), err.message).toBe(false);
      expect(preSendCode(err), err.message).toBeNull();
    }
    // the same phrase at the start still proves it
    expect(provesNothingSent(new SparkValidationError("Total target amount exceeds available balance", { error: new Error("No transfer response from operator") }))).toBe(true);
  });

  it("every allowlisted message is still raised by the installed SDK (re-audit on a mismatch)", async () => {
    const src = await sdkSource();
    for (const m of PRE_SEND_VALIDATION_MESSAGES) {
      const raised = src.includes(`new SparkValidationError("${m}`) || src.includes(`new SparkValidationError(\`${m}`);
      expect(raised, `"${m}" is no longer raised by spark-sdk — re-audit lib/payment-outcome.js`).toBe(true);
    }
    for (const m of POST_SEND_VALIDATION_MESSAGES) expect(src.includes(`new SparkValidationError("${m}`)).toBe(true);
  });
});

describe("spark-sdk 0.16 send outcomes and Spark invoice checks", () => {
  it("every invoice-check message is still raised by the installed SDK", async () => {
    const src = await sdkSource();
    for (const m of SPARK_INVOICE_CHECK_MESSAGES) {
      expect(src.includes(`new SparkValidationError("${m}"`), `"${m}" is no longer an invoice check in spark-sdk — re-audit SPARK_INVOICE_CHECK_MESSAGES`).toBe(true);
    }
  });

  it("resumeLightningSend's \"no swap under this id\" refusal is still worded as NO_LIGHTNING_SWAP (spark-sdk 0.17)", async () => {
    const src = await sdkSource();
    expect(src.includes(`new SparkValidationError(\`${NO_LIGHTNING_SWAP}.`), "re-audit NO_LIGHTNING_SWAP against resumeLightningSend").toBe(true);
  });

  it("the outcome classes keep the names and fields sendOutcomeOf reads", async () => {
    const sdk = await import("@buildonspark/spark-sdk");
    const id = "3b6f1c2a-8d4e-4f6a-9c1b-2e7d5a4f8c90";
    expect(sendOutcomeOf(new sdk.SparkSendOutcomeUnknownError(id, new Error("x")))).toEqual({ kind: "unknown", transferId: id });
    const t = { id: "t" };
    expect(sendOutcomeOf(new sdk.SparkTransferIdInUseError(id, t, new Error("x")))).toEqual({ kind: "idInUse", transferId: id, transfer: t });
    expect(sendOutcomeOf(new sdk.SparkStartTransferError("Failed to start transfer"))).toEqual({ kind: "notSent" });
    expect(sendOutcomeOf(new sdk.SparkLightningSendRefusedError(id, "InvalidInputException", new Error("x")))).toEqual({ kind: "lightningRefused", transferId: id });
    expect(sendOutcomeOf(new sdk.SparkRequestError("x"))).toBeNull();
    expect(sendOutcomeOf(new Error("x"))).toBeNull();
  });

  it("sparkInvoiceCheck: invoice checks only; \"Invalid amount\" only when it names the invoice", async () => {
    const { SparkValidationError: V } = await import("@buildonspark/spark-sdk");
    expect(sparkInvoiceCheck(new V("Invoice expired", { field: "invoice" }))).toBe("Invoice expired");
    expect(sparkInvoiceCheck(new V("Sender public key mismatch"))).toBe("Sender public key mismatch");
    expect(sparkInvoiceCheck(new V("Invalid amount", { field: "invoice" }))).toBe("Invalid amount");
    expect(sparkInvoiceCheck(new V("Invalid amount", { field: "amountSats" }))).toBeNull();
    expect(sparkInvoiceCheck(new V("Invalid amount. User must specify amountSatsToSend for 0 amount lightning invoice", { field: "invoice" }))).toBeNull();
    expect(sparkInvoiceCheck(new Error("Invoice expired"))).toBeNull(); // not a SparkValidationError
    expect(sparkInvoiceCheck(new V("Invoice expiredish"))).toBeNull();
  });

  it("PaymentCommittedError carries a transferId when given one", () => {
    expect(new PaymentCommittedError("m", { transferId: "abc" })).toMatchObject({ code: "PAYMENT_COMMITTED", transferId: "abc" });
    expect("transferId" in new PaymentCommittedError("m")).toBe(false);
  });
});

describe("PaymentCommittedError", () => {
  it("carries the rule-relevant facts and no secret", () => {
    const cause = new Error("deadline exceeded");
    const err = new PaymentCommittedError("may have paid", { settled: null, op: "lightning_pay", invoiceHash: "ab".repeat(32), cause });
    expect(err).toMatchObject({ name: "PaymentCommittedError", code: "PAYMENT_COMMITTED", settled: null, op: "lightning_pay", cause });
    expect(err).toBeInstanceOf(Error);
    expect(Object.keys(err)).not.toContain("preimage");
  });
});

describe("an unknown payment outcome stays counted against the budget", () => {
  const KEYS = ["SPARK_LEAF_VAULT", "SPARK_DAILY_BUDGET_SATS", "SPARK_SPEND_LEDGER_PATH", "SPARK_LN_DEDUP_PATH", "SPARK_SEED_PATH"];
  const saved = {};
  let dir;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "payment-outcome-"));
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.SPARK_LEAF_VAULT = "off";
    process.env.SPARK_DAILY_BUDGET_SATS = "5000";
    process.env.SPARK_SPEND_LEDGER_PATH = join(dir, "ledger.json");
    process.env.SPARK_LN_DEDUP_PATH = join(dir, "ln-dedup");
    process.env.SPARK_SEED_PATH = join(dir, "seed.enc"); // absent → not sealed
  });
  afterEach(async () => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await rm(dir, { recursive: true, force: true });
  });

  const invoice2000 = async () =>
    freshInvoice((await readFile("node_modules/light-bolt11-decoder/README.md", "utf8")).match(/lnbc20u[a-z0-9]+/)[0]);

  it("a loop of ambiguous Lightning failures is stopped by the daily budget", async () => {
    const inv = await invoice2000();
    let sdkCalls = 0;
    const wallet = {
      getSparkAddress: async () => "sp1from",
      getLightningSendFeeEstimate: async () => 5,
      payLightningInvoice: async () => { sdkCalls++; throw new Error("deadline exceeded"); },
    };
    const agent = new SparkAgent(wallet, "MAINNET");
    for (let i = 0; i < 2; i++) {
      await expect(agent.payLightningInvoice(inv, { maxAmountSats: 3000 })).rejects.toMatchObject({
        code: "PAYMENT_COMMITTED", settled: null, op: "lightning_pay",
        message: expect.stringMatching(/Retrying THIS invoice through payLightningInvoice is safe/),
      });
    }
    // 2 × 2,000 counted; a third 2,000 would pass 5,000 — refused before the SDK
    await expect(agent.payLightningInvoice(inv, { maxAmountSats: 3000 })).rejects.toMatchObject({ code: "SPEND_BUDGET_EXCEEDED" });
    expect(sdkCalls).toBe(2);
  });

  it("a proven pre-send failure refunds the spend and is rethrown unchanged", async () => {
    const inv = await invoice2000();
    const wallet = {
      getSparkAddress: async () => "sp1from",
      getLightningSendFeeEstimate: async () => 5,
      payLightningInvoice: async () => { throw new SparkValidationError("maxFeeSats does not cover fee estimate", { field: "maxFeeSats" }); },
    };
    const agent = new SparkAgent(wallet, "MAINNET");
    await expect(agent.payLightningInvoice(inv, { maxAmountSats: 3000 })).rejects.toMatchObject({ name: "SparkValidationError" });
    expect(await agent.spendStatus()).toMatchObject({ spentSats: 0 });
  });

  // OUT-1 (review 2026-11-09): the Spark invoice inside a Lightning invoice,
  // refused by the SDK before any request, read as "outcome unknown": counted,
  // dedup entry kept, "retrying is safe", and counted again on each retry.
  it("a Spark fallback the SDK refuses before sending: INVOICE_INVALID, nothing counted, and preferSpark: false pays it", async () => {
    const inv = await invoice2000();
    for (const refusal of [
      new SparkValidationError("Lightning invoice amount does not match embedded spark invoice amount", { field: "amountSats" }),
      new SparkValidationError("Zero amount mismatch. Either both or neither the lightning invoice and the spark invoice should have a zero amount"),
      new Error("Failed to fulfill spark invoice"),
    ]) {
      const calls = [];
      const wallet = {
        getSparkAddress: async () => "sp1from",
        getLightningSendFeeEstimate: async () => 5,
        payLightningInvoice: async (args) => {
          calls.push(args.preferSpark);
          if (args.preferSpark) throw refusal;
          return { id: "pay-ln", status: "LIGHTNING_PAYMENT_SUCCEEDED" };
        },
      };
      const agent = new SparkAgent(wallet, "MAINNET");
      const err = await agent.payLightningInvoice(inv, { maxAmountSats: 3000 }).catch((e) => e);
      expect(err).toMatchObject({ code: "INVOICE_INVALID", retryable: "no" });
      expect(err.nextStep).toMatch(/Nothing was sent.*preferSpark: false/);
      expect(await agent.spendStatus()).toMatchObject({ spentSats: 0 });
      expect(await readdir(join(dir, "ln-dedup")).catch(() => [])).toHaveLength(0);
      await expect(agent.payLightningInvoice(inv, { maxAmountSats: 3000, preferSpark: false })).resolves.toMatchObject({ id: "pay-ln" });
      expect(calls).toEqual([true, false]);
      await rm(join(dir, "ln-dedup"), { recursive: true, force: true });
      await rm(join(dir, "ledger.json"), { force: true });
    }
  });

  // OUT-5 (review 2026-11-09): an explicit transferId that already names
  // another transfer, refused on the first attempt, said "retrying is safe";
  // the retry then read the same refusal as this invoice settled.
  it("an explicit transferId refused as an existing transfer on its first attempt: TRANSFER_ID_CONFLICT, nothing counted, never 'settled'", async () => {
    const inv = await invoice2000();
    const id = "0193f1a2-7b7c-7cc3-8a9e-2b1f0c3d4e5f";
    const wallet = {
      getSparkAddress: async () => "sp1from",
      getLightningSendFeeEstimate: async () => 5,
      payLightningInvoice: async () => { throw new Error(`ALREADY_EXISTS: transfer ${id} cannot be matched to this request`); },
    };
    const agent = new SparkAgent(wallet, "MAINNET");
    const err = await agent.payLightningInvoice(inv, { maxAmountSats: 3000, transferId: id }).catch((e) => e);
    expect(err).toMatchObject({ code: "TRANSFER_ID_CONFLICT", retryable: "check-first", field: "transferId" });
    expect(err.nextStep).toMatch(/Nothing was sent\. That transferId already names a transfer/);
    expect(await agent.spendStatus()).toMatchObject({ spentSats: 0 });
    const again = await agent.payLightningInvoice(inv, { maxAmountSats: 3000, transferId: id }).catch((e) => e);
    expect(again.code).toBe("TRANSFER_ID_CONFLICT");
  });

  // F36 through the agent: a post-send error that quotes a pre-send phrase is
  // an unknown outcome. The spend stays counted, and for Lightning the dedup
  // entry stays, so the retry goes out under the same transferId.
  const quotingPostSend = () =>
    new SparkValidationError("No transfer response from operator", { error: new Error("Total target amount exceeds available balance") });

  it("transfer: a post-send error quoting a pre-send phrase is PAYMENT_COMMITTED and stays counted", async () => {
    const to = encodeSparkAddress({ identityPublicKey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", network: "MAINNET" });
    const wallet = {
      getSparkAddress: async () => "sp1from",
      transfer: async () => { throw quotingPostSend(); },
    };
    const agent = new SparkAgent(wallet, "MAINNET");
    await expect(agent.transfer({ to, amount: 3000 })).rejects.toMatchObject({ code: "PAYMENT_COMMITTED", retryable: "check-first", settled: null });
    expect(await agent.spendStatus()).toMatchObject({ spentSats: 3000 });
  });

  it("payLightningInvoice: the same error keeps the dedup entry, so the retry reuses the transferId", async () => {
    const inv = await invoice2000();
    const ids = [];
    const wallet = {
      getSparkAddress: async () => "sp1from",
      getLightningSendFeeEstimate: async () => 5,
      payLightningInvoice: async ({ transferId }) => {
        ids.push(String(transferId));
        if (ids.length === 1) throw quotingPostSend();
        return { id: "pay-2", status: "LIGHTNING_PAYMENT_SUCCEEDED" };
      },
    };
    const agent = new SparkAgent(wallet, "MAINNET");
    await expect(agent.payLightningInvoice(inv, { maxAmountSats: 3000 })).rejects.toMatchObject({
      code: "PAYMENT_COMMITTED", retryable: "check-first", settled: null, op: "lightning_pay",
      message: expect.stringMatching(/Retrying THIS invoice through payLightningInvoice is safe/),
    });
    expect(await agent.spendStatus()).toMatchObject({ spentSats: 2005 }); // 2,000 sats + the 5-sat fee estimate
    expect(await readdir(join(dir, "ln-dedup"))).toHaveLength(1);
    await expect(agent.payLightningInvoice(inv, { maxAmountSats: 3000 })).resolves.toMatchObject({ dedupReused: true });
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  // A typo'd address used to come back as PAYMENT_COMMITTED with the amount
  // still counted: the SDK's decode error was not on the list. The mock runs
  // the SDK's real decoder, as transferInternal does before any request.
  it("a malformed or wrong-network address refunds instead of PAYMENT_COMMITTED", async () => {
    const G = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    const wallet = {
      getSparkAddress: async () => "sp1from",
      transfer: async ({ receiverSparkAddress }) => {
        decodeSparkAddress(receiverSparkAddress, "MAINNET");
        throw new Error("unreachable: the decode must throw first");
      },
    };
    const agent = new SparkAgent(wallet, "MAINNET");
    for (const to of ["sp1garbage", encodeSparkAddress({ identityPublicKey: G, network: "REGTEST" })]) {
      await expect(agent.transfer({ to, amount: 3000 })).rejects.toMatchObject({
        name: "SparkValidationError",
        message: expect.stringMatching(/^(Failed to decode Spark address|Invalid Spark address prefix)/),
      });
    }
    expect(await agent.spendStatus()).toMatchObject({ spentSats: 0 });
  });
});
