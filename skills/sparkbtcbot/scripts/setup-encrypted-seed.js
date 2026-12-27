#!/usr/bin/env node
// Interactive one-time setup: encrypts a BIP39 mnemonic at rest.
//
// Mode selection (first match wins):
//   1. --import flag → prompt for mnemonic on stderr (no shell-history exposure)
import { pathToFileURL } from "node:url";
//   2. SPARK_MNEMONIC env set → encrypt that mnemonic (one-time migration path)
//   3. default → generate a fresh mnemonic via @buildonspark/spark-sdk
//
// Passphrase comes from:
//   - SPARK_PASSPHRASE env var if set
//   - otherwise prompted on stderr (with confirmation)
//
// On success, writes ~/.spark/seed.enc with mode 0600 (or SPARK_SEED_PATH).
// Prints the wallet's Spark address so the user can verify the right wallet
// loaded. Surfaces the mnemonic ONCE to the user with explicit save-offline
// instructions if generated fresh.

import "dotenv/config";
import { stdout, stderr, exit, env } from "node:process";
import { saveEncryptedMnemonic, DEFAULT_SEED_PATH, MIN_PASSPHRASE_CHARS } from "../../../lib/encrypted-seed.js";
import { ensureWalletPrivacy, privacyPreferenceFromEnv } from "../../../lib/wallet-privacy.js";
import { readLimits } from "../../../lib/spending-limits.js";
import { existsSync, realpathSync } from "node:fs";

const SEED_PATH = env.SPARK_SEED_PATH || DEFAULT_SEED_PATH;
const NETWORK = env.SPARK_NETWORK || "MAINNET";

function err(msg) {
  stderr.write(`\n${msg}\n`);
}

function info(msg) {
  stderr.write(`${msg}\n`);
}

import { promptStderr } from "./prompt.js";
import { sparkWalletOptions } from "../../../lib/wallet-options.js";

async function getPassphrase() {
  if (env.SPARK_PASSPHRASE) {
    info("Using SPARK_PASSPHRASE from env.");
    return env.SPARK_PASSPHRASE;
  }
  const a = await promptStderr(`Set encryption passphrase (>= ${MIN_PASSPHRASE_CHARS} chars): `, { hidden: true });
  const b = await promptStderr("Confirm passphrase: ", { hidden: true });
  if (a !== b) {
    err("Passphrases do not match.");
    exit(1);
  }
  return a;
}

async function getCheckedPassphrase() {
  const passphrase = await getPassphrase();
  if (passphrase.length < MIN_PASSPHRASE_CHARS) {
    err(`Passphrase must be at least ${MIN_PASSPHRASE_CHARS} characters.`);
    exit(1);
  }
  return passphrase;
}

// Collapse any whitespace runs (spaces, tabs, newlines) into single spaces and
// trim ends. BIP39 mnemonics are space-separated words; anything else is
// stray formatting from copy-paste or shell-pipe weirdness.
function normalizeMnemonic(s) {
  if (typeof s !== "string") return "";
  return s.trim().replace(/\s+/g, " ");
}

// Valid BIP39 mnemonic word counts.
const VALID_WORD_COUNTS = new Set([12, 15, 18, 21, 24]);

async function getMnemonicSource() {
  // Order: explicit --import flag, then SPARK_MNEMONIC env, then generate fresh.
  const args = process.argv.slice(2);
  if (args.includes("--import")) {
    const m = await promptStderr("Paste your existing 12-24 word (BIP39) mnemonic: ");
    return { mnemonic: normalizeMnemonic(m), source: "imported" };
  }
  if (env.SPARK_MNEMONIC) {
    info("Encrypting mnemonic from SPARK_MNEMONIC env var.");
    return { mnemonic: normalizeMnemonic(env.SPARK_MNEMONIC), source: "env" };
  }
  // Generate fresh
  info(`Generating a fresh ${NETWORK} mnemonic...`);
  const { SparkWallet } = await import("@buildonspark/spark-sdk");
  const result = await SparkWallet.initialize({ options: sparkWalletOptions(NETWORK) });
  const mnemonic = normalizeMnemonic(result.mnemonic);
  await result.wallet.cleanup();
  return { mnemonic, source: "generated" };
}

// Args are gated BEFORE any side effect. This CLI's default action creates a
// wallet — so an unrecognized flag must never fall through to it: an agent
// probing `--help` for usage used to silently bootstrap a real (unbacked)
// MAINNET wallet. --help/-h prints usage and exits; anything unknown fails
// closed with usage on stderr.
const USAGE = `Usage: sparkbtcbot setup [--import]

One-time wallet bootstrap: generates (or imports) a BIP39 mnemonic and encrypts
it at rest to ${DEFAULT_SEED_PATH} (override: SPARK_SEED_PATH). Refuses to
overwrite an existing seed file.

Options:
  --import      Prompt (on stderr) for an existing 12-24 word mnemonic instead
                of generating a fresh one. SPARK_MNEMONIC in the environment is
                also honored.
  -h, --help    Show this help and exit. No wallet is created.

Environment: SPARK_PASSPHRASE (12+ chars; prompted if unset), SPARK_NETWORK,
SPARK_SEED_PATH, SPARK_PRIVACY (off = leave balance/history publicly readable).
Reads .env from the current directory.
`;
function gateArgs() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    exit(0);
  }
  const unknown = args.filter((a) => a !== "--import");
  if (unknown.length) {
    err(`Unknown argument(s): ${unknown.join(" ")} — refusing to run setup (a typo must not create a wallet).`);
    stderr.write("\n" + USAGE);
    exit(2);
  }
}

export async function main() {
  gateArgs();
  if (existsSync(SEED_PATH)) {
    err(`Encrypted seed already exists at ${SEED_PATH}.`);
    err("Refusing to overwrite. Delete the file first, or set SPARK_SEED_PATH to a different location.");
    exit(2);
  }

  // A fresh mnemonic comes from SparkWallet.initialize, which connects to the
  // operators: ask for the passphrase first, so a missing or short one fails
  // before any network call or wallet is made.
  const generating = !process.argv.slice(2).includes("--import") && !env.SPARK_MNEMONIC;
  let passphrase = generating ? await getCheckedPassphrase() : null;

  const { mnemonic, source } = await getMnemonicSource();
  if (!mnemonic) {
    err("No mnemonic provided.");
    exit(1);
  }
  const wordCount = mnemonic.split(" ").length;
  if (!VALID_WORD_COUNTS.has(wordCount)) {
    err(`Mnemonic looks invalid: got ${wordCount} words, BIP39 requires exactly 12, 15, 18, 21, or 24.`);
    exit(1);
  }
  // Each word must be lowercase ASCII letters. BIP39 wordlist is all lowercase
  // alphabetic — anything else is paste corruption or input-injection.
  if (!/^[a-z]+(?: [a-z]+)*$/.test(mnemonic)) {
    err("Mnemonic looks invalid: contains non-alphabetic characters or non-lowercase words.");
    exit(1);
  }

  passphrase ??= await getCheckedPassphrase();

  // Verify the mnemonic by initializing a wallet from it BEFORE we write
  // anything. If the SDK rejects it (bad checksum, invalid words, etc.),
  // we exit without leaving an orphan seed.enc or backup file behind.
  info("\nVerifying mnemonic with the Spark SDK...");
  const { SparkWallet } = await import("@buildonspark/spark-sdk");
  const { wallet } = await SparkWallet.initialize({
    mnemonicOrSeed: mnemonic,
    options: sparkWalletOptions(NETWORK),
  });
  const address = await wallet.getSparkAddress();
  // Spark wallets are PUBLICLY readable by default (balance + full history by
  // address, no auth). Flip the per-wallet privacy setting now, while we have
  // a live wallet — it persists at the operators, and SparkAgent re-asserts
  // it on every boot. Best-effort here: setup must still complete (the seed
  // is what matters), but say so loudly. SPARK_PRIVACY=off opts out.
  let privacy = "off (SPARK_PRIVACY=off)";
  if (privacyPreferenceFromEnv()) {
    try {
      await ensureWalletPrivacy(wallet);
      privacy = "enabled (balance/history not publicly readable; token balances still are)";
    } catch (err) {
      privacy = `NOT enabled — ${err?.message ?? err}`;
      info(`\n⚠️  Could not enable wallet privacy: ${err?.message ?? err}`);
      info("   Balance and transfer history stay publicly readable by address; the agent retries at every boot.");
    }
  }
  await wallet.cleanup();

  info("\nEncrypting...");
  await saveEncryptedMnemonic({ mnemonic, passphrase, path: SEED_PATH });
  info(`Wrote ${SEED_PATH} (mode 0600)`);

  // Surface the bare facts user needs
  stdout.write("\n=== setup complete ===\n");
  stdout.write(`network:        ${NETWORK}\n`);
  stdout.write(`spark address:  ${address}\n`);
  stdout.write(`encrypted seed: ${SEED_PATH}\n`);
  stdout.write(`privacy:        ${privacy}\n`);

  if (source === "generated") {
    // Do NOT print the mnemonic to stdout (an AI agent invoking setup over the
    // Bash tool captures stdout into its transcript) — AND do not write a
    // persistent plaintext backup file (it undercuts encryption-at-rest until
    // the user remembers to rm it). The mnemonic is safe inside seed.enc; to
    // back it up, the USER runs `reveal-mnemonic` in their OWN terminal, which
    // decrypts and prints on demand and refuses to run non-interactively.
    stdout.write("\n=== !!! BACK UP YOUR MNEMONIC NOW !!! ===\n");
    stdout.write("Your 12-word seed is encrypted in the seed file above. No plaintext\n");
    stdout.write("copy is written to disk. To see the words for offline backup, run this\n");
    stdout.write("in YOUR OWN terminal (not via an agent — it prints your seed phrase):\n\n");
    stdout.write("  npm run reveal-mnemonic                        (cloned repo)\n");
    stdout.write("  npm exec --no -- sparkbtcbot reveal-mnemonic   (installed package)\n\n");
    stdout.write("Copy the words to an offline backup (paper / hardware seed backup).\n");
    stdout.write("This is the ONLY recovery path — without it, a lost seed file = lost wallet.\n");
  } else if (source === "env") {
    stdout.write("\nNext: remove SPARK_MNEMONIC from .env and replace with SPARK_PASSPHRASE.\n");
  }

  if (!env.SPARK_PASSPHRASE) {
    // Prompted passphrase: it now exists nowhere on disk, by design — but the
    // runtime can't decrypt the seed without it, and the first live install
    // test stranded exactly here (setup run from a throwaway dir, passphrase
    // never persisted). Say where it belongs: the RUNTIME's environment.
    stdout.write("\n=== persist the passphrase ===\n");
    stdout.write("The seed file is useless without the passphrase you just chose, and it\n");
    stdout.write("was NOT saved anywhere. The wallet process reads SPARK_PASSPHRASE from\n");
    stdout.write("its environment at boot — put it in the .env of the project that will\n");
    stdout.write("RUN the wallet (dotenv loads the .env in the process's own directory).\n");
    stdout.write("Do not put it in ~/.spark next to the seed, and not in a temp dir.\n");
  }

  stdout.write("\nIn your app (with sparkbtcbot-skill installed in the project):\n");
  stdout.write("  import \"dotenv/config\"; // loads SPARK_PASSPHRASE from your .env\n");
  stdout.write("  import { loadMnemonicFromEnv } from \"sparkbtcbot-skill\";\n");
  stdout.write("  import { SparkAgent } from \"sparkbtcbot-skill/agent\";\n");
  stdout.write(`  const { agent } = await SparkAgent.create(await loadMnemonicFromEnv(), "${NETWORK}");\n`);

  // Limits are opt-in, so setup offers one rather than setting one: the
  // agent reading this asks the user, and sets only what they answer.
  const limits = await readLimits().catch(() => undefined);
  stdout.write("\n=== spending limits (optional) ===\n");
  if (limits) {
    stdout.write("Spending limits are already set: `npm exec --no -- sparkbtcbot limits` shows them.\n");
  } else {
    stdout.write(limits === undefined
      ? "The spending limits file can't be read, so every payment is refused until they are set again.\n"
      : "No spending limits are set.\n");
    stdout.write("Ask the user whether they want one, for example a daily budget and a cap per\n");
    stdout.write("payment, and set only what they answer:\n");
    stdout.write("  npm exec --no -- sparkbtcbot limits set --daily-budget 20000 --max-payment 5000\n");
    stdout.write("Limits stop mistakes and loops, not a hijacked agent: keep the balance small.\n");
  }
  // The README's Disclaimer, in one line, at the moment someone starts
  // trusting this with money.
  stdout.write("\nsparkbtcbot is provided as is, without warranty (MIT License). Fund this wallet\n");
  stdout.write("only with what you can afford to lose.\n");
}

// Run main() only when executed directly (node script.js), not when this
// file is imported as a module. realpathSync handles symlinked invocations
// (e.g. via ~/.claude/skills); if argv[1] doesn't resolve to a real file it
// can't be this script.
const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMainModule) {
  main().catch((e) => {
    err(`setup failed: ${e.message}`);
    exit(1);
  });
}
