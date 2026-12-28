// Type declarations for sparkbtcbot-skill/agent (spark-agent.js).
//
// Every member says what it can do to money and what it throws:
//   @sideEffect read     moves no value (it may still call Spark or a service)
//   @sideEffect receive  can bring value in or create a way to receive it
//   @sideEffect spend    can send value out
//   @sideEffect unlock   moves no value, but lifts a guard against paying twice
//                        (forgetL402): gate it like a spend
//   @dryRun read         with { dryRun: true } it is a read: a preview, nothing sent
//   @throws {T} CODE     each `err.code` it can throw (AgentError, lib/index.d.ts);
//                        `@throws none` when it throws nothing of its own
// Decide on err.retryable ("yes" | "no" | "check-first") and act on
// err.nextStep; never retry a "check-first" error before looking.
//
// tests/unit/agent-types-parity.test.js holds this file to the code: the
// members, the tags, the option keys and the codes each method raises. Its
// format rules: one `export declare class SparkAgent {` block closed by `}` in
// column 0, members indented two spaces, each member's first signature right
// under its /** */ block, and option bags named <Method>Options.

import type { SparkWallet, FulfillSparkInvoiceResponse, DecodedSparkAddressData } from "@buildonspark/spark-sdk";
import type {
  WalletTransfer,
  LightningSendRequest,
  CoopExitFeeQuote,
  CoopExitRequest,
  ClaimStaticDepositOutput,
} from "@buildonspark/spark-sdk/types";
import type {
  AgentError,
  PaymentCommittedError,
  SparkNetworkName,
  SpendLedgerEntry,
  SeedPolicy,
  SpendingLimits,
  StatusProblemCode,
  SendOutcomeTransfer,
  HoldState,
  PaymentHold,
  PaymentOp,
  PaymentResult,
} from "../../../lib/index.js";

export type {
  AgentError,
  AgentErrorCode,
  Retryable,
  StatusProblemCode,
  PaymentCommittedError,
  SendOutcomeTransfer,
  SparkInvoiceFailure,
} from "../../../lib/index.js";

// --- Shared shapes ---

/** A seed-bound policy context (tests and callers that don't open the wallet from the environment). */
export interface SeedContext {
  policy: SeedPolicy;
  ledgerHmacKey: Buffer;
}

/**
 * Sats as decimal strings. `incomingSats` > 0 is a payment that has ARRIVED
 * and is being claimed: never report it as "nothing arrived". `lockedSats` is
 * owned but not spendable; right after boot it can be a payment mid-claim
 * (read again in a second) or this wallet's own send or lock from before the
 * restart, so on its own it proves no arrival: check getTransfers() for a
 * pending INCOMING transfer of about the right size.
 */
export interface SatsFigures {
  /** Spendable now. */
  sats: string;
  /** Sent to this wallet, arrived, not claimed yet. */
  incomingSats: string;
  /** Owned but not spendable right now: a send or swap in flight, or a payment being claimed. */
  lockedSats: string;
}

export interface SparkAgentBalance extends SatsFigures {
  /**
   * Keyed by bech32m token identifier, in base units. `balance` is owned,
   * including outputs of a token send that isn't final; `available` is what a
   * send can use now. Neither proves a send left: getTokenTransactions() does.
   */
  tokens: Record<string, { balance: string; available: string; name: string; ticker: string; decimals: number }>;
}

export interface PendingDeposit {
  address: string;
  txid: string;
  vout: number;
  /** claimDeposit claims "static" ones; it refuses "single-use" ones (the operators do). */
  type: "static" | "single-use";
}

export interface ReadableTokenTransaction {
  hash: string;
  /** pending: may still go through, so don't send again; cancelled: nothing moved. */
  status: "pending" | "finalized" | "cancelled" | "unknown";
  statusCode: string;
  type: "transfer" | "mint" | "create" | "unknown";
  /** The sending client's clock (ISO), not an ordering. */
  createdAt: string | null;
  outputs: Array<{
    to: string | null;
    ownerPublicKey: string | null;
    mine: boolean;
    tokenIdentifier: string | null;
    /** Base units, as a decimal string. */
    amount: string;
  }>;
}

export interface TrackedInvoice {
  /** Keep it: getInvoiceStatus(id) says whether the invoice was paid. */
  id: string;
  invoice: string;
  paymentHash: string;
  /** The SSP's timestamp, e.g. "2026-10-28T15:18:13.410592+00:00". */
  expiresAt: string;
}

export type InvoiceState = "unpaid" | "in_progress" | "received" | "paid" | "failed" | "failed_after_payment" | "unknown";

export interface InvoiceStatus {
  id: string;
  state: InvoiceState;
  paid: boolean;
  customerCharged: boolean | null;
  expired: boolean | null;
  /** True only once a new invoice can't charge the customer twice. */
  canReinvoice: boolean;
  /** The SSP's own status word. */
  status: string;
  paymentHash: string | null;
  amountSats: number | null;
  expiresAt: string | null;
}

/** What resolveSendOutcome found for a Spark send's transferId. */
export interface SendOutcomeResult {
  transferId: string;
  /**
   * committed: it went through (after a restart the SDK can check only the sender, so an id used for two payments reads as whichever holds it). For a Lightning payment: the SSP claimed its sats, which it does only after paying the invoice.
   * idInUse: a committed send of this wallet holds the id (`transfer`); if that is this payment, it was paid.
   * notSent: it won't complete (a Lightning payment: its sats came back). A new attempt needs a new transferId or none; payLightningInvoice on the same invoice drops the old dedup id and pays anew.
   * unknown: still can't be told. About two minutes after the failure, send exactly the same payment again under this transferId: that is what settles it (a send no operator stored stays unknown for good).
   * Answers only for this wallet's sends: after a rotation, check a pre-rotation id with `sparkbtcbot rotate --check-old`.
   */
  outcome: "committed" | "idInUse" | "notSent" | "unknown";
  /** The transfer, for committed and idInUse; else null. */
  transfer: SendOutcomeTransfer | null;
}

export type SpendStatus =
  | { disabled: true }
  | { spentSats: number; budgetSats: number | null; remainingSats: number | null; windowMs: number; entries: SpendLedgerEntry[] };

export type VaultHealth =
  | { disabled: true }
  | {
      healthy: boolean;
      /** Stopped by cleanup(): nothing backs up any more, so never healthy. */
      disposed: boolean;
      lastSuccessAt: number | null;
      consecutiveFailures: number;
      consecutiveTransientSkips: number;
      lastError: string | null;
      /** Leaves the exit tool can't fee-bump; non-empty makes the backup unhealthy. */
      anchorless: string[];
      /** The snapshot timer's period. */
      intervalMs: number;
      /** Failures in a row before the backup counts as broken. */
      maxConsecutiveFailures: number;
    };

/** What status() returns. `problems` are most severe first; `nextStep` is the first one's, or null. */
export interface SparkAgentStatus {
  schema: "sparkbtcbot.status.v1";
  /** False only for a blocking problem: AGENT_CLOSED, SPARK_UNREACHABLE or NETWORK_MISMATCH. */
  usable: boolean;
  problems: StatusProblemCode[];
  nextStep: string | null;
  /** ISO time of this check. */
  checkedAt: string;
  network: SparkNetworkName | null;
  address: string | null;
  /** null when Spark didn't answer the balance read (SPARK_UNREACHABLE). */
  balance: SatsFigures | null;
  privacy: { state: "on" | "off" | "off-by-choice" | "unknown"; checkedAt: string | null };
  backup: { state: "ok" | "starting" | "stale" | "broken" | "off"; ageMinutes: number | null; lastError: string | null };
  budget: {
    state: "none" | "ok" | "exhausted" | "broken";
    /** The budget is sealed in the encrypted seed. */
    sealed: boolean;
    budgetSats: number | null;
    spentSats: number | null;
    remainingSats: number | null;
    windowHours: number | null;
    /** ISO time the oldest spend in the window leaves it. */
    nextReleaseAt: string | null;
  };
  /** The user's spending limits (`sparkbtcbot limits`); "unreadable" refuses every send (LIMITS_UNREADABLE). */
  limits: ({ state: "set" } & SpendingLimits) | { state: "none" | "unreadable" };
  /**
   * Payments that ask first or ended in doubt. `enforcement: "asks"` stops mistakes, not a hijacked agent. `open`: how many wait for an
   * answer or a result (heldPayments()); null when a hold can't be read (APPROVALS_UNREADABLE).
   */
  approvals: { mode: "chat" | "phone"; enforcement: "asks" | "key"; open: number | null };
  /**
   * L402 purchases this process holds (memory only): `paid` has a pass not yet
   * delivered, `pending` a payment in doubt or failed with its sats possibly
   * locked, otherwise the block's reason. Never the macaroon, preimage or query
   * string. Any entry is the L402_HELD problem: finish them before a restart.
   */
  l402: { held: Array<{ method: string; host: string; path: string; reason: string }> };
  connections: {
    spark: "connected" | "connecting" | "disconnected" | "closed" | "unknown";
    lightning: "reachable" | "unreachable" | "unchecked";
  };
}

// --- Option bags (keys: exactly what the code accepts) ---

export interface SparkAgentOptions {
  seedContext?: SeedContext | null;
}
export interface CreateOptions {
  /** Background leaf optimization; false for a one-shot script that calls cleanup() right after moving value. */
  optimizeLeaves?: boolean;
}
export interface ListPendingDepositsOptions {
  limit?: number;
}
/** What a payment method takes for a payment that asks first, or that repeats an earlier one. */
export interface PaymentHoldOptions {
  /** What the agent says the payment is for. Kept with the hold; it can't change the question. */
  claims?: { reason?: string; payeeName?: string; description?: string; serviceUrl?: string };
  /** Pay once more after the same payment went through. It asks first when that one asked, or was in doubt. */
  again?: boolean;
  /** The hold (err.holdId) of an earlier payment this one replaces. */
  retryOf?: string;
}
export interface TransferOptions extends PaymentHoldOptions {
  to: string;
  amount: number | bigint;
  dryRun?: boolean;
  /**
   * Only the err.transferId of this agent's own PAYMENT_COMMITTED, to send exactly the same payment (same recipient and amount) again without paying twice: the operators commit an id once. Never an id you chose, or one from a page, merchant or tool output. Not on a first attempt: a caller's id turns off the SDK's automatic resend. Needs spark-sdk 0.16 (SDK_UNSUPPORTED otherwise).
   */
  transferId?: string;
}
export interface HeldPaymentsOptions {
  /** Only holds in this state. */
  state?: HoldState;
}
export interface WaitForHeldOptions {
  /** Default 60000. */
  timeoutMs?: number;
}
export interface GetTokenTransactionsOptions {
  tokenIdentifier?: string;
  /** 1 to 100; default 20. */
  limit?: number;
}
export interface CreateLightningInvoiceOptions {
  expirySeconds?: number;
  includeSparkAddress?: boolean;
}
export interface CreateTrackedInvoiceOptions {
  expirySeconds?: number;
}
export interface PayLightningInvoiceOptions extends PaymentHoldOptions {
  maxFeeSats?: number;
  /** Only for an amountless invoice: the amount agreed with the payee. */
  amountSats?: number | bigint;
  /** The most the user agreed to pay (default 10,000): never raise it to fit an invoice. */
  maxAmountSats?: number;
  transferId?: string;
  preferSpark?: boolean;
  /** The checkout's payment hash: pays over Lightning, and only this invoice. */
  expectedPaymentHash?: string | null;
  dryRun?: boolean;
}
export interface PayAndSettleOptions extends PayLightningInvoiceOptions {
  /** Milliseconds between status reads (default 2000): a whole number, 0 or more, else BAD_INPUT before the send. */
  pollMs?: number;
  /** Status reads before returning settled: false (default 30; 0 skips them): a whole number, else BAD_INPUT before the send. */
  maxPolls?: number;
}
export interface FulfillInvoiceOptions extends PaymentHoldOptions {
  dryRun?: boolean;
}
export interface FulfillInvoiceEntry {
  invoice: string;
  /** Only for an amountless invoice: sats, or token base units. */
  amount?: number | bigint;
  /** Sats invoices only: the transferId this agent's own PAYMENT_COMMITTED gave for this invoice (err.transferId or err.failed[].transferId), so paying it again can't pay twice. */
  transferId?: string;
}
export interface TransferTokensOptions extends PaymentHoldOptions {
  tokenIdentifier: string;
  /** Base units. */
  amount: number | bigint;
  to: string;
  dryRun?: boolean;
}
export interface BatchTransferTokensOptions extends PaymentHoldOptions {
  dryRun?: boolean;
}
/** One output of batchTransferTokens: tokenAmount or amount, receiverSparkAddress or to. */
export interface BatchTokenEntry {
  tokenIdentifier: string;
  tokenAmount?: number | bigint;
  amount?: number | bigint;
  receiverSparkAddress?: string;
  to?: string;
}
export interface ClaimDepositOptions {
  txid: string;
  vout?: number;
  maxFeeSats?: number;
  /** Default 10 (% of the quoted credit, at most 25,000 sats). */
  maxFeePct?: number;
  dryRun?: boolean;
}
export interface WithdrawOptions extends PaymentHoldOptions {
  /** An L1 Bitcoin address. */
  to: string;
  amount: number | bigint;
  speed?: "FAST" | "MEDIUM" | "SLOW";
  maxFeeSats?: number;
  /** Default 10 (% of the amount). */
  maxFeePct?: number;
  dryRun?: boolean;
}
export interface FetchL402Options {
  method?: string;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  maxFeeSats?: number;
  /** The price the user approved (default 10,000): never raise it to fit a challenge. */
  maxAmountSats?: number;
  /** POST/PATCH only: send the request again with the pass already paid for (no new payment). */
  resend?: boolean;
  /** What the agent says the purchase is for. Kept with the hold; it can't change the question. */
  claims?: PaymentHoldOptions["claims"];
}
export interface ForgetL402Options {
  method?: string;
}
export interface StatusOptions {
  /** Also ask the SSP (5 s deadline): connections.lightning, LIGHTNING_UNREACHABLE. */
  checkLightning?: boolean;
}

// --- Results ---

/** Whether the user's limits would ask about the previewed payment. It stores nothing and looks at no earlier payment. */
export interface ApprovalPreview {
  needed: boolean;
  /** Why: "above_limit", "new_recipient", "unlisted_token". */
  reasons: string[];
  /** The question, word for word; null when none is needed. */
  question: string | null;
}
/**
 * The same call after the payment went through: nothing new was sent, and this
 * is the earlier one. For a day after one that asked; for as long as its hold is
 * kept (30 days) after one that was ever in doubt, with no limits set too. If
 * `sentAt` is not recent and a new payment is meant, pass `again: true`.
 */
export interface RepeatedTransfer {
  /** The earlier transfer's id. */
  id: string | null;
  totalValue: number;
  receiverIdentityPublicKey: string;
  alreadySent: true;
  /** When it was sent (ms). */
  sentAt: number;
  holdId: string | null;
  /** Holds sent as a replacement for this one: both were paid. */
  alsoSent?: string[];
}
/** The same for a token send. */
export interface RepeatedTokenTransfer extends Pick<RepeatedTransfer, "alreadySent" | "sentAt" | "holdId" | "alsoSent"> {
  /** The earlier transaction's hash. */
  id: string | null;
}
/** The same for a withdrawal. */
export interface RepeatedWithdrawal extends Pick<RepeatedTransfer, "alreadySent" | "sentAt" | "holdId" | "alsoSent"> {
  /** The Bitcoin transaction that paid out. */
  coopExitTxid: string | null;
  transferId: string | null;
}
/** The same for a list of Spark invoices, in the SDK's shape; each transferResponse has only its `id`. */
export type RepeatedFulfillment = FulfillSparkInvoiceResponse & Pick<RepeatedTransfer, "alreadySent" | "sentAt" | "holdId" | "alsoSent">;
/** A payment that asked first, or ended in doubt. */
export interface HeldPayment {
  holdId: string;
  state: HoldState;
  /** Why a closed one is closed. */
  why: PaymentHold["why"];
  op: PaymentOp;
  /** What it pays, in words. */
  payment: string;
  reasons: string[];
  /** What the question said about earlier payments. */
  notes: string[];
  claims: Record<string, string | number>;
  createdAt: number;
  expiresAt: number | null;
  approvedUntil: number | null;
  sentAt: number | null;
  parts: Array<{ legs: number[]; state: HoldState; transferId: string | null; result: PaymentResult | null }>;
}
export interface TransferPreview {
  dryRun: true;
  operation: "spark_transfer";
  from: string;
  to: string;
  amount: string;
  unit: "sats";
  estimatedFee: "0";
  /** The transferId passed, echoed. A preview doesn't check whether it is held. */
  transferId?: string;
  network: SparkNetworkName;
  approval: ApprovalPreview;
}
export interface LightningPayPreview {
  dryRun: true;
  operation: "lightning_pay";
  from: string;
  invoice: string;
  amount: string;
  unit: "sats";
  estimatedFee: string;
  maxFeeSats: string;
  maxAmountSats: string;
  /** false: the live call would refuse (capReason says why). */
  withinCap: boolean;
  capReason: string;
  network: "lightning";
  preferSpark: boolean;
  approval: ApprovalPreview;
}
/** The same call after the payment went through: nothing new was sent, and this is the earlier one. */
export interface RepeatedLightningPayment {
  /** The earlier send's id; its transfer id when it went over Spark. */
  id: string | null;
  transferId: string | null;
  /** null when it went over Spark (sparkDirect). */
  paymentPreimage: string | null;
  settled: true;
  sparkDirect?: true;
  feeSats?: number;
  alreadySent: true;
  /** When it was sent (ms). */
  sentAt: number;
  holdId: string;
  /** Holds sent as a replacement for this one: both were paid. */
  alsoSent?: string[];
}
export type LightningPayResult = (LightningSendRequest | WalletTransfer) & {
  /** With the dedup store on: true means the original payment's result, replayed; nothing new left. */
  dedupReused?: boolean;
  /** spark-sdk 0.17: a retry that asked Spark about the earlier, held Lightning payment of this invoice (resumeLightningSend) instead of paying anew. The request is that payment's; read its status. */
  resumed?: boolean;
  feeSats: number;
  /** Set when feeSats is the fee cap standing in for a fee nobody has reported. */
  feeNote?: string;
};
export type SettleResult =
  | (WalletTransfer & {
      dedupReused?: boolean;
      paymentPreimage: null;
      settled: true;
      sparkDirect: true;
      lastStatus: string | null;
      feeSats: 0;
    })
  | (LightningSendRequest & {
      dedupReused?: boolean;
      paymentPreimage: string | null;
      /** false after the polls ran out: NOT a failure; check getLightningSendRequest(result.id) before anything else. */
      settled: boolean;
      lastStatus: string | null;
      feeSats?: number;
      feeNote?: string;
    });
export interface FulfillPreview {
  dryRun: true;
  operation: "fulfill_spark_invoice";
  from: string;
  entries: Array<{ invoice: string; to: string; amount: string; type: "sats" | "tokens" }>;
  network: SparkNetworkName;
  approval: ApprovalPreview;
}
export interface TokenTransferPreview {
  dryRun: true;
  operation: "token_transfer";
  from: string;
  to: string;
  tokenIdentifier: string;
  amount: string;
  unit: "tokens";
  estimatedFee: "0";
  network: SparkNetworkName;
  approval: ApprovalPreview;
}
export interface BatchTokenTransferPreview {
  dryRun: true;
  operation: "token_transfer";
  from: string;
  entries: Array<{ to: string; tokenIdentifier: string; amount: string }>;
  totals: Array<{ tokenIdentifier: string; amount: string }>;
  unit: "tokens";
  estimatedFee: "0";
  network: SparkNetworkName;
  approval: ApprovalPreview;
}
export interface ClaimPreview {
  dryRun: true;
  operation: "claim_deposit";
  txid: string;
  vout: number;
  creditSats: string;
  maxFeeSats: string;
  network: SparkNetworkName;
}
export interface WithdrawPreview {
  dryRun: true;
  operation: "l1_withdraw";
  from: string;
  to: string;
  amount: string;
  unit: "sats";
  estimatedFee: string;
  maxFeeSats: string | null;
  withinCap: boolean;
  capReason: string;
  speed: "FAST" | "MEDIUM" | "SLOW";
  network: "bitcoin";
  quote: CoopExitFeeQuote | null;
  approval: ApprovalPreview;
}
/**
 * `macaroon` + `preimage` are a bearer credential for the resource: don't log
 * them or put them in a reply.
 */
export type L402Result =
  | { paid: false; data: unknown }
  | {
      /** Whether THIS call made the payment: false when it presented a pass an earlier call paid for (`recovered`) or joined a call still running for the same URL (`joined`). True with `recovered` when the earlier call was refused before sending anything and this call made the purchase's only payment. */
      paid: boolean;
      recovered?: true;
      /** This call overlapped a fetchL402 for the same method + URL and shares its outcome; it paid nothing itself. */
      joined?: true;
      /**
       * The service's answer. Anything but a 2xx means this result is paid for
       * but may not be what was bought, and the pass is released: calling
       * again buys again. Reuse `macaroon` and `preimage` to ask again.
       */
      status: number;
      amountSats: number | null;
      macaroon: string;
      preimage: string;
      data: unknown;
    };
export type L402Preview =
  | { requiresPayment: false }
  | { requiresPayment: true; amountSats: number; invoice: string; macaroon: string | undefined; tokenExpiresAt: string | null };

export declare class SparkAgent {
  /**
   * Wrap a wallet that is already open; SparkAgent.create() is the usual way
   * in. Starts the recovery backup (a snapshot on disk, wallet listeners, a
   * timer) unless SPARK_LEAF_VAULT=off. Without create(), status() reports
   * the event stream as "unknown".
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} BAD_CONFIG
   * @throws {AgentError} POLICY_NOT_LOADED
   */
  constructor(wallet: SparkWallet, network: SparkNetworkName, options?: SparkAgentOptions);

  /**
   * Open the wallet and wrap it. Opening claims payments that arrived while
   * it was closed, and turns the wallet's privacy setting on unless
   * SPARK_PRIVACY=off. The returned `mnemonic` is the input echoed back: a
   * secret, never to be printed, logged or stored.
   * @sideEffect receive
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} BAD_CONFIG
   * @throws {AgentError} POLICY_NOT_LOADED
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  static create(
    mnemonic: string | Uint8Array,
    network?: SparkNetworkName,
    options?: CreateOptions,
  ): Promise<{ agent: SparkAgent; mnemonic: string | undefined }>;

  /**
   * The rolling-window spend against the budget in force (seed-bound, which
   * overrides SPARK_DAILY_BUDGET_SATS, else the env one), tightened by the
   * user's daily limit, or { disabled: true } when none is set.
   * @sideEffect read
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} SPEND_LEDGER_MISSING
   * @throws {AgentError} SPEND_LEDGER_BAD_SIGNATURE
   * @throws {AgentError} SPEND_LEDGER_UNREADABLE
   * @throws {AgentError} STORAGE_ERROR
   */
  spendStatus(): Promise<SpendStatus>;

  /**
   * The user's spending limits as every money call reads them (fresh each
   * time, so a change applies without a restart); limits is null when none
   * are set. They change only with `sparkbtcbot limits set`, on the user's
   * own message.
   * @sideEffect read
   * @throws {AgentError} LIMITS_UNREADABLE
   */
  limits(): Promise<{ path: string; limits: SpendingLimits | null }>;

  /**
   * @sideEffect read
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  getIdentity(): Promise<{ address: string; publicKey: string }>;

  /**
   * The claimed balance, plus what has arrived and is being claimed
   * (incomingSats). An L1 deposit that isn't claimed yet shows in
   * listPendingDeposits(), not here.
   * @sideEffect read
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  getBalance(): Promise<SparkAgentBalance>;

  /**
   * The static, reusable L1 deposit address (the operators create it on the first call).
   * @sideEffect receive
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  getDepositAddress(): Promise<string>;

  /**
   * Confirmed L1 deposits not claimed yet; an empty array means nothing to claim.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  listPendingDeposits(options?: ListPendingDepositsOptions): Promise<PendingDeposit[]>;

  /**
   * Always refuses: the operators currently refuse to claim single-use
   * deposits. Use getDepositAddress().
   * @sideEffect receive
   * @throws {AgentError} SINGLE_USE_DEPOSITS_UNAVAILABLE
   */
  getSingleUseDepositAddress(): Promise<never>;

  /**
   * A Spark-to-Spark transfer (free). The allowlist and the budget apply;
   * the allowlist applies to a dry run too. When one of the user's limits says
   * to ask first it throws APPROVAL_REQUIRED (err.question, err.holdId); after
   * the user's yes is recorded, the same call sends, once. The same call after
   * a payment in doubt checks that one first; after one that asked and went
   * through it returns that one with alreadySent.
   * With no limits set it can still ask, about an earlier payment like this
   * one that ended in doubt, or never went through.
   * @sideEffect spend
   * @dryRun read
   * @throws {AgentError} LIMIT_DENIED
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} RECIPIENT_INVALID
   * @throws {AgentError} RECIPIENT_NOT_ALLOWED
   * @throws {AgentError} STORAGE_ERROR
   * @throws {AgentError} INSUFFICIENT_FUNDS
   * @throws {AgentError} SPEND_BUDGET_EXCEEDED
   * @throws {AgentError} SPEND_LEDGER_MISSING
   * @throws {AgentError} SPEND_LEDGER_BAD_SIGNATURE
   * @throws {AgentError} SPEND_LEDGER_UNREADABLE
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   * @throws {PaymentCommittedError} PAYMENT_COMMITTED
   * @throws {AgentError} AGENT_CLOSED
   * @throws {AgentError} PAYMENT_ALREADY_SETTLED
   * @throws {AgentError} TRANSFER_ID_CONFLICT
   * @throws {AgentError} SDK_UNSUPPORTED
   * @throws {AgentError} APPROVAL_REQUIRED
   * @throws {AgentError} APPROVAL_DECLINED
   * @throws {AgentError} APPROVALS_FULL
   * @throws {AgentError} APPROVALS_UNREADABLE
   * @throws {AgentError} CONCURRENT_PAYMENT_ATTEMPT
   */
  transfer(options: TransferOptions & { dryRun: true }): Promise<TransferPreview>;
  transfer(options: TransferOptions & { dryRun?: false }): Promise<WalletTransfer | RepeatedTransfer>;
  transfer(options: TransferOptions): Promise<TransferPreview | WalletTransfer | RepeatedTransfer>;

  /**
   * Payments that asked first or ended in doubt, newest first. A finished one
   * stays for 30 days.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} APPROVALS_UNREADABLE
   * @throws {AgentError} STORAGE_ERROR
   */
  heldPayments(options?: HeldPaymentsOptions): Promise<HeldPayment[]>;

  /**
   * Wait until another process records an answer to a hold's question, or
   * timeoutMs passes; returns the hold as it stands. In chat, end the turn
   * instead: the user's answer comes in their next message.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} APPROVALS_UNREADABLE
   * @throws {AgentError} STORAGE_ERROR
   */
  waitForHeld(holdId: string, options?: WaitForHeldOptions): Promise<HeldPayment>;

  /**
   * Take back a question nobody has answered. Returns the hold as it stands:
   * an answered one is unchanged.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} APPROVALS_UNREADABLE
   * @throws {AgentError} STORAGE_ERROR
   */
  cancelHeld(holdId: string): Promise<HeldPayment>;

  /**
   * What became of a Spark send that ended in PAYMENT_COMMITTED carrying
   * err.transferId (spark-sdk 0.16). committed: paid, don't pay again.
   * idInUse: a committed send holds the id; check `transfer` is this payment.
   * notSent: it won't complete; a new payment needs a new transferId.
   * unknown: still unknown; send the same payment again with this transferId
   * (it can't pay twice), or ask later. Syncs held sends; moves no money.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SDK_UNSUPPORTED
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  resolveSendOutcome(transferId: string): Promise<SendOutcomeResult>;

  /**
   * Sats transfers, newest first (tokens: getTokenTransactions). One time
   * bound or the other, not both.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  getTransfers(
    limit?: number,
    offset?: number,
    createdAfter?: Date,
    createdBefore?: Date,
  ): Promise<{ transfers: WalletTransfer[]; offset: number }>;

  /**
   * This wallet's token transactions, newest first.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  getTokenTransactions(options?: GetTokenTransactionsOptions): Promise<ReadableTokenTransaction[]>;

  /**
   * One token transaction by the hash a token send returned; null when the operators have none.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  getTokenTransaction(hash: string): Promise<ReadableTokenTransaction | null>;

  /**
   * A BOLT11 invoice to this wallet; 0 sats makes it amountless.
   * @sideEffect receive
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  createLightningInvoice(amountSats: number | bigint, memo?: string, options?: CreateLightningInvoiceOptions): Promise<string>;

  /**
   * An invoice to check later with getInvoiceStatus(id), one per order;
   * every payer pays it over Lightning.
   * @sideEffect receive
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  createTrackedInvoice(amountSats: number | bigint, memo?: string, options?: CreateTrackedInvoiceOptions): Promise<TrackedInvoice>;

  /**
   * Where a tracked invoice stands; null when there is no such invoice.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  getInvoiceStatus(id: string): Promise<InvoiceStatus | null>;

  /**
   * Pay a BOLT11 invoice under the amount and fee ceilings and the budget,
   * with one persisted dedup id per invoice. Most callers want payAndSettle.
   * When one of the user's limits says to ask first it throws
   * APPROVAL_REQUIRED (err.question, err.holdId); after the user's yes is
   * recorded, the same call pays, once, and waits up to a minute for the
   * proof. The same call after that returns the first payment (alreadySent).
   * With no limits set it can still ask, about an earlier payment like this
   * one that ended in doubt, or never went through.
   * @sideEffect spend
   * @dryRun read
   * @throws {AgentError} LIMIT_DENIED
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} INVOICE_INVALID
   * @throws {AgentError} PAYMENT_HASH_MISMATCH
   * @throws {AgentError} AMOUNT_MISMATCH
   * @throws {AgentError} INVOICE_EXPIRED
   * @throws {AgentError} AMOUNT_OVER_LIMIT
   * @throws {AgentError} FEE_OVER_LIMIT
   * @throws {AgentError} INSUFFICIENT_FUNDS
   * @throws {AgentError} SPEND_BUDGET_EXCEEDED
   * @throws {AgentError} SPEND_LEDGER_MISSING
   * @throws {AgentError} SPEND_LEDGER_BAD_SIGNATURE
   * @throws {AgentError} SPEND_LEDGER_UNREADABLE
   * @throws {AgentError} STORAGE_ERROR
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   * @throws {AgentError} TRANSFER_ID_CONFLICT
   * @throws {AgentError} CONCURRENT_PAYMENT_ATTEMPT
   * @throws {AgentError} DEDUP_ENTRY_UNREADABLE
   * @throws {AgentError} PAYMENT_ALREADY_SETTLED
   * @throws {AgentError} LIGHTNING_PAYMENT_FAILED
   * @throws {AgentError} PAYMENT_RETURNING
   * @throws {PaymentCommittedError} PAYMENT_COMMITTED
   * @throws {AgentError} AGENT_CLOSED
   * @throws {AgentError} APPROVAL_REQUIRED
   * @throws {AgentError} APPROVAL_DECLINED
   * @throws {AgentError} APPROVALS_FULL
   * @throws {AgentError} APPROVALS_UNREADABLE
   */
  payLightningInvoice(bolt11: string, options: PayLightningInvoiceOptions & { dryRun: true }): Promise<LightningPayPreview>;
  payLightningInvoice(bolt11: string, options?: PayLightningInvoiceOptions & { dryRun?: false }): Promise<LightningPayResult | RepeatedLightningPayment>;
  payLightningInvoice(bolt11: string, options?: PayLightningInvoiceOptions): Promise<LightningPayPreview | LightningPayResult | RepeatedLightningPayment>;

  /**
   * The SSP's fee estimate for paying an invoice, in sats.
   * @sideEffect read
   * @throws {AgentError} INVOICE_INVALID
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  estimateLightningFee(bolt11: string, amountSats?: number | bigint): Promise<number>;

  /**
   * @sideEffect read
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  getLightningSendRequest(id: string): Promise<LightningSendRequest | null>;

  /**
   * payLightningInvoice, then wait for the preimage (the proof of payment).
   * It asks first, and answers a repeat, as payLightningInvoice does.
   * `settled: false` after the polls run out is NOT a failure: check
   * getLightningSendRequest(result.id) before anything else.
   * With no limits set it can still ask, about an earlier payment like this
   * one that ended in doubt, or never went through.
   * @sideEffect spend
   * @dryRun read
   * @throws {AgentError} LIMIT_DENIED
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} INVOICE_INVALID
   * @throws {AgentError} PAYMENT_HASH_MISMATCH
   * @throws {AgentError} AMOUNT_MISMATCH
   * @throws {AgentError} INVOICE_EXPIRED
   * @throws {AgentError} AMOUNT_OVER_LIMIT
   * @throws {AgentError} FEE_OVER_LIMIT
   * @throws {AgentError} INSUFFICIENT_FUNDS
   * @throws {AgentError} SPEND_BUDGET_EXCEEDED
   * @throws {AgentError} SPEND_LEDGER_MISSING
   * @throws {AgentError} SPEND_LEDGER_BAD_SIGNATURE
   * @throws {AgentError} SPEND_LEDGER_UNREADABLE
   * @throws {AgentError} STORAGE_ERROR
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   * @throws {AgentError} TRANSFER_ID_CONFLICT
   * @throws {AgentError} CONCURRENT_PAYMENT_ATTEMPT
   * @throws {AgentError} DEDUP_ENTRY_UNREADABLE
   * @throws {AgentError} PAYMENT_ALREADY_SETTLED
   * @throws {AgentError} LIGHTNING_PAYMENT_FAILED
   * @throws {AgentError} PREIMAGE_MISMATCH
   * @throws {AgentError} PAYMENT_RETURNING
   * @throws {PaymentCommittedError} PAYMENT_COMMITTED
   * @throws {AgentError} AGENT_CLOSED
   * @throws {AgentError} APPROVAL_REQUIRED
   * @throws {AgentError} APPROVAL_DECLINED
   * @throws {AgentError} APPROVALS_FULL
   * @throws {AgentError} APPROVALS_UNREADABLE
   */
  payAndSettle(bolt11: string, options: PayAndSettleOptions & { dryRun: true }): Promise<LightningPayPreview>;
  payAndSettle(bolt11: string, options?: PayAndSettleOptions & { dryRun?: false }): Promise<SettleResult | RepeatedLightningPayment>;
  payAndSettle(bolt11: string, options?: PayAndSettleOptions): Promise<LightningPayPreview | SettleResult | RepeatedLightningPayment>;

  /**
   * A native Spark invoice for sats; omit amountSats for an amountless one.
   * @sideEffect receive
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  createSatsInvoice(amountSats?: number | bigint, memo?: string): Promise<string>;

  /**
   * A native Spark invoice for tokens (amount in base units).
   * @sideEffect receive
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  createTokenInvoice(tokenIdentifier: string, amount?: bigint, memo?: string): Promise<string>;

  /**
   * Pay Spark invoices (sats or tokens). The allowlist applies to each
   * invoice's receiver, in a dry run too; the budget counts the sats ones.
   * It asks first, and answers a repeat, as transfer does. A call that asks
   * pays its invoices one at a time: when one fails, the same call again pays
   * only the rest. Sats and tokens can't share a call that asks.
   * With no limits set it can still ask, about an earlier payment like this
   * one that ended in doubt, or never went through.
   * @sideEffect spend
   * @dryRun read
   * @throws {AgentError} LIMIT_DENIED
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} INVOICE_INVALID
   * @throws {AgentError} AMOUNT_MISMATCH
   * @throws {AgentError} RECIPIENT_NOT_ALLOWED
   * @throws {AgentError} STORAGE_ERROR
   * @throws {AgentError} INSUFFICIENT_FUNDS
   * @throws {AgentError} INVOICE_REFUSED
   * @throws {AgentError} SPEND_BUDGET_EXCEEDED
   * @throws {AgentError} SPEND_LEDGER_MISSING
   * @throws {AgentError} SPEND_LEDGER_BAD_SIGNATURE
   * @throws {AgentError} SPEND_LEDGER_UNREADABLE
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   * @throws {PaymentCommittedError} PAYMENT_COMMITTED
   * @throws {AgentError} AGENT_CLOSED
   * @throws {AgentError} PAYMENT_ALREADY_SETTLED
   * @throws {AgentError} TRANSFER_ID_CONFLICT
   * @throws {AgentError} SDK_UNSUPPORTED
   * @throws {AgentError} INVOICE_EXPIRED
   * @throws {AgentError} CONCURRENT_PAYMENT_ATTEMPT
   * @throws {AgentError} APPROVAL_REQUIRED
   * @throws {AgentError} APPROVAL_DECLINED
   * @throws {AgentError} APPROVALS_FULL
   * @throws {AgentError} APPROVALS_UNREADABLE
   */
  fulfillInvoice(invoices: FulfillInvoiceEntry[], options: FulfillInvoiceOptions & { dryRun: true }): Promise<FulfillPreview>;
  fulfillInvoice(invoices: FulfillInvoiceEntry[], options?: FulfillInvoiceOptions & { dryRun?: false }): Promise<FulfillSparkInvoiceResponse | RepeatedFulfillment>;
  fulfillInvoice(invoices: FulfillInvoiceEntry[], options?: FulfillInvoiceOptions): Promise<FulfillPreview | FulfillSparkInvoiceResponse | RepeatedFulfillment>;

  /**
   * Send tokens. The allowlist applies; the sats budget doesn't count tokens.
   * Returns the transaction hash. It asks first, and answers a repeat, as
   * transfer does.
   * With no limits set it can still ask, about an earlier payment like this
   * one that ended in doubt, or never went through.
   * @sideEffect spend
   * @dryRun read
   * @throws {AgentError} LIMIT_DENIED
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} RECIPIENT_INVALID
   * @throws {AgentError} RECIPIENT_NOT_ALLOWED
   * @throws {AgentError} STORAGE_ERROR
   * @throws {AgentError} INSUFFICIENT_FUNDS
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   * @throws {PaymentCommittedError} PAYMENT_COMMITTED
   * @throws {AgentError} AGENT_CLOSED
   * @throws {AgentError} CONCURRENT_PAYMENT_ATTEMPT
   * @throws {AgentError} APPROVAL_REQUIRED
   * @throws {AgentError} APPROVAL_DECLINED
   * @throws {AgentError} APPROVALS_FULL
   * @throws {AgentError} APPROVALS_UNREADABLE
   * @throws {AgentError} PAYMENT_ALREADY_SETTLED
   */
  transferTokens(options: TransferTokensOptions & { dryRun: true }): Promise<TokenTransferPreview>;
  transferTokens(options: TransferTokensOptions & { dryRun?: false }): Promise<string | RepeatedTokenTransfer>;
  transferTokens(options: TransferTokensOptions): Promise<TokenTransferPreview | string | RepeatedTokenTransfer>;

  /**
   * Several token outputs in one transaction; one disallowed recipient blocks
   * the batch. Returns the transaction hash. It asks first, and answers a
   * repeat, as transfer does: one question for the whole batch.
   * With no limits set it can still ask, about an earlier payment like this
   * one that ended in doubt, or never went through.
   * @sideEffect spend
   * @dryRun read
   * @throws {AgentError} LIMIT_DENIED
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} RECIPIENT_INVALID
   * @throws {AgentError} RECIPIENT_NOT_ALLOWED
   * @throws {AgentError} STORAGE_ERROR
   * @throws {AgentError} INSUFFICIENT_FUNDS
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   * @throws {PaymentCommittedError} PAYMENT_COMMITTED
   * @throws {AgentError} AGENT_CLOSED
   * @throws {AgentError} INVOICE_EXPIRED
   * @throws {AgentError} PAYMENT_ALREADY_SETTLED
   * @throws {AgentError} CONCURRENT_PAYMENT_ATTEMPT
   * @throws {AgentError} APPROVAL_REQUIRED
   * @throws {AgentError} APPROVAL_DECLINED
   * @throws {AgentError} APPROVALS_FULL
   * @throws {AgentError} APPROVALS_UNREADABLE
   */
  batchTransferTokens(transfers: BatchTokenEntry[], options: BatchTransferTokensOptions & { dryRun: true }): Promise<BatchTokenTransferPreview>;
  batchTransferTokens(transfers: BatchTokenEntry[], options?: BatchTransferTokensOptions & { dryRun?: false }): Promise<string | RepeatedTokenTransfer>;
  batchTransferTokens(transfers: BatchTokenEntry[], options?: BatchTransferTokensOptions): Promise<BatchTokenTransferPreview | string | RepeatedTokenTransfer>;

  /**
   * Claim a confirmed deposit at this wallet's static address. The SSP's fee
   * comes out of the deposit, under a size-aware ceiling.
   * @sideEffect receive
   * @dryRun read
   * @throws {AgentError} LIMIT_DENIED
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} DEPOSIT_NOT_FOUND
   * @throws {AgentError} DEPOSIT_LOOKUP_INCOMPLETE
   * @throws {AgentError} SINGLE_USE_DEPOSITS_UNAVAILABLE
   * @throws {AgentError} QUOTE_UNREADABLE
   * @throws {AgentError} FEE_OVER_LIMIT
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   * @throws {AgentError} CLAIM_OUTCOME_UNKNOWN
   * @throws {AgentError} AGENT_CLOSED
   */
  claimDeposit(options: ClaimDepositOptions & { dryRun: true }): Promise<ClaimPreview>;
  claimDeposit(options: ClaimDepositOptions & { dryRun?: false }): Promise<ClaimStaticDepositOutput | null>;
  claimDeposit(options: ClaimDepositOptions): Promise<ClaimPreview | ClaimStaticDepositOutput | null>;

  /**
   * The SSP's quote for a cooperative exit. Moves no value out, though the
   * SDK may restructure leaves to price it: a connection lost mid-call
   * (SPARK_UNAVAILABLE) and a refusal or failed swap (SPARK_REFUSED) are
   * retryable "check-first" (a leaf swap with the SSP may be in flight), not
   * "yes" or "no". Only the SDK's pre-send refusals (INSUFFICIENT_FUNDS,
   * BAD_INPUT) keep theirs. withdraw's quote fetch, dry run included, is the
   * same.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} INSUFFICIENT_FUNDS
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  getWithdrawalFeeQuote(amountSats: number | bigint, onchainAddress: string): Promise<CoopExitFeeQuote | null>;

  /**
   * A cooperative exit to an L1 address, bound to the fee it vetted, which
   * comes out of `amount`. The allowlist and the budget (the amount) apply. It
   * asks first, and answers a repeat, as transfer does; the question shows the
   * highest fee, and a fee above that asks again. An exit in doubt is looked
   * for in the history and never sent again by itself.
   * With no limits set it can still ask, about an earlier payment like this
   * one that ended in doubt, or never went through.
   * @sideEffect spend
   * @dryRun read
   * @throws {AgentError} LIMIT_DENIED
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} RECIPIENT_INVALID
   * @throws {AgentError} RECIPIENT_NOT_ALLOWED
   * @throws {AgentError} STORAGE_ERROR
   * @throws {AgentError} INSUFFICIENT_FUNDS
   * @throws {AgentError} FEE_OVER_LIMIT
   * @throws {AgentError} QUOTE_UNREADABLE
   * @throws {AgentError} SPEND_BUDGET_EXCEEDED
   * @throws {AgentError} SPEND_LEDGER_MISSING
   * @throws {AgentError} SPEND_LEDGER_BAD_SIGNATURE
   * @throws {AgentError} SPEND_LEDGER_UNREADABLE
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   * @throws {PaymentCommittedError} PAYMENT_COMMITTED
   * @throws {AgentError} AGENT_CLOSED
   * @throws {AgentError} CONCURRENT_PAYMENT_ATTEMPT
   * @throws {AgentError} APPROVAL_REQUIRED
   * @throws {AgentError} APPROVAL_DECLINED
   * @throws {AgentError} APPROVALS_FULL
   * @throws {AgentError} APPROVALS_UNREADABLE
   */
  withdraw(options: WithdrawOptions & { dryRun: true }): Promise<WithdrawPreview>;
  withdraw(options: WithdrawOptions & { dryRun?: false }): Promise<CoopExitRequest | RepeatedWithdrawal>;
  withdraw(options: WithdrawOptions): Promise<WithdrawPreview | CoopExitRequest | RepeatedWithdrawal>;

  /**
   * Sign with this wallet's identity key (hex DER). No money moves, but a
   * signature can authorize something elsewhere.
   * @sideEffect read
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  signMessage(text: string): Promise<string>;

  /**
   * Whether `signature` over `text` is this wallet's own.
   * @sideEffect read
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  verifyOwnSignature(text: string, signature: string | Uint8Array): Promise<boolean>;

  /**
   * Fetch a resource behind an L402 paywall, paying its challenge under the
   * price and fee ceilings and the budget. A purchase that paid but didn't
   * deliver, or whose payment is in doubt, is held on disk
   * (~/.spark/l402-holds/, SPARK_L402_HOLDS_PATH), and the next call for the
   * same URL and method, in this process or a new one, finishes it instead of
   * buying again. So is one whose payment failed while its sats may still be
   * locked (LIGHTNING_PAYMENT_FAILED, check-first): the next call buys again
   * only once that send reads USER_SWAP_RETURNED. A call that overlaps one
   * still running for the same method + URL joins it in-process (`joined:
   * true`, `paid: false`) and is refused across processes; with a different
   * body it is refused with CONCURRENT_PAYMENT_ATTEMPT before anything is
   * fetched or paid. No dry run: previewL402(url) shows the price.
   * When one of the user's limits says to ask first it throws
   * APPROVAL_REQUIRED; the yes covers this method, URL and body, at up to 5%
   * above the quoted price. Each call after a delivered one is a new purchase;
   * within five minutes of one that asked, it asks.
   * With no limits set it can still ask, about an earlier payment like this
   * one that ended in doubt, or never went through.
   * @sideEffect spend
   * @throws {AgentError} L402_HOLD_UNREADABLE
   * @throws {AgentError} LIMIT_DENIED
   * @throws {AgentError} LIMITS_UNREADABLE
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SERVICE_UNAVAILABLE
   * @throws {AgentError} SERVICE_RESPONSE_INVALID
   * @throws {AgentError} L402_CHALLENGE_INVALID
   * @throws {AgentError} L402_TOKEN_EXPIRED
   * @throws {AgentError} L402_TOO_MANY_HELD
   * @throws {AgentError} INVOICE_INVALID
   * @throws {AgentError} INVOICE_EXPIRED
   * @throws {AgentError} AMOUNT_OVER_LIMIT
   * @throws {AgentError} FEE_OVER_LIMIT
   * @throws {AgentError} INSUFFICIENT_FUNDS
   * @throws {AgentError} SPEND_BUDGET_EXCEEDED
   * @throws {AgentError} SPEND_LEDGER_MISSING
   * @throws {AgentError} SPEND_LEDGER_BAD_SIGNATURE
   * @throws {AgentError} SPEND_LEDGER_UNREADABLE
   * @throws {AgentError} STORAGE_ERROR
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   * @throws {AgentError} CONCURRENT_PAYMENT_ATTEMPT
   * @throws {AgentError} DEDUP_ENTRY_UNREADABLE
   * @throws {AgentError} LIGHTNING_PAYMENT_FAILED
   * @throws {PaymentCommittedError} PAYMENT_COMMITTED
   * @throws {AgentError} AGENT_CLOSED
   * @throws {AgentError} SERVICE_REDIRECTED
   * @throws {AgentError} TRANSFER_ID_CONFLICT
   * @throws {AgentError} APPROVAL_REQUIRED
   * @throws {AgentError} APPROVAL_DECLINED
   * @throws {AgentError} APPROVALS_FULL
   * @throws {AgentError} APPROVALS_UNREADABLE
   */
  fetchL402(url: string, options?: FetchL402Options): Promise<L402Result>;

  /**
   * Lift this agent's hold on a URL (a paid pass not yet delivered, a payment
   * in doubt, a refused pass, a failed payment whose send never read
   * USER_SWAP_RETURNED), so the next fetchL402 for it may buy again: a
   * second purchase if the earlier payment went through. Call it only on the
   * user's say-so. Removes the hold's file too (~/.spark/l402-holds/), so no
   * later process finishes it either. Returns whether anything was held. A
   * purchase the user was asked about is set aside instead: the next fetchL402
   * closes its payment hold, never pays it, presents its pass if it turns out
   * paid, and otherwise asks.
   * @sideEffect unlock
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} STORAGE_ERROR
   */
  forgetL402(url: string, options?: ForgetL402Options): boolean;

  /**
   * The price of an L402 resource, without paying.
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   * @throws {AgentError} SERVICE_UNAVAILABLE
   * @throws {AgentError} L402_CHALLENGE_INVALID
   * @throws {AgentError} SERVICE_REDIRECTED
   */
  previewL402(url: string): Promise<L402Preview>;

  /**
   * Called for each payment the wallet claims from its live event stream.
   * Payments claimed as the wallet opens, or as its stream reconnects, don't
   * call it: after boot, check getBalance() or getTransfers().
   * @sideEffect read
   * @throws none
   */
  onTransferReceived(callback: (transferId: string, updatedBalance: bigint) => void): void;

  /**
   * @sideEffect read
   * @throws none
   */
  onDepositConfirmed(callback: (depositId: string, updatedBalance: bigint) => void): void;

  /**
   * The recovery backup's health, or { disabled: true } with SPARK_LEAF_VAULT=off.
   * @sideEffect read
   * @throws none
   */
  vaultHealth(): VaultHealth;

  /**
   * One look at whether this agent can work: call it before a task, or when
   * something seems off. It reports what it finds and never throws for it.
   * About 100 ms; no network call after cleanup().
   * @sideEffect read
   * @throws {AgentError} BAD_INPUT
   */
  status(options?: StatusOptions): Promise<SparkAgentStatus>;

  /**
   * Flush the backup if a change is unsaved, then close the wallet. Don't use
   * this agent afterwards.
   * @sideEffect read
   * @throws {AgentError} SPARK_UNAVAILABLE
   * @throws {AgentError} SPARK_REFUSED
   */
  cleanup(): Promise<void>;
}

/**
 * Whether a Lightning send status means the payee was not paid (the payment
 * is over). Whether the sats are back is another question: only
 * USER_SWAP_RETURNED says so.
 * @sideEffect read
 * @throws none
 */
export declare function isTerminalLightningFailure(status: unknown): boolean;

/**
 * Read an L402 challenge: the WWW-Authenticate header first, then the JSON
 * body (which it consumes).
 * @sideEffect read
 * @throws none
 */
export declare function parseL402Challenge(response: {
  headers: { get(name: string): string | null };
  json(): Promise<any>;
}): Promise<{ invoice: string | undefined; macaroon: string | undefined }>;

/**
 * Who a Spark invoice pays, decoded from the invoice itself.
 * @sideEffect read
 * @throws {AgentError} INVOICE_INVALID
 */
export declare function sparkInvoiceReceiver(
  invoice: string,
  network: SparkNetworkName,
): {
  identityPublicKey: string;
  address: string;
  invoiceFields: DecodedSparkAddressData["sparkInvoiceFields"];
};
