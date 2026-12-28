// One SparkAgent call in its own process on hosted REGTEST, for
// tests/integration/funded/ask-first.test.js: "the same call again" is then
// really another process, and a kill is a real SIGKILL at a chosen point.
//
// Job (JSON on stdin): { mnemonic, method, args, kill?: { rpc, when }, feeLie? }
//   kill.rpc   regex source for an operator call (e.g. "^start_transfer_v"), or
//              "ssp:requestLightningSend" for the Lightning service's
//   kill.when  "before": the request never leaves. "after": answered, and the
//              process dies before it can act on the answer. A number: that many
//              ms after the request goes out, so what became of it is open.
//   feeLie     sats taken off the fee of the FIRST withdraw() only, so the SDK
//              must refuse it before signing
// Last line of stdout: { out } or { err }, plus { sdkWithdraws }. The words
// come on stdin and are never printed. The environment is the caller's: this
// doesn't import tests/setup.js, which would give it a fresh set of files.
import { writeSync } from "node:fs";
import { createTestWallet, cleanupAllWallets } from "./wallet.js";
import { SparkAgent } from "../../skills/sparkbtcbot/scripts/spark-agent.js";

let text = "";
for await (const c of process.stdin) text += c;
const { mnemonic, method, args = [], kill, feeLie } = JSON.parse(text);
const plain = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));
const say = (o) => writeSync(1, `${plain(o)}\n`);

// A one-shot: no background leaf optimizer, which locks coins at boot and which
// the exit would cut off (references/wallet.md, Cleanup).
const { wallet } = await createTestWallet({ mnemonic, walletOptions: { optimizationOptions: { auto: false } } });

if (kill) {
  const re = new RegExp(kill.rpc);
  const cut = (name, call) => async (...a) => {
    if (kill.when === "before") {
      say({ killed: name, when: "before" });
      process.kill(process.pid, "SIGKILL");
    }
    if (typeof kill.when === "number") {
      setTimeout(() => {
        say({ killed: name, when: `${kill.when} ms in` });
        process.kill(process.pid, "SIGKILL");
      }, kill.when);
      return await call(...a);
    }
    const answer = await call(...a);
    say({ killed: name, when: "after", status: answer?.status ?? answer?.transfer?.status ?? answer?.commitStatus });
    process.kill(process.pid, "SIGKILL");
    return await new Promise(() => {});
  };
  const cm = wallet.connectionManager;
  for (const make of ["createSparkClient", "createSparkTokenClient"]) {
    const open = cm[make].bind(cm);
    cm[make] = async (...a) => new Proxy(await open(...a), {
      get: (t, k) => (typeof t[k] !== "function" ? t[k] : re.test(String(k)) ? cut(String(k), t[k].bind(t)) : t[k].bind(t)),
    });
  }
  const ssp = wallet.sspClient;
  if (re.test("ssp:requestLightningSend")) ssp.requestLightningSend = cut("ssp:requestLightningSend", ssp.requestLightningSend.bind(ssp));
}

const sdkWithdraws = [];
if (feeLie !== undefined) {
  const withdraw = wallet.withdraw.bind(wallet);
  wallet.withdraw = async (a) => {
    const lie = sdkWithdraws.length === 0 ? feeLie : 0;
    const seen = { feeAmountSats: a.feeAmountSats - lie, error: null };
    sdkWithdraws.push(seen);
    try {
      return await withdraw({ ...a, feeAmountSats: seen.feeAmountSats });
    } catch (err) {
      seen.error = String(err?.message ?? err).slice(0, 200);
      seen.balance = (await wallet.getBalance()).satsBalance;
      throw err;
    }
  };
}

const agent = new SparkAgent(wallet, "REGTEST");
let code = 0;
try {
  const v = await agent[method](...args);
  say({ out: v ?? null, sdkWithdraws });
} catch (e) {
  say({
    err: {
      name: e?.name, code: e?.code, retryable: e?.retryable, message: String(e?.message ?? e).slice(0, 600), nextStep: e?.nextStep, holdId: e?.holdId,
      question: e?.question, reasons: e?.reasons, transferId: e?.transferId, cause: e?.cause ? String(e.cause.message ?? e.cause).slice(0, 300) : undefined,
    },
    sdkWithdraws,
  });
  code = 3;
}
await cleanupAllWallets();
process.exit(code);
