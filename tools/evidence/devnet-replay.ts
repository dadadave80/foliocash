/** Public historical readback. No operator settings, local build or private
 * journal. This does not clear the release, wallet observation or proof gates. */
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  AddressSchema,
  CPMM_PROGRAM,
  HashSchema,
  PositiveU64Schema,
  distinct,
  registryRoles,
  type AccountRead,
  type MandateView,
  type RegistryView,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  deriveAta,
  validateMint,
  verifyLookupTableAccount,
  verifyMandateAccount,
  verifyRegistryAccount,
  type RpcFetch,
} from "@foliocash/sdk";
import { verifyProgram } from "../../apps/worker/src/launch";
import { costsSchema, verifyTerms } from "../bootstrap/audit";
import { identities } from "../bootstrap/input";
import { checkSupply } from "../bootstrap/registry";
import { resultFor, verifyCpmm } from "../program-tests/gate-evidence";
import { launchPins } from "../program-tests/launch-copy";
import { checkDemoFile, verifyDemoAtLaunch } from "../verify-cli-journey";
import { ownerExitPlan, verifyOwnerExits } from "../verify-owner-exits";
import { ensure, json } from "./files";
import { observedFills } from "./observed-fills";

type Pins = Awaited<ReturnType<typeof launchPins>>;
type Files = {
  execution: unknown;
  exits: unknown;
  demo: unknown;
  rehearsal: unknown;
};
const program = z.strictObject({
  address: AddressSchema,
  programData: AddressSchema,
  bytes: z.int().min(64),
  slot: PositiveU64Schema,
  upgradeAuthority: AddressSchema,
  sha256: HashSchema,
});

export async function publicReplayInputs(pins: Pins, files: Files) {
  const { input, launch } = pins;
  const { config, budget, report } = launch;
  verifyTerms(input, config, costsSchema.parse(report.costs), budget);
  const { assets, allocation, registry } = await identities(input);
  const { clientMetadata, ...configured } = config.registry;
  const executable = program.parse(report.executable);
  const table = AddressSchema.parse(report.lookupTable);
  const mints = assets.map(({ mint, metadata, name, symbol }, i) => ({
    address: mint.toBase58(),
    metadata: metadata.toBase58(),
    name,
    symbol,
    decimals: 6,
    supply: (allocation.sources[i] ?? allocation.settlement).supply,
    mintAuthority: null,
    freezeAuthority: null,
  }));
  ensure(
    equal(registry, configured) &&
      equal(mints, report.mints) &&
      table === clientMetadata?.lookupTableAddress &&
      executable.address === registry.programAddress &&
      executable.upgradeAuthority === input.upgradeAuthority &&
      executable.sha256 === input.programSha256,
    "LAUNCH_PROFILE",
  );
  const cpmm = z
    .object({ program: z.literal(CPMM_PROGRAM), programData: AddressSchema })
    .parse(report.cpmm);
  const observed = observedFills(
    files.rehearsal,
    files.execution,
    files.exits,
    pins,
  );
  const probes = ownerExitPlan(
    config,
    budget,
    report.costs,
    files.execution,
    files.exits,
  );
  const { record: demo } = checkDemoFile(files.demo, report.costs);
  const { cli, stale } = demo;
  const signatures = [
    ...probes.effects.keys(),
    ...probes.rows.map((row) => row.signature),
    ...[
      cli.setup,
      ...cli.fills,
      stale,
      cli.cancellation,
      ...cli.recoveries,
    ].map((r) => r.signature),
  ];
  const lastReturn = probes.exits.mandates[2].recoveries[2];
  ensure(
    signatures.length === 27 &&
      distinct(signatures) &&
      demo.programAddress === executable.address &&
      demo.registryHash === registry.registryHash &&
      BigInt(cli.setup.slot) > BigInt(lastReturn.slot) &&
      probes.flows.every(
        (f) => f.mandate !== cli.mandate && f.relayer === cli.relayer,
      ),
    "REPLAY_REFERENCES",
  );
  return {
    launch,
    registry,
    executable,
    cpmm,
    table,
    mints,
    observed,
    probes,
    demo,
    signatures,
  };
}

// The public history endpoint throttled an otherwise valid 27-transaction
// replay. Space this reader's requests without retrying or selecting another
// provider. Keep the SDK's original abort signal, including time in the queue.
export function pacePublicReplay(
  url: string,
  read: RpcFetch,
  now = () => performance.now(),
  sleep = (ms: number) => Bun.sleep(ms),
): RpcFetch {
  if (new URL(url).origin !== "https://api.devnet.solana.com") return read;
  let next = 0;
  let tail: Promise<unknown> = Promise.resolve();
  return (endpoint, init) => {
    const result = tail.then(async () => {
      init.signal?.throwIfAborted();
      const wait = Math.ceil(next - now());
      if (wait > 0) await sleep(wait);
      init.signal?.throwIfAborted();
      // A stalled request or timer must never release a burst of overdue reads.
      next = now() + 1_100;
      return read(endpoint, init);
    });
    tail = result;
    return result;
  };
}

// Cache only finalized records. The CLI rechecks costs and signatures on
// the same bytes even if RPC option properties occur in a different order.
class ReplayReader extends DevnetRpc {
  readonly records = new Map<string, unknown>();
  latestFinalizedBank = 0n;
  override async request(
    method: string,
    params: readonly unknown[] = [],
  ): Promise<unknown> {
    if (method !== "getTransaction") {
      const result = await super.request(method, params);
      if (
        (method === "getAccountInfo" || method === "getMultipleAccounts") &&
        z.object({ commitment: z.literal("finalized") }).safeParse(params[1])
          .success
      ) {
        const bank = BigInt(
          z
            .object({ context: z.object({ slot: PositiveU64Schema }) })
            .parse(result).context.slot,
        );
        if (bank > this.latestFinalizedBank) this.latestFinalizedBank = bank;
      }
      return result;
    }
    const signature = params[0];
    ensure(
      typeof signature === "string" &&
        equal(params[1], {
          encoding: "base64",
          commitment: "finalized",
          maxSupportedTransactionVersion: 0,
        }),
      "HISTORY_COMMITMENT",
    );
    if (!this.records.has(signature))
      this.records.set(signature, await super.request(method, params));
    return this.records.get(signature);
  }
}

/** The worker permits zero-padded program capacity. This deployment used an
 * exact allocation, so also reject any padding beyond the signed byte count. */
export async function verifyExactProgram(
  rpc: Pick<DevnetRpc, "getAccount">,
  expected: z.infer<typeof program>,
) {
  await verifyProgram(
    {
      async getAccount(address, options) {
        const a = await rpc.getAccount(address, options);
        if (address === expected.programData)
          ensure(
            a &&
              a.data.length === 45 + expected.bytes &&
              Buffer.from(a.data.subarray(45, 49)).equals(
                Buffer.from([127, 69, 76, 70]),
              ),
            "EXECUTABLE_LENGTH_OR_MAGIC",
          );
        return a;
      },
    },
    expected,
  );
}

export function checkFrozenTable(
  account: AccountRead,
  address: string,
  r: RegistryView,
) {
  const roles = [r.address, ...registryRoles(r)];
  const lookup = verifyLookupTableAccount(account, address, roles);
  ensure(
    lookup.state.authority === undefined &&
      equal(
        lookup.state.addresses.map((k) => k.toBase58()),
        roles,
      ),
    "TABLE_MISMATCH",
  );
}

type Inputs = Awaited<ReturnType<typeof publicReplayInputs>>;
// Re-read all four mandates and every possible vault together after history.
// Mutable programs and shared accounts must agree at this same finalized bank.
export async function readTerminalBank(
  rpc: Pick<
    ReplayReader,
    "request" | "getMultipleAccounts" | "latestFinalizedBank"
  >,
  inputs: Inputs,
  terminal: MandateView,
) {
  const { executable, cpmm, registry, table, mints, probes, demo } = inputs;
  const mandates = [...probes.exits.mandates.map((x) => x.mandate), terminal];
  ensure(
    terminal.address === demo.cli.mandate &&
      terminal.owner === probes.owner &&
      terminal.planner === mandates[0].planner &&
      distinct([
        terminal.owner,
        terminal.planner,
        demo.cli.relayer,
        terminal.recipient,
      ]),
    "BENEFICIARY",
  );
  const floor = PositiveU64Schema.parse(
    await rpc.request("getSlot", [{ commitment: "finalized" }]),
  );
  ensure(
    BigInt(floor) >= rpc.latestFinalizedBank &&
      BigInt(floor) >= BigInt(probes.exits.contextSlot) &&
      BigInt(floor) >= BigInt(inputs.observed.timing.cpmmReadSlot) &&
      BigInt(floor) >= BigInt(demo.cli.recoveries[1].slot),
    "STALE_BANK",
  );
  const vaults = (m: MandateView) =>
    registry.sources.map((s) => deriveAta(m.address, s.mint));
  const addresses = [
    executable.address,
    executable.programData,
    cpmm.program,
    cpmm.programData,
    table,
    registry.address,
    ...mints.map((m) => m.address),
    ...mandates.flatMap((m) => [m.address, ...vaults(m)]),
  ];
  ensure(distinct(addresses), "ACCOUNT_ALIAS");
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(addresses, {
    commitment: "finalized",
    minContextSlot: floor,
  });
  ensure(
    accounts.length === addresses.length &&
      BigInt(contextSlot) >= BigInt(floor),
    "INCOMPLETE_BANK",
  );
  const snapshot = new Map(
    addresses.map((address, i) => [address, accounts[i]]),
  );
  function present(address: string) {
    const a = snapshot.get(address);
    ensure(
      a &&
        a.address === address &&
        a.contextSlot === contextSlot &&
        BigInt(a.lamports) > 0n,
      "MISSING_ACCOUNT",
    );
    return a;
  }
  for (const m of mandates) {
    const a = present(m.address);
    ensure(
      equal(verifyMandateAccount(a, m.address, registry), m) &&
        BigInt(a.lamports) === probes.rent &&
        vaults(m).every((v) => snapshot.get(v) === null),
      "TERMINAL_STATE_CHANGED",
    );
  }
  return { contextSlot, present };
}

async function currentState(
  rpc: ReplayReader,
  inputs: Inputs,
  terminal: MandateView,
) {
  const { executable, registry, launch, table, mints } = inputs;
  const { contextSlot, present } = await readTerminalBank(
    rpc,
    inputs,
    terminal,
  );
  const reader = {
    getAccount: async (address: string) => present(address),
    assertDevnet: () => rpc.assertDevnet(),
  };
  await verifyExactProgram(reader, executable);
  const { contextSlot: cpmmSlot, ...actual } = await verifyCpmm(reader);
  ensure(
    cpmmSlot === contextSlot && equal(actual, launch.report.cpmm),
    "CPMM_CHANGED",
  );
  checkFrozenTable(present(table), table, registry);
  ensure(
    equal(
      verifyRegistryAccount(
        present(registry.address),
        registry.address,
        registry.programAddress,
      ),
      registry,
    ),
    "REGISTRY_CHANGED",
  );
  for (const mint of mints)
    checkSupply(
      validateMint(present(mint.address), mint.address),
      mint.supply,
      "running",
    );
  return contextSlot;
}

/** No default URL or alternate endpoint. Errors are deliberately redacted. */
export async function replayDevnet(
  args: string[],
  url: string | undefined,
  transport?: RpcFetch,
) {
  let reason = "READ_ONLY_FLAG_REQUIRED";
  let rateLimited = false;
  try {
    if (args[0] === "--") args = args.slice(1);
    ensure(args.length === 1 && args[0] === "--read-only", reason);
    reason = "HTTPS_RPC_REQUIRED";
    ensure(
      url && /^https:\/\/[^/?#@\\\s]+(?:[/?][^#\\\s]*)?$/.test(url),
      reason,
    );
    const read = transport ?? globalThis.fetch.bind(globalThis);
    const rpc = new ReplayReader(url, {
      fetch: pacePublicReplay(url, async (endpoint, init) => {
        const response = await read(endpoint, init);
        if (response.status === 429) {
          rateLimited = true;
          throw Error("RPC_RATE_LIMITED");
        }
        return response;
      }),
    });
    reason = "PUBLIC_INPUT_MISMATCH";
    const files = {
      execution: json("artifacts/devnet/execution.json"),
      exits: json("artifacts/devnet/owner-exits.json"),
      demo: json("artifacts/devnet/cli.json"),
      rehearsal: json("artifacts/launch-rehearsal-local.json"),
    };
    const inputs = await publicReplayInputs(await launchPins(), files);
    const { launch, observed, signatures } = inputs;
    reason = "DEVNET_NOT_CONFIRMED";
    await rpc.assertDevnet();
    reason = "PROBE_HISTORY_UNVERIFIED";
    const owner = await verifyOwnerExits(
      rpc,
      launch.config,
      launch.budget,
      launch.report.costs,
      files.execution,
      files.exits,
    );
    reason = "CLI_HISTORY_UNVERIFIED";
    const { summary: cli, terminal } = await verifyDemoAtLaunch(
      rpc,
      files.demo,
      launch,
    );
    const { stale } = inputs.demo;
    const status = await rpc.getSignatureStatus(stale.signature);
    ensure(
      status === null ||
        (status.confirmationStatus === "finalized" &&
          status.slot === stale.slot &&
          equal(status.err, (await resultFor(rpc, stale.signature))?.meta.err)),
      "CLI_CONFLICTING_STATUS",
    );
    ensure(
      rpc.records.size === signatures.length &&
        signatures.every((s) => rpc.records.has(s)),
      "INCOMPLETE_REPLAY",
    );
    reason = "CURRENT_LAUNCH_UNVERIFIED";
    const contextSlot = await currentState(rpc, inputs, terminal);
    return {
      status: "finalized" as const,
      network: "devnet",
      contextSlot,
      programSha256: inputs.executable.sha256,
      frozenLookupTable: true,
      transactions: signatures.length,
      probes: {
        transactions: owner.ownerTransactions + owner.executionTransactions,
        receipts: observed.receiptCount,
        legs: observed.legs.length,
        rejections: observed.failures.length,
        creditedMinorUnits: observed.observedCredit,
      },
      cli: {
        transactions: cli.transactions,
        distinctBeneficiary: true,
        creditedMinorUnits: cli.credited,
      },
      unverified: [
        "operatorReleaseGates",
        "walletPrompts",
        "wholeProgramProof",
      ],
    };
  } catch {
    return {
      status: "blocked" as const,
      reason: rateLimited ? "RPC_RATE_LIMITED" : reason,
    };
  }
}

if (import.meta.main) {
  const result = await replayDevnet(
    process.argv.slice(2),
    process.env.SOLANA_RPC_URL,
  );
  if (result.status === "blocked") {
    console.error(JSON.stringify(result));
    process.exitCode = 1;
  } else console.log(JSON.stringify(result, null, 2));
}
