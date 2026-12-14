import { auditFiles } from "./bootstrap/audit";
/**
 * Deliberately devnet-only. An ordinary invocation audits recorded probes and
 * never reads a signer. The --apply path can trade already approved test
 * inventory and incur devnet fees. It never creates or funds a mandate.
 */
import { readFile } from "node:fs/promises";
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
  cases,
  checkMandate,
  GateInput,
  options,
  requireGate,
  type GateCase,
} from "./program-tests/gate-input";
import { GateJournal } from "./program-tests/gate-journal";
import { checkCreation, verifyCpmm } from "./program-tests/gate-evidence";
import { runCase } from "./program-tests/gate-runner";

const required = [
  "SOLANA_RPC_URL",
  "FOLIOCASH_BOOTSTRAP_INPUT_PATH",
  "FOLIOCASH_PROGRAM_ID",
  "FOLIOCASH_BOOTSTRAP_AUTHORITY",
  "FOLIOCASH_UPGRADE_AUTHORITY",
  "FOLIOCASH_TEST_RESERVE_OWNER",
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
  const names = settings.apply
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
  if (settings.apply)
    requireGate(
      settings.budget <= BigInt(input.budgetLamports),
      "Command fee limit exceeds the authorized campaign budget.",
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
      commitment: "confirmed",
    });
    requireGate(m, "Missing dedicated mandate for " + key + ".");
    checkMandate(input, key, verifyMandate(m, registry));
    policies[key] = m;
    setup.push(await checkCreation(rpc, registry, m, binding.creation));
  }
  const journal = new GateJournal(
    process.env.FOLIOCASH_GATE_DB!,
    input,
    settings.apply,
  );
  const rows = [];
  try {
    const s = {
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
    return {
      status: "verified",
      network: "devnet",
      genesisHash: input.genesisHash,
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
