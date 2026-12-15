/** Initial Loader V3 deployment only. A preview never opens a signer or journal.
 * A live run uses the exact same instructions, one finalized step at a time. */
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Keypair } from "@solana/web3.js";
import {
  AddressSchema,
  HashSchema,
  PositiveU64Schema,
  SignatureSchema,
  distinct,
  type AccountRead,
} from "@foliocash/contracts";
import { DevnetRpc } from "@foliocash/sdk";
import { nativeBalance } from "../apps/worker/src/chain";
import {
  checkOperatorPins,
  InputSchema,
  identities,
  type LaunchInput,
} from "./bootstrap/input";
import { feeFor, programRent, rent } from "./bootstrap/funding";
import { BootstrapJournal, Operator, operatorKey } from "./bootstrap/journal";
import { checkBuild, verifyExecutable } from "./bootstrap/registry";
import {
  barrier,
  readWriteArchives,
  recoverExpiredWrite,
  recoverySnapshot,
  recoveryWitness,
  verifyWriteArchives,
} from "./bootstrap/upload-recovery";
import {
  auditUpload,
  checkSchedule,
  uploadVerifier,
} from "./bootstrap/upload-history";
import {
  uploadSteps,
  uploadMessage,
  verifyBuffer,
  programDataAddress,
  uploadBudget,
  type UploadStep,
  type UploadRoles,
  type UploadRent,
} from "./bootstrap/loader";

export function deploymentArgs(args: string[]) {
  const argv = args[0] === "--" ? args.slice(1) : args;
  if (argv.length === 1 && argv[0] === "--dry-run")
    return { mode: "preview" as const };
  if (
    argv[0] === "--recover-write" &&
    argv.length === 6 &&
    argv[2] === "--sha256" &&
    argv[4] === "--max-lamports"
  ) {
    return {
      mode: "resume" as const,
      expiredSignature: SignatureSchema.parse(argv[1]),
      hash: HashSchema.parse(argv[3]),
      max: BigInt(PositiveU64Schema.parse(argv[5])),
    };
  }
  if (
    argv.length !== 5 ||
    !["--apply", "--resume", "--audit"].includes(argv[0]) ||
    argv[1] !== "--sha256" ||
    argv[3] !== "--max-lamports"
  )
    throw Error("Invalid deployment parameters");
  return {
    mode:
      argv[0] === "--apply"
        ? ("initial" as const)
        : argv[0] === "--audit"
          ? ("audit" as const)
          : ("resume" as const),
    hash: HashSchema.parse(argv[2]),
    max: BigInt(PositiveU64Schema.parse(argv[4])),
  };
}

export function deploymentRoles(
  x: LaunchInput,
  address: string | undefined,
): UploadRoles {
  const buffer = AddressSchema.parse(address);
  if (
    !distinct([
      buffer,
      x.programAddress,
      x.bootstrapAuthority,
      x.upgradeAuthority,
      x.planner,
      x.relayer,
      x.liquidityAuthority,
      x.testReserveOwner,
      x.grantTreasury,
      x.mintAuthority,
    ])
  )
    throw Error("Dedicated buffer required");
  return { buffer, program: x.programAddress, authority: x.upgradeAuthority };
}

export async function quoteUpload(
  rpc: DevnetRpc,
  roles: UploadRoles,
  bytes: Uint8Array,
) {
  const estimate = await programRent(rpc, bytes.length);
  const [program, retained] = await Promise.all([rent(rpc, 36), rent(rpc, 0)]);
  const amounts = {
    program: String(program),
    buffer: estimate.temporaryBufferRent,
  };
  const steps = uploadSteps(roles, bytes, amounts);
  const { blockhash, contextSlot } = await rpc.getLatestBlockhash();
  const quotedFees: bigint[] = [];
  let fees = 0n,
    signatures = 0,
    largest = 0;
  for (let start = 0; start < steps.length; start += 4) {
    const quotes = await Promise.all(
      steps.slice(start, start + 4).map(async (step) => {
        const tx = uploadMessage(step, roles, blockhash);
        largest = Math.max(largest, tx.serialize().length);
        signatures += tx.message.header.numRequiredSignatures;
        return feeFor(rpc, tx.message.serialize());
      }),
    );
    quotedFees.push(...quotes);
    for (const fee of quotes) fees += fee;
  }
  // Ignore any buffer refund when reserving. The prior balance is required
  // independently of refunds and the payer must retain its rent.
  const gross = BigInt(estimate.conservativeWorkingBalanceBeforeFees) + fees;
  return {
    steps,
    amounts,
    quotedFees,
    summary: {
      ...estimate,
      contextSlot,
      transactions: steps.length,
      writes: steps.length - 2,
      signatures,
      largestTransactionBytes: largest,
      quotedFeesLamports: String(fees),
      grossLimitRequired: String(gross),
      retainedLamports: String(retained),
      requiredWorkingLamports: String(gross + retained),
    },
  };
}

async function openingBank(
  rpc: DevnetRpc,
  roles: UploadRoles,
  registry: string,
  minContextSlot?: string,
) {
  await rpc.assertDevnet();
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(
    [
      roles.program,
      programDataAddress(roles.program).toBase58(),
      registry,
      roles.buffer,
      roles.authority,
    ],
    { commitment: "finalized", minContextSlot },
  );
  return {
    contextSlot,
    unused: accounts.slice(0, 3).every((a) => a === null),
    buffer: accounts[3],
    payerLamports: nativeBalance(accounts[4], roles.authority),
  };
}

export function checkUploadStep(
  bank: { unused: boolean; buffer: AccountRead | null },
  step: UploadStep,
  roles: UploadRoles,
  amounts: UploadRent,
  bytes: Uint8Array,
) {
  if (!bank.unused) throw Error("Deployment identity already in use");
  if (step.name === "initialize") {
    if (bank.buffer !== null) throw Error("Deployment buffer already in use");
  } else verifyBuffer(bank.buffer, roles, amounts, bytes, step.prefix);
}

/** The same signed journal and per-step guards back the operator and
 * isolated validator harness. Callers must check activation independently. */
export async function performUpload({
  rpc,
  roles,
  bytes,
  registryAddress,
  journal,
  quote,
  payer,
  buffer,
  program,
  mode,
  recovery,
}: {
  rpc: DevnetRpc;
  roles: UploadRoles;
  bytes: Uint8Array;
  registryAddress: string;
  journal: BootstrapJournal;
  quote: Awaited<ReturnType<typeof quoteUpload>>;
  payer: Keypair;
  buffer: Keypair;
  program: Keypair;
  mode: "initial" | "resume";
  recovery?: { expectedSignature: string; witness: DevnetRpc };
}) {
  const { amounts, quotedFees, summary } = quote;
  const steps = uploadSteps(roles, bytes, amounts);
  if (
    payer.publicKey.toBase58() !== roles.authority ||
    buffer.publicKey.toBase58() !== roles.buffer ||
    program.publicKey.toBase58() !== roles.program ||
    quotedFees.length !== steps.length ||
    BigInt(summary.grossLimitRequired) > journal.max
  )
    throw Error("Upload role or limit mismatch");
  const terms = {
    amounts,
    accountRent: summary.accountRent,
    fees: quotedFees.map(String),
  };
  checkSchedule(journal, terms, mode === "initial");
  const verify = uploadVerifier(roles, bytes, steps, terms);
  journal.checkSequence(steps.map((s) => s.name));
  if (mode === "resume" && !journal.get(steps[0].name))
    throw Error("No deployment signature to resume");
  const snapshot = recoverySnapshot(journal);
  const checkedArchives = snapshot.archives.slice();
  const pending = snapshot.rows.at(-1);
  if (
    recovery &&
    (mode !== "resume" ||
      !pending ||
      pending.signature !== recovery.expectedSignature ||
      pending.state !== "submitted" ||
      !pending.name.startsWith("write-"))
  )
    throw Error("Recovery requires the exact submitted write");
  await verifyWriteArchives(
    rpc,
    snapshot.archives,
    snapshot.rows,
    roles,
    steps,
  );
  let previousBalance: string | undefined;
  let last: { signature: string; slot: string } | undefined;
  for (const [i, step] of steps.entries()) {
    // A restart reconciles each existing signed message byte for byte.
    // Only explicit recovery can retire an expired write. It must prove
    // absence on both readers and retain the first signature and its bytes.
    let floor = last?.slot;
    let existingSignature = snapshot.rows[i]?.signature;
    const checkIdentity = () => {
      if (
        !isDeepStrictEqual(readWriteArchives(journal), checkedArchives) ||
        (existingSignature !== undefined &&
          journal.get(step.name)?.signature !== existingSignature)
      )
        throw Error("Deployment identity changed during reconciliation");
    };
    for (const a of snapshot.archives.filter((a) => a.name === step.name)) {
      if (previousBalance !== a.configured.payerLamports)
        throw Error("Conflicting write archive");
      if (BigInt(barrier(a)) > BigInt(floor ?? "0")) floor = barrier(a);
    }
    const guard = async (
      debit: bigint,
      message: Uint8Array,
      minSlot = floor,
    ) => {
      const current = await openingBank(rpc, roles, registryAddress, minSlot);
      checkUploadStep(current, step, roles, amounts, bytes);
      const fee = await feeFor(rpc, message);
      checkIdentity();
      const rentDelta =
        step.name === "initialize"
          ? BigInt(amounts.buffer)
          : step.name === "deploy"
            ? BigInt(summary.accountRent) - BigInt(amounts.buffer)
            : 0n;
      if (
        fee !== quotedFees[i] ||
        debit !== fee + rentDelta ||
        (previousBalance !== undefined &&
          current.payerLamports !== previousBalance) ||
        BigInt(current.payerLamports) <
          debit + BigInt(summary.retainedLamports) ||
        (i === 0 &&
          BigInt(current.payerLamports) <
            BigInt(summary.requiredWorkingLamports))
      )
        throw Error("Deployment debit or working balance changed");
    };
    const op = new Operator(
      rpc,
      journal,
      payer,
      async (row, raw) => {
        checkIdentity();
        const check = await verify(
          i,
          row,
          BigInt(floor ?? "0"),
          previousBalance,
        );
        previousBalance = (await check(raw)).payerAfter;
      },
      true,
    );
    if (recovery && step.name === pending?.name) {
      if (!previousBalance || !last) throw Error("Missing prior receipt");
      await verify(i, pending, BigInt(last.slot), previousBalance);
      const archived = await recoverExpiredWrite(
        {
          ...recovery,
          operator: op,
          roles,
          steps,
          rent: amounts,
          elf: bytes,
          previousBalance,
          registryAddress,
          guard,
        },
        snapshot,
      );
      floor = barrier(archived);
      checkedArchives.push(archived);
      existingSignature = archived.replacement;
    }
    checkIdentity();
    last = await op.perform(
      step.name,
      { ...uploadBudget, instructions: step.instructions },
      step.extra === "buffer"
        ? [buffer]
        : step.extra === "program"
          ? [program]
          : [],
      guard,
    );
  }
  return last;
}

export async function deployProgram(
  env: Record<string, string | undefined>,
  args: ReturnType<typeof deploymentArgs>,
) {
  const x = InputSchema.parse(
    await Bun.file(
      env.FOLIOCASH_BOOTSTRAP_INPUT_PATH ?? "config/launch-input.json",
    ).json(),
  );
  checkOperatorPins(x, env);
  const { registry } = await identities(x);
  const roles = deploymentRoles(x, env.FOLIOCASH_BUFFER_ADDRESS);
  const bytes = await Bun.file("target/deploy/foliocash.so").bytes();
  checkBuild(x, bytes, await Bun.file("target/deploy/build.json").json());
  const path = ".local/deploy-" + roles.program + ".sqlite";
  const preview = args.mode === "preview";
  if (
    !preview &&
    (args.hash !== x.programSha256 ||
      existsSync(path) !== (args.mode !== "initial"))
  )
    throw Error("Deployment hash or journal state mismatch");
  const rpc = new DevnetRpc(env.SOLANA_RPC_URL ?? "");
  const original = {
    network: "devnet",
    genesisHash: x.genesisHash,
    roles,
    programSha256: x.programSha256,
    registry: registry.address,
  };
  const identity = { ...original, version: 1 };
  async function audit(max: bigint) {
    const history = await auditUpload(rpc, path, identity, max, roles, bytes);
    if (history.status !== "finalized") return history;
    const executable = await verifyExecutable(rpc, x, bytes);
    if (
      executable.slot !== history.activation.slot ||
      (await rpc.getAccount(roles.buffer, {
        commitment: "finalized",
        minContextSlot: history.activation.slot,
      }))
    )
      throw Error("Final deployment readback failed");
    return { ...history, executable };
  }
  if (args.mode === "audit") {
    return {
      mode: "audit" as const,
      ...original,
      history: await audit(args.max),
      observedAt: new Date().toISOString(),
      signed: false,
      submitted: false,
    };
  }
  const quote = await quoteUpload(rpc, roles, bytes);
  const { summary } = quote;
  const bank = await openingBank(rpc, roles, registry.address);
  const unused = bank.unused && bank.buffer === null;
  const funded =
    BigInt(bank.payerLamports) >= BigInt(summary.requiredWorkingLamports);
  if (preview)
    return {
      mode: "dry-run" as const,
      ...original,
      observedAt: new Date().toISOString(),
      finalizedSlot: bank.contextSlot,
      estimate: summary,
      payerLamports: bank.payerLamports,
      unused,
      funded,
      journalPresent: existsSync(path),
      signed: false,
      submitted: false,
      approvalRequired: true,
    };
  if (
    BigInt(summary.grossLimitRequired) > args.max ||
    (args.mode === "initial" && (!unused || !funded))
  )
    throw Error("Opening balance or approved deployment limit insufficient");
  const [payer, buffer, program] = await Promise.all([
    operatorKey(env.UPGRADE_KEYPAIR ?? "", roles.authority),
    operatorKey(env.BUFFER_KEYPAIR ?? "", roles.buffer),
    operatorKey(env.PROGRAM_KEYPAIR ?? "", roles.program),
  ]);
  const journal = new BootstrapJournal(path, identity, args.max, args.mode);
  try {
    const last = await performUpload({
      rpc,
      roles,
      bytes,
      registryAddress: registry.address,
      journal,
      quote,
      payer,
      buffer,
      program,
      mode: args.mode,
      recovery: args.expiredSignature
        ? {
            expectedSignature: args.expiredSignature,
            witness: recoveryWitness(env.SOLANA_RPC_URL ?? ""),
          }
        : undefined,
    });
    const result = await audit(args.max);
    if (
      !last ||
      result.status !== "finalized" ||
      last.signature !== result.activation.signature
    )
      throw Error("Incomplete deployment history");
    return {
      mode: "deployed" as const,
      ...original,
      executable: result.executable,
      verifiedDebitLamports: result.observedDebitLamports,
      expiredWrites: result.expiredWrites,
      deploySignature: last.signature,
      verifiedAt: new Date().toISOString(),
      limitLamports: String(args.max),
      transactions: journal.summary(),
    };
  } finally {
    journal.close();
  }
}

if (import.meta.main) {
  try {
    const reply = await deployProgram(
      process.env,
      deploymentArgs(process.argv.slice(2)),
    );
    console.log(JSON.stringify(reply, null, 2));
    if (reply.mode === "audit" && reply.history.status !== "finalized")
      process.exitCode = 1;
  } catch {
    console.error(
      "Program deployment stopped. Use --dry-run first. Verify the release digest, independent pins, unused addresses, balances, cap and original journal. Reconcile existing signatures before any authorized --resume.",
    );
    process.exitCode = 1;
  }
}
