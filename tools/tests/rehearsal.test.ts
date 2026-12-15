import { expect, test } from "bun:test";
import { DEVNET_GENESIS_HASH } from "@foliocash/contracts";
import transcript from "../../artifacts/launch-rehearsal-local.json";
import { rehearsalEvidence } from "../evidence/rehearsal";
import { publicOnly } from "../evidence/files";

test("local launch replay matches all eight projections and accounts for refunds independently of the payer", async () => {
  publicOnly(transcript);
  const result = await rehearsalEvidence(transcript);
  expect(result.genesis).not.toBe(DEVNET_GENESIS_HASH);
  expect(result.launch.measured.newCash).toBe("16032922");
  expect(result.launch.measured.ownerHistory.length).toBe(14);
  expect(result.launch.measured.ownerGrossLamports).toBe("31231880");
  expect(result.launch.measured.ownerRefundLamports).toBe("18353520");
  expect(result.launch.measured.ownerNetLamports).toBe("12878360");
});

const mutations: Record<string, (d: typeof transcript) => void> = {
  "live cluster label": (d) => (d.genesis = DEVNET_GENESIS_HASH),
  "fixture executable": (d) => (d.localProgramSha256 = "f".repeat(64)),
  "other market": (d) =>
    (d.launch.market.pools[1].pool = d.launch.market.pools[0].pool),
  "gross replaced by net": (d) =>
    (d.launch.measured.ownerGrossLamports = d.launch.measured.ownerNetLamports),
  "unfunded extra recovery debit with the same net": (d) => {
    const history = d.launch.measured.ownerHistory;
    history[6].after = history[7].before = String(
      BigInt(history[6].after) - 1n,
    );
  },
  "wrong executed debit": (d) => (d.launch.measured.sold[0] = "8025001"),
  "extra recovered quantum": (d) =>
    (d.launch.measured.recovered[1] = "2700001"),
  "minted proceeds": (d) => (d.launch.measured.newCash = "16032923"),
  "uncommitted failing prefix": (d) =>
    (d.rows[2].postStateDigest = d.rows[5].postStateDigest),
  "inflated successful receipt": (d) => {
    const receipt = d.rows[0].receipt!;
    receipt.legs[0].credit = receipt.raisedAfter = String(
      BigInt(receipt.raisedAfter) + 1n,
    );
  },
  "edited minimum on a skipped leg": (d) =>
    (d.rows[7].params.legs[1].minOut = "1"),
  "cancellation before final trade": (d) =>
    (d.launch.measured.ownerHistory[4].slot = d.rows[0].slot),
  "misordered failed case": (d) => {
    d.rows[1].preSlot =
      d.rows[1].slot =
      d.rows[1].postSlot =
        d.rows[5].postSlot;
  },
  "payer two fees short": (d) =>
    (d.launch.measured.payerRemainingBeforeCli = d.launch.remainingAfterCli),
  "dropped CLI operation": (d) =>
    (d.launch.remainingAfterCli = String(
      BigInt(d.launch.remainingAfterCli) + 10000n,
    )),
  "incomplete journal audit": (d) => (d.auditedAfterRecoveryAndCli = false),
};
for (const [reason, mutate] of Object.entries(mutations)) {
  test("replay rejects " + reason, async () => {
    const input = structuredClone(transcript);
    mutate(input);
    await expect(rehearsalEvidence(input)).rejects.toThrow();
  });
}
