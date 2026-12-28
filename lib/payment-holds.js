// Holds: one question to the user plus the payment it allows, kept on disk so
// that a yes pays at most once and a payment that may have gone out is found
// again by the next call, in this process or another.
//
// One JSON file per hold in ~/.spark/approvals/ (mode 0600). A call finds its
// hold by content (sameKeys, lib/payment-intent.js), so there is no code to
// pass around: the same call again continues where the last one stopped.
//
// A hold has parts: what settles by itself (one transfer, one Lightning
// payment, one withdrawal, one token transaction). Part states:
//   pending     waiting for the user
//   approved    a yes, and nothing in doubt
//   unsettled   a send began and its result isn't proven
//   returning   Lightning failed; the sats are on their way back
//   sent        proven paid; never overwritten
//   closed      over; hold.why: declined, expired, superseded, forgotten
// The hold shows the first of unsettled, returning, pending, approved,
// closed, sent that any part has.
//
// Order of a call (pay): compute the keys; collect every hold that shares one
// and those they name in `earlier`; CHECK each doubtful one (looking never
// sends); only then let the newest open hold decide; only then run the
// caller's gate (refusals, quote, rules); then ask, or send.
//
// What stops a second payment:
//   - with a transfer id (sats transfers, sats Spark invoices, Lightning):
//     the id. It is derived from hold, part and n, so two processes use the
//     same one, and the operators commit an id at most once;
//   - without one (tokens, withdrawals), or with a caller's own, which the
//     next call may not repeat: <hold>.<part>.<n>.claim, created exclusively
//     BEFORE the hold is written.
// n goes up only on proof that the earlier try is dead. A cancelled
// transaction is proof only if no other try in doubt could be its owner.
//
// Everything in the directory changes under one lock, never held across a
// network call. Decisions are made without it and re-checked under it: if any
// hold they rest on has changed, the call starts over.
//
// No SDK here. The caller passes a `rail` that reads and sends (see pay).
// Chat mode only so far: a hold whose approver is "phone" is never answered,
// checked or sent here.
import { readFile, readdir, unlink } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { atomicWriteFile } from "./atomic-file.js";
import { withFileLock } from "./file-lock.js";
import { annotateError, hasAgentCode, storageError } from "./agent-errors.js";
import { decodeInvoiceSats, invoicePaymentHash, invoiceSecondsRemaining } from "./bolt11.js";
import { buildIntent, canonicalJson, checkedPayee, cleanText, describeIntent, intentBytes, sameKeyBytes, satsText } from "./payment-intent.js";
import { PaymentCommittedError, classifySdkError, preSendCode, provesNothingSent, sendOutcomeOf } from "./payment-outcome.js";

export const DEFAULT_APPROVALS_DIR = join(homedir(), ".spark", "approvals");
export const approvalsDir = () => process.env.SPARK_APPROVALS_PATH || DEFAULT_APPROVALS_DIR;

const VERSION = 1;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PENDING_MS = DAY;
const APPROVED_MS = HOUR;
const DECLINED_BLOCKS_MS = 10 * MIN;
const DECLINED_REVIVES_MS = DAY;
const REPEAT_MS = DAY; // how long a repeat gets the stored result in the ordinary case
const L402_AGAIN_MS = 5 * MIN;
const SENDER_MS = 2 * MIN; // a request of a sender that just died may still land
const PID_MS = HOUR; // no send takes this long: by then the pid may be another program's
const GIVE_UP_MS = 10 * MIN; // when the user is asked whether to send it again
const PRUNE_MS = 30 * DAY;
const MIN_INVOICE_MS = 30_000;
const MAX_OPEN = 100;
const MAX_ROUNDS = 12;

const HOLD_FILE = /^(h_[0-9a-f]{16})\.json$/;
const CLAIM_FILE = /^h_[0-9a-f]{16}\.\d+\.\d+\.claim$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOWN = ["unsettled", "returning", "pending", "approved", "closed", "sent"];
const RESTART = Symbol("restart");
const BORROWED = "This payment's id was already in use before I tried it, so another wallet or program of yours may have paid this. Pay it now?";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const copy = (v) => JSON.parse(JSON.stringify(v));
const mixed = (intent) => new Set(intent.legs.map((l) => l.asset === "sats")).size > 1;
const has = (hold, ...states) => hold.parts.some((p) => states.includes(p.state));
const stateOf = (hold) => SHOWN.find((s) => has(hold, s));
const onLightning = (op) => op === "lightning_pay" || op === "l402";
const forgotten = (hold) => hold.why === "forgotten" && stateOf(hold) === "closed";
const lastSent = (hold) => Math.max(0, ...hold.parts.map((p) => p.sentAt ?? 0));
const inList = (legs) => legs.map((i) => i + 1).sort((a, b) => a - b).join(", ");
// Over, but its id was in use before this hold: "not sent" is Spark's answer
// to this wallet, and another one may have paid under that id.
const borrowed = (hold) => stateOf(hold) === "closed" && hold.parts.some((p) => p.state === "closed" && p.idReused);
// What the next question has to mention. Not the paid part of a call: only a
// list of invoices has parts, and a paid invoice is refused by itself.
const mustTell = (hold) => has(hold, "unsettled", "returning") || forgotten(hold) || borrowed(hold);
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * A hold as the agent and the CLI show it: where it stands and what it pays,
 * without the bookkeeping. `addresses`: each leg's Spark address.
 */
export function summarizeHold(hold, addresses = []) {
  return {
    holdId: hold.id, state: hold.state, why: hold.why, op: hold.intent.op,
    payment: describeIntent(hold.intent, { addresses }).question,
    reasons: [...hold.reasons], notes: [...hold.notes], claims: { ...hold.claims },
    createdAt: hold.createdAt, expiresAt: hold.expiresAt, approvedUntil: hold.approvedUntil, sentAt: lastSent(hold) || null,
    parts: hold.parts.map((p) => ({ legs: [...p.legs], state: p.state, transferId: p.transferId, result: p.result ?? null })),
  };
}

/** SHA-256 hex of the intent: what an approver answers. */
export const intentHash = (intent) => sha(intentBytes(intent));
/** SHA-256 hex, one per key: how a repeated call finds its hold. Takes a draft. */
export const sameKeys = (intent) => sameKeyBytes(intent).map(sha);

// sameKeyBytes gives one key per invoice, in leg order, then one for all the
// legs without an invoice.
function legKeys(intent, keys) {
  let i = 0;
  return intent.legs.map((l) => (l.invoice !== undefined ? keys[i++] : keys.at(-1)));
}

// Everything the user agreed to except the ceilings, whatever the leg order.
const shape = ({ max: _max, ...intent }) => canonicalJson({ ...intent, legs: intent.legs.map(canonicalJson).sort() });

// The gate's addresses are in the call's leg order; a hold's question goes by the hold's.
function inOrder(context, from, to) {
  if (!context?.addresses) return context;
  const left = from.map((l, i) => [canonicalJson(l), context.addresses[i]]);
  const next = (key) => {
    const at = left.findIndex(([k]) => k === key);
    return at < 0 ? undefined : left.splice(at, 1)[0][1];
  };
  return { ...context, addresses: to.map((l) => next(canonicalJson(l))) };
}

const began = (part) => part.sender?.at ?? 0;
// A sats send whose error named no transfer id can't be looked up or repeated
// under it, so it counts as one without.
const usesId = (intent, part) => intent.op !== "l1_withdraw" && intent.legs[part.legs[0]].asset === "sats" && !(part.state === "unsettled" && !part.transferId);

// What the SDK sends as one: a sats leg is a transfer; the tokens of a
// fulfillInvoice go in one transaction per token, a token batch in one for
// them all. In leg order.
function buildParts(intent, state) {
  const groups = new Map();
  intent.legs.forEach((l, i) => {
    const key = l.asset === "sats" ? i : intent.op === "token_transfer" ? "tokens" : l.asset;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  });
  return [...groups.values()].map((legs) => {
    const leg = intent.legs[legs[0]];
    return {
      legs, state, n: 1, transferId: null, idReused: false,
      amount: legs.length === 1 ? leg.amount ?? null : null, // null: a token batch (see its legs), or L402 before its invoice
      sender: null,
      ...(intent.op === "lightning_pay" ? { paymentHash: leg.to.id, invoiceExpiresAt: intent.rail.expiresAt } : {}),
    };
  });
}

// UUIDv7 layout, as the SDK's own ids. Anyone holding the hold can work it out
// again. Never from the invoice: an L402 purchase gets a fresh one each time,
// and the shared id is what stops two processes from each paying their own.
function derivedId(hold, index) {
  const time = Math.max(0, Math.floor(hold.createdAt)).toString(16).padStart(12, "0").slice(-12);
  const h = sha(`sparkbtcbot/transfer-id/v1\n${hold.id}\n${index}\n${hold.parts[index].n}`);
  const variant = ((parseInt(h[3], 16) & 3) | 8).toString(16);
  return `${time.slice(0, 8)}-${time.slice(8)}-7${h.slice(0, 3)}-${variant}${h.slice(4, 7)}-${h.slice(7, 19)}`;
}

// The try is dead. If the yes is over too, it ends today: that date decides
// how long the hold is kept.
const nextTry = (hold, part, now) => {
  if (!(hold.approvedUntil > now)) hold.approvedUntil = now;
  if (part.transferId) part.deadIds = [...(part.deadIds ?? []), part.transferId];
  Object.assign(part, { state: "approved", n: part.n + 1, transferId: null, idReused: false, sender: null });
  for (const k of ["sendId", "baseline", "found", "charge", "recorded", "neverSent"]) delete part[k];
};

// Closes what hasn't been sent and isn't in doubt.
function close(hold, why, at, states = ["pending", "approved"]) {
  for (const p of hold.parts) if (states.includes(p.state)) p.state = "closed";
  Object.assign(hold, { why, closedAt: at });
}

// What time alone has done to a hold. Applied on every read.
function settleTime(hold, now) {
  if (has(hold, "pending") && hold.expiresAt <= now) {
    if (hold.parts.every((p) => ["pending", "closed"].includes(p.state))) close(hold, "expired", hold.expiresAt);
    else for (const p of hold.parts) if (p.state === "pending") p.state = "approved"; // the rest of a part-paid hold: its yes is over
  }
  if (has(hold, "approved") && !(hold.approvedUntil > now) && !has(hold, "sent", "unsettled", "returning")) {
    close(hold, "expired", hold.approvedUntil ?? hold.createdAt);
  }
  hold.state = stateOf(hold);
  return hold;
}

// What the caller says about a payment: other people's words, kept short. A
// URL's query string can carry keys, so it never reaches the file.
const cleanClaims = (claims) => Object.fromEntries(Object.entries(claims ?? {})
  .map(([k, v]) => [k, Number.isSafeInteger(v) ? v : cleanText(k === "serviceUrl" ? String(v).split(/[?#]/)[0] : v)])
  .filter(([, v]) => v !== ""));

const RESULT_KEYS = ["transferId", "txId", "preimage", "feeSats", "sendId"];
function cleanResult(result, op) {
  const out = {};
  for (const k of RESULT_KEYS) if (result?.[k] !== undefined && result[k] !== null) out[k] = String(result[k]);
  // With the pass in l402-holds.js, a preimage is the thing that was bought.
  if (op === "l402") delete out.preimage;
  return out;
}

// Tokens and withdrawals: could another try own what was found for this one?
// One in doubt (or forgotten in doubt), or one settled since this one began:
// history shows only what was paid to whom, so the two may have been swapped.
const payees = (intent, part) => canonicalJson(part.legs.map((i) => canonicalJson({ ...intent.legs[i], invoice: "" })).sort());
const hasRival = (all, hold, index) => all.some((g) => g.intent.payer === hold.intent.payer && g.intent.network === hold.intent.network &&
  g.parts.some((p, i) => !(g.id === hold.id && i === index) && !usesId(g.intent, p) && (p.state === "unsettled" || (p.state === "closed" && p.sender) || (p.state === "sent" && p.sentAt >= began(hold.parts[index]))) &&
    payees(g.intent, p) === payees(hold.intent, hold.parts[index])));

// The ids a look found for a payment that isn't finished: a withdrawal has two.
// { exit } is a withdrawal that may be another payment's: it claims nothing.
const foundIds = (found) => [found].flat().filter((x) => typeof x === "string");
const idsOfOthers = (all, hold, index) => all.flatMap((h) => h.parts.filter((_, i) => h.id !== hold.id || i !== index)
  .flatMap((p) => [p.result?.transferId, p.result?.txId, ...foundIds(p.found)])).filter(Boolean);

// Is what was found THIS payment? true, false (it is another one), or null
// (it says nothing).
function isThisPayment(hold, part, { proof, result } = {}, sparkReceiver) {
  const same = (receiver) => String(proof?.receiver).toLowerCase() === receiver && String(proof?.amount) === part.amount;
  if (onLightning(hold.intent.op)) {
    if (typeof result?.preimage === "string" && /^[0-9a-f]{64}$/i.test(result.preimage) &&
        sha(Buffer.from(result.preimage, "hex")) === part.paymentHash) return true;
    if (proof?.paymentHash !== undefined) return String(proof.paymentHash).toLowerCase() === part.paymentHash;
    // A Lightning payment's own transfer goes to the payment service and
    // proves nothing. One to the invoice's embedded Spark address does.
    return typeof sparkReceiver === "string" && same(sparkReceiver.toLowerCase()) ? true : null;
  }
  if (proof?.receiver === undefined || proof?.amount === undefined) return null;
  return same(hold.intent.legs[part.legs[0]].to.id);
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== "ESRCH";
  }
};
const sendingHere = new Set(); // tokens of the sends this process is in
function defaultIsAlive({ pid, host, token, at }, now) {
  if (host !== hostname()) return false; // can't tell; the two minutes below still apply
  return pid === process.pid ? sendingHere.has(token) : now - at < PID_MS && pidAlive(pid);
}

// --- Errors ---

const fail = (code, message, fields) => annotateError(new Error(message), code, fields);
const sats = (n) => satsText(n);

function committed(hold, message, nextStep, fields = {}) {
  const part = hold.parts.find((p) => p.state === "unsettled") ?? hold.parts[0];
  const e = new PaymentCommittedError(message, {
    op: hold.intent.op, transferId: part.transferId ?? undefined, sendId: part.sendId, invoiceHash: part.paymentHash,
    cause: fields.cause, nextStep,
  });
  e.holdId = hold.id;
  return e;
}
const AGAIN_LATER = "Don't pay this any other way. Make the same call again in a few minutes: it looks first, and never pays twice.";
const inDoubt = (hold, cause) => committed(hold,
  `This may have gone through, and that isn't proven yet (hold ${hold.id})${cause ? `: ${String(cause?.message ?? cause).slice(0, 200)}` : "."}`,
  AGAIN_LATER, { cause });
const returning = (hold) => fail("PAYMENT_RETURNING",
  `The Lightning payment of hold ${hold.id} failed. Its sats are on their way back, which can take days.`,
  { holdId: hold.id, invoiceHash: hold.parts[0].paymentHash });
const idConflict = (hold, transferId, cause) => annotateError(
  new Error(`Transfer id ${transferId} already belongs to another payment; nothing new was sent (hold ${hold.id}).`, cause ? { cause } : undefined),
  "TRANSFER_ID_CONFLICT", { holdId: hold.id, transferId });

// An error from a call that had already paid part of its list. Its own words
// are about the part that failed.
function afterPaying(err, paid) {
  if (!hasAgentCode(err)) return err;
  const which = `Number ${inList(paid.flatMap((p) => p.legs))} of this call's list was paid`;
  const rest = (text) => text.replace(/Nothing (?:was sent|moved)(?: by this call)?(?:\.\s*|: )/g, "").trim();
  const lost = err.holdSaved === false;
  const next = lost ? ", but that couldn't be saved: don't repeat this call. Tell the user, and pay only the others, in a call of their own."
    : `: tell the user, and don't pay it again.${["APPROVAL_REQUIRED", "APPROVAL_DECLINED", "PAYMENT_ALREADY_SETTLED"].includes(err.code) ? "" : " The same call again sends only the rest."}`;
  err.message = `${which}. Then: ${rest(err.message)}`;
  return annotateError(err, err.code, { paidParts: paid, nextStep: `${which}${next} ${rest(err.nextStep)}`, retryable: lost && err.retryable === "yes" ? "check-first" : undefined });
}

// A retry stopped before it was sent, by the budget or a limit set since: the
// earlier try may still have gone through.
const notResent = (hold, why) => {
  const e = committed(hold,
    `An earlier try at this payment may have gone through (hold ${hold.id}). It wasn't sent again: ${why.message}`,
    why.resendStep ?? `Don't pay this any other way. Tell the user what stopped it. The same call again still looks whether the earlier try went through, and sends it only once nothing stops it. If the user gives up on it, that is \`forget ${hold.id}\`.`,
    { cause: why });
  if (why.rule !== undefined) e.rule = why.rule;
  return e;
};

function mustApprove(hold, { question, untrusted }) {
  return fail("APPROVAL_REQUIRED", `This payment needs the user's yes. ${question}`, {
    holdId: hold.id, earlier: [...hold.earlier], reasons: [...hold.reasons], expiresAt: hold.expiresAt, question, untrusted,
  });
}

/**
 * The hold store and the payment state machine.
 * @param {{
 *   dir?: string,
 *   clock?: () => number,
 *   transferIds?: { idForInvoice: Function, forget: Function, peek?: Function } | null,
 *   isAlive?: (sender: { pid: number, host: string, token: string, at: number }, now: number) => boolean,
 *   io?: { write?: typeof atomicWriteFile, remove?: (path: string) => Promise<void> },
 * }} [options] `transferIds`: createTransferIdStore(), which gives a Lightning
 *   invoice its one id. Without it (SPARK_LN_DEDUP=off) the id comes from the
 *   hold alone. `isAlive` and `io` are for tests.
 */
export function createPaymentHolds({ dir = approvalsDir(), clock = Date.now, transferIds = null, isAlive = defaultIsAlive, io = {} } = {}) {
  if (typeof clock !== "function" || !Number.isFinite(clock())) {
    throw fail("BAD_INPUT", "payment-holds: clock must be a function returning a finite ms timestamp (like Date.now)", { field: "clock" });
  }
  const write = io.write ?? atomicWriteFile;
  const remove = io.remove ?? unlink;
  const pathOf = (id) => join(dir, `${id}.json`);
  const claimPath = (hold, index) => join(dir, `${hold.id}.${index}.${hold.parts[index].n}.claim`);
  const txsPath = join(dir, "sent-without-hold.json");
  const knownPath = join(dir, "known-recipients.json");
  const locked = (fn) => withFileLock(join(dir, "holds"), { what: "The payment holds", nothingDone: "nothing was changed" }, fn);

  // --- Reading and writing ---

  const unreadable = (path, cause) => storageError(cause,
    `The payment hold ${path} can't be read (${cause?.message ?? cause}); nothing is sent while it may record a payment.`, { code: "APPROVALS_UNREADABLE" });

  async function readJson(path) {
    let raw;
    try {
      raw = await readFile(path, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return null; // pruned since the listing
      throw unreadable(path, err);
    }
    try {
      return JSON.parse(raw);
    } catch (err) {
      throw unreadable(path, err);
    }
  }

  function isHold(hold, id) {
    return hold?.v === VERSION && hold.id === id && ["chat", "phone"].includes(hold.approver) && Number.isFinite(hold.createdAt) &&
      Array.isArray(hold.earlier) && Array.isArray(hold.reasons) && Array.isArray(hold.notes) && Array.isArray(hold.parts) && hold.parts.length > 0 &&
      hold.parts.every((p) => SHOWN.includes(p?.state) && Number.isSafeInteger(p.n) && Array.isArray(p.legs) && p.legs.length > 0) &&
      hold.intentHash === intentHash(hold.intent) && canonicalJson(hold.sameKeys) === canonicalJson(sameKeys(hold.intent));
  }

  // Every hold, newest first, as it stands now.
  async function readAll() {
    let names;
    try {
      names = await readdir(dir);
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      throw unreadable(dir, err);
    }
    const claims = new Set(names.filter((n) => CLAIM_FILE.test(n)));
    const now = clock();
    const holds = [];
    for (const name of names) {
      const id = HOLD_FILE.exec(name)?.[1];
      if (!id) continue;
      const hold = await readJson(join(dir, name));
      if (hold === null) continue;
      let why = "it is not a hold this version reads";
      let ok = false;
      try {
        ok = isHold(hold, id);
      } catch (err) {
        why = err; // an intent that can't be hashed
      }
      if (!ok) throw unreadable(join(dir, name), why);
      for (const [i, p] of hold.parts.entries()) {
        // Claimed, and the process died before it could write the hold.
        if (p.state === "approved" && claims.has(`${id}.${i}.${p.n}.claim`)) {
          Object.assign(p, { state: "unsettled" }, await readJson(claimPath(hold, i)));
        }
      }
      holds.push(settleTime(hold, now));
    }
    return holds.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  }

  async function save(hold) {
    hold.state = stateOf(hold);
    if (hold.state === "sent") hold.why = null;
    try {
      await write(pathOf(hold.id), JSON.stringify(hold, null, 2) + "\n", { mode: 0o600 });
    } catch (err) {
      throw storageError(err, `Couldn't write the payment hold ${pathOf(hold.id)}: ${err?.message ?? err}`);
    }
  }

  // Tokens and withdrawals sent with no hold: their transactions, for as long
  // as a hold is kept. They look just like an identical one in doubt.
  const looseTxs = async () => (await readJson(txsPath))?.txs ?? [];
  async function noteTxs(ids) {
    const now = clock();
    const txs = (await looseTxs()).filter((t) => now - t.at < PRUNE_MS);
    await write(txsPath, JSON.stringify({ v: VERSION, txs: [...txs, ...ids.map((id) => ({ id: String(id), at: now }))] }) + "\n", { mode: 0o600 });
  }

  // --- Known recipients: who was paid after a yes to a question about someone
  // new. Kept apart from the holds, which go after 30 days; only who, not what.

  async function readKnown() {
    try {
      const file = await readJson(knownPath);
      if (file === null) return [];
      if (file.v !== VERSION || !Array.isArray(file.recipients)) throw unreadable(knownPath, "it is not a list this version reads");
      return file.recipients.map(({ network, kind, id }) => ({ network, ...checkedPayee(network, { kind, id }) }));
    } catch (err) {
      throw storageError(err, `The list of known recipients ${knownPath} can't be read (${String(err?.cause?.message ?? err?.cause ?? err?.message ?? err).slice(0, 200)}).`, {
        code: "APPROVALS_UNREADABLE",
        nextStep: "Nothing is sent while the user wants to be asked about new recipients and this list can't be read. Tell the user. Delete the file only when they ask in their own message: everyone on it then counts as new again.",
      });
    }
  }
  const samePayee = (a, b) => a.network === b.network && a.kind === b.kind && a.id === b.id;
  const writeKnown = async (recipients) => {
    try {
      await write(knownPath, JSON.stringify({ v: VERSION, recipients }, null, 2) + "\n", { mode: 0o600 });
    } catch (err) {
      throw storageError(err, `Couldn't write ${knownPath}: ${err?.message ?? err}`);
    }
  };
  async function know(payees) {
    const known = await readKnown();
    const fresh = payees.filter((p, i) => !known.some((k) => samePayee(k, p)) && payees.findIndex((q) => samePayee(q, p)) === i);
    if (fresh.length) await writeKnown([...known, ...fresh]);
    return fresh.length > 0;
  }

  async function prune(all, now) {
    let names = null;
    for (const h of all) {
      const over = Math.max(h.closedAt ?? 0, ...h.parts.map((p) => p.sentAt ?? 0));
      if (!["sent", "closed"].includes(h.state) || now - over < PRUNE_MS || invoiceExpiry(h) > now) continue;
      names ??= await readdir(dir).catch(() => []);
      // The hold first: a claim file without a hold means nothing.
      await remove(pathOf(h.id)).catch(() => {});
      for (const n of names) if (n.startsWith(`${h.id}.`) && CLAIM_FILE.test(n)) await remove(join(dir, n)).catch(() => {});
    }
  }

  const invoiceExpiry = (hold) => Math.max(0, ...hold.parts.map((p) => p.invoiceExpiresAt ?? 0));
  // An answer lasts as long as what it is about can be paid: every part still
  // to be sent, or, with some in doubt, any of those (each send looks at its
  // own invoice again). L402 gets a new invoice each time.
  const cutToInvoice = (hold, until) => {
    if (hold.intent.op === "l402") return until;
    const expiries = (...states) => hold.parts.filter((p) => states.includes(p.state)).map((p) => p.invoiceExpiresAt ?? Infinity);
    const doubtful = expiries("unsettled");
    return doubtful.length ? Math.min(until, Math.max(...doubtful)) : Math.min(until, ...expiries("pending", "approved"));
  };

  function newHold(intent, { state, now, all, reasons = [], notes = [], claims = {}, earlier = [], invoiceExpiries = {} }) {
    const hold = {
      v: VERSION, id: `h_${randomBytes(8).toString("hex")}`, sameKeys: sameKeys(intent), intentHash: intentHash(intent), intent,
      reasons, notes, claims: cleanClaims(claims), approver: "chat", ref: null, earlier, state, why: null, doubted: false,
      // Later than every other, whatever the clock does: the newest decides.
      createdAt: Math.max(now, (all[0]?.createdAt ?? 0) + 1), expiresAt: null, approvedUntil: null, approvedAt: null, userSaid: null,
      parts: buildParts(intent, state),
    };
    for (const p of hold.parts) {
      const known = p.legs.map((i) => invoiceExpiries[intent.legs[i].invoice]).filter(Number.isFinite);
      if (known.length) p.invoiceExpiresAt = Math.min(...known);
    }
    if (state === "pending") hold.expiresAt = cutToInvoice(hold, now + PENDING_MS);
    else hold.approvedUntil = cutToInvoice(hold, now + APPROVED_MS);
    return hold;
  }

  // --- Finding ---

  function collect(all, keys, payer, network, retryOf) {
    const own = all.filter((h) => h.sameKeys.some((k) => keys.includes(k)));
    const ids = new Set(own.map((h) => h.id));
    const follow = (queue) => {
      while (queue.length) {
        const h = all.find((x) => x.id === queue[0]);
        queue.shift();
        if (!h || ids.has(h.id)) continue;
        ids.add(h.id);
        queue.push(...h.earlier);
      }
    };
    const exact = own.filter((h) => h.sameKeys.length === keys.length && h.sameKeys.every((k) => keys.includes(k)));
    follow([...own.flatMap((h) => h.earlier), ...(retryOf === undefined ? [] : [retryOf])]);
    // What was paid in place of this invoice, or of the payment retryOf names,
    // paid for this too. A plain transfer may be repeated for its own sake.
    const debts = new Set([...exact.filter((h) => h.intent.legs.some((l) => l.invoice !== undefined)).map((h) => h.id), ...(retryOf === undefined ? [] : [...ids].filter((id) => !own.some((h) => h.id === id)))]);
    for (let more = true; more;) {
      const next = all.filter((g) => g.state === "sent" && !ids.has(g.id) && g.earlier.some((id) => debts.has(id)));
      for (const g of next) debts.add(g.id);
      follow(next.map((g) => g.id));
      more = next.length > 0;
    }
    const holds = all.filter((h) => ids.has(h.id));
    if (retryOf !== undefined && !ids.has(retryOf)) {
      throw fail("BAD_INPUT", `retryOf: there is no hold ${JSON.stringify(retryOf)}.`, { field: "retryOf" });
    }
    return {
      all, holds, exact,
      overlap: own.filter((h) => !exact.includes(h)),
      linked: holds.filter((h) => !own.includes(h)),
      // Only the wallet that paid can say what became of a payment: Spark
      // answers "not sent" for another wallet's id.
      ours: (h) => h.approver === "chat" && h.intent.payer === payer && h.intent.network === network,
      // Paid by what replaced it. Of a list, that may have been another part.
      covered: (h) => all.some((g) => g.state === "sent" && g.earlier.includes(h.id) && (exact.includes(h) || !own.includes(h) || g.sameKeys.some((k) => keys.includes(k)))),
      seal: JSON.stringify(holds),
    };
  }

  const isLive = (sender) => Boolean(sender) && !sender.ended && isAlive(sender, clock());

  function context(hold, index, all, more = {}) {
    const p = hold.parts[index];
    return copy({
      holdId: hold.id, op: hold.intent.op, intent: hold.intent, part: index, n: p.n, state: p.state,
      legs: p.legs.map((i) => hold.intent.legs[i]), amount: p.amount, max: hold.intent.max,
      transferId: p.transferId, sendId: p.sendId, baseline: p.baseline, found: p.found,
      paymentHash: p.paymentHash, invoiceExpiresAt: p.invoiceExpiresAt,
      began: began(p), exclude: [...new Set(idsOfOthers(all, hold, index))], resend: false,
      charge: p.charge, recorded: p.recorded === true, userApproved: Boolean(hold.approvedAt), ...more,
    });
  }

  // --- Checking (rows 10-18) ---

  // Proof of payment for one part. Holds that named this one are closed
  // first: a crash in between leaves this one to be proven again, never an
  // approved replacement for a payment already known to be made.
  async function markSent(all, hold, index, result, now) {
    for (const g of all) {
      if (g.approver === "chat" && g.id !== hold.id && g.earlier.includes(hold.id) && has(g, "pending", "approved")) {
        close(g, "superseded", now);
        await save(g);
      }
    }
    const part = hold.parts[index];
    Object.assign(part, { state: "sent", result, sentAt: now });
    await save(hold);
    if (part.agreed && !hold.dontRemember && hold.intent.op !== "lightning_pay") {
      // Unsaved, they only count as new again.
      await know(part.legs.map((i) => ({ network: hold.intent.network, ...hold.intent.legs[i].to }))).catch(() => {});
    }
  }

  // Look at one doubtful part. Returns { paid, conflict, changed }.
  async function check(all, hold, index, rail) {
    const seen = hold.parts[index];
    const loose = usesId(hold.intent, seen) ? [] : (await looseTxs()).map((t) => t.id);
    const ctx = context(hold, index, all);
    ctx.exclude.push(...loose);
    const asked = clock(); // an answer is about now, not about when the lock comes free
    let finding;
    let receiver;
    try {
      finding = await rail.check(ctx);
      receiver = await rail.sparkReceiver?.(ctx);
    } catch (err) {
      throw committed(hold, `An earlier payment (hold ${hold.id}) may have gone through, and it couldn't be checked: ${String(err?.message ?? err).slice(0, 200)}`, AGAIN_LATER, { cause: err });
    }
    const state = finding?.state ?? "none";
    const txs = [finding?.result?.transferId, finding?.result?.txId].filter(Boolean).map(String);
    let paid = false;
    if (state === "paid") {
      if (usesId(hold.intent, seen)) {
        const same = isThisPayment(hold, seen, finding, receiver);
        if (same === false) return { conflict: true };
        paid = same === true;
      } else paid = txs.length > 0;
    }
    const dead = state === "notSent" && !isLive(seen.sender);
    // An id something else used first stays on record until the user has been asked.
    if (dead && onLightning(hold.intent.op) && !seen.idReused) await transferIds?.forget(seen.paymentHash, seen.transferId);

    return await locked(async () => {
      const now = clock();
      const fresh = await readAll();
      const h = fresh.find((x) => x.id === hold.id);
      const p = h?.parts[index];
      if (!p || p.state === "sent") return { changed: true };
      // One transaction proves one hold, whatever was on disk when this look began.
      const taken = usesId(h.intent, p) ? [] : [...loose, ...(await looseTxs()).map((t) => t.id), ...idsOfOthers(fresh, h, index)];
      if (paid && txs.some((x) => taken.includes(x))) return {};
      if (paid) {
        h.doubted = true;
        await markSent(fresh, h, index, cleanResult(finding.result, h.intent.op), now);
        return { paid: true, changed: true };
      }
      // Anything but proof of payment counts only for the try that was looked at.
      if (!["unsettled", "returning"].includes(p.state) || p.n !== seen.n || p.sender?.token !== seen.sender?.token) return { changed: true };
      const live = isLive(p.sender);
      const before = JSON.stringify(h);
      if (!live) h.doubted = true;
      if (finding?.gone?.includes(p.found?.exit)) delete p.found; // another payment's after all, or its sats are back
      if (state === "notSent" && !usesId(h.intent, p) && hasRival(fresh, h, index)) delete p.found; // whose it was can't be known
      else if (dead && !live) {
        const { idReused } = p;
        nextTry(h, p, now);
        if (!idReused) p.neverSent = true;
        if (idReused) { // not a proof that nobody paid: the yes ends here, and the next question says so
          p.idReused = true;
          h.approvedUntil = now;
        }
      }
      else if (state === "failed" && !live && p.state === "unsettled" && onLightning(h.intent.op)) p.state = "returning";
      else if (state === "noSwap" && !live && p.state === "unsettled" && p.invoiceExpiresAt !== undefined &&
        asked >= p.invoiceExpiresAt + SENDER_MS && asked - began(p) >= SENDER_MS) {
        p.state = "closed";
        Object.assign(h, { why: "expired", closedAt: now });
        // Proven never sent: on record, its id would read as an attempt that may have paid.
        if (onLightning(h.intent.op)) await transferIds?.forget(seen.paymentHash, seen.transferId);
        p.neverSent = true;
      } else if (state === "found" && !foundIds(finding.found).some((x) => taken.includes(x))) p.found = copy(finding.found ?? true);
      if (JSON.stringify(h) === before) return {};
      const moved = p.state !== seen.state || p.n !== seen.n;
      await save(h);
      return { changed: moved, noted: true };
    });
  }

  // --- Asking ---

  function questionFor(intent, { notes = [], reasons = [], context: c = {} }) {
    const { question, untrusted } = describeIntent(intent, { ...c, reasons });
    return { question: [...notes, question].join(" "), untrusted };
  }

  function noteFor(earlier, payer) {
    const when = day(earlier.createdAt);
    const age = clock() - lastSent(earlier);
    if (earlier.state === "sent" && earlier.intent.op === "l402" && age < L402_AGAIN_MS) {
      const minutes = Math.max(1, Math.round(age / MIN));
      return `You bought this ${minutes} minute${minutes > 1 ? "s" : ""} ago. Buy it again?`;
    }
    if (earlier.state === "sent") return `An earlier payment like this one went through on ${day(lastSent(earlier))}. This would be another one.`;
    return doubtNote(earlier, payer, when);
  }
  function doubtNote(earlier, payer, when) {
    if (forgotten(earlier)) return `You told me to forget an earlier payment like this one, from ${when}. It may still have gone through.`;
    if (borrowed(earlier)) return BORROWED;
    if (has(earlier, "returning")) return "The earlier payment failed. Its sats are still coming back. In rare cases it can still go through. Pay this one now?";
    if (earlier.intent.payer !== payer) return `An earlier payment like this one, from another wallet on ${when}, may have gone through. Pay again from here?`;
    if (earlier.parts.some((p) => p.state === "unsettled" && !usesId(earlier.intent, p))) {
      return `I can't find an earlier payment like this one, from ${when}. It may still go through, and then they would be paid twice. Send it again anyway?`;
    }
    return `An earlier payment like this one, from ${when}, may have gone through.`;
  }

  // Ends the yes of a hold a new question names, or it could still be sent
  // after the user has paid its replacement.
  async function endYes(hold, now) {
    if (!(hold.approvedUntil > now)) return;
    hold.approvedUntil = now;
    await save(hold);
  }

  async function sameAsBefore(found, args) {
    const again = collect(await readAll(), args.keys, args.draft.payer, args.draft.network, args.retryOf);
    return again.seal === found.seal ? again : null;
  }

  // Row 1 (and 4): a new question. Throws APPROVAL_REQUIRED, or RESTART.
  async function ask(found, args, gated, { names: doubts, notes, replaces }) {
    const { draft } = args;
    const intent = buildIntent({ ...draft, max: gated.max });
    if (mixed(intent)) {
      throw fail("BAD_INPUT", "This call mixes sats and tokens and needs the user's yes: pay the tokens and the sats in two calls.", { field: "invoices" });
    }
    // What a replaced question had to tell.
    const names = [...new Set([...doubts, ...found.holds.filter((h) => (!replaces.has(h.id) && h.state === "sent" && !found.covered(h) && found.holds.some((q) => replaces.has(q.id) && q.earlier.includes(h.id))))])];
    const said = [...notes, ...names.map((h) => noteFor(h, draft.payer))];
    const text = questionFor(intent, { notes: said, reasons: gated.reasons, context: gated.context });
    return await locked(async () => {
      const fresh = await sameAsBefore(found, args);
      if (!fresh) return RESTART;
      const now = clock();
      const closing = fresh.holds.filter((h) => replaces.has(h.id));
      const open = fresh.all.filter((h) => !["sent", "closed"].includes(h.state) && !(closing.includes(h) && !has(h, "unsettled", "returning")));
      if (open.length >= MAX_OPEN) {
        throw fail("APPROVALS_FULL", `${open.length} payments are already waiting for an answer or a result. Nothing was sent.`);
      }
      // The new hold comes last. A crash before it leaves less approved than before, never more.
      for (const h of closing) {
        close(h, "superseded", now);
        await save(h);
      }
      for (const h of fresh.holds) if (names.some((x) => x.id === h.id)) await endYes(h, now);
      const hold = newHold(intent, {
        state: "pending", now, all: fresh.all, reasons: gated.reasons, notes: said, claims: args.claims, earlier: names.map((h) => h.id), invoiceExpiries: gated.invoiceExpiries,
      });
      await save(hold);
      await prune(fresh.all, now);
      throw mustApprove(hold, text);
    });
  }

  // The same hold asks (again): still pending, or its yes ran out with a part
  // sent or in doubt.
  async function askAgain(found, args, hold, { names = [], notes = [], gated = {} } = {}) {
    const paid = hold.parts.flatMap((p) => (p.state === "sent" ? p.legs : []));
    // Why the limits ask now, whatever they asked for before.
    const reasons = gated.reasons ?? [];
    const text = questionFor(hold.intent, {
      notes: [...(paid.length ? [`Already paid from this list: ${inList(paid)}. Only the rest would be sent.`] : []), ...(has(hold, "unsettled") ? [] : hold.notes), ...(hold.parts.some((p) => p.idReused && ["approved", "pending"].includes(p.state)) ? [BORROWED] : []), ...notes, ...names.map((h) => noteFor(h, args.draft.payer))],
      reasons, context: gated.context,
    });
    return await locked(async () => {
      const fresh = await sameAsBefore(found, args);
      if (!fresh) return RESTART;
      const now = clock();
      const h = fresh.holds.find((x) => x.id === hold.id);
      if (!has(h, "unsettled")) for (const p of h.parts) if (p.state === "approved") p.state = "pending";
      for (const x of fresh.holds) if (names.some((e) => e.id === x.id)) await endYes(x, now);
      h.earlier = [...new Set([...h.earlier, ...names.map((x) => x.id)])];
      if (reasons.length) h.reasons = [...reasons];
      h.approvedUntil = null;
      h.expiresAt = cutToInvoice(h, now + PENDING_MS);
      await save(h);
      throw mustApprove(h, text);
    });
  }

  // --- Sending ---

  const invoiceTooLate = (expiresAt) => Number.isFinite(expiresAt) && expiresAt - clock() < MIN_INVOICE_MS;
  // For an invoice whose one try was looked up and proven never sent.
  const neverSent = (hold) => fail("INVOICE_EXPIRED", "This invoice has expired, or is about to. It was never sent: I checked the earlier try, and no money left for it.", {
    holdId: hold.id, retryable: "no", nextStep: "It was never sent. Tell the user, and ask the payee for a new invoice.",
  });
  const expiredInDoubt = (hold) => committed(hold, `This may have gone through, and its invoice has expired (hold ${hold.id}). It won't be sent again.`,
    `Don't pay a new invoice for the same thing yet. Make the same call again in a few minutes: it checks and never pays an expired invoice. If the user gives up on it, that is \`forget ${hold.id}\`.`);
  const expired = (fields) => fail("INVOICE_EXPIRED", "This invoice has expired, or is about to. Nothing was sent by this call.", fields);

  // The id a part is sent under.
  async function idFor(hold, index, wanted, bolt11) {
    const p = hold.parts[index];
    const derived = derivedId(hold, index);
    if (!onLightning(hold.intent.op) || !transferIds || !bolt11) return wanted ?? derived;
    const open = decodeInvoiceSats(bolt11) === null;
    const got = await transferIds.idForInvoice(bolt11, () => derived, { explicitId: wanted, ...(open ? { amountSats: Number(p.amount) } : {}) });
    if (got.amountSats !== undefined && String(got.amountSats) !== p.amount) throw otherAmount(got.amountSats, { holdId: hold.id, transferId: got.transferId });
    return got.transferId;
  }
  const otherAmount = (amount, fields) => fail("AMOUNT_MISMATCH", `${sats(amount)} is already in progress for this invoice. Nothing was sent by this call.`, {
    ...fields, nextStep: `Nothing was sent by this call. To finish the earlier payment, make the call with ${sats(amount)}; for another amount, ask the payee for a new invoice once that one is settled.`,
  });

  // What an SDK error means for the part (rows 7-13).
  function readFailure(err, hold, part, { first, rail, receiver }) {
    const withId = usesId(hold.intent, part);
    const outcome = withId ? sendOutcomeOf(err) : null;
    if (outcome?.kind === "idInUse") {
      const t = outcome.transfer;
      const proof = rail.proofOf ? rail.proofOf(t, copy(hold.intent.legs[part.legs[0]])) : { receiver: t?.receiverIdentityPublicKey, amount: t?.totalValue };
      const same = isThisPayment(hold, part, { proof }, receiver);
      // An earlier send paid it: this one moved nothing.
      if (same) return { to: "sent", result: { transferId: part.transferId }, nothingNew: true };
      return same === false ? { to: first ? "approved" : "unsettled", conflict: true } : { to: "unsettled" };
    }
    // An id something else used first: the next look decides, and asks.
    if (outcome?.kind === "notSent") return part.idReused ? { to: "unsettled" } : { to: "approved", next: true };
    if (onLightning(hold.intent.op) && err?.code === "LIGHTNING_PAYMENT_FAILED") {
      return err.fundsReturned === true ? { to: "approved", next: true } : { to: "returning" };
    }
    if (outcome === null && first && !part.idReused && (provesNothingSent(err) || rail.provesNothingSent?.(err) === true)) return { to: "approved", next: !withId };
    return { to: "unsettled" };
  }

  /**
   * Claim and send one part. Returns { result, raw }, or RESTART when what the
   * decision rested on has changed, the yes or the invoice ran out while it
   * waited, or an old id turned out dead.
   * `box.saved` false: a payment no rule asked about, which gets a file only
   * if it doesn't end cleanly (sendAll).
   */
  async function sendPart(box, index, { found, args, gated, first, closing }) {
    const { rail } = args;
    let hold = box.hold;
    const part = hold.parts[index];
    const { sender: lastSender } = part;
    const withId = usesId(hold.intent, part);
    const token = randomBytes(8).toString("hex");
    const claim = { sender: { pid: process.pid, host: hostname(), token, at: clock() } };
    const all = found?.all ?? [];

    if (first) {
      // What the budget counts this try under, however often it is sent.
      claim.charge = `${hold.id}.${index}.${part.n}.${token}`;
      if (hold.intent.op === "l402") {
        const seconds = invoiceSecondsRemaining(gated.invoice, 0);
        Object.assign(claim, { amount: String(gated.cost.priceSats), paymentHash: invoicePaymentHash(gated.invoice), invoiceExpiresAt: seconds * 1000 });
      }
      // Before the id goes on record for the invoice.
      if (invoiceTooLate(claim.invoiceExpiresAt ?? part.invoiceExpiresAt)) throw expired({ holdId: box.saved ? hold.id : undefined });
      if (withId) {
        const target = { ...hold, parts: hold.parts.map((p, i) => (i === index ? { ...p, ...claim } : p)) };
        const bolt11 = hold.intent.op === "l402" ? gated.invoice : hold.intent.legs[part.legs[0]].invoice;
        // The user was told about these ids and said yes all the same.
        for (const h of onLightning(hold.intent.op) ? all : []) {
          if (hold.earlier.includes(h.id) && borrowed(h)) for (const id of h.parts[0].deadIds ?? []) await transferIds?.forget(bolt11, id);
        }
        claim.transferId = await idFor(target, index, args.transferId, bolt11);
        claim.idReused = claim.transferId !== derivedId(hold, index);
      } else {
        try {
          claim.baseline = copy((await rail.baseline(context(hold, index, all))) ?? null);
        } catch (err) {
          throw classifySdkError(err); // a read: nothing was sent
        }
      }
    }
    const until = claim.invoiceExpiresAt ?? part.invoiceExpiresAt;
    if (invoiceTooLate(until)) {
      throw first ? expired({ holdId: box.saved ? hold.id : undefined }) : expiredInDoubt(hold);
    }

    sendingHere.add(token);
    try {
      if (box.saved) {
        const claimed = await locked(async () => {
          const fresh = await sameAsBefore(found, args);
          const h = fresh?.holds.find((x) => x.id === hold.id);
          // The wait for the lock may have been long.
          if (h?.parts[index].state !== (first ? "approved" : "unsettled") || !(h.approvedUntil > clock()) || invoiceTooLate(until)) return RESTART;
          claim.sender.at = clock();
          claim.agreed = Boolean(h.approvedAt) && h.reasons.includes("new_recipient"); // a yes to paying someone new
          for (const x of fresh.holds) {
            if (!closing.has(x.id)) continue;
            close(x, "superseded", clock());
            await save(x);
          }
          const file = first && (!withId || args.transferId !== undefined) && claimPath(h, index);
          box.claimed = Boolean(file);
          if (file) {
            try {
              await write(file, JSON.stringify(claim) + "\n", { mode: 0o600, exclusive: true });
            } catch (err) {
              if (err?.code === "EEXIST") throw busy(h);
              throw storageError(err, `Couldn't write ${file}; nothing was sent.`);
            }
          }
          Object.assign(h.parts[index], claim, { state: "unsettled", neverSent: undefined });
          try {
            await save(h);
          } catch (err) {
            if (file) await remove(file).catch(() => {}); // nothing was sent, so the claim means nothing
            throw err;
          }
          return h;
        });
        if (claimed === RESTART) return RESTART;
        hold = box.hold = claimed;
      } else {
        Object.assign(part, claim, { state: "unsettled" });
      }

      const p = hold.parts[index];
      const ctx = context(hold, index, all, { resend: !first });
      let out = null;
      let err = null;
      let verdict;
      let release;
      let receiver;
      try {
        receiver = await rail.sparkReceiver?.(ctx);
        release = await rail.before?.(ctx);
        // An L402 record is on disk now: one that is missing later proves nothing.
        if (first && box.saved && hold.intent.op === "l402") await markRecorded(hold.id, index, token);
        if (invoiceTooLate(until)) throw expired({ holdId: box.saved ? hold.id : undefined });
      } catch (e) {
        err = e;
        // Not a send. A retry's earlier try is as doubtful as it was.
        verdict = first ? { to: "approved", next: !withId, own: true } : { to: "unsettled", own: true };
      }
      if (!verdict) {
        try {
          out = (await rail.send(ctx)) ?? {};
          const same = withId ? isThisPayment(hold, p, out, receiver) : true;
          if (same) verdict = { to: "sent", result: { ...(p.transferId ? { transferId: p.transferId } : {}), ...out.result } };
          else if (same === false) verdict = { to: first ? "approved" : "unsettled", conflict: true };
          else verdict = { to: "unsettled" };
        } catch (e) {
          err = e ?? new Error("the send failed without an error");
          verdict = readFailure(err, hold, p, { first, rail, receiver });
        }
      }
      return await settle(box, index, token, verdict, { out, err, first, release, lastSender });
    } finally {
      sendingHere.delete(token);
    }
  }

  const markRecorded = (id, index, token) => locked(async () => {
    const h = (await readAll()).find((x) => x.id === id);
    if (h?.parts[index].sender?.token !== token) throw busy(h ?? { id });
    h.parts[index].recorded = true;
    await save(h);
  });

  async function settle(box, index, token, verdict, { out, err, first, release, lastSender }) {
    const { n, transferId, idReused, paymentHash } = box.hold.parts[index];
    const { op } = box.hold.intent;
    const result = verdict.to === "sent" ? cleanResult(verdict.result, op) : null;
    const sendId = out?.result?.sendId ?? out?.sendId ?? err?.sendId;
    // Kept, an id nothing was sent under would read as an attempt that may
    // have paid. A hold works it out again.
    if (onLightning(op) && verdict.to === "approved" && (verdict.next || !idReused)) await transferIds?.forget(paymentHash, transferId);

    // Applied to the hold as it is by now. Proof of payment always counts;
    // a failure only while this is still the latest try, and still in doubt
    // (the user may have forgotten it meanwhile).
    let recorded = false;
    const apply = async (hold, all) => {
      const p = hold.parts[index];
      if (p.state === "sent") return;
      if (!first || verdict.to === "unsettled" || verdict.to === "returning") hold.doubted = true;
      if (verdict.to === "sent") {
        if (box.saved) return await markSent(all, hold, index, result, clock());
        Object.assign(p, { state: "sent", result, sentAt: clock() });
        return;
      }
      if (p.state !== "unsettled" || p.n !== n || p.sender?.token !== token) return;
      if (verdict.next) nextTry(hold, p, clock());
      else if (verdict.to === "approved") {
        Object.assign(p, { state: "approved", sender: null, ...(verdict.conflict ? { transferId: null, idReused: false } : {}) });
        delete p.recorded;
      } else if (verdict.own) p.sender = lastSender; // this one sent nothing: the last try is the one before
      else {
        p.state = verdict.to;
        p.sender.ended = true;
        if (sendId !== undefined) p.sendId = String(sendId);
      }
      if (box.saved) await save(hold);
      recorded = true;
      // The same number again: its claim must not read as a send. After the hold, so a crash leaves more doubt, not less.
      if (verdict.to === "approved" && !verdict.next && box.claimed) await remove(claimPath(hold, index)).catch(() => {});
    };
    let unsaved;
    try {
      if (!box.saved) await apply(box.hold, []);
      else {
        await locked(async () => {
          const all = await readAll();
          const h = all.find((x) => x.id === box.hold.id);
          if (!h) return;
          await apply(h, all);
          box.hold = h;
        });
      }
    } catch (e) {
      // The hold on disk still says unsettled, which is safe. What happened
      // to the money matters more than the file.
      unsaved = e;
    }
    // The budget comes back only with that on record: another process may have
    // taken this try over, and it goes on under this charge.
    if (((verdict.to === "approved" && recorded) || (verdict.nothingNew && first)) && release) await Promise.resolve(release()).catch(() => {});

    if (verdict.to === "sent") return { result, raw: out };
    const { hold } = box;
    if (verdict.conflict) throw idConflict(hold, transferId, err);
    if (verdict.to === "returning") throw returning(hold);
    if (verdict.to === "approved") {
      if (!first && !unsaved) return RESTART; // the old id is dead: go on under the next one
      if (verdict.own && hasAgentCode(err)) throw err;
      const pre = preSendCode(err);
      throw annotateError(err, pre?.code ?? (hasAgentCode(err) ? err.code : "SPARK_REFUSED"), {
        field: pre?.field, holdId: box.saved ? hold.id : undefined,
        nextStep: pre?.nextStep ?? (pre ? undefined : hasAgentCode(err) ? err.nextStep : "Nothing was sent. Make the same call again; tell the user if it keeps failing."),
      });
    }
    throw verdict.own && hasAgentCode(err) ? notResent(hold, err) : inDoubt(hold, err);
  }

  const busy = (hold) => fail("CONCURRENT_PAYMENT_ATTEMPT",
    `Another attempt at this payment is running or began under two minutes ago (hold ${hold.id}). Nothing was sent by this call.`, { holdId: hold.id });

  const resultOf = (hold, { alreadySent, raw = {}, all = [] }) => {
    const also = all.filter((g) => g.state === "sent" && g.id !== hold.id && g.earlier.includes(hold.id)).map((g) => g.id);
    return {
      alreadySent, holdId: hold.id, sentAt: lastSent(hold),
      parts: hold.parts.map((p, i) => ({ legs: [...p.legs], pays: p.legs.map((l) => copy(hold.intent.legs[l])), result: p.result ?? null, ...(raw[i] !== undefined ? { raw: raw[i] } : {}) })),
      ...(also.length ? { alsoSent: also } : {}),
    };
  };

  // --- Deciding ---

  // An invoice in this call that an earlier, different call has paid or may
  // have paid. `same`: the earlier one was this very call.
  function refuseTouched(hold, keys, same = false) {
    const mine = legKeys(hold.intent, hold.sameKeys);
    for (const p of hold.parts) {
      const leg = p.legs.find((i) => keys.includes(mine[i]) && (p.state !== "sent" || hold.intent.legs[i].invoice !== undefined));
      if (leg === undefined || !["unsettled", "returning", "sent"].includes(p.state)) continue;
      const what = hold.intent.legs[leg].invoice ? `The invoice ${hold.intent.legs[leg].invoice.slice(0, 32)}…` : "One of these payments";
      const tail = `${same ? "Pay the others in a call of their own" : "Leave this one out, or repeat the earlier call"}. Nothing was sent by this call.`;
      if (p.state === "sent") throw fail("PAYMENT_ALREADY_SETTLED", `${what} was already paid (hold ${hold.id}). ${tail}`, { holdId: hold.id, transferId: p.result?.transferId });
      throw committed(hold, `${what} is part of an earlier payment that isn't settled (hold ${hold.id}). ${tail}`, `Don't pay it again. ${tail}`);
    }
  }

  // "Unsettled: what the same call does". Throws, or says "ask", "askAgain" or "send".
  function unsettledStep(hold, found, args, conflicts) {
    const { draft, keys, transferId } = args;
    const now = clock();
    const parts = hold.parts.filter((p) => p.state === "unsettled");
    if (parts.some((p) => (isLive(p.sender) || now - began(p) < SENDER_MS) && !(onLightning(hold.intent.op) && p.sendId))) throw busy(hold);
    const mine = legKeys(draft, keys);
    const theirs = legKeys(hold.intent, hold.sameKeys);
    for (const p of parts) {
      for (const i of p.legs) {
        const { invoice, amount } = hold.intent.legs[i];
        const asked = invoice === undefined ? amount : draft.legs[mine.indexOf(theirs[i])].amount;
        if (asked !== amount) throw otherAmount(amount, { holdId: hold.id });
      }
    }
    if (conflicts.has(hold.id)) throw idConflict(hold, conflicts.get(hold.id));
    if (hold.approver !== "chat") throw inDoubt(hold);
    // Only the whole call can be asked about again, and part of this one is settled or unsent.
    const orForget = () => {
      if (hold.parts.length === parts.length && !mixed(hold.intent)) return "ask";
      throw committed(hold, `Part of this call may have gone through, and I can't find out (hold ${hold.id}). Nothing was sent by this call.`,
        `Don't pay it again yet. Ask the user whether to forget hold ${hold.id}; after that, the same call says which parts were paid.`);
    };
    if (!found.ours(hold)) return orForget();
    if (parts.every((p) => invoiceTooLate(p.invoiceExpiresAt))) throw expiredInDoubt(hold);
    if (transferId !== undefined && parts.some((p) => p.transferId !== transferId)) {
      throw idConflict(hold, transferId);
    }
    const blind = parts.filter((p) => !usesId(hold.intent, p));
    const maybe = blind.find((p) => p.found?.exit)?.found;
    if (maybe?.txId) {
      throw committed(hold, `A withdrawal of this amount was broadcast (Bitcoin transaction ${maybe.txId}, hold ${hold.id}). I can't check that it went to this address.`,
        `Don't pay it again. Ask the user to check whether it arrived; after that, and from ten minutes after it began, hold ${hold.id} can be forgotten if they say so.`);
    }
    if (maybe) {
      throw committed(hold, `A withdrawal of this amount was found (hold ${hold.id}), but where it went can't be read yet.`,
        `${AGAIN_LATER} If this stays so, ask the user to check whether it arrived; then hold ${hold.id} can be forgotten if they say so.`);
    }
    if (blind.some((p) => p.found)) {
      throw committed(hold, `The earlier payment was found, but it isn't finished (hold ${hold.id}).${hold.intent.op === "l1_withdraw" ? " The sats are locked and may take about 7 days to come back." : ""}`, AGAIN_LATER);
    }
    if (blind.some((p) => now - began(p) < GIVE_UP_MS)) throw inDoubt(hold);
    if (blind.length) return orForget();
    return hold.approvedUntil > now ? "send" : "askAgain";
  }

  function costAbove(hold, cost, usdPerBtc) {
    const { max } = hold.intent;
    const key = ["priceSats", "feeSats"].find((k) => max[k] !== undefined && BigInt(cost[k]) > BigInt(max[k]));
    return key && `The ${key === "feeSats" ? "fee" : "price"} changed from at most ${satsText(max[key], usdPerBtc)} to ${satsText(cost[key], usdPerBtc)}.`;
  }

  async function runGate(args, hold, asking = false) {
    const { draft, gate } = args;
    const legs = hold ? hold.parts.filter((p) => p.state !== "sent" && p.state !== "unsettled").flatMap((p) => p.legs).map((i) => hold.intent.legs[i]) : draft.legs;
    const g = await gate({ intent: draft, legs: copy(legs), hold: hold ? copy(hold) : null, asking });
    const l402 = draft.op === "l402";
    const cost = { ...g.max, ...g.cost };
    if (l402 && !invoicePaymentHash(g.invoice)) throw fail("BAD_INPUT", "payment-holds: the gate of an l402 payment must return the invoice it was quoted.", { field: "gate" });
    const seconds = l402 ? invoiceSecondsRemaining(g.invoice, 0) : null;
    if (l402 && seconds === null) throw fail("INVOICE_INVALID", "The invoice's expiry can't be read. Nothing was sent.");
    if (l402) {
      // The price is what the invoice asks, whatever the gate made of it.
      const price = decodeInvoiceSats(g.invoice);
      if (price === null) throw fail("INVOICE_INVALID", "The site's invoice names no amount. Nothing was sent.");
      if (BigInt(price) > BigInt(g.max.priceSats)) {
        throw fail("AMOUNT_MISMATCH", `The site's invoice asks for ${sats(price)}, more than the ${sats(g.max.priceSats)} it was quoted at. Nothing was sent.`, { nextStep: "Nothing was sent. Tell the user the price the invoice asks for; don't pay it any other way." });
      }
      cost.priceSats = String(price);
    }
    // A Spark invoice no question is about is the caller's own send to refuse, as before.
    const asks = hold || asking || g.reasons?.length;
    if (invoiceTooLate(draft.rail.expiresAt ?? (l402 ? seconds * 1000 : undefined)) || (asks && legs.some((l) => invoiceTooLate(g.invoiceExpiries?.[l.invoice])))) throw expired();
    return {
      ...g, cost, reasons: [...(g.reasons ?? [])],
      context: {
        ...g.context,
        ...(draft.op === "l1_withdraw" && g.cost ? { feeSats: cost.feeSats } : {}),
        ...(l402 ? { priceSats: cost.priceSats } : {}),
      },
    };
  }

  // One pass over the design's "Order of a call". Returns the payment's
  // result, or RESTART.
  async function round(args, checked) {
    const { draft, keys, rail, again } = args;
    const found = collect(await readAll(), keys, draft.payer, draft.network, args.retryOf);

    // 3. Look first, at every doubtful one, before anything is decided.
    const { conflicts } = checked;
    const paid = [];
    let changed = false;
    for (const h of found.holds.filter(found.ours)) {
      for (const [i, p] of h.parts.entries()) {
        if (!["unsettled", "returning"].includes(p.state)) continue;
        const mark = `${h.id}.${i}.${p.n}.${p.sender?.token}`;
        if (checked.seen.has(mark)) continue;
        const r = await check(found.all, h, i, rail);
        checked.seen.add(mark);
        if (r.conflict) conflicts.set(h.id, p.transferId);
        if (r.paid) paid.push(h.id);
        changed ||= Boolean(r.changed || r.noted);
      }
    }
    if (paid.length) {
      const all = await readAll();
      const h = all.find((x) => paid.includes(x.id) && x.state === "sent" && !found.overlap.some((o) => o.id === x.id));
      if (h) return resultOf(h, { alreadySent: true, all });
    }
    if (changed) return RESTART;

    // 4. The newest hold that isn't closed decides.
    const { exact, overlap, linked, covered } = found;
    for (const h of overlap) refuseTouched(h, keys);
    const hold = exact.find((h) => h.state !== "closed") ?? null;
    const state = hold?.state;
    // An invoice is paid once: one that any hold shows as paid settles it, even past a newer question.
    for (const h of state === "sent" ? [] : exact) {
      if (h === hold || !h.parts.some((p) => p.state === "sent" && p.legs.some((i) => h.intent.legs[i].invoice !== undefined))) continue;
      if (h.state === "sent") return resultOf(h, { alreadySent: true, all: found.all });
      refuseTouched(h, keys, true);
    }
    // One paid since the deciding hold was made is news to whoever said yes to that.
    const news = (h) => state !== "sent" && h.state === "sent" && exact.includes(h) && lastSent(h) >= (hold?.createdAt ?? Infinity) &&
      (h.doubted || clock() - lastSent(h) < (draft.op === "l402" ? L402_AGAIN_MS : REPEAT_MS));
    // Paid in place of this one: another needs a yes that knows it.
    const instead = (h) => again && h.state === "sent" && linked.includes(h);
    const names = found.holds.filter((h) => h !== hold && (mustTell(h) || news(h) || instead(h)) && !covered(h));
    const unnamed = names.filter((h) => !hold?.earlier.includes(h.id));

    const blocking = linked.find((h) => has(h, "unsettled") && unnamed.includes(h));
    if (blocking) {
      throw committed(blocking, `The earlier payment this one replaces may have gone through (hold ${blocking.id}). Finish or forget that one first.`,
        "Don't pay this one yet. Repeat the earlier call, which checks it, or ask the user whether to forget it.");
    }
    if (!again) {
      const done = linked.find((h) => h.state === "sent" && !covered(h) && !hold?.earlier.includes(h.id));
      if (done && !(state === "sent" && hold.createdAt > done.createdAt)) return resultOf(done, { alreadySent: true, all: found.all });
    }

    // Open questions this call replaces.
    const others = new Set([...linked, ...overlap, ...exact].filter((h) => h !== hold && h.approver === "chat" && has(h, "pending", "approved")).map((h) => h.id));
    const notes = [];
    const asking = [...names];
    let mustAsk = names.length > 0 || args.retryOf !== undefined;
    // What the limits say of sending the unsettled ones of a hold again, under
    // their ids: { reasons, context }, or PAYMENT_COMMITTED when one refuses.
    const recheckRules = async (h) => {
      const reasons = new Set();
      try {
        for (const [i, p] of h.parts.entries()) {
          if (p.state === "unsettled") for (const r of (await rail.resend?.(context(h, i, found.all, { resend: true }))) ?? []) reasons.add(r);
        }
      } catch (err) {
        throw hasAgentCode(err) ? notResent(h, err) : err;
      }
      return { reasons: [...reasons], context: await args.describe?.(copy(h), [...reasons]) };
    };
    let sendable = null;
    // Refused as expired after the look: say what the look proved, not "check
    // earlier attempts". Only if no other try at this payment is in doubt.
    const gateFor = (h, asks) => runGate(args, h, asks).catch((err) => {
      const own = h ?? exact[0];
      const proven = err?.code === "INVOICE_EXPIRED" && draft.op !== "l402" && !names.length && own?.parts.length === 1 && own.parts[0].neverSent && found.ours(own);
      throw proven ? neverSent(own) : err;
    });

    if (state === "sent") {
      const age = clock() - lastSent(hold);
      if (draft.op === "l402") {
        if (age < L402_AGAIN_MS) {
          asking.push(hold);
          mustAsk = true;
        }
      } else {
        const invoices = hold.intent.legs.some((l) => l.invoice !== undefined);
        if (invoices || (!again && (hold.doubted || age < REPEAT_MS))) return resultOf(hold, { alreadySent: true, all: found.all });
        if (again) {
          asking.push(hold);
          mustAsk = true;
        }
      }
    } else if (state === "returning") {
      const instead = found.all.find((g) => g.state === "sent" && g.earlier.includes(hold.id));
      if (instead) return resultOf(instead, { alreadySent: true, all: found.all });
      if (draft.op !== "l402") throw returning(hold);
      asking.push(hold);
      mustAsk = true;
    } else if (state === "unsettled") {
      const step = unsettledStep(hold, found, args, conflicts);
      if (step === "ask") {
        asking.push(hold);
        mustAsk = true;
      } else {
        const ruled = await recheckRules(hold);
        // Nobody has said yes to one that no rule asked about: a rule set since then does ask.
        if (step === "send" && !unnamed.length && !(ruled.reasons.length && !hold.approvedAt)) sendable = hold;
        else return await askAgain(found, args, hold, { gated: ruled, names, notes: ["An earlier try at this payment may have gone through. Finish it? It can't pay twice. Or forget it?"] });
      }
    } else if (state === "pending" || state === "approved") {
      if (hold.approver !== "chat") throw mustApprove(hold, questionFor(hold.intent, {}));
      sendable = hold;
    }

    // A no stands for ten minutes, whatever was asked since and by whatever
    // route or speed it would go now, until a later yes.
    const last = exact[0];
    const declined = (h) => h.state === "closed" && h.why === "declined" && clock() - h.closedAt < DECLINED_BLOCKS_MS && !exact.some((g) => g !== h && g.approvedAt >= h.closedAt);
    const no = state === "unsettled" ? undefined : exact.find(declined);
    if (no) throw fail("APPROVAL_DECLINED", `The user said no to this payment (hold ${no.id}). Nothing was sent.`, { holdId: no.id });
    // The same for a list and an invoice of it, which the user may still want by itself.
    const partNo = overlap.some(declined);
    if (partNo) {
      notes.push("You just said no to a payment that shares an invoice with this one.");
      mustAsk = true;
    }
    if (args.transferId !== undefined && found.holds.some((h) => h.parts.some((p) => p.deadIds?.includes(args.transferId)))) {
      throw fail("TRANSFER_ID_CONFLICT", `Transfer id ${args.transferId} can never pay this: it belongs to an earlier try that didn't go through, or to another payment. Nothing was sent by this call.`, {
        field: "transferId", transferId: args.transferId, nextStep: "Nothing was sent by this call. Make the same call without transferId.",
      });
    }

    if (sendable) {
      const rest = has(sendable, "pending", "approved");
      // What is in doubt is finished whatever refuses the rest: once it is, the next round says that.
      const gated = rest ? await gateFor(sendable).catch((err) => { if (state !== "unsettled") throw err; return null; }) : null;
      if (gated) {
        const above = costAbove(sendable, gated.cost, gated.context.usdPerBtc);
        const differs = above || has(sendable, "closed") || shape(sendable.intent) !== shape(draft);
        if (differs || (state !== "unsettled" && unnamed.length)) {
          refuseTouched(sendable, keys, true);
          if (differs) notes.push(above || "This isn't quite the payment I asked about before.");
          return await ask(found, args, gated, { names, notes, replaces: new Set([...others, sendable.id]) });
        }
        // Nobody has said yes to one that no rule asked about: a rule set since then does ask.
        if (state === "pending" || !(sendable.approvedUntil > clock()) || ((gated.reasons.length || args.retryOf !== undefined) && !sendable.approvedAt) || partNo) return await askAgain(found, args, sendable, { gated: { ...gated, context: inOrder(gated.context, draft.legs, sendable.intent.legs) }, notes: notes.filter((n) => !sendable.notes.includes(n)) });
      }
      return await sendAll({ hold: sendable, saved: true }, { found, args, gated, closing: others, doubtfulOnly: rest && !gated });
    }

    // A new payment.
    if (last?.state === "closed" && last.why === "expired" && last.doubted && !names.includes(last)) {
      notes.push("An earlier try at this payment didn't go through.");
      mustAsk = true;
    }
    const gated = await gateFor(null, mustAsk);
    if (mustAsk || gated.reasons.length) return await ask(found, args, gated, { names: asking, notes, replaces: others });

    if (others.size) {
      const ok = await locked(async () => {
        const fresh = await sameAsBefore(found, args);
        if (!fresh) return false;
        for (const h of fresh.holds) {
          if (!others.has(h.id)) continue;
          close(h, "superseded", clock());
          await save(h);
        }
        return true;
      });
      if (!ok) return RESTART;
    } else if (!(await sameAsBefore(found, args))) return RESTART;
    if (args.unheld) return await sendUnheld(found, args, gated);
    const intent = buildIntent({ ...draft, max: gated.max });
    const free = newHold(intent, { state: "approved", now: clock(), all: found.all, claims: args.claims, invoiceExpiries: gated.invoiceExpiries });
    return await sendAll({ hold: free, saved: false }, { found, args, gated, closing: new Set() });
  }

  // The id on record for a Lightning invoice, or undefined.
  const recordedId = async ({ op, legs }) => (op === "lightning_pay" ? (await transferIds?.peek?.(legs[0].invoice).catch(() => null))?.transferId : undefined);

  // A payment no rule asks about, made the caller's own way, which knows
  // nothing of holds. It leaves one behind only if it ends in doubt.
  async function sendUnheld({ all }, args, gated) {
    const known = await recordedId(args.draft);
    // The budget counts the call under this, and a retry of it under the same.
    const charge = `u_${randomBytes(8).toString("hex")}`;
    try {
      const raw = await args.unheld({ gated, startOver: RESTART, charge });
      if (raw === RESTART) return RESTART;
      const txs = (args.unheldTxs?.(raw) ?? []).filter(Boolean);
      if (txs.length) await locked(() => noteTxs(txs)).catch(() => {}); // it was sent all the same
      return { alreadySent: false, holdId: null, sentAt: clock(), parts: [{ legs: args.draft.legs.map((_, i) => i), result: null, raw }] };
    } catch (err) {
      // An L402 purchase keeps its own record (l402-holds.js).
      if (err?.code !== "PAYMENT_COMMITTED" || args.draft.op === "l402") throw err;
      const id = err.transferId ?? await recordedId(args.draft);
      // Refused before anything was sent, over an earlier payment of the
      // invoice whose id is lost. A hold could never look that one up, and the
      // operators refuse every other while it is open.
      if (!id && err.reason === "EARLIER_ATTEMPT_OPEN") throw err;
      const hold = newHold(buildIntent({ ...args.draft, max: gated.max }), {
        state: "approved", now: clock(), all, claims: args.claims, invoiceExpiries: gated.invoiceExpiries,
      });
      hold.doubted = true;
      const one = hold.parts.length === 1;
      const became = args.unheldParts?.(err, hold.parts.map((p) => ({ legs: [...p.legs] }))) ?? [];
      for (const [i, p] of hold.parts.entries()) {
        const { state = "unsettled", result, ...rest } = became[i] ?? {};
        if (state === "approved") continue; // proven not sent: the same call sends it
        if (state === "sent") {
          Object.assign(p, { state, result: cleanResult(result, args.draft.op), sentAt: clock() });
          continue;
        }
        Object.assign(p, {
          state: "unsettled", transferId: (one && id) || null, idReused: args.transferId !== undefined || (known !== undefined && known === id),
          sender: { pid: process.pid, host: hostname(), token: randomBytes(8).toString("hex"), at: clock(), ended: true },
          ...(one && err.sendId !== undefined ? { sendId: String(err.sendId) } : {}), ...rest, charge: one ? charge : `${charge}/${i}`,
        });
      }
      if (!has(hold, "sent", "unsettled")) throw err;
      try {
        await locked(() => save(hold));
        err.holdId = hold.id;
      } catch {
        err.holdSaved = false; // nothing on disk will stop a repeat of this one
      }
      throw err;
    }
  }

  // Every part that isn't sent. The first failure ends the call; the same call
  // again goes on from there. Those in doubt go first, an expired one last of
  // them: one that always fails would keep them from ever being finished.
  async function sendAll(box, { found, args, gated, closing, doubtfulOnly = false }) {
    const raw = {};
    let view = found;
    const mine = legKeys(args.draft, args.keys);
    const theirs = legKeys(box.hold.intent, box.hold.sameKeys);
    // What was decided on: a part that has moved since is decided again.
    const now = () => box.hold.parts.map((p) => `${p.state} ${p.n} ${p.sender?.token}`);
    const decided = now();
    const rank = ({ state, invoiceExpiresAt }) => (state !== "unsettled" ? 2 : invoiceTooLate(invoiceExpiresAt) ? 1 : 0);
    const order = [...box.hold.parts.keys()].sort((a, b) => rank(box.hold.parts[a]) - rank(box.hold.parts[b]));
    for (const i of order) {
      const { state, legs } = box.hold.parts[i];
      if (!["approved", "unsettled"].includes(state) || (doubtfulOnly && state === "approved")) continue;
      if (now()[i] !== decided[i]) return RESTART;
      let r;
      try {
        r = await sendPart(box, i, { found: view, args, gated, first: state === "approved", closing });
      } catch (err) {
        // Money left, or may have, and the call ends here: now it needs a file.
        if (!box.saved && has(box.hold, "sent", "unsettled", "returning")) {
          try {
            await locked(() => save(box.hold));
            err.holdId ??= box.hold.id;
          } catch {
            err.holdSaved = false; // nothing on disk will stop a repeat of this one
          }
        }
        throw err;
      }
      if (r === RESTART) return RESTART;
      raw[i] = r.raw;
      // Numbered as in this call: the hold may list the same invoices in another order.
      args.paid.push({ legs: legs.map((l) => (box.hold.intent.legs[l].invoice === undefined ? l : mine.indexOf(theirs[l]))), result: r.result });
      if (box.saved && i !== order.at(-1)) {
        // The rest may have been declined, replaced or sent by now.
        view = collect(await readAll(), args.keys, args.draft.payer, args.draft.network, args.retryOf);
        const hold = view.holds.find((h) => h.id === box.hold.id);
        if (!hold) return RESTART;
        box.hold = hold;
      }
    }
    // Part of it was replaced or closed by another call: not the payment that was asked for.
    if (!box.hold.parts.every((p, i) => p.state === "sent" || i in raw)) return RESTART;
    const result = resultOf(box.hold, { alreadySent: false, raw });
    if (!box.saved) result.holdId = null;
    // Sent, but the file couldn't be updated: the hold in hand doesn't know.
    if (!result.sentAt) result.sentAt = clock();
    return result;
  }

  /**
   * Make a payment, or say why not. See lib/index.d.ts for the types.
   *
   * gate({ intent, legs, hold, asking }) runs after the look at earlier
   * payments and before anything is asked or sent: throw to refuse, else return
   *   { max, cost?, reasons?, context?, invoice?, invoiceExpiries? }
   * `asking`: a new question follows whatever the rules say, because of an
   * earlier payment.
   * rail:
   *   send(ctx)         the SDK call: → { result, proof }, or its error, unchanged
   *   check(ctx)        what became of a try; must never send
   *   baseline(ctx)     tokens and withdrawals: the newest history ids, before sending
   *   before(ctx)       optional: right before every send (reserve the budget
   *                     under ctx.charge, which counts once; check the limits);
   *                     may return a function that undoes it
   *   resend(ctx)       optional: before a try in doubt is sent again: throw
   *                     to refuse (its `resendStep`, if any, becomes the
   *                     nextStep), else return why a rule asks now
   *   sparkReceiver(ctx)       optional: the key a Lightning invoice's embedded Spark address pays
   *   provesNothingSent(err)   optional: more pre-send errors (withdrawals)
   *   proofOf(transfer)        optional: who an SDK transfer paid, and how much
   * describe(hold, reasons): optional: what a question about a hold shows
   *   besides the payment, when no gate ran.
   * unheld({ gated, startOver, charge }): optional: sends when no rule asks and nothing
   *   is in doubt, with its own budget and errors. Its PAYMENT_COMMITTED
   *   leaves an unsettled hold. Returning startOver (having sent nothing)
   *   decides again.
   * unheldParts(err, parts): what that error says of each part ({ legs }), in
   *   order: { state: "sent", result }, { state: "approved" } (proven not
   *   sent), or what is known of one in doubt: { transferId, idReused,
   *   baseline }. Needed with unheld when a call makes several payments.
   * unheldTxs(raw): the transactions an unheld token send or withdrawal made.
   */
  async function pay({ draft, gate, rail, unheld, unheldParts, unheldTxs, describe, claims = {}, retryOf, again = false, transferId }) {
    const { max: _max, ...rest } = draft;
    const intent = buildIntent(rest);
    if (transferId !== undefined) {
      if (typeof transferId !== "string" || !UUID_RE.test(transferId)) throw fail("BAD_INPUT", "transferId must be a UUID string.", { field: "transferId" });
      const parts = buildParts(intent, "pending");
      if (parts.length !== 1 || !usesId(intent, parts[0])) throw fail("BAD_INPUT", "transferId applies only to a call that makes one sats payment.", { field: "transferId" });
    }
    if (unheld && !unheldParts && buildParts(intent, "pending").length !== 1) throw fail("BAD_INPUT", "payment-holds: unheld needs unheldParts for a call that makes several payments.", { field: "unheld" });
    const args = { draft: intent, keys: sameKeys(intent), gate, rail, unheld, unheldParts, unheldTxs, describe, claims, retryOf, again, transferId: transferId?.toLowerCase(), paid: [] };
    const checked = { seen: new Set(), conflicts: new Map() };
    try {
      for (let i = 0; i < MAX_ROUNDS; i++) {
        const r = await round(args, checked);
        if (r !== RESTART) return r;
      }
      throw fail("CONCURRENT_PAYMENT_ATTEMPT", "The holds for this payment kept changing while this call ran. Nothing was sent by this call.");
    } catch (err) {
      throw args.paid.length ? afterPaying(err, args.paid) : err;
    }
  }

  /**
   * Look once more at a payment that was given up on: every part that was
   * tried. True if the hold now reads `sent`: all of it was paid (row 22).
   * Never sends.
   */
  async function recheck(id, rail) {
    const all = await readAll();
    const hold = all.find((h) => h.id === id);
    if (!hold) throw noSuch(id);
    for (const [i, p] of hold.parts.entries()) if (p.state !== "sent" && p.sender) await check(all, hold, i, rail);
    return (await readAll()).find((h) => h.id === id)?.state === "sent";
  }

  // --- Answers ---

  const noSuch = (id) => fail("BAD_INPUT", `There is no hold ${JSON.stringify(id)}.`, { field: "id" });
  const needWords = (userSaid) => {
    if (typeof userSaid !== "string" || !userSaid.trim()) {
      throw fail("BAD_INPUT", "userSaid must be the user's own words.", {
        field: "userSaid", nextStep: "Nothing changed. Show the user the question and wait for their own message; pass what they said.",
      });
    }
    return userSaid.trim();
  };
  const change = (id, fn) => locked(async () => {
    const all = await readAll();
    const hold = all.find((h) => h.id === id);
    if (!hold) throw noSuch(id);
    if (hold.approver !== "chat") throw fail("BAD_INPUT", `Hold ${id} is answered on the phone.`, { field: "id" });
    const now = clock();
    await fn(hold, all, now);
    return hold;
  });
  const cantAnswer = (hold, verb) => {
    if (hold.why === "superseded" && hold.state === "closed") {
      return fail("APPROVAL_SUPERSEDED", `Hold ${hold.id} is out of date: the payment has changed since. Nothing was approved.`, { holdId: hold.id });
    }
    if (hold.state === "sent") return fail("PAYMENT_ALREADY_SETTLED", `Hold ${hold.id} was already paid.`, { holdId: hold.id, transferId: hold.parts[0].result?.transferId });
    return fail("BAD_INPUT", `Hold ${hold.id} is ${hold.state}${hold.why ? ` (${hold.why})` : ""}; it can't be ${verb}.`, {
      field: "id", holdId: hold.id, nextStep: "Nothing changed. Make the same payment call again: it says where the payment stands, or asks afresh.",
    });
  };

  /** Record the user's yes (row 2), or renew it for a try in doubt that has an id. Returns the hold. */
  async function approve(id, { userSaid } = {}) {
    const words = needWords(userSaid);
    return await change(id, async (hold, all, now) => {
      if (hold.state === "approved" && hold.approvedUntil > now) return;
      const newer = all.some((h) => h.createdAt > hold.createdAt && h.state !== "closed" && h.sameKeys.some((k) => hold.sameKeys.includes(k)));
      if (hold.state === "closed" && hold.why === "declined" && now - hold.closedAt < DECLINED_REVIVES_MS) {
        if (newer) throw fail("APPROVAL_SUPERSEDED", `Hold ${id} is out of date: there is a newer one for this payment. Nothing was approved.`, { holdId: id });
        for (const p of hold.parts) if (p.state === "closed") p.state = "approved";
      } else if (hold.state === "pending") {
        for (const p of hold.parts) if (p.state === "pending") p.state = "approved";
      } else if (!(hold.state === "unsettled" && hold.parts.every((p) => p.state !== "unsettled" || usesId(hold.intent, p)))) {
        throw cantAnswer(hold, "approved");
      }
      const until = cutToInvoice(hold, now + APPROVED_MS);
      if (until <= now) throw expired({ holdId: id });
      Object.assign(hold, { approvedUntil: until, approvedAt: now, userSaid: words, why: null });
      delete hold.closedAt;
      await save(hold);
    });
  }

  /** Record a no (row 3). Also takes back a yes that hasn't been used. */
  const decline = (id, { userSaid } = {}) => change(id, async (hold, _all, now) => {
    if (!["pending", "approved"].includes(hold.state)) throw cantAnswer(hold, "declined");
    close(hold, "declined", now);
    if (userSaid !== undefined) hold.userSaid = needWords(userSaid);
    await save(hold);
  });

  /** The agent takes its own question back. Not a no from the user, so the same call may ask again. */
  const withdrawQuestion = (id) => change(id, async (hold, _all, now) => {
    if (hold.state !== "pending") return;
    close(hold, "superseded", now);
    await save(hold);
  });

  /** Never send this one again (row 21), on the user's words, from ten minutes after its last try began. */
  async function forget(id, { userSaid } = {}) {
    const words = needWords(userSaid);
    return await change(id, async (hold, _all, now) => {
      if (hold.state !== "unsettled") throw cantAnswer(hold, "forgotten");
      if (hold.parts.some((p) => p.state === "unsettled" && now - began(p) < GIVE_UP_MS)) {
        throw committed(hold, `Hold ${id} began under ten minutes ago and may still settle. It wasn't forgotten.`, AGAIN_LATER);
      }
      close(hold, "forgotten", now, ["pending", "approved", "unsettled"]);
      hold.userSaid = words;
      await save(hold);
    });
  }

  /** Make someone known without a payment: fewer questions, so it needs the user's words. false: they already were. */
  async function addKnown({ network, kind, id }, { userSaid } = {}) {
    const payee = { network, ...checkedPayee(network, { kind, id }) };
    return await locked(async () => {
      if ((await readKnown()).some((k) => samePayee(k, payee))) return false;
      if (typeof userSaid !== "string" || !userSaid.trim()) {
        throw fail("LIMIT_CHANGE_NEEDS_USER", "Making someone known ends the question before paying them, which loosens the user's limits and needs the user's own words. Nothing changed.");
      }
      return await know([payee]);
    });
  }

  /** They count as new again, also once a payment to them that is still open goes through. false: they weren't known. */
  const removeKnown = ({ network, kind, id }) => {
    const payee = { network, ...checkedPayee(network, { kind, id }) };
    return locked(async () => {
      const known = await readKnown();
      for (const h of await readAll()) {
        if (h.state === "sent" || h.dontRemember || !(h.reasons.includes("new_recipient") || h.parts.some((p) => p.agreed)) || !h.intent.legs.some((l) => samePayee({ network: h.intent.network, ...l.to }, payee))) continue;
        h.dontRemember = true;
        await save(h);
      }
      const rest = known.filter((k) => !samePayee(k, payee));
      if (rest.length < known.length) await writeKnown(rest);
      return rest.length < known.length;
    });
  };

  return {
    dir,
    pay,
    /** Who counts as known, oldest first: [{ network, kind, id }]. Throws APPROVALS_UNREADABLE. */
    known: readKnown,
    addKnown,
    removeKnown,
    approve,
    decline,
    forget,
    withdrawQuestion,
    recheck,
    /** Whether a process is sending this hold's payment right now. */
    sending: (hold) => hold.parts.some((p) => p.state === "unsettled" && isLive(p.sender)),
    /** Close every question and every unused yes: the wallet they are about is being retired (rotate). Returns how many. */
    closeOpen: () => locked(async () => {
      const open = (await readAll()).filter((h) => h.approver === "chat" && ["pending", "approved"].includes(h.state));
      for (const h of open) {
        close(h, "superseded", clock());
        await save(h);
      }
      return open.length;
    }),
    /** Every hold, newest first; `state` picks one state. */
    list: async ({ state } = {}) => (await readAll()).filter((h) => state === undefined || h.state === state),
    /** One hold, or null. */
    get: async (id) => (await readAll()).find((h) => h.id === id) ?? null,
    /**
     * Store a question someone else built. The same id and hash again gives
     * the stored hold; another hash under that id throws.
     */
    store: ({ holdId, intent, intentHash: hash, claims = {}, createdAt, expiresAt }) => locked(async () => {
      if (!HOLD_FILE.test(`${holdId}.json`)) throw fail("BAD_INPUT", "holdId must be h_ and 16 hex digits.", { field: "holdId" });
      for (const [field, at] of Object.entries({ createdAt, expiresAt })) {
        if (at !== undefined && !Number.isFinite(at)) throw fail("BAD_INPUT", `${field} must be a time in milliseconds.`, { field });
      }
      if (intentHash(intent) !== hash) throw fail("BAD_INPUT", "intentHash is not this intent's hash.", { field: "intentHash" });
      const all = await readAll();
      const known = all.find((h) => h.id === holdId);
      if (known) {
        if (known.intentHash !== hash) throw fail("BAD_INPUT", `Hold ${holdId} is for another payment.`, { field: "holdId" });
        return known;
      }
      if (all.filter((h) => !["sent", "closed"].includes(h.state)).length >= MAX_OPEN) throw fail("APPROVALS_FULL", "Too many payments are waiting. Nothing was stored.");
      const hold = { ...newHold(intent, { state: "pending", now: createdAt ?? clock(), all, claims }), id: holdId };
      if (expiresAt !== undefined) hold.expiresAt = Math.min(hold.expiresAt, expiresAt);
      await save(hold);
      return hold;
    }),
  };
}
