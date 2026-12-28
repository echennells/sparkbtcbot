# sparkbtcbot

Claude Code skill for setting up Spark Bitcoin L2 wallet capabilities for AI agents.

**Installation:** the plugin marketplace, or clone anywhere (e.g. `~/sparkbtcbot`) and symlink the nested skill: `ln -s ~/sparkbtcbot/skills/sparkbtcbot ~/.claude/skills/sparkbtcbot`. Never clone directly into `~/.claude/skills/` — the skill nests at `skills/sparkbtcbot/`, so a direct clone buries `SKILL.md` too deep to be discovered (README → Local clone).

## What This Skill Does

Teaches Claude Code how to give AI agents Bitcoin capabilities using the Spark L2:

1. **Initialize Wallet** — Create or import a BIP39 mnemonic-based wallet
2. **Check Balance** — Query BTC and token balances
3. **Receive Deposits** — Generate L1 Bitcoin deposit addresses
4. **Transfer BTC** — Instant, zero-fee Spark-to-Spark transfers
5. **Lightning Invoices** — Create and pay BOLT11 invoices (Lightning Network interop)
6. **Spark Invoices** — Native Spark invoices payable in sats or tokens
7. **Token Operations** — Transfer BTKN/LRC20 tokens natively
8. **Withdraw to L1** — Cooperative exit back to on-chain Bitcoin
9. **Message Signing** — Sign and verify messages for identity proof
10. **Merchant Purchases** — Buy real-world goods/services with sats (Bitrefill, nadanada) under a shared payment policy (`references/merchant-spending.md`): invoice-vs-quote guard, confirm-before-buy, PII consent, bearer-secret deliverables
11. **Unilateral-Exit Backup** — Continuously-fresh `spark.unilateral-exit-bundle.v1` recovery bundle (the "leaf-vault"), consumed by Blink's [spark-unilateral-exit](https://github.com/blinkbitcoin/spark-unilateral-exit) tool if the operators ever vanish

## Structure

```
lib/
  agent-errors.js                     # error-code registry: every error carries code + retryable (yes/no/check-first) + nextStep
  atomic-file.js                      # the one atomic writer (temp+fsync+link/rename+dir-fsync)
  file-lock.js                        # <file>.lock around a read-modify-write (spend ledger, limits, holds): one writer across processes
  encrypted-seed.js                   # scrypt + AES-256-GCM seed file helper
  leaf-vault.js                       # SDK-free recovery-bundle persistence + shape validation
  fee-guards.js                       # fee/amount ceilings for sends, claims, withdrawals
  l402-token.js                       # SDK-free: read the expiry a server signed into an L402 token (fetchL402 refuses dead ones)
  payment-outcome.js                  # PaymentCommittedError + the SDK's pre-send error list (pinned to the installed SDK)
  fiat-rate.js                        # BTC price from mempool.space + Coinbase, cross-checked (the number behind "$100")
  spend-ledger.js                     # rolling-window cumulative budget (bounds send LOOPS)
  transfer-ids.js                     # persisted per-invoice Lightning dedup transferId (safe retries)
  l402-holds.js                       # unfinished fetchL402 purchases on disk (~/.spark/l402-holds/): claimed before paying, finished by the next process
  wallet-privacy.js                   # SDK-free: turn the operators' per-wallet privacy setting on (wallets are public by default)
  recipients-allowlist.js             # opt-in outbound allowlist guardrail
  spending-limits.js                  # the user's limits, set in chat: daily budget, per-payment cap, ops, recipients, ask-first and token rules (~/.spark/limits.json); loosening needs the user's words
  payment-intent.js                   # no Node, no SDK: what a payment is (canonical JSON, the bytes to hash) and the question shown to the user
  payment-holds.js                    # payments that asked or ended in doubt (~/.spark/approvals/): the state machine that makes one yes pay at most once; and who counts as known to askNewRecipients (known-recipients.json)
  approver.js                         # who answers the question: the chat approver, answerHold(). Stops mistakes, not a hijacked agent
  l1-address.js                       # the SDK's reading of a Bitcoin address, and what an exit's transaction pays it
  find-payment.js                     # no Node, no SDK: find a token send or withdrawal in the history, never resend
  wallet-options.js                   # sparkWalletOptions: every wallet opens with the SDK's fee ladders OFF (default ON since 0.13)
  proxy-env.js                        # applyProxyEnv: a proxy set as uppercase HTTPS_PROXY reaches gRPC (lowercase only) and fetch
  index.js / index.d.ts               # npm entry (also exports ./leaf-vault subpaths)
skills/
  sparkbtcbot/
    SKILL.md                          # Always-loaded skill body (security, setup, navigator)
    references/                       # Detail loaded on demand (SDK API, agent class, L402, etc.)
      encrypted-seed.md               # Threat model, setup modes, recovery
      unilateral-exit.md              # The leaf-vault backup + Blink's exit tool
      first-spend.md                  # The product path: fiat invoice for a newbie → country-aware gift card sized under the balance
      supply-chain.md                 # When/how to offer npm hardening (moved out of SKILL.md for the size ratchet)
      recovery-scenarios.md           # Recovery properties (staleness, justice, economics)
    scripts/                          # Runnable example scripts
      cli.js                          # `sparkbtcbot <command>` — the single published bin (dispatcher)
      setup-encrypted-seed.js         # `npm run setup` — one-time bootstrap
      leaf-vault.js                   # snapshotLeafVault / verifyVault / enableLeafVault (library)
      leaf-vault-cli.js               # `npm run leaf-vault [-- verify]` — snapshot/verify CLI
      viewer-key.js                   # `sparkbtcbot viewer` — read-only access to a private wallet: status/grant(y/N)/revoke/pubkey/balance
      limits-cli.js                   # `sparkbtcbot limits [show|set|clear]` — no TTY; loosening needs --user-said
      approve-cli.js                  # `sparkbtcbot approve|decline|forget <id>`, `approvals [--all]` — record the user's answer; never sends
      rotate.js                       # `sparkbtcbot rotate [--execute [--leave-unsettled]|--resume|--check-old [--sweep]]` — sweep to a fresh seed, old one kept
      balance-and-deposits.js
      payment-flow.js
      token-operations.js
      spark-agent.js
      spark-agent.d.ts                # types for the ./agent export: every method tagged @sideEffect read|receive|spend + its @throws codes
      l402-paywalls.js
    evals/                            # Skill-quality evals (does the skill make Claude produce correct/safe code?)
      evals.json                      # Output evals: SDK-correctness + security-behavior + user-story (graded on the reply), with checkable assertions
      trigger-eval.json               # Description-triggering queries (see eval-notes/NOTES.md: not measurable via claude -p here)
eval-notes/                           # Eval run notes, kept out of the package: how to run + every run's results
  NOTES.md                            # How to run (subagent output evals, with-skill vs baseline) + results, newest at the bottom
  findings-*.md / rerun-*.md          # Per-run reports
tests/                                # vitest suite for the LIBRARY code (unit, integration, funded tiers)
.env.example                          # Environment variable template
```

**Two testing surfaces, don't conflate them:** `tests/` (vitest) verifies the
**library code** — `lib/` helpers, SDK export/shape regressions, REGTEST flows.
`skills/sparkbtcbot/evals/` verifies the **skill itself** — whether loading it
makes Claude write correct, current-SDK, security-following code versus a no-skill
baseline. The evals are run by subagents from a Claude Code session, not by
`npm`; see `eval-notes/NOTES.md`. The run notes live outside the skill folder so they
don't ship with the package: they keep old graded answers, including wrong ones.

## Trigger Phrases

Activates when user mentions: "Spark wallet", "Spark Bitcoin", "Spark L2", "BTKN tokens", "Spark SDK", "Spark payment", "Spark transfer", "Spark invoice", "Bitcoin L2 wallet", "agent wallet on Spark", "buy with sats/bitcoin", "gift card with sats", "Bitrefill", "nadanada"

## Dependencies

```bash
npm install @buildonspark/spark-sdk dotenv
```

## Environment Variables

```bash
SPARK_PASSPHRASE=<at least 12 chars — decrypts ~/.spark/seed.enc at boot>
SPARK_NETWORK=MAINNET
# SPARK_SEED_PATH=/custom/path/seed.enc   # optional override
# SPARK_LEAF_VAULT=off                    # opt out of the automatic recovery-bundle backup
# SPARK_PRIVACY=off                       # leave balance/history publicly readable by address (Spark's default)
# SPARK_PROXY_ENV=off                     # leave proxy variables alone (default: HTTPS_PROXY -> grpc_proxy, fetch via proxy)
# SPARK_LEAF_VAULT_PATH=/custom/path.json # recovery-bundle location (default ~/.spark/leaf-vault/current.json)
# SPARK_DAILY_BUDGET_SATS=50000           # opt-in rolling-24h cumulative spend budget (bounds send loops)
# SPARK_SPEND_LEDGER_PATH=/custom/path    # spend-ledger location (default ~/.spark/spend-ledger.json)
# SPARK_LIMITS_PATH=/custom/path          # the user's spending limits (default ~/.spark/limits.json; set with `sparkbtcbot limits`)
# SPARK_APPROVALS_PATH=/custom/dir        # payments that asked first or are in doubt (default ~/.spark/approvals/)
# SPARK_LN_DEDUP=off                      # opt out of the persisted Lightning payment-dedup transferId
# SPARK_LN_DEDUP_PATH=/custom/dir         # dedup-store directory (default ~/.spark/ln-dedup/)
# SPARK_L402_HOLDS_PATH=/custom/dir       # unfinished L402 purchases (default ~/.spark/l402-holds/)
```

## Releasing

Before tagging `vX.Y.Z`, in this order:

1. **Tests:** `npm test`, the read-only REGTEST tier (`npx vitest run tests/integration --exclude tests/integration/funded`) and the funded tier (`tests/integration/funded`, needs `SPARK_TEST_MNEMONIC`).
2. **Evals** touched by the change (`eval-notes/NOTES.md` says how to run them), and a Trail of Bits-style review of the diff since the last review.
3. **Refresh the Nix pin:** `nix flake update`, then commit `flake.lock`. The flake builds the CLI with the Node from that nixpkgs pin, and nothing else updates it (it sat at 2026-09-13 until 0.11.0). The `Nix` CI job builds the flake, runs `sparkbtcbot help` on the result and runs the unit tests in the Nix sandbox (`nix flake check`).
4. **Version:** `npm version X.Y.Z --no-git-tag-version`, then `npm run version` (it syncs `.claude-plugin/marketplace.json`). Rename `## Unreleased` in `CHANGELOG.md`.
5. **Install test:** `npm pack`, install the tarball into an empty project, import the entry points, run `sparkbtcbot help`.
6. **Push** the branch to `main`, then the tag: `publish.yml` tests, publishes with provenance and creates the GitHub Release from the changelog. A new runtime dependency under 48 hours old can't be installed by users who run an age gate, so tag after it has aged.

## Security Note

The mnemonic is encrypted at rest in `~/.spark/seed.enc` (scrypt + AES-256-GCM). The runtime reads `SPARK_PASSPHRASE` from env and decrypts at boot — there is no plaintext-mnemonic-in-`.env` path. Both passphrase and seed file together grant full wallet access (no permission scoping like NWC). Use dedicated wallets with limited funds for agents.

Spark wallets are **publicly readable by default** (anyone with the address can query balance and full transfer history, no auth). Setup and every `SparkAgent` boot enable the operators' per-wallet privacy setting via `lib/wallet-privacy.js`; `SPARK_PRIVACY=off` opts out. Token balances and Spark invoices are not covered by that setting — see `references/security.md` → Wallet privacy.

Fresh-wallet setup does **not** print the new mnemonic to stdout (which a Bash-invoked setup captures into the agent's transcript) and does **not** write a plaintext backup file — the words live only inside the encrypted `seed.enc`. To back up offline, the **user** runs `npm run reveal-mnemonic` in their **own** terminal; it decrypts and prints the words on demand and refuses to run non-interactively so an agent can't capture it. The agent does not run it unless the user explicitly asks. See SKILL.md for full security guidance.
