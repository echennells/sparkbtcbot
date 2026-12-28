// `sparkbtcbot rotate` on an in-memory network of fake wallets, with real
// encrypted seed files in a temp dir. The pins: a dry run moves and writes
// nothing; both seeds are on disk before a sat moves; the sweep can only go
// to the new wallet and skips the budget, limits and allowlist; an
// interrupted sweep resumes; a sealed ledger keeps its window under the new
// key; L402 holds block it; --check-old finds and sweeps late arrivals.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readdir, readFile, access, writeFile, mkdir, copyFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { saveEncryptedMnemonic, loadSeedPayload, deriveLedgerHmacKey } from "../../lib/encrypted-seed.js";
import { initSignedLedger, createSpendLedger } from "../../lib/spend-ledger.js";
import { writeLimits } from "../../lib/spending-limits.js";
import { createL402HoldStore } from "../../lib/l402-holds.js";
import { createPaymentHolds } from "../../lib/payment-holds.js";
import { TEST_IDENTITY_PUBKEY } from "../helpers/spark-address.js";
import { SparkWallet } from "@buildonspark/spark-sdk";
import { runRotate, runResume, runCheckOld, defaultDeps } from "../../skills/sparkbtcbot/scripts/rotate.js";

const PASS = "correct horse battery staple";
const exists = (p) => access(p).then(() => true, () => false);

function fakeNet() {
  const byMnemonic = new Map();
  const byAddress = new Map();
  let n = 0;
  const make = (mnemonic, { sats = 0n, tokens = {} } = {}) => {
    const id = ++n;
    const address = `spark1fake${id}`;
    const key = `02${String(id).padStart(4, "0")}${"0".repeat(60)}`; // distinct in the retired dir's 12-char prefix
    const w = {
      id, address, key, sats, tokens: new Map(Object.entries(tokens)), deposits: [], failTransfer: null, history: [],
      // Sats held but not sendable yet; they become spendable after `unlockAfterReads` balance reads.
      locked: 0n, unlockAfterReads: Infinity,
      // With `staleAfterSend`, sats this wallet sent keep showing in its own balance as locked.
      staleAfterSend: false, stale: 0n,
      getSparkAddress: async () => address,
      getIdentityPublicKey: async () => key,
      getTransfers: async (limit, offset) => ({ transfers: w.history.slice().reverse().slice(offset, offset + limit), offset }),
      getBalance: async () => {
        if (w.locked > 0n && --w.unlockAfterReads <= 0) { w.sats += w.locked; w.locked = 0n; }
        return {
        satsBalance: { available: w.sats, owned: w.sats + w.locked + w.stale, incoming: 0n },
        tokenBalances: new Map([...w.tokens].map(([t, amt]) => [t, { availableToSendBalance: amt, ownedBalance: amt, tokenMetadata: { tokenTicker: "TKN" } }])),
        };
      },
      queryStaticDepositAddresses: async () => (w.deposits.length ? ["bc1pdeposit"] : []),
      getUtxosForDepositAddress: async () => w.deposits,
      getStaticDepositAddress: vi.fn(async () => `bc1pstatic${id}`),
      transfer: vi.fn(async ({ receiverSparkAddress, amountSats }) => {
        if (w.failTransfer) throw w.failTransfer;
        const to = byAddress.get(receiverSparkAddress);
        w.sats -= BigInt(amountSats);
        to.sats += BigInt(amountSats);
        if (w.staleAfterSend) w.stale = BigInt(amountSats);
        const t = { id: `t${id}-${w.history.length}`, type: "TRANSFER", status: "TRANSFER_STATUS_COMPLETED", totalValue: amountSats,
          createdTime: new Date(), senderIdentityPublicKey: key, receiverIdentityPublicKey: to.key };
        w.history.push({ ...t, transferDirection: "OUTGOING", valueSentByWallet: amountSats, valueReceivedByWallet: 0 });
        to.history.push({ ...t, transferDirection: "INCOMING", valueSentByWallet: 0, valueReceivedByWallet: amountSats });
        return { id: t.id };
      }),
      transferTokens: vi.fn(async ({ tokenIdentifier, tokenAmount, receiverSparkAddress }) => {
        const to = byAddress.get(receiverSparkAddress);
        w.tokens.set(tokenIdentifier, w.tokens.get(tokenIdentifier) - tokenAmount);
        to.tokens.set(tokenIdentifier, (to.tokens.get(tokenIdentifier) ?? 0n) + tokenAmount);
        return "txhash";
      }),
      cleanup: async () => {},
    };
    byMnemonic.set(mnemonic, w);
    byAddress.set(address, w);
    return w;
  };
  const generateWallet = vi.fn(async () => {
    const mnemonic = generateMnemonic(wordlist);
    return { wallet: make(mnemonic), mnemonic };
  });
  return { make, byMnemonic, deps: { openWallet: async (m) => byMnemonic.get(m) ?? make(m), generateWallet } };
}

let dir;
let environment;
let out;
const report = () => out.join("");
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rotate-"));
  environment = {
    SPARK_PASSPHRASE: PASS, SPARK_NETWORK: "REGTEST", SPARK_SEED_PATH: join(dir, "seed.enc"),
    SPARK_LEAF_VAULT: "off", SPARK_LEAF_VAULT_PATH: join(dir, "vault.json"), SPARK_SPEND_LEDGER_PATH: join(dir, "ledger.json"),
    SPARK_PRIVACY: "off",
  };
  out = [];
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const opts = (net, extra = {}) => ({ deps: net.deps, out: (s) => out.push(s), log: () => {}, environment, settleWaitMs: 1, ...extra });
async function walletOnDisk(net, { sats = 0n, tokens, policy } = {}) {
  const mnemonic = generateMnemonic(wordlist);
  await saveEncryptedMnemonic({ mnemonic, passphrase: PASS, path: environment.SPARK_SEED_PATH, policy });
  return { mnemonic, wallet: net.make(mnemonic, { sats, tokens }) };
}
const retiredDirs = async () => (await readdir(join(dir, "retired")).catch(() => [])).map((d) => join(dir, "retired", d));

describe("sparkbtcbot rotate", () => {
  it("a dry run reports and moves, generates and writes nothing", async () => {
    const net = fakeNet();
    const { wallet } = await walletOnDisk(net, { sats: 5_000n });
    expect(await runRotate(opts(net))).toBe(0);
    expect(report()).toMatch(/sats\s+5000 spendable/);
    expect(report()).toMatch(/Dry run: nothing moved, nothing written\. Show the user this plan; run `sparkbtcbot rotate --execute` only on their yes\./);
    expect(net.deps.generateWallet).not.toHaveBeenCalled();
    expect(wallet.transfer).not.toHaveBeenCalled();
    expect(wallet.getStaticDepositAddress).not.toHaveBeenCalled(); // asking can create one at the operators (ROT-10)
    expect(await exists(`${environment.SPARK_SEED_PATH}.next`)).toBe(false);
    expect(await retiredDirs()).toEqual([]);
  });

  it("--execute: both seeds kept, everything swept to the new wallet only, seed.enc is the new one", async () => {
    const net = fakeNet();
    const { mnemonic: oldWords, wallet: old } = await walletOnDisk(net, { sats: 5_000n, tokens: { btkn1abc: 7n } });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);

    const newWords = (await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic;
    expect(newWords).not.toBe(oldWords);
    const fresh = net.byMnemonic.get(newWords);
    expect(old.transfer.mock.calls.map((c) => c[0].receiverSparkAddress)).toEqual([fresh.address]);
    expect(old.transferTokens.mock.calls.map((c) => c[0].receiverSparkAddress)).toEqual([fresh.address]);
    expect({ old: old.sats, fresh: fresh.sats, token: fresh.tokens.get("btkn1abc") }).toEqual({ old: 0n, fresh: 5_000n, token: 7n });

    const [retired] = await retiredDirs();
    expect((await loadSeedPayload({ passphrase: PASS, path: join(retired, "seed.enc") })).mnemonic).toBe(oldWords);
    expect(JSON.parse(await readFile(join(retired, "manifest.json"), "utf8"))).toMatchObject({
      sparkAddress: old.address, staticDepositAddress: `bc1pstatic${old.id}`, sweptSats: "5000", successor: { sparkAddress: fresh.address },
    });
    expect(await exists(`${environment.SPARK_SEED_PATH}.next`)).toBe(false);
    expect(await exists(`${environment.SPARK_SEED_PATH}.rotation.json`)).toBe(false);
    expect(report()).toMatch(/The recovery words are NEW\. The old words no longer hold the money/);
    // A chat-only user's backup would go through the chat the old words leaked in.
    expect(report()).toMatch(/If they can only reach you through this chat, don't offer the new words as their\s+backup/);
    expect(report()).toMatch(/rotate --check-old/);
  });

  it("the sweep goes around the user's limits, the allowlist file and the budget (it only moves their own money)", async () => {
    const net = fakeNet();
    await walletOnDisk(net, { sats: 50_000n });
    await writeLimits({ allowedOps: ["lightning_pay"], maxPaymentSats: 1, dailyBudgetSats: 10 });
    environment.SPARK_DAILY_BUDGET_SATS = "10";
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const fresh = net.byMnemonic.get((await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic);
    expect(fresh.sats).toBe(50_000n);
    expect(await exists(environment.SPARK_SPEND_LEDGER_PATH)).toBe(false); // nothing was counted
    // The limits are a file, not the wallet: the new wallet keeps them.
    expect(JSON.parse(await readFile(process.env.SPARK_LIMITS_PATH, "utf8"))).toMatchObject({ maxPaymentSats: 1 });
  });

  it("refuses while an L402 purchase is held (its payment can't be settled from a new wallet)", async () => {
    const net = fakeNet();
    await walletOnDisk(net, { sats: 5_000n });
    await createL402HoldStore().put("GET https://api.example/x", { method: "GET", host: "api.example", path: "/x", state: "held", invoice: "lnbc1", macaroon: "m" });
    await expect(runRotate(opts(net, { execute: true }))).rejects.toThrow(/1 unfinished L402 purchase\(s\).*forgetL402 on the user's say-so.*Nothing changed/);
    expect(await retiredDirs()).toEqual([]);
  });

  // Holds made by the store itself.
  let made = 0;
  const pay = (reasons, send) => createPaymentHolds().pay({
    draft: { network: "REGTEST", payer: TEST_IDENTITY_PUBKEY, op: "spark_transfer", legs: [{ asset: "sats", amount: 700 + made, to: { kind: "spark", id: TEST_IDENTITY_PUBKEY } }] },
    gate: () => ({ max: { feeSats: "0" }, reasons }), rail: { check: async () => ({ state: "none" }), send },
  }).catch((e) => e);
  const lost = async () => { throw new Error("socket hang up"); };
  async function hold(state) {
    made++;
    const { holdId } = await pay(state === "unsettled" ? [] : ["new_recipient"], lost);
    if (state === "approved") await createPaymentHolds().approve(holdId, { userSaid: "yes" });
    return { id: holdId };
  }
  // An approved payment whose send hangs until end().
  async function sendingNow() {
    await hold("approved");
    let end;
    let call;
    await new Promise((begun) => { call = pay(["new_recipient"], () => new Promise((_, no) => { end = () => no(new Error("socket hang up")); begun(); })); });
    return { call, end: () => end() };
  }
  const leave = { execute: true, leaveUnsettled: true, userSaid: "rotate anyway, the words leaked" };

  it("refuses while a payment is unsettled, and names it; nothing is written", async () => {
    const net = fakeNet();
    await walletOnDisk(net, { sats: 5_000n });
    const { id } = await hold("unsettled");
    for (const execute of [false, true]) {
      const err = await runRotate(opts(net, { execute })).catch((e) => e);
      expect(err.message).toMatch(/1 payment\(s\) of this wallet aren't settled.*Nothing changed/s);
      expect(err.message).toContain(id);
      expect(err.message).toMatch(/--leave-unsettled --user-said/);
    }
    expect(net.deps.generateWallet).not.toHaveBeenCalled();
    expect(await retiredDirs()).toEqual([]);
  });

  it("--leave-unsettled rotates on the user's words, lists what it leaves, and keeps those records", async () => {
    const net = fakeNet();
    await walletOnDisk(net, { sats: 5_000n });
    const { id } = await hold("unsettled");
    await createL402HoldStore().put("GET https://api.example/x", { method: "GET", host: "api.example", path: "/x", state: "held", invoice: "lnbc1", macaroon: "m" });
    expect(await runRotate(opts(net, leave))).toBe(0);
    expect(report()).toMatch(new RegExp(`Not settled, and left that way:\n  payment ${id}, may have gone through: Send 7\\d\\d sats`));
    expect(report()).toContain("L402 purchase GET api.example/x, held");
    expect(await createPaymentHolds().get(id)).toMatchObject({ state: "unsettled" });
    expect(await createL402HoldStore().list()).toHaveLength(1);
    const [retired] = await retiredDirs();
    expect(JSON.parse(await readFile(join(retired, "manifest.json"), "utf8")).leftUnsettled).toEqual({ userSaid: leave.userSaid, holds: [id], l402: 1 });
  });

  it("--leave-unsettled still waits for a send that is running, and gives up without changing anything", async () => {
    const net = fakeNet();
    await walletOnDisk(net, { sats: 5_000n });
    const { call, end } = await sendingNow();
    await expect(runRotate(opts(net, { ...leave, sendWaitMs: 5 }))).rejects.toThrow(/still being sent.*Nothing changed/s);
    expect(net.deps.generateWallet).not.toHaveBeenCalled();
    end();
    await call;
    expect(await runRotate(opts(net, { ...leave, sendWaitMs: 5 }))).toBe(0);
  });

  it("closes open questions and unused yeses: they are about the wallet being retired", async () => {
    const net = fakeNet();
    await walletOnDisk(net, { sats: 5_000n });
    const ids = [(await hold("pending")).id, (await hold("approved")).id];
    expect(await runRotate(opts(net))).toBe(0); // a dry run closes nothing
    expect(await createPaymentHolds().list({ state: "closed" })).toEqual([]);
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    for (const id of ids) expect(await createPaymentHolds().get(id)).toMatchObject({ state: "closed", why: "superseded" });
  });

  it("an interrupted sweep leaves both seeds on disk, and --resume finishes it", async () => {
    const net = fakeNet();
    const { mnemonic: oldWords, wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    old.failTransfer = new Error("deadline exceeded");
    expect(await runRotate(opts(net, { execute: true }))).toBe(1);
    expect(report()).toMatch(/Both seeds are on disk and complete\. Run `sparkbtcbot rotate --resume`/);
    expect((await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic).toBe(oldWords);
    expect(await exists(`${environment.SPARK_SEED_PATH}.next`)).toBe(true);
    await expect(runRotate(opts(net))).rejects.toThrow(/A rotation was interrupted.*rotate --resume/);

    old.failTransfer = null;
    out = [];
    expect(await runResume(opts(net))).toBe(0);
    const newWords = (await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic;
    expect(newWords).not.toBe(oldWords);
    expect(net.byMnemonic.get(newWords).sats).toBe(5_000n);
    expect(old.sats).toBe(0n);
    expect(await exists(`${environment.SPARK_SEED_PATH}.next`)).toBe(false);
  });

  // ROT-1: a token that won't move used to throw out of the sweep after the
  // sats had gone, so every --resume failed, seed.enc stayed on the leaked
  // wallet, and the tokens after it never moved.
  it("a token that can't move doesn't hold the rotation: the rest moves, it's reported, and --check-old --sweep retries it", async () => {
    const net = fakeNet();
    const { mnemonic: oldWords, wallet: old } = await walletOnDisk(net, { sats: 5_000n, tokens: { btkn1frozen: 3n, btkn1worth: 9n } });
    const move = old.transferTokens.getMockImplementation();
    let frozen = true;
    old.transferTokens.mockImplementation(async (a) => {
      if (frozen && a.tokenIdentifier === "btkn1frozen") throw new Error("token output is frozen");
      return move(a);
    });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);

    const newWords = (await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic;
    expect(newWords).not.toBe(oldWords);
    const fresh = net.byMnemonic.get(newWords);
    expect({ sats: fresh.sats, worth: fresh.tokens.get("btkn1worth"), frozenLeft: old.tokens.get("btkn1frozen") }).toEqual({ sats: 5_000n, worth: 9n, frozenLeft: 3n });
    const [retired] = await retiredDirs();
    const manifest = JSON.parse(await readFile(join(retired, "manifest.json"), "utf8"));
    expect(manifest.sweptTokens).toEqual([{ tokenIdentifier: "btkn1worth", amount: "9", ticker: "TKN" }]);
    expect(manifest.tokensLeftBehind).toEqual([{ tokenIdentifier: "btkn1frozen", amount: "3", ticker: "TKN", reason: "token output is frozen" }]);
    expect(report()).toMatch(/Left behind in the old wallet: 3 TKN \(btkn1frozen…\): token output is frozen\. `rotate --check-old --sweep` tries again\./);

    frozen = false;
    out = [];
    expect(await runCheckOld(opts(net, { sweepNow: true, makeAgent: async () => ({ claimDeposit: vi.fn() }) }))).toBe(0);
    expect({ fresh: fresh.tokens.get("btkn1frozen"), old: old.tokens.get("btkn1frozen") }).toEqual({ fresh: 3n, old: 0n });
  });

  it("a token balance spread over more outputs than one transfer takes moves in several transfers", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { tokens: { btkn1dust: 10n } });
    const move = old.transferTokens.getMockImplementation();
    // The SDK's own local refusal when the amount needs more than 500 outputs; here, more than 4 units.
    old.transferTokens.mockImplementation(async (a) => {
      if (a.tokenAmount > 4n) throw new Error("Insufficient token amount");
      return move(a);
    });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const fresh = net.byMnemonic.get((await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic);
    expect({ fresh: fresh.tokens.get("btkn1dust"), old: old.tokens.get("btkn1dust") }).toEqual({ fresh: 10n, old: 0n });
    const sent = old.transferTokens.mock.calls.map((c) => c[0].tokenAmount);
    expect(sent.filter((x) => x <= 4n).reduce((s, x) => s + x, 0n)).toBe(10n);
    expect(report()).not.toMatch(/Left behind/);
  });

  it("a sealed budget carries over: same policy in the new seed, the window's spends signed under the new key", async () => {
    const net = fakeNet();
    const policy = { dailyBudgetSats: 5_000 };
    const { mnemonic: oldWords } = await walletOnDisk(net, { sats: 9_000n, policy });
    const spend = { id: "aaaaaaaaaaaaaaaa", ts: Date.now() - 60_000, sats: 1_200, operation: "lightning_pay" };
    await initSignedLedger({ path: environment.SPARK_SPEND_LEDGER_PATH, hmacKey: deriveLedgerHmacKey(oldWords), entries: [spend] });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const fresh = await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH });
    expect(fresh.policy).toEqual(policy);
    const status = await createSpendLedger({
      path: environment.SPARK_SPEND_LEDGER_PATH, budgetSats: 5_000, hmacKey: deriveLedgerHmacKey(fresh.mnemonic), bound: true,
    }).status();
    expect(status).toMatchObject({ spentSats: 1_200, remainingSats: 3_800 });
  });

  it("a sealed ledger that fails verification stops it before anything moves", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 9_000n, policy: { dailyBudgetSats: 5_000 } });
    await writeFile(environment.SPARK_SPEND_LEDGER_PATH, JSON.stringify({ version: 2, entries: [], hmac: "00" }));
    await expect(runRotate(opts(net, { execute: true }))).rejects.toMatchObject({ code: "SPEND_LEDGER_BAD_SIGNATURE" });
    expect(old.transfer).not.toHaveBeenCalled();
    expect(await exists(`${environment.SPARK_SEED_PATH}.next`)).toBe(false);
  });
});

// Review 2026-11-09: a rotation cut off between two local writes (ROT-4), a
// state that no longer matches the files (ROT-5), a state file that names
// another destination (ROT-7), the window re-signed from a stale read (ROT-6),
// and a deposit lookup that fails (ROT-8). Each test failed on the old code.
describe("sparkbtcbot rotate after an interruption", () => {
  const statePath = () => `${environment.SPARK_SEED_PATH}.rotation.json`;
  const nextPath = () => `${environment.SPARK_SEED_PATH}.next`;
  const words = async (p) => (await loadSeedPayload({ passphrase: PASS, path: p })).mnemonic;
  // A rotation staged, then its sweep cut off: both seeds on disk, nothing moved.
  async function staged(net, setup = {}, beforeRotate = async () => {}) {
    const { mnemonic, wallet: old } = await walletOnDisk(net, { sats: 5_000n, ...setup });
    await beforeRotate(mnemonic);
    old.failTransfer = new Error("deadline exceeded");
    expect(await runRotate(opts(net, { execute: true }))).toBe(1);
    old.failTransfer = null;
    out = [];
    return { oldWords: mnemonic, old, fresh: net.byMnemonic.get(await words(nextPath())) };
  }

  it("cut off while staging (no .next yet): --resume clears it, nothing moved, and the next --execute reuses the retired copy", async () => {
    const net = fakeNet();
    const { oldWords, old } = await staged(net);
    await unlink(nextPath());
    await writeFile(statePath(), JSON.stringify({ ...JSON.parse(await readFile(statePath(), "utf8")), state: "staging" }));
    await expect(runRotate(opts(net))).rejects.toThrow(/A rotation was interrupted .*rotate --resume/);
    expect(await runResume(opts(net))).toBe(1);
    expect(report()).toMatch(/stopped while writing the seeds, before anything moved/);
    expect(await exists(statePath())).toBe(false);
    expect({ seed: await words(environment.SPARK_SEED_PATH), sats: old.sats }).toEqual({ seed: oldWords, sats: 5_000n });
    out = [];
    expect(await runRotate(opts(net, { execute: true }))).toBe(0); // same day, same key: the retired copy is reused
    expect(old.sats).toBe(0n);
  });

  it("cut off after the rename: --check-old still sees the retired wallet, and --resume writes its manifest", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const fresh = net.byMnemonic.get(await words(environment.SPARK_SEED_PATH));
    const [retired] = await retiredDirs();
    await unlink(join(retired, "manifest.json"));
    await writeFile(statePath(), JSON.stringify({ schema: "sparkbtcbot.rotation.v1", state: "staged", startedAt: new Date().toISOString(),
      old: { identityPublicKey: old.key }, new: { identityPublicKey: fresh.key, sparkAddress: fresh.address } }));
    old.sats = 300n;
    out = [];
    expect(await runCheckOld(opts(net))).toBe(0);
    expect(report()).toMatch(/sats\s+300 spendable/);
    out = [];
    expect(await runResume(opts(net))).toBe(0);
    expect(report()).toMatch(/Rotated\..*is the new wallet/);
    expect(JSON.parse(await readFile(join(retired, "manifest.json"), "utf8"))).toMatchObject({ identityPublicKey: old.key, sweptSats: null, successor: { sparkAddress: fresh.address } });
    expect(await exists(statePath())).toBe(false);
  });

  it("cut off after the sealed ledger was re-signed: --resume reads it under the new key and finishes", async () => {
    const net = fakeNet();
    const policy = { dailyBudgetSats: 5_000 };
    const spend = { id: "aaaaaaaaaaaaaaaa", ts: Date.now() - 60_000, sats: 1_200, operation: "lightning_pay" };
    const { fresh } = await staged(net, { policy }, (mnemonic) =>
      initSignedLedger({ path: environment.SPARK_SPEND_LEDGER_PATH, hmacKey: deriveLedgerHmacKey(mnemonic), entries: [spend] }));
    const newWords = await words(nextPath());
    await initSignedLedger({ path: environment.SPARK_SPEND_LEDGER_PATH, hmacKey: deriveLedgerHmacKey(newWords), entries: [spend] });
    expect(await runResume(opts(net))).toBe(0);
    expect(await words(environment.SPARK_SEED_PATH)).toBe(newWords);
    expect(fresh.sats).toBe(5_000n);
    const status = await createSpendLedger({ path: environment.SPARK_SPEND_LEDGER_PATH, budgetSats: 5_000, hmacKey: deriveLedgerHmacKey(newWords), bound: true }).status();
    expect(status.spentSats).toBe(1_200);
  });

  it("a spend the old key records while the rotation runs stays in the re-signed window", async () => {
    const net = fakeNet();
    const policy = { dailyBudgetSats: 5_000 };
    const { mnemonic: oldWords } = await walletOnDisk(net, { sats: 9_000n, policy });
    await initSignedLedger({ path: environment.SPARK_SPEND_LEDGER_PATH, hmacKey: deriveLedgerHmacKey(oldWords), entries: [] });
    const generate = net.deps.generateWallet.getMockImplementation();
    net.deps.generateWallet.mockImplementation(async () => {
      // A running agent on the old seed pays while the new wallet is being made.
      await createSpendLedger({ path: environment.SPARK_SPEND_LEDGER_PATH, budgetSats: 5_000, hmacKey: deriveLedgerHmacKey(oldWords), bound: true }).reserve(500, "spark_transfer");
      return generate();
    });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const newWords = await words(environment.SPARK_SEED_PATH);
    const status = await createSpendLedger({ path: environment.SPARK_SPEND_LEDGER_PATH, budgetSats: 5_000, hmacKey: deriveLedgerHmacKey(newWords), bound: true }).status();
    expect(status.spentSats).toBe(500);
  });

  it("--resume refuses when .next isn't the wallet this rotation staged; nothing moves", async () => {
    const net = fakeNet();
    const { old } = await staged(net);
    await saveEncryptedMnemonic({ mnemonic: generateMnemonic(wordlist), passphrase: PASS, path: nextPath(), allowOverwrite: true });
    await expect(runResume(opts(net))).rejects.toThrow(/aren't the two wallets this rotation staged/);
    expect(old.sats).toBe(5_000n);
  });

  it("a spending policy sealed during the interruption goes with the new seed", async () => {
    const net = fakeNet();
    const { oldWords } = await staged(net);
    await saveEncryptedMnemonic({ mnemonic: oldWords, passphrase: PASS, path: environment.SPARK_SEED_PATH, policy: { dailyBudgetSats: 3_000 }, allowOverwrite: true });
    await initSignedLedger({ path: environment.SPARK_SPEND_LEDGER_PATH, hmacKey: deriveLedgerHmacKey(oldWords) });
    expect(await runResume(opts(net))).toBe(0);
    expect((await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).policy).toEqual({ dailyBudgetSats: 3_000 });
  });

  it("a planted state file can't send the money back to a retired seed", async () => {
    const net = fakeNet();
    const { wallet: a } = await walletOnDisk(net, { sats: 5_000n });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const bWords = await words(environment.SPARK_SEED_PATH);
    const b = net.byMnemonic.get(bWords);
    const [retired] = await retiredDirs();
    await copyFile(join(retired, "seed.enc"), nextPath());
    await writeFile(statePath(), JSON.stringify({ schema: "sparkbtcbot.rotation.v1", state: "staged", startedAt: new Date().toISOString(),
      nextPath: join(retired, "seed.enc"), old: { identityPublicKey: b.key }, new: { identityPublicKey: a.key } }));
    await expect(runResume(opts(net))).rejects.toThrow(/already retired/);
    expect({ seed: await words(environment.SPARK_SEED_PATH), a: a.sats, b: b.sats }).toEqual({ seed: bWords, a: 0n, b: 5_000n });
  });

  it("a deposit lookup that fails is reported as unknown, and --check-old doesn't say nothing arrived", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    old.queryStaticDepositAddresses = async () => { throw Object.assign(new Error("14 UNAVAILABLE: no connection"), { code: 14 }); };
    expect(await runRotate(opts(net))).toBe(0);
    expect(report()).toMatch(/L1 deposits\s+couldn't be checked \(14\): run this again/);
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    out = [];
    expect(await runCheckOld(opts(net))).toBe(0);
    expect(report()).not.toMatch(/Nothing has arrived/);
    expect(report()).toMatch(/Tell the user what arrived/);
  });

  it("a rotation waits for sats locked at the sweep, and reports any it had to leave", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 4_744n });
    Object.assign(old, { locked: 256n, unlockAfterReads: 6 });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const fresh = net.byMnemonic.get(await words(environment.SPARK_SEED_PATH));
    expect({ fresh: fresh.sats, old: old.sats + old.locked }).toEqual({ fresh: 5_000n, old: 0n });
    expect(report()).not.toMatch(/Still in the old wallet/);
    const [retired] = await retiredDirs();
    expect(JSON.parse(await readFile(join(retired, "manifest.json"), "utf8")).sweptSats).toBe("5000");

    // A lock that outlasts the wait: the rotation still completes, and says what stayed.
    Object.assign(fresh, { locked: 300n });
    out = [];
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    expect(report()).toMatch(/Rotated\./);
    expect(report()).toMatch(/Still in the old wallet: 300 sats \(300 locked\)\. They couldn't be sent yet; run `sparkbtcbot rotate --check-old --sweep` in a minute/);
  });

  it("sats that become spendable after the plan move too", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    const send = old.transfer.getMockImplementation();
    let arrived = false;
    old.transfer.mockImplementation(async (a) => {
      const r = await send(a);
      if (!arrived) { arrived = true; old.sats += 2_000n; } // a payment lands during the sweep
      return r;
    });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const fresh = net.byMnemonic.get(await words(environment.SPARK_SEED_PATH));
    expect({ fresh: fresh.sats, old: old.sats }).toEqual({ fresh: 7_000n, old: 0n });
    const [retired] = await retiredDirs();
    expect(JSON.parse(await readFile(join(retired, "manifest.json"), "utf8")).sweptSats).toBe("7000");
  });
});

describe("sparkbtcbot rotate --check-old", () => {
  it("reports what arrived at a retired wallet; --sweep claims its deposits and moves it all to this wallet", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const current = net.byMnemonic.get((await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic);

    out = [];
    expect(await runCheckOld(opts(net))).toBe(0);
    expect(report()).toMatch(/Nothing has arrived at the retired wallets\./);

    old.sats = 700n; // a late payment to the old address
    old.deposits = [{ txid: "cd".repeat(32), vout: 1 }];
    out = [];
    expect(await runCheckOld(opts(net))).toBe(0);
    expect(report()).toMatch(/sats\s+700 spendable/);
    expect(report()).toMatch(/L1 deposit\s+cdcdcdcdcdcdcdcd…:1 waiting to be claimed/);
    expect(report()).toMatch(/--check-old --sweep` moves it to this wallet, on their say-so/);
    expect(current.sats).toBe(5_000n);

    const claimDeposit = vi.fn(async () => { old.deposits = []; old.sats += 300n; });
    out = [];
    expect(await runCheckOld(opts(net, { sweepNow: true, makeAgent: async () => ({ claimDeposit }) }))).toBe(0);
    expect(claimDeposit).toHaveBeenCalledWith({ txid: "cd".repeat(32), vout: 1 });
    expect({ old: old.sats, current: current.sats }).toEqual({ old: 0n, current: 6_000n });
    expect(old.transfer.mock.calls.at(-1)[0].receiverSparkAddress).toBe(current.address);
  });

  // ROT-2: the claim's agent got no seed context, so on a sealed install
  // POLICY_NOT_LOADED ended the whole run before any wallet was swept.
  it("on a sealed install, --sweep claims under the current seed's policy and still visits every retired wallet", async () => {
    const net = fakeNet();
    const { mnemonic: first } = await walletOnDisk(net, { sats: 3_000n, policy: { dailyBudgetSats: 20_000 } });
    await initSignedLedger({ path: environment.SPARK_SPEND_LEDGER_PATH, hmacKey: deriveLedgerHmacKey(first) });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const words = async (p) => (await loadSeedPayload({ passphrase: PASS, path: p })).mnemonic;
    const [a, b] = await Promise.all((await retiredDirs()).sort().map(async (d) => net.byMnemonic.get(await words(join(d, "seed.enc")))));
    a.deposits = [{ txid: "ab".repeat(32), vout: 0 }];
    a.sats = 700n;
    b.sats = 900n;
    const current = net.byMnemonic.get(await words(environment.SPARK_SEED_PATH));
    const before = current.sats;
    // SparkAgent reads its paths from process.env.
    const keys = { SPARK_SEED_PATH: environment.SPARK_SEED_PATH, SPARK_SPEND_LEDGER_PATH: environment.SPARK_SPEND_LEDGER_PATH,
      SPARK_LIMITS_PATH: join(dir, "limits.json"), SPARK_L402_HOLDS_PATH: join(dir, "holds"), SPARK_LN_DEDUP_PATH: join(dir, "dedup") };
    const saved = Object.fromEntries(Object.keys(keys).map((k) => [k, process.env[k]]));
    Object.assign(process.env, keys);
    try {
      out = [];
      expect(await runCheckOld(opts(net, { sweepNow: true }))).toBe(0);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    expect(report()).not.toMatch(/POLICY_NOT_LOADED|Couldn't set up/);
    // The fake wallet has no claim API: the claim reached SparkAgent and failed there, per deposit.
    expect(report()).toMatch(/Couldn't claim abababababababab…:0 now/);
    expect({ a: a.sats, b: b.sats, gained: current.sats - before }).toEqual({ a: 0n, b: 0n, gained: 1_600n });
  });

  it("a retired wallet that won't open is reported, the others are still checked, and the run exits 1", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const [retired] = await retiredDirs();
    old.sats = 400n;
    const broken = join(dir, "retired", "0000-broken");
    await mkdir(broken);
    await writeFile(join(broken, "manifest.json"), "{}");
    await writeFile(join(broken, "seed.enc"), "not a seed");
    out = [];
    expect(await runCheckOld(opts(net))).toBe(1);
    expect(report()).toMatch(/Retired wallet .*0000-broken: couldn't open it/);
    expect(report()).toContain(`Retired wallet ${retired}:`);
    expect(report()).toMatch(/sats\s+400 spendable/);
  });

  // ROT-3: after a rotation getTransfers() reads the new wallet, so a payment
  // made before it looked unpaid to the check-first rule.
  it("a payment made before the rotation: the plan and the report say where it shows, and --check-old lists it", async () => {
    const net = fakeNet();
    const payee = net.make(generateMnemonic(wordlist));
    const { wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    await old.transfer({ receiverSparkAddress: payee.address, amountSats: 1_200 });
    expect(await runRotate(opts(net))).toBe(0);
    expect(report()).toMatch(/after the rotation, getTransfers\(\)\s+reads the new wallet and won't list them; `rotate --check-old` does\. If an earlier payment\s+ended in PAYMENT_COMMITTED \(outcome unknown\), check it before rotating\./);
    out = [];
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    expect(report()).toMatch(/Payments made before the rotation show only in the OLD wallet's history/);
    out = [];
    expect(await runCheckOld(opts(net))).toBe(0);
    expect(report()).toMatch(/recent transfers, newest first/);
    expect(report()).toMatch(new RegExp(`sent 1200 sats to ${payee.key.slice(0, 16)}…`));
    expect(report()).toMatch(/sent 3800 sats to/); // the sweep itself, newest
  });

  // Funded REGTEST, 2026-11-10: a retired wallet's 500 sats read "244
  // spendable, 256 locked" for a moment (a leaf being renewed as the wallet
  // opened). The sweep moved 244, said "Moved 244 sats", and stopped.
  it("--sweep keeps going while sats are locked: a lock that clears is swept in the same run", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const current = net.byMnemonic.get((await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic);
    Object.assign(old, { sats: 244n, locked: 256n, unlockAfterReads: 4 });
    out = [];
    expect(await runCheckOld(opts(net, { sweepNow: true }))).toBe(0);
    expect(report()).toMatch(/sats\s+244 spendable, 256 locked/);
    expect(report()).toMatch(/Moved 500 sats to this wallet/);
    expect(report()).not.toMatch(/Still in the old wallet/);
    expect({ old: old.sats + old.locked, current: current.sats }).toEqual({ old: 0n, current: 5_500n });
  });

  // Funded REGTEST, 2 runs of 10: after the freed leaf was sent and the new
  // wallet had claimed it, the old wallet's balance kept showing those 256
  // sats as locked, and the report said they were still there.
  it("--sweep doesn't report sats it delivered as left behind, whatever the sender's balance still shows", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const current = net.byMnemonic.get((await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic);
    Object.assign(old, { sats: 244n, locked: 256n, unlockAfterReads: 4, staleAfterSend: true });
    out = [];
    expect(await runCheckOld(opts(net, { sweepNow: true }))).toBe(0);
    expect(report()).toMatch(/Moved 500 sats to this wallet/);
    expect(report()).not.toMatch(/Still in the old wallet/);
    expect(current.sats).toBe(5_500n);
  });

  it("--sweep says what it couldn't move when the lock doesn't clear, and a later run moves it", async () => {
    const net = fakeNet();
    const { wallet: old } = await walletOnDisk(net, { sats: 5_000n });
    expect(await runRotate(opts(net, { execute: true }))).toBe(0);
    const current = net.byMnemonic.get((await loadSeedPayload({ passphrase: PASS, path: environment.SPARK_SEED_PATH })).mnemonic);
    Object.assign(old, { sats: 244n, locked: 256n });
    out = [];
    expect(await runCheckOld(opts(net, { sweepNow: true }))).toBe(0);
    expect(report()).toMatch(/Moved 244 sats to this wallet/);
    expect(report()).toMatch(/Still in the old wallet: 256 sats \(256 locked\)\. They couldn't be sent yet; run --check-old --sweep again in a minute\./);
    // Nothing spendable, only locked: it still waits, and says so.
    out = [];
    expect(await runCheckOld(opts(net, { sweepNow: true }))).toBe(0);
    expect(report()).not.toMatch(/Moved/);
    expect(report()).toMatch(/Still in the old wallet: 256 sats \(256 locked\)/);
    old.unlockAfterReads = 2;
    out = [];
    expect(await runCheckOld(opts(net, { sweepNow: true }))).toBe(0);
    expect(report()).toMatch(/Moved 256 sats to this wallet/);
    expect(current.sats).toBe(5_500n);
  });

  it("with nothing retired, says so", async () => {
    const net = fakeNet();
    await walletOnDisk(net);
    expect(await runCheckOld(opts(net))).toBe(0);
    expect(report()).toBe("No retired wallets to check.\n");
  });
});

// ROT-9 (review 2026-11-09): rotate passed the stored words to the SDK as
// they were; words SparkAgent.create normalizes and opens read as a hex seed,
// with characters of them in the error.
describe("rotate opens a seed's words as SparkAgent.create does", () => {
  afterEach(() => vi.restoreAllMocks());
  it("case and spacing are normalized; words that aren't a phrase are refused without being shown", async () => {
    const init = vi.spyOn(SparkWallet, "initialize").mockImplementation(async () => ({ wallet: { ok: true } }));
    const words = generateMnemonic(wordlist);
    const messy = `  ${words.split(" ").map((w, i) => (i === 0 ? w.toUpperCase() : w)).join("   ")}\n`;
    expect(await defaultDeps.openWallet(messy, "REGTEST")).toEqual({ ok: true });
    expect(init.mock.calls[0][0].mnemonicOrSeed).toBe(words);
    const err = await defaultDeps.openWallet("these are not twelve real recovery words at all ok", "REGTEST").catch((e) => e);
    expect(err.message).toMatch(/aren't a valid recovery phrase \(they are not shown\)/);
    expect(err.message).not.toMatch(/these are/);
    expect(init).toHaveBeenCalledTimes(1);
  });
});

describe("rotate's argument gate", () => {
  const CLI = join(dirname(fileURLToPath(import.meta.url)), "../../skills/sparkbtcbot/scripts/cli.js");
  const run = (...args) => promisify(execFile)("node", [CLI, "rotate", ...args], { env: { ...process.env, SPARK_SEED_PATH: join(dir, "none.enc"), SPARK_PASSPHRASE: "" } })
    .then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }));

  it("refuses unknown or conflicting flags with usage (exit 2), and --help changes nothing", async () => {
    for (const args of [["--bogus"], ["--sweep"], ["--execute", "--resume"], ["--execute", "--execute"],
      ["--execute", "--leave-unsettled"], ["--leave-unsettled", "--user-said", "yes"], ["--execute", "--user-said", "yes"], ["--execute", "--leave-unsettled", "--user-said", " "]]) {
      const r = await run(...args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr).toMatch(/Usage: sparkbtcbot rotate/);
    }
    const help = await run("--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/Run --execute ONLY because the user asked, in their own message, after seeing\nthe dry run\./);
  });

  it("without SPARK_PASSPHRASE it stops before opening anything (exit 1)", async () => {
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/SPARK_PASSPHRASE isn't set.*Nothing changed/);
  });
});
