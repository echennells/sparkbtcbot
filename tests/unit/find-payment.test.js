// lib/find-payment.js: finding a token send or a withdrawal in the wallet's
// own history, where nothing but who was paid, and how much, says which it is.
import { describe, it, expect } from "vitest";
import { tokenBaseline, findTokenPayment, withdrawalBaseline, findWithdrawal } from "../../lib/find-payment.js";

const ME = `02${"aa".repeat(32)}`;
const ANA = `02${"bb".repeat(32)}`;
const bytes = (h) => new Uint8Array(Buffer.from(h, "hex"));
const id = (n) => n.toString(16).padStart(64, "0");
const big = (n) => bytes(BigInt(n).toString(16).padStart(32, "0"));

describe("a token send", () => {
  const out = (to, amount, token = "07") => ({ ownerPublicKey: bytes(to), tokenIdentifier: bytes(token), tokenAmount: big(amount) });
  const tx = (n, status, ...tokenOutputs) => ({ tokenTransactionHash: bytes(id(n)), status, tokenTransaction: { tokenOutputs } });
  // Pages as the operators give them: the newest page without a cursor, oldest first inside it.
  const history = (txs, size = 50) => ({
    reads: 0,
    async queryTokenTransactionsWithFilters({ cursor, direction, pageSize }) {
      this.reads++;
      expect(direction).toBe("PREVIOUS");
      const end = cursor ? Number(cursor) : txs.length;
      const start = Math.max(0, end - Math.min(size, pageSize));
      return { tokenTransactionsWithStatus: txs.slice(start, end), pageResponse: { hasPreviousPage: start > 0, previousCursor: String(start) } };
    },
  });
  const legs = [{ asset: "t07", amount: "5", to: { id: ANA } }];
  const find = (wallet, over = {}) => findTokenPayment({
    wallet, address: "spark1me", payer: ME, tokenIdentifiers: ["t07"], legs, baseline: [id(1)], tokenIdOf: (raw) => `t${Buffer.from(raw).toString("hex")}`, ...over,
  });
  const old = tx(1, 2, out(ANA, 5));

  it("finds the new one, change aside, and not the same payment made before", async () => {
    expect(await tokenBaseline({ wallet: history([old]), address: "a", tokenIdentifiers: ["t07"] })).toEqual([id(1)]);
    expect(await find(history([old]))).toEqual({ state: "none" });
    expect(await find(history([old, tx(2, 2, out(ANA, 5), out(ME, 95))]))).toEqual({ state: "paid", result: { txId: id(2) } });
  });

  it("says what state it is in", async () => {
    for (const status of [3, 4]) expect(await find(history([old, tx(2, status, out(ANA, 5))]))).toEqual({ state: "notSent" });
    for (const status of [0, 1, 5, 99]) expect(await find(history([old, tx(2, status, out(ANA, 5))]))).toEqual({ state: "found", found: [id(2)] });
  });

  it("another amount, token or payee isn't it; nor is one that pays someone else too", async () => {
    for (const outs of [[out(ANA, 6)], [out(ANA, 5, "08")], [out(ME, 5)], [out(ANA, 5), out(ANA, 5)], [out(ANA, 5), out(`02${"cc".repeat(32)}`, 1)]]) {
      expect(await find(history([old, tx(2, 2, ...outs)]))).toEqual({ state: "none" });
    }
  });

  it("two that fit are no answer, and one that is another payment's is skipped", async () => {
    const wallet = history([old, tx(2, 2, out(ANA, 5)), tx(3, 2, out(ANA, 5))]);
    expect(await find(wallet)).toEqual({ state: "none" });
    expect(await find(wallet, { exclude: [id(2)] })).toEqual({ state: "paid", result: { txId: id(3) } });
  });

  it("an amount above 2^53 is compared to the last digit", async () => {
    const amount = "9007199254740993";
    const wallet = history([old, tx(2, 2, out(ANA, amount))]);
    expect(await find(wallet, { legs: [{ ...legs[0], amount }] })).toMatchObject({ state: "paid" });
    expect(await find(wallet, { legs: [{ ...legs[0], amount: "9007199254740992" }] })).toEqual({ state: "none" });
  });

  it("pages back to the baseline; not reaching it is no answer", async () => {
    const newer = Array.from({ length: 7 }, (_, i) => tx(i + 3, 2, out(ANA, 100 + i)));
    const wallet = history([old, tx(2, 2, out(ANA, 5)), ...newer], 3);
    expect(await find(wallet)).toMatchObject({ state: "paid" });
    expect(wallet.reads).toBe(3);
    expect(await find(wallet, { baseline: [id(77)] })).toEqual({ state: "none" });
    expect(await find(wallet, { baseline: null })).toEqual({ state: "none" });
    expect(await find(history([tx(2, 2, out(ANA, 5))]), { baseline: [] })).toMatchObject({ state: "paid" }); // the wallet's first
  });
});

describe("a withdrawal", () => {
  const exit = (n, over = {}) => ({ id: `t${n}`, type: "COOPERATIVE_EXIT", transferDirection: "OUTGOING", status: "TRANSFER_STATUS_COMPLETED", totalValue: 50_000, ...over });
  // `pays`: what its Bitcoin transaction pays our address (null: unreadable).
  const request = (n, status, pays, over = {}) => ({ id: `r${n}`, status, coopExitTxid: `x${n}`, rawCoopExitTransaction: "raw", pays, ...over });
  const wallet = (transfers, requests = []) => ({
    getTransfers: async (limit, offset) => ({ transfers: transfers.slice(offset, offset + limit), offset }),
    getUserRequests: async ({ types }) => { expect(types).toEqual(["COOP_EXIT"]); return { entities: requests, pageInfo: { hasNextPage: false } }; },
  });
  const old = exit(1);
  const oldRequest = request(1, "SUCCEEDED", 49_900, { transfer: { sparkId: "t1" } });
  const find = (w, over = {}) => findWithdrawal({
    wallet: w, amount: "50000", maxFeeSats: "250", baseline: { transfers: ["t1"], requests: ["r1"] }, payoutSats: (r) => r.pays, ...over,
  });

  it("reads both histories first", async () => {
    expect(await withdrawalBaseline({ wallet: wallet([old], [oldRequest]) })).toEqual({ transfers: ["t1"], requests: ["r1"] });
    expect(await find(wallet([old], [oldRequest]))).toEqual({ state: "none" });
  });

  it("broadcast or later is paid, with both ids", async () => {
    for (const status of ["TX_BROADCASTED", "WAITING_ON_TX_CONFIRMATIONS", "SUCCEEDED"]) {
      expect(await find(wallet([exit(2), old], [request(2, status, 49_800, { transfer: { sparkId: "t2" } }), oldRequest])))
        .toEqual({ state: "paid", result: { txId: "x2", transferId: "t2" } });
    }
    // The request on the transfer itself, or with no transfer to be seen.
    expect(await find(wallet([exit(2, { userRequest: request(2, "SUCCEEDED", 49_800) }), old]))).toMatchObject({ state: "paid" });
    expect(await find(wallet([old], [request(2, "SUCCEEDED", 49_800), oldRequest]))).toMatchObject({ state: "paid" });
  });

  it("not broadcast yet, or a status nobody knows, is found and not finished", async () => {
    for (const status of ["INITIATED", "TX_SIGNED", "FUTURE_VALUE"]) {
      expect(await find(wallet([exit(2), old], [request(2, status, 49_800, { transfer: { sparkId: "t2" } }), oldRequest]))).toEqual({ state: "found", found: ["t2", "x2"] });
    }
  });

  it("failed counts as not sent only once the sats aren't on their way", async () => {
    for (const status of ["FAILED", "EXPIRED"]) {
      const r = request(2, status, 49_800, { transfer: { sparkId: "t2" } });
      expect(await find(wallet([old], [r, oldRequest]))).toEqual({ state: "notSent" });
      expect(await find(wallet([exit(2), old], [r, oldRequest]))).toMatchObject({ state: "found" });
      for (const back of ["TRANSFER_STATUS_EXPIRED", "TRANSFER_STATUS_RETURNED"]) expect(await find(wallet([exit(2, { status: back }), old], [r, oldRequest]))).toEqual({ state: "notSent" });
    }
  });

  it("an exit of that amount whose address can't be read is found; one to another address isn't ours", async () => {
    expect(await find(wallet([exit(2), old], [oldRequest]))).toEqual({ state: "found", found: ["t2"] });
    expect(await find(wallet([exit(2), old], [request(2, "SUCCEEDED", null, { transfer: { sparkId: "t2" } }), oldRequest]))).toEqual({ state: "found", found: ["t2"] });
    expect(await find(wallet([exit(2), old], [request(2, "SUCCEEDED", 0, { transfer: { sparkId: "t2" } }), oldRequest]))).toEqual({ state: "none" });
    expect(await find(wallet([exit(2, { totalValue: 50_001 }), exit(3, { type: "TRANSFER" }), exit(4, { transferDirection: "INCOMING" }), old], [oldRequest]))).toEqual({ state: "none" });
  });

  it("a payout below the most the fee may take, or above the amount, is another one", async () => {
    for (const [pays, state] of [[49_750, "paid"], [49_749, "none"], [50_000, "paid"], [50_001, "none"]]) {
      expect((await find(wallet([old], [request(2, "SUCCEEDED", pays), oldRequest]))).state, pays).toBe(state);
    }
  });

  it("two that fit are no answer; another payment's is skipped by either id", async () => {
    const two = wallet([exit(3), exit(2), old], [request(3, "SUCCEEDED", 49_800, { transfer: { sparkId: "t3" } }), request(2, "SUCCEEDED", 49_800, { transfer: { sparkId: "t2" } }), oldRequest]);
    expect(await find(two)).toEqual({ state: "none" });
    for (const other of ["t2", "x2"]) expect(await find(two, { exclude: [other] })).toMatchObject({ result: { txId: "x3" } });
  });

  it("without a baseline, or when it isn't reached, there is no answer", async () => {
    const w = wallet([exit(2)], [request(2, "SUCCEEDED", 49_800)]);
    expect(await find(w, { baseline: null })).toEqual({ state: "none" });
    expect(await find(w)).toEqual({ state: "none" });
    expect(await find(w, { baseline: { transfers: [], requests: [] } })).toMatchObject({ state: "paid" });
  });
});
