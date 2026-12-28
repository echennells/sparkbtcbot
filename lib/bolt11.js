// BOLT11 read-only helpers for the merchant-payment flow.
//
// Thin, side-effect-free wrappers over light-bolt11-decoder, promoted to the
// library after the same three fragments were hand-rolled in every live
// merchant purchase (and in every doc example agents would copy). Decode
// errors return null/undefined rather than throwing: an unreadable invoice is
// a routine input here, and the guards (checkInvoiceAgainstQuote) are built to
// fail closed on null.
import { decode } from "light-bolt11-decoder";

// The invoice's embedded amount in whole sats (ceil of millisats), or null for
// an amountless or undecodable invoice. Feed the result straight into
// checkInvoiceAgainstQuote — its null handling refuses unbounded invoices
// whenever there is a quote or cap to enforce.
export function decodeInvoiceSats(bolt11) {
  try {
    const section = decode(bolt11)?.sections?.find((s) => s.name === "amount");
    if (!section?.value) return null;
    const sats = Math.ceil(Number(section.value) / 1000);
    return Number.isFinite(sats) && sats > 0 ? sats : null;
  } catch {
    return null;
  }
}

// The invoice's payment hash (lowercase hex), or null when undecodable.
// Policy §1: when a checkout echoes a paymentHash, require it to equal this —
// that binds the invoice to the specific order, so a swapped invoice fails
// even if its amount happens to match the quote.
// Exactly one 32-byte `p` field, or null: light-bolt11-decoder lists every
// `p` it finds and the SDK pays under the LAST, so reading the first let a
// two-hash invoice pass this check under one hash and pay under the other.
export function invoicePaymentHash(bolt11) {
  try {
    const hashes = (decode(bolt11)?.sections ?? []).filter((s) => s.name === "payment_hash");
    const hash = hashes.length === 1 ? hashes[0].value : null;
    return typeof hash === "string" && /^[0-9a-f]{64}$/i.test(hash) ? hash.toLowerCase() : null;
  } catch {
    return null;
  }
}

// How many payment_hash fields the invoice carries, or null when it doesn't
// decode. BOLT11 allows exactly one; the SDK pays under the last, while
// invoicePaymentHash refuses to pick, so a two-hash invoice has no hash to
// check a preimage against.
export function invoicePaymentHashCount(bolt11) {
  try {
    return (decode(bolt11)?.sections ?? []).filter((s) => s.name === "payment_hash").length;
  } catch {
    return null;
  }
}

// True when the checkout's echoed paymentHash matches the invoice's. Either
// side missing => false: with no hash to bind, the caller should say so, not
// silently pass.
export function paymentHashMatches(bolt11, expectedPaymentHash) {
  const actual = invoicePaymentHash(bolt11);
  if (!actual || typeof expectedPaymentHash !== "string" || !expectedPaymentHash) return false;
  return actual === expectedPaymentHash.toLowerCase();
}

// Seconds until the invoice expires (its `timestamp` + `expiry`, default 3600),
// relative to `nowMs`. NEGATIVE means already expired; null when undecodable.
// A BOLT11 is a depreciating asset: its clock starts at creation, so any flow
// that spends real time before paying (above all the L1→Spark→Lightning
// on-ramp, which waits ~3 confirmations) must check this BEFORE committing
// funds, or it strands the user with on-chain fees spent and a dead invoice.
export function invoiceSecondsRemaining(bolt11, nowMs = Date.now()) {
  // A non-finite clock (e.g. a caller's Date.parse(userInput) → NaN) must fail
  // CLOSED, not read as "not expired": NaN comparisons are all false, which
  // would sail past a buffer gate. Guard it before any arithmetic.
  if (!Number.isFinite(nowMs)) return null;
  try {
    const sections = decode(bolt11)?.sections ?? [];
    const ts = Number(sections.find((s) => s.name === "timestamp")?.value);
    if (!Number.isFinite(ts)) return null;
    // Read expiry from the raw `expiry` SECTION value — unambiguously RELATIVE
    // seconds. Do NOT use the decoder's `decoded.expiry` property: it returns
    // the relative value only through an undocumented getter-shadow in
    // light-bolt11-decoder, and a future (caret-allowed) 3.x that drops the
    // shadow would return the ABSOLUTE epoch instead, making `ts + expiry`
    // land ~decades in the future for EVERY invoice — a silent global
    // fail-open of this exact guard, introduced by a bare `npm update`.
    // Absent section => the BOLT11 default of 3600s.
    const rawExpiry = sections.find((s) => s.name === "expiry")?.value ?? 3600;
    const expiry = Number(rawExpiry);
    if (!Number.isFinite(expiry)) return null;
    return Math.floor((ts + expiry) * 1000 - nowMs) / 1000;
  } catch {
    return null;
  }
}

// True when the invoice is already expired at `nowMs`. Undecodable => true
// (fail closed: don't spend against an invoice you can't read the clock on).
export function invoiceIsExpired(bolt11, nowMs = Date.now()) {
  const rem = invoiceSecondsRemaining(bolt11, nowMs);
  return rem == null || rem <= 0;
}

// The invoice's description: the payee's own words, "" when it has none.
export function invoiceDescription(bolt11) {
  try {
    const text = decode(bolt11)?.sections?.find((s) => s.name === "description")?.value;
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

// The identity key of the Spark wallet an older Lightning invoice names, as a
// route hint under a fixed channel id (spark-sdk services/bolt11-spark.ts), or
// null. The SDK reads it only when there is no fallback field.
const SPARK_KEY_CHANNEL_ID = "f42400f424000001";
export function invoiceSparkKeyHint(bolt11) {
  try {
    const hints = (decode(bolt11)?.sections ?? []).filter((s) => s.name === "route_hint").flatMap((s) => s.value ?? []);
    return hints.find((h) => h?.short_channel_id === SPARK_KEY_CHANNEL_ID)?.pubkey ?? null;
  } catch {
    return null;
  }
}

// The Spark invoice embedded in a Lightning invoice's fallback field, or null.
// spark-sdk (services/bolt11-spark.ts parseSparkFallbackAddress) stores it as
// fallback version 31 followed by the invoice's bytes; light-bolt11-decoder
// hands an unknown version back as { tagCode, words }, the 5-bit words
// bech32-encoded under the prefix "unknown". The SDK pays the LAST `f` field,
// so this reads the last one. Only a Spark *invoice* counts here: used to ask
// the operators who paid it (querySparkInvoices); null means "can't tell".
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const SPARK_INVOICE_FALLBACK_VERSION = 31;
export function invoiceSparkFallback(bolt11) {
  const text = invoiceSparkFallbackText(bolt11);
  return text !== null && /^spark[a-z]*1[02-9ac-hj-np-z]+$/.test(text) ? text : null;
}
// The field's text whatever it is, or null when there is none: the SDK also
// pays a bare 33-byte key and the older sp1/sprt1 addresses it finds there.
export function invoiceSparkFallbackText(bolt11) {
  try {
    const sections = (decode(bolt11)?.sections ?? []).filter((s) => s.name === "fallback_address");
    const words = sections.at(-1)?.value?.words;
    if (typeof words !== "string") return null;
    const sep = words.lastIndexOf("1");
    const data = [...words.slice(sep + 1, -6)].map((c) => BECH32_CHARSET.indexOf(c));
    if (sep < 0 || data.length < 2 || data.some((v) => v < 0) || data[0] !== SPARK_INVOICE_FALLBACK_VERSION) return null;
    // 5-bit words to bytes, dropping the incomplete tail (the SDK's fromWordsLenient).
    const bytes = [];
    let acc = 0;
    let bits = 0;
    for (const v of data.slice(1)) {
      acc = (acc << 5) | v;
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((acc >> bits) & 0xff);
      }
    }
    return new TextDecoder().decode(Uint8Array.from(bytes)) || null;
  } catch {
    return null;
  }
}
