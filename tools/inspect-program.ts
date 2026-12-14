/** Public, read-only checks on either side of an operator-controlled deployment. */
import { PublicKey } from "@solana/web3.js";
import { DevnetRpc } from "@foliocash/sdk";
import { checkOperatorPins, InputSchema, identities } from "./bootstrap/input";
import { checkBuild, verifyExecutable } from "./bootstrap/registry";
import { balance, programRent, rent } from "./bootstrap/funding";

const binary = "target/deploy/foliocash.so";
const sidecar = "target/deploy/build.json";
export async function inspectProgram(
  env: Record<string, string | undefined>,
  phase: "before" | "after",
) {
  const input = InputSchema.parse(
    await Bun.file(
      env.FOLIOCASH_BOOTSTRAP_INPUT_PATH ?? "config/launch-input.json",
    ).json(),
  );
  checkOperatorPins(input, env);
  const { registry } = await identities(input);
  const program = await Bun.file(binary).bytes();
  checkBuild(input, program, await Bun.file(sidecar).json());
  const rpc = new DevnetRpc(env.SOLANA_RPC_URL ?? "");
  await rpc.assertDevnet();
  const common = {
    genesisHash: input.genesisHash,
    programAddress: input.programAddress,
    programSha256: input.programSha256,
    registry: registry.address,
    phase,
    signed: false,
    submitted: false,
  };
  if (phase === "after") {
    const executable = await verifyExecutable(rpc, input, program);
    return { ...common, executable, observedAt: new Date().toISOString() };
  }
  const [programData] = PublicKey.findProgramAddressSync(
    [new PublicKey(input.programAddress).toBytes()],
    new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
  );
  const accounts = await rpc.getMultipleAccounts(
    [input.programAddress, programData.toBase58(), registry.address],
    { commitment: "finalized" },
  );
  if (accounts.accounts.some(Boolean)) throw Error("Existing launch account");
  const [estimate, lamports, retained] = await Promise.all([
    programRent(rpc, program.length),
    balance(rpc, input.upgradeAuthority),
    rent(rpc, 0),
  ]);
  const remaining =
    lamports - BigInt(estimate.conservativeWorkingBalanceBeforeFees) - retained;
  return {
    ...common,
    observedAt: new Date().toISOString(),
    contextSlot: accounts.contextSlot,
    programData: programData.toBase58(),
    feePayer: input.upgradeAuthority,
    payerLamports: String(lamports),
    estimatedRent: estimate,
    retainedLamports: String(retained),
    aboveWorkingBalanceAndRent: remaining > 0n,
    excessLamportsBeforeFees: String(remaining > 0n ? remaining : 0n),
    uploadFees: "not_checked",
    approvalRequired: true,
  };
}
if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--") args.shift();
    if (args.length !== 1 || !["--before", "--after"].includes(args[0]))
      throw Error();
    const report = await inspectProgram(
      process.env,
      args[0] === "--before" ? "before" : "after",
    );
    console.log(JSON.stringify(report, null, 2));
    if (
      "aboveWorkingBalanceAndRent" in report &&
      !report.aboveWorkingBalanceAndRent
    )
      process.exitCode = 1;
  } catch {
    console.error(
      "Program check blocked. Use --before for an unused ID or --after for a finalized deployment. Check devnet RPC, program build, launch input, four independent public pins and dedicated funding.",
    );
    process.exitCode = 1;
  }
}
