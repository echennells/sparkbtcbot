// What a failed payment means — SDK-free. After a spend is recorded and the
// SDK call throws, exactly one question decides everything that follows: did
// the error PROVE that no funds left? If yes, undo the spend and rethrow. If
// not, the money may have left, and every caller follows the same rules:
// the spend stays counted, never pay again with a new invoice or another
// method, and resolve by checking status or re-presenting proof.
import { annotateError, hasAgentCode, isConnectionFailure } from "./agent-errors.js";

// SparkValidationError messages the Spark SDK raises BEFORE its first
// transfer request — input, balance and fee-cap checks — audited against
// spark-sdk 0.12.x on 2026-09-26 for the Lightning, Spark-transfer, Spark
// invoice and cooperative-exit paths, and on 2026-09-30 for token transfers.
// Deliberately an explicit list, matched by prefix: the SDK also raises
// SparkValidationError AFTER a request has gone out, while reading an
// operator's reply ("No transfer response from operator", "SSP coop exit
// response missing L1 transaction fields"), and its error context cannot tell
// the two apart. A message missing from this list —
// new or reworded in a later SDK — falls through to "outcome unknown", which
// over-counts the budget: the safe direction. tests/unit/payment-outcome.test.js
// pins every entry to the installed SDK source.
export const PRE_SEND_VALIDATION_MESSAGES = Object.freeze([
  // shared: amount, balance, leaf selection
  "Total target amount exceeds available balance",
  "Target amount must be positive",
  "Sats amount must be less than 2^53",
  "Amount must be greater than 0",
  "leaves must not be empty",
  // Lightning
  "Invoice network: ",
  "Invalid amount",
  "maxFeeSats does not cover fee estimate",
  // Lightning paid over the Spark invoice embedded in it (preferSpark):
  // tryPayOverSpark checks that invoice against the BOLT11 before any request.
  // Off this list they read as "outcome unknown", kept the spend and promised
  // a safe retry that counted it again (review 2026-11-09, OUT-1).
  "Lightning invoice should only contain sats payment type",
  "Zero amount mismatch",
  "Lightning invoice amount does not match embedded spark invoice amount",
  // Spark transfer
  "Receiver Spark address cannot be empty",
  "Spark address is a Spark invoice",
  // Spark address decoding (a typo'd or wrong-network address). decodeSparkAddress
  // is a shared helper, so these were audited per call site (2026-09-30): in every
  // path SparkAgent records a spend for, it runs before the first request —
  // transfer, transferTokens/batch (and again while building, before broadcast),
  // fulfillSparkInvoice (while grouping, first) — and Lightning's Spark fallback
  // uses tryDecodeSparkAddress, which never throws.
  "Failed to decode Spark address",
  "Invalid Spark address prefix",
  // Spark invoices
  "No Spark invoices provided",
  // token transfers (output selection runs before the transaction is built)
  "Insufficient token amount",
  "Token amount must be greater than 0",
  "At least one receiver output is required",
  "No receiver outputs provided",
  // cooperative exit (withdraw)
  "Invalid exit speed",
  "No fee quote or fee amount provided",
  "No fee quote ID provided",
  "The fee for the withdrawal is greater than the target withdrawal amount",
  "targetAmountSats is required when deductFeeFromWithdrawalAmount is false",
]);

// The checks spark-sdk 0.16 runs on each Spark invoice before any send
// (fulfillSparkInvoices: decode, format, expiry, payer, amount, payment type,
// transfer ids). They land in invalidInvoices, and Lightning's Spark fallback
// (tryPayOverSpark -> fulfillSparkInvoiceInternal) throws the first one as
// is: 0.15 threw "Failed to fulfill spark invoice" there instead. Matched only
// where the caller knows it is looking at an invoice check (fulfillInvoice's
// invalidInvoices, the fallback): "Invalid amount" also names a caller's
// amount elsewhere. tests/unit/payment-outcome.test.js pins each entry to the
// installed SDK source.
export const SPARK_INVOICE_CHECK_MESSAGES = Object.freeze([
  "Deprecated spark invoice format",
  "Missing invoice fields",
  "Invoice expired",
  "Sender public key mismatch",
  "Invalid amount",
  "No amount passed for nil amount invoice",
  "No token identifier passed for tokens invoice",
  "Invalid payment type",
  "Transfer ID is used by another invoice in this call",
  "Transfer ID applies only to a sats invoice",
]);

/**
 * The invoice check a SparkValidationError reports (one of
 * SPARK_INVOICE_CHECK_MESSAGES), or null. Only for errors that came from a
 * Spark invoice's checks, which run before anything is sent.
 * @param {unknown} err
 * @returns {string | null}
 */
export function sparkInvoiceCheck(err) {
  if (err?.name !== "SparkValidationError") return null;
  const message = String(err.message ?? "");
  const check = SPARK_INVOICE_CHECK_MESSAGES.find((m) => message === m || message.startsWith(`${m} `) || message.startsWith(`${m}:`)) ?? null;
  // payLightningInvoice raises its own "Invalid amount" (field amountSats or
  // amountMSats, before any fallback): only the invoice check's names the invoice.
  if (check === "Invalid amount" && err.context?.field !== "invoice") return null;
  return check;
}

// What spark-sdk raises in a withdrawal between the payment service's answer
// and the first signature: it checks the Bitcoin transaction it was given
// before any coin is signed over, so nothing left. Matched only for a
// withdrawal's own error. tests/unit/payment-outcome.test.js pins each entry,
// and their place before the signing call, to the installed SDK source.
export const WITHDRAW_PRE_SIGN_MESSAGES = Object.freeze([
  "Failed to request coop exit",
  "SSP coop exit response missing L1 transaction fields",
  "SSP coop exit response is inconsistent: ",
  "SSP coop exit response is malformed: ",
  "SSP silent payment proof rejected: ",
  "Could not decode withdrawal address for payout validation",
  "SSP cooperative exit transaction does not pay the requested withdrawal address for the expected amount",
]);

// The payment service refusing the request itself, which the SDK makes before
// it signs. The name in the message is that request's own: the one after the
// signature is CompleteCoopExit. Seen on hosted REGTEST (2026-12-28) right
// after a payout check failed: "One user can only have one coop exit request
// at a time."
const COOP_EXIT_REFUSED = "Failed to execute GraphQL query: Request RequestCoopExit";

/** Whether a withdraw() error came before any coin was signed over. @param {unknown} err */
export const withdrawalNotSigned = (err) => {
  const message = String(err?.message ?? "");
  return WITHDRAW_PRE_SIGN_MESSAGES.some((m) => message.startsWith(m)) || (err?.name === "SparkRequestError" && message.startsWith(COOP_EXIT_REFUSED));
};

/** The same, because the service still holds an earlier withdrawal request of this wallet. @param {unknown} err */
export const withdrawalAlreadyOpen = (err) => withdrawalNotSigned(err) && /SparkRequestAlreadyExistException|only have one coop exit request/.test(err.message);

/** The same, because the exit would pay out less than the fee quoted allows: the fee has changed. @param {unknown} err */
export const withdrawalFeeChanged = (err) => String(err?.message ?? "").startsWith(WITHDRAW_PRE_SIGN_MESSAGES.at(-1));

/**
 * What spark-sdk 0.16 established about a Spark send that failed (transfer,
 * fulfillSparkInvoice, Lightning's Spark fallback), read from its error class.
 * Matched by name, like provesNothingSent, so a second SDK copy reads the same.
 *   - "unknown": SparkSendOutcomeUnknownError. The send may still complete.
 *     transferId names it: resolveSendOutcome(transferId), or send the same
 *     payment again under that id (the operators commit an id at most once).
 *   - "idInUse": SparkTransferIdInUseError. A committed send of this wallet
 *     already holds the id; `transfer` is that send. Nothing new was sent by
 *     this call; whether that send was this same payment is the caller's call.
 *   - "notSent": a bare SparkStartTransferError. The SDK reports it only once
 *     its reads find no operator holding a committed or pending copy (or the
 *     call never went out); any doubt becomes "unknown". Its documented
 *     limits: a copy still preparing through both reads, and a coordinator
 *     that invents the refusal. The operators may keep the id.
 *   - null: not one of these.
 * @param {unknown} err
 * @returns {null | { kind: "unknown", transferId: string } | { kind: "idInUse", transferId: string, transfer: object } | { kind: "notSent" }}
 */
// spark-sdk 0.17 resumeLightningSend refuses before asking anyone when the
// operators hold no Lightning swap from this wallet under the id: the earlier
// attempt went another way (over Spark, or it never swapped). Pinned to the
// installed SDK by tests/unit/payment-outcome.test.js.
export const NO_LIGHTNING_SWAP = "No Lightning swap from this wallet under the transfer id";

export function sendOutcomeOf(err) {
  switch (err?.name) {
    case "SparkSendOutcomeUnknownError":
      return { kind: "unknown", transferId: String(err.transferId ?? "") };
    case "SparkTransferIdInUseError":
      return { kind: "idInUse", transferId: String(err.transferId ?? ""), transfer: err.transfer ?? null };
    case "SparkStartTransferError":
      return { kind: "notSent" };
    // spark-sdk 0.17: Spark's Lightning service (the SSP) refused a payment
    // after the operators took its swap, under a transfer id the SDK chose.
    // "Almost certainly not paid", the SDK says, but not proof; the sats stay
    // held until the swap comes back.
    case "SparkLightningSendRefusedError":
      return { kind: "lightningRefused", transferId: String(err.transferId ?? "") };
    default:
      return null;
  }
}

// A Lightning invoice whose embedded Spark invoice the SDK refuses can still
// be paid over Lightning.
export const SPARK_FALLBACK_REFUSED_STEP =
  "Nothing was sent. The Spark invoice inside this Lightning invoice doesn't fit it (amount, expiry, payer or type), so the Spark route refused it. Pay it over Lightning with { preferSpark: false }, or ask the payee for a new invoice.";

// The error code each pre-send message carries (lib/agent-errors.js), plus
// the argument it names. One entry per PRE_SEND_VALIDATION_MESSAGES entry;
// tests/unit/agent-errors.test.js keeps the two in step.
const PRE_SEND_CODES = Object.freeze({
  "Total target amount exceeds available balance": { code: "INSUFFICIENT_FUNDS" },
  "Target amount must be positive": { code: "BAD_INPUT", field: "amount" },
  "Sats amount must be less than 2^53": { code: "BAD_INPUT", field: "amount" },
  "Amount must be greater than 0": { code: "BAD_INPUT", field: "amount" },
  "leaves must not be empty": { code: "INSUFFICIENT_FUNDS" },
  "Invoice network: ": { code: "INVOICE_INVALID" },
  "Invalid amount": { code: "BAD_INPUT", field: "amountSats" },
  "maxFeeSats does not cover fee estimate": { code: "FEE_OVER_LIMIT" },
  "Lightning invoice should only contain sats payment type": { code: "INVOICE_INVALID", field: "bolt11", nextStep: SPARK_FALLBACK_REFUSED_STEP },
  "Zero amount mismatch": { code: "INVOICE_INVALID", field: "bolt11", nextStep: SPARK_FALLBACK_REFUSED_STEP },
  "Lightning invoice amount does not match embedded spark invoice amount": { code: "INVOICE_INVALID", field: "bolt11", nextStep: SPARK_FALLBACK_REFUSED_STEP },
  "Receiver Spark address cannot be empty": { code: "RECIPIENT_INVALID" },
  "Spark address is a Spark invoice": { code: "RECIPIENT_INVALID" },
  "Failed to decode Spark address": { code: "RECIPIENT_INVALID" },
  "Invalid Spark address prefix": { code: "RECIPIENT_INVALID" },
  "No Spark invoices provided": { code: "BAD_INPUT", field: "invoices" },
  "Insufficient token amount": { code: "INSUFFICIENT_FUNDS" },
  "Token amount must be greater than 0": { code: "BAD_INPUT", field: "amount" },
  "At least one receiver output is required": { code: "BAD_INPUT", field: "transfers" },
  "No receiver outputs provided": { code: "BAD_INPUT", field: "transfers" },
  "Invalid exit speed": { code: "BAD_INPUT", field: "speed" },
  "No fee quote or fee amount provided": { code: "QUOTE_UNREADABLE" },
  "No fee quote ID provided": { code: "QUOTE_UNREADABLE" },
  "The fee for the withdrawal is greater than the target withdrawal amount": {
    code: "FEE_OVER_LIMIT",
    nextStep: "Nothing was sent. The exit fee is more than the amount: ask the user whether to withdraw a larger amount, or keep the sats on Spark.",
  },
  "targetAmountSats is required when deductFeeFromWithdrawalAmount is false": { code: "BAD_INPUT", field: "amount" },
});

// True only when the error proves no funds left. Matched by name, not
// instanceof, so a duplicate SDK copy in node_modules classifies the same.
export function provesNothingSent(err) {
  return preSendMessage(err) !== null;
}

function preSendMessage(err) {
  if (err?.name !== "SparkValidationError") return null;
  const message = String(err.message ?? "");
  return PRE_SEND_VALIDATION_MESSAGES.find((m) => message.startsWith(m)) ?? null;
}

/**
 * The contract code a pre-send SparkValidationError carries, with the
 * argument it names and a more specific nextStep where it has one; null for
 * any other error.
 * @param {unknown} err
 * @returns {{ code: string, field?: string, nextStep?: string } | null}
 */
export function preSendCode(err) {
  const m = preSendMessage(err);
  return m === null ? null : PRE_SEND_CODES[m];
}

/**
 * Annotate (lib/agent-errors.js) an SDK error from a call that MOVES NO
 * MONEY: a read, a receive, a quote, or a fee estimate before any send. In
 * place, never re-wrapped: class, message, originalError and cause stay.
 *   - a connection failure in its chain: SPARK_UNAVAILABLE ("yes")
 *   - a pre-send SparkValidationError: the code its message names
 *   - anything else (operator/SSP refusals, auth, unknowns): SPARK_REFUSED ("no")
 * An error that already carries the contract (one this package raised on an
 * inner path) passes through untouched. Not for a spend's own SDK call: there
 * #spendFailed / PaymentCommittedError decide, since a request may have landed.
 * @template E
 * @param {E} err
 * @returns {E & { code: string, retryable: "yes" | "no" | "check-first", nextStep: string }}
 */
export function classifySdkError(err) {
  if (hasAgentCode(err)) return err;
  if (isConnectionFailure(err)) return annotateError(err, "SPARK_UNAVAILABLE");
  const pre = preSendCode(err);
  if (pre) return annotateError(err, pre.code, { field: pre.field, nextStep: pre.nextStep });
  return annotateError(err, "SPARK_REFUSED");
}

// Money has left, or may have. `settled` is true when payment is proven (a
// preimage in hand) and null when the outcome is unknown. Never carries a
// preimage — an error object gets logged, and Node prints its own properties.
// `cause` is the SDK's own error, whose message can quote the invoice; an
// invoice is not a secret, but don't promise more than this. Always
// retryable "check-first"; `nextStep` says what to check for this case.
// `transferId` names a Spark send whose outcome the SDK couldn't establish:
// resolveSendOutcome(transferId) answers it, and the same payment sent again
// under that id can't pay twice.
export class PaymentCommittedError extends Error {
  constructor(message, { settled = null, op, invoiceHash, sendId, transferId, cause, nextStep } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "PaymentCommittedError";
    annotateError(this, "PAYMENT_COMMITTED", { nextStep });
    this.settled = settled;
    if (op !== undefined) this.op = op;
    if (invoiceHash !== undefined) this.invoiceHash = invoiceHash;
    if (sendId !== undefined) this.sendId = sendId;
    if (transferId !== undefined) this.transferId = transferId;
  }
}
