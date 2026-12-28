// The audit's headline gap: per-call ceilings can't bound a LOOP — an agent
// paying N individually-valid sends drains the wallet while every guard
// passes. With SPARK_DAILY_BUDGET_SATS set, SparkAgent must stop the loop at
// the budget, across ALL sats paths sharing one ledger, and a malformed
// budget must refuse to boot rather than be silently ignored.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SparkValidationError } from "@buildonspark/spark-sdk";
import { SparkAgent } from "../../skills/sparkbtcbot/scripts/spark-agent.js";
import { testSparkAddress } from "../helpers/spark-address.js";
import { freshInvoice } from "../helpers/bolt11.js";

const TO = testSparkAddress("MAINNET");
let dir;
const ENV_KEYS = ["SPARK_LEAF_VAULT", "SPARK_DAILY_BUDGET_SATS", "SPARK_SPEND_LEDGER_PATH"];
const saved = {};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agent-budget-"));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.SPARK_LEAF_VAULT = "off";
  process.env.SPARK_DAILY_BUDGET_SATS = "1000";
  process.env.SPARK_SPEND_LEDGER_PATH = join(dir, "ledger.json");
});
afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await rm(dir, { recursive: true, force: true });
});

const mkWallet = () => {
  const calls = { transfers: 0, pays: 0 };
  return {
    calls,
    getSparkAddress: async () => "sp1from",
    getIdentityPublicKey: async () => "03ce065a94550dc63c368fe87e74d142530881df41c51d8adfb5a98aee3ed74248",
    transfer: async () => { calls.transfers++; return { id: `t${calls.transfers}` }; },
    getLightningSendFeeEstimate: async () => 5,
    payLightningInvoice: async () => { calls.pays++; return { id: `p${calls.pays}` }; },
  };
};

// Amount-ful sample (2,000 sats embedded) from light-bolt11-decoder's README.
const INVOICE_2000_SATS =
  freshInvoice("lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567");

describe("SparkAgent spend budget (SPARK_DAILY_BUDGET_SATS)", () => {
  it("stops a transfer loop at the budget — the drain per-call caps can't see", async () => {
    const wallet = mkWallet();
    const agent = new SparkAgent(wallet, "MAINNET");
    await agent.transfer({ to: TO, amount: 400 });
    await agent.transfer({ to: TO, amount: 400 });
    await expect(agent.transfer({ to: TO, amount: 400 }))
      .rejects.toMatchObject({ code: "SPEND_BUDGET_EXCEEDED" });
    expect(wallet.calls.transfers).toBe(2); // third send never reached the SDK
  });

  it("all sats paths share ONE budget (a lightning pay eats transfer budget)", async () => {
    const wallet = mkWallet();
    delete process.env.SPARK_DAILY_BUDGET_SATS; // a dry run is budget-checked too: preview with none
    const agent = new SparkAgent(wallet, "MAINNET");
    // dryRun proves the sample invoice still decodes to 2,000 sats — guards
    // the constant so the budget assertion below can't silently weaken
    const preview = await agent.payLightningInvoice(INVOICE_2000_SATS, { dryRun: true, maxAmountSats: 900 });
    expect(preview.amount).toBe("2000");
    process.env.SPARK_DAILY_BUDGET_SATS = "2500";
    const agent2 = new SparkAgent(wallet, "MAINNET");
    await agent2.payLightningInvoice(INVOICE_2000_SATS, { maxAmountSats: 2000 }); // counts 2,000 + the 5-sat fee estimate
    await expect(agent2.transfer({ to: TO, amount: 496 }))
      .rejects.toMatchObject({ code: "SPEND_BUDGET_EXCEEDED" });
    await agent2.transfer({ to: TO, amount: 495 }); // the remainder fits
  });

  // GATE-8 (review 2026-11-09): cleanup() landing while the spend was being
  // recorded gave PAYMENT_COMMITTED with the spend kept, though nothing was sent.
  it("cleanup() at any point before the send: AGENT_CLOSED 'no', nothing counted, the SDK never called", async () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "100000";
    let outcomes = new Set();
    for (let turns = 0; turns < 80; turns++) {
      process.env.SPARK_SPEND_LEDGER_PATH = join(dir, `ledger-${turns}.json`);
      const wallet = mkWallet();
      wallet.transfer = vi.fn(async () => ({ id: "t1" }));
      wallet.cleanup = async () => {};
      const agent = new SparkAgent(wallet, "MAINNET");
      const p = agent.transfer({ to: TO, amount: 700 }).catch((e) => e);
      for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
      await agent.cleanup();
      const r = await p;
      if (wallet.transfer.mock.calls.length) { outcomes.add("sent"); continue; }
      expect(r).toMatchObject({ code: "AGENT_CLOSED", retryable: "no" });
      const ledger = await readFile(process.env.SPARK_SPEND_LEDGER_PATH, "utf8").then(JSON.parse, () => ({ entries: [] }));
      expect(ledger.entries.reduce((s, e) => s + e.sats, 0)).toBe(0);
      outcomes.add("closed");
    }
    expect(outcomes.has("closed")).toBe(true);
  });

  // GATE-3 (review 2026-11-09): the fee was left out, 25x the budget on 1-sat invoices.
  it("a Lightning payment counts its fee estimate, or the fee cap when there is no estimate", async () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "100000";
    const agent = new SparkAgent(mkWallet(), "MAINNET");
    await agent.payLightningInvoice(INVOICE_2000_SATS, { maxAmountSats: 2000 });
    expect((await agent.spendStatus()).spentSats).toBe(2_005);
    const noEstimate = mkWallet();
    noEstimate.getLightningSendFeeEstimate = async () => null;
    await new SparkAgent(noEstimate, "MAINNET").payLightningInvoice(INVOICE_2000_SATS, { maxAmountSats: 2000, maxFeeSats: 40 });
    expect((await agent.spendStatus()).spentSats).toBe(2_005 + 2_040);
  });

  // GATE-4 (review 2026-11-09): dry runs and the fee estimate came before the budget.
  it("a dry run is refused by the budget like its send, before any fee estimate or quote", async () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "1000";
    const wallet = mkWallet();
    const agent = new SparkAgent(wallet, "MAINNET");
    await agent.transfer({ to: TO, amount: 1000 });
    wallet.getLightningSendFeeEstimate = vi.fn(async () => 5);
    wallet.getWithdrawalFeeQuote = vi.fn(async () => { throw new Error("no quote expected"); });
    await expect(agent.transfer({ to: TO, amount: 600, dryRun: true })).rejects.toMatchObject({ code: "SPEND_BUDGET_EXCEEDED" });
    await expect(agent.payLightningInvoice(INVOICE_2000_SATS, { maxAmountSats: 2000, dryRun: true })).rejects.toMatchObject({ code: "SPEND_BUDGET_EXCEEDED" });
    await expect(agent.withdraw({ to: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", amount: 30000, dryRun: true })).rejects.toMatchObject({ code: "SPEND_BUDGET_EXCEEDED" });
    expect(wallet.getLightningSendFeeEstimate).not.toHaveBeenCalled();
    expect(wallet.getWithdrawalFeeQuote).not.toHaveBeenCalled();
  });

  it("refunds a spend when the SDK proves nothing was sent (a pre-send check failed)", async () => {
    const wallet = mkWallet();
    wallet.transfer = async () => {
      throw new SparkValidationError("Total target amount exceeds available balance", { field: "targetAmounts" });
    };
    const agent = new SparkAgent(wallet, "MAINNET");
    // rethrown as is — the SDK's own error, not a payment-committed one
    await expect(agent.transfer({ to: TO, amount: 900 })).rejects.toMatchObject({ name: "SparkValidationError" });
    // full budget still available
    const ok = new SparkAgent(mkWallet(), "MAINNET");
    await ok.transfer({ to: TO, amount: 1000 });
  });

  it("keeps the spend when the outcome is unknown — the money may have left", async () => {
    const wallet = mkWallet();
    wallet.transfer = async () => { throw new Error("operator offline"); };
    const agent = new SparkAgent(wallet, "MAINNET");
    await expect(agent.transfer({ to: TO, amount: 900 })).rejects.toMatchObject({
      code: "PAYMENT_COMMITTED", settled: null, cause: expect.objectContaining({ message: "operator offline" }),
    });
    expect(await agent.spendStatus()).toMatchObject({ spentSats: 900, remainingSats: 100 });
    await expect(new SparkAgent(mkWallet(), "MAINNET").transfer({ to: TO, amount: 101 }))
      .rejects.toMatchObject({ code: "SPEND_BUDGET_EXCEEDED" });
  });

  it("dryRun spends nothing", async () => {
    const wallet = mkWallet();
    const agent = new SparkAgent(wallet, "MAINNET");
    await agent.transfer({ to: testSparkAddress("MAINNET"), amount: 1000, dryRun: true });
    const status = await agent.spendStatus();
    expect(status.spentSats).toBe(0);
  });

  it("spendStatus reports the window; { disabled: true } without a budget", async () => {
    const agent = new SparkAgent(mkWallet(), "MAINNET");
    await agent.transfer({ to: TO, amount: 250 });
    expect(await agent.spendStatus()).toMatchObject({ spentSats: 250, budgetSats: 1000, remainingSats: 750 });
    delete process.env.SPARK_DAILY_BUDGET_SATS;
    const unbudgeted = new SparkAgent(mkWallet(), "MAINNET");
    expect(await unbudgeted.spendStatus()).toEqual({ disabled: true });
  });

  it("without the env var, nothing is enforced and no ledger file appears", async () => {
    delete process.env.SPARK_DAILY_BUDGET_SATS;
    const wallet = mkWallet();
    const agent = new SparkAgent(wallet, "MAINNET");
    await agent.transfer({ to: TO, amount: 10 ** 9 });
    await expect(readFile(join(dir, "ledger.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a malformed budget refuses to construct instead of being silently ignored", () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "lots";
    expect(() => new SparkAgent(mkWallet(), "MAINNET")).toThrow(/positive number of sats/);
    process.env.SPARK_DAILY_BUDGET_SATS = "-100";
    expect(() => new SparkAgent(mkWallet(), "MAINNET")).toThrow(/positive number of sats/);
  });

  // ToB audit F2: the ledger's check-then-record was two unlocked awaits, so a
  // PARALLEL burst (Promise.all) passed every budget check against the same
  // pre-burst ledger and clobbered each other's append — defeating the exact
  // "prompt-injected spree" the budget exists to stop. #recordSpend now
  // serializes the critical section per instance.
  it("bounds a PARALLEL send burst to the budget (not just a serial loop)", async () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "1000";
    const wallet = mkWallet();
    const agent = new SparkAgent(wallet, "MAINNET");
    // Fire five 300-sat transfers at once: 3 fit (900), the rest must be refused.
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => agent.transfer({ to: TO, amount: 300 })),
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const blocked = results.filter(
      (r) => r.status === "rejected" && /SPEND_BUDGET_EXCEEDED/.test(r.reason?.code ?? r.reason?.message ?? ""),
    ).length;
    expect(ok).toBe(3);              // exactly floor(1000/300) fit
    expect(blocked).toBe(2);
    expect(wallet.calls.transfers).toBe(3); // only the funded sends reached the SDK
    const status = await agent.spendStatus();
    expect(status.spentSats).toBe(900);     // ledger did not undercount
    expect(status.spentSats).toBeLessThanOrEqual(1000);
  });

  // Review 2026-10-28 C1: a failed send's undo (load, drop its entry, write)
  // ran outside #spendChain, so a real payment recorded in between was written
  // back out of the ledger — real spends vanished from the budget. Sends that
  // fail pre-send alongside real ones are the natural trigger (a burst runs
  // the balance short) and a deliberate one (a manipulated agent mixing in
  // failing calls).
  it("a burst of real and failing sends keeps every real one in the budget", async () => {
    process.env.SPARK_DAILY_BUDGET_SATS = "1000000";
    const wallet = mkWallet();
    wallet.transfer = async ({ amountSats }) => {
      await new Promise((r) => setTimeout(r, Math.random() * 5));
      if (Number(amountSats) === 7) throw new SparkValidationError("Total target amount exceeds available balance", { field: "targetAmounts" });
      wallet.calls.transfers++;
      return { id: `t${wallet.calls.transfers}` };
    };
    const agent = new SparkAgent(wallet, "MAINNET");
    for (let round = 0; round < 5; round++) {
      await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) => agent.transfer({ to: TO, amount: i % 2 ? 7 : 1000 })),
      );
    }
    expect(wallet.calls.transfers).toBe(50);
    expect((await agent.spendStatus()).spentSats).toBe(50 * 1000); // every real send counted, every failed one refunded
  });
});
