// lib/find-payment.js: finding a token send or a withdrawal in the wallet's
// own history, where nothing but who was paid, and how much, says which it is.
import { describe, it, expect } from "vitest";
import { tokenBaseline, findTokenPayment, withdrawalBaseline, findWithdrawal } from "../../lib/find-payment.js";

const ME = `02${"aa".repeat(32)}`;
const ANA = `02${"bb".repeat(32)}`;
const EVE = `02${"cc".repeat(32)}`;
const bytes = (h) => new Uint8Array(Buffer.from(h, "hex"));
const id = (n) => n.toString(16).padStart(64, "0");
const big = (n) => bytes(BigInt(n).toString(16).padStart(32, "0"));

describe("a token send", () => {
  const out = (to, amount, token = "07") => ({ ownerPublicKey: bytes(to), tokenIdentifier: bytes(token), tokenAmount: big(amount) });
  // It spends the first output of transaction `from`: 900 is the payer's, 901 someone else's, 902 can't be found.
  const spends = (...from) => ({ $case: "transferInput", transferInput: { outputsToSpend: from.map((n) => ({ prevTokenTransactionHash: bytes(id(n)), prevTokenTransactionVout: 0 })) } });
  const spending = (tokenInputs, n, status, ...tokenOutputs) => ({ tokenTransactionHash: bytes(id(n)), status, tokenTransaction: { tokenInputs, tokenOutputs, invoiceAttachments: [] } });
  const tx = (...a) => spending(spends(900), ...a);
  const settling = (t, ...invoices) => ({ ...t, tokenTransaction: { ...t.tokenTransaction, invoiceAttachments: invoices.map((sparkInvoice) => ({ sparkInvoice })) } });
  // Pages as the operators give them: the newest page without a cursor, oldest first inside it.
  const history = (txs, size = 50, records = []) => ({
    reads: 0,
    queryTokenTransactionsByTxHashes: async (hashes) => ({ tokenTransactionsWithStatus: [tx(900, 2, out(ME, 100)), tx(901, 2, out(EVE, 100))].filter((t) => hashes.includes(Buffer.from(t.tokenTransactionHash).toString("hex"))) }),
    querySparkInvoices: async (list) => ({ invoiceStatuses: records.filter(([i]) => list.includes(i)).map(([invoice, n]) => ({ invoice, status: 2, transferType: { $case: "tokenTransfer", tokenTransfer: { finalTokenTransactionHash: bytes(id(n)) } } })) }),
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

  it("the baseline is longer than a look: an entry gone from it doesn't show an old payment as new", async () => {
    const txs = [old, ...Array.from({ length: 50 }, (_, i) => tx(i + 2, 2, out(ANA, 100 + i)))];
    const baseline = await tokenBaseline({ wallet: history(txs), address: "a", tokenIdentifiers: ["t07"] });
    expect(baseline).toHaveLength(51);
    const one = txs.toSpliced(20, 1);
    for (const now of [txs, one, [...one, tx(99, 2, out(ANA, 7))]]) expect(await find(history(now), { baseline })).toEqual({ state: "none" });
  });

  it("only what the payer spent counts; an owner that can't be read is no answer", async () => {
    const outs = [out(ANA, 5), out(ME, 1)];
    const own = tx(3, 2, ...outs);
    for (const inputs of [spends(901), spends(900, 901), { $case: "mintInput", mintInput: {} }]) {
      expect(await find(history([old, spending(inputs, 2, 2, ...outs)]))).toEqual({ state: "none" });
      expect(await find(history([old, spending(inputs, 2, 2, ...outs), own]))).toEqual({ state: "paid", result: { txId: id(3) } });
    }
    for (const inputs of [spends(902), spends(900, 902), spends(), undefined]) {
      expect(await find(history([old, spending(inputs, 2, 2, ...outs)]))).toEqual({ state: "none" });
      expect(await find(history([old, spending(inputs, 2, 2, ...outs), own]))).toEqual({ state: "none" });
    }
  });

  it("one found before is still it once its inputs and outputs are gone; another that fits as well is no answer", async () => {
    const bare = (n, status) => spending(spends(), n, status);
    for (const found of [[id(2)], id(2)]) {
      expect(await find(history([old, bare(2, 3)]), { found })).toEqual({ state: "notSent" });
      expect(await find(history([old, bare(2, 2)]), { found })).toEqual({ state: "paid", result: { txId: id(2) } });
      expect(await find(history([old, bare(2, 3), tx(3, 2, out(ANA, 5))]), { found })).toEqual({ state: "none" });
      expect(await find(history([old, bare(2, 3)]), { found, exclude: [id(2)] })).toEqual({ state: "none" });
    }
    expect(await find(history([old, bare(2, 3)]), { found: [id(4)] })).toEqual({ state: "none" });
  });

  it("a Spark invoice's payment names that invoice, itself or in the invoice's record; a plain send names none", async () => {
    const plain = tx(2, 2, out(ANA, 5));
    const bill = [{ ...legs[0], invoice: "spark1a" }];
    expect(await find(history([old, plain]), { legs: bill })).toEqual({ state: "none" });
    expect(await find(history([old, plain], 50, [["spark1a", 2]]), { legs: bill })).toMatchObject({ state: "paid" });
    expect(await find(history([old, plain], 50, [["spark1a", 3]]), { legs: bill })).toEqual({ state: "none" });
    expect(await find(history([old, settling(plain, "SPARK1A")]), { legs: bill })).toMatchObject({ state: "paid" });
    for (const names of [["spark1b"], ["spark1a", "spark1b"]]) expect(await find(history([old, settling(plain, ...names)]), { legs: bill })).toEqual({ state: "none" });
    expect(await find(history([old, settling(plain, "spark1a")]))).toEqual({ state: "none" });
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
    expect(await find(wallet([exit(2), old], [oldRequest]))).toEqual({ state: "found", found: { exit: "t2" } });
    expect(await find(wallet([exit(2), old], [request(2, "SUCCEEDED", null, { transfer: { sparkId: "t2" } }), oldRequest]))).toEqual({ state: "found", found: { exit: "t2", txId: "x2" } });
    expect(await find(wallet([exit(2), old], [request(2, "SUCCEEDED", 0, { transfer: { sparkId: "t2" } }), oldRequest]))).toEqual({ state: "none", gone: ["t2"] });
    expect(await find(wallet([exit(2), old], [oldRequest]), { exclude: ["t2"] })).toEqual({ state: "none", gone: ["t2"] });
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

  it("one that can't be read and gave its sats back blocks nothing", async () => {
    const back = exit(2, { status: "TRANSFER_STATUS_RETURNED" });
    const r = (status) => request(2, status, null, { transfer: { sparkId: "t2" } });
    for (const requests of [[r("FAILED")], [r("EXPIRED")], []]) expect(await find(wallet([back, old], [...requests, oldRequest]))).toEqual({ state: "none", gone: ["t2"] });
    expect(await find(wallet([exit(2), old], [r("FAILED"), oldRequest]))).toMatchObject({ state: "found" }); // not back yet
    expect(await find(wallet([back, old], [r("SUCCEEDED"), oldRequest]))).toMatchObject({ state: "found" });
  });

  it("a transfer id is given only when the two records name each other", async () => {
    for (const [status, state] of [["SUCCEEDED", "paid"], ["TX_SIGNED", "found"]]) {
      const loose = await find(wallet([exit(3), old], [request(2, status, 49_800), oldRequest]));
      expect(loose.state).toBe(state);
      expect(JSON.stringify(loose)).toContain("x2");
      expect(JSON.stringify(loose)).not.toContain("t3");
    }
  });

  it("requests that can't be reached: an exit in the transfers is still found", async () => {
    expect(await find(wallet([exit(2), old], []))).toMatchObject({ state: "found" });
  });

  it("the baseline is longer than a look here too", async () => {
    const [transfers, requests] = [[], []];
    for (let n = 51; n > 1; n--) { transfers.push(exit(n, { totalValue: n })); requests.push(request(n, "SUCCEEDED", n, { transfer: { sparkId: `t${n}` } })); }
    const w = (cut) => ({
      ...wallet([...transfers.toSpliced(20, cut), old]),
      getUserRequests: async ({ first, after = 0 }) => { const all = [...requests.toSpliced(20, cut), oldRequest]; const end = after + first; return { entities: all.slice(after, end), pageInfo: { hasNextPage: end < all.length, endCursor: end } }; },
    });
    const baseline = await withdrawalBaseline({ wallet: w(0) });
    expect([baseline.transfers.length, baseline.requests.length]).toEqual([51, 51]);
    expect((await find(w(1), { baseline })).state).toBe("none");
  });

  it("without a baseline, or when it isn't reached, there is no answer", async () => {
    const w = wallet([exit(2)], [request(2, "SUCCEEDED", 49_800)]);
    expect(await find(w, { baseline: null })).toEqual({ state: "none" });
    expect(await find(w)).toEqual({ state: "none" });
    expect(await find(w, { baseline: { transfers: [], requests: [] } })).toMatchObject({ state: "paid" });
  });
});
