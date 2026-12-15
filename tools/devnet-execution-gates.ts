import { auditFiles } from "./bootstrap/audit";
/**
 * Deliberately devnet-only. An ordinary invocation audits recorded probes and
 * never reads a signer. The --apply path can trade already approved test
 * inventory and incur devnet fees. It never creates or funds a mandate.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { readKey } from "../apps/cli/src/common";
import {
  DevnetConfigSchema,
  distinct,
  registryRoles,
  type MandateView,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  readLookupTable,
  readMandate,
  verifyMandate,
} from "@foliocash/sdk";
import { InputSchema, checkOperatorPins } from "./bootstrap/input";
import { verifyExecutable, verifyLaunch } from "./bootstrap/registry";
import {
  Blocked,
  campaignHash,
  cases,
  checkMandate,
  GateInput,
  options,
  requireGate,
  type GateCase,
} from "./program-tests/gate-input";
import { GateJournal } from "./program-tests/gate-journal";
import {
  checkPayerHistory,
  checkProbeCeilings,
} from "./program-tests/gate-history";
import { verifyCliFunding } from "./fund-cli";
import { checkCreation, verifyCpmm } from "./program-tests/gate-evidence";
import { runCase } from "./program-tests/gate-runner";

const required = [
  "SOLANA_RPC_URL",
  "FOLIOCASH_BOOTSTRAP_INPUT_PATH",
  "FOLIOCASH_PROGRAM_ID",
  "FOLIOCASH_BOOTSTRAP_AUTHORITY",
  "FOLIOCASH_UPGRADE_AUTHORITY",
  "FOLIOCASH_TEST_RESERVE_OWNER",
  "FOLIOCASH_LIQUIDITY_AUTHORITY",
  "FOLIOCASH_BUFFER_ADDRESS",
  "FOLIOCASH_CLI_FUNDING_SHA256",
  "FOLIOCASH_REGISTRY_PATH",
  "FOLIOCASH_GATE_INPUT_PATH",
  "FOLIOCASH_GATE_DB",
];
async function configFile(key: string) {
  try {
    return await Bun.file(process.env[key]!).json();
  } catch {
    throw new Blocked("Missing or unreadable configuration for " + key + ".");
  }
}

async function main(args: string[]) {
  const settings = options(args);
  const names = settings.review
    ? ["FOLIOCASH_GATE_INPUT_PATH"]
    : settings.apply
      ? [...required, "CLI_PLANNER_KEYPAIR_PATH", "CLI_RELAYER_KEYPAIR_PATH"]
      : required;
  const missing = names.filter((k) => !process.env[k]?.trim());
  requireGate(!missing.length, "Configure " + missing.join(", ") + " locally.");
  const gate = GateInput.safeParse(
    await configFile("FOLIOCASH_GATE_INPUT_PATH"),
  );
  requireGate(
    gate.success,
    "Gate input is invalid. Review the documented non-secret schema and exact amounts.",
  );
  const input = gate.data;
  checkProbeCeilings(input);
  const approvalSha256 = campaignHash(input);
  if (settings.review)
    return {
      mode: "review",
      signed: false,
      submitted: false,
      chainChecks: "not_checked",
      approvalSha256,
      input,
    };
  if (settings.apply)
    requireGate(
      settings.approval === approvalSha256 &&
        settings.budget <= BigInt(input.budgetLamports),
      "Check the approved campaign hash and cumulative fee limit.",
    );
  const deployment = InputSchema.parse(
    await configFile("FOLIOCASH_BOOTSTRAP_INPUT_PATH"),
  );
  checkOperatorPins(deployment, process.env);
  const config = DevnetConfigSchema.parse(
    await configFile("FOLIOCASH_REGISTRY_PATH"),
  );
  const registry = config.registry;
  const alt = registry.clientMetadata?.lookupTableAddress;
  requireGate(
    alt &&
      registry.programAddress === input.programAddress &&
      registry.registryHash === input.registryHash &&
      input.owner === deployment.testReserveOwner &&
      distinct([
        ...registryRoles(registry),
        registry.programAddress,
        registry.address,
        alt,
        input.owner,
        input.planner,
        input.relayer,
        deployment.planner,
        deployment.relayer,
        deployment.bootstrapAuthority,
        deployment.grantTreasury,
        deployment.upgradeAuthority,
        deployment.liquidityAuthority,
        deployment.mintAuthority,
        ...Object.values(input.mandates).map((m) => m.address),
      ]),
    "Launch, fee payer, dedicated signer, owner or registry binding mismatch.",
  );
  const rpcUrl = process.env.SOLANA_RPC_URL!;
  const rpc = new DevnetRpc(rpcUrl);
  await rpc.assertDevnet();
  const opening = await verifyCliFunding(rpc, process.env, input);
  const cpmm = await verifyCpmm(rpc);
  const executable = await verifyExecutable(
    rpc,
    deployment,
    await readFile("target/deploy/foliocash.so"),
  );
  const verified = await verifyLaunch(rpc, deployment, config);
  await auditFiles(rpc, deployment, config, executable, verified);
  const table = await readLookupTable(rpc, alt, [
    registry.address,
    ...registryRoles(registry),
  ]);
  requireGate(
    !table.state.authority,
    "Expected a frozen devnet campaign lookup table.",
  );

  const policies = {} as Record<GateCase["mandate"], MandateView>;
  const setup = [];
  for (const key of ["patient", "completeOnly", "prefix"] as const) {
    const binding = input.mandates[key];
    const m = await readMandate(rpc, binding.address, {
      commitment: "finalized",
    });
    requireGate(m, "Missing dedicated mandate for " + key + ".");
    checkMandate(input, key, verifyMandate(m, registry));
    policies[key] = m;
    setup.push(await checkCreation(rpc, registry, m, binding.creation));
  }
  const journal = new GateJournal(
    process.env.FOLIOCASH_GATE_DB!,
    input,
    settings.apply && !settings.rebroadcast,
  );
  const rows = [];
  try {
    const s = {
      opening,
      markerDirectory: resolve(homedir(), ".config/foliocash/gate-signing"),
      readKey,
      input,
      settings,
      rpc,
      rpcUrl,
      table,
      journal,
      policies,
      registry,
    };
    for (const c of cases) {
      console.error("Checking", c.name);
      rows.push(await runCase(s, c));
    }
    await checkPayerHistory(
      rpc,
      input,
      journal.prefix(),
      null,
      rows.at(-1)!.postSlot,
      opening.slot,
      { registry, reader: rpc },
    );
    return {
      status: "verified",
      network: "devnet",
      genesisHash: input.genesisHash,
      approvalSha256,
      observedAt: new Date().toISOString(),
      executable,
      cpmm,
      registryHash: registry.registryHash,
      lookupTable: alt,
      setup,
      rows,
      reservedLamports: String(journal.reserved()),
    };
  } finally {
    journal.close();
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
  } catch (error) {
    // Raw provider exceptions and validation payloads may disclose credentials.
    const reason =
      error instanceof Blocked
        ? error.message
        : "Check the dedicated devnet configuration, verified deployment, history availability, account snapshots and private journal.";
    console.error(JSON.stringify({ status: "blocked", reason }));
    process.exitCode = 1;
  }
}
