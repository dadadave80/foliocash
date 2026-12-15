import { parseArgs } from "node:util";
import { stat } from "node:fs/promises";
import { Keypair, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  AddressSchema,
  DevnetConfigSchema,
  U64Schema,
  type MandateView,
  type RegistryView,
  type SourceIndex,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  readMandate,
  readRegistry,
  verifyMandate,
  verifyDeployment,
  deriveAta,
  validateTokenAccount,
} from "@foliocash/sdk";
import type { Journal } from "./journal";

export class CliError extends Error {}
export function check(test: unknown, message: string): asserts test {
  if (!test) throw new CliError(message);
}

export const commands = [
  "quote",
  "prepare",
  "create",
  "status",
  "execute",
  "stale-probe",
  "cancel",
  "recover",
  "reconcile",
  "pending",
  "demo",
] as const;
export type Command = (typeof commands)[number];
export function options(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    allowPositionals: true,
    strict: true,
    options: {
      network: { type: "string" },
      program: { type: "string" },
      owner: { type: "string" },
      planner: { type: "string" },
      recipient: { type: "string" },
      "fee-payer": { type: "string" },
      terms: { type: "string" },
      intent: { type: "string" },
      mandate: { type: "string" },
      signature: { type: "string" },
      source: { type: "string" },
      "close-empty": { type: "boolean" },
      apply: { type: "boolean" },
      "budget-lamports": { type: "string" },
      "submit-stale-probe": { type: "boolean" },
      "partial-prefix": { type: "boolean" },
      rebroadcast: { type: "boolean" },
    },
  });
  const command = positionals[0] as Command;
  check(
    positionals.length === 1 && commands.includes(command),
    "Use a valid FolioCash command. See --help.",
  );
  check(
    values.network === "devnet",
    "Pass --network devnet explicitly. Other networks are unsupported.",
  );
  const allowed: Record<Command, string[]> = {
    quote: ["owner", "terms"],
    prepare: ["owner", "planner", "recipient", "terms"],
    create: ["intent"],
    status: ["mandate", "program"],
    execute: ["mandate", "fee-payer", "partial-prefix"],
    "stale-probe": ["signature", "fee-payer", "submit-stale-probe"],
    cancel: ["mandate", "program"],
    recover: ["mandate", "program", "source", "close-empty"],
    reconcile: ["signature", "rebroadcast", "submit-stale-probe"],
    pending: [],
    demo: ["intent", "fee-payer", "submit-stale-probe", "close-empty"],
  };
  const write =
    command !== "pending" &&
    command !== "prepare" &&
    command !== "quote" &&
    command !== "status" &&
    (command !== "reconcile" || values.rebroadcast);
  const names = new Set([
    "network",
    ...allowed[command],
    ...(write ? ["apply", "budget-lamports"] : []),
  ]);
  check(
    Object.keys(values).every((k) => names.has(k)),
    "Unsupported options for this command.",
  );
  check(!values.rebroadcast || values.apply, "--rebroadcast requires --apply.");
  if (values.apply) {
    check(
      values["budget-lamports"] &&
        U64Schema.safeParse(values["budget-lamports"]).success &&
        values["budget-lamports"] !== "0",
      "Set a positive --budget-lamports limit before signing.",
    );
    check(
      command !== "stale-probe" || values["submit-stale-probe"],
      "Expected failure costs a devnet fee. Add --submit-stale-probe explicitly.",
    );
  }
  return { command, ...values };
}
export type Options = ReturnType<typeof options>;
export type CliRpc = Pick<
  DevnetRpc,
  | "assertDevnet"
  | "getAccount"
  | "getMultipleAccounts"
  | "getLatestBlockhash"
  | "getSignatureStatus"
  | "request"
  | "simulate"
  | "send"
  | "sendStaleSequenceProbe"
>;
export type Context = {
  args: Options;
  rpc: CliRpc;
  journal?: Journal;
  demoLimits?: { networkFee: bigint; ataRent: bigint; walletRent: bigint };
  remaining: bigint;
  readKey?: (name: KeyRole) => Promise<Keypair>;
  pollLimit?: number;
  report?: (result: unknown) => void;
};
const keyNames = {
  owner: "OWNER_KEYPAIR_PATH",
  planner: "CLI_PLANNER_KEYPAIR_PATH",
  payer: "CLI_RELAYER_KEYPAIR_PATH",
} as const;
export type KeyRole = keyof typeof keyNames;
export function env(name: string): string {
  const value = process.env[name];
  check(
    value && value.trim().length > 0,
    "Set " + name + " in the local CLI environment.",
  );
  return value;
}
export async function readKey(role: KeyRole): Promise<Keypair> {
  const name = keyNames[role],
    path = env(name);
  try {
    const file = await stat(path);
    check(
      file.isFile() && (file.mode & 0o077) === 0,
      "Require an owner-only signer file",
    );
    const json: unknown = await Bun.file(path).json();
    check(
      Array.isArray(json) &&
        json.length === 64 &&
        json.every((n) => Number.isInteger(n) && n >= 0 && n <= 255),
      "Expected a 64-byte keypair",
    );
    return Keypair.fromSecretKey(Uint8Array.from(json));
  } catch {
    throw new CliError(
      "Check the keypair format and owner-only permissions for " + name + ".",
    );
  }
}
export async function signer(ctx: Context, role: KeyRole, expected?: string) {
  const pair = await (ctx.readKey ?? readKey)(role);
  if (expected)
    check(
      pair.publicKey.toBase58() === expected,
      "Configured " + role + " does not match the required signer.",
    );
  return pair;
}
export async function jsonFile(
  path: string | undefined,
  description: string,
): Promise<unknown> {
  check(path, "Provide " + description + ".");
  try {
    return await Bun.file(path).json();
  } catch {
    throw new CliError("Could not read " + description + ".");
  }
}
async function config() {
  return DevnetConfigSchema.parse(
    await jsonFile(
      env("FOLIOCASH_REGISTRY_PATH"),
      "the public deployment manifest",
    ),
  );
}
export async function loadDeployment(ctx: Context) {
  const deployment = await config();
  return {
    registry: await verifyDeployment(ctx.rpc, deployment),
    appPlanner: deployment.planner,
  };
}
export async function loadRegistry(ctx: Context) {
  return (await loadDeployment(ctx)).registry;
}
export async function mandateAt(
  ctx: Context,
  address: string,
  minContextSlot?: string,
): Promise<MandateView> {
  const expected =
    ctx.args.program === undefined
      ? (await config()).registry.programAddress
      : AddressSchema.parse(ctx.args.program);
  const m = await readMandate(ctx.rpc, AddressSchema.parse(address), {
    commitment: "confirmed",
    minContextSlot,
  });
  check(
    m && m.programAddress === expected,
    "No matching mandate at the trusted program.",
  );
  return m;
}
export async function registryFor(
  ctx: Context,
  m: MandateView,
): Promise<RegistryView> {
  const r = await readRegistry(ctx.rpc, m.registryAddress);
  check(r, "Missing mandate registry.");
  verifyMandate(m, r);
  return r;
}
export async function chainClock(rpc: CliRpc, minContextSlot?: string) {
  const a = await rpc.getAccount(SYSVAR_CLOCK_PUBKEY.toBase58(), {
    commitment: "confirmed",
    minContextSlot,
  });
  check(
    a &&
      a.address === SYSVAR_CLOCK_PUBKEY.toBase58() &&
      a.owner === "Sysvar1111111111111111111111111111111111111" &&
      !a.executable &&
      a.data.length === 40,
    "Invalid chain Clock.",
  );
  const v = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
  check(
    v.getBigUint64(0, true).toString() === a.contextSlot &&
      (minContextSlot === undefined ||
        BigInt(a.contextSlot) >= BigInt(minContextSlot)),
    "Clock slot mismatch.",
  );
  return { slot: a.contextSlot, unix: v.getBigInt64(32, true) };
}
export async function vaultBalance(
  rpc: CliRpc,
  r: RegistryView,
  m: MandateView,
  i: SourceIndex,
  minContextSlot?: string,
) {
  const mint = r.sources[i].mint,
    address = deriveAta(m.address, mint);
  const a = await rpc.getAccount(address, {
    commitment: "confirmed",
    minContextSlot,
  });
  return a === null
    ? null
    : validateTokenAccount(a, { address, mint, authority: m.address }).amount;
}
export function exactAddress(x: string | undefined, flag: string) {
  check(
    AddressSchema.safeParse(x).success,
    "Provide a valid --" + flag + " address.",
  );
  return x!;
}
