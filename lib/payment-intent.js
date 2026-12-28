// The payment intent: a small JSON object saying exactly what will leave the
// wallet, to whom, and the most it can cost. Agent and phone each build it
// from their own reading of the payment and compare hashes, so a yes covers
// one payment and nothing else.
//
// No Node and no SDK imports: this file also runs in React Native (Hermes).
// So it returns the BYTES to hash (SHA-256, lowercase hex: node:crypto here,
// @noble/hashes on the phone) and needs only a TextEncoder.
//
// EXPORTS:
//   PAYMENT_OPS               the operations an intent can describe
//   ASK_REASONS               the reasons describeIntent can explain
//   buildIntent(parts)        a checked, normalized, frozen intent. Leave
//                             `max` out before the quote (a draft: enough for
//                             sameKeyBytes), then buildIntent({ ...draft, max })
//   intentBytes(intent)       hash it for intentHash: what an approver answers
//   sameKeyBytes(intent)      one entry per key, hash each for a sameKey: how
//                             a repeated call finds the earlier payment
//   describeIntent(intent, context)  { question, untrusted } for the user
//   satsText(n, usdPerBtc)    an amount, dollars first
//   checkedPayee(network, to) a recipient that can be known, normalized
//   cleanText(value)          someone else's text, made safe to show
//   canonicalJson(value)      sorted keys, throws on anything lossy
//
// What it checks. A Lightning leg's payment hash, amount, network and expiry
// are read from the invoice itself, so an intent can't name one invoice and
// describe another. A Spark invoice, a checksum or a key's validity needs the
// SDK: the CALLER decodes those and passes what it read.
//
// intentBytes, sameKeyBytes and describeIntent take only what buildIntent
// returns (or an identical copy, e.g. read back from disk). Anything edited
// into a form buildIntent wouldn't produce throws; any other edit changes the
// hash.
import { decodeInvoiceSats, invoicePaymentHash, invoiceSecondsRemaining } from "./bolt11.js";
import { annotateError } from "./agent-errors.js";

const VERSION = 1;
const INTENT_PREFIX = "sparkbtcbot/payment-intent/v1\n";
const SAME_PREFIX = "sparkbtcbot/payment-same/v1\n";

// Per operation: who a leg can pay, whether it carries an invoice, whether
// it can move tokens, whether it can have several legs, whether it has a fee.
const OPS = Object.freeze({
  spark_transfer: { to: "spark", invoice: "never", assets: "sats" },
  lightning_pay: { to: "lightning", invoice: "always", assets: "sats", fee: true },
  fulfill_spark_invoice: { to: "spark", invoice: "always", assets: "any", many: true },
  // An output of a token batch may pay a Spark invoice.
  token_transfer: { to: "spark", invoice: "optional", assets: "token", many: true },
  l1_withdraw: { to: "l1", invoice: "never", assets: "sats", fee: true },
  l402: { to: "l402", invoice: "never", assets: "sats", fee: true },
});
export const PAYMENT_OPS = Object.freeze(Object.keys(OPS));
export const ASK_REASONS = Object.freeze(["above_limit", "new_recipient", "unlisted_token"]);

const NETWORKS = ["MAINNET", "REGTEST"];
const DATA = "[02-9ac-hj-np-z]"; // the bech32 alphabet
const KEY_RE = /^0[23][0-9a-f]{64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const AMOUNT_RE = /^(?:0|[1-9][0-9]{0,38})$/;
const ORIGIN_RE = /^https?:\/\/(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?$/;
const PATH_RE = /^\/(?:(?![?#])[\x21-\x7e])*$/;
const BASE58 = "[1-9A-HJ-NP-Za-km-z]{24,39}";
const BY_NETWORK = {
  MAINNET: { token: new RegExp(`^btkn1${DATA}+$`), l1: new RegExp(`^(?:(?:bc1|sp1q)${DATA}+|[13]${BASE58})$`), lightning: /^lnbc(?!rt)[a-z0-9]+$/, spark: new RegExp(`^spark1${DATA}+$`), address: new RegExp(`^(?:spark|sp)1(${DATA}{62})$`) },
  REGTEST: { token: new RegExp(`^btknrt1${DATA}+$`), l1: new RegExp(`^(?:(?:bcrt1|sprt1q)${DATA}+|[mn2]${BASE58})$`), lightning: /^lnbcrt[a-z0-9]+$/, spark: new RegExp(`^sparkrt1${DATA}+$`), address: new RegExp(`^(?:sparkrt|sprt)1(${DATA}{62})$`) },
};
const MAX_SATS = 2_100_000_000_000_000n;
const MAX_TOKEN_AMOUNT = (1n << 128n) - 1n;
const MAX_DECIMALS = 38; // 2^128 has 39 digits

const bad = (message, field, code = "BAD_INPUT") => annotateError(new Error(`payment intent: ${message}`), code, { field });
const isPlainObject = (v) => v !== null && typeof v === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const own = (obj, key) => (obj && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined);
const matches = (v, re) => typeof v === "string" && re.test(v);
// bech32 is written in one case or the other, never both. A mixed-case string
// is left as it is and fails its pattern.
const oneCase = (v) => (typeof v === "string" && v === v.toUpperCase() ? v.toLowerCase() : v);

function onlyKeys(obj, allowed, field) {
  if (!isPlainObject(obj)) throw bad(`${field} must be an object.`, field);
  const extra = Object.keys(obj).find((k) => !allowed.includes(k));
  if (extra !== undefined) throw bad(`${field} has an unknown field ${JSON.stringify(extra)}.`, field);
}

// A decimal string of base units. Numbers must be safe integers: 2 ** 53 + 1
// has already lost its last digit by the time it gets here.
function units(value, field, { max = MAX_SATS, zero = false } = {}) {
  const s = typeof value === "bigint" || Number.isSafeInteger(value) ? String(value) : value;
  if (!matches(s, AMOUNT_RE) || BigInt(s) > max || (!zero && s === "0")) {
    throw bad(`${field} must be a ${zero ? "" : "positive "}whole number of base units, at most ${max} (a decimal string, a bigint or a safe integer).`, field);
  }
  return s;
}

/**
 * Keys sorted, no whitespace. Throws on anything JSON.stringify would change
 * or drop (undefined, fractions, bigints, Dates), because a hash of a lossy
 * encoding covers something other than what was meant.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  return canon(value, "$", 0);
}

function canon(v, path, depth) {
  const no = (why) => bad(`${path}: ${why}`, path);
  if (depth > 32) throw no("nested too deeply.");
  if (v === null || typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw no(`numbers must be safe integers, got ${v}.`);
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${Array.from(v, (x, i) => canon(x, `${path}[${i}]`, depth + 1)).join(",")}]`;
  if (!isPlainObject(v)) throw no("only plain objects, arrays, strings, integers, booleans and null can be hashed.");
  if (Object.getOwnPropertySymbols(v).length) throw no("symbol keys can't be hashed.");
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k], `${path}.${k}`, depth + 1)}`).join(",")}}`;
}

function buildRecipient(op, to, net, field) {
  onlyKeys(to, ["kind", "id"], field);
  const { kind } = to;
  if (kind !== OPS[op].to) throw bad(`${op} pays a recipient of kind ${JSON.stringify(OPS[op].to)}, got ${JSON.stringify(kind)}.`, field);
  let id = to.id;
  let ok;
  if (kind === "spark" || kind === "lightning") {
    if (typeof id === "string") id = id.toLowerCase();
    ok = matches(id, kind === "spark" ? KEY_RE : HASH_RE);
  } else if (kind === "l1") {
    // Base58 is case-sensitive; only bech32 is lowercased. sp1q… and sprt1q…
    // are silent payment addresses, which a withdrawal can pay too.
    if (matches(id, /^(?:bc|tb|bcrt|sp|sprt)1/i)) id = oneCase(id);
    ok = matches(id, net.l1);
  } else {
    ok = matches(id, ORIGIN_RE);
  }
  if (!ok) throw bad(`${field}.id is not a valid ${kind} recipient on this network.`, field, "RECIPIENT_INVALID");
  return { kind, id };
}

/** { kind, id } as an intent on this network would hold it. Throws when it names nobody: a Lightning invoice never says who is paid. */
export function checkedPayee(network, to) {
  const op = PAYMENT_OPS.find((o) => OPS[o].to === to?.kind && to.kind !== "lightning");
  if (!op || !NETWORKS.includes(network)) throw bad("not a recipient that can be known.", "recipient", "RECIPIENT_INVALID");
  return buildRecipient(op, to, BY_NETWORK[network], "recipient");
}

function buildLeg(op, leg, network, i) {
  const field = `legs[${i}]`;
  const rules = OPS[op];
  const net = BY_NETWORK[network];
  onlyKeys(leg, ["asset", "amount", "to", "invoice"], field);

  const asset = leg.asset === "sats" ? "sats" : oneCase(leg.asset);
  const token = asset !== "sats";
  if (token && !matches(asset, net.token)) throw bad(`${field}.asset must be "sats" or a ${network} token id.`, field);
  if (rules.assets !== "any" && token !== (rules.assets === "token")) throw bad(`${op} can't move ${token ? "tokens" : "sats"}.`, field);

  let invoice;
  if (leg.invoice === undefined) {
    if (rules.invoice === "always") throw bad(`${field}.invoice is required for ${op}.`, field);
  } else {
    if (rules.invoice === "never") throw bad(`${op} takes no invoice.`, field);
    invoice = oneCase(leg.invoice);
    // One spelling per invoice, or a second spelling would hide a payment of
    // the first: the older sp1… and sprt1… prefixes are refused.
    if (!matches(invoice, rules.to === "lightning" ? net.lightning : net.spark)) {
      throw annotateError(new Error(`This ${rules.to === "lightning" ? "Lightning" : "Spark"} invoice is not for ${network}, or not in its standard form. Nothing was sent.`), "INVOICE_INVALID", { field });
    }
  }

  let to = leg.to;
  if (rules.to === "lightning") {
    const id = invoicePaymentHash(invoice);
    if (id === null) throw bad(`${field}.invoice can't be read, or doesn't have exactly one payment hash.`, field, "INVOICE_INVALID");
    to ??= { kind: "lightning", id };
    if (String(to?.id).toLowerCase() !== id) throw bad(`${field}.to is not this invoice's payment hash.`, field, "INVOICE_INVALID");
  }
  const out = { asset, to: buildRecipient(op, to, net, `${field}.to`) };
  if (op === "l402") {
    if (leg.amount !== undefined) throw bad("an l402 leg has no amount: the price ceiling is max.priceSats.", field);
  } else {
    out.amount = units(leg.amount, `${field}.amount`, { max: token ? MAX_TOKEN_AMOUNT : MAX_SATS });
  }
  if (invoice !== undefined) out.invoice = invoice;
  if (rules.to === "lightning") {
    const sats = decodeInvoiceSats(invoice);
    if (sats !== null && String(sats) !== out.amount) throw bad(`${field}.amount is ${out.amount} sats, but the invoice asks for ${sats}.`, field, "AMOUNT_MISMATCH");
  }
  return out;
}

function buildRail(op, rail, legs) {
  if (op === "lightning_pay") {
    onlyKeys(rail, ["route", "expiresAt"], "rail");
    if (!["lightning", "spark_fallback"].includes(rail.route)) throw bad('rail.route must be "lightning" or "spark_fallback".', "rail");
    const seconds = invoiceSecondsRemaining(legs[0].invoice, 0); // from 1970: when it expires
    if (seconds === null) throw bad("the invoice's expiry can't be read.", "rail", "INVOICE_INVALID");
    const expiresAt = seconds * 1000;
    if (rail.expiresAt !== undefined && rail.expiresAt !== expiresAt) throw bad("rail.expiresAt is not this invoice's expiry.", "rail");
    return { route: rail.route, expiresAt };
  }
  if (op === "l1_withdraw") {
    onlyKeys(rail, ["speed", "feeFrom"], "rail");
    if (!["FAST", "MEDIUM", "SLOW"].includes(rail.speed)) throw bad("rail.speed must be FAST, MEDIUM or SLOW.", "rail");
    if (rail.feeFrom !== "amount") throw bad('rail.feeFrom must be "amount".', "rail");
    return { speed: rail.speed, feeFrom: "amount" };
  }
  if (op === "l402") {
    onlyKeys(rail, ["requestHash", "method", "origin", "path", "bodyHash"], "rail");
    const { requestHash, origin, path, bodyHash } = rail;
    const method = typeof rail.method === "string" ? rail.method.toUpperCase() : rail.method;
    if (!matches(requestHash, HASH_RE) || !matches(bodyHash, HASH_RE)) throw bad("rail.requestHash and rail.bodyHash must be SHA-256 in lowercase hex.", "rail");
    if (!matches(method, /^[A-Z]{1,10}$/)) throw bad("rail.method must be an HTTP method.", "rail");
    if (origin !== legs[0].to.id) throw bad("rail.origin must be the site being paid.", "rail");
    // A query string can carry API keys, and holds are kept on disk.
    if (!matches(path, PATH_RE)) throw bad("rail.path must be the URL's path, without its query string.", "rail");
    return { requestHash, method, origin, path, bodyHash };
  }
  onlyKeys(rail, [], "rail");
  return {};
}

function buildMax(op, max, legs) {
  onlyKeys(max, op === "l402" ? ["feeSats", "priceSats"] : ["feeSats"], "max");
  const out = { feeSats: units(max.feeSats, "max.feeSats", { zero: true }) };
  if (!OPS[op].fee && out.feeSats !== "0") throw bad(`${op} has no fee: max.feeSats must be "0".`, "max");
  if (op === "l1_withdraw" && BigInt(out.feeSats) > BigInt(legs[0].amount)) throw bad("max.feeSats is more than the amount it comes out of.", "max");
  if (op === "l402") out.priceSats = units(max.priceSats, "max.priceSats");
  return out;
}

function deepFreeze(v) {
  if (v !== null && typeof v === "object") Object.values(Object.freeze(v)).forEach(deepFreeze);
  return v;
}

/**
 * @typedef {{ asset: string, amount?: string | number | bigint, to?: { kind: string, id: string }, invoice?: string }} LegInput
 * @typedef {{ v?: 1, network: "MAINNET" | "REGTEST", payer: string, op: string, legs: LegInput[], rail?: object, max?: { feeSats: string | number | bigint, priceSats?: string | number | bigint } }} IntentParts
 * @typedef {{ v: 1, network: "MAINNET" | "REGTEST", payer: string, op: string, legs: ReadonlyArray<{ asset: string, amount?: string, to: { kind: string, id: string }, invoice?: string }>, rail: Readonly<Record<string, string | number>>, max?: { feeSats: string, priceSats?: string } }} PaymentIntent
 */

/**
 * Checked and normalized: amounts become decimal strings, keys, hashes,
 * invoices and bech32 lowercase. Leg order is kept. For Lightning, `to` and
 * `rail.expiresAt` (Unix ms) come from the invoice and can be left out.
 * @param {IntentParts} parts
 * @returns {Readonly<PaymentIntent>}
 */
export function buildIntent(parts) {
  onlyKeys(parts, ["v", "network", "payer", "op", "legs", "rail", "max"], "intent");
  const { v = VERSION, network, op, legs, rail = {}, max } = parts;
  if (v !== VERSION) throw bad(`version ${JSON.stringify(v)} is not one this package reads.`, "v");
  if (!NETWORKS.includes(network)) throw bad(`network must be ${NETWORKS.join(" or ")}.`, "network");
  if (!PAYMENT_OPS.includes(op)) throw bad(`op must be one of ${PAYMENT_OPS.join(", ")}.`, "op");
  const payer = typeof parts.payer === "string" ? parts.payer.toLowerCase() : parts.payer;
  if (!matches(payer, KEY_RE)) throw bad("payer must be the paying wallet's identity public key (33 bytes, hex).", "payer");
  if (!Array.isArray(legs) || legs.length === 0 || (legs.length > 1 && !OPS[op].many)) {
    throw bad(`legs must be a list of ${OPS[op].many ? "at least one payment" : "exactly one payment"}.`, "legs");
  }
  const outLegs = Array.from(legs, (leg, i) => buildLeg(op, leg, network, i));
  const invoices = outLegs.map((l) => l.invoice).filter((x) => x !== undefined);
  if (new Set(invoices).size !== invoices.length) throw bad("the same invoice is listed twice; an invoice is paid once.", "legs");
  const intent = { v: VERSION, network, payer, op, legs: outLegs, rail: buildRail(op, rail, outLegs) };
  if (max !== undefined) intent.max = buildMax(op, max, outLegs);
  return deepFreeze(intent);
}

// The intent's canonical JSON, once it is shown to be what buildIntent makes.
function checked(intent, { draft = false } = {}) {
  const json = canonicalJson(buildIntent(intent));
  if (json !== canonicalJson(intent)) throw bad("not in the form buildIntent returns.", "intent");
  if (!draft && intent.max === undefined) throw bad("max is missing: add it with buildIntent({ ...draft, max }).", "max");
  return json;
}

const utf8 = (s) => new TextEncoder().encode(s);

/**
 * Everything, the ceilings included. SHA-256 of it is the intentHash.
 * @param {PaymentIntent} intent
 * @returns {Uint8Array}
 */
export function intentBytes(intent) {
  return utf8(INTENT_PREFIX + checked(intent));
}

/**
 * What stays the same when a payment is tried again: not the ceilings, the
 * paying wallet, the withdrawal speed or the Lightning route. An invoice is
 * its own key, without the amount, because it is paid once; everything else
 * has one key over all its legs, in whatever order they were given. SHA-256 of each is a sameKey. Takes a draft.
 * @param {PaymentIntent} intent
 * @returns {Uint8Array[]}
 */
export function sameKeyBytes(intent) {
  checked(intent, { draft: true });
  const { v, network, op, legs, rail } = intent;
  const key = (same) => utf8(SAME_PREFIX + canonicalJson({ v, network, ...same }));
  const keys = legs.filter((l) => l.invoice !== undefined).map((l) =>
    // A Spark invoice paid as a token batch output is the same invoice.
    l.to.kind === "lightning"
      ? key({ op, legs: [{ once: l.to.id }] })
      : key({ op: "fulfill_spark_invoice", legs: [{ once: l.invoice }] }));
  if (legs.some((l) => l.invoice === undefined)) keys.push(key({ op, legs: [...legs].sort((a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : 1)), ...(op === "l402" ? { rail } : {}) }));
  return keys;
}

// --- The question ---

// Invisible and direction-changing characters (Unicode category Cf, the line
// separators and the blank Hangul fillers), from the phone protocol's text
// rules. Spelled out so no engine needs Unicode property tables.
const UNSAFE_TEXT = new RegExp(
  "[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u0600-\\u0605\\u061c\\u06dd\\u070f\\u0890\\u0891\\u08e2\\u115f\\u1160\\u180e\\u200b\\u200c\\u200e\\u200f\\u2028-\\u202e" +
  "\\u2060-\\u2064\\u2066-\\u206f\\u3164\\ufeff\\uffa0\\ufff9-\\ufffb\\u{110bd}\\u{110cd}\\u{13430}-\\u{1343f}\\u{1bca0}-\\u{1bca3}" +
  "\\u{1d173}-\\u{1d17a}\\u{e0001}\\u{e0020}-\\u{e007f}\\u{d800}-\\u{dfff}]", "gu");
const QUOTES = /["'`\u00b4\u2018-\u201f\u2032-\u2037\u00ab\u00bb\u2039\u203a\u300c-\u300f\uff02\uff07\uff40]/g;
const MAX_TEXT_CHARS = 80;

/**
 * Text a payee, a merchant or a token issuer wrote: one line, at most 80
 * characters, no quotes, backticks or invisible characters. "" when nothing
 * is left.
 * @param {unknown} value
 * @returns {string}
 */
export function cleanText(value) {
  if (typeof value !== "string") return "";
  const s = value.replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, " ").replace(UNSAFE_TEXT, "").replace(QUOTES, "").replace(/\s+/g, " ").trim();
  const chars = [...s];
  return chars.length > MAX_TEXT_CHARS ? `${chars.slice(0, MAX_TEXT_CHARS - 1).join("")}…` : s;
}

const group = (digits) => String(digits).replace(/\B(?=(\d{3})+$)/g, ",");
const count = (n, noun) => `${group(n)} ${noun}${String(n) === "1" ? "" : "s"}`;

/** "$20 (25,000 sats)", or "25,000 sats" when no price is known. */
export function satsText(amount, usdPerBtc) {
  const sats = count(amount, "sat");
  if (!(Number.isFinite(usdPerBtc) && usdPerBtc > 0) || String(amount) === "0") return sats;
  const usd = (Number(amount) * usdPerBtc) / 100_000_000;
  if (usd < 0.01) return `under $0.01 (${sats})`;
  const [whole, cents] = usd.toFixed(2).split(".");
  return `$${group(whole)}${cents === "00" ? "" : `.${cents}`} (${sats})`;
}

// The base units are always shown: decimals come from the token's issuer.
function tokenAmount(amount, asset, tokenDecimals) {
  const decimals = own(tokenDecimals, asset);
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) return `${count(amount, "base unit")} of token ${asset}`;
  const padded = String(amount).padStart(decimals + 1, "0");
  const whole = group(padded.slice(0, padded.length - decimals));
  const frac = padded.slice(padded.length - decimals).replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} of token ${asset} (${count(amount, "base unit")})`;
}

const amountText = (amount, asset, c) => (asset === "sats" ? satsText(amount, c.usdPerBtc) : tokenAmount(amount, asset, c.tokenDecimals));

// A Spark leg binds a key; people know addresses. The caller's address is
// shown only if it holds that key: its payload is 0a21 and then the key.
function sparkRecipient(leg, address, network) {
  if (address === undefined) return `the Spark wallet with key ${leg.to.id}`;
  const shown = oneCase(address);
  const data = BY_NETWORK[network].address.exec(shown)?.[1];
  const bits = [...(data ?? "")].map((c) => "qpzry9x8gf2tvdw0s3jn54khce6mua7l".indexOf(c).toString(2).padStart(5, "0")).join("");
  const hex = (bits.match(/.{4}/g) ?? []).map((b) => parseInt(b, 2).toString(16)).join("");
  if (!hex.startsWith(`0a21${leg.to.id}`)) throw bad("an address in the question doesn't belong to the wallet being paid.", "addresses", "RECIPIENT_INVALID");
  return shown;
}

function totals(legs) {
  const out = new Map();
  for (const l of legs) out.set(l.asset, (out.get(l.asset) ?? 0n) + BigInt(l.amount ?? 0));
  return out;
}

function reasonText(reason, intent, c) {
  if (reason === "above_limit") {
    // The user's own number, which doesn't move with the price: no dollars.
    // Of several tokens, the one that is over its limit.
    const limits = [...totals(intent.legs)].map(([asset, total]) => {
      const value = asset === "sats" ? c.limits?.askAboveSats : own(own(c.limits?.tokens, asset), "askAbove");
      return value === undefined || value === null ? null : { asset, total, limit: units(value, "limits", { zero: true, max: MAX_TOKEN_AMOUNT }) };
    }).filter(Boolean);
    const over = limits.find((l) => l.asset !== "sats" && l.total > BigInt(l.limit)) ?? limits.find((l) => l.asset === "sats");
    if (!over) throw bad("above_limit needs the limit it is about, in context.limits.", "limits");
    const { asset, limit } = over;
    if (limit === "0") return `you told me to check with you before every ${asset === "sats" ? "payment" : "payment in this token"}`;
    return `you told me to check with you above ${asset === "sats" ? satsText(limit) : tokenAmount(limit, asset, c.tokenDecimals)}`;
  }
  if (reason === "new_recipient") {
    return intent.op === "lightning_pay"
      ? "you told me to check with you before paying someone new, and a Lightning invoice doesn't show who that is"
      : "you told me to check with you before paying someone new";
  }
  if (reason === "unlisted_token") return "you haven't set a limit for this token";
  throw bad(`unknown reason ${JSON.stringify(reason)}; use one of ${ASK_REASONS.join(", ")}.`, "reasons");
}

// What the payment is, the most it can cost, and what can't be checked.
function paymentText(intent, c) {
  const { op, network, legs, max } = intent;
  const [first] = legs;
  const maxFee = BigInt(max.feeSats);
  const sats = (n) => satsText(n, c.usdPerBtc);
  const quoted = (value, ceiling, field) => {
    if (value === undefined) return null;
    const n = units(value, field, { zero: true });
    if (BigInt(n) > BigInt(ceiling)) throw bad(`${field} is above its ceiling in the intent.`, field);
    return n;
  };

  if (op === "l1_withdraw") {
    const fee = quoted(c.feeSats, max.feeSats, "feeSats");
    return `Send ${amountText(first.amount, "sats", c)} by on-chain Bitcoin to ${first.to.id}? ` +
      `The fee ${fee === null ? "" : `is about ${sats(fee)} and `}comes out of that, at most ${sats(maxFee)}, ` +
      `so they receive at least ${sats(BigInt(first.amount) - maxFee)}.`;
  }
  if (op === "lightning_pay") {
    return `Pay ${amountText(first.amount, "sats", c)} to the Lightning invoice with payment hash ${first.to.id}? ` +
      `The fee is at most ${sats(maxFee)}, so it costs at most ${sats(BigInt(first.amount) + maxFee)}. ` +
      "I can't verify who is behind this invoice.";
  }
  if (op === "l402") {
    const price = quoted(c.priceSats, max.priceSats, "priceSats");
    return `Pay ${first.to.id} for one ${intent.rail.method} request${c.requestDetails ? ", plus request details" : ""}? ` +
      `The price is ${price === null ? "" : `${sats(price)}, `}at most ${sats(max.priceSats)}, ` +
      `and the fee is at most ${sats(maxFee)}, so it costs at most ${sats(BigInt(max.priceSats) + maxFee)}.`;
  }

  const lines = legs.map((l, i) =>
    `${amountText(l.amount, l.asset, c)} to ${sparkRecipient(l, c.addresses?.[i], network)}${l.invoice !== undefined ? " (a Spark invoice)" : ""}`);
  if (legs.length === 1) return `Send ${lines[0]}? There is no fee.`;
  return `Send these ${legs.length} payments?\n${lines.map((l, i) => `${i + 1}. ${l}`).join("\n")}\n` +
    `In total: ${[...totals(legs)].map(([asset, n]) => amountText(n, asset, c)).join("; ")}. There is no fee.`;
}

/**
 * The question for the user. It holds only what the intent says, figures the
 * caller read, and this file's own words: text written by anyone else comes
 * back in `untrusted`, cleaned, for the caller to show apart from it. For an
 * L402 purchase that includes the page's path.
 * @param {PaymentIntent} intent
 * @param {{
 *   reasons?: string[],                       ASK_REASONS: why this is asked
 *   limits?: { askAboveSats?: number | string, tokens?: Record<string, { askAbove?: string }> },
 *   usdPerBtc?: number | null,                no price, no dollar figure
 *   feeSats?: string | number | bigint,       the fee quoted now (withdrawals)
 *   priceSats?: string | number | bigint,     the price quoted now (L402)
 *   requestDetails?: boolean,                 the L402 request has a query or a body
 *   addresses?: (string | undefined)[],       each leg's Spark address, as the user knows it
 *   tokenDecimals?: Record<string, number>,   by token id; missing: base units only
 *   untrusted?: Record<string, unknown>,      e.g. { invoiceText, payeeName, tokenTicker }
 * }} [context]
 * @returns {{ question: string, untrusted: Record<string, string> }}
 */
export function describeIntent(intent, context = {}) {
  checked(intent);
  const outside = { ...context.untrusted, ...(intent.op === "l402" ? { path: intent.rail.path } : {}) };
  const untrusted = Object.fromEntries(Object.entries(outside).map(([k, v]) => [k, cleanText(v)]).filter(([, v]) => v !== ""));
  const parts = [paymentText(intent, context)];
  if (untrusted.invoiceText) parts.push("The invoice has a note from the seller.");
  const why = (context.reasons ?? []).map((r) => reasonText(r, intent, context));
  if (why.length) parts.push(`I'm asking because ${why.join(", and ")}.`);
  return { question: parts.join(" "), untrusted };
}
