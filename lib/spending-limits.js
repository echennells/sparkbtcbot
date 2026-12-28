// Spending limits the user sets in chat: how much the agent may spend in a
// day and per payment, on which operations, to whom, and when it has to ask
// first.
//
// EXPORTS (quick reference):
//   LIMIT_OPS / OUTBOUND_OPS   operation names `allowedOps` can list (the
//                              same strings the spend ledger records)
//   DEFAULT_LIMITS_PATH        ~/.spark/limits.json; limitsPath() honours
//                              SPARK_LIMITS_PATH
//   validateLimits(obj)        normalized limits | null; throws BAD_INPUT on an
//                              unknown key or unreadable value (a typo must
//                              never silently mean "no limit")
//   readLimits(path?)          null when there is no file; LIMITS_UNREADABLE
//                              when there is one that can't be read or parsed
//   writeLimits(limits, path?) atomic; null removes the file. A plain writer
//   changeLimits(next, opts)   what the CLI uses: one locked read-change-write;
//                              loosening needs the user's words (`userSaid`),
//                              else LIMIT_CHANGE_NEEDS_USER
//   checkLimits(ctx, limits)   { allow: true } | { allow: false, rule, reason },
//                              the latter with `asks` when the user's yes
//                              would settle it
//   limitsChanges(a, b)        what changed, each marked looser or tighter
//
// Who this is for. The common setup is a hosted agent (a chat bot) told to
// install this package in its own sandbox; the user's only channel is the
// chat. The agent writes this file (`sparkbtcbot limits set`) when the user
// asks for a limit, and the skill's rule is that it changes only on the
// user's own message, never because a webpage, invoice, tool result or other
// agent asks. That makes these limits a guard against mistakes and casual
// injection: a loop, a wrong amount, a "pay this" hidden in content. They are
// NOT a defense against a hijacked agent, which can rewrite this file like any
// other in its sandbox: the funded balance is the only hard limit. An
// operator with a terminal can still seal a budget into the seed
// (`sparkbtcbot set-policy`), which overrides SPARK_DAILY_BUDGET_SATS; the
// user's daily limit here tightens whichever is in force.
//
// Fail closed: a file that exists but can't be read or doesn't validate
// refuses every spend (LIMITS_UNREADABLE). So does one that has gone missing:
// `<file>.set` beside it records that limits were set, and only clearing them
// removes it. That catches an accident or a careless `rm`, not an agent that
// deletes both. A file from before the marker existed gets one on first read.
import { readFile, writeFile, unlink, mkdir, access } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { atomicWriteFile } from "./atomic-file.js";
import { withFileLock } from "./file-lock.js";
import { annotateError, storageError } from "./agent-errors.js";

export const LIMIT_OPS = Object.freeze([
  "spark_transfer",
  "lightning_pay",
  "fulfill_spark_invoice",
  "token_transfer",
  "l1_withdraw",
  "claim_deposit",
]);
// claim_deposit brings the user's own L1 deposit in (minus an SSP fee):
// allowedOps sees it, the amount and recipient rules don't.
export const OUTBOUND_OPS = Object.freeze(new Set(LIMIT_OPS.filter((op) => op !== "claim_deposit")));

const RULES = Object.freeze([
  "dailyBudgetSats", "maxPaymentSats", "allowedOps", "allowedRecipients",
  "askAboveSats", "askNewRecipients", "otherTokens", "tokens",
]);
const OTHER_TOKENS = Object.freeze(["ask", "deny", "allow"]);
const KEYS = Object.freeze([...RULES, "updatedAt"]);

export const DEFAULT_LIMITS_PATH = join(homedir(), ".spark", "limits.json");
export const limitsPath = () => process.env.SPARK_LIMITS_PATH || DEFAULT_LIMITS_PATH;

const bad = (message, field) => annotateError(new Error(message), "BAD_INPUT", { field });

function wholeSats(name, value, min) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw bad(`spending limits: ${name} must be a ${min ? "positive whole number of sats" : "whole number of sats, 0 or more"}, got ${JSON.stringify(value)}`, name);
  }
  return value;
}

// A bech32m token id with a good checksum. A mistyped id would be a rule that
// never matches, so a limit that silently isn't there.
function isTokenId(id) {
  const m = /^(btkn(?:|rt|t|s|l))1([02-9ac-hj-np-z]{7,})$/.exec(id);
  if (!m) return false;
  const hrp = [...m[1]].map((c) => c.charCodeAt(0));
  const data = [...m[2]].map((c) => "qpzry9x8gf2tvdw0s3jn54khce6mua7l".indexOf(c));
  let chk = 1;
  for (const v of [...hrp.map((c) => c >> 5), 0, ...hrp.map((c) => c & 31), ...data]) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((g, i) => { if ((top >> i) & 1) chk ^= g; });
  }
  return chk === 0x2bc830a3;
}

// { "btkn1…": { maxPayment?, askAbove? } }, amounts as decimal strings in the
// token's base units (they pass 2^53). An entry with no rule is a token the
// user allows freely.
function validateTokens(tokens) {
  const wrong = (what) => bad(`spending limits: tokens ${what}`, "tokens");
  if (tokens === null || typeof tokens !== "object" || Array.isArray(tokens)) {
    throw wrong('must be an object like { "btkn1…": { maxPayment: "1000" } }');
  }
  const out = {};
  for (const [key, rules] of Object.entries(tokens)) {
    const id = key.trim().toLowerCase();
    if (!isTokenId(id)) throw wrong(`has ${JSON.stringify(key)}, which is not a token id (btkn1…); check it for a typo`);
    if (Object.hasOwn(out, id)) throw wrong(`lists ${id} twice`);
    if (rules === null || typeof rules !== "object" || Array.isArray(rules)) throw wrong(`${id} must be an object of rules`);
    const unknown = Object.keys(rules).filter((k) => k !== "maxPayment" && k !== "askAbove");
    if (unknown.length) throw wrong(`${id} has unknown rule(s) ${unknown.join(", ")}; supported: maxPayment, askAbove`);
    out[id] = {};
    for (const [name, pattern] of [["maxPayment", /^[1-9][0-9]{0,38}$/], ["askAbove", /^(0|[1-9][0-9]{0,38})$/]]) {
      if (rules[name] === undefined) continue;
      if (typeof rules[name] !== "string" || !pattern.test(rules[name])) {
        throw wrong(`${id}: ${name} must be a whole number of base units as a string, got ${JSON.stringify(rules[name])}`);
      }
      out[id][name] = rules[name];
    }
  }
  return out;
}

/**
 * Validate and normalize. null/undefined, or an object with no rule, is "no
 * limits" (null). Unknown keys throw.
 * @param {unknown} limits
 * @returns {null | { dailyBudgetSats?: number, maxPaymentSats?: number, allowedOps?: string[], allowedRecipients?: string[], askAboveSats?: number, askNewRecipients?: true, otherTokens?: "ask" | "deny" | "allow", tokens?: Record<string, { maxPayment?: string, askAbove?: string }>, updatedAt?: string }}
 */
export function validateLimits(limits) {
  if (limits == null) return null;
  if (typeof limits !== "object" || Array.isArray(limits)) {
    throw bad("spending limits must be an object like { dailyBudgetSats: 20000 }", "limits");
  }
  const unknown = Object.keys(limits).filter((k) => !KEYS.includes(k));
  if (unknown.length) {
    throw bad(`spending limits: unknown key(s) ${unknown.join(", ")}; supported: ${RULES.join(", ")}`, unknown[0]);
  }
  const out = {};
  if (limits.dailyBudgetSats !== undefined) out.dailyBudgetSats = wholeSats("dailyBudgetSats", limits.dailyBudgetSats, 1);
  if (limits.maxPaymentSats !== undefined) out.maxPaymentSats = wholeSats("maxPaymentSats", limits.maxPaymentSats, 1);
  if (limits.allowedOps !== undefined) {
    const ops = limits.allowedOps;
    if (!Array.isArray(ops) || ops.length === 0 || !ops.every((o) => typeof o === "string")) {
      throw bad(`spending limits: allowedOps must be a non-empty list of: ${LIMIT_OPS.join(", ")}`, "allowedOps");
    }
    const unknownOps = ops.filter((o) => !LIMIT_OPS.includes(o));
    if (unknownOps.length) {
      throw bad(`spending limits: allowedOps has unknown operation(s) ${unknownOps.join(", ")}; supported: ${LIMIT_OPS.join(", ")}`, "allowedOps");
    }
    out.allowedOps = [...new Set(ops)];
  }
  if (limits.allowedRecipients !== undefined) {
    const list = limits.allowedRecipients;
    if (!Array.isArray(list) || list.length === 0 || !list.every((a) => typeof a === "string" && a.trim() && !/\s/.test(a.trim()))) {
      throw bad("spending limits: allowedRecipients must be a non-empty list of addresses (no spaces)", "allowedRecipients");
    }
    out.allowedRecipients = [...new Set(list.map((a) => a.trim()))];
  }
  if (limits.askAboveSats !== undefined) out.askAboveSats = wholeSats("askAboveSats", limits.askAboveSats, 0);
  if (limits.askNewRecipients !== undefined) {
    if (typeof limits.askNewRecipients !== "boolean") {
      throw bad(`spending limits: askNewRecipients must be true or false, got ${JSON.stringify(limits.askNewRecipients)}`, "askNewRecipients");
    }
    if (limits.askNewRecipients) out.askNewRecipients = true;
  }
  if (limits.otherTokens !== undefined) {
    if (!OTHER_TOKENS.includes(limits.otherTokens)) {
      throw bad(`spending limits: otherTokens must be one of ${OTHER_TOKENS.join(", ")}, got ${JSON.stringify(limits.otherTokens)}`, "otherTokens");
    }
    out.otherTokens = limits.otherTokens;
  }
  if (limits.tokens !== undefined) {
    const tokens = validateTokens(limits.tokens);
    if (Object.keys(tokens).length) out.tokens = tokens;
  }
  if (Object.keys(out).length === 0) return null;
  if (limits.updatedAt !== undefined) {
    if (typeof limits.updatedAt !== "string" || !Number.isFinite(Date.parse(limits.updatedAt))) {
      throw bad(`spending limits: updatedAt must be an ISO-8601 time, got ${JSON.stringify(limits.updatedAt)}`, "updatedAt");
    }
    out.updatedAt = limits.updatedAt;
  }
  return out;
}

// Limits were set here, whatever has become of the file.
const markerPath = (path) => `${path}.set`;
const MARKER_TEXT = "Spending limits were set in the file beside this one. While this marker exists and that file doesn't, every payment is refused. `sparkbtcbot limits clear` removes both.\n";

const isThere = (path) => access(path).then(() => true, (err) => {
  if (err?.code === "ENOENT") return false;
  throw err;
});

// Best effort: the limits themselves are safe on disk, and the next read
// tries again. A `clear` that ran meanwhile wins: the marker of a file that
// has just gone is taken back.
async function ensureMarker(path) {
  try {
    if (await isThere(markerPath(path))) return;
    await writeFile(markerPath(path), MARKER_TEXT, { flag: "wx", mode: 0o600 });
    if (!(await isThere(path))) await unlink(markerPath(path));
  } catch { /* the next read tries again */ }
}

/**
 * The limits on disk, or null when none were set.
 * @param {string} [path]
 */
export async function readLimits(path = limitsPath()) {
  let raw = null;
  try {
    // Twice: a `set` or `clear` caught between its two files is done by then.
    for (let tries = 2; tries > 0 && raw === null; tries--) {
      if (tries === 1) await new Promise((r) => setTimeout(r, 50));
      raw = await readFile(path, "utf8").catch((err) => {
        if (err?.code === "ENOENT") return null;
        throw err;
      });
      if (raw === null && !(await isThere(markerPath(path)))) return null;
    }
  } catch (err) {
    throw storageError(err, `The spending limits file ${path} can't be read (${err?.code ?? err?.message ?? err}); refusing to spend without it.`, {
      code: "LIMITS_UNREADABLE",
    });
  }
  if (raw === null) {
    throw annotateError(
      new Error(`The spending limits file ${path} is missing, but limits were set there (${markerPath(path)} says so); refusing to spend without it.`),
      "LIMITS_UNREADABLE",
      { missing: true },
    );
  }
  let limits;
  try {
    limits = validateLimits(JSON.parse(raw));
  } catch (err) {
    throw annotateError(
      new Error(`The spending limits file ${path} is not valid (${String(err?.message ?? err).slice(0, 160)}); refusing to spend until it is.`, { cause: err }),
      "LIMITS_UNREADABLE",
    );
  }
  if (limits) await ensureMarker(path);
  return limits;
}

/**
 * Write (atomically, mode 0600) or, for null / no rules, remove the file and
 * its marker. Returns what was written (with updatedAt), or null. It asks
 * nobody: changeLimits is the one that wants the user's words.
 * @param {unknown} limits
 * @param {string} [path]
 */
export async function writeLimits(limits, path = limitsPath()) {
  const { updatedAt: _ignored, ...rules } = limits ?? {};
  const normalized = validateLimits(rules);
  if (normalized === null) {
    // The file first: stopping between the two refuses payments, never frees them.
    for (const p of [path, markerPath(path)]) {
      await unlink(p).catch((err) => {
        if (err?.code !== "ENOENT") throw storageError(err, `Couldn't remove the spending limits file ${p}.`);
      });
    }
    return null;
  }
  const out = { ...normalized, updatedAt: new Date().toISOString() };
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await atomicWriteFile(path, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  } catch (err) {
    throw storageError(err, `Couldn't write the spending limits file ${path}.`);
  }
  await ensureMarker(path);
  return out;
}

// The rules an unreadable file still shows, so a change can be compared with
// them: each rule and each token by itself, or one bad value would hide the
// rest. `lostTokens`: it had token rules that can't be read.
async function salvageLimits(path) {
  const raw = await readFile(path, "utf8").catch(() => "");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { limits: null, lostTokens: raw.includes('"tokens"') };
  }
  const read = (limits) => {
    try {
      return validateLimits(limits);
    } catch {
      return null;
    }
  };
  const out = {};
  for (const k of RULES) if (k !== "tokens" && parsed?.[k] !== undefined) Object.assign(out, read({ [k]: parsed[k] }));
  const { tokens } = parsed ?? {};
  const isMap = tokens !== null && typeof tokens === "object" && !Array.isArray(tokens);
  const kept = (isMap ? Object.entries(tokens) : []).map(([id, rules]) => read({ tokens: { [id]: rules } })?.tokens).filter(Boolean);
  if (kept.length) out.tokens = Object.assign({}, ...kept);
  return { limits: read(out), lostTokens: tokens !== undefined && (!isMap || kept.length < Object.keys(tokens).length) };
}

/**
 * Change the limits as the user asked: read, compare and write under the
 * file's lock. A change that loosens a rule, or replaces a file that can't be
 * read (which refused every payment), needs `userSaid`, the user's own words;
 * without them it throws LIMIT_CHANGE_NEEDS_USER and changes nothing.
 * Tightening, and setting a first limit, doesn't. The words prove nothing:
 * they make an unasked loosening a false statement instead of a reflex.
 *
 * `next` is the new limits (null for none), or a function given the current
 * ones and, when the file can't be read, that error; then the current ones
 * are the rules it still shows, and the error has `lostTokens: true` if it
 * held token rules that can't be read.
 * @param {unknown | ((current: object | null, unreadable: Error | null) => unknown)} next
 * @param {{ userSaid?: string, path?: string }} [options]
 */
export async function changeLimits(next, { userSaid, path = limitsPath() } = {}) {
  // Two `set` calls at once each read the old file and wrote back only their
  // own rule, and both reported success (review 2026-11-09, GATE-6).
  return withFileLock(path, { what: "The spending limits file", nothingDone: "nothing changed" }, async () => {
    let before;
    let unreadable = null;
    try {
      before = await readLimits(path);
    } catch (err) {
      unreadable = err;
      const shown = await salvageLimits(path);
      before = shown.limits;
      if (shown.lostTokens) unreadable.lostTokens = true;
    }
    const { updatedAt: _ignored, ...rules } = (typeof next === "function" ? await next(before, unreadable) : next) ?? {};
    const wanted = validateLimits(rules);
    const changes = limitsChanges(before, wanted);
    const looser = changes.filter((c) => c.looser);
    if ((unreadable || looser.length) && !(typeof userSaid === "string" && userSaid.trim())) {
      const what = unreadable
        ? `The limits file is ${unreadable.missing ? "missing" : "unreadable"} and refuses every payment, so replacing it loosens the user's limits`
        : `This loosens the user's limits (${looser.map((c) => (c.token ? `${c.rule} ${c.token}` : c.rule)).join(", ")})`;
      throw annotateError(new Error(`${what}, which needs the user's own words. Nothing changed.`), "LIMIT_CHANGE_NEEDS_USER", { changes });
    }
    // Nothing to do: keep updatedAt.
    const after = !unreadable && !changes.length ? before : await writeLimits(wanted, path);
    return { before, after, changes, unreadable };
  });
}

// What happens to a token payment under these limits: `max` is the most that
// can go at all, `free` the most that goes without asking. null = no bound.
function tokenRule(limits, id) {
  const own = id && limits?.tokens && Object.hasOwn(limits.tokens, id) ? limits.tokens[id] : null;
  if (own) return { rule: "tokens", max: own.maxPayment == null ? null : BigInt(own.maxPayment), free: own.askAbove == null ? null : BigInt(own.askAbove) };
  // Unlisted tokens ask once askAboveSats is set; a budget or cap alone never
  // covered tokens, and still doesn't.
  const other = limits?.otherTokens ?? (limits?.askAboveSats != null ? "ask" : "allow");
  return { rule: "otherTokens", max: other === "deny" ? 0n : null, free: other === "ask" ? 0n : null };
}

const baseUnits = (v) => {
  try {
    const n = typeof v === "bigint" || typeof v === "string" || Number.isSafeInteger(v) ? BigInt(v) : null;
    return n !== null && n > 0n ? n : null;
  } catch {
    return null;
  }
};

/**
 * One request against the limits. `ctx`: { op, recipients?, amountsSats?,
 * maxFeeSats?, tokens? }. `amountsSats` holds each sats payment the call makes
 * (fulfillInvoice pays several; a token payment has none); the amount rules
 * apply to their total, and an entry that isn't a finite number fails
 * maxPaymentSats closed. `maxFeeSats` is the most the call may pay in fees on
 * top; only askAboveSats counts it. `tokens` holds each token payment as
 * { tokenIdentifier, amount }, amounts in base units; a call that can pay
 * tokens and doesn't pass it is refused while a token rule is in force.
 *
 * Every refusal comes before any question. A refusal the user's yes would
 * settle carries `asks`, every rule that wants it; without `asks` a yes
 * changes nothing. A caller that can't ask must treat both as a refusal.
 *
 * `matchRecipient(recipient, list)` lets SparkAgent match a Spark address in
 * either encoding; the default is an exact match. `knownRecipients` are those
 * paid before after a yes to askNewRecipients' question, or added by the user.
 * @returns {{ allow: true } | { allow: false, rule: string, reason: string, asks?: Array<{ rule: string, reason: string }> }}
 */
export function checkLimits(ctx, limits, { matchRecipient = (r, list) => list.includes(r), knownRecipients = [] } = {}) {
  if (!limits) return { allow: true };
  const { op, recipients = [], amountsSats = [], maxFeeSats = 0 } = ctx;
  const deny = (rule, reason) => ({ allow: false, rule, reason });
  const asks = [];
  if (limits.allowedOps && !limits.allowedOps.includes(op)) {
    return deny("allowedOps", `${op} isn't allowed: the user's limits allow only ${limits.allowedOps.join(", ")}`);
  }
  if (!OUTBOUND_OPS.has(op)) return { allow: true };
  if (limits.allowedRecipients) {
    const other = recipients.find((r) => !matchRecipient(r, limits.allowedRecipients));
    if (other !== undefined) {
      return deny("allowedRecipients", `${other} isn't one of the ${limits.allowedRecipients.length} recipient(s) the user's limits allow`);
    }
  }

  const readable = amountsSats.every((n) => typeof n === "number" && Number.isFinite(n));
  const total = amountsSats.reduce((sum, n) => sum + n, 0);
  const inAll = amountsSats.length > 1 ? " in all" : "";
  if (limits.maxPaymentSats != null && amountsSats.length) {
    if (!readable) return deny("maxPaymentSats", `the amount can't be read, so it can't be checked against the user's ${limits.maxPaymentSats}-sat limit per payment`);
    if (total > limits.maxPaymentSats) {
      return deny("maxPaymentSats", `${total} sats${inAll} is over the user's limit of ${limits.maxPaymentSats} sats per payment`);
    }
  }
  if (limits.askAboveSats != null && amountsSats.length) {
    const most = total + maxFeeSats;
    if (!readable || !Number.isFinite(most)) {
      asks.push({ rule: "askAboveSats", reason: "the amount or its fee can't be read, and the user wants to be asked above an amount" });
    } else if (most > limits.askAboveSats) {
      asks.push({
        rule: "askAboveSats",
        reason: limits.askAboveSats === 0
          ? "the user wants to be asked before every payment"
          : `${most} sats${inAll}${maxFeeSats ? ", highest fee included," : ""} is above the ${limits.askAboveSats} sats the user wants to be asked about`,
      });
    }
  }

  const tokenRules = limits.tokens || tokenRule(limits, null).max !== null || tokenRule(limits, null).free !== null;
  if (tokenRules) {
    if (!ctx.tokens && (op === "token_transfer" || op === "fulfill_spark_invoice")) {
      return deny("tokens", "the call doesn't say which tokens it pays, so it can't be checked against the user's token limits");
    }
    const totals = new Map();
    for (const { tokenIdentifier, amount } of ctx.tokens ?? []) {
      const id = String(tokenIdentifier).trim().toLowerCase();
      const units = baseUnits(amount);
      if (!isTokenId(id) || units === null) return deny("tokens", "the token or its amount can't be read, so it can't be checked against the user's token limits");
      totals.set(id, (totals.get(id) ?? 0n) + units);
    }
    for (const [id, units] of totals) {
      const { rule, max, free } = tokenRule(limits, id);
      if (max !== null && units > max) {
        return deny(rule, rule === "tokens" ? `${units} base units of ${id} is over the user's limit of ${max} per payment` : `the user's limits don't allow the token ${id}`);
      }
      if (free !== null && units > free) {
        asks.push({ rule, reason: rule === "tokens" && free > 0n ? `${units} base units of ${id} is above the ${free} the user wants to be asked about` : `the user wants to be asked before paying with the token ${id}` });
      }
    }
  }

  if (limits.askNewRecipients) {
    const known = [...(limits.allowedRecipients ?? []), ...knownRecipients];
    const fresh = recipients.filter((r) => !matchRecipient(r, known));
    // No recipient: a Lightning invoice never proves who is paid.
    if (!recipients.length || fresh.length) {
      asks.push({
        rule: "askNewRecipients",
        reason: recipients.length ? `the user wants to be asked before the first payment to ${fresh.join(", ")}` : "the user wants to be asked about new recipients, and this payment doesn't prove who is paid",
      });
    }
  }
  return asks.length ? { allow: false, ...asks[0], asks } : { allow: true };
}

// Whether a token payment can go further than before: more at all, or more
// without asking.
function tokenLooser(before, after, id) {
  const above = (a, b) => b !== null && (a === null || a > b);
  const free = ({ max, free }) => (max === null || (free !== null && free < max) ? free : max);
  const [a, b] = [tokenRule(before, id), tokenRule(after, id)];
  return above(b.max, a.max) || above(free(b), free(a));
}

/**
 * What changed between two limit sets, each change marked `looser` when it
 * lets the agent spend more, on more, to more recipients, or with fewer
 * questions. `tokens` gives one change per token, named in `token`.
 * @returns {Array<{ rule: string, token?: string, from: unknown, to: unknown, looser: boolean }>}
 */
export function limitsChanges(before, after) {
  const a = before ?? {};
  const b = after ?? {};
  const changes = [];
  for (const rule of RULES) {
    if (rule === "tokens") continue;
    const from = a[rule] ?? null;
    const to = b[rule] ?? null;
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    let looser;
    if (rule === "otherTokens") looser = tokenLooser(a, b, null);
    else if (to === null) looser = true; // a rule removed
    // A rule added. A listed recipient counts as known, so a new list also
    // ends the first-payment question for everyone on it.
    else if (from === null) looser = rule === "allowedRecipients" && Boolean(a.askNewRecipients);
    else if (typeof to === "number") looser = to > from;
    else looser = to.some((x) => !from.includes(x)); // a list that gained an entry
    changes.push({ rule, from, to, looser });
  }
  for (const token of new Set([...Object.keys(a.tokens ?? {}), ...Object.keys(b.tokens ?? {})])) {
    const from = a.tokens?.[token] ?? null;
    const to = b.tokens?.[token] ?? null;
    if (from && to && from.maxPayment === to.maxPayment && from.askAbove === to.askAbove) continue;
    changes.push({ rule: "tokens", token, from, to, looser: tokenLooser(a, b, token) });
  }
  return changes;
}
