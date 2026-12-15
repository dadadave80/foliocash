import { expect, test } from "bun:test";
import sample from "../../artifacts/devnet/cli.json";
import launch from "../../artifacts/bootstrap-manifest.json";
import { checkDemoCosts, checkDemoFile } from "../verify-cli-journey";

test("the standalone client report reconciles signed launch rents, bounded fees, a distinct rejection and exact inventory", () => {
  const { gross, executionFee } = checkDemoFile(sample, launch.costs);
  expect(gross + executionFee * 2n).toBe(3632125n);
  const changes: Array<(sampleCopy: typeof sample) => unknown> = [
    (r) => (r.intentSha256 = "0".repeat(64)),
    (r) => (r.cli.relayer = r.cli.mandate),
    (r) => r.cli.setup.bytes--,
    (r) => (r.cli.fills[0].mandate = r.cli.relayer),
    (r) => (r.cli.fills[0].legs[0].sourceIndex = 2),
    (r) => (r.cli.fills[0].legs[0].debit = "2999999"),
    (r) => (r.cli.fills[0].legs[0].credit = "2992487"),
    (r) =>
      (r.cli.fills[0].raisedAfter = r.cli.fills[0].legs[0].credit = "2849999"),
    (r) =>
      (r.cli.fills[0].raisedAfter = r.cli.fills[0].legs[0].credit = "4000000"),
    (r) => (r.stale.signature = r.cli.cancellation.signature),
    (r) => (r.stale.slot = r.cli.fills[0].slot),
    (r) => (r.stale.slot = r.cli.cancellation.slot),
    (r) => r.cli.recoveries.reverse(),
    (r) => (r.cli.recoveries[1].returned = "2999999"),
    (r) => r.cli.recoveries.shift(),
    (r) => (r.ownerGrossLamports = "3612126"),
    (r) => (r.ownerRefundLamports = "1508951"),
    (r) => (r.relayerFeesLamports = "10000"),
  ];
  for (const change of changes) {
    const copy = structuredClone(sample);
    change(copy);
    expect(() => checkDemoFile(copy, launch.costs)).toThrow();
  }
  for (const field of ["mandate", "ata", "baseFee"]) {
    expect(() =>
      checkDemoFile(sample, { ...launch.costs, [field]: "99999999" }),
    ).toThrow();
  }
});

test("exact fees and native destinations reject coherent fee or deposit inflation and hidden changes", () => {
  const keys = ["owner", "mandate", "vault", "unrelated"];
  const expected = new Map([
    ["owner", -2088175n],
    ["mandate", 1328700n],
    ["vault", 754475n],
  ]);
  const row = {
    preBalances: ["5000000", "0", "0", "123"],
    postBalances: ["2911825", "1328700", "754475", "123"],
    fee: "5000",
  };
  const check = (data: typeof row, names = keys) =>
    checkDemoCosts(data, names, expected, 5000n);
  expect(() => check(row)).not.toThrow();
  expect(() =>
    check({ ...row, postBalances: ["2911824", "1328701", "754475", "123"] }),
  ).toThrow();
  expect(() =>
    check({
      ...row,
      fee: "5001",
      postBalances: ["2911824", "1328700", "754475", "123"],
    }),
  ).toThrow();
  expect(() =>
    check({ ...row, postBalances: ["2911825", "1328700", "754474", "124"] }),
  ).toThrow();
  expect(() =>
    check({
      ...row,
      preBalances: ["5000000", "1", "0", "123"],
      postBalances: ["2911825", "1328701", "754475", "123"],
    }),
  ).toThrow();
  expect(() => check(row, ["owner", "mandate", "vault", "vault"])).toThrow();
  expect(() => check(row, keys.slice(0, 3))).toThrow();
  expect(() =>
    check(row, ["owner", "mandate", "wrong", "unrelated"]),
  ).toThrow();
});

test("a claimed closed vault cannot retain lamports even when the owner's refund matches", () => {
  const check = (before: string, after: string) =>
    checkDemoCosts(
      {
        fee: "5000",
        preBalances: ["5000", before],
        postBalances: ["754475", after],
      },
      ["owner", "vault"],
      new Map([
        ["owner", 749475n],
        ["vault", -754475n],
      ]),
      5000n,
    );
  expect(() => check("754475", "0")).not.toThrow();
  expect(() => check("754476", "1")).toThrow();
});
