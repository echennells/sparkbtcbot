// lib/approver.js: the chat approver against the approver contract, and
// answerHold(), which records what the user said.
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerHold, createChatApprover } from "../../lib/approver.js";
import { buildIntent, PAYMENT_OPS } from "../../lib/payment-intent.js";
import { createPaymentHolds, intentHash } from "../../lib/payment-holds.js";
import { A, ANA, DAY, HOUR, T0 } from "../helpers/fake-spark.js";

let now, holds, approver;
beforeEach(async () => {
  now = T0;
  holds = createPaymentHolds({ dir: await mkdtemp(join(tmpdir(), "approver-")), clock: () => now });
  approver = createChatApprover({ holds, payer: async () => ({ network: "MAINNET", identityPublicKey: A }) });
});
const intentFor = (amount) => buildIntent({ network: "MAINNET", payer: A, op: "spark_transfer", legs: [{ asset: "sats", amount, to: { kind: "spark", id: ANA } }], max: { feeSats: "0" } });
const request = (amount = 5000, holdId = "h_00112233445566aa") => {
  const intent = intentFor(amount);
  return { v: 1, holdId, intent, intentHash: intentHash(intent), claims: { reason: "lunch" }, createdAt: now, expiresAt: now + HOUR };
};

describe("the chat approver", () => {
  it("says what it is: the agent sends, and it only asks", async () => {
    expect(approver).toMatchObject({ name: "chat", executes: "agent", enforcement: "asks", supports: PAYMENT_OPS });
    expect(await approver.payer()).toEqual({ network: "MAINNET", identityPublicKey: A });
    expect(Object.keys(approver)).not.toContain("approve");
  });

  it("request is idempotent on the hold id, and throws for another payment under it", async () => {
    const first = await approver.request(request());
    expect(first).toEqual({ ref: "h_00112233445566aa", expiresAt: now + HOUR });
    expect(await approver.request(request())).toEqual(first);
    await expect(approver.request(request(6000))).rejects.toMatchObject({ code: "BAD_INPUT" });
    await expect(approver.request({ ...request(), intentHash: "ab".repeat(32) })).rejects.toMatchObject({ code: "BAD_INPUT" });
    await expect(approver.request(request(5000, "../x"))).rejects.toMatchObject({ code: "BAD_INPUT" });
    expect(await holds.list()).toHaveLength(1);
  });

  it("status follows the user's answer, with the hash it was given for", async () => {
    const { ref } = await approver.request(request());
    expect(await approver.status(ref)).toEqual({ state: "pending" });
    await answerHold(ref, { answer: "approve", userSaid: "yes", holds });
    expect(await approver.status(ref)).toEqual({ state: "approved", intentHash: request().intentHash, expiresAt: now + HOUR });
    await answerHold(ref, { answer: "decline", holds });
    expect(await approver.status(ref)).toEqual({ state: "declined" });
    await expect(approver.status("h_ffffffffffffffff")).rejects.toMatchObject({ code: "BAD_INPUT" });
  });

  it("silence is expired, not a yes", async () => {
    const { ref } = await approver.request(request());
    now += DAY;
    expect(await approver.status(ref)).toEqual({ state: "expired" });
  });

  it("cancel works only while pending, else says how it stands; it isn't the user's no", async () => {
    const { ref } = await approver.request(request());
    expect(await approver.cancel(ref)).toEqual({ state: "expired" });
    const second = await approver.request(request(5000, "h_00112233445566bb"));
    await answerHold(second.ref, { answer: "approve", userSaid: "yes", holds });
    expect(await approver.cancel(second.ref)).toMatchObject({ state: "approved" });
  });
});

describe("answerHold", () => {
  it("needs a known answer, and the user's words for a yes", async () => {
    const { ref } = await approver.request(request());
    await expect(answerHold(ref, { answer: "yes", holds })).rejects.toMatchObject({ code: "BAD_INPUT", field: "answer" });
    await expect(answerHold(ref, { answer: "approve", holds })).rejects.toMatchObject({ code: "BAD_INPUT", field: "userSaid" });
    expect(await answerHold(ref, { answer: "approve", userSaid: "yes, send it", holds })).toMatchObject({ state: "approved", userSaid: "yes, send it" });
  });
});
