// spark-sdk 0.16's send outcomes against the real REGTEST operators, through
// SparkAgent: a caller's transferId (a repeat can't pay twice; another payment
// under it is TRANSFER_ID_CONFLICT), resolveSendOutcome, and paying a Spark
// invoice that is already paid (0.16 says such refusals stay "unknown").
// Asserts the safety properties — never paid twice, never "settled" for a
// different payment — and logs what the operators answered, so a change shows.
// Small amounts; everything goes back to the funded wallet.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SparkAgent } from "../../../skills/sparkbtcbot/scripts/spark-agent.js";
import { createTestWallet, cleanupAllWallets, getFundedMnemonic, waitForSettled, returnSats, waitForClaimed } from "../../helpers/wallet.js";

const fundedMnemonic = getFundedMnemonic();
const describeFunded = fundedMnemonic ? describe : describe.skip;
const caught = (p) => Promise.resolve().then(p).then((v) => ({ ok: v }), (e) => ({ err: e }));
const brief = (r) => (r.err ? { code: r.err.code, retryable: r.err.retryable, transferId: r.err.transferId, failed: r.err.failed, message: String(r.err.message).slice(0, 200) } : { ok: true, id: r.ok?.id });

describeFunded("spark-sdk 0.16 send outcomes (REGTEST, funded)", () => {
  const origVault = process.env.SPARK_LEAF_VAULT;
  let payer, payerAddress, receiver, receiverAddress, agent;
  const readRx = async () => (await receiver.getBalance()).satsBalance;
  const settleRx = async (expected) => waitForSettled(receiver, BigInt(expected), { timeoutMs: 90_000 });

  beforeAll(async () => {
    process.env.SPARK_LEAF_VAULT = "off";
    ({ wallet: payer } = await createTestWallet({ mnemonic: fundedMnemonic }));
    payerAddress = await payer.getSparkAddress();
    let mnemonic;
    ({ wallet: receiver, mnemonic } = await createTestWallet());
    // Kept, so sats left in it can be recovered by hand (lesson of 2026-11-26).
    const keep = join(tmpdir(), `send-outcome-receiver-${Date.now()}.mnemonic`);
    writeFileSync(keep, mnemonic + "\n", { mode: 0o600 });
    console.log("receiver words kept at", keep);
    receiverAddress = await receiver.getSparkAddress();
    agent = new SparkAgent(payer, "REGTEST");
    console.log("payer available:", String((await payer.getBalance()).satsBalance.available));
  }, 120_000);

  afterAll(async () => {
    if (origVault === undefined) delete process.env.SPARK_LEAF_VAULT;
    else process.env.SPARK_LEAF_VAULT = origVault;
    const readAvailable = async () => (await payer.getBalance()).satsBalance.available;
    const before = await readAvailable();
    const returned = receiver ? await returnSats(receiver, payerAddress).catch(() => 0n) : 0n;
    if (returned > 0n) await waitForClaimed(readAvailable, before + returned).catch(() => {});
    console.log("returned:", String(returned), "| payer available now:", String(await readAvailable()));
    await cleanupAllWallets();
  }, 180_000);

  it("a repeat under a caller's transferId can't pay twice; another payment under it is TRANSFER_ID_CONFLICT", async () => {
    const id = randomUUID();
    const first = await agent.transfer({ to: receiverAddress, amount: 150, transferId: id });
    expect(first?.id).toBeTruthy();
    expect(await settleRx(150)).toEqual({ available: 150n, incoming: 0n });

    const repeat = await caught(() => agent.transfer({ to: receiverAddress, amount: 150, transferId: id }));
    console.log("repeat, same payment:", JSON.stringify(brief(repeat)));
    if (repeat.err) expect(repeat.err.code).toBe("PAYMENT_ALREADY_SETTLED");
    else expect(repeat.ok.id).toBe(first.id); // the committed send, returned again
    await new Promise((r) => setTimeout(r, 8_000));
    expect((await readRx()).available + (await readRx()).incoming).toBe(150n); // paid once

    const other = await caught(() => agent.transfer({ to: receiverAddress, amount: 151, transferId: id }));
    console.log("same id, other amount:", JSON.stringify(brief(other)));
    expect(other.err?.code).toBe("TRANSFER_ID_CONFLICT");
    await new Promise((r) => setTimeout(r, 8_000));
    expect((await readRx()).available + (await readRx()).incoming).toBe(150n);

    const resolved = await agent.resolveSendOutcome(id);
    console.log("resolveSendOutcome(committed id):", JSON.stringify(resolved));
    expect(["committed", "idInUse"]).toContain(resolved.outcome);
    expect(resolved.transfer?.amountSats).toBe(150);
  }, 300_000);

  it("resolveSendOutcome of an id never sent is never \"committed\"", async () => {
    const r = await agent.resolveSendOutcome(randomUUID());
    console.log("resolveSendOutcome(never used):", JSON.stringify(r));
    expect(["notSent", "unknown"]).toContain(r.outcome);
    expect(r.transfer).toBeNull();
  }, 120_000);

  it("paying an already-paid Spark invoice again never pays twice and never reads as a success", async () => {
    const start = (await readRx()).available;
    const invoice = await receiver.createSatsInvoice({ amount: 120 });
    const paid = await agent.fulfillInvoice([{ invoice }]);
    expect(paid.satsTransactionSuccess?.length).toBe(1);
    expect(await settleRx(Number(start) + 120)).toEqual({ available: start + 120n, incoming: 0n });

    const firstTransferId = paid.satsTransactionSuccess[0].transferResponse?.id;
    const again = await caught(() => agent.fulfillInvoice([{ invoice }]));
    console.log("pay the paid invoice again:", JSON.stringify(brief(again), null, 0));
    expect(again.err, "a second payment of a paid invoice must not succeed").toBeTruthy();
    // The operators refuse it as already paid; SparkAgent finds this wallet's
    // earlier transfer naming the invoice, instead of a dead-end "unknown".
    expect(again.err.code).toBe("PAYMENT_ALREADY_SETTLED");
    expect(again.err.failed).toEqual([expect.objectContaining({ invoice, outcome: "alreadyPaid", paidBy: expect.objectContaining({ id: firstTransferId }), paidByThisCall: false })]);

    // Resolving the paying transfer's id, and paying again under it: the
    // committed send holds the id and paid this very invoice, so settled again.
    const tid = again.err.transferId ?? again.err.failed?.find((f) => f.transferId)?.transferId;
    if (tid) {
      const r = await agent.resolveSendOutcome(tid);
      console.log("resolveSendOutcome(that id):", JSON.stringify(r));
      const retry = await caught(() => agent.fulfillInvoice([{ invoice, transferId: tid }]));
      console.log("re-send under that id:", JSON.stringify(brief(retry), null, 0));
      expect(retry.ok?.satsTransactionSuccess?.length ?? 0).toBe(0);
    }
    await new Promise((r) => setTimeout(r, 8_000));
    const rx = await readRx();
    expect(rx.available + rx.incoming).toBe(start + 120n); // paid exactly once
  }, 300_000);

  it("a Lightning invoice whose embedded Spark invoice this wallet already paid, with no record tying it to this invoice: INVOICE_INVALID naming that transfer", async () => {
    const start = (await readRx()).available;
    const made = await receiver.createLightningInvoice({ amountSats: 130, memo: "embedded", expirySeconds: 600, includeSparkInvoice: true });
    const bolt11 = made.invoice?.encodedInvoice ?? made.encodedInvoice;
    const first = await agent.payLightningInvoice(bolt11, { maxAmountSats: 200 });
    console.log("paid over the Spark route:", JSON.stringify({ id: first?.id, status: first?.status }));
    expect(await settleRx(Number(start) + 130)).toEqual({ available: start + 130n, incoming: 0n });

    // Another agent with its own dedup store sends under a new transferId, so
    // the operators answer "invoice has already been paid". With no record
    // tying the paying transfer to this invoice, it can't be told from a
    // payment for something else (review 2026-12-04, S1-6): the wrapper names
    // the transfer instead of calling this invoice paid.
    const savedDedup = process.env.SPARK_LN_DEDUP_PATH;
    const dedup = await mkdtemp(join(tmpdir(), "send-outcome-dedup-"));
    process.env.SPARK_LN_DEDUP_PATH = dedup;
    try {
      const again = await caught(() => new SparkAgent(payer, "REGTEST").payLightningInvoice(bolt11, { maxAmountSats: 200 }));
      console.log("pay it again, fresh dedup store:", JSON.stringify({ ...brief(again), transfer: again.err?.transfer, reason: again.err?.reason }));
      expect(again.err).toMatchObject({ code: "INVOICE_INVALID", reason: "EMBEDDED_SPARK_INVOICE_PAID" });
      expect(again.err.transfer).toMatchObject({ id: first.id, amountSats: 130 });
    } finally {
      if (savedDedup === undefined) delete process.env.SPARK_LN_DEDUP_PATH;
      else process.env.SPARK_LN_DEDUP_PATH = savedDedup;
      await rm(dedup, { recursive: true, force: true });
    }
    await new Promise((r) => setTimeout(r, 8_000));
    const rx = await readRx();
    expect(rx.available + rx.incoming).toBe(start + 130n); // paid exactly once
  }, 300_000);

  it("spark-sdk 0.17: retrying a paid Lightning invoice resumes the held payment, and pays nothing new", async () => {
    const start = (await readRx()).available;
    const made = await receiver.createLightningInvoice({ amountSats: 300, memo: "resume", expirySeconds: 600 });
    const bolt11 = made.invoice?.encodedInvoice ?? made.encodedInvoice;
    const paid = await agent.payAndSettle(bolt11, { preferSpark: false, maxAmountSats: 300, maxFeeSats: 50 });
    console.log("paid over Lightning:", JSON.stringify({ id: paid.id, settled: paid.settled, status: paid.lastStatus ?? paid.status, feeSats: paid.feeSats }));
    expect(paid).toMatchObject({ settled: true });
    expect(await settleRx(Number(start) + 300)).toEqual({ available: start + 300n, incoming: 0n });

    const again = await agent.payLightningInvoice(bolt11, { preferSpark: false, maxAmountSats: 300, maxFeeSats: 50 });
    console.log("the same invoice again:", JSON.stringify({ id: again.id, status: again.status, resumed: again.resumed, dedupReused: again.dedupReused }));
    expect(again).toMatchObject({ resumed: true, dedupReused: true });
    expect(again.id).toBe(paid.id); // the SSP's request for the first payment
    await new Promise((r) => setTimeout(r, 8_000));
    const rx = await readRx();
    expect(rx.available + rx.incoming).toBe(start + 300n); // paid exactly once
  }, 300_000);
});
