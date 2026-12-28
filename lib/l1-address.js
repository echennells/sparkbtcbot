// What the SDK can read about a Bitcoin address: whether it is one on this
// network, and what a cooperative exit's transaction pays it.
//
// EXPORTS: exitPayoutSats, readableL1Address.
import { Network, getTxFromRawTxHex, getTxId, validateCoopExitPayoutTransaction } from "@buildonspark/spark-sdk";
import { withdrawalFeeChanged } from "./payment-outcome.js";

// What a withdrawal's Bitcoin transaction pays an address, in sats: 0 when
// nothing, null when it can't be read (a silent payment address never can).
export function exitPayoutSats({ rawCoopExitTransaction, coopExitTxid }, address, network) {
  if (/^s(?:p|prt)1/.test(address)) return null;
  try {
    const tx = getTxFromRawTxHex(rawCoopExitTransaction);
    const amounts = Array.from({ length: tx.outputsLength }, (_, i) => Number(tx.getOutput(i).amount ?? 0)).sort((a, b) => b - a);
    for (const expectedPayoutAmountSats of amounts) {
      try {
        validateCoopExitPayoutTransaction({
          rawCoopExitTransaction, expectedCoopExitTxid: coopExitTxid, expectedPayoutAddress: address, expectedPayoutAmountSats, network: Network[network],
        });
        return expectedPayoutAmountSats;
      } catch (err) {
        if (!withdrawalFeeChanged(err)) return null; // not a payout below that, but something unreadable
      }
    }
    return 0;
  } catch {
    return null;
  }
}

// Any transaction will do to have the SDK read an address: its checksum and network.
const SOME_TX = `0200000001${"11".repeat(32)}0000000000ffffffff01e803000000000000160014${"22".repeat(20)}00000000`;
export const readableL1Address = (address, network) =>
  /^s(?:p|prt)1/i.test(address) || exitPayoutSats({ rawCoopExitTransaction: SOME_TX, coopExitTxid: getTxId(getTxFromRawTxHex(SOME_TX)) }, address, network) !== null;
