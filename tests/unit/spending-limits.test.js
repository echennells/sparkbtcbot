// lib/spending-limits.js on its own: strict validation (a typo is never "no
// limit"), fail-closed reads, and which changes count as looser.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, readFile, readdir, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBech32mTokenIdentifier } from "@buildonspark/spark-sdk";
import { validateLimits, readLimits, writeLimits, changeLimits, checkLimits, limitsChanges } from "../../lib/spending-limits.js";

const token = (fill, network = "MAINNET") => encodeBech32mTokenIdentifier({ tokenIdentifier: new Uint8Array(32).fill(fill), network });
const T7 = token(7);
const T8 = token(8);

let dir;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "spending-limits-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("validateLimits", () => {
  it("normalizes, and treats no rule as no limits", () => {
    expect(validateLimits({ allowedOps: ["lightning_pay", "lightning_pay"], allowedRecipients: [" a "] }))
      .toEqual({ allowedOps: ["lightning_pay"], allowedRecipients: ["a"] });
    expect(validateLimits({})).toBeNull();
    expect(validateLimits(null)).toBeNull();
  });

  it("refuses unknown keys and unreadable values (BAD_INPUT)", () => {
    for (const bad of [{ maxPaymentsSats: 1 }, { dailyBudgetSats: 0 }, { dailyBudgetSats: 1.5 }, { dailyBudgetSats: "100" },
      { allowedOps: [] }, { allowedOps: ["withdraw"] }, { allowedRecipients: ["a b"] }, { maxPaymentSats: 1, updatedAt: "soon" }, [],
      { askAboveSats: -1 }, { askAboveSats: "5" }, { askNewRecipients: "yes" }, { otherTokens: "none" }, { tokens: [] }, { tokens: { USDB: {} } },
      { tokens: { [T7.slice(0, -1) + (T7.endsWith("q") ? "p" : "q")]: {} } }, // one letter off
      { tokens: { [T7]: { maxPayment: 5 } } }, { tokens: { [T7]: { maxPayment: "0" } } }, { tokens: { [T7]: { askAbove: "1.5" } } }, { tokens: { [T7]: { max: "5" } } }]) {
      expect(() => validateLimits(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "BAD_INPUT" }));
    }
  });

  it("takes the ask-first and token rules; askNewRecipients false is no rule", () => {
    const limits = { askAboveSats: 0, askNewRecipients: true, otherTokens: "deny", tokens: { [T7]: { maxPayment: "99999999999999999999", askAbove: "0" }, [token(1, "REGTEST")]: {} } };
    expect(validateLimits(limits)).toEqual(limits);
    expect(validateLimits({ tokens: { [T7.toUpperCase()]: {} } })).toEqual({ tokens: { [T7]: {} } });
    expect(validateLimits({ askNewRecipients: false, tokens: {} })).toBeNull();
  });
});

describe("readLimits / writeLimits", () => {
  it("round-trips with updatedAt, mode 0600; null removes the file", async () => {
    const path = join(dir, "sub", "limits.json");
    const written = await writeLimits({ maxPaymentSats: 500, updatedAt: "2000-01-01T00:00:00.000Z" }, path);
    expect(written.updatedAt).not.toBe("2000-01-01T00:00:00.000Z"); // the writer stamps it
    expect(await readLimits(path)).toEqual(written);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await writeLimits(null, path)).toBeNull();
    expect(await readLimits(path)).toBeNull();
    await writeLimits(null, path); // already gone: fine
  });

  it("an unreadable file is LIMITS_UNREADABLE, never null", async () => {
    const asDir = join(dir, "limits.json");
    await mkdir(asDir); // EISDIR, as root too
    await expect(readLimits(asDir)).rejects.toMatchObject({ code: "LIMITS_UNREADABLE", osCode: "EISDIR", retryable: "no" });
    const path = join(dir, "bad.json");
    await writeLimits({ maxPaymentSats: 1 }, path);
    await writeFile(path, "[1,2]"); // valid JSON, not limits
    await expect(readLimits(path)).rejects.toMatchObject({ code: "LIMITS_UNREADABLE" });
    expect(await readFile(path, "utf8")).toBe("[1,2]");
  });

  it("a file that has gone missing is LIMITS_UNREADABLE; clearing takes the marker too", async () => {
    const path = join(dir, "limits.json");
    await writeLimits({ maxPaymentSats: 1 }, path);
    await rm(path);
    await expect(readLimits(path)).rejects.toMatchObject({ code: "LIMITS_UNREADABLE", missing: true, nextStep: expect.stringMatching(/limits clear --user-said/) });
    await writeLimits(null, path);
    expect(await readLimits(path)).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });

  it("a file from an older version works as it is, and gets its marker on first read", async () => {
    const path = join(dir, "limits.json");
    const old = JSON.stringify({ dailyBudgetSats: 100, maxPaymentSats: 10, allowedOps: ["spark_transfer"], allowedRecipients: ["a"], updatedAt: "2026-01-01T00:00:00.000Z" });
    await writeFile(path, old);
    expect(await readLimits(path)).toEqual(JSON.parse(old));
    expect(await readFile(path, "utf8")).toBe(old);
    await rm(path);
    await expect(readLimits(path)).rejects.toMatchObject({ code: "LIMITS_UNREADABLE" });
  });
});

describe("changeLimits", () => {
  it("loosening needs the user's words; a first limit and tightening don't", async () => {
    const path = join(dir, "limits.json");
    expect(await changeLimits({ maxPaymentSats: 100 }, { path })).toMatchObject({ before: null, after: { maxPaymentSats: 100 }, unreadable: null });
    await changeLimits((now) => ({ ...now, maxPaymentSats: 50 }), { path });
    for (const userSaid of [undefined, "", "  ", true]) {
      await expect(changeLimits(null, { path, userSaid })).rejects.toMatchObject({
        code: "LIMIT_CHANGE_NEEDS_USER", retryable: "no", changes: [{ rule: "maxPaymentSats", from: 50, to: null, looser: true }],
      });
    }
    expect(await readLimits(path)).toMatchObject({ maxPaymentSats: 50 });
    expect((await changeLimits(null, { path, userSaid: "no limits please" })).after).toBeNull();
    expect(await readLimits(path)).toBeNull();
  });

  it("replacing a file that can't be read, or is missing, counts as loosening", async () => {
    const path = join(dir, "limits.json");
    await writeLimits({ maxPaymentSats: 100 }, path);
    await writeFile(path, JSON.stringify({ maxPaymentSats: 100, perHourSats: 5 }));
    await expect(changeLimits({ maxPaymentSats: 1 }, { path })).rejects.toMatchObject({ code: "LIMIT_CHANGE_NEEDS_USER" });
    await rm(path);
    await expect(changeLimits({ maxPaymentSats: 1 }, { path })).rejects.toMatchObject({ code: "LIMIT_CHANGE_NEEDS_USER" });
    const r = await changeLimits({ maxPaymentSats: 1 }, { path, userSaid: "one sat at most" });
    expect(r).toMatchObject({ after: { maxPaymentSats: 1 }, unreadable: { code: "LIMITS_UNREADABLE" } });
  });
});

describe("checkLimits", () => {
  it("allowedOps applies to inbound claims too; the amount and recipient rules don't", () => {
    const limits = { allowedOps: ["spark_transfer"], maxPaymentSats: 1, allowedRecipients: ["x"] };
    expect(checkLimits({ op: "claim_deposit" }, limits)).toMatchObject({ allow: false, rule: "allowedOps" });
    expect(checkLimits({ op: "claim_deposit", amountsSats: [100], recipients: ["y"] }, { maxPaymentSats: 1, allowedRecipients: ["x"] }))
      .toEqual({ allow: true });
  });

  it("an unreadable amount fails maxPaymentSats closed", () => {
    expect(checkLimits({ op: "fulfill_spark_invoice", amountsSats: [10, NaN] }, { maxPaymentSats: 100 }))
      .toMatchObject({ allow: false, rule: "maxPaymentSats" });
  });

  it("the amount rules take the call's total; only asking counts the fee", () => {
    const pay = (amountsSats, maxFeeSats) => ({ op: "fulfill_spark_invoice", amountsSats, maxFeeSats, tokens: [] });
    expect(checkLimits(pay([60, 60]), { maxPaymentSats: 100 })).toMatchObject({ allow: false, rule: "maxPaymentSats", reason: expect.stringMatching(/^120 sats in all/) });
    expect(checkLimits(pay([100], 5), { maxPaymentSats: 100 })).toEqual({ allow: true });
    expect(checkLimits(pay([50, 50]), { askAboveSats: 100 })).toEqual({ allow: true });
    expect(checkLimits(pay([50, 50], 1), { askAboveSats: 100 })).toMatchObject({ allow: false, asks: [{ rule: "askAboveSats" }] });
    expect(checkLimits(pay([1]), { askAboveSats: 0 }).asks).toHaveLength(1);
    expect(checkLimits(pay([NaN]), { askAboveSats: 100 }).asks).toHaveLength(1);
  });

  it("refuses before it asks, and a refusal carries no question", () => {
    const limits = { askAboveSats: 0, askNewRecipients: true, maxPaymentSats: 10, tokens: { [T7]: { maxPayment: "5" } } };
    for (const ctx of [{ amountsSats: [11] }, { amountsSats: [1], tokens: [{ tokenIdentifier: T7, amount: 6n }] }]) {
      const verdict = checkLimits({ op: "fulfill_spark_invoice", recipients: ["x"], tokens: [], ...ctx }, limits);
      expect(verdict.allow).toBe(false);
      expect(verdict.asks).toBeUndefined();
    }
    expect(checkLimits({ op: "spark_transfer", recipients: ["x"], amountsSats: [1] }, limits).asks.map((a) => a.rule)).toEqual(["askAboveSats", "askNewRecipients"]);
  });

  it("askNewRecipients: listed and known ones pass; Lightning always asks", () => {
    const limits = { askNewRecipients: true };
    const to = (...recipients) => ({ op: "spark_transfer", amountsSats: [1], recipients });
    expect(checkLimits(to("a"), limits).asks).toMatchObject([{ rule: "askNewRecipients" }]);
    expect(checkLimits(to("a"), limits, { knownRecipients: ["a"] })).toEqual({ allow: true });
    expect(checkLimits(to("a", "b"), limits, { knownRecipients: ["a"] }).asks[0].reason).toMatch(/first payment to b$/);
    expect(checkLimits(to("a"), { ...limits, allowedRecipients: ["a"] })).toEqual({ allow: true });
    expect(checkLimits({ op: "lightning_pay", amountsSats: [1] }, limits, { knownRecipients: ["a"] }).asks).toHaveLength(1);
    expect(checkLimits({ op: "claim_deposit" }, { ...limits, askAboveSats: 0 })).toEqual({ allow: true });
  });

  it("tokens: own rules, summed over the call and exact above 2^53; the rest follow otherTokens", () => {
    const pay = (...pairs) => ({ op: "token_transfer", tokens: pairs.map(([tokenIdentifier, amount]) => ({ tokenIdentifier, amount })) });
    const big = 2n ** 60n;
    const limits = { tokens: { [T7]: { maxPayment: String(big), askAbove: String(big - 1n) } } };
    expect(checkLimits(pay([T7, big - 1n]), limits)).toEqual({ allow: true });
    expect(checkLimits(pay([T7, big - 1n], [T7, 1n]), limits).asks).toMatchObject([{ rule: "tokens" }]);
    expect(checkLimits(pay([T7, String(big + 1n)]), limits)).toMatchObject({ allow: false, rule: "tokens" });
    expect(checkLimits(pay([T8, big]), limits)).toEqual({ allow: true });
    expect(checkLimits(pay([T8, 1n]), { ...limits, otherTokens: "deny" })).toMatchObject({ allow: false, rule: "otherTokens" });
    expect(checkLimits(pay([T8, 1n]), { ...limits, otherTokens: "deny" }).asks).toBeUndefined();
    // Unlisted tokens ask once askAboveSats is set, never for an older file's rules.
    expect(checkLimits(pay([T8, 1n]), { askAboveSats: 1000 }).asks).toMatchObject([{ rule: "otherTokens" }]);
    expect(checkLimits(pay([T8, 1n]), { askAboveSats: 1000, otherTokens: "allow" })).toEqual({ allow: true });
    expect(checkLimits(pay([T8, 1n]), { maxPaymentSats: 1, dailyBudgetSats: 1 })).toEqual({ allow: true });
  });

  it("a token payment it can't read is refused while a token rule is in force", () => {
    const limits = { tokens: { [T7]: { maxPayment: "5" } } };
    for (const tokens of [undefined, [{ tokenIdentifier: "07".repeat(32), amount: 1n }], [{ tokenIdentifier: T7, amount: 1.5 }], [{ tokenIdentifier: T7, amount: -1n }]]) {
      expect(checkLimits({ op: "token_transfer", tokens }, limits)).toMatchObject({ allow: false, rule: "tokens" });
    }
    expect(checkLimits({ op: "token_transfer" }, { maxPaymentSats: 1 })).toEqual({ allow: true });
  });
});

describe("limitsChanges", () => {
  it("marks raising, removing and widening as looser; the reverse as tighter", () => {
    const before = { dailyBudgetSats: 100, maxPaymentSats: 10, allowedOps: ["spark_transfer"] };
    const after = { dailyBudgetSats: 50, allowedOps: ["spark_transfer", "lightning_pay"], allowedRecipients: ["a"] };
    expect(limitsChanges(before, after)).toEqual([
      { rule: "dailyBudgetSats", from: 100, to: 50, looser: false },
      { rule: "maxPaymentSats", from: 10, to: null, looser: true },
      { rule: "allowedOps", from: ["spark_transfer"], to: ["spark_transfer", "lightning_pay"], looser: true },
      { rule: "allowedRecipients", from: null, to: ["a"], looser: false },
    ]);
    expect(limitsChanges(after, after)).toEqual([]);
  });

  it("the ask-first and token rules", () => {
    const looser = (a, b) => limitsChanges(a, b).map((c) => c.looser);
    expect(looser({ askAboveSats: 0 }, { askAboveSats: 1 })).toEqual([true]);
    expect(looser(null, { askAboveSats: 0, askNewRecipients: true })).toEqual([false, false]);
    expect(looser({ askNewRecipients: true }, null)).toEqual([true]);
    // A listed recipient is no longer asked about.
    expect(looser({ askNewRecipients: true }, { askNewRecipients: true, allowedRecipients: ["a"] })).toEqual([true]);
    expect(looser(null, { otherTokens: "ask" })).toEqual([false]);
    expect(looser({ otherTokens: "deny" }, { otherTokens: "ask" })).toEqual([true]);
    expect(looser({ askAboveSats: 5 }, { askAboveSats: 5, otherTokens: "allow" })).toEqual([true]);
    expect(looser({ askAboveSats: 5, otherTokens: "deny" }, { askAboveSats: 5 })).toEqual([true]);
    expect(looser({ otherTokens: "allow" }, { askAboveSats: 5 })).toEqual([false, false]);
    // A token's own rules against what otherTokens did for it.
    const own = (rules, rest = {}) => ({ ...rest, tokens: { [T7]: rules } });
    expect(limitsChanges({ otherTokens: "deny" }, own({ maxPayment: "5" }, { otherTokens: "deny" })))
      .toEqual([{ rule: "tokens", token: T7, from: null, to: { maxPayment: "5" }, looser: true }]);
    expect(looser({ askAboveSats: 5 }, own({ maxPayment: "5" }, { askAboveSats: 5 }))).toEqual([true]);
    expect(looser(null, own({ maxPayment: "5" }))).toEqual([false]);
    expect(looser(own({ maxPayment: "5" }), null)).toEqual([true]);
    expect(looser(own({ maxPayment: "5" }), own({ maxPayment: "6" }))).toEqual([true]);
    expect(looser(own({ maxPayment: "100", askAbove: "50" }), own({ maxPayment: "40" }))).toEqual([false]);
    expect(looser(own({ maxPayment: "100", askAbove: "50" }), own({ maxPayment: "90" }))).toEqual([true]);
  });
});
