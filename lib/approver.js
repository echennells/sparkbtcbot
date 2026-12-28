// Who answers a payment question. An approver has three calls (request,
// status, cancel) and says who sends the money after a yes. The type is
// PaymentApprover in lib/index.d.ts; the phone's approver will implement the
// same calls.
//
// The chat approver's answers arrive in the hold store, from `sparkbtcbot
// approve` or answerHold(). Nothing here gives an answer by itself, and
// nothing proves who gave it: in chat the agent holds the key, so this stops
// mistakes and loops, not a hijacked agent. Hence enforcement: "asks".
import { annotateError } from "./agent-errors.js";
import { PAYMENT_OPS } from "./payment-intent.js";
import { createPaymentHolds } from "./payment-holds.js";
import { createL402HoldStore } from "./l402-holds.js";

/**
 * @param {{
 *   holds?: ReturnType<typeof createPaymentHolds>,
 *   payer: () => Promise<{ network: string, identityPublicKey: string }>,
 * }} options `payer`: the wallet that pays, which in chat mode is the agent's
 */
export function createChatApprover({ holds = createPaymentHolds(), payer }) {
  if (typeof payer !== "function") {
    throw annotateError(new Error("createChatApprover: payer must be a function returning the paying wallet."), "BAD_INPUT", { field: "payer" });
  }
  const statusOf = (hold) => {
    if (hold.state === "pending") return { state: "pending" };
    if (hold.state === "closed" && hold.why === "declined") return { state: "declined" };
    // expired, superseded, forgotten: this question can't be answered any more
    if (hold.state === "closed") return { state: "expired" };
    // The yes was given. What became of the money is the hold's to say, since
    // the agent sends it: `expiresAt` says whether the yes still counts.
    return { state: "approved", intentHash: hold.intentHash, expiresAt: hold.approvedUntil ?? 0 };
  };
  const find = async (ref) => {
    const hold = await holds.get(ref);
    if (!hold) throw annotateError(new Error(`There is no hold ${JSON.stringify(ref)}.`), "BAD_INPUT", { field: "ref" });
    return hold;
  };
  return Object.freeze({
    name: "chat",
    executes: "agent",
    enforcement: "asks",
    supports: PAYMENT_OPS,
    payer,
    /** Only stores the question. The same holdId and hash gives the same ref. */
    async request(req) {
      const hold = await holds.store(req);
      return { ref: hold.id, expiresAt: hold.expiresAt };
    },
    /** Never waits: a chat answer can't arrive while the agent is busy waiting for it. */
    status: async (ref) => statusOf(await find(ref)),
    /** Takes back a question still open; otherwise says how it stands. */
    async cancel(ref) {
      await find(ref);
      return statusOf(await holds.withdrawQuestion(ref));
    },
  });
}

/**
 * Record what the user said about a hold: what `sparkbtcbot approve`,
 * `decline` and `forget` run. Only after the user answered in their own
 * message; `userSaid` is kept with the hold (required except for a no).
 * @param {string} id
 * @param {{ answer: "approve" | "decline" | "forget", userSaid?: string, holds?: ReturnType<typeof createPaymentHolds> }} options
 */
export async function answerHold(id, { answer, userSaid, holds = createPaymentHolds() } = {}) {
  if (!["approve", "decline", "forget"].includes(answer)) {
    throw annotateError(new Error('answerHold: answer must be "approve", "decline" or "forget".'), "BAD_INPUT", { field: "answer" });
  }
  const hold = await holds[answer](id, { userSaid });
  // Forgetting a paid website is one action: fetchL402's own record goes aside with it.
  if (answer === "forget" && hold.intent.op === "l402") await createL402HoldStore().setAside(hold.intent.rail.requestHash, hold.id);
  return hold;
}
