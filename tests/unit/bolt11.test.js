import { describe, it, expect } from "vitest";
import {
  invoicePaymentHashCount,
  decodeInvoiceSats,
  invoicePaymentHash,
  paymentHashMatches,
  invoiceSecondsRemaining,
  invoiceIsExpired,
  invoiceDescription,
  invoiceSparkFallback,
  invoiceSparkFallbackText,
  invoiceSparkKeyHint,
} from "../../lib/bolt11.js";
import { decodeSparkAddress, getNetworkFromSparkAddress } from "@buildonspark/spark-sdk";
import { bech32 } from "@scure/base";
import { freshInvoice } from "../helpers/bolt11.js";

// Rebuild a BOLT11 with its `f` (fallback, type 9) fields rewritten by `edit`
// (a list of each field's data words in, a list out), re-signed by freshInvoice.
function withFallbacks(bolt11, edit) {
  const { prefix, words } = bech32.decode(bolt11, 10_000);
  const tagged = words.slice(7, words.length - 104);
  const kept = [];
  const fs = [];
  for (let i = 0; i < tagged.length;) {
    const len = tagged[i + 1] * 32 + tagged[i + 2];
    const field = tagged.slice(i, i + 3 + len);
    if (tagged[i] === 9) fs.push(field.slice(3)); else kept.push(...field);
    i += 3 + len;
  }
  const fields = edit(fs).flatMap((d) => [9, Math.floor(d.length / 32), d.length % 32, ...d]);
  return freshInvoice(bech32.encode(prefix, [...words.slice(0, 7), ...kept, ...fields, ...words.slice(words.length - 104)], 10_000));
}

// A 7-day-expiry invoice from a live 2026-08-04 test (timestamp 1785852311,
// expiry 604800). Used to pin the expiry helpers at a known point in time.
const INVOICE_7D_EXPIRY =
  "lnbc200u1p48ruvhpp57pq3rhd3ukwxg8y5qdhuwkumj02uvcxsykxqh2k3gna07c4hsuhqcqzyssp57ahuxvygweykvt5d70u5tuu2j4nj98zc2l9xl8cudmf852hyrhus9q7sqqqqqqqqqqqqqqqqqqqsqqqqqysgqdqqmqz9gxqyjw5qrzjqwryaup9lh50kkranzgcdnn2fgvx390wgj5jd07rwr3vxeje0glcll64zuj6grcehyqqqqlgqqqqqeqqjq8wunu8wrddkshf9jyxf97kt7jsfzzsnze8ljdspcg90q4glw4xtj0vrs90v2589ut88hsddh902pmklzku8rlagv9atkshmrv4lrufspk3gk4t";
const INVOICE_7D_TS = 1785852311; // creation, seconds
const INVOICE_7D_EXPIRES = (INVOICE_7D_TS + 604800) * 1000; // ms

// Amount-ful sample (2,000 sats embedded) from light-bolt11-decoder's README —
// the same constant the SparkAgent lightning tests use.
const INVOICE_2000_SATS =
  "lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567";

describe("decodeInvoiceSats", () => {
  it("reads the embedded amount in whole sats", () => {
    expect(decodeInvoiceSats(INVOICE_2000_SATS)).toBe(2000);
  });
  it("returns null for undecodable input (treated as amountless downstream)", () => {
    expect(decodeInvoiceSats("lnbc1notarealinvoice")).toBe(null);
    expect(decodeInvoiceSats("")).toBe(null);
    expect(decodeInvoiceSats(undefined)).toBe(null);
  });
});

describe("invoicePaymentHash / paymentHashMatches", () => {
  it("extracts a 64-char lowercase hex payment hash", () => {
    const hash = invoicePaymentHash(INVOICE_2000_SATS);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
  it("matches case-insensitively against the checkout's echoed hash", () => {
    const hash = invoicePaymentHash(INVOICE_2000_SATS);
    expect(paymentHashMatches(INVOICE_2000_SATS, hash)).toBe(true);
    expect(paymentHashMatches(INVOICE_2000_SATS, hash.toUpperCase())).toBe(true);
  });
  it("fails CLOSED: mismatched, missing, or undecodable => false, never true", () => {
    expect(paymentHashMatches(INVOICE_2000_SATS, "ab".repeat(32))).toBe(false);
    expect(paymentHashMatches(INVOICE_2000_SATS, undefined)).toBe(false);
    expect(paymentHashMatches(INVOICE_2000_SATS, "")).toBe(false);
    expect(paymentHashMatches("lnbc1notarealinvoice", "ab".repeat(32))).toBe(false);
  });
  // Two `p` fields (hash aa…aa, then bb…bb), signed by a throwaway test key.
  // light-bolt11-decoder returns both; the SDK's decodeInvoice keeps the LAST
  // and pays under it. Reading the first let this invoice pass a checkout's
  // aa…aa binding while the payment went out under bb…bb.
  it("refuses an invoice with two payment hashes (no hash, so no match either way)", () => {
    const TWO_HASHES =
      "lnbc10u1p54twgqpp5424242424242424242424242424242424242424242424242424qpp5hwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwassp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygsctsqx6xtn594jaehtkrgmjfzdaymv0tn5punzgw907zta6k5p8l8apveqx3q5uj58avd8xnnjylgndlk9sk36ar3e4j769aghj6cm4cppd49ag";
    expect(invoicePaymentHash(TWO_HASHES)).toBe(null);
    expect(paymentHashMatches(TWO_HASHES, "aa".repeat(32))).toBe(false);
    expect(paymentHashMatches(TWO_HASHES, "bb".repeat(32))).toBe(false);
    expect(invoicePaymentHashCount(TWO_HASHES)).toBe(2);
    expect(invoicePaymentHashCount("lnbc1notarealinvoice")).toBe(null);
  });
});

// The gap the on-ramp transcript exposed: a BOLT11's clock starts at creation,
// so any delayed-payment flow (esp. the L1 on-ramp's 3-confirmation wait) must
// check the invoice can outlive the delay BEFORE committing funds.
describe("invoiceSecondsRemaining / invoiceIsExpired", () => {
  it("computes remaining life against a fixed now (7-day-expiry sample)", () => {
    const justAfterCreation = (1785852311 + 60) * 1000; // 1 min in
    const rem = invoiceSecondsRemaining(INVOICE_7D_EXPIRY, justAfterCreation);
    expect(Math.round(rem)).toBe(604800 - 60); // ~7 days minus a minute
    expect(invoiceIsExpired(INVOICE_7D_EXPIRY, justAfterCreation)).toBe(false);
  });
  it("goes negative / reports expired once past the deadline", () => {
    const oneSecondAfterExpiry = INVOICE_7D_EXPIRES + 1000;
    expect(invoiceSecondsRemaining(INVOICE_7D_EXPIRY, oneSecondAfterExpiry)).toBeLessThan(0);
    expect(invoiceIsExpired(INVOICE_7D_EXPIRY, oneSecondAfterExpiry)).toBe(true);
  });
  it("an on-ramp buffer check would ACCEPT this 7-day invoice", () => {
    const now = (1785852311 + 300) * 1000; // 5 min after creation
    expect(invoiceSecondsRemaining(INVOICE_7D_EXPIRY, now)).toBeGreaterThan(2 * 60 * 60);
  });
  it("fails closed on an undecodable invoice (null remaining, expired=true)", () => {
    expect(invoiceSecondsRemaining("lnbc1notreal")).toBe(null);
    expect(invoiceSecondsRemaining("")).toBe(null);
    expect(invoiceIsExpired("lnbc1notreal")).toBe(true); // can't read the clock => don't pay
    expect(invoiceIsExpired(undefined)).toBe(true);
  });
  // ToB F1: a non-finite clock (bad caller-supplied nowMs) must fail CLOSED,
  // not read as "not expired" via NaN comparisons all being false.
  it("fails closed on a non-finite nowMs (bad clock => expired, not open)", () => {
    expect(invoiceSecondsRemaining(INVOICE_7D_EXPIRY, NaN)).toBe(null);
    expect(invoiceSecondsRemaining(INVOICE_7D_EXPIRY, Number("not-a-date"))).toBe(null);
    expect(invoiceIsExpired(INVOICE_7D_EXPIRY, NaN)).toBe(true);
  });
  // ToB F2: expiry is the RELATIVE tag value (seconds from timestamp), not an
  // absolute epoch. At creation time, a 7-day invoice has ~604800s left — NOT
  // ~604800 + timestamp. This pins the semantics against a decoder change that
  // would flip the source to absolute and silently make every invoice look valid.
  it("treats expiry as relative seconds, never absolute epoch (fail-open guard)", () => {
    const atCreation = 1785852311 * 1000;
    const rem = invoiceSecondsRemaining(INVOICE_7D_EXPIRY, atCreation);
    expect(rem).toBeGreaterThan(604000);
    expect(rem).toBeLessThanOrEqual(604800);
    expect(rem).toBeLessThan(700000); // NOT ~1.79e9 (would be ts+expiry if absolute)
  });
});

// Two REGTEST invoices made 2026-11-28 by createLightningInvoice, one with
// includeSparkInvoice (fallback version 31) and one with includeSparkAddress
// (the key in a route hint, no invoice).
describe("invoiceSparkFallback", () => {
  const WITH_INVOICE = "lnbcrt12340n1p4s4ah0pp53f9vn22hp3s5ccl29ulq8a9ehdxw7hwz06kwpcemj4etuc7x4t0ssp5dcaztc44sqg049y6qrnpx7krskvy96wz2achrfkzk9t7768ay54qxqzjcnp4qtlyk6hxw5h4hrdfdkd4nh2rv0mwyyqvdtakr3dv6m4vvsmfshvg6rzjqgp0s738klwqef7yr8yu54vv3wfuk4psv46x5laf6l6v5x4lwwahvqqqqrusum7gtyqqqqqqqqqqqqqq9qfv9lwdcxzuntwf6rzur8wdehsemnvucxsdphwquksared568yap5wy6x2dp4v3jx5wt6w5ekkvm3v4mkx6nhd36x5cmdveuhwcfhw4uh5un6vah8xum3va485ut3xeukw6e4x34xk6pevd6nv6m4wda8gar28qc8v7twx4e8zem9dejny6rtw9u85un3xq68wwfnw9mrxutc0fux5urev3uhqamtw4urwafevah8gwt50pnxumtwx3k82vekxp68xd3e0g68v7new3ehzcmxd43kc7nvxe4hvemww9hrxmrgv34x2cfsv3khzdtk09jx5cmsxdarw7rsdf4rgeesvauk2urkwvexgct8vuek2ctn0pa85umjddmkzmtswdmkc6m2x4eqcqzpudqgwpex7cn99qyyssqv59kytsv0z35hr0ntv8zk2x9t4zdj3lkn3h9kv7nvqaapahgxw29r2vre3y4c5meqwx7yuyzy7fj52lm5pxekxjsknhhd2t36e3t5sqqnkq3pf";
  const WITH_ADDRESS = "lnbcrt12340n1p4s4ah0pp5euhadzgj4ann5e8zn669nwzp79wmad9vnvndalg80hu4kacp8jvssp5n5rtcl27tgcsuye3qe0qt4rw2c9ze5703gtqm3guqg3er8pj7glsxqzjcnp4qtlyk6hxw5h4hrdfdkd4nh2rv0mwyyqvdtakr3dv6m4vvsmfshvg6rzjqgp0s738klwqef7yr8yu54vv3wfuk4psv46x5laf6l6v5x4lwwahvqqqqrusum7gtyqqqqqqqqqqqqqq9qrzjqv3qsl0tuztwkfh2xh2ptntg6my29erdzpja3ya7h93kjgamacgy8apyqr6zgqqqq8hxk2qqae4jsqyugqcqzpudqgwpex7cn99qyyssqwhgk9clsmxwq20mau2zcgqzrz8r79vj3pqdthwnuy095u5378j5yd8pmlq4zs4fd0sxqnhval4uum0m4vjp04j8zl4zkh6rcnnhv39cqw0hrdh";
  it("reads the Spark invoice the SDK would pay, amount and all", () => {
    const s = invoiceSparkFallback(WITH_INVOICE);
    expect(s).toMatch(/^sparkrt1/);
    const fields = decodeSparkAddress(s, getNetworkFromSparkAddress(s)).sparkInvoiceFields;
    expect(fields.paymentType).toMatchObject({ type: "sats", amount: 1234 });
  });
  it("invoiceSparkKeyHint reads the wallet key an includeSparkAddress invoice carries as a route hint", () => {
    expect(invoiceSparkKeyHint(WITH_ADDRESS)).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(invoiceSparkKeyHint(INVOICE_7D_EXPIRY)).toBeNull();
    expect(invoiceSparkKeyHint("lnbc1nope")).toBeNull();
  });

  it("invoiceDescription is the payee's words, or empty", () => {
    expect(typeof invoiceDescription(INVOICE_7D_EXPIRY)).toBe("string");
    expect(invoiceDescription("lnbc1nope")).toBe("");
  });

  it("is null for an address fallback, no fallback, or garbage", () => {
    expect(invoiceSparkFallback(WITH_ADDRESS)).toBeNull();
    expect(invoiceSparkFallback(INVOICE_7D_EXPIRY)).toBeNull();
    expect(invoiceSparkFallback("lnbc1nope")).toBeNull();
    expect(invoiceSparkFallback(undefined)).toBeNull();
  });
  it("invoiceSparkFallbackText gives the field's text whatever it is, or null without one", () => {
    const key = `02${"ab".repeat(32)}`;
    const raw = freshInvoice(INVOICE_7D_EXPIRY, undefined, { sparkFallback: key });
    expect(invoiceSparkFallbackText(raw)).toBe(key);
    expect(invoiceSparkFallback(raw)).toBeNull();
    expect(invoiceSparkFallbackText(WITH_INVOICE)).toBe(invoiceSparkFallback(WITH_INVOICE));
    for (const none of [WITH_ADDRESS, INVOICE_7D_EXPIRY, "lnbc1nope", undefined]) expect(invoiceSparkFallbackText(none)).toBeNull();
  });
  it("reads only version 31 (a Spark invoice), and the LAST fallback field, as the SDK pays", () => {
    const real = invoiceSparkFallback(WITH_INVOICE);
    expect(invoiceSparkFallback(withFallbacks(WITH_INVOICE, (fs) => fs))).toBe(real); // the rebuild itself keeps it
    expect(invoiceSparkFallback(withFallbacks(WITH_INVOICE, ([d]) => [[0, ...d.slice(1)]]))).toBeNull();
    expect(invoiceSparkFallback(withFallbacks(WITH_INVOICE, ([d]) => [[0, ...d.slice(1)], d]))).toBe(real);
    expect(invoiceSparkFallback(withFallbacks(WITH_INVOICE, ([d]) => [d, [0, ...d.slice(1)]]))).toBeNull();
  });
});
