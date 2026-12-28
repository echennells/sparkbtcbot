// Find a token send or a withdrawal in the wallet's own history: the only way
// to learn what became of one whose reply was lost, since neither carries an
// id the sender chose. Only reads; nothing here sends or resends.
//
// No Node and no SDK imports (the phone shares it): the caller passes the
// wallet, and what needs the SDK's decoders.
//
// How: the ids of the newest page are read BEFORE sending (the baseline).
// Afterwards only ids that aren't in it count, paging back until it is
// reached; if it isn't, that is no answer. No times are compared: the records
// carry the server's clock. What matches is who was paid, and how much, so an
// id already known to be another payment's (`exclude`) is skipped.
//
// EXPORTS: tokenBaseline, findTokenPayment, withdrawalBaseline, findWithdrawal.
// Both finders answer in the form a payment hold's check takes:
//   { state: "paid", result }   it went through
//   { state: "notSent" }        it was cancelled, and nothing left
//   { state: "found", found }   it is there and not finished; `found`: its ids
//   { state: "none" }           not there, or several fit
const PAGE = 50; // of a baseline and of a look: the same, so a page that reaches the baseline shows nothing older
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
const idsOn = async (readPage) => (await readPage()).items.map((x) => x.id);

// --- Tokens ---

const tokenPages = ({ wallet, address, tokenIdentifiers }) => async (cursor) => {
  // The newest page: the previous one, with no cursor (see getTokenTransactions).
  const res = await wallet.queryTokenTransactionsWithFilters({
    sparkAddresses: [address], tokenIdentifiers, pageSize: PAGE, direction: "PREVIOUS", ...(cursor ? { cursor } : {}),
  });
  const page = res?.pageResponse;
  return {
    items: (res?.tokenTransactionsWithStatus ?? []).map((t) => ({ id: hex(t.tokenTransactionHash), status: t.status, outputs: t.tokenTransaction?.tokenOutputs ?? [] })),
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

/**
 * What became of one token transaction that pays exactly `legs`, the change
 * back to the payer aside.
 * @param {{
 *   wallet: any, address: string, payer: string, tokenIdentifiers: string[],
 *   legs: Array<{ asset: string, amount: string, to: { id: string } }>,
 *   tokenIdOf: (raw: Uint8Array) => string, baseline: unknown, exclude?: string[],
 * }} options `payer`: the paying wallet's identity key, lowercase hex
 */
export async function findTokenPayment({ legs, payer, tokenIdOf, baseline, exclude = [], ...where }) {
  const fresh = await newerThan(baseline, tokenPages(where));
  const key = (to, asset, amount) => `${to} ${asset} ${amount}`;
  const hits = (fresh ?? []).filter((t) => {
    if (exclude.includes(t.id)) return false;
    const left = legs.map((l) => key(l.to.id, l.asset, l.amount));
    for (const o of t.outputs) {
      const owner = hex(o.ownerPublicKey);
      const i = left.indexOf(key(owner, o.tokenIdentifier?.length ? tokenIdOf(o.tokenIdentifier) : "", o.tokenAmount?.length ? BigInt(`0x${hex(o.tokenAmount)}`).toString() : "0"));
      if (i >= 0) left.splice(i, 1);
      else if (owner !== payer) return false;
    }
    return left.length === 0;
  });
  if (hits.length !== 1) return NONE;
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
 * most `maxFeeSats`.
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
    const paid = request ? payoutSats(request) : null;
    return paid === null ? null : paid > 0 && paid <= sats && paid >= sats - Number(maxFeeSats);
  };
  const exits = transfers.filter((t) => t.type === "COOPERATIVE_EXIT" && t.transferDirection !== "INCOMING" && Number(t.valueSentByWallet || t.totalValue) === sats)
    .map((t) => ({ id: t.id, status: t.status, request: t.userRequest?.rawCoopExitTransaction ? t.userRequest : (requests ?? []).find((r) => r.transfer?.sparkId === t.id) }))
    .filter((t) => !exclude.includes(t.id) && !exclude.includes(t.request?.coopExitTxid) && isOurs(t.request) !== false);
  const linked = new Set(transfers.map((t) => t.userRequest?.id));
  const ours = [
    ...exits.map((t) => t.request).filter((r) => r && isOurs(r)),
    ...(requests ?? []).filter((r) => !linked.has(r.id) && !exits.some((t) => t.request?.id === r.id) && !exclude.includes(r.coopExitTxid) && !exclude.includes(r.transfer?.sparkId) && isOurs(r)),
  ];
  if (exits.length > 1 || ours.length > 1) return NONE;
  const [exit] = exits;
  const [request] = ours;
  if (!exit && !request) return NONE;
  if (BROADCAST.includes(request?.status)) return { state: "paid", result: { txId: request.coopExitTxid, transferId: exit?.id ?? request.transfer?.sparkId } };
  // Over, and the sats aren't on their way any more. An exit transfer whose
  // address can't be read proves nothing about this one.
  if (OVER.includes(request?.status) && (!exit || GIVEN_BACK.includes(exit.status))) return { state: "notSent" };
  return { state: "found", found: [exit?.id, request?.coopExitTxid].filter(Boolean) };
}
