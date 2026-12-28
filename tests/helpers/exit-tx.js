// A Bitcoin transaction that pays the given amounts, as a cooperative exit's
// raw transaction: enough for the SDK's payout check, signed by nobody.
import { getTxFromRawTxHex, getTxId } from "@buildonspark/spark-sdk";

export const L1_ADDRESS = { REGTEST: "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080", MAINNET: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" };
export const L1_SCRIPT = "0014751e76e8199196d454941c45d1b3a323f1433bd6"; // both of the above
export const OTHER_SCRIPT = `0014${"22".repeat(20)}`;

/** `outputs`: [script, sats] pairs. `salt` (a byte) tells two alike apart. */
export function exitTx(outputs, salt = 1) {
  const amount = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b.toString("hex"); };
  const raw = `0200000001${salt.toString(16).padStart(2, "0").repeat(32)}0000000000ffffffff${outputs.length.toString(16).padStart(2, "0")}` +
    `${outputs.map(([script, n]) => `${amount(n)}16${script}`).join("")}00000000`;
  return { rawCoopExitTransaction: raw, coopExitTxid: getTxId(getTxFromRawTxHex(raw)) };
}
