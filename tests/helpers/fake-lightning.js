// A fake Spark for Lightning payments made through SparkAgent. It counts what
// payees got, commits a transfer id once, and keeps the rules measured on the
// real one: a second payment of an invoice whose first is still open is
// refused, a used id gives its own payment back, and resumeLightningSend
// delivers a swap the payment service never got.
import { createHash } from "node:crypto";
import { SparkSendOutcomeUnknownError, SparkTransferIdInUseError, SparkValidationError } from "@buildonspark/spark-sdk";
import { freshInvoice } from "./bolt11.js";
import { decodeInvoiceSats, invoicePaymentHash, invoiceSparkFallbackText, invoiceSparkKeyHint } from "../../lib/bolt11.js";
import { NO_LIGHTNING_SWAP } from "../../lib/payment-outcome.js";

export const ME = "03ce065a94550dc63c368fe87e74d142530881df41c51d8adfb5a98aee3ed74248";
export const SHOP = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const BASE = "lnbc20u1p4tzwuqpp5gf0dfe9rdvcw5gdepcsuwykxf85zznpfkl40dqyf6ypecmj48pxqsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygsdp5wdcxzuntvf6xxcn0wss8getnwsazq6mwdamkugrswfjkjmtpvajsxqrrssfgmzf4e3aygc36mfrkgfj23fs5l3v4a0ztu34u5uu0ws9eycv4psq4msf75685vluz7kg7n3pvvzme375yjx63zjt2nxs9vgspgspvcp45esgz";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const preimages = new Map(); // payment hash → preimage

/** A REGTEST invoice good for an hour. `sats: null` names no amount; `spark` adds the payee's Spark key, `fallback` that text as its Spark fallback (the fake then pays SHOP). */
export function invoice(label, { sats = 5000, spark, fallback } = {}) {
  const preimage = sha(`preimage ${label}`);
  const paymentHash = sha(Buffer.from(preimage, "hex"));
  preimages.set(paymentHash, preimage);
  return freshInvoice(BASE, undefined, { prefix: sats === null ? "lnbcrt" : `lnbcrt${sats * 10}n`, paymentHash, sparkKeyHint: spark, sparkFallback: fallback });
}

export function fakeLightning() {
  const w = {
    next: [], // what the next sends do: "ok", "lost" (paid, no answer), "never" (no swap, no answer), "stuck" (swap, not delivered, no answer), "pending", or an Error
    fee: 4,
    sends: [], // payLightningInvoice's arguments
    resumes: [],
    received: [], // what payees got: { hash, sats, over }
    ids: new Map(), // transfer id → request or transfer
    gone: new Set(), // ids Spark says were never sent
    estimates: 0,
    total: () => w.received.reduce((sum, r) => sum + r.sats, 0),
    /** The payment service catches up with a pending or stuck send. */
    settle(status) { for (const r of w.ids.values()) if (r.status === "LIGHTNING_PAYMENT_INITIATED") finish(r, status); },
  };
  const finish = (r, status) => {
    delete r.stuck;
    if (status) r.status = status;
    else {
      const hash = invoicePaymentHash(r.encodedInvoice);
      Object.assign(r, { status: "TRANSFER_COMPLETED", paymentPreimage: preimages.get(hash) });
      w.received.push({ hash, sats: r.sats, over: "lightning" });
    }
    return r;
  };
  const answer = ({ sats: _sats, stuck: _stuck, ...r }) => ({ ...r });
  w.wallet = {
    getSparkAddress: async () => "sprt1from",
    getIdentityPublicKey: async () => ME,
    getLightningSendFeeEstimate: async () => { w.estimates++; return w.fee; },
    payLightningInvoice: async (args) => {
      w.sends.push(args);
      const step = w.next.shift() ?? "ok";
      if (step instanceof Error) throw step;
      const id = String(args.transferId ?? `00000000-0000-7000-8000-${String(w.sends.length).padStart(12, "0")}`);
      const sats = decodeInvoiceSats(args.invoice) ?? args.amountSatsToSend;
      const hash = invoicePaymentHash(args.invoice);
      const key = invoiceSparkFallbackText(args.invoice) ? SHOP : invoiceSparkKeyHint(args.invoice);
      const unknown = () => new SparkSendOutcomeUnknownError(id, new Error("UNAVAILABLE"));
      const before = w.ids.get(id);
      if (w.gone.has(id)) throw Object.assign(new Error("refused"), { name: "SparkStartTransferError" }); // measured: always
      if (before) {
        if (before.encodedInvoice) return answer(before);
        throw new SparkTransferIdInUseError(id, before, new Error("in use"));
      }
      if (step === "never") throw unknown();
      if (args.preferSpark && key) {
        const t = { id, type: "TRANSFER", totalValue: sats, receiverIdentityPublicKey: key, receivers: [{ identityPublicKey: key, amountSats: sats }], transferDirection: "OUTGOING", status: "TRANSFER_STATUS_COMPLETED" };
        w.ids.set(id, t);
        w.received.push({ hash, sats, over: "spark" });
        if (step === "lost") throw unknown();
        return t;
      }
      if ([...w.ids.values()].some((r) => r.encodedInvoice === args.invoice && r.status !== "USER_SWAP_RETURNED")) throw new Error("preimage request already exists");
      const r = { id: `send-${w.ids.size + 1}`, encodedInvoice: args.invoice, status: "LIGHTNING_PAYMENT_INITIATED", sats };
      w.ids.set(id, r);
      if (step === "stuck") {
        r.stuck = true;
        throw unknown();
      }
      if (step !== "pending") finish(r);
      if (step === "lost") throw unknown();
      return answer(r);
    },
    resumeLightningSend: async (args) => {
      w.resumes.push(args);
      const r = w.ids.get(String(args.transferId));
      if (!r?.encodedInvoice) throw new SparkValidationError(NO_LIGHTNING_SWAP);
      if (r.status === "LIGHTNING_PAYMENT_INITIATED") finish(r);
      return answer(r);
    },
    getLightningSendRequest: async (id) => {
      const r = [...w.ids.values()].find((x) => x.id === id);
      return r ? answer(r) : null;
    },
    // The payment service's request comes with it, once the service has one.
    getTransfer: async (id) => {
      const r = w.ids.get(String(id));
      return r?.encodedInvoice ? { id, ...(r.stuck ? {} : { userRequest: answer(r) }) } : r;
    },
    resolveSendOutcome: async (id) => {
      if (w.gone.has(String(id))) return { kind: "notSent" };
      const r = w.ids.get(String(id));
      if (r?.stuck) return { kind: "unknown" }; // measured: committed only once the payment service has the request
      // A swap's own transfer goes to the payment service, and says nothing of the payee.
      if (r?.encodedInvoice) return { kind: "committed", transfer: { id: String(id), totalValue: r.sats, receiverIdentityPublicKey: "03" + "11".repeat(32) } };
      return r ? { kind: "committed", transfer: r } : { kind: "unknown" };
    },
  };
  return w;
}
