// Asking the user first, with real money on hosted REGTEST: every payer call
// and every `sparkbtcbot approve` runs in its own process on the same files,
// as an agent's do, and payments are counted at the receiver. The unit tier
// (tests/unit/spark-agent-ask-first*.test.js) covers the rules against fakes;
// this shows that a question means nothing left a real wallet, that one yes
// pays once, and that a process killed mid-send never leads to a second payment.
//
// A throwaway payer gets FLOAT sats and a few test tokens from the funded
// wallet; what is left goes back. Costs about 10 sats of Lightning fees and
// takes about 11 minutes, much of it waiting: a killed send is looked at again
// only after two minutes, an unpaid invoice is closed only two after it expired.
//
// SPARK_TEST_ASK_FIRST_COSTLY=1 adds one 3,000-sat withdrawal (spent for good),
// a Lightning swap left to expire (180 sats locked in the payer; hosted REGTEST
// gave such sats back by itself 60 to 69 minutes later, 2026-12-28, so the
// payer's words are kept), and the ten minutes after which a token send that
// can't be found may be sent again. About 20 minutes in all.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SparkAgent } from "../../../skills/sparkbtcbot/scripts/spark-agent.js";
import { writeLimits } from "../../../lib/spending-limits.js";
import { createTestWallet, cleanupAllWallets, getFundedMnemonic, returnSats, waitForSettled, waitForClaimed } from "../../helpers/wallet.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const CHILD = join(ROOT, "tests/helpers/agent-call.mjs");
const CLI = join(ROOT, "skills/sparkbtcbot/scripts/cli.js");
const fundedMnemonic = getFundedMnemonic();
const hasOpenssl = (() => { try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const describeFunded = fundedMnemonic && hasOpenssl ? describe : describe.skip;
const COSTLY = process.env.SPARK_TEST_ASK_FIRST_COSTLY === "1";
const itCostly = COSTLY ? it : it.skip;
const FLOAT = COSTLY ? 7_500 : 4_000;
const BUDGET = COSTLY ? 7_400 : 3_900;
const LIMITS = { askAboveSats: 0, dailyBudgetSats: BUDGET }; // 0: ask about every payment
const WITHDRAW = 3_000;
const MIN = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const log = (...a) => console.log(`[${Math.round((Date.now() - T0) / 1000)}s]`, ...a);

const run = (args, { env, input } = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { err += d; });
  p.on("close", (code, signal) => resolve({ code, signal, out, err }));
  p.stdin.on("error", () => {});
  p.stdin.end(input ?? "");
});

describeFunded("asking first, with real payments (REGTEST)", () => {
  let dir, env, funder, funderAddress, receiver, receiverAddress, shop, payerWords, payerAddress, wordsFile, token, server, base;
  let tokensGiven = 0n;
  const issued = new Map(); // L402 pass -> { order, path }
  const hits = {}; // path -> { challenges, delivered }

  // The payer: a call in a process of its own.
  const call = async (method, args, more = {}) => {
    const r = await run([CHILD], { env, input: JSON.stringify({ mnemonic: payerWords, method, args, ...more }) });
    const lines = r.out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    const last = lines.at(-1) ?? {};
    if (more.kill) return { signal: r.signal, killed: last.killed, status: last.status, last, stderr: r.err.slice(-500) };
    if (!("out" in last) && !("err" in last)) throw new Error(`the payer process said nothing (${r.code ?? r.signal}): ${r.err.slice(-800)}`);
    return last;
  };
  const cli = (...args) => run([CLI, ...args], { env });
  const approve = async (holdId) => {
    const r = await cli("approve", holdId, "--user-said", "yes, send it");
    expect(r.code, r.err).toBe(0);
    return r.out;
  };
  const ask = async (method, args) => {
    const { out, err } = await call(method, args);
    expect(err, `nothing asked: ${JSON.stringify(out)}`).toMatchObject({ code: "APPROVAL_REQUIRED", holdId: expect.stringMatching(/^h_[0-9a-f]{16}$/) });
    return err;
  };
  const askAndApprove = async (method, args) => {
    const { holdId } = await ask(method, args);
    await approve(holdId);
    return holdId;
  };

  // What the receiver got, by amount: every payment below has its own.
  const got = async (sats) => (await receiver.getTransfers(100, 0)).transfers.filter((t) => t.transferDirection === "INCOMING" && Number(t.totalValue) === sats).length;
  const gotTokens = async (units) => (await shop.getTokenTransactions({ tokenIdentifier: token, limit: 100 }))
    .filter((t) => t.status === "finalized" && t.outputs.some((o) => o.mine && o.amount === String(units))).length;
  const until = async (read, wanted, timeoutMs = 45_000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await read();
      if (v === wanted || Date.now() > end) return v;
      await sleep(1_500);
    }
  };
  // Time for a payment to show, had one been made.
  const quiet = () => sleep(6_000);
  const spends = async () => (await call("spendStatus", [])).out;
  const counted = async (sats) => (await spends()).entries.filter((e) => e.sats >= sats && e.sats <= sats + 25).length;

  const lnInvoice = async (sats, { expirySeconds = 1_800, spark = false } = {}) => {
    const made = await receiver.createLightningInvoice({ amountSats: sats, memo: "ask first", expirySeconds, ...(spark ? { includeSparkInvoice: true } : {}) });
    return made.invoice.encodedInvoice;
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "funded-ask-first-"));
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
      "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:TRUE",
    ], { stdio: "ignore" });
    env = {
      ...process.env,
      NODE_EXTRA_CA_CERTS: join(dir, "cert.pem"),
      SPARK_LEAF_VAULT: "off", SPARK_PRIVACY: "off",
      SPARK_SEED_PATH: join(dir, "no-seed.enc"), SPARK_SPEND_LEDGER_PATH: join(dir, "ledger.json"), SPARK_LIMITS_PATH: join(dir, "limits.json"),
      SPARK_LN_DEDUP_PATH: join(dir, "ln-dedup"), SPARK_L402_HOLDS_PATH: join(dir, "l402-holds"), SPARK_APPROVALS_PATH: join(dir, "approvals"),
    };
    delete env.SPARK_TEST_MNEMONIC; // the payer processes get their own words, on stdin
    process.env.SPARK_LEAF_VAULT = "off";
    await writeLimits(LIMITS, env.SPARK_LIMITS_PATH);

    ({ wallet: funder } = await createTestWallet({ mnemonic: fundedMnemonic }));
    funderAddress = await funder.getSparkAddress();
    ({ wallet: receiver } = await createTestWallet());
    receiverAddress = await receiver.getSparkAddress();
    shop = new SparkAgent(receiver, "REGTEST");
    const { wallet: payer, mnemonic } = await createTestWallet();
    payerWords = mnemonic;
    wordsFile = join(tmpdir(), `ask-first-payer-${Date.now()}.mnemonic`);
    writeFileSync(wordsFile, `${mnemonic}\n`, { mode: 0o600 }); // sats a killed send leaves locked come back to this wallet
    log("payer words kept at", wordsFile);
    payerAddress = await payer.getSparkAddress();
    // Right after opening, the SDK can leave out coins one operator is behind on (85 of 24,545 sats, 2026-12-28).
    await waitForClaimed(async () => (await funder.getBalance()).satsBalance.available, BigInt(FLOAT));
    await funder.transfer({ receiverSparkAddress: payerAddress, amountSats: FLOAT });
    expect((await waitForSettled(payer, BigInt(FLOAT), { timeoutMs: 90_000 })).available, "the payer's float from the funded wallet").toBe(BigInt(FLOAT));
    const { tokens } = await new SparkAgent(funder, "REGTEST").getBalance();
    token = Object.entries(tokens).find(([, t]) => BigInt(t.balance) >= 100n)?.[0];
    expect(token, "the funded wallet holds no test token").toBeTruthy();
    await funder.transferTokens({ tokenIdentifier: token, tokenAmount: 100n, receiverSparkAddress: payerAddress });
    tokensGiven = 100n;
    await payer.cleanup(); // from here the payer lives only in the child processes

    // A shop: 402 with a fresh invoice, then the content for a paid pass.
    const PRICES = { "/a": 310, "/swap": 340, "/paid": 370 };
    server = https.createServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) }, async (req, res) => {
      const path = new URL(req.url, "https://localhost").pathname;
      hits[path] ??= { challenges: 0, delivered: 0 };
      const pass = /^L402 ([^:]+):([0-9a-f]{64})$/.exec(req.headers.authorization ?? "");
      const order = pass && issued.get(pass[1]);
      if (order && createHash("sha256").update(Buffer.from(pass[2], "hex")).digest("hex") === order.paymentHash) {
        hits[path].delivered++;
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, path }));
      }
      try {
        const made = await shop.createTrackedInvoice(PRICES[path], `l402 ${path}`, { expirySeconds: 1_800 });
        const mac = randomBytes(24).toString("base64url");
        issued.set(mac, made);
        hits[path].challenges++;
        res.writeHead(402, { "WWW-Authenticate": `L402 macaroon="${mac}", invoice="${made.invoice}"`, "content-type": "application/json" });
        res.end("{}");
      } catch (e) {
        res.writeHead(500);
        res.end(String(e?.message));
      }
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `https://localhost:${server.address().port}`;
  }, 240_000);

  afterAll(async () => {
    server?.close();
    let stuck = false;
    if (funder) {
      const readAvailable = async () => (await funder.getBalance()).satsBalance.available;
      const before = await readAvailable();
      let returned = 0n;
      const { wallet: payer } = await createTestWallet({ mnemonic: payerWords, walletOptions: { optimizationOptions: { auto: false } } });
      for (const w of [receiver, payer]) returned += await returnSats(w, funderAddress);
      if (returned > 0n) await waitForClaimed(readAvailable, before + returned);
      for (const w of [receiver, payer]) {
        const units = (await w.getBalance()).tokenBalances?.get(token)?.availableToSendBalance ?? 0n;
        if (units > 0n) await w.transferTokens({ tokenIdentifier: token, tokenAmount: units, receiverSparkAddress: funderAddress }).catch((e) => log("tokens not returned:", e?.message));
      }
      const left = (await payer.getBalance()).satsBalance;
      log(`returned ${returned} of ${FLOAT} sats; the payer still owns ${left.owned} (available ${left.available}); ${tokensGiven} token units went out`);
      stuck = left.owned > 0n;
      if (!stuck && existsSync(wordsFile)) await rm(wordsFile);
    }
    await cleanupAllWallets();
    if (stuck) log("kept, for the sats still locked:", dir);
    else await rm(dir, { recursive: true, force: true });
  }, 300_000);

  // One payment through the whole of it: the question, the yes, the payment, the repeat.
  const lifecycle = async ({ method, args, sats, received, tokens = false }) => {
    const before = (await spends()).entries.length;
    const asked = await ask(method, args);
    log(method, "asks:", asked.question);
    expect(asked).toMatchObject({ retryable: expect.any(String), reasons: expect.any(Array) });
    expect(asked.question).toMatch(/\?/);
    expect((await ask(method, args)).holdId, "asking again is the same question").toBe(asked.holdId);
    await quiet();
    expect(await received(), "nothing left before the yes").toBe(0);
    expect((await spends()).entries.length).toBe(before);

    expect(await approve(asked.holdId)).toMatch(/Approved, for one payment/);
    await quiet();
    expect(await received(), "the approve command itself sends nothing").toBe(0);

    const paid = await call(method, args);
    expect(paid.err).toBeUndefined();
    expect(paid.out?.alreadySent).toBeUndefined();
    expect(await until(received, 1)).toBe(1);

    const again = await call(method, args);
    expect(again.err).toBeUndefined();
    expect(again.out).toMatchObject({ alreadySent: true, holdId: asked.holdId });
    await quiet();
    expect(await received(), "a repeat pays nothing").toBe(1);
    const entries = (await spends()).entries;
    expect(entries.length - before, "counted once in the budget (tokens aren't)").toBe(tokens ? 0 : 1);
    if (!tokens) expect(entries.some((e) => e.sats >= sats && e.sats <= sats + 25)).toBe(true);
    return { paid: paid.out, again: again.out };
  };

  it("sats: asks, one yes pays once, a repeat pays nothing", async () => {
    const { paid, again } = await lifecycle({ method: "transfer", args: [{ to: receiverAddress, amount: 100 }], sats: 100, received: () => got(100) });
    expect(again.id).toBe(paid.id);
  }, 180_000);

  it("Lightning: the same, over the Lightning route", async () => {
    const args = [await lnInvoice(130), { preferSpark: false }];
    const { paid } = await lifecycle({ method: "payLightningInvoice", args, sats: 130, received: () => got(130) });
    log("Lightning paid:", JSON.stringify({ status: paid.status, settled: paid.settled, feeSats: paid.feeSats }));
  }, 240_000);

  it("Lightning over the Spark invoice inside it: the same", async () => {
    await lifecycle({ method: "payLightningInvoice", args: [await lnInvoice(160, { spark: true })], sats: 160, received: () => got(160) });
  }, 240_000);

  it("a Spark invoice: the same", async () => {
    const invoice = await receiver.createSatsInvoice({ amount: 190 });
    await lifecycle({ method: "fulfillInvoice", args: [[{ invoice }]], sats: 190, received: () => got(190) });
  }, 180_000);

  it("tokens: the same", async () => {
    const { paid, again } = await lifecycle({
      method: "transferTokens", args: [{ tokenIdentifier: token, amount: 2, to: receiverAddress }], tokens: true, received: () => gotTokens(2),
    });
    expect(paid).toMatch(/^[0-9a-f]{64}$/);
    expect(again.id).toBe(paid);
  }, 180_000);

  it("a paid website: one yes buys once and delivers; the next purchase asks again", async () => {
    const args = [`${base}/a?key=SECRET`, { maxAmountSats: 400 }];
    const asked = await ask("fetchL402", args);
    log("fetchL402 asks:", asked.question);
    expect(asked.question).toMatch(/localhost/);
    expect(JSON.stringify(asked)).not.toMatch(/SECRET/);
    await quiet();
    expect(await got(310)).toBe(0);
    await approve(asked.holdId);
    const paid = await call("fetchL402", args);
    expect(paid.out).toMatchObject({ paid: true, data: { ok: true } });
    expect(await until(() => got(310), 1)).toBe(1);
    expect(hits["/a"].delivered).toBe(1);
    expect(await counted(310)).toBe(1);

    const next = await ask("fetchL402", args);
    expect(next.holdId).not.toBe(asked.holdId);
    expect(next.question).toMatch(/You bought this/);
    await quiet();
    expect(await got(310)).toBe(1);
    expect((await cli("decline", next.holdId)).code).toBe(0);
  }, 240_000);

  it("a no blocks each kind of payment, and nothing leaves", async () => {
    const invoice = await lnInvoice(133);
    for (const [method, args] of [
      ["transfer", [{ to: receiverAddress, amount: 103 }]],
      ["payLightningInvoice", [invoice, { preferSpark: false }]],
      ["transferTokens", [{ tokenIdentifier: token, amount: 3, to: receiverAddress }]],
    ]) {
      const { holdId } = await ask(method, args);
      const no = await cli("decline", holdId, "--user-said", "no");
      expect(no.code, no.err).toBe(0);
      expect((await call(method, args)).err).toMatchObject({ code: "APPROVAL_DECLINED" });
    }
    await quiet();
    expect([await got(103), await got(133), await gotTokens(3)]).toEqual([0, 0, 0]);
  }, 240_000);

  it("over the budget: refused without a question; a budget lowered after the yes stops the send", async () => {
    const tooMuch = [{ to: receiverAddress, amount: BUDGET + 1 }];
    expect((await call("transfer", tooMuch)).err).toMatchObject({ code: "SPEND_BUDGET_EXCEEDED" });
    expect((await call("heldPayments", [{ state: "pending" }])).out).toEqual([]);

    const args = [{ to: receiverAddress, amount: 106 }];
    await askAndApprove("transfer", args);
    await writeLimits({ ...LIMITS, dailyBudgetSats: 50 }, env.SPARK_LIMITS_PATH);
    try {
      expect((await call("transfer", args)).err).toMatchObject({ code: "SPEND_BUDGET_EXCEEDED" });
      await quiet();
      expect(await got(106)).toBe(0);
    } finally {
      await writeLimits(LIMITS, env.SPARK_LIMITS_PATH);
    }
    expect((await call("transfer", args)).err, "the yes still counts once the budget allows it").toBeUndefined();
    expect(await until(() => got(106), 1)).toBe(1);
    expect(await counted(106)).toBe(1);
  }, 240_000);

  it("killed mid-send: the same call finishes it or finds it, and nobody is paid twice", async () => {
    const TRANSFER = "^start_transfer_v";
    const SWAP = "^initiate_preimage_swap_v";
    const SSP = "^ssp:requestLightningSend$";
    const TOKEN = "^broadcast_transaction$";
    const ln = async (sats, o) => ["payLightningInvoice", [await lnInvoice(sats, o), { preferSpark: Boolean(o?.spark) }]];
    const units = (n) => ["transferTokens", [{ tokenIdentifier: token, amount: n, to: receiverAddress }]];
    const sats = (n) => ["transfer", [{ to: receiverAddress, amount: n }]];
    const cases = [
      { name: "transfer, never landed", make: () => sats(111), rpc: TRANSFER, when: "before", count: () => got(111), charge: 111 },
      { name: "transfer, landed", make: () => sats(112), rpc: TRANSFER, when: "after", count: () => got(112), charge: 112 },
      // Cut off mid-request, Spark may pay it, or roll it back for good: then the
      // next try goes out under a new id (and is counted once more).
      ...[20, 60, 120].map((ms, i) => ({ name: `transfer, ${ms} ms in`, make: () => sats(113 + i), rpc: TRANSFER, when: ms, count: () => got(113 + i) })),
      { name: "Lightning, before the swap", make: () => ln(210), rpc: SWAP, when: "before", count: () => got(210), charge: 210 },
      { name: "Lightning, after the swap", make: () => ln(240), rpc: SWAP, when: "after", count: () => got(240), charge: 240 },
      { name: "Lightning, service asked", make: () => ln(270), rpc: SSP, when: "after", count: () => got(270), charge: 270 },
      { name: "Lightning over Spark, landed", make: () => ln(140, { spark: true }), rpc: TRANSFER, when: "after", count: () => got(140), charge: 140 },
      { name: "L402, after the swap", make: () => ["fetchL402", [`${base}/swap`, { maxAmountSats: 400 }]], rpc: SWAP, when: "after", count: () => got(340), charge: 340, path: "/swap" },
      { name: "L402, service asked", make: () => ["fetchL402", [`${base}/paid`, { maxAmountSats: 400 }]], rpc: SSP, when: "after", count: () => got(370), charge: 370, path: "/paid" },
      { name: "tokens, landed", make: () => units(5), rpc: TOKEN, when: "after", count: () => gotTokens(5), tokens: true },
      { name: "tokens, never landed", make: () => units(6), rpc: TOKEN, when: "before", count: () => gotTokens(6), tokens: true, lost: true },
      { name: "tokens, 40 ms in", make: () => units(7), rpc: TOKEN, when: 40, count: () => gotTokens(7), tokens: true, open: true },
      { name: "F5: Lightning, before the swap, invoice left to expire", make: () => ln(150, { expirySeconds: 90 }), rpc: SWAP, when: "before", count: () => got(150), expiresIn: 90_000 },
      ...(COSTLY ? [{ name: "F6: Lightning, after the swap, invoice left to expire", make: () => ln(180, { expirySeconds: 90 }), rpc: SWAP, when: "after", count: () => got(180), expiresIn: 90_000, locks: true }] : []),
    ];
    for (const c of cases) {
      const madeAt = Date.now();
      [c.method, c.args] = await c.make();
      c.expiresAt = c.expiresIn ? madeAt + c.expiresIn : null;
      c.holdId = await askAndApprove(c.method, c.args);
      const r = await call(c.method, c.args, { kill: { rpc: c.rpc, when: c.when } });
      c.killedAt = Date.now();
      log("killed:", c.name, JSON.stringify({ signal: r.signal, at: r.killed, when: r.last?.when, status: r.status }), r.signal ? "" : `${JSON.stringify(r.last).slice(0, 400)} ${r.stderr}`);
      expect(r.signal, `${c.name}: ${JSON.stringify(r.last)}`).toBe("SIGKILL");
      if (c.tokens) {
        const { out } = await call("getTokenTransactions", [{ limit: 1 }]);
        log(`  newest token transaction ${Date.now() - c.killedAt} ms later:`, JSON.stringify(out?.map((t) => ({ status: t.status, amounts: t.outputs.map((o) => o.amount) }))));
      }
    }

    // At once: another try may still be landing.
    const last = cases.findLast((c) => c.tokens);
    expect((await call(last.method, last.args)).err).toMatchObject({ code: expect.stringMatching(/^(CONCURRENT_PAYMENT_ATTEMPT|PAYMENT_COMMITTED)$/) });

    const failures = [];
    const check = (name, fn) => { try { fn(); } catch (e) { failures.push(`${name}: ${e.message}`); } };
    for (const c of cases) {
      await sleep(Math.max(0, (c.expiresAt ?? c.killedAt) + 2 * MIN + 5_000 - Date.now()));
      const seen = [];
      const end = Date.now() + 5 * MIN;
      let r;
      for (;;) {
        r = await call(c.method, c.args);
        seen.push(r.err ? r.err.code : r.out?.alreadySent ? "alreadySent" : "paid now");
        if (r.out || c.lost || c.open || c.expiresAt || Date.now() > end) break;
        await sleep(20_000);
      }
      const n = c.lost || c.expiresAt || (c.open && r.err) ? (await quiet(), await c.count()) : await until(c.count, 1);
      c.outcome = { seen, received: n, holdId: r.err?.holdId ?? r.out?.holdId };
      log("again:", c.name, JSON.stringify(c.outcome), r.err ? `${r.err.message} | ${r.err.cause ?? ""}` : "");
      check(c.name, () => {
        if (c.expiresAt) {
          expect(n).toBe(0);
          expect(r.err?.code).toMatch(c.locks ? /^(PAYMENT_RETURNING|PAYMENT_COMMITTED)$/ : /^INVOICE_EXPIRED$/);
        } else if (c.lost) {
          expect(n).toBe(0);
          expect(r.err?.code).toBe("PAYMENT_COMMITTED"); // under ten minutes: still checking
        } else if (c.open && r.err) {
          expect(r.err.code).toBe("PAYMENT_COMMITTED"); // not found yet, or not finished
          expect(n).toBeLessThanOrEqual(1);
        } else {
          expect(r.err).toBeUndefined();
          expect(n).toBe(1);
        }
      });
      if (c.path) check(c.name, () => expect(hits[c.path].delivered).toBe(1));
    }

    // Once more, all of them: whatever was finished stays finished.
    for (const c of cases.filter((x) => !x.lost && !x.open && !x.expiresAt && !x.path)) {
      const r = await call(c.method, c.args);
      check(`${c.name}, repeated`, () => expect(r.out).toMatchObject({ alreadySent: true }));
    }
    await quiet();
    const { entries } = await spends();
    log("budget entries:", JSON.stringify(entries.map((e) => e.sats)));
    for (const c of cases) {
      const n = await c.count();
      check(`${c.name}, at the end`, () => (c.open ? expect(n).toBeLessThanOrEqual(1) : expect(n).toBe(c.lost || c.expiresAt ? 0 : 1)));
      if (c.charge) check(`${c.name}, budget`, () => expect(entries.filter((e) => e.sats >= c.charge && e.sats <= c.charge + (c.method === "transfer" ? 0 : 5)).length).toBe(1));
    }
    expect(failures).toEqual([]);

    if (COSTLY) {
      // F3: ten minutes on, a token send that can't be found is asked about anew.
      const c = cases.find((x) => x.lost);
      await sleep(Math.max(0, c.killedAt + 10 * MIN + 10_000 - Date.now()));
      expect(await gotTokens(6), "never landed, ten minutes later").toBe(0);
      const asked = await ask(c.method, c.args);
      log("F3, ten minutes on:", asked.question);
      expect(asked.holdId).not.toBe(c.holdId);
      expect(asked.question).toMatch(/Send it again anyway\?/);
      await approve(asked.holdId);
      expect((await call(c.method, c.args)).err).toBeUndefined();
      expect(await until(() => gotTokens(6), 1)).toBe(1);
      const f6 = cases.find((x) => x.locks);
      const r = await call(f6.method, f6.args);
      log("F6, later:", r.err?.code, r.err?.message, JSON.stringify((await call("getBalance", [])).out));
    }
  }, COSTLY ? 30 * MIN : 20 * MIN);

  // Anyone can pay the payee the same amount in a transaction that names the
  // payer too: only who owned what it spent tells it from the payer's own.
  it("a lost token reply beside another wallet's look-alike: neither taken for the payment nor hiding it", async () => {
    const { wallet: stranger } = await createTestWallet();
    const strangerAddress = await stranger.getSparkAddress();
    const lookAlike = async (n) => { // spends all it holds, so no change gives it away
      await funder.transferTokens({ tokenIdentifier: token, tokenAmount: BigInt(n + 1), receiverSparkAddress: strangerAddress });
      const holds = async () => Number((await stranger.getBalance()).tokenBalances?.get(token)?.availableToSendBalance ?? 0n);
      expect(await until(holds, n + 1)).toBe(n + 1);
      return await stranger.batchTransferTokens([[receiverAddress, n], [payerAddress, 1]].map(([to, amount]) => ({ tokenIdentifier: token, tokenAmount: BigInt(amount), receiverSparkAddress: to })));
    };
    const cases = [{ n: 8, when: "before", received: 1 }, { n: 9, when: "after", received: 2 }];
    for (const c of cases) {
      c.args = [{ tokenIdentifier: token, amount: c.n, to: receiverAddress }];
      await askAndApprove("transferTokens", c.args);
      expect((await call("transferTokens", c.args, { kill: { rpc: "^broadcast_transaction$", when: c.when } })).signal).toBe("SIGKILL");
      c.killedAt = Date.now();
      c.theirs = await lookAlike(c.n);
      expect(await until(() => gotTokens(c.n), c.received)).toBe(c.received);
    }
    for (const c of cases) {
      await sleep(Math.max(0, c.killedAt + 2 * MIN + 5_000 - Date.now()));
      c.again = await call("transferTokens", c.args);
      log(`look-alike beside a send killed ${c.when}:`, JSON.stringify({ theirs: c.theirs, again: c.again }));
    }
    const [never, landed] = cases;
    expect(never.again.err, "the stranger's isn't this payment").toMatchObject({ code: "PAYMENT_COMMITTED" });
    const own = (await shop.getTokenTransactions({ tokenIdentifier: token, limit: 100 })).find((t) => t.hash !== landed.theirs && t.outputs.some((o) => o.mine && o.amount === "9"));
    expect(landed.again.out).toMatchObject({ alreadySent: true, id: own.hash });
    await quiet();
    expect([await gotTokens(8), await gotTokens(9)], "nothing more was sent").toEqual([1, 2]);
  }, 300_000);

  // F2: what a withdrawal takes, against what the budget counts. The first
  // SDK call names a fee one sat too low, which must fail before signing.
  itCostly("a withdrawal takes exactly its amount, the budget counts that, and a wrong fee fails before anything is signed", async () => {
    const to = await receiver.getStaticDepositAddress(); // a throwaway wallet, never claimed: these sats are spent
    const args = [{ to, amount: WITHDRAW, maxFeePct: 100 }];
    const before = (await call("getBalance", [])).out;
    const spentBefore = (await spends()).spentSats;
    const asked = await ask("withdraw", args);
    log("withdraw asks:", asked.question);
    await approve(asked.holdId);
    // The payout check fails, and the try after it meets the service's own rule
    // (one open request per wallet): not sent, both times, and said so.
    const refused = await call("withdraw", args, { feeLie: 1 });
    log("withdraw, fee named 1 sat short:", JSON.stringify(refused).slice(0, 1_500));
    expect(refused.sdkWithdraws[0].error).toMatch(/does not pay the requested withdrawal address for the expected amount/);
    expect(refused.sdkWithdraws[0].balance).toMatchObject({ available: before.sats, owned: String(Number(before.sats) + Number(before.lockedSats)) });
    let r = refused;
    if (refused.err) {
      expect(refused.err).toMatchObject({ code: "SPARK_REFUSED", nextStep: expect.stringMatching(/^Nothing was sent/) });
      expect((await call("getBalance", [])).out.sats, "nothing left").toBe(before.sats);
      expect((await spends()).spentSats).toBe(spentBefore);
      const began = Date.now();
      for (;;) { // the same call, on the same yes, until the service has let go of the first request
        r = await call("withdraw", args);
        if (r.out || Date.now() - began > 20 * MIN) break;
        expect(r.err).toMatchObject({ code: "SPARK_REFUSED" });
        await sleep(30_000);
      }
      log(`withdraw: ${r.out ? "went through" : "still refused"} ${Math.round((Date.now() - began) / 1000)} s after the refusal`, JSON.stringify(r.err ?? null));
    }
    expect(r.err).toBeUndefined();
    expect(r.out.coopExitTxid).toMatch(/^[0-9a-f]{64}$/);
    await quiet();
    const after = (await call("getBalance", [])).out;
    log("F2 balance:", JSON.stringify({ before, after }), "budget:", (await spends()).spentSats - spentBefore);
    expect((await spends()).spentSats - spentBefore).toBe(WITHDRAW);
    // The whole amount, no more, is gone from what can be spent; it reads as locked until the exit confirms.
    expect(Number(before.sats) - Number(after.sats)).toBe(WITHDRAW);
    const again = await call("withdraw", args, { feeLie: 0 }); // 0: only counts the SDK's withdraw() calls
    log("withdraw, repeated:", JSON.stringify(again));
    expect(again.out).toMatchObject({ alreadySent: true, holdId: asked.holdId, coopExitTxid: r.out.coopExitTxid });
    expect(again.sdkWithdraws, "a repeat never reaches the SDK").toEqual([]);
    await quiet();
    expect((await call("getBalance", [])).out.sats, "a repeat withdraws nothing").toBe(after.sats);
    expect((await spends()).spentSats - spentBefore).toBe(WITHDRAW);
    const { getElectrsUrl } = await import("@buildonspark/spark-sdk");
    let tx;
    for (let i = 0; i < 40 && !tx; i++) {
      const res = await fetch(`${getElectrsUrl("REGTEST")}/tx/${r.out.coopExitTxid}`);
      if (res.ok) tx = await res.json(); else await sleep(3_000);
    }
    const paid = tx?.vout.find((o) => o.scriptpubkey_address === to)?.value;
    const fee = refused.sdkWithdraws[0].feeAmountSats + 1; // REGTEST's is flat
    log("F2 payee got:", paid, "fee:", fee);
    expect(paid).toBe(WITHDRAW - fee);
  }, 30 * MIN);
});
