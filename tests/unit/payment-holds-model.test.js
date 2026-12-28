// lib/payment-holds.js against a model: random sequences of calls, answers,
// clock jumps, network events, crashes and overlapping processes, with the
// design's invariants (01-core.md §2) checked at every state write and every
// send, and money counted at the RECEIVER.
//
// Everything is seeded, so a run repeats exactly. The disk, the lock and the
// random ids are in memory: each call is a "process" that can be stopped or
// killed at any point(): around every state write and network call, and at
// every listing of the directory. A killed one simply never continues, as in a
// real crash (no catch or finally of its own runs). Only one process runs at a
// time, up to its next stop.
//
// The network follows ONE-ID-PAYS-ONCE.md: an id pays at most once and often
// never; an id reported notSent is dead; answers get lost; requests land late;
// NO_LIGHTNING_SWAP before the expiry proves nothing; an expired invoice still
// locks sats; tokens and withdrawals have no id; failed sats return in days.
//
//   SPARK_TEST_HOLDS_RUNS=60000   more sequences (default 2000)
//   SPARK_TEST_HOLDS_SEED=123     start at that seed; with RUNS=1, only that one
// Seeds change what they generate whenever generate() does; the pins don't.
// A failure prints its seed and the shortest sequence that still fails. Pin it
// in FOUND, near the bottom, so the default run keeps covering it.
//
// Not modelled: phone holds (payment-holds.js doesn't answer them yet), the
// real lock file and disk (file-lock and atomic-file have their own tests), and
// a payment no rule asks about whose process is killed mid-send, which by
// design leaves nothing behind.
import { describe, it, expect, vi } from "vitest";

const S = vi.hoisted(() => ({ world: null }));
const ROOT = "/holds-model";
const NEVER = () => new Promise(() => {});
const mine = (path) => S.world && String(path).startsWith(ROOT);

vi.mock("node:fs/promises", async (real) => {
  const fs = await real();
  const enoent = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  return {
    ...fs,
    readFile: async (path, o) => {
      if (!mine(path)) return fs.readFile(path, o);
      if (!S.world.files.has(path)) throw enoent(path);
      return S.world.files.get(path);
    },
    readdir: async (dir, o) => {
      if (!mine(dir)) return fs.readdir(dir, o);
      await S.world.point("list");
      if (S.world.current && dir.endsWith("/approvals")) S.world.current.listed = S.world.seq;
      return [...S.world.files.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1));
    },
    mkdir: async (path, o) => (mine(path) ? undefined : fs.mkdir(path, o)),
    unlink: async (path) => (mine(path) ? S.world.change(path, null) : fs.unlink(path)),
  };
});
vi.mock("../../lib/atomic-file.js", async (real) => {
  const m = await real();
  return { ...m, atomicWriteFile: (path, data, o) => (mine(path) ? S.world.change(path, data, o) : m.atomicWriteFile(path, data, o)) };
});
vi.mock("../../lib/file-lock.js", async (real) => {
  const m = await real();
  return { ...m, withFileLock: (path, words, fn) => (mine(path) ? S.world.lock(fn) : m.withFileLock(path, words, fn)) };
});
vi.mock("node:crypto", async (real) => {
  const c = await real();
  return { ...c, randomBytes: (n, cb) => (S.world?.current && !cb ? S.world.randomBytes(n) : c.randomBytes(n, cb)) };
});

const { createPaymentHolds } = await import("../../lib/payment-holds.js");
const { createTransferIdStore } = await import("../../lib/transfer-ids.js");
const { annotateError, hasAgentCode } = await import("../../lib/agent-errors.js");
const { PaymentCommittedError } = await import("../../lib/payment-outcome.js");
const { invoiceSecondsRemaining } = await import("../../lib/bolt11.js");
const { A, ANA, B, DAY, HOUR, MIN, T0, invoice, lowBalance, sdkError } = await import("../helpers/fake-spark.js");

// --- The payments a sequence can make ---

const FALLBACK = "03f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"; // embedded in one invoice
const T7 = "btkn1qqqqqq";
const T8 = "btkn1pppppp";
const SITE = "https://api.example.com";
const SI = ["spark1pqqqqsyqcyq5rqwzqf", "spark1pqqqqsyqcyq5rqwzqg", "spark1pqqqqsyqcyq5rqwzqh", "spark1pqqqqsyqcyq5rqwzqj", "spark1pqqqqsyqcyq5rqwzqk", "spark1pqqqqsyqcyq5rqwzql"];
const SI_EXPIRY = { [SI[3]]: T0 + 20 * MIN, [SI[4]]: T0 + DAY }; // the others never expire
const PAID_ELSEWHERE = SI[5]; // by another wallet: this one's sends of it are refused every time
const INVOICE_LIFE = 2 * DAY; // the fixture's
const minted = new Map();
function mint(label, expiresAt, open = false) {
  const key = `${label} ${expiresAt} ${open}`;
  if (!minted.has(key)) {
    const inv = invoice(key, { at: expiresAt - INVOICE_LIFE, open });
    inv.expiresAt = invoiceSecondsRemaining(inv.bolt11, 0) * 1000;
    minted.set(key, inv);
  }
  return minted.get(key);
}
const LN = [mint("one", T0 + DAY), mint("open", T0 + DAY, true), mint("short", T0 + 20 * MIN), mint("fallback", T0 + 3 * HOUR)];
const spark = (amount, asset = "sats", id = ANA) => ({ asset, amount, to: { kind: "spark", id } });
const sparkInvoice = (i, asset) => ({ ...spark(30 + i, asset), invoice: SI[i] });
const ln = (i, route = "lightning") => (a) => ({
  op: "lightning_pay", rail: { route: a.other ? "spark_fallback" : route }, legs: [{ asset: "sats", amount: i === 1 ? (a.other ? 30 : 62) : 2000, invoice: LN[i].bolt11 }],
});
const fulfil = (...legs) => () => ({ op: "fulfill_spark_invoice", legs });
const MENU = {
  transfer: () => ({ op: "spark_transfer", legs: [spark(5000)] }),
  transfer2: () => ({ op: "spark_transfer", legs: [spark(5000, "sats", B)] }),
  token: () => ({ op: "token_transfer", legs: [spark(5, T7)] }),
  tokens: () => ({ op: "token_transfer", legs: [spark(5, T7), spark(6, T7, B), spark(7, T8)] }),
  withdraw: (a) => ({ op: "l1_withdraw", legs: [{ asset: "sats", amount: 50_000, to: { kind: "l1", id: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" } }], rail: { speed: a.other ? "FAST" : "MEDIUM", feeFrom: "amount" } }),
  ln: ln(0),
  lnOpen: ln(1),
  lnShort: ln(2),
  lnFallback: ln(3, "spark_fallback"),
  inv0: fulfil(sparkInvoice(0)),
  inv1: fulfil(sparkInvoice(1)),
  inv01: fulfil(sparkInvoice(0), sparkInvoice(1)),
  inv12: fulfil(sparkInvoice(1), sparkInvoice(2)),
  invMixed: fulfil(sparkInvoice(0), sparkInvoice(2, T7)),
  inv31: fulfil(sparkInvoice(3), sparkInvoice(1)),
  inv34: fulfil(sparkInvoice(3), sparkInvoice(4)),
  inv4: fulfil(sparkInvoice(4)),
  inv51: fulfil(sparkInvoice(5), sparkInvoice(1)),
  l402: () => ({ op: "l402", legs: [{ asset: "sats", to: { kind: "l402", id: SITE } }], rail: { requestHash: "a".repeat(64), method: "GET", origin: SITE, path: "/a", bodyHash: "b".repeat(64) } }),
};
// Payments that can meet each other, by key or by retryOf.
const GROUPS = [
  ["transfer"], ["transfer"], ["transfer", "transfer2"], ["token"], ["token"], ["tokens"], ["withdraw"], ["withdraw"], ["ln"], ["ln", "lnShort"], ["lnOpen"], ["lnShort"],
  ["lnFallback"], ["inv01"], ["inv0", "inv1", "inv01", "inv12"], ["inv01", "inv1"], ["inv0", "invMixed"], ["l402"], ["l402"],
  ["inv31"], ["inv34"], ["inv34", "inv4"], ["inv51"], ["inv51", "inv1"],
];
const CALLER_IDS = ["0190a5c0-0000-7000-8000-000000000001", "0190a5c0-0000-7000-8000-000000000002"];

const isLn = (op) => op === "lightning_pay" || op === "l402";
const json = JSON.stringify;
const same = (a, b) => json(a) === json(b);
const clone = (v) => JSON.parse(json(v));

// --- Reading a hold file, without the module's help ---

const CLAIM = /\/(h_[0-9a-f]{16})\.(\d+)\.(\d+)\.claim$/;
const HOLD = /\/(h_[0-9a-f]{16})\.json$/;
const doubtfulPart = (p) => p.state === "unsettled" || p.state === "returning";
const isSent = (h) => h.parts.every((p) => p.state === "sent" || p.state === "closed") && h.parts.some((p) => p.state === "sent") && !h.parts.some((p) => p.state === "closed");
const isForgotten = (h) => h.why === "forgotten" && h.parts.some((p) => p.state === "closed") && h.parts.every((p) => ["sent", "closed"].includes(p.state));
const holdDoubtful = (h) => h.parts.some(doubtfulPart) || isForgotten(h);
/** What a part pays, as far as "the same payment" goes: an invoice, or everything the call sends. */
const partKeys = (intent, part) => part.legs.map((i) => {
  const l = intent.legs[i];
  if (l.invoice) return l.to.kind === "lightning" ? l.to.id : l.invoice;
  return json([intent.op, intent.legs.map(json).sort(), intent.op === "l402" ? intent.rail : null]);
});
const holdKeys = (h) => h.parts.flatMap((p) => partKeys(h.intent, p));
const meet = (a, b) => a.some((k) => b.includes(k));

const RECEIVER = "1 counted at the receiver";
class Violation extends Error {
  constructor(rule, message) {
    super(`[${rule}] ${message}`);
    this.rule = rule;
    // One report per kind: the same words about other ids and figures are the same find.
    this.kind = this.message.replace(/h_[0-9a-f]+|tx\d+|[0-9a-f-]{36,}|\d+(\.\d+)*/g, "#");
  }
}

/**
 * One wallet directory, one Spark network, and whatever runs on them.
 * flags: { dedup: false }     SPARK_LN_DEDUP=off
 *        { blindPids: true }  another container: every sender looks dead
 *        { brokenLock: true } a stopped process loses the lock to the next one,
 *                             which can undo writes: only the receiver is counted
 */
function createWorld(flags = {}) {
  const w = { files: new Map(), seq: 0, now: T0, current: null, log: [], received: [] };
  const procs = [];
  const atts = []; // tries that reached the network: { key, hold, part, id, payer, op, to, amount, status, at, expiresAt, tx }
  const ids = new Map(); // id → try
  const usedFor = new Map(); // id → what it was first sent for
  const charged = new Set(); // what the budget counts, by ctx.charge
  const tokens = new Map(); // sender token → process
  const yes = new Map(); // hold → { at, seq }: the user's last yes that still stands
  const yesCount = new Map(); // hold → how many
  const born = new Map(); // hold → seq of its first write
  const made = new Map(); // hold → seq when its id was made
  const freeHolds = new Set(); // saved by a payment no rule asked about
  const seen = []; // holds whose question the user was shown, newest last
  const known = []; // hold ids the caller has heard of
  let holder = null; // of the lock
  let txs = 0;
  let randoms = 0;
  let wholes = 0;
  let broken = null;

  const fail = (rule, message) => {
    broken ??= new Violation(rule, message);
    throw broken;
  };
  const must = (ok, rule, message) => ok || (flags.brokenLock && rule !== RECEIVER) || fail(rule, typeof message === "function" ? message() : message);

  // --- Processes ---

  w.randomBytes = (n) => {
    const b = Buffer.alloc(n);
    b.writeUInt32BE(++randoms, n - 4);
    tokens.set(b.toString("hex"), w.current);
    made.set(`h_${b.toString("hex")}`, w.seq);
    return b;
  };
  w.point = async (name) => {
    const p = w.current;
    if (!p) return;
    if (p.dead) return await NEVER();
    p.steps++;
    if (p.steps === p.crashAt) {
      p.dead = true;
      p.diedAt = name;
      return await NEVER();
    }
    if (p.steps >= p.stopAt) {
      p.stoppedAt = name;
      await new Promise((r) => { p.resume.push(r); });
    }
  };
  w.lock = async (fn) => {
    const p = w.current;
    while (holder && holder !== p && !holder.dead && !(flags.brokenLock && holder.resume.length)) {
      p.waiting = true;
      await new Promise((r) => { p.resume.push(r); });
    }
    p.waiting = false;
    holder = p;
    try {
      return await fn();
    } finally {
      if (holder === p) holder = null;
    }
  };
  const flush = () => new Promise((r) => { setImmediate(r); });
  const running = (p) => !p.dead && !p.done;
  async function slice(p, points) {
    p.stopAt = points === null ? Infinity : p.steps + points;
    const wake = async (q) => {
      w.current = q;
      for (const go of q.resume.splice(0)) go(); // more than one: the dedup store cleans up in the background
      await flush(); // everything is in memory, so it has now stopped, ended or died
      w.current = null;
      if (broken) throw broken;
    };
    await wake(p);
    for (let q; (q = procs.find((x) => running(x) && x.waiting && (!holder || holder.dead)));) await wake(q);
  }
  async function start(kind, a, fn) {
    const p = {
      n: procs.length + 1, kind, a, at: w.now, steps: 0, writes: 0, crashAt: a.crash ?? null, failAt: a.fail ?? null, net: [...(a.net ?? [])], look: [...(a.look ?? [])],
      looked: new Set(), proof: new Set(), failed: new Set(), sent: new Set(), atts: [], refused: false, gate: null, listed: 0, resume: [],
    };
    procs.push(p);
    new Promise((r) => { p.resume.push(r); }).then(fn).then((r) => { p.result = r ?? null; }, (e) => { p.err = e; }).then(() => {
      if (p.dead) return;
      p.done = true;
      try {
        after(p);
      } catch (e) {
        broken ??= e;
      }
    });
    await slice(p, a.stop ?? null);
    return p;
  }

  // --- The disk ---

  const readHold = (id) => {
    const raw = w.files.get(`${ROOT}/approvals/${id}.json`);
    if (raw === undefined) return null;
    const h = JSON.parse(raw);
    for (const [i, p] of h.parts.entries()) {
      const claim = p.state === "approved" && w.files.get(`${ROOT}/approvals/${id}.${i}.${p.n}.claim`);
      if (claim) Object.assign(p, { state: "unsettled" }, JSON.parse(claim));
    }
    return h;
  };
  const allHolds = () => [...w.files.keys()].map((p) => HOLD.exec(p)?.[1]).filter(Boolean).map(readHold);
  // Paid by what replaced it. Of a list, that may have been another part than `keys`.
  const covered = (g, all, keys) => all.some((x) => isSent(x) && x.earlier.includes(g.id) && (!keys || new Set(holdKeys(g)).size === 1 || meet(holdKeys(x), keys)));

  w.change = async (path, data, { exclusive = false } = {}) => {
    const p = w.current;
    const what = `${data === null ? "remove" : "write"} ${path.slice(ROOT.length + 1)}`;
    await w.point(`before ${what}`);
    if (data !== null && ++p.writes === p.failAt) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    if (exclusive && w.files.has(path)) throw Object.assign(new Error(`EEXIST: ${path}`), { code: "EEXIST" });
    const id = HOLD.exec(path)?.[1];
    if (id && path.startsWith(`${ROOT}/approvals/`)) {
      must(holder === p, "lock", `${what} without the lock`);
      if (data === null) onRemove(id);
      else onWrite(p, readHold(id), JSON.parse(data));
    }
    const claim = data !== null && CLAIM.exec(path);
    if (claim) { // tokens and withdrawals are claimed here, before the hold says so
      const prev = readHold(claim[1]);
      const next = clone(prev);
      const q = next.parts[claim[2]];
      must(String(q.n) === claim[3], "claim", `${path} is for another try`);
      Object.assign(q, { state: "unsettled" }, JSON.parse(data));
      onClaim(p, prev, next, Number(claim[2]), allHolds().filter((g) => g.id !== prev.id));
    }
    w.seq++;
    if (data === null) w.files.delete(path);
    else w.files.set(path, data);
    await w.point(`after ${what}`);
  };

  // --- The network's truth ---

  const canPay = (t) => ["flight", "swap", "failed", "pending"].includes(t.status) && !(t.expiresAt !== undefined && w.now >= t.expiresAt + (t.status === "failed" && !t.tooLate ? DAY : 0));
  const live = (t) => t.status === "paid" || canPay(t);
  const legTo = (op, legs) => (isLn(op) ? null : json(legs.map((l) => [l.to.id, l.asset, String(l.amount)])));
  /** The try a part stands for, if it reached the network. */
  function tryOf(h, i, p = h.parts[i]) {
    if (h.intent.op === "l1_withdraw" || h.intent.legs[p.legs[0]].asset !== "sats") return atts.find((t) => t.key === `${h.id}.${i}.${p.n}`);
    const t = ids.get(p.transferId);
    const to = isLn(h.intent.op) ? p.paymentHash : legTo(h.intent.op, p.legs.map((l) => h.intent.legs[l]));
    return t && t.to === to && t.payer === h.intent.payer ? t : undefined;
  }
  function pay(t) {
    t.status = "paid";
    t.paidSeq = w.seq++;
    w.received.push(t);
    must(w.received.filter((r) => r.hold === t.hold && r.part === t.part).length === 1, RECEIVER, `the receiver was paid twice for part ${t.part} of ${t.hold}`);
    // A payment nobody was asked about leaves no hold, but a Lightning invoice's one id stays in the dedup store.
    if (t.op === "lightning_pay" && flags.dedup !== false) {
      const before = w.received.find((r) => r !== t && r.to === t.to && r.paidSeq < made.get(t.hold) && !w.files.has(`${ROOT}/approvals/${r.hold}.json`) && !freeHolds.has(r.hold) && !yes.has(r.hold));
      must(!before || yesCount.get(t.hold) > 0, "7 one id, one payment", "an invoice paid without a question was paid again, under another id and still without one");
    }
    // The same count without trusting any hold file: a held payment needs a yes of its own.
    const held = w.received.filter((r) => meet(r.keys, t.keys) && r.held);
    const answers = new Set(held.map((r) => r.hold));
    must([...answers].every((h) => freeHolds.has(h) || yesCount.get(h) > 0), "1 one yes, one payment", `${held.length} payments, not all with a yes`);
  }

  // --- The invariants, at each write of a hold ---

  function onRemove(id) {
    const h = readHold(id);
    const over = Math.max(h.closedAt ?? 0, ...h.parts.map((p) => p.sentAt ?? 0));
    must(h.parts.every((p) => ["sent", "closed"].includes(p.state)) || (h.approvedUntil ?? h.expiresAt) < w.now - 29 * DAY, "11 never dropped", () => `${id} was removed while ${h.state}`);
    must(w.now - over >= 30 * DAY, "11 never dropped", `${id} was removed after less than 30 days`);
    must(!h.parts.some((p) => p.invoiceExpiresAt > w.now), "11 never dropped", `${id} was removed before its invoice expired`);
  }

  function onWrite(p, prev, next) {
    const { id } = next;
    const all = allHolds().filter((g) => g.id !== id);
    if (prev === null) {
      born.set(id, w.seq);
      if (!next.parts.some((q) => q.state === "pending")) { // a payment no rule asked about, saved because it didn't end cleanly
        freeHolds.add(id);
        yes.set(id, { at: next.createdAt, seq: w.seq });
      }
    } else {
      must(same(prev.intent, next.intent) && prev.intentHash === next.intentHash && prev.createdAt === next.createdAt, "10 the intent never changes", id);
      must(prev.earlier.every((e) => next.earlier.includes(e)), "2 always found again", `${id} lost a link to an earlier hold`);
    }

    if (p.kind === "yes" && next.approvedUntil > w.now) {
      yes.set(id, { at: w.now, seq: w.seq });
      yesCount.set(id, (yesCount.get(id) ?? 0) + 1);
    }
    if (p.kind === "no") yes.delete(id);

    const asking = next.parts.some((q) => q.state === "pending") || (next.parts.some(doubtfulPart) && next.approvedUntil === null);
    if (p.kind === "pay" && asking) {
      must(!p.refused, "11 refusals before questions", `${id} asks although the call was refused`);
      must(p.gate || prev !== null, "11 refusals before questions", `${id} asks before the rules ran`);
      lookedFirst(p, next, all, "asked");
      for (const g of all) {
        if (!holdDoubtful(g) || covered(g, all) || !meet(holdKeys(g), holdKeys(next))) continue;
        must(next.earlier.includes(g.id), "2 always found again", `${id} asks without naming ${g.id}, which is ${g.why ?? g.state}`);
      }
      for (const g of all) {
        if (next.earlier.includes(g.id) && !prev?.earlier.includes(g.id)) must(!(g.approvedUntil > w.now) || isSent(g), "4 no silent second payment", `${id} names ${g.id}, whose yes still counts`);
      }
    }

    for (const [i, q] of next.parts.entries()) {
      const was = prev?.parts[i] ?? null;
      const name = `${id}.${i}`;
      if (was?.state === "sent") {
        must(q.state === "sent" && same(q.result, was.result), "6 sent is never overwritten", name);
        continue;
      }
      if (q.state === "sent") {
        const tx = q.transferId === null && (q.result?.txId ?? q.result?.transferId);
        const t = tx ? atts.find((x) => (x.tx ?? x.id) === tx) : tryOf(next, i);
        must(t?.status === "paid", "6 sent needs proof", `${name} is recorded as sent, and the receiver got nothing`);
        const open = all.find((g) => g.earlier.includes(id) && g.parts.some((x) => (x.state === "pending" && g.expiresAt > w.now) || (x.state === "approved" && g.approvedUntil > w.now)));
        must(!open, "4 no silent second payment", () => `${id} is known to be paid, and its replacement ${open.id} can still be sent`);
        if (t.tx) must(!all.some((g) => g.parts.some((x) => x.result?.txId === t.tx || x.result?.transferId === t.tx)), "6 sent needs proof", `${name} claims ${t.tx}, which is another hold's payment`);
        continue;
      }
      if (was && doubtfulPart(was)) {
        const left = q.n !== was.n || !doubtfulPart(q);
        if (left && !(q.state === "closed" && next.why === "forgotten")) {
          const t = tryOf(prev, i);
          // Back under the same id: this call sent nothing, and the id still allows one payment.
          const stays = q.state === "approved" && q.n === was.n && t?.hold !== id;
          must(!t || !live(t) || stays, "5 not sent needs proof", () => `${name}.${was.n} went from ${was.state} to ${q.state}, but its payment is ${t.status}`);
          // A call that stopped before its own send needs no other proof.
          const unsent = tokens.get(was.sender.token) === p && !p.sent.has(`${name}.${was.n}`);
          must(unsent || p.proof.has(`${name}.${was.n}`), "5 not sent needs proof", `${name}.${was.n} went from ${was.state} to ${q.state} without any proof`);
        } else if (left) {
          must(p.kind === "forget" && w.now - was.sender.at >= 10 * MIN, "9 forgotten", `${name} was forgotten without the user, or too early`);
        } else if (q.state === "returning" && was.state !== "returning") must(p.failed.has(`${name}.${was.n}`), "5 not sent needs proof", `${name} is returning without a failure`);
      } else if (was) must(q.n === was.n, "7 one id, one payment", `${name} changed its number while ${was.state}`);

      if (q.state === "unsettled" && q.sender?.token !== was?.sender?.token) {
        // A resend refused before it was sent: the try before it is the last one again.
        if (was?.state === "unsettled" && tokens.get(was.sender?.token) === p && tokens.get(q.sender?.token) !== p) {
          must(!p.sent.has(`${name}.${q.n}`), "3 look first", `${name} names an older try as its last, and this call sent one`);
          must(q.sender.at <= was.sender.at, "claim", `${name} went back to a later try`);
        } else onClaim(p, prev, next, i, all);
      }
    }
  }

  function lookedFirst(p, h, all, verb) {
    for (const g of all) {
      if (g.intent.payer !== p.payer || !(meet(holdKeys(g), holdKeys(h)) || h.earlier.includes(g.id))) continue;
      for (const [i, q] of g.parts.entries()) {
        if (doubtfulPart(q)) must(p.looked.has(`${g.id}.${i}.${q.n}.${q.sender?.token}`), "3 look first", `${h.id} was ${verb} before ${g.id}.${i} (${q.state}) was looked at`);
      }
    }
  }

  // The moment a send is decided.
  function onClaim(p, prev, next, i, all) {
    const { id } = next;
    const q = next.parts[i];
    const was = prev?.parts[i];
    if (!prev) return; // saved after the send, which was judged then
    must(tokens.get(q.sender.token) === p, "claim", `${id} was claimed for another process`);
    must(next.intent.payer === p.payer, "wallet", `${id} is sent from another wallet`);
    must(["approved", "unsettled"].includes(was.state), was.state === "closed" && prev.why === "forgotten" ? "9 forgotten" : "1 one yes, one payment", `${id}.${i} is sent although it was ${was.state} (${prev.why})`);
    // Judged by the time the call last read: a process can be put to sleep between that and its next step.
    const now = p.clock;
    must(prev.approvedUntil > now, "1 one yes, one payment", `${id} is sent after its yes ran out`);
    must(now - (yes.get(id)?.at ?? 0) <= HOUR, "1 one yes, one payment", `${id} is sent without a yes from the last hour`);
    if (q.transferId === null) must(was.state === "approved", "7 one id, one payment", `${id}.${i} has no id and is sent again while in doubt`);
    if (was.state === "approved") must(!prev.parts.some((x) => x.state === "unsettled" && tokens.get(x.sender?.token) !== p), "13 doubt first", `${id}.${i} is sent before the part of that call that is in doubt`);
    const expiry = Math.min(...q.legs.map((l) => SI_EXPIRY[next.intent.legs[l].invoice] ?? Infinity));
    must(expiry - now >= 30_000, "8 expired invoices", `${id}.${i} is sent with ${(expiry - now) / 1000} s left`);
    if (q.invoiceExpiresAt !== undefined) must(q.invoiceExpiresAt - now >= 30_000, "8 expired invoices", `${id} is sent with ${(q.invoiceExpiresAt - now) / 1000} s left`);
    lookedFirst(p, prev, all, "sent");
    justified(id, next, q, all);
  }

  // What a question told the user about, and the questions before it.
  function told(h, all) {
    const ids = new Set(h.earlier);
    for (const e of ids) for (const x of all.find((g) => g.id === e)?.earlier ?? []) ids.add(x);
    return ids;
  }

  // 4: may this go out past the others for the same thing?
  function justified(id, h, q, all) {
    const keys = partKeys(h.intent, q);
    for (const g of all) {
      if (h.earlier.includes(g.id) || covered(g, allHolds(), keys)) continue;
      if (isSent(g)) {
        const ids = told(h, all);
        if (ids.has(g.id)) continue; // by a question this one replaced
        if (g.intent.op === "l402" && [h, ...all.filter((x) => ids.has(x.id))].some((x) => x.notes?.some((n) => n.startsWith("You bought this")))) continue; // named in words
      }
      if (g.earlier.includes(id) && (yes.get(id)?.seq ?? 0) > born.get(g.id)) continue; // the older one, with a new yes
      for (const [i, r] of g.parts.entries()) {
        if (!meet(partKeys(g.intent, r), keys)) continue;
        const t = tryOf(g, i);
        const invoiced = g.intent.legs[r.legs[0]].invoice !== undefined;
        if (r.state === "sent" && !invoiced) {
          if (freeHolds.has(g.id)) continue; // no rule asked about it, so it may overlap one that asks
          const age = w.now - r.sentAt;
          if (g.intent.op === "l402" ? age >= 5 * MIN : age >= DAY && !g.doubted) continue;
        } else if (!doubtfulPart(r) && !isForgotten(g) && !(t && live(t))) continue;
        if (q.transferId && q.transferId === r.transferId && q.amount === r.amount) continue; // the id allows only one of them
        must(false, "4 no silent second payment", `${id} is sent past ${g.id} (${r.state}${t ? `, really ${t.status}` : ""}), and no question named it`);
      }
    }
  }

  // --- What pay() talks to ---

  const around = async (name, fn) => {
    await w.point(`before ${name}`);
    const r = await fn().then((v) => ({ v }), (e) => ({ e }));
    await w.point(`after ${name}`);
    if (r.e) throw r.e;
    return r.v;
  };
  const answer = (t) => (isLn(t.op) && !t.overSpark
    ? { result: { preimage: t.preimage, sendId: "send-1" }, proof: { paymentHash: t.to } }
    : { result: t.id ? {} : { [t.op === "l1_withdraw" ? "transferId" : "txId"]: t.tx }, proof: t.proof });
  const unknown = (id) => sdkError("SparkSendOutcomeUnknownError", "no answer", { transferId: id });
  const lnFailed = (extra) => Object.assign(new Error("The Lightning payment failed"), { code: "LIGHTNING_PAYMENT_FAILED", ...extra });

  function railFor(p) {
    const secret = (hash) => [...minted.values()].find((i) => i.paymentHash === hash);
    async function send(ctx) {
      const name = `${ctx.holdId}.${ctx.part}`;
      const key = `${name}.${ctx.n}`;
      const { op, legs } = ctx;
      const how = p.net.shift() ?? "ok";
      p.sent.add(key);
      const id = ctx.transferId;
      const to = isLn(op) ? ctx.paymentHash : legTo(op, legs);
      const h = readHold(ctx.holdId);
      const first = !ctx.resend;
      must(charged.has(ctx.charge), "12 every send is counted", `${name} is sent, and the budget doesn't count it`);

      must(ctx.intent.payer === p.payer, "wallet", `${name} is sent from another wallet`);
      if (op !== "l402") must(legs.length > 1 || ctx.amount === legs[0].amount, "10 the intent never changes", `${name} sends ${ctx.amount} instead of ${legs[0].amount}`);
      else must(BigInt(ctx.amount) <= BigInt(ctx.max.priceSats), "10 the approved ceilings", `${name} pays ${ctx.amount}`);
      must(same(ctx.max, ctx.intent.max), "10 the approved ceilings", name);
      if (first) must(BigInt(p.gate.cost.feeSats) <= BigInt(ctx.max.feeSats), "10 the approved ceilings", `${name} costs ${p.gate.cost.feeSats}, and ${ctx.max.feeSats} was approved`);
      if (h) must(same(h.intent.max, ctx.max) && same(h.intent.legs.filter((_, i) => h.parts[ctx.part].legs.includes(i)), legs), "10 the intent never changes", name);
      else {
        // A payment no rule asked about: judged by what was on disk when it last looked.
        const all = allHolds().filter((g) => (born.get(g.id) ?? 0) < p.listed && !g.parts.some((q) => tokens.get(q.sender?.token)?.n > p.n));
        justified(ctx.holdId, { intent: ctx.intent, earlier: [] }, { legs: ctx.legs.map((l) => ctx.intent.legs.findIndex((x) => same(x, l))), transferId: id, amount: ctx.amount }, all);
      }
      if (id) {
        // A paid website gives a fresh invoice each time. One id for all of them is what
        // stops two processes from each paying their own; the count at the receiver judges it.
        const use = op === "l402" ? "a purchase" : `${to} ${ctx.amount}`;
        if (!CALLER_IDS.includes(id)) must((usedFor.get(id) ?? use) === use, "7 one id, one payment", `${id} was used for ${usedFor.get(id)}, now for ${use}`);
        usedFor.set(id, usedFor.get(id) ?? use);
      }

      if (legs[0].invoice === PAID_ELSEWHERE) {
        if (first) p.proof.add(key);
        throw annotateError(new Error("paid by another wallet"), "PAYMENT_ALREADY_SETTLED");
      }

      const old = id && ids.get(id);
      const sure = () => p.proof.add(key);
      if (how === "low") {
        if (first && h?.parts[ctx.part].idReused !== true) sure();
        throw lowBalance();
      }
      if (how === "never") throw id ? unknown(id) : new Error("socket hang up");
      if (old) {
        if (old.payer !== p.payer) throw unknown(id);
        if (old.status === "dead") {
          if (how !== "ok") throw unknown(id);
          sure();
          throw sdkError("SparkStartTransferError", "refused");
        }
        const mineToo = old.to === to && old.amount === ctx.amount;
        if (old.status === "flight") {
          // Two at once under one id: one of them, or neither.
          if (how === "ok" && mineToo) pay(old);
          else {
            old.status = "dead";
            throw unknown(id);
          }
        }
        if (isLn(op)) {
          if (!mineToo) throw sdkError("SparkValidationError", "The id is another payment's");
          p.atts.push(old);
          if (old.status === "swap") {
            if (w.now >= old.expiresAt) throw new Error("The invoice has expired");
            pay(old);
          }
          if (old.status === "failed") {
            p.failed.add(key);
            throw lnFailed();
          }
          if (how !== "ok") throw sdkError("SparkRequestError", "Failed to initiate preimage swap");
          return answer(old);
        }
        if (how !== "ok") throw unknown(id);
        if (mineToo) p.atts.push(old);
        else if (first) sure();
        throw sdkError("SparkTransferIdInUseError", "in use", { transferId: id, transfer: { id, receiverIdentityPublicKey: old.proof.receiver, totalValue: Number(old.proof.amount) } });
      }

      const inv = isLn(op) ? secret(ctx.paymentHash) : null;
      const t = {
        key, hold: ctx.holdId, part: ctx.part, held: h !== null, keys: partKeys(ctx.intent, h?.parts[ctx.part] ?? { legs: legs.map((l) => ctx.intent.legs.findIndex((x) => same(x, l))) }),
        id, payer: p.payer, op, to, amount: ctx.amount, at: w.now, status: "flight",
        ...(inv ? { preimage: inv.preimage, expiresAt: inv.expiresAt, overSpark: ctx.intent.rail.route === "spark_fallback" && inv === LN[3] } : {}),
        ...(id ? {} : { tx: `tx${++txs}` }),
      };
      t.proof = { receiver: t.overSpark ? FALLBACK : legs[0].to.id, amount: ctx.amount };
      atts.push(t);
      p.atts.push(t);
      if (id) ids.set(id, t);
      if (t.expiresAt <= w.now) {
        // The operators still take the swap, and the sats are locked.
        t.status = "swap";
        must(p.clock < t.expiresAt, "8 expired invoices", `${name} was sent ${(p.clock - t.expiresAt) / 1000} s after its invoice expired`);
        throw new Error("The invoice has expired");
      }
      switch (how) {
        case "lost": pay(t); throw id ? unknown(id) : new Error("socket hang up");
        case "flight": throw id ? unknown(id) : new Error("socket hang up");
        case "dead":
          if (!id) { atts.pop(); p.atts.pop(); sure(); throw lowBalance(); }
          t.status = "dead";
          sure();
          throw sdkError("SparkStartTransferError", "rolled back");
        case "deadLost": t.status = id ? "dead" : "cancelled"; throw id ? unknown(id) : new Error("socket hang up");
        case "part": // a swap the payment service wasn't asked about, or a transaction that isn't final
          if (!id) t.status = "pending";
          else if (isLn(op) && !t.overSpark) {
            t.status = "swap";
            throw w.seq % 2 ? sdkError("SparkRequestError", "Failed to initiate preimage swap") : sdkError("SparkLightningSendRefusedError", "refused", { transferId: id });
          }
          throw unknown(id);
        case "slow": // accepted, with a send id and no preimage yet
          if (!isLn(op) || t.overSpark) { pay(t); return answer(t); }
          t.status = "swap";
          return { result: { sendId: "send-1" } };
        case "failed":
          if (!isLn(op) || t.overSpark) { pay(t); return answer(t); }
          t.status = "failed";
          p.failed.add(key);
          throw lnFailed();
        case "back":
          if (!isLn(op) || t.overSpark) { pay(t); return answer(t); }
          t.status = "dead";
          sure();
          throw lnFailed({ fundsReturned: true });
        default: pay(t); return answer(t);
      }
    }

    function check(ctx) {
      const h = readHold(ctx.holdId);
      const q = h?.parts[ctx.part];
      if (q) p.looked.add(`${ctx.holdId}.${ctx.part}.${q.n}.${q.sender?.token}`);
      const how = p.look.shift();
      if (how === "throw") throw new Error("the operators can't be reached");
      if (how === "blind") return { state: "none" };
      const key = `${ctx.holdId}.${ctx.part}.${ctx.n}`;
      const sure = (state) => {
        p.proof.add(key);
        return { state };
      };
      if (ctx.op !== "l1_withdraw" && ctx.legs[0].asset === "sats") {
        const t = ids.get(ctx.transferId);
        if (ctx.legs[0].invoice === PAID_ELSEWHERE) return sure("notSent");
        // What Spark says to a wallet about another wallet's id: true of the one that asks, and only of that one.
        if (t && t.payer !== p.payer) return ctx.intent.payer === p.payer ? sure("notSent") : { state: "notSent" };
        if (t?.status === "dead") return sure("notSent");
        if (isLn(ctx.op)) {
          if (!t || t.status === "flight") {
            if (w.now >= ctx.invoiceExpiresAt + 2 * MIN) sure();
            return { state: "noSwap" };
          }
          if (t.status === "swap" && w.now >= t.expiresAt + 2 * MIN) Object.assign(t, { status: "failed", tooLate: true });
          if (t.status === "failed") {
            p.failed.add(key);
            // Now and then only the transfer to the payment service is seen. It proves nothing.
            return how === "odd" ? { state: "paid", proof: { receiver: B, amount: ctx.amount } } : { state: "failed" };
          }
        }
        return t?.status === "paid" ? { state: "paid", ...answer(t) } : { state: "none" };
      }
      const hits = atts.filter((t) => t.tx && (ctx.found === undefined || t.tx === ctx.found) && t.status !== "flight" && t.payer === p.payer && t.op === ctx.op && t.to === legTo(ctx.op, ctx.legs) &&
        !(ctx.baseline ?? []).includes(t.tx) && (t.tx === ctx.found || !ctx.exclude.includes(t.tx)));
      if (hits.length !== 1) return { state: "none" };
      if (hits[0].status === "cancelled") return sure("notSent");
      return hits[0].status === "paid" ? { state: "paid", ...answer(hits[0]) } : { state: "found", found: hits[0].tx };
    }

    return {
      send: (ctx) => around("send", () => send(ctx)),
      check: (ctx) => around("check", async () => check(ctx)),
      baseline: () => around("baseline", async () => atts.filter((t) => t.tx && t.status !== "flight").map((t) => t.tx)),
      before: (ctx) => around("budget", async () => {
        const key = `${ctx.holdId}.${ctx.part}.${ctx.n}`;
        if (p.a.budget) {
          if (!ctx.resend) p.proof.add(key);
          throw Object.assign(new Error("over budget"), { code: "LIMIT_DENIED" });
        }
        if (charged.has(ctx.charge)) return undefined; // counted once
        charged.add(ctx.charge);
        return () => {
          charged.delete(ctx.charge);
          must(!atts.some((t) => t.key === key && live(t)), "5 not sent needs proof", `the budget for ${key} was given back, and it was paid`);
        };
      }),
      resend: async () => {
        await w.point("the rules of a resend");
        p.refused = Boolean(p.a.refuse);
        if (p.a.refuse) throw Object.assign(new Error("refused"), { code: "LIMIT_DENIED" });
        return p.a.free ? [] : ["above_limit"];
      },
      provesNothingSent: (err) => err?.code === "PAYMENT_ALREADY_SETTLED",
      sparkReceiver: async (ctx) => (ctx.paymentHash === LN[3].paymentHash ? FALLBACK : null),
    };
  }

  // --- After a call ---

  const DOUBT = ["PAYMENT_COMMITTED", "PAYMENT_RETURNING", "CONCURRENT_PAYMENT_ATTEMPT"];
  const CODES = [...DOUBT, "APPROVAL_REQUIRED", "APPROVAL_DECLINED", "APPROVAL_SUPERSEDED", "PAYMENT_ALREADY_SETTLED", "TRANSFER_ID_CONFLICT", "AMOUNT_MISMATCH", "INVOICE_EXPIRED",
    "INSUFFICIENT_FUNDS", "SPARK_REFUSED", "SPARK_UNAVAILABLE", "LIMIT_DENIED", "BAD_INPUT", "STORAGE_ERROR"];
  function after(p) {
    const { err, result } = p;
    if (err instanceof Violation) throw err;
    const hold = err?.holdId ?? result?.holdId ?? result?.id;
    if (hold && !known.includes(hold)) known.push(hold);
    if (err) {
      must(CODES.includes(err.code), "errors", () => `an error the caller can't act on: ${err.code} ${err.stack}`);
      if (/its invoice has expired/.test(err.message)) { // of a list: the part in doubt, not one paid before
        const h = readHold(err.holdId);
        const expiry = (q) => Math.min(q.invoiceExpiresAt ?? Infinity, ...q.legs.map((l) => SI_EXPIRY[h.intent.legs[l].invoice] ?? Infinity));
        must(!h || !h.parts.some((q) => q.state === "unsettled") || h.parts.every((q) => q.state !== "unsettled" || expiry(q) - w.now < 30_000), "8 expired invoices", `${err.holdId} isn't sent again as expired, and what is in doubt isn't`);
      }
      if (err.code === "APPROVAL_REQUIRED") {
        must(err.expiresAt > p.at, "a question can be answered", `${err.holdId} asks, and its answer was over before the call began`);
        must(readHold(err.holdId), "2 always found again", `the question ${err.holdId} isn't on disk`);
        if (seen.includes(err.holdId)) seen.splice(seen.indexOf(err.holdId), 1);
        seen.push(err.holdId);
      }
      // Of a call with several parts, the paid ones are on disk and the error is about the one that failed.
      if (p.kind === "pay" && !p.parts) must(!p.atts.some(live) || DOUBT.includes(err.code), "5 not sent needs proof", `the caller got ${err.code}, but this call's payment is live`);
      return;
    }
    if (p.kind !== "pay") return;
    if (!result.alreadySent && p.draft.op !== "l402") {
      must(p.atts.every((t) => t.amount === null || p.draft.legs.some((l) => String(l.amount) === t.amount)), "7 one id, one payment", "this call paid another amount than it was asked to");
    }
    const rows = result.holdId ? readHold(result.holdId) : null;
    if (result.holdId && !rows) return; // so slow that the hold was pruned meanwhile
    if (result.holdId) must(rows.parts.every((q, i) => tryOf(rows, i)?.status === "paid" || atts.some((t) => t.status === "paid" && [q.result?.txId, q.result?.transferId, result.parts[i].result?.txId, result.parts[i].result?.transferId].includes(t.tx ?? t.id))), "6 sent needs proof", `the caller was told ${result.holdId} is paid`);
    else must(p.atts.length && p.atts.every((t) => t.status === "paid"), "6 sent needs proof", "the caller was told it is paid");
  }

  // --- Actions ---

  const intents = (a) => ({ network: "MAINNET", payer: a.wallet === "B" ? B : A, ...MENU[a.pay](a) });
  const clock = () => {
    if (w.current) w.current.clock = w.now;
    return w.now;
  };
  const store = () => createPaymentHolds({
    dir: `${ROOT}/approvals`, clock,
    transferIds: flags.dedup === false ? null : createTransferIdStore({ dir: `${ROOT}/ln`, clock: () => w.now }),
    isAlive: ({ token }) => !flags.blindPids && running(tokens.get(token)),
  });
  const doPay = (a) => start("pay", a, () => {
    const p = w.current;
    const draft = intents(a);
    p.payer = draft.payer;
    p.draft = draft;
    p.parts = draft.legs.length > 1;
    const hasFee = ["lightning_pay", "l1_withdraw", "l402"].includes(draft.op);
    const rail = railFor(p);
    // A list no rule asks about goes to the SDK whole, which tries every invoice, whatever becomes of the others.
    let became;
    const unheld = async ({ charge }) => {
      charged.add(charge);
      let failed = null;
      became = [];
      const intent = { ...p.intent, max: p.gate.max };
      for (const [i, leg] of intent.legs.entries()) {
        const transferId = `0190a5c1-0000-7000-8000-${String(++wholes).padStart(12, "0")}`;
        const ctx = { holdId: `u_${p.n}`, part: i, n: 1, op: draft.op, intent, legs: [leg], amount: leg.amount, max: intent.max, transferId, charge, resend: false, exclude: [] };
        const r = await rail.send(ctx).then(() => "sent", (e) => { failed = e; return p.proof.has(`u_${p.n}.${i}.1`) ? "approved" : "unsettled"; });
        became.push(r === "sent" ? { state: r, result: { transferId } } : r === "approved" ? { state: r } : { transferId, idReused: false });
      }
      if (!failed) return became;
      throw became.every((b) => b.state === "approved") ? (hasAgentCode(failed) ? failed : annotateError(failed, "SPARK_REFUSED")) : new PaymentCommittedError("part of the list", { op: draft.op });
    };
    const gate = async ({ intent }) => {
      p.intent = intent;
      await w.point("the rules");
      p.refused = Boolean(a.refuse);
      if (a.refuse) throw Object.assign(new Error("refused"), { code: "LIMIT_DENIED" });
      const fee = !hasFee ? "0" : a.dear ? "900" : "200";
      p.gate = {
        max: { feeSats: !hasFee ? "0" : a.dear ? "1000" : "250", ...(draft.op === "l402" ? { priceSats: "2100" } : {}) },
        cost: { feeSats: fee, ...(draft.op === "l402" ? { priceSats: "2000" } : {}) },
        reasons: a.free ? [] : ["above_limit"], context: { limits: { askAboveSats: 0, tokens: { [T7]: { askAbove: "0" }, [T8]: { askAbove: "0" } } } },
        invoiceExpiries: SI_EXPIRY,
        ...(draft.op === "l402" ? { invoice: mint(`l402 ${p.n}`, T0 + Math.ceil((w.now - T0) / HOUR + 1) * HOUR).bolt11 } : {}),
      };
      return p.gate;
    };
    return store().pay({
      draft, gate, rail, again: Boolean(a.again),
      ...(a.whole ? { unheld, unheldParts: () => became } : {}),
      ...(a.retryOf !== undefined && known.length ? { retryOf: known.at(-1 - (a.retryOf % known.length)) } : {}),
      ...(a.id !== undefined ? { transferId: CALLER_IDS[a.id] } : {}),
      describe: () => ({ limits: { askAboveSats: 0, tokens: { [T7]: { askAbove: "0" }, [T8]: { askAbove: "0" } } } }),
    });
  });
  const NET = {
    lands: ["flight", (t) => { if (w.now < (t.expiresAt ?? Infinity)) pay(t); else t.status = "swap"; }],
    landsPending: ["flight", (t) => { t.status = t.id ? "dead" : "pending"; }],
    dies: ["flight", (t) => { t.status = t.id ? "dead" : "cancelled"; }],
    ssp: ["swap", (t) => { t.status = "failed"; if (w.now < t.expiresAt) pay(t); }],
    fails: ["swap", (t) => { t.status = "failed"; }],
    late: ["failed", (t) => { if (canPay(t)) pay(t); }],
    returns: ["failed", (t) => { t.status = "dead"; }],
    final: ["pending", (t) => pay(t)],
    cancels: ["pending", (t) => { t.status = "cancelled"; }],
  };
  // A token transaction is valid for three minutes; after that a request can't land.
  const age = () => {
    for (const t of atts) if (t.status === "flight" && t.op !== "l1_withdraw" && t.tx && w.now - t.at > 3 * MIN) t.status = "cancelled";
  };

  w.act = async (a) => {
    let p;
    if (a.t === "pay") p = await doPay(a);
    else if (["yes", "no", "forget"].includes(a.t)) {
      if (!seen.length) return "nothing asked";
      const id = (a.t === "forget" ? known : seen).at(-1 - (a.back % (a.t === "forget" ? known : seen).length));
      p = await start(a.t, a, () => store()[{ yes: "approve", no: "decline", forget: "forget" }[a.t]](id, { userSaid: a.t }));
      p.of = id;
    } else if (a.t === "go") {
      p = procs.find((x) => running(x) && x.resume.length && !x.waiting);
      if (!p) return "nothing stopped";
      await slice(p, a.stop ?? null);
    } else if (a.t === "tick") {
      w.now += a.ms;
      age();
      return `now T0+${Math.round((w.now - T0) / MIN * 10) / 10}min`;
    } else if (a.t === "net") {
      const [from, change] = NET[a.event];
      const t = atts.find((x) => x.status === from);
      if (!t) return "nothing there";
      change(t);
      return `${t.key} ${t.status}`;
    }
    const at = p.dead ? `killed at ${p.diedAt}` : p.done ? null : p.waiting ? "waits for the lock" : `stopped at ${p.stoppedAt}`;
    return `#${p.n}${p.of ? ` ${p.of}` : ""} ${at ?? (p.err ? `${p.err.code}${p.err.holdId ? ` ${p.err.holdId}` : ""}` : p.kind === "pay" ? `paid${p.result.alreadySent ? " already" : ""} ${p.result.holdId ?? "(no hold)"}` : p.result.state)}`;
  };

  // Afterwards: everything running ends, the network settles, and a patient
  // user who repeats the call and says yes must get a payment or a reason.
  w.settle = async (pays) => {
    for (let p; (p = procs.find((x) => running(x) && x.resume.length && !x.waiting));) await slice(p, null);
    must(!procs.some(running), "stuck", "a call never ended");
    const quiet = () => {
      for (const t of atts) {
        if (t.status === "flight" || t.status === "pending") t.status = t.id ? "dead" : "cancelled";
        else if (t.status === "swap" || t.status === "failed") t.status = "dead";
      }
    };
    const OVER = ["INVOICE_EXPIRED", "PAYMENT_ALREADY_SETTLED", "TRANSFER_ID_CONFLICT"];
    for (const last of [false, true]) {
      for (const pay of pays) {
        let end = null;
        const said = [];
        const a = { t: "pay", pay: pay.pay, wallet: pay.wallet };
        for (let i = 0; i < 10 && !end; i++) {
          quiet();
          const p = await doPay(a);
          said.push(p.err?.code ?? "paid");
          if (!p.err || OVER.includes(p.err.code)) end = p;
          else if (p.err.code === "BAD_INPUT" && a.pay === "invMixed") end = p; // sats and tokens can't be asked about together
          else if (p.err.code === "APPROVAL_REQUIRED") await start("yes", {}, () => store().approve(p.err.holdId, { userSaid: "yes" }));
          else if (p.err.code === "AMOUNT_MISMATCH") a.other = !a.other;
          else if (i > 5 && /forget/i.test(`${p.err.message} ${p.err.nextStep}`)) await start("forget", {}, () => store().forget(p.err.holdId, { userSaid: "forget it" }));
          else await w.act({ t: "tick", ms: 11 * MIN });
        }
        // Another call's doubtful invoice is a reason too, while its yes is being waited for.
        if (last) must(end || said.at(-1) === "PAYMENT_COMMITTED" && pays.length > 1, "stuck", `${pay.pay} never ends: ${said.join(", ")}`);
      }
    }
  };
  w.violation = () => broken;
  return w;
}

// --- Generating, running, shrinking ---

// mulberry32
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r = { chance: (p) => next() < p, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
  return r;
}

const HOW = ["ok", "ok", "lost", "lost", "flight", "flight", "never", "low", "dead", "deadLost", "part", "part", "slow", "failed", "back"];
const LOOKS = ["", "", "", "blind", "throw", "odd"];
const TICKS = [1000, MIN, MIN, 2 * MIN + 1, 5 * MIN, 11 * MIN, 11 * MIN, 11 * MIN, 19.75 * MIN, 23 * MIN, 61 * MIN, 61 * MIN, 25 * HOUR, 3 * DAY, 31 * DAY];

function generate(seed) {
  const r = rng(seed);
  const flags = { ...(r.chance(0.15) ? { dedup: false } : {}), ...(r.chance(0.15) ? { blindPids: true } : {}), ...(r.chance(0.05) ? { brokenLock: true } : {}) };
  const group = r.pick(GROUPS);
  const wallets = r.chance(0.2);
  const callerIds = r.chance(0.1);
  const alwaysAsk = r.chance(0.7);
  const interrupt = (a, points) => {
    if (r.chance(0.2)) a.crash = 1 + r.int(points);
    if (r.chance(0.2)) a.stop = 1 + r.int(points);
    if (r.chance(0.04)) a.fail = 1 + r.int(5);
    return a;
  };
  const pay = () => {
    const a = { t: "pay", pay: r.pick(group) };
    if (r.chance(0.75)) a.net = Array.from({ length: 1 + r.int(3) }, () => r.pick(HOW));
    if (r.chance(0.25)) a.look = Array.from({ length: 1 + r.int(2) }, () => r.pick(LOOKS));
    if (!alwaysAsk && r.chance(0.5)) a.free = true;
    if (wallets && r.chance(0.4)) a.wallet = "B";
    if (callerIds && MENU[a.pay](a).legs.length === 1 && !["token", "withdraw"].includes(a.pay) && r.chance(0.6)) a.id = r.int(2);
    if (r.chance(0.15)) a.again = true;
    if (r.chance(0.08)) a.retryOf = r.int(3);
    if (r.chance(0.12)) a.other = true;
    if (r.chance(0.06)) a.dear = true;
    if (r.chance(0.04)) a.refuse = true;
    if (r.chance(0.04)) a.budget = true;
    if (a.free && a.pay.startsWith("inv") && a.pay !== "invMixed" && MENU[a.pay](a).legs.length > 1 && r.chance(0.7)) a.whole = true;
    return a.whole ? a : interrupt(a, 40); // killed while it pays, it leaves nothing behind, by design
  };
  const actions = [];
  for (let n = 6 + r.int(14); n > 0; n--) {
    const x = r.int(100);
    if (x < 42) actions.push(pay());
    else if (x < 66) actions.push(interrupt({ t: "yes", back: r.chance(0.8) ? 0 : r.int(3) }, 5));
    else if (x < 68) actions.push(interrupt({ t: "no", back: r.int(2) }, 5));
    else if (x < 72) actions.push(interrupt({ t: "forget", back: r.int(3) }, 5));
    else if (x < 80) actions.push({ t: "go", ...(r.chance(0.6) ? { stop: 1 + r.int(15) } : {}) });
    else if (x < 91) actions.push({ t: "tick", ms: r.pick(TICKS) });
    else actions.push({ t: "net", event: r.pick(["lands", "lands", "landsPending", "dies", "ssp", "fails", "late", "returns", "final", "cancels"]) });
  }
  return { flags, actions };
}

/** Runs one sequence. Returns { violation, log, received }. */
async function replay(flags, actions) {
  const w = createWorld(flags);
  S.world = w;
  const log = [];
  try {
    for (const a of actions) {
      log.push(json(a));
      log[log.length - 1] += `  -> ${await w.act(a)}`;
    }
    const pays = new Map(actions.filter((a) => a.t === "pay").map((a) => [`${a.pay} ${a.wallet}`, a]));
    log.push("(everything settles)");
    await w.settle([...pays.values()]);
  } catch (e) {
    if (!(e instanceof Violation)) throw e;
    return { violation: e, log, received: w.received.length };
  } finally {
    S.world = null;
  }
  return { violation: null, log, received: w.received.length };
}

/** The shortest sequence found that breaks the same rule in the same way: fewer actions, then plainer ones. */
async function shrink(flags, actions, kind) {
  const breaks = async (f, list) => (await replay(f, list)).violation?.kind === kind;
  let best = actions;
  for (let changed = true; changed;) {
    changed = false;
    for (let size = Math.ceil(best.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
      for (let i = 0; i < best.length;) {
        const shorter = best.toSpliced(i, size);
        if (await breaks(flags, shorter)) [best, changed] = [shorter, true];
        else i += size;
      }
    }
    for (let i = 0; i < best.length; i++) {
      for (const k of Object.keys(best[i]).filter((x) => !["t", "pay", "back", "ms", "event"].includes(x))) {
        const { [k]: _, ...plainer } = best[i];
        const list = best.with(i, plainer);
        if (await breaks(flags, list)) [best, changed] = [list, true];
      }
    }
    for (const k of Object.keys(flags)) {
      const { [k]: _, ...fewer } = flags;
      if (await breaks(fewer, best)) [flags, changed] = [fewer, true];
    }
  }
  return { flags, actions: best };
}

const RUNS = Number(process.env.SPARK_TEST_HOLDS_RUNS ?? 2000);
const SEED = Number(process.env.SPARK_TEST_HOLDS_SEED ?? 1);

async function explore(seed, runs, { all = false } = {}) {
  const found = new Map();
  for (let s = seed; s < seed + runs; s++) {
    const { flags, actions } = generate(s);
    const { violation } = await replay(flags, actions);
    if (!violation || found.has(violation.kind)) continue;
    const small = await shrink(flags, actions, violation.kind);
    const again = await replay(small.flags, small.actions);
    found.set(violation.kind, `seed ${s}: ${again.violation.message}\n  world ${json(small.flags)}\n  ${again.log.join("\n  ")}`);
    if (!all) break;
  }
  return [...found.values()];
}

// Sequences this model found, shortened. Each broke a rule when it was added.
const pay = (what, more) => ({ t: "pay", pay: what, ...more });
const YES = { t: "yes", back: 0 };
const GO = { t: "go" };
const tick = (ms) => ({ t: "tick", ms });
// From another container, where every sender looks dead.
const FOUND_ELSEWHERE = {
  "the budget stays charged when another process took the send over": [pay("ln"), YES, pay("ln", { fail: 2 }), pay("ln", { net: ["low"], stop: 6 }), tick(5 * MIN), pay("ln")],
};
// Under a lock taken over while its holder was stalled: a late yes writes over what was paid since.
const FOUND_BROKEN_LOCK = {
  "one purchase, two invoices: the shared id stops the second": [pay("l402"), { ...YES, stop: 2 }, YES, pay("l402")],
  "a caller's own id, not repeated by the next call": [pay("transfer"), { ...YES, stop: 2 }, YES, pay("transfer", { id: 1 })],
};
const FOUND = {
  "a resend the budget refuses leaves the try before it as the last": [pay("l402"), YES, pay("l402", { net: ["flight", "failed", "flight"] }), tick(2 * MIN + 1), pay("l402", { budget: true }), pay("l402")],
  "a part another call replaced and paid is not sent by the first call": [pay("inv01"), YES, pay("inv01", { stop: 9 }), pay("inv12"), YES, pay("inv12"), GO],
  "a part another process sent meanwhile is not sent again": [pay("inv01"), YES, pay("inv01", { stop: 13 }), pay("inv01"), GO],
  "forgetting a call stops the parts it hasn't sent": [pay("inv01"), YES, pay("inv01", { stop: 9 }), tick(11 * MIN), { t: "forget", back: 0 }, GO],
  "a late failure doesn't reopen a forgotten hold": [pay("token"), YES, pay("token", { net: ["low"], stop: 13 }), tick(11 * MIN), { t: "forget", back: 0 }, GO],
  "the paid part of a declined batch is not paid again unmentioned": [pay("tokens"), YES, pay("tokens", { net: ["ok", "low"] }), { t: "no", back: 0 }, tick(11 * MIN), pay("tokens"), YES, pay("tokens")],
  "a transaction found by two holds still ends as paid": [pay("token"), YES, pay("token", { net: ["never"] }), tick(11 * MIN), pay("token"), YES, pay("token", { net: ["part"] }), tick(3 * MIN), pay("token"), { t: "net", event: "final" }, pay("token")],
  "one transaction proves one hold": [pay("withdraw"), YES, pay("withdraw", { net: ["never"] }), tick(11 * MIN), pay("withdraw"), YES, pay("withdraw", { net: ["lost"] }), tick(3 * MIN), pay("withdraw")],
  "another hold's cancelled transaction proves nothing": [pay("withdraw"), YES, pay("withdraw", { net: ["flight"] }), tick(11 * MIN), pay("withdraw"), YES, pay("withdraw", { net: ["deadLost"] }), tick(3 * MIN), pay("withdraw")],
  "an invoice another wallet paid is not paid again unasked": [pay("ln", { free: true }), pay("ln", { free: true, wallet: "B" }), tick(3 * MIN), pay("ln", { free: true, wallet: "B" })],
  "a question replaced by another still tells of the earlier payment": [pay("withdraw"), YES, pay("withdraw"), pay("withdraw", { again: true }), pay("withdraw", { other: true }), YES, pay("withdraw")],
  "an open question doesn't pay an invoice proven paid since": [pay("inv01", { net: ["ok", "low"], free: true, stop: 7 }), pay("inv01"), GO, YES, pay("inv01")],
  "a batch in doubt offers a way out": [pay("tokens"), YES, pay("tokens", { crash: 12 })],
  "a batch part another process is sending is not sent by this one too": [pay("tokens"), YES, pay("tokens", { stop: 17 }), pay("tokens", { stop: 11 })],
  "a yes from before the same thing was paid doesn't pay it again": [pay("token"), YES, pay("token", { stop: 6 }), tick(3 * DAY), pay("token", { net: ["flight"], free: true })],
  "two identical transactions may have been swapped": [pay("withdraw"), YES, pay("withdraw", { net: ["flight", "ok"], stop: 6 }), pay("withdraw"), tick(61 * MIN), pay("withdraw", { net: ["lost", "part", "lost"], free: true })],
  "a fresh invoice for a purchase not sent yet pays once": [pay("l402"), YES, pay("l402", { net: ["low"] }), pay("l402")],
  "expiry is checked again after waiting for the lock": [pay("lnShort"), YES, { ...YES, stop: 1 }, pay("lnShort"), tick(19.75 * MIN), GO],
  "a yes is checked again before each part": [pay("inv01"), YES, pay("inv01", { stop: 8 }), tick(61 * MIN), GO],
  "no swap, asked before the invoice expired, proves nothing after": [pay("ln"), YES, pay("ln", { net: ["never"] }), { ...YES, stop: 2 }, pay("ln"), tick(3 * DAY), GO],
  "a paid invoice's expiry doesn't end the yes for the rest": [pay("inv31"), YES, pay("inv31", { net: ["ok", "low"] }), tick(23 * MIN), pay("inv31"), YES, pay("inv31")],
  "nor the retry of the one in doubt": [pay("inv34"), YES, pay("inv34", { net: ["ok", "never"] }), tick(23 * MIN), pay("inv34")],
  "an invoice paid elsewhere doesn't keep the one in doubt from being finished": [pay("inv51", { free: true, whole: true, net: ["ok", "never"] }), tick(3 * MIN), pay("inv51", { free: true })],
  "nor does an expired one that was never sent": [pay("inv34", { free: true, whole: true, net: ["dead", "never"] }), tick(23 * MIN), pay("inv34"), YES, pay("inv34")],
  "nor one that is in doubt as well": [pay("inv34", { free: true, whole: true, net: ["never", "never"] }), tick(23 * MIN), pay("inv34"), YES, pay("inv34")],
  "a hold closed today is kept for 30 days": [pay("transfer"), YES, pay("transfer", { net: ["flight"] }), pay("transfer", { stop: 3 }), tick(31 * DAY), GO],
};

describe("payment holds: random sequences against the design's invariants", () => {
  it("the same seed gives the same run", async () => {
    for (let s = 1; s <= 20; s++) {
      const { flags, actions } = generate(s);
      expect(await replay(flags, actions)).toEqual(await replay(flags, actions));
    }
  });

  const pins = [...Object.entries(FOUND).map((x) => [{}, ...x]), ...Object.entries(FOUND_ELSEWHERE).map((x) => [{ blindPids: true }, ...x]), ...Object.entries(FOUND_BROKEN_LOCK).map((x) => [{ brokenLock: true }, ...x])];
  for (const [flags, name, actions] of pins) {
    it(name, async () => {
      const { violation, log } = await replay(flags, actions);
      expect(violation, `\n${violation?.message}\n  ${log.join("\n  ")}\n`).toBe(null);
    });
  }

  it(`${RUNS} sequences from seed ${SEED}`, { timeout: 60_000 + RUNS * 50 }, async () => {
    const found = await explore(SEED, RUNS, { all: true });
    expect(found.length, `\n${found.join("\n\n")}\n`).toBe(0);
  });
});
