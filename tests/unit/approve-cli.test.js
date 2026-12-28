// `sparkbtcbot approve | decline | forget | approvals`: how the user's answer
// is recorded. Runs piped (no TTY, no passphrase), through the dispatcher, as
// a hosted agent runs it.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { SparkSendOutcomeUnknownError } from "@buildonspark/spark-sdk";
import { SparkAgent } from "../../skills/sparkbtcbot/scripts/spark-agent.js";
import { createPaymentHolds } from "../../lib/payment-holds.js";
import { writeLimits } from "../../lib/spending-limits.js";
import { testSparkAddress, TEST_IDENTITY_PUBKEY } from "../helpers/spark-address.js";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "../../skills/sparkbtcbot/scripts/cli.js");
const TO = testSparkAddress("REGTEST");
const SAID = ["--user-said", "yes, send it"];
const NONE = "h_0000000000000000";

const ENV = ["SPARK_LIMITS_PATH", "SPARK_LEAF_VAULT"];
const saved = {};
let dir;
let sends;
let fails;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "approve-cli-"));
  for (const k of ENV) saved[k] = process.env[k];
  Object.assign(process.env, { SPARK_LIMITS_PATH: join(dir, "limits.json"), SPARK_LEAF_VAULT: "off" });
  await writeLimits({ askAboveSats: 1000 });
  sends = [];
  fails = false;
  agent = mkAgent();
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  await rm(dir, { recursive: true, force: true });
});

let agent;
const cli = (...args) => run("node", [CLI, ...args], { env: process.env })
  .then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }));
const mkAgent = () => new SparkAgent({
  getSparkAddress: async () => TO,
  getIdentityPublicKey: async () => "03ce065a94550dc63c368fe87e74d142530881df41c51d8adfb5a98aee3ed74248",
  transfer: async (a) => {
    sends.push(a);
    if (fails) throw new SparkSendOutcomeUnknownError(a.transferId, new Error("UNAVAILABLE"));
    return { id: a.transferId, totalValue: a.amountSats, receiverIdentityPublicKey: TEST_IDENTITY_PUBKEY };
  },
  resolveSendOutcome: async () => ({ kind: "unknown" }),
}, "REGTEST");
const pay = (amount = 5000) => agent.transfer({ to: TO, amount });
const asked = async (amount) => (await pay(amount).catch((e) => e)).holdId;
const state = async (id) => (await createPaymentHolds().get(id)).state;

describe("sparkbtcbot approve and its siblings", () => {
  it("approve records the words, prints the exact payment and how to take it back; the same call then pays", async () => {
    const id = await asked();
    const r = await cli("approve", id, ...SAID);
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(r.stdout).toContain("5,000 sats");
    expect(r.stdout).toContain(TO);
    expect(r.stdout).toMatch(/make the same payment call again/);
    expect(r.stdout).toContain(`sparkbtcbot decline ${id}`);
    expect((await createPaymentHolds().get(id)).userSaid).toBe("yes, send it");
    expect(sends).toEqual([]); // the command itself sends nothing
    await pay();
    expect(sends).toHaveLength(1);
  });

  it("approve and forget need the user's words and a hold id; nothing changes without them", async () => {
    const id = await asked();
    for (const args of [["approve", id], ["forget", id], ["approve", ...SAID], ["approve", id, "--user-said"], ["approve", id, "--user-said", " "],
      ["approve", id, "--user-said", "--yes"], ["approve", id, NONE, ...SAID], ["approve", id, ...SAID, ...SAID], ["approve", "../x", ...SAID], ["approvals", id]]) {
      const r = await cli(...args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr).toMatch(/Usage: sparkbtcbot approve/);
    }
    expect(await state(id)).toBe("pending");
  });

  it("an unknown hold exits 1 with what to do", async () => {
    const r = await cli("approve", NONE, ...SAID);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^approve: .+\n.+/);
  });

  it("decline takes back a yes, with no words needed", async () => {
    const id = await asked();
    await cli("approve", id, "--user-said=yes");
    expect((await cli("decline", id)).stdout).toMatch(/^Declined\. Not sent:/m);
    expect(await state(id)).toBe("closed");
    expect((await pay().catch((e) => e)).code).toBe("APPROVAL_DECLINED");
    expect(sends).toEqual([]);
  });

  it("approvals lists what is open and where it stands; --all adds the finished ones", async () => {
    expect((await cli("approvals")).stdout).toContain("No payment is waiting for an answer or a result.\n");
    const id = await asked();
    expect((await cli("approvals")).stdout).toMatch(new RegExp(`^${id}  waiting for the user's answer until .*UTC\\n  .*5,000 sats`, "m"));
    await cli("approve", id, ...SAID);
    fails = true;
    await pay().catch(() => {});
    expect((await cli("approvals")).stdout).toMatch(/may have gone through/);
    const r = await cli("forget", id, ...SAID); // under ten minutes after the send
    expect(r.code).toBe(1);
    expect(await state(id)).toBe("unsettled");
    const other = await asked(6000);
    await cli("decline", other);
    expect((await cli("approvals")).stdout).not.toContain(other);
    expect((await cli("approvals", "--all")).stdout).toMatch(new RegExp(`${other}  closed \\(declined\\)`));
  });

  it("--help prints the usage", async () => {
    expect(await cli("approve", "--help")).toMatchObject({ code: 0, stdout: expect.stringMatching(/ONLY because the user/) });
  });
});
