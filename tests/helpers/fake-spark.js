// A fake Spark for the hold tests: payments are counted at the RECEIVER, an id
// commits at most once, and a test can kill the "process" before or after any
// write and any call. After a kill nothing works until start() is called
// again, as a new process would.
import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import { atomicWriteFile } from "../../lib/atomic-file.js";
import { createPaymentHolds } from "../../lib/payment-holds.js";
import { createTransferIdStore } from "../../lib/transfer-ids.js";
import { freshInvoice } from "./bolt11.js";

export const T0 = 1_800_000_000_000;
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const A = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"; // the agent's wallet
export const B = "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"; // another wallet of the user's
export const ANA = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const REAL = "lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567";

const sha = (b) => createHash("sha256").update(b).digest("hex");
export const sdkError = (name, message, extra = {}) => Object.assign(new Error(message), { name, ...extra });
export const lowBalance = () => sdkError("SparkValidationError", "Total target amount exceeds available balance");
export class Killed extends Error {}

/** A 2,000-sat invoice (or another amount, or none) whose preimage the fake payee knows. */
export function invoice(label, { at = T0, open = false, sats = 2000 } = {}) {
  const preimage = sha(`preimage ${label}`);
  const paymentHash = sha(Buffer.from(preimage, "hex"));
  return { bolt11: freshInvoice(REAL, Math.floor(at / 1000), { prefix: open ? "lnbc" : sats === 2000 ? "lnbc20u" : `lnbc${sats * 10}n`, paymentHash }), preimage, paymentHash };
}

export function fakeSpark(dir) {
  const w = {
    now: T0,
    received: [], // what payees got: { op, amount, to, id }
    ids: new Map(), // committed ids → payment
    deadIds: new Set(),
    history: [], // token and withdrawal records: { id, state, ... }
    preimages: new Map(),
    sends: [], // every send that reached the fake, with its ctx
    checks: 0,
    next: [], // what the next sends do: "ok" (default), "lost", "never", "pending", "rolledBack", or an Error
    checkResult: null, // overrides what check answers
    steps: [],
    kill: null, // the step (1-based) to die at
    dead: false,
    onWrite: null, // runs inside the next writes, with the lock held
    tick(ms) { w.now += ms; },
  };
  const step = (name) => {
    if (w.dead) throw new Killed("dead");
    w.steps.push(name);
    if (w.steps.length === w.kill) {
      w.dead = true;
      throw new Killed(`killed at ${name}`);
    }
  };
  const around = async (name, fn) => {
    step(`before ${name}`);
    const r = await fn();
    step(`after ${name}`);
    return r;
  };
  const io = {
    write: (path, data, o) => around(`write ${path.split("/").pop().replace(/[0-9a-f]{16}/, "*")}`, async () => {
      await w.onWrite?.();
      return atomicWriteFile(path, data, o);
    }),
    remove: (path) => around("remove", () => unlink(path)),
  };
  /** A new process on the same disk. */
  w.start = () => {
    Object.assign(w, { dead: false, kill: null, steps: [] });
    return createPaymentHolds({ dir: `${dir}/approvals`, clock: () => w.now, transferIds: createTransferIdStore({ dir: `${dir}/ln`, clock: () => w.now }), io });
  };

  const commit = (ctx) => {
    const [leg] = ctx.legs;
    const record = { id: ctx.transferId ?? `tx${w.history.length + 1}`, op: ctx.op, to: leg.to.id, amount: ctx.amount ?? leg.amount };
    w.received.push(record);
    if (ctx.transferId) w.ids.set(ctx.transferId, record);
    else w.history.push({ ...record, state: "final" });
    return record;
  };
  const answer = (ctx, record) => ctx.op === "lightning_pay" || ctx.op === "l402"
    ? { result: { preimage: w.preimages.get(ctx.paymentHash), sendId: "send-1" } }
    : { result: ctx.transferId ? {} : { txId: record.id }, proof: { receiver: record.to, amount: record.amount } };

  w.rail = {
    baseline: () => around("baseline", async () => w.history.map((h) => h.id)),
    before: () => around("before", async () => {}),
    send: (ctx) => around("send", async () => {
      w.sends.push(ctx);
      const how = w.next.shift() ?? "ok";
      if (how instanceof Error) throw how;
      if (w.deadIds.has(ctx.transferId)) throw sdkError("SparkStartTransferError", "refused");
      const known = ctx.transferId && w.ids.get(ctx.transferId);
      if (known) {
        if (ctx.op === "lightning_pay") return answer(ctx, known);
        throw sdkError("SparkTransferIdInUseError", "in use", { transferId: ctx.transferId, transfer: { id: known.id, receiverIdentityPublicKey: known.to, totalValue: Number(known.amount) } });
      }
      if (how === "never") throw sdkError("SparkSendOutcomeUnknownError", "timeout", { transferId: ctx.transferId });
      if (how === "rolledBack") {
        w.deadIds.add(ctx.transferId);
        throw sdkError("SparkStartTransferError", "rolled back");
      }
      if (how === "pending") {
        w.history.push({ id: `tx${w.history.length + 1}`, state: "pending", to: ctx.legs[0].to.id, amount: ctx.amount });
        throw new Error("socket hang up");
      }
      const record = commit(ctx);
      if (how === "lost") throw sdkError("SparkSendOutcomeUnknownError", "reply lost", { transferId: ctx.transferId });
      return answer(ctx, record);
    }),
    check: (ctx) => around("check", async () => {
      w.checks++;
      if (w.checkResult) return typeof w.checkResult === "function" ? w.checkResult(ctx) : w.checkResult;
      if (ctx.transferId) {
        const r = w.ids.get(ctx.transferId);
        if (r) return { state: "paid", ...answer(ctx, r) };
        return { state: w.deadIds.has(ctx.transferId) ? "notSent" : "none" };
      }
      const hits = w.history.filter((h) => !(ctx.baseline ?? []).includes(h.id) && !ctx.exclude.includes(h.id) && h.to === ctx.legs[0].to.id && h.amount === (ctx.amount ?? ctx.legs[0].amount));
      if (hits.length !== 1) return { state: "none" };
      if (hits[0].state === "cancelled") return { state: "notSent" };
      return hits[0].state === "final" ? { state: "paid", result: { txId: hits[0].id } } : { state: "found", found: hits[0].id };
    }),
  };
  return w;
}
