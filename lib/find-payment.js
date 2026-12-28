// Find a token send or a withdrawal in the wallet's own history: the only way
// to learn what became of one whose reply was lost, since neither carries an
// id the sender chose. Only reads; nothing here sends or resends.
//
// No Node and no SDK imports (the phone shares it): the caller passes the
// wallet, and what needs the SDK's decoders.
//
// How: the ids of the two newest pages are read BEFORE sending (the baseline).
// Afterwards only ids that aren't in it count, paging back until it is
// reached; if it isn't, that is no answer. No times are compared: the records
// carry the server's clock. What matches is who paid whom, and how much, so an
// id already known to be another payment's (`exclude`) is skipped.
//
// EXPORTS: tokenBaseline, findTokenPayment, withdrawalBaseline, findWithdrawal.
// Both finders answer in the form a payment hold's check takes:
//   { state: "paid", result }   it went through
//   { state: "notSent" }        it was cancelled, and nothing left
//   { state: "found", found }   it is there and not finished; `found`: its ids,
//                               or { exit, txId? } for one that may be it
//   { state: "none" }           not there, or several fit
const PAGE = 50; // the baseline is two, a look stops at the first that reaches it: one entry gone from it shows nothing older
const MAX_PAGES = 20;
const NONE = Object.freeze({ state: "none" });

const hex = (bytes) => (bytes?.length ? Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("") : "");

// Everything newer than the baseline, or null when it couldn't be told.
// readPage(cursor) → { items: [{ id, … }], next } (next undefined: that was the end).
async function newerThan(baseline, readPage) {
  if (!Array.isArray(baseline)) return null;
  const known = new Set(baseline);
  const fresh = new Map();
  let cursor;
  for (let i = 0; i < MAX_PAGES; i++) {
    const { items, next } = await readPage(cursor);
    let reached = false;
    for (const item of items) {
      if (known.has(item.id)) reached = true;
      else fresh.set(item.id, item);
    }
    if (reached || (next === undefined && !known.size)) return [...fresh.values()];
    if (next === undefined) return null;
    cursor = next;
  }
  return null;
}
async function idsOn(readPage) {
  const { items, next } = await readPage();
  return [...items, ...(next === undefined ? [] : (await readPage(next)).items)].map((x) => x.id);
}

// --- Tokens ---

const tokenPages = ({ wallet, address, tokenIdentifiers }) => async (cursor) => {
  // The newest page: the previous one, with no cursor (see getTokenTransactions).
  const res = await wallet.queryTokenTransactionsWithFilters({
    sparkAddresses: [address], tokenIdentifiers, pageSize: PAGE, direction: "PREVIOUS", ...(cursor ? { cursor } : {}),
  });
  const page = res?.pageResponse;
  return {
    items: (res?.tokenTransactionsWithStatus ?? []).map(({ tokenTransactionHash, status, tokenTransaction: t }) => ({
      id: hex(tokenTransactionHash), status, inputs: t?.tokenInputs, outputs: t?.tokenOutputs ?? [], invoices: (t?.invoiceAttachments ?? []).map((a) => a.sparkInvoice.toLowerCase()),
    })),
    next: page?.hasPreviousPage && page.previousCursor ? page.previousCursor : undefined,
  };
};

/**
 * The newest token transactions' hashes, before a send.
 * @param {{ wallet: any, address: string, tokenIdentifiers: string[] }} where `address`: the paying wallet's own
 */
export const tokenBaseline = (where) => idsOn(tokenPages(where));

const FINALIZED = 2;
const CANCELLED = [3, 4]; // started, signed

// Did `payer` alone spend what each of `txs` spends? true, false, or null when
// an owner can't be read. An input names only the output it spends, so its
// owner is in the transaction before. A cancelled one can have lost its inputs.
async function spentBy(wallet, payer, txs) {
  const spends = txs.map(({ inputs }) => (inputs?.$case === "transferInput" ? inputs.transferInput.outputsToSpend : []));
  const hashes = [...new Set(spends.flat().map((o) => hex(o.prevTokenTransactionHash)))];
  const before = new Map();
  for (let i = 0; i < hashes.length; i += PAGE) {
    const res = await wallet.queryTokenTransactionsByTxHashes(hashes.slice(i, i + PAGE));
    for (const t of res?.tokenTransactionsWithStatus ?? []) before.set(hex(t.tokenTransactionHash), t.tokenTransaction?.tokenOutputs ?? []);
  }
  return txs.map(({ inputs }, i) => {
    if (inputs && inputs.$case !== "transferInput") return false; // a mint
    const owners = spends[i].map((o) => hex(before.get(hex(o.prevTokenTransactionHash))?.[o.prevTokenTransactionVout]?.ownerPublicKey));
    return owners.length && owners.every(Boolean) ? owners.every((o) => o === payer) : null;
  });
}

// Does it settle exactly these Spark invoices (none: a plain send)? The
// transaction carries them; the invoices' own record is asked when it has none.
async function settles(wallet, invoices, tx) {
  if (tx.invoices.length || !invoices.length) return [...tx.invoices].sort().join() === [...invoices].sort().join();
  const named = ((await wallet.querySparkInvoices(invoices))?.invoiceStatuses ?? [])
    .filter((s) => s.transferType?.$case === "tokenTransfer" && hex(s.transferType.tokenTransfer.finalTokenTransactionHash) === tx.id).map((s) => s.invoice.toLowerCase());
  return invoices.every((i) => named.includes(i));
}

/**
 * What became of one token transaction in which `payer` pays exactly `legs`,
 * the change back to it aside.
 * @param {{
 *   wallet: any, address: string, payer: string, tokenIdentifiers: string[],
 *   legs: Array<{ asset: string, amount: string, to: { id: string }, invoice?: string }>,
 *   tokenIdOf: (raw: Uint8Array) => string, baseline: unknown, exclude?: string[], found?: unknown,
 * }} options `payer`: the paying wallet's identity key, lowercase hex. `found`:
 *   what an earlier look found, which stays this payment when its record loses its inputs
 */
export async function findTokenPayment({ wallet, legs, payer, tokenIdOf, baseline, exclude = [], found, ...where }) {
  const seen = (t) => [found].flat().includes(t.id);
  const fresh = await newerThan(baseline, tokenPages({ wallet, ...where }));
  const key = (to, asset, amount) => `${to} ${asset} ${amount}`;
  const fits = (fresh ?? []).filter((t) => {
    if (exclude.includes(t.id)) return false;
    if (seen(t)) return true;
    const left = legs.map((l) => key(l.to.id, l.asset, l.amount));
    for (const o of t.outputs) {
      const owner = hex(o.ownerPublicKey);
      const i = left.indexOf(key(owner, o.tokenIdentifier?.length ? tokenIdOf(o.tokenIdentifier) : "", o.tokenAmount?.length ? BigInt(`0x${hex(o.tokenAmount)}`).toString() : "0"));
      if (i >= 0) left.splice(i, 1);
      else if (owner !== payer) return false;
    }
    return left.length === 0;
  });
  const invoices = legs.flatMap((l) => l.invoice ?? []);
  const same = [];
  for (const t of fits) if (seen(t) || await settles(wallet, invoices, t)) same.push(t);
  const ours = (await spentBy(wallet, payer, same)).map((o, i) => seen(same[i]) || o);
  const hits = same.filter((_, i) => ours[i]);
  if (hits.length !== 1 || ours.includes(null)) return NONE; // one that can't be read could be it
  const [{ id, status }] = hits;
  if (status === FINALIZED) return { state: "paid", result: { txId: id } };
  return CANCELLED.includes(status) ? { state: "notSent" } : { state: "found", found: [id] };
}

// --- Withdrawals ---

// Two records of one exit: the transfer that takes the sats (from the
// operators) and the exit request (from the payment service), which has the
// Bitcoin transaction. Neither has to name the other (hosted REGTEST,
// 2026-12-28), and either can be there alone.
const transferPages = (wallet) => async (offset = 0) => {
  const items = (await wallet.getTransfers(PAGE, offset))?.transfers ?? [];
  return { items, next: items.length < PAGE ? undefined : offset + PAGE };
};
const requestPages = (wallet) => async (after) => {
  const res = await wallet.getUserRequests({ first: PAGE, types: ["COOP_EXIT"], ...(after ? { after } : {}) });
  return { items: res?.entities ?? [], next: res?.pageInfo?.hasNextPage && res.pageInfo.endCursor ? res.pageInfo.endCursor : undefined };
};

/** The newest transfers' and exit requests' ids, before a withdrawal. @param {{ wallet: any }} where */
export async function withdrawalBaseline({ wallet }) {
  return { transfers: await idsOn(transferPages(wallet)), requests: await idsOn(requestPages(wallet)) };
}

const BROADCAST = ["TX_BROADCASTED", "WAITING_ON_TX_CONFIRMATIONS", "SUCCEEDED"];
const OVER = ["FAILED", "EXPIRED"];
const GIVEN_BACK = ["TRANSFER_STATUS_EXPIRED", "TRANSFER_STATUS_RETURNED"];

/**
 * What became of a withdrawal of `amount` sats, whose payee gets that less at
 * most `maxFeeSats`. An exit whose payee can't be read, which it may or may not
 * be, is `found: { exit, txId? }` (txId: it was broadcast): not an id, so it
 * stays free for the payment it belongs to. `gone`: the exits it isn't after
 * all, or whose sats are back; what an earlier look found rests on them no more.
 * @param {{
 *   wallet: any, amount: string | number, maxFeeSats: string | number, baseline: unknown, exclude?: string[],
 *   payoutSats: (request: { rawCoopExitTransaction: string, coopExitTxid: string }) => number | null,
 * }} options `payoutSats`: what an exit request's Bitcoin transaction pays the
 *   address asked for (0: nothing), or null when that can't be read
 */
export async function findWithdrawal({ wallet, amount, maxFeeSats, baseline, exclude = [], payoutSats }) {
  const transfers = await newerThan(baseline?.transfers, transferPages(wallet));
  const requests = await newerThan(baseline?.requests, requestPages(wallet));
  if (!transfers) return NONE;
  const sats = Number(amount);
  // true: this withdrawal. false: another one. null: can't be read.
  const isOurs = (request) => {
    const paid = (request && payoutSats(request)) ?? null;
    return paid === null ? null : paid > 0 && paid <= sats && paid >= sats - Number(maxFeeSats);
  };
  const seen = transfers.filter((t) => t.type === "COOPERATIVE_EXIT" && t.transferDirection !== "INCOMING" && Number(t.valueSentByWallet || t.totalValue) === sats)
    .map((t) => ({ id: t.id, status: t.status, request: t.userRequest?.rawCoopExitTransaction ? t.userRequest : (requests ?? []).find((r) => r.transfer?.sparkId === t.id) ?? t.userRequest }));
  const over = (t) => GIVEN_BACK.includes(t.status) && (!t.request || OVER.includes(t.request.status));
  const exits = seen.filter((t) => !exclude.includes(t.id) && !exclude.includes(t.request?.coopExitTxid) && (isOurs(t.request) ?? !over(t)));
  const gone = seen.filter((t) => !exits.includes(t)).map((t) => t.id);
  const none = gone.length ? { ...NONE, gone } : NONE;
  const linked = new Set(transfers.map((t) => t.userRequest?.id));
  const ours = [
    ...exits.map((t) => t.request).filter((r) => r && isOurs(r)),
    ...(requests ?? []).filter((r) => !linked.has(r.id) && !exits.some((t) => t.request?.id === r.id) && !exclude.includes(r.coopExitTxid) && !exclude.includes(r.transfer?.sparkId) && isOurs(r)),
  ];
  if (exits.length > 1 || ours.length > 1) return none;
  const [exit] = exits;
  const [request] = ours;
  if (!request) {
    if (!exit) return none;
    return { ...none, state: "found", found: { exit: exit.id, ...(BROADCAST.includes(exit.request?.status) && exit.request.coopExitTxid ? { txId: exit.request.coopExitTxid } : {}) } };
  }
  // The transfer only when the records name each other: it could be another payment's.
  const transferId = exit?.request?.id === request.id ? exit.id : request.transfer?.sparkId;
  if (BROADCAST.includes(request.status)) return { state: "paid", result: { txId: request.coopExitTxid, transferId } };
  // Over, and the sats aren't on their way any more. An exit transfer whose
  // address can't be read proves nothing about this one.
  if (OVER.includes(request.status) && (!exit || GIVEN_BACK.includes(exit.status))) return { state: "notSent" };
  return { state: "found", found: [transferId, request.coopExitTxid].filter(Boolean) };
}
