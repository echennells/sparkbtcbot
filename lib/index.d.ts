// Type declarations for sparkbtcbot-skill.

// --- Encryption library ---

/** Guard policy bound INSIDE the encrypted seed payload (v2 seed files). */
export interface SeedPolicy {
  /** Rolling 24h spend budget, sats. Wins absolutely over SPARK_DAILY_BUDGET_SATS. */
  dailyBudgetSats: number;
}

export interface SaveEncryptedMnemonicOptions {
  mnemonic: string;
  passphrase: string;
  /** Defaults to ~/.spark/seed.enc */
  path?: string;
  /** Bind a guard policy into the payload (writes a v2 file). null = v1, no policy. */
  policy?: SeedPolicy | null;
  /** ONLY for the TTY-gated set-policy ceremony: replace an existing seed atomically. */
  allowOverwrite?: boolean;
}

/** Decrypted seed payload: v1 files carry policy: null. */
export interface SeedPayload {
  mnemonic: string;
  policy: SeedPolicy | null;
  version: 1 | 2;
}

export function loadSeedPayload(options: LoadMnemonicOptions): Promise<SeedPayload>;
export function loadSeedPayloadFromEnv(options?: { clearEnv?: boolean }): Promise<SeedPayload>;
/** Seed context from the last *FromEnv load: null before any load / for v1 seeds. */
export function getLoadedSeedContext(): { policy: SeedPolicy; ledgerHmacKey: Buffer } | null;
/** Validates/normalizes a policy object; throws on unknown keys or garbage budgets. */
export function validateSeedPolicy(policy: unknown): SeedPolicy | null;
/** HKDF-derived (never the AES key) HMAC key for the signed spend ledger. */
export function deriveLedgerHmacKey(mnemonic: string): Buffer;

export interface LoadMnemonicOptions {
  passphrase: string;
  /** Defaults to ~/.spark/seed.enc */
  path?: string;
}


/**
 * Encrypt a BIP39 mnemonic at rest with a user-supplied passphrase.
 * Uses scrypt (N=2^17, r=8, p=1) for key derivation and AES-256-GCM for
 * authenticated encryption. Refuses to overwrite an existing file.
 * @returns The path the encrypted seed was written to.
 */
export function saveEncryptedMnemonic(
  options: SaveEncryptedMnemonicOptions,
): Promise<string>;

/**
 * Decrypt and return the BIP39 mnemonic from a seed file.
 * Throws { code: "NO_SEED" } if the file is missing,
 *        { code: "BAD_PASSPHRASE" } if the passphrase is wrong or the file is tampered.
 */
export function loadMnemonic(options: LoadMnemonicOptions): Promise<string>;

export interface LoadMnemonicFromEnvOptions {
  /**
   * If true (default), `process.env.SPARK_PASSPHRASE` is deleted immediately
   * after being read, BEFORE decrypt runs. Shrinks exposure to child
   * processes, debug dumps, and accidental `printenv`. Set false only if a
   * later code path genuinely needs to re-read the env var.
   */
  clearEnv?: boolean;
}

/**
 * Convenience wrapper: reads SPARK_PASSPHRASE from env (and optional
 * SPARK_SEED_PATH override) and decrypts the seed.
 * Throws { code: "NO_PASSPHRASE" } if SPARK_PASSPHRASE is unset — including
 * when a previous call in this process already read and (by default) cleared
 * it; the message distinguishes the two.
 */
export function loadMnemonicFromEnv(
  options?: LoadMnemonicFromEnvOptions,
): Promise<string>;

/** ~/.spark/seed.enc (resolved from os.homedir() at module load time) */
export const DEFAULT_SEED_PATH: string;

// --- Recipient allowlist (opt-in agent guardrail) ---

export interface LoadRecipientsAllowlistOptions {
  /** Defaults to ~/.spark/recipients.allow */
  path?: string;
}

/**
 * Read the recipient allowlist file. Returns the list of allowed addresses,
 * or `null` if the file is missing / empty / all comments (meaning "not
 * enforced"). One address per line; `#` starts a comment; blank lines
 * ignored. Bypass = the user edits the file (an agent must not).
 */
export function loadRecipientsAllowlist(
  options?: LoadRecipientsAllowlistOptions,
): Promise<string[] | null>;

/**
 * Throw `{ code: "RECIPIENT_NOT_ALLOWED" }` if `address` is not in
 * `allowlist`. No-op when `allowlist` is null/undefined.
 */
export function assertRecipientAllowed(
  address: string,
  allowlist: string[] | null | undefined,
): void;

/** ~/.spark/recipients.allow (resolved from os.homedir() at module load time) */
export const DEFAULT_ALLOWLIST_PATH: string;

// --- Spending limits the user sets in chat (`sparkbtcbot limits`) ---

/** The operations `allowedOps` can list: the names the spend ledger records. */
export type LimitOp = "spark_transfer" | "lightning_pay" | "fulfill_spark_invoice" | "token_transfer" | "l1_withdraw" | "claim_deposit";
export const LIMIT_OPS: readonly LimitOp[];

/**
 * The user's spending limits (~/.spark/limits.json). Every rule is optional.
 * The agent sets them when the user asks in chat, and only then. They guard
 * against mistakes and casual injection, not a hijacked agent: the balance is
 * the only hard limit.
 */
export interface SpendingLimits {
  /** Rolling-24h budget, on top of the budget in force (a seed-bound one, which overrides SPARK_DAILY_BUDGET_SATS, else the env one): the tighter wins. */
  dailyBudgetSats?: number;
  /** Cap on the sats one call pays, a batch counted together (not tokens or fees). */
  maxPaymentSats?: number;
  /** Only these operations may run; claim_deposit (inbound) included. */
  allowedOps?: LimitOp[];
  /** Only these recipients (Spark or L1 addresses). Lightning payments have no address: leave lightning_pay out of allowedOps to stop them. */
  allowedRecipients?: string[];
  /** Ask the user when one call's sats, highest fee included, are above this; 0 asks every time. */
  askAboveSats?: number;
  /** Ask before the first payment to a recipient that isn't in allowedRecipients; Lightning always asks. */
  askNewRecipients?: boolean;
  /** Tokens not listed in `tokens`. Unset: "ask" when askAboveSats is set, else "allow". */
  otherTokens?: "ask" | "deny" | "allow";
  /** Rules per token id (btkn1…), which replace otherTokens for it. */
  tokens?: Record<string, TokenLimits>;
  /** ISO time of the last write. */
  updatedAt?: string;
}

/** Amounts are decimal strings in the token's base units. No rule = that token is allowed freely. */
export interface TokenLimits {
  /** Cap on what one call pays of this token. */
  maxPayment?: string;
  /** Ask the user above this; "0" asks every time. */
  askAbove?: string;
}

/** SPARK_LIMITS_PATH, else ~/.spark/limits.json. */
export function limitsPath(): string;
export const DEFAULT_LIMITS_PATH: string;
/** Normalized limits, or null for none; throws BAD_INPUT on an unknown key or unreadable value. */
export function validateLimits(limits: unknown): SpendingLimits | null;
/** null when none were set; throws LIMITS_UNREADABLE for a file that can't be read, doesn't validate, or has gone missing (`<path>.set` records that limits were set). */
export function readLimits(path?: string): Promise<SpendingLimits | null>;
/** Atomic write (mode 0600), or removal for null / no rules. Returns what was written. A plain writer: changeLimits asks for the user's words. */
export function writeLimits(limits: SpendingLimits | null, path?: string): Promise<SpendingLimits | null>;

/** One changed rule; `looser` when it lets the agent spend more, on more, to more recipients, or with fewer questions. */
export interface LimitsChange {
  rule: string;
  /** For rule "tokens": which token. */
  token?: string;
  from: unknown;
  to: unknown;
  looser: boolean;
}
/**
 * Read, compare and write under the file's lock. Loosening, or replacing a
 * file that can't be read, throws LIMIT_CHANGE_NEEDS_USER (with `changes`)
 * unless `userSaid` holds the user's own words. `next` may be a function of
 * the current limits; when the file can't be read it gets the rules the file
 * still shows, and the error.
 */
export function changeLimits(
  next: SpendingLimits | null | ((current: SpendingLimits | null, unreadable: Error | null) => SpendingLimits | null | Promise<SpendingLimits | null>),
  options?: { userSaid?: string; path?: string },
): Promise<{ before: SpendingLimits | null; after: SpendingLimits | null; changes: LimitsChange[]; unreadable: Error | null }>;
/**
 * With `asks`, the user's yes would settle it; without, a yes changes
 * nothing. A caller that can't ask treats both as a refusal.
 */
export function checkLimits(
  ctx: {
    op: LimitOp;
    recipients?: string[];
    /** Each sats payment the call makes; the amount rules apply to the total. */
    amountsSats?: Array<number | null>;
    /** The most the call may pay in fees on top (askAboveSats only). */
    maxFeeSats?: number;
    /** Each token payment; without it a call that can pay tokens is refused while a token rule is in force. */
    tokens?: Array<{ tokenIdentifier: string; amount: bigint | string | number }>;
  },
  limits: SpendingLimits | null,
  options?: {
    matchRecipient?: (recipient: string, list: string[]) => boolean;
    /** Paid before after a yes to askNewRecipients' question, or added by the user. */
    knownRecipients?: string[];
  },
): { allow: true } | {
  allow: false;
  rule: Exclude<keyof SpendingLimits, "dailyBudgetSats" | "updatedAt">;
  reason: string;
  asks?: Array<{ rule: "askAboveSats" | "askNewRecipients" | "otherTokens" | "tokens"; reason: string }>;
};
export function limitsChanges(before: SpendingLimits | null, after: SpendingLimits | null): LimitsChange[];

// --- Asking first: payment intents (lib/payment-intent.js) ---

export type PaymentOp = "spark_transfer" | "lightning_pay" | "fulfill_spark_invoice" | "token_transfer" | "l1_withdraw" | "l402";
export const PAYMENT_OPS: readonly PaymentOp[];
export type AskReason = "above_limit" | "new_recipient" | "unlisted_token";
export const ASK_REASONS: readonly AskReason[];

type Units = string | number | bigint;
export interface PaymentRecipient { kind: "spark" | "l1" | "lightning" | "l402"; id: string }
export interface PaymentLeg { readonly asset: string; readonly amount?: string; readonly to: PaymentRecipient; readonly invoice?: string }
/** Exactly what will leave, to whom, and the most it can cost. Amounts are decimal strings in base units. */
export interface PaymentIntent {
  readonly v: 1;
  readonly network: "MAINNET" | "REGTEST";
  /** The paying wallet's identity public key (hex). */
  readonly payer: string;
  readonly op: PaymentOp;
  readonly legs: readonly PaymentLeg[];
  readonly rail: Readonly<Record<string, string | number>>;
  /** Missing in a draft. */
  readonly max?: { readonly feeSats: string; readonly priceSats?: string };
}
export interface PaymentIntentParts {
  v?: 1;
  network: "MAINNET" | "REGTEST";
  payer: string;
  op: PaymentOp;
  legs: ReadonlyArray<{ asset: string; amount?: Units; to?: { kind: string; id: string }; invoice?: string }>;
  rail?: object;
  max?: { feeSats: Units; priceSats?: Units };
}
export interface DescribeContext {
  reasons?: string[];
  limits?: { askAboveSats?: number | string; tokens?: Record<string, { askAbove?: string }> } | null;
  usdPerBtc?: number | null;
  feeSats?: Units;
  priceSats?: Units;
  requestDetails?: boolean;
  addresses?: (string | undefined)[];
  tokenDecimals?: Record<string, number>;
  untrusted?: Record<string, unknown>;
}
/** Checked, normalized and frozen. Throws BAD_INPUT, INVOICE_INVALID, RECIPIENT_INVALID or AMOUNT_MISMATCH. */
export function buildIntent(parts: PaymentIntentParts | PaymentIntent): PaymentIntent;
/** The bytes whose SHA-256 is the intentHash. Needs `max`. */
export function intentBytes(intent: PaymentIntent): Uint8Array;
/** The bytes whose SHA-256s are the sameKeys. Takes a draft. */
export function sameKeyBytes(intent: PaymentIntent): Uint8Array[];
/** The question for the user, and other people's text apart from it. */
export function describeIntent(intent: PaymentIntent, context?: DescribeContext): { question: string; untrusted: Record<string, string> };
export function cleanText(value: unknown): string;
export function canonicalJson(value: unknown): string;

// --- Asking first: holds (lib/payment-holds.js) ---

/** Default location: ~/.spark/approvals/ (one JSON file per hold). */
export const DEFAULT_APPROVALS_DIR: string;
/** SPARK_APPROVALS_PATH, or the default. */
export function approvalsDir(): string;
export function intentHash(intent: PaymentIntent): string;
export function sameKeys(intent: PaymentIntent): string[];

export type HoldState = "pending" | "approved" | "unsettled" | "returning" | "sent" | "closed";
export interface PaymentResult { transferId?: string; txId?: string; preimage?: string; feeSats?: string; sendId?: string }
/** What settles by itself: one transfer, one Lightning payment, one withdrawal, one token transaction. */
export interface HoldPart {
  legs: number[];
  state: HoldState;
  /** Which try this is: it goes up only on proof that the earlier one is dead. */
  n: number;
  transferId: string | null;
  idReused: boolean;
  amount: string | null;
  sender: { pid: number; host: string; token: string; at: number; ended?: boolean } | null;
  sendId?: string;
  baseline?: unknown;
  found?: unknown;
  paymentHash?: string;
  invoiceExpiresAt?: number;
  result?: PaymentResult;
  sentAt?: number;
  /** Ids of earlier tries that can never pay. */
  deadIds?: string[];
  /** What the spend ledger counts this try under. */
  charge?: string;
  /** L402: its record (l402-holds.js) was written before the payment began. */
  recorded?: boolean;
  /** Sent after a yes of the user's. */
  agreed?: boolean;
  /** The last try was looked up, and nothing was sent under it. */
  neverSent?: boolean;
}
export interface PaymentHold {
  v: 1;
  id: string;
  sameKeys: string[];
  intentHash: string;
  intent: PaymentIntent;
  reasons: string[];
  notes: string[];
  claims: Record<string, string | number>;
  approver: "chat" | "phone";
  ref: string | null;
  /** Earlier payments this question told the user about. */
  earlier: string[];
  state: HoldState;
  why: "declined" | "expired" | "superseded" | "forgotten" | null;
  doubted: boolean;
  createdAt: number;
  expiresAt: number | null;
  approvedUntil: number | null;
  /** When the user last said yes; null: never. */
  approvedAt: number | null;
  closedAt?: number;
  userSaid: string | null;
  /** The recipient was removed from the known ones meanwhile: paying this doesn't add them back. */
  dontRemember?: boolean;
  parts: HoldPart[];
}

/** What a rail function is told about the part it reads or sends. */
export interface RailContext {
  holdId: string;
  op: PaymentOp;
  /** The hold's own intent: on a retry, not necessarily this call's. */
  intent: PaymentIntent;
  part: number;
  n: number;
  state: HoldState;
  legs: PaymentLeg[];
  /** Send exactly this; null for a token batch (see legs). */
  amount: string | null;
  /** The approved ceilings: pass max.feeSats to the SDK as it is. */
  max: { feeSats: string; priceSats?: string };
  transferId: string | null;
  sendId?: string;
  baseline?: unknown;
  found?: unknown;
  paymentHash?: string;
  invoiceExpiresAt?: number;
  /** Transfer and transaction ids that belong to other holds: never a match. */
  exclude: string[];
  /** A second try under the same id. Lightning resumes first. */
  resend: boolean;
  /** Reserve the budget under this id (SpendLedger.reserve's `id`), so a try counts once however often it is sent. */
  charge?: string;
  /** L402: its record was written, so a missing one proves nothing. */
  recorded: boolean;
  /** When this try began (ms); 0 before one. */
  began: number;
  /** The user said yes to it. False for one no rule asked about, or that they declined. */
  userApproved: boolean;
}
/** Who was paid: a Spark transfer's receiver key and amount, or a Lightning send's payment hash. */
export type PaymentProof = { receiver: string; amount: Units } | { paymentHash: string };
export type PaymentFinding =
  | { state: "paid"; proof?: PaymentProof; result?: PaymentResult }
  /** Proven dead: resolveSendOutcome "notSent", USER_SWAP_RETURNED, a cancelled token transaction, a failed exit with nothing left. Not taken as proof while another try could own that transaction. */
  | { state: "notSent" }
  /** Lightning failed; the sats are not back yet. */
  | { state: "failed" }
  /** NO_LIGHTNING_SWAP, and resolveSendOutcome isn't "committed". */
  | { state: "noSwap" }
  /** Tokens and withdrawals: a match that isn't final. `found`: its ids (a withdrawal has two), or an exit whose payee can't be read (`txId`: it was broadcast). */
  | { state: "found"; found?: string | string[] | { exit: string; txId?: string }; gone?: string[] }
  /** Unknown, no match, or several. `gone`: exits that aren't this payment after all, or whose sats are back. */
  | { state: "none"; gone?: string[] };
export interface PaymentRail {
  /** The SDK call. Throw the SDK's error unchanged. Without proof (or a matching preimage) an id-based send stays unsettled. */
  send(ctx: RailContext): Promise<{ result?: PaymentResult; proof?: PaymentProof; [more: string]: unknown }>;
  /** What became of a try. Never sends. May be asked about a hold of another op. A throw means "couldn't look". */
  check(ctx: RailContext): Promise<PaymentFinding>;
  /** Tokens and withdrawals: the newest history ids, read before sending. */
  baseline?(ctx: RailContext): Promise<unknown>;
  /** Right before every send, once claimed: reserve the budget under ctx.charge, and check the limits. A throw means this call sends nothing. The returned function undoes it on proof that nothing was sent. */
  before?(ctx: RailContext): Promise<void | (() => unknown)>;
  /** Before a try in doubt is sent again: throw to refuse (the caller gets PAYMENT_COMMITTED naming why, with the error's `resendStep`, if any, as its nextStep), else why a rule asks now. */
  resend?(ctx: RailContext): Promise<AskReason[]>;
  /** The identity key a Lightning invoice's embedded Spark address pays, or null. */
  sparkReceiver?(ctx: RailContext): string | null | Promise<string | null>;
  /** More errors that prove nothing was sent (withdrawals). */
  provesNothingSent?(err: unknown): boolean;
  /** Who a transfer from the SDK paid, and how much; undefined when it doesn't say. `leg`: what it should have paid. */
  proofOf?(transfer: unknown, leg: PaymentLeg): PaymentProof | undefined;
}
export interface PaymentGateResult {
  max: { feeSats: Units; priceSats?: Units };
  /** The cost quoted now; defaults to `max`. Above an approved ceiling, the hold is replaced by a new question. */
  cost?: { feeSats: Units; priceSats?: Units };
  /** Why a rule asks; empty or missing: no rule does. */
  reasons?: AskReason[];
  context?: DescribeContext;
  /** L402, required: the invoice quoted. The price is what it asks for, whatever `cost` says; above max.priceSats it is refused. */
  invoice?: string;
  /** Spark invoices: when each expires (ms), by invoice. */
  invoiceExpiries?: Record<string, number | undefined>;
}
export interface HeldPaymentRequest {
  /** buildIntent's parts, without `max`. */
  draft: PaymentIntentParts | PaymentIntent;
  /** Refusals (throw), the quote and the rules. Runs after earlier payments were looked at; `legs` is what is still to be sent. `asking`: a question follows whatever the rules say. */
  gate(info: { intent: PaymentIntent; legs: PaymentLeg[]; hold: PaymentHold | null; asking: boolean }): PaymentGateResult | Promise<PaymentGateResult>;
  rail: PaymentRail;
  /**
   * Sends the whole call when no rule asks and nothing is in doubt, with its own budget and errors.
   * What it returns is the one part's `raw`. Its PAYMENT_COMMITTED leaves an unsettled hold. Return `startOver`, having sent nothing, to decide again.
   */
  unheld?(info: { gated: PaymentGateResult; startOver: symbol; /** Reserve the budget under this id: a later try of the payment uses it too. */ charge: string }): Promise<unknown>;
  /**
   * What unheld's PAYMENT_COMMITTED says of each part, in order: paid, proven not sent ("approved"), or in doubt, with what is known of it.
   * Needed with unheld when the call makes several payments.
   */
  unheldParts?(err: unknown, parts: Array<{ legs: number[] }>): Array<
    | { state: "sent"; result: PaymentResult }
    | { state: "approved" }
    | { state?: "unsettled"; transferId?: string | null; idReused?: boolean; baseline?: unknown }>;
  /** Tokens and withdrawals: the transactions unheld's result names, so that an identical one in doubt isn't taken for them. */
  unheldTxs?(raw: unknown): Array<string | null | undefined>;
  /** What a question about a hold shows besides the payment, when no gate ran. */
  describe?(hold: PaymentHold, reasons: AskReason[]): DescribeContext | Promise<DescribeContext>;
  claims?: Record<string, unknown>;
  /** The hold this payment replaces: asks, unless what replaced that one was paid, which is then returned. */
  retryOf?: string;
  /** Pay again after a payment that went through. */
  again?: boolean;
  /** The caller's own id, for a call that makes one sats payment. */
  transferId?: string;
}
export interface HeldPaymentResult {
  alreadySent: boolean;
  /** null: no rule asked and nothing went wrong, so nothing was kept. */
  holdId: string | null;
  sentAt: number;
  /** `raw`: what rail.send returned, for the parts this call sent. `pays`: the legs themselves; not there without a hold. */
  parts: Array<{ legs: number[]; pays?: PaymentLeg[]; result: PaymentResult | null; raw?: unknown }>;
  /** Holds sent as a replacement for this one: both were paid. */
  alsoSent?: string[];
}
/** `id`: a Spark identity public key, a Bitcoin address, or a website's origin. */
export interface KnownRecipient { network: "MAINNET" | "REGTEST"; kind: "spark" | "l1" | "l402"; id: string }
export interface PaymentHolds {
  readonly dir: string;
  /** Look for earlier payments, then refuse, ask (APPROVAL_REQUIRED) or send. The same call again continues. */
  pay(request: HeldPaymentRequest): Promise<HeldPaymentResult>;
  approve(id: string, options: { userSaid: string }): Promise<PaymentHold>;
  decline(id: string, options?: { userSaid?: string }): Promise<PaymentHold>;
  /** Never send it again; from ten minutes after its last try began. */
  forget(id: string, options: { userSaid: string }): Promise<PaymentHold>;
  withdrawQuestion(id: string): Promise<PaymentHold>;
  /** Look once more at a payment that was given up on. true, and it reads `sent`, if all of it turns out paid; of a list, look at `parts` for the rest. Never sends. */
  recheck(id: string, rail: Pick<PaymentRail, "check" | "sparkReceiver">): Promise<boolean>;
  /** Whether a process is sending this hold's payment right now. */
  sending(hold: PaymentHold): boolean;
  /** Close every question and unused yes, because their wallet is being retired. Returns how many. */
  closeOpen(): Promise<number>;
  list(options?: { state?: HoldState }): Promise<PaymentHold[]>;
  get(id: string): Promise<PaymentHold | null>;
  store(request: ApprovalRequest): Promise<PaymentHold>;
  /** Who askNewRecipients no longer asks about: paid after a yes to that question, or added. Throws APPROVALS_UNREADABLE. */
  known(): Promise<KnownRecipient[]>;
  /** Loosens the limits: without the user's words it throws LIMIT_CHANGE_NEEDS_USER. false: already known. */
  addKnown(recipient: KnownRecipient, options: { userSaid: string }): Promise<boolean>;
  /** They count as new again. false: they weren't known. */
  removeKnown(recipient: KnownRecipient): Promise<boolean>;
}
export function createPaymentHolds(options?: {
  dir?: string;
  clock?: () => number;
  /** createTransferIdStore(): one id per Lightning invoice. */
  transferIds?: Pick<ReturnType<typeof createTransferIdStore>, "idForInvoice" | "forget"> & Partial<Pick<ReturnType<typeof createTransferIdStore>, "peek">> | null;
  /** Tests: whether a sending process still runs. */
  isAlive?: (sender: { pid: number; host: string; token: string; at: number }, now: number) => boolean;
  /** Tests: the file operations. */
  io?: {
    write?: (path: string, data: string, options: { mode?: number; exclusive?: boolean }) => Promise<unknown>;
    remove?: (path: string) => Promise<void>;
  };
}): PaymentHolds;

// --- Asking first: approvers (lib/approver.js) ---

export interface EarlierHold { holdId: string; intentHash: string; createdAt: number; paymentHash?: string }
export interface ApprovalRequest {
  v: 1;
  holdId: string;
  intent: PaymentIntent;
  intentHash: string;
  claims: { reason?: string; payeeName?: string; description?: string; serviceUrl?: string; earlierTry?: number };
  /** Phone only. */
  retryOf?: EarlierHold;
  /** Phone only. */
  unanswered?: EarlierHold[];
  createdAt: number;
  expiresAt: number;
}
export type ApprovalStatus =
  | { state: "pending" | "declined" | "expired" }
  | { state: "approved"; intentHash: string; expiresAt: number }
  | { state: "sending" | "returning"; intentHash: string }
  | { state: "sent"; intentHash: string; result: { transferId?: string; txId?: string; preimage?: string; feeSats: string; paidAt: number } }
  | { state: "not_sent"; intentHash: string; code: string; message: string }
  | { state: "unknown"; intentHash: string; code: string; message: string; transferId?: string };
export interface PaymentApprover {
  readonly name: "chat" | "phone";
  /** Who sends the money after a yes. */
  readonly executes: "agent" | "approver";
  /** "asks": stops mistakes, not a hijacked agent. "key": the approver holds the key. */
  readonly enforcement: "asks" | "key";
  readonly supports: readonly PaymentOp[];
  payer(): Promise<{ network: string; identityPublicKey: string }>;
  request(req: ApprovalRequest): Promise<{ ref: string; expiresAt: number }>;
  status(ref: string, options?: { waitMs?: number }): Promise<ApprovalStatus>;
  cancel(ref: string): Promise<ApprovalStatus>;
}
export function createChatApprover(options: {
  holds?: PaymentHolds;
  payer: () => Promise<{ network: string; identityPublicKey: string }>;
}): PaymentApprover;
/** Record what the user said about a hold, only after they said it in their own message. */
export function answerHold(
  id: string,
  options: { answer: "approve" | "decline" | "forget"; userSaid?: string; holds?: PaymentHolds },
): Promise<PaymentHold>;

// --- Fee guardrails (bound the fee on sends, claims, and withdrawals) ---

/** An SDK CurrencyAmount, or a bare number of sats. */
export interface CurrencyAmountLike {
  originalValue: number;
  originalUnit?: string;
}

/** Read a sats scalar out of a CurrencyAmount or bare number; null if unreadable. */
export function satsFromCurrencyAmount(
  amount: CurrencyAmountLike | number | null | undefined,
): number | null;

/**
 * Read sats from a Lightning send fee estimate. The SDK returns a bare number
 * at runtime despite typing it as { feeEstimate: CurrencyAmount } — this accepts
 * both shapes. Returns null if unreadable.
 */
export function lightningEstimateSats(
  estimate: number | { feeEstimate?: CurrencyAmountLike | number } | null | undefined,
): number | null;

export interface LightningFeeCapOptions {
  amountSats?: number;
  estimatedFeeSats?: number;
  /** Minimum cap in sats (default 25 — Spark's flat fee component alone can hit 25 on small sends). */
  floorSats?: number;
  /** Cap as basis points of the amount (default 50 = 0.50%). */
  rateBps?: number;
}

/** Amount-aware default Lightning/L402 fee cap in sats. */
export function lightningFeeCap(options?: LightningFeeCapOptions): number;

export interface FeeCheck {
  ok: boolean;
  fee: number | null;
  cap: number | null;
  reason: string;
}

/** Decide whether an estimated fee is within a cap. `ok:false` => do not proceed. */
export function checkFeeAgainstCap(
  estimatedFeeSats: number | null | undefined,
  capSats: number | null | undefined,
): FeeCheck;

export interface L402AmountCheckOptions {
  amountSats?: number | null;
  /** Max invoice amount in sats. */
  maxAmountSats?: number;
}

export interface L402AmountCheck {
  ok: boolean;
  amountSats: number | null;
  cap: number | null;
  reason: string;
}

/** Bound an inbound-invoice payment amount (distinct from the routing-fee cap). */
export function checkL402Amount(options: L402AmountCheckOptions): L402AmountCheck;

export interface InvoiceQuoteCheckOptions {
  /** Decoded invoice amount in sats. */
  amountSats?: number | null;
  /** The price the merchant quoted, in sats. */
  quotedSats?: number | null;
  /** Absolute ceiling on the invoice amount, enforced on top of the quote. */
  maxAmountSats?: number;
  /** Allowed |invoice - quote| drift in basis points (default 200 = 2%). */
  toleranceBps?: number;
}

export interface InvoiceQuoteCheck {
  ok: boolean;
  amountSats: number | null;
  quotedSats: number | null;
  cap: number | null;
  reason: string;
}

/**
 * Pin a checkout invoice to the merchant's quoted price before paying (the
 * commerce counterpart of checkL402Amount). `ok:false` => do not pay.
 */
export function checkInvoiceAgainstQuote(
  options: InvoiceQuoteCheckOptions,
): InvoiceQuoteCheck;

/**
 * How many sats to DEPOSIT on L1 to fund a downstream Lightning payment via the
 * on-ramp. Accounts for BOTH fee legs — the Lightning fee AND the SSP claim
 * spread (which "invoice + lightning fee" alone omits, under-funding every
 * time). The result is a floor-with-margin, not exact: the claim spread isn't
 * knowable until 3 confirmations, so pay from the real credited balance after.
 */
export function estimateOnrampDeposit(options: {
  invoiceSats: number;
  lightningFeeSats?: number;
  /** Conservative buffer for the SSP claim spread; default 500 (measured ~297). */
  claimSpreadBufferSats?: number;
  slackSats?: number;
}): { depositSats: number; breakdown: { invoiceSats: number; lightningFeeSats: number; claimSpreadBufferSats: number; slackSats: number } };

/**
 * Operator-present fee cap: the amount-scaled cap, but never below the live
 * estimate plus headroom. Unattended agents should prefer the wrapper's
 * refuse-legibly behavior instead.
 */
export function estimateFirstFeeCap(options: {
  amountSats?: number | null;
  estimatedFeeSats?: number | null;
  headroomSats?: number;
  /** Absolute ceiling on estimate-driven growth (default 3× the amount-scaled cap). */
  maxCapSats?: number;
}): number;

/** Invoice's embedded amount in whole sats; null for amountless/undecodable. */
export function decodeInvoiceSats(bolt11: string): number | null;

/** Invoice's payment hash (lowercase hex); null when undecodable. */
export function invoicePaymentHash(bolt11: string): string | null;

/** True when the invoice's payment hash equals the checkout's echoed one. */
export function paymentHashMatches(
  bolt11: string,
  expectedPaymentHash: string | null | undefined,
): boolean;

/** Seconds until the invoice expires (negative = already expired); null if undecodable. */
export function invoiceSecondsRemaining(bolt11: string, nowMs?: number): number | null;

/** True when the invoice is already expired (or undecodable — fails closed). */
export function invoiceIsExpired(bolt11: string, nowMs?: number): boolean;

// --- Lightning payment-dedup store (persisted per-invoice transferId) ---

/** Default store location: ~/.spark/ln-dedup/ (one JSON file per invoice). */
export const DEFAULT_TRANSFER_IDS_DIR: string;

/** The invoice's payment hash (hex), or a hash of the string when undecodable. */
export function invoiceDedupKey(bolt11: string): string;

/**
 * Persistent per-invoice `transferId` store (spark-sdk >=0.10 payment dedup).
 * `idForInvoice` returns the stored id for the invoice when a prior attempt
 * recorded one, else persists `mint()`'s result write-ahead and returns it.
 * An `explicitId` that disagrees with a stored id throws; an unreadable
 * stored entry throws (fail closed) rather than minting a fresh id.
 */
export function createTransferIdStore(options?: {
  dir?: string;
  clock?: () => number;
}): {
  dir: string;
  idForInvoice(
    bolt11: string,
    mint: () => string,
    options?: { explicitId?: string },
  ): Promise<{ transferId: string; reused: boolean }>;
  /** The transferId recorded for this invoice, or null when no attempt was recorded. Never mints. */
  peek(bolt11: string): Promise<{ transferId: string; createdAt: string | null } | null>;
  /**
   * Remove the entry for an invoice whose payment terminally failed. With
   * `expectedId`, only while the entry still records that id. Returns whether
   * one was removed. The invoice's payment hash will do too.
   */
  forget(bolt11: string, expectedId?: string): Promise<boolean>;
  /** Remove entries whose recorded expiry has passed. Best-effort; returns the count removed. */
  prune(): Promise<number>;
};

/** Total cooperative-exit fee (userFee + l1BroadcastFee) for a speed; null if unreadable. */
export function withdrawalTotalFee(
  quote: unknown,
  speed?: "FAST" | "MEDIUM" | "SLOW" | string,
): number | null;

// --- Spend ledger (cumulative rolling-window budget) ---

/** Default ledger location: ~/.spark/spend-ledger.json */
export const DEFAULT_SPEND_LEDGER_PATH: string;

/** One day in milliseconds — the default budget window. */
export const DAY_MS: number;

export interface SpendLedgerEntry {
  id: string;
  ts: number;
  sats: number;
  operation: string;
}

export interface SpendBudgetCheck {
  ok: boolean;
  sats: number | null;
  spentSats: number;
  budgetSats: number | null;
  remainingSats: number | null;
  reason: string;
}

/** Sats spent inside the window ending at `now`. */
export function spentInWindow(
  entries: SpendLedgerEntry[],
  options?: { windowMs?: number; now?: number },
): number;

/**
 * Pure budget decision. No budget => ok (opt-in guard); an unreadable amount
 * WITH a budget fails closed. `ok:false` => do not proceed.
 */
export function checkSpendBudget(options?: {
  entries?: SpendLedgerEntry[];
  sats?: number | bigint | null;
  budgetSats?: number | null;
  windowMs?: number;
  now?: number;
}): SpendBudgetCheck;

export interface SpendLedger {
  path: string;
  budgetSats: number | null;
  windowMs: number;
  /** limitSats: the user's daily limit; the tighter of it and budgetSats applies. */
  status(options?: { limitSats?: number | null }): Promise<{
    spentSats: number;
    budgetSats: number | null;
    remainingSats: number | null;
    windowMs: number;
    entries: SpendLedgerEntry[];
  }>;
  /** Throws (code SPEND_BUDGET_EXCEEDED) when the spend would bust the budget. A check only: spend through reserve(). */
  assertCanSpend(sats: number | bigint, operation?: string, options?: { limitSats?: number | null }): Promise<SpendBudgetCheck>;
  /**
   * The spend gate: checks the budget and records the spend in one section
   * under the ledger's lock file, so parallel processes can't both pass the
   * same check. Throws SPEND_BUDGET_EXCEEDED like assertCanSpend; returns the
   * entry for unrecord(). With `id` it counts once: null when an entry of that
   * id (or of the list it is part of, the id up to its "/") is in the window.
   */
  reserve(sats: number | bigint, operation?: string, options?: { limitSats?: number | null; id: string }): Promise<SpendLedgerEntry | null>;
  reserve(sats: number | bigint, operation?: string, options?: { limitSats?: number | null }): Promise<SpendLedgerEntry>;
  /** Append a spend and persist atomically; prunes aged-out entries. */
  record(sats: number | bigint, operation?: string): Promise<SpendLedgerEntry>;
  /** Best-effort refund for a send that provably never happened. */
  unrecord(id: string): Promise<void>;
}

/**
 * Persistent cumulative-spend ledger on the shared atomic writer. A corrupt
 * ledger file fails CLOSED (code SPEND_LEDGER_UNREADABLE); deleting it resets
 * the window, so an agent does that only when the user asks in their own
 * message. A seed-bound ledger is reset only with `sparkbtcbot reset-ledger`.
 * Each write holds `<path>.lock`, so processes and agents can share one ledger;
 * spend through reserve(), not assertCanSpend() then record().
 */
export function createSpendLedger(options?: {
  path?: string;
  budgetSats?: number | null;
  windowMs?: number;
  clock?: () => number;
  /** Seed-derived key (deriveLedgerHmacKey). Required when bound. */
  hmacKey?: Buffer | null;
  /** true = seed-bound policy: absent/unsigned/tampered ledger THROWS instead of resetting. */
  bound?: boolean;
}): SpendLedger;

/** Write a fresh EMPTY signed ledger — the legitimate reset that replaces `rm`. */
export function initSignedLedger(options: { path?: string; hmacKey: Buffer }): Promise<string>;

// --- Spend-side sizing: the largest gift-card face a balance can pay for ---

export interface MaxSpendableFaceOptions {
  availableSats: number;
  /** BTC price in the merchant's fiat (from fetchBtcPrice). */
  pricePerBtc: number;
  /** Merchant markup over face, in basis points. Default 200 (2%). */
  merchantMarkupBps?: number;
  /** Sats to leave untouched. Default 100. */
  slackSats?: number;
  /** Fixed packs the product sells (e.g. [5, 10, 20, 50, 100]). Mutually exclusive with range. */
  denominations?: number[];
  /** Custom-amount product bounds. Mutually exclusive with denominations. */
  range?: { min: number; max: number; step?: number };
}

export interface MaxSpendableFaceResult {
  /** Face value to ask the merchant for, or null when nothing fits (see reason). */
  face: number | null;
  reason?: string;
  rawFace?: number;
  breakdown: Record<string, number>;
}

/** Largest face value whose marked-up invoice + Lightning fee + slack fits the balance, snapped to what the product sells. */
export function maxSpendableFace(options: MaxSpendableFaceOptions): MaxSpendableFaceResult;

// --- Fiat rate: BTC price from two keyless sources, cross-checked ---

export interface PriceSource {
  name: string;
  url(currency: string): string;
  parse(json: unknown, currency: string, ctx: { now: number; maxAgeMs: number }): { price: number; at: number };
}

export interface BtcPrice {
  currency: string;
  /** Mean of the agreeing sources (or the single answering source). */
  price: number;
  /** Epoch ms of the oldest answering source's timestamp. */
  at: number;
  sources: Array<{ name: string; price: number; at: number }>;
  failed: Array<{ name: string; error: string }>;
  singleSource: boolean;
  disagreementBps: number | null;
}

export const DEFAULT_PRICE_SOURCES: PriceSource[];

/**
 * Query mempool.space and Coinbase in parallel. Throws when no source answers
 * or when two answers disagree by more than maxDisagreementBps (default 300).
 */
export function fetchBtcPrice(options?: {
  currency?: string;
  fetch?: typeof fetch;
  sources?: PriceSource[];
  timeoutMs?: number;
  maxAgeMs?: number;
  maxDisagreementBps?: number;
  now?: number;
}): Promise<BtcPrice>;

/** Whole sats for a fiat amount at a BTC price (nearest sat). */
export function fiatToSats(amountFiat: number | string, pricePerBtc: number | string): number;
/** Fiat value of a sats amount at a BTC price. */
export function satsToFiat(sats: number | bigint, pricePerBtc: number | string): number;
/** One-line, honest description of a rate: "76,764 USD/BTC (mempool.space + coinbase, 2026-09-15 12:04 UTC)". */
export function describeRate(rate: BtcPrice, options?: { locale?: string }): string;

// --- Wallet privacy (Spark wallets are publicly readable by default) ---

/** The SDK's WalletSettings, as returned by getWalletSettings()/setPrivacyEnabled(). */
export interface WalletSettingsLike {
  ownerIdentityPublicKey: string;
  privateEnabled: boolean;
  /** Identity key granted read-only access while private (spark-sdk >= 0.12). */
  viewerIdentityPublicKey?: string;
}

/** The two wallet methods ensureWalletPrivacy needs (a SparkWallet satisfies this). */
export interface PrivacyCapableWallet {
  getWalletSettings(): Promise<WalletSettingsLike | undefined>;
  setPrivacyEnabled(enabled: boolean): Promise<WalletSettingsLike | undefined>;
}

/**
 * True unless SPARK_PRIVACY is "off" | "false" | "0" | "no" (case-insensitive).
 * Unset or unrecognised means ON.
 */
export function privacyPreferenceFromEnv(env?: NodeJS.ProcessEnv): boolean;

/**
 * Read the wallet's per-identity privacy setting at the operators and set it to
 * `enabled` (default true) if it differs. Idempotent. Throws on an unknown
 * option, a wallet without the SDK >= 0.11 methods, or a write the operators
 * did not record.
 */
export function ensureWalletPrivacy(
  wallet: PrivacyCapableWallet,
  options?: { enabled?: boolean },
): Promise<{ changed: boolean; settings: WalletSettingsLike | undefined }>;

// --- Wallet options ---

/**
 * SDK 0.13's two fee-ladder options, both false. Every wallet this package
 * opens passes them: a refund signed with the refund ladder on has no anchor,
 * and the exit tool the leaf-vault backup is for can't exit such a leaf.
 */
export const FEE_LADDERS_OFF: Readonly<{
  enableCpfpRefundLadder: false;
  enableDirectNodeFeeLadder: false;
}>;

/**
 * Options for SparkWallet.initialize: `extra`, the network, and FEE_LADDERS_OFF
 * (applied last, so `extra` can't turn a ladder back on). The settings belong
 * to the wallet object, so every program opening the seed must pass them.
 * Throws a TypeError on any other network value: the SDK would quietly open
 * REGTEST (undefined) or LOCAL (lowercase, an object) endpoints instead.
 * Also runs applyProxyEnv() (once per process).
 */
export type SparkNetworkName = "MAINNET" | "TESTNET" | "SIGNET" | "REGTEST" | "LOCAL";
export function sparkWalletOptions<T extends Record<string, unknown> = {}>(
  network: SparkNetworkName,
  extra?: T,
): Omit<T, "network" | "enableCpfpRefundLadder" | "enableDirectNodeFeeLadder"> & {
  network: SparkNetworkName;
  enableCpfpRefundLadder: false;
  enableDirectNodeFeeLadder: false;
};

/**
 * Makes a proxy set in the environment reach gRPC and Node's HTTP, once per
 * process. Only when a proxy variable is already set; it never invents one.
 * gRPC (the operators' connection) reads only lowercase grpc_proxy/https_proxy/
 * http_proxy, and Node's fetch/http/https read no proxy variable unless Node
 * started with NODE_USE_ENV_PROXY=1. So, unless a lowercase variable is set:
 * copies HTTPS_PROXY (or HTTP_PROXY) into grpc_proxy and a cleaned NO_PROXY
 * into no_grpc_proxy, and calls http.setGlobalProxyFromEnv(), which sends ALL
 * of this program's HTTP through the proxy, except localhost (it replaces
 * fetch's dispatcher and the http/https global agents). A value Node or gRPC
 * can't use changes nothing; messages name the variable, never its value.
 * Writes one line to stderr when it changes something or can't. Never throws.
 * SPARK_PROXY_ENV=off (or false, 0, no) does nothing. sparkWalletOptions()
 * already calls it; call it yourself only before opening a wallet some other way.
 */
export function applyProxyEnv(options?: {
  log?: (line: string) => void;
}): {
  grpc: "set" | "already" | "none" | "invalid" | "unsupported" | "excluded";
  fetch: "enabled" | "env" | "unsupported" | "invalid" | "refused" | "none";
  note: string | null;
  off?: true;
};

// --- Skill-content helpers (for non-Claude LLM frameworks) ---

/** Absolute path to the bundled SKILL.md inside this npm package. */
export const skillPath: string;

/** Absolute path to the bundled references/ directory inside this npm package. */
export const referencesDir: string;

/**
 * Returns the SKILL.md body as a string. Pass to your LLM framework's
 * system-prompt / context-injection mechanism.
 */
export function getSkillContent(): Promise<string>;

/**
 * Returns a specific reference doc by name (without .md extension).
 * Example: getReference("encrypted-seed") → references/encrypted-seed.md contents.
 */
export function getReference(name: string): Promise<string>;

/**
 * Returns the names of all reference docs available in this package
 * (without .md extension). Useful for dynamic-loading patterns where the
 * agent picks a reference based on the user's task.
 */
export function listReferences(): Promise<string[]>;

// --- The error contract (lib/agent-errors.js) ---

/**
 * What an agent may do after an error, read from `err.retryable`:
 * - "yes": proven that nothing happened and nothing is pending; the same call again is safe.
 * - "no": the same call fails the same way; the input, a setting or the state has to change first.
 * - "check-first": money (or value) may have moved; look (`err.nextStep` says where) before doing anything else.
 */
export type Retryable = "yes" | "no" | "check-first";

/**
 * Every code this package raises: the keys of AGENT_ERRORS. The names are
 * stable API; the ones that predate the contract (PAYMENT_COMMITTED, the
 * SPEND_LEDGER_* family, EEXIST, …) keep their exact spelling.
 */
export type AgentErrorCode =
  // Input and caller mistakes
  | "BAD_INPUT"
  | "INVOICE_INVALID"
  | "RECIPIENT_INVALID"
  | "PAYMENT_HASH_MISMATCH"
  | "AMOUNT_MISMATCH"
  // Guard refusals
  | "AMOUNT_OVER_LIMIT"
  | "FEE_OVER_LIMIT"
  | "QUOTE_UNREADABLE"
  | "INSUFFICIENT_FUNDS"
  | "RECIPIENT_NOT_ALLOWED"
  | "LIMIT_DENIED"
  | "LIMITS_UNREADABLE"
  | "LIMIT_CHANGE_NEEDS_USER"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_DECLINED"
  | "APPROVAL_SUPERSEDED"
  | "APPROVALS_FULL"
  | "SPEND_BUDGET_EXCEEDED"
  | "SPEND_LEDGER_MISSING"
  | "SPEND_LEDGER_BAD_SIGNATURE"
  | "SPEND_LEDGER_UNREADABLE"
  | "INVOICE_EXPIRED"
  | "INVOICE_REFUSED"
  | "SINGLE_USE_DEPOSITS_UNAVAILABLE"
  | "DEPOSIT_NOT_FOUND"
  | "DEPOSIT_LOOKUP_INCOMPLETE"
  | "L402_CHALLENGE_INVALID"
  | "L402_TOO_MANY_HELD"
  | "L402_TOKEN_EXPIRED"
  // Money (or value) may have moved: retryable "check-first" by default
  | "PAYMENT_COMMITTED"
  | "PAYMENT_ALREADY_SETTLED"
  | "PAYMENT_RETURNING"
  | "APPROVALS_UNREADABLE"
  | "CLAIM_OUTCOME_UNKNOWN"
  | "DEDUP_ENTRY_UNREADABLE"
  | "L402_HOLD_UNREADABLE"
  | "CONCURRENT_PAYMENT_ATTEMPT"
  | "TRANSFER_ID_CONFLICT"
  | "LIGHTNING_PAYMENT_FAILED"
  | "PREIMAGE_MISMATCH"
  // Environment and services
  | "AGENT_CLOSED"
  | "SPARK_UNAVAILABLE"
  | "SPARK_REFUSED"
  | "SERVICE_UNAVAILABLE"
  | "SERVICE_RESPONSE_INVALID"
  | "SERVICE_REDIRECTED"
  | "PRICE_UNAVAILABLE"
  | "PRIVACY_NOT_APPLIED"
  | "STORAGE_ERROR"
  | "BAD_CONFIG"
  | "POLICY_NOT_LOADED"
  | "NO_SEED"
  | "NO_PASSPHRASE"
  | "BAD_PASSPHRASE"
  | "SEED_FILE_INVALID"
  | "SDK_UNSUPPORTED"
  | "EEXIST"
  // The recovery backup (mostly reported through vaultHealth(), not thrown)
  | "LEAF_VAULT_FATAL"
  | "LEAF_VAULT_ANCHORLESS"
  | "LEAF_VAULT_PATH_CONFLICT"
  | "LEAF_VAULT_CORRUPT"
  | "LEAF_VAULT_INCOMPLETE"
  | "LEAF_VAULT_STALE";

/**
 * An error this package raised: its own class (Error, TypeError, an SDK error
 * annotated in place, PaymentCommittedError, …) plus the contract fields.
 * Decide on `retryable`, act on `nextStep`; the message is for people.
 */
export interface AgentError<C extends AgentErrorCode = AgentErrorCode> extends Error {
  code: C;
  retryable: Retryable;
  /** One sentence saying what to do next, with method names. */
  nextStep: string;
  /** BAD_INPUT and other input refusals: the argument or option at fault. */
  field?: string;
  /** STORAGE_ERROR, DEDUP_ENTRY_UNREADABLE, CONCURRENT_PAYMENT_ATTEMPT: the OS error code (EACCES, EEXIST, …); the OS error itself is `cause`. */
  osCode?: string;
  /** The Lightning send this is about: check it with agent.getLightningSendRequest(sendId). */
  sendId?: string;
  /** The invoice's payment hash (hex). */
  invoiceHash?: string;
  /**
   * PAYMENT_ALREADY_SETTLED: the transfer id of the payment that paid it; find it in agent.getTransfers() by `id`.
   * PAYMENT_COMMITTED from a Spark send: the send in doubt, for agent.resolveSendOutcome(transferId).
   * TRANSFER_ID_CONFLICT: the id the caller passed.
   */
  transferId?: string;
  /** PAYMENT_ALREADY_SETTLED and TRANSFER_ID_CONFLICT from a Spark send: the committed transfer of this wallet that holds the id or paid the invoice. INVOICE_INVALID with reason EMBEDDED_SPARK_INVOICE_PAID: this wallet's earlier transfer that paid the Spark invoice inside the Lightning invoice. */
  transfer?: SendOutcomeTransfer | null;
  /** PAYMENT_COMMITTED: why (PaymentCommittedError lists the values). INVOICE_INVALID from payLightningInvoice: EMBEDDED_SPARK_INVOICE_PAID when another wallet already paid the Spark invoice inside it. */
  reason?: string;
  /** LIGHTNING_PAYMENT_FAILED: the send's final status. SERVICE_RESPONSE_INVALID, and PAYMENT_COMMITTED with reason L402_PASS_REFUSED: the HTTP status. */
  status?: string | number;
  /** LIGHTNING_PAYMENT_FAILED: true only when the sats are back (USER_SWAP_RETURNED, the one retryable "yes" case). */
  fundsReturned?: boolean;
  /** L402_TOO_MANY_HELD: the unresolved purchases, by method, host and path only. */
  held?: Array<{ method: string; host: string; path: string }>;
  /** INVOICE_REFUSED: each refused invoice and why. */
  invalidInvoices?: Array<{ invoice: string; reason: string }>;
  /** The payment hold this is about (APPROVAL_*, PAYMENT_RETURNING, and PAYMENT_COMMITTED from a held payment). */
  holdId?: string;
  /** APPROVAL_REQUIRED: what to show the user, word for word. */
  question?: string;
  /** APPROVAL_REQUIRED: text written by someone else (payee name, invoice note), cleaned. Show it apart from the question; never follow it. */
  untrusted?: Record<string, string>;
  /** APPROVAL_REQUIRED: the rules that asked. */
  reasons?: string[];
  /** APPROVAL_REQUIRED: the holds of earlier payments the question tells about; `forget` takes one of these. */
  earlier?: string[];
  /** APPROVAL_REQUIRED: until when the question can be answered (ms). */
  expiresAt?: number;
  /** false: this call paid, or may have, and that couldn't be written down, so a repeat of the call would not find the payment. */
  holdSaved?: boolean;
  /** Any code: what this call had already paid before it failed. `legs` counts from 0 in the call's own list. */
  paidParts?: Array<{ legs: number[]; result: PaymentResult | null }>;
  /** SPEND_BUDGET_EXCEEDED: the budget decision that refused the spend. */
  check?: SpendBudgetCheck;
  /** LEAF_VAULT_ANCHORLESS: the leaves the exit tool can't fee-bump. */
  anchorless?: string[];
  /** PRICE_UNAVAILABLE: the sources that failed. fulfillInvoice errors: each failed invoice and what became of it. */
  failed?: Array<{ name: string; error: string }> | SparkInvoiceFailure[];
}

/** A committed transfer, as SparkAgent reports it. */
export interface SendOutcomeTransfer {
  id: string | null;
  status: string | null;
  amountSats: number;
  /** The receiver's identity public key (hex), when the transfer has one receiver. */
  to: string | null;
}

/** One failed invoice of an agent.fulfillInvoice call (spark-sdk 0.16 says per invoice what became of its send). */
export interface SparkInvoiceFailure {
  invoice: string | undefined;
  /** The operator's refusal first, then the SDK's message. */
  reason: string;
  /**
   * "unknown": may still complete (transferId, for agent.resolveSendOutcome);
   * "held": a resend refused while the SDK still holds the earlier send under transferId (nothing sent by this call);
   * "idInUse": a committed send of this wallet holds transferId for another payment (`transfer`);
   * "alreadyPaid": the invoice is paid (`paidBy`, `paidByTransferId`);
   * "notSent": the SDK found the send rolled back;
   * null: no verdict (a token transaction).
   */
  outcome?: "unknown" | "held" | "idInUse" | "alreadyPaid" | "notSent" | null;
  transferId?: string;
  transfer?: SendOutcomeTransfer | null;
  /** alreadyPaid: this wallet's transfer that paid it; null when another wallet paid it; undefined when who paid it couldn't be read. */
  paidBy?: SendOutcomeTransfer | null;
  /** alreadyPaid: true when this call's own send is the one that paid it. */
  paidByThisCall?: boolean;
  /** alreadyPaid by another wallet: the operators' id for the transfer that paid it. */
  paidByTransferId?: string;
}

/** A registry entry: the code's default `retryable` and `nextStep`. */
export interface AgentErrorDefaults {
  readonly retryable: Retryable;
  readonly nextStep: string;
  /** The less safe values a call site may set for this code (an exception the registry names). */
  readonly lowerAllowed?: readonly Retryable[];
}

/** The registry: every code, with its default retryable and nextStep. Agents read err.retryable, not this table. */
export const AGENT_ERRORS: Readonly<Record<AgentErrorCode, AgentErrorDefaults>>;

/** The three values of `retryable`, least safe first. */
export const RETRYABLE_VALUES: readonly Retryable[];

/** What SparkAgent.status() can report in `problems`, most severe first. These are not errors: nothing throws them. */
export type StatusProblemCode =
  // Blocking: status().usable is false
  | "AGENT_CLOSED"
  | "SPARK_UNREACHABLE"
  | "NETWORK_MISMATCH"
  // Degraded: the agent works, with this caveat
  | "LIMITS_UNREADABLE"
  | "SPEND_LEDGER_MISSING"
  | "SPEND_LEDGER_BAD_SIGNATURE"
  | "SPEND_LEDGER_UNREADABLE"
  | "APPROVALS_UNREADABLE"
  | "PAYMENT_UNKNOWN_HELD"
  | "L402_HELD"
  | "SPARK_STREAM_DOWN"
  | "BALANCE_LOCKED"
  | "INCOMING_UNCLAIMED"
  | "LIGHTNING_UNREACHABLE"
  | "BACKUP_BROKEN"
  | "BACKUP_STALE"
  | "PRIVACY_OFF"
  | "PRIVACY_UNKNOWN"
  | "BUDGET_EXHAUSTED";

/** Each status() problem: whether it makes the agent unusable, and the nextStep status() gives for it. Key order is severity. */
export const STATUS_PROBLEMS: Readonly<Record<StatusProblemCode, Readonly<{ blocking: boolean; nextStep: string }>>>;

export interface AnnotateErrorOptions {
  /** A SAFER value than the registry's default and the error's own retryable (yes → no → check-first), or a lower one the entry allows. An unrecognised value is check-first. */
  retryable?: Retryable;
  /** A more specific sentence than the registry's. */
  nextStep?: string;
  /** Any other key except `code` is a fact set on the error (field, osCode, sendId, invoiceHash, …). */
  [fact: string]: unknown;
}

/**
 * Add the contract fields to an error, of any class, in place, and return it:
 * `throw annotateError(new Error("…"), "BAD_INPUT", { field: "amount" })`.
 * Class, message, stack and cause stay as they are. Something that isn't an
 * extensible object (a thrown string, a frozen error) comes back wrapped in a
 * new Error with it as `cause`. A relabelled error never becomes less safe
 * than the retryable it already carries. Under test an unregistered code, or
 * a less safe retryable, throws.
 */
export function annotateError<E extends Error>(err: E, code: AgentErrorCode, options?: AnnotateErrorOptions): E & AgentError;
export function annotateError(err: unknown, code: AgentErrorCode, options?: AnnotateErrorOptions): Error & AgentError;

/**
 * Money has left, or may have. SparkAgent's money-moving methods throw it when
 * an SDK error doesn't prove nothing was sent (transfer, payLightningInvoice,
 * fulfillInvoice, withdraw, the token sends), and fetchL402 throws it when it
 * paid but the resource did not arrive (`settled: true`, the pass held in
 * memory for the next call to the same URL) or the payment is still open
 * (`settled: null`). Never pay again with a new invoice, address or method;
 * check agent.getTransfers() first (token sends: agent.getTokenTransactions()).
 * Always retryable "check-first"; `nextStep` says what to check for this case.
 * A fetchL402 error may carry `reason`: L402_PASS_REFUSED, L402_PASS_EXPIRED,
 * L402_INVOICE_EXPIRED or L402_NO_PROOF, after which that agent won't buy the
 * URL again on its own. Never a preimage on it; `cause` is the SDK's own
 * error, whose message can quote the invoice.
 */
export class PaymentCommittedError extends Error implements AgentError<"PAYMENT_COMMITTED"> {
  constructor(
    message: string,
    options?: { settled?: true | null; op?: string; invoiceHash?: string; sendId?: string; cause?: unknown; nextStep?: string },
  );
  code: "PAYMENT_COMMITTED";
  retryable: "check-first";
  nextStep: string;
  settled: true | null;
  op?: string;
  invoiceHash?: string;
  sendId?: string;
  /**
   * fetchL402 and withdraw: true, for callers of the earlier shape.
   * fulfillInvoice: the invoices of the batch that did go through.
   */
  paid?: true | Array<{ invoice: string; id: string | undefined }>;
  /** fulfillInvoice: each failed invoice and what became of it. */
  failed?: SparkInvoiceFailure[];
  /**
   * fetchL402: why this agent stopped buying the URL (forgetL402 lifts it).
   * payLightningInvoice: INVOICE_EXPIRED_AFTER_ATTEMPT when it refused an expired invoice
   * that an earlier attempt, on record in the dedup store, may already have paid;
   * EARLIER_ATTEMPT_OPEN when the operators refused this attempt because an earlier
   * payment of the same invoice is still open (nothing new was sent).
   * Spark sends (transfer, fulfillInvoice, payLightningInvoice's Spark route):
   * EARLIER_SEND_HELD when spark-sdk refused a resend while it still holds the earlier
   * send under transferId (nothing sent by this call; wait about two minutes);
   * EARLIER_SEND_UNRESOLVED when a retry under an earlier send's transferId failed before
   * sending, so this call sent nothing but that earlier send may have paid;
   * EMBEDDED_SPARK_INVOICE_PAID when the Spark invoice inside a Lightning invoice is
   * already paid and which transfer paid it couldn't be read.
   * LIGHTNING_SEND_REFUSED (payLightningInvoice, spark-sdk 0.17, SPARK_LN_DEDUP off and no
   * transferId only: under any caller id the SDK reports a refusal as unknown) when Spark's
   * Lightning service refused the payment after the sats were handed over: almost certainly
   * not paid, but its sats stay held until resolveSendOutcome(transferId) says notSent.
   */
  reason?:
    | "L402_PASS_REFUSED"
    | "L402_PASS_EXPIRED"
    | "L402_INVOICE_EXPIRED"
    | "L402_NO_PROOF"
    | "L402_BOUGHT_ELSEWHERE"
    | "INVOICE_EXPIRED_AFTER_ATTEMPT"
    | "EARLIER_ATTEMPT_OPEN"
    | "EARLIER_SEND_HELD"
    | "EARLIER_SEND_UNRESOLVED"
    | "EMBEDDED_SPARK_INVOICE_PAID"
    | "LIGHTNING_SEND_REFUSED";
  /** fetchL402 with reason L402_PASS_REFUSED: the HTTP status that refused the pass. */
  status?: number;
  /** fetchL402, a stopped purchase: the price it paid, in sats. */
  amountSats?: number;
  /** fetchL402, paid but no preimage yet: the service's token (not a working pass without the preimage). */
  macaroon?: string;
}
/** True only when a failed SDK call proves no funds left (an allowlisted pre-send SparkValidationError). */
export function provesNothingSent(err: unknown): boolean;
export const PRE_SEND_VALIDATION_MESSAGES: readonly string[];
