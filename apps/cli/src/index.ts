import { SignatureSchema } from "@foliocash/contracts";
import { finishDemo, expectedFailure, resolved } from "./demo";
import { DevnetRpc, SdkError } from "@foliocash/sdk";
import { cancel } from "./cancel";
import { prepare, create, readIntent } from "./create";
import {
  check,
  CliError,
  exactAddress,
  mandateAt,
  options,
  signer,
  env,
  type Context,
} from "./common";
import {
  execute,
  prepareDemoExecution,
  quoteIntent,
  staleProbe,
} from "./execute";
import { Journal } from "./journal";
import { recover } from "./recover";
import { status } from "./status";
import { reconcile, type Result } from "./transaction";

const help = `FolioCash independent client · Solana devnet only
Run bun run cli -- COMMAND --network devnet [options]

quote        --owner ADDRESS --terms FILE
prepare      --owner ADDRESS --planner ADDRESS [--recipient ADDRESS] --terms FILE
create       --intent FILE
status       --mandate ADDRESS [--program ADDRESS]
execute      --mandate ADDRESS --fee-payer ADDRESS [--partial-prefix]
stale-probe  --signature PREVIOUS_EXECUTION --fee-payer ADDRESS [--submit-stale-probe]
cancel       --mandate ADDRESS [--program ADDRESS]
recover      --mandate ADDRESS [--program ADDRESS] --source 0|1|2|all [--close-empty]
pending
reconcile    --signature SIGNATURE [--rebroadcast] [--submit-stale-probe]
demo         --intent FILE --fee-payer ADDRESS [--submit-stale-probe] [--close-empty]

Commands only read or simulate unless --apply --budget-lamports N is supplied.
The replay probe intentionally fails and can cost a devnet fee.
Use file-based devnet signers. See examples/cli/README.md.`;

// The unsigned demo keeps creation simulation independent of provider access.
async function demo(ctx: Context) {
  const intent = await readIntent(ctx);
  const payer = exactAddress(ctx.args["fee-payer"], "fee-payer");
  check(
    intent.terms.mode === "patient" &&
      new Set([intent.owner, intent.planner, payer]).size === 3,
    "The demo needs a Patient mandate with a separate planner and fee payer.",
  );
  if (!ctx.args.apply) return [await create(ctx, intent)];
  await Promise.all([
    signer(ctx, "owner", intent.owner),
    signer(ctx, "planner", intent.planner),
    signer(ctx, "payer", payer),
  ]);
  const pricing = await prepareDemoExecution(ctx, intent);
  const activated = await create(ctx, intent, pricing.validateFunding);
  const address = activated.mandate;
  // Owner exit needs only the already verified program pin, even if all
  // market settings and both sale signers disappear after funding.
  ctx.args.program = pricing.program;
  const journal = ctx.journal;
  check(journal, "Open the independent CLI journal.");
  return finishDemo(activated, pricing.program, intent.terms.target, {
    sell: (slot) => pricing.execute(address, slot),
    probe: ctx.args["submit-stale-probe"]
      ? (signature) => staleProbe(ctx, signature)
      : undefined,
    finalized: (signature) => journal.get(signature).stage === "finalized",
    pending: () => journal.hasPendingMandate(address),
    active: async (slot) =>
      (await mandateAt(ctx, address, slot)).accounting.lifecycle === "active",
    cancel: (slot) => cancel(ctx, address, slot),
    recover: (slot) => recover(ctx, address, "all", slot),
    report: ctx.report,
  });
}

export async function run(ctx: Context) {
  const { args } = ctx;
  if (args.command === "pending") {
    check(ctx.journal, "CLI journal unavailable.");
    return ctx.journal.pending();
  }
  await ctx.rpc.assertDevnet();
  switch (args.command) {
    case "quote":
      return quoteIntent(ctx);
    case "prepare":
      return prepare(ctx);
    case "create":
      return create(ctx, await readIntent(ctx));
    case "status":
      return status(ctx, exactAddress(args.mandate, "mandate"));
    case "execute":
      return execute(
        ctx,
        exactAddress(args.mandate, "mandate"),
        args["partial-prefix"],
      );
    case "stale-probe":
      return staleProbe(ctx, SignatureSchema.parse(args.signature));
    case "cancel":
      return cancel(ctx, exactAddress(args.mandate, "mandate"));
    case "recover":
      return recover(
        ctx,
        exactAddress(args.mandate, "mandate"),
        args.source ?? "",
      );
    case "reconcile":
      return reconcile(ctx, SignatureSchema.parse(args.signature));
    case "demo":
      return demo(ctx);
  }
}

// Simulations and explicitly proven stale rejections are legitimate outcomes.
function incomplete(value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    !("stage" in value) ||
    !("action" in value)
  )
    return false;
  const result = value as Result;
  return !(
    resolved(result) ||
    result.stage === "skipped" ||
    result.stage === "simulated" ||
    expectedFailure(result)
  );
}

async function main(argv: string[]) {
  if (argv.length === 0 || argv.includes("--help")) {
    console.log(help);
    return;
  }
  const args = options(argv);
  const needsJournal =
    args.apply ||
    args.command === "pending" ||
    args.command === "reconcile" ||
    args.command === "stale-probe";
  const journal = needsJournal
    ? new Journal(process.env.FOLIOCASH_CLI_DB || ".local/cli.sqlite")
    : undefined;
  try {
    if (args.command === "pending") {
      console.log(JSON.stringify(journal!.pending(), null, 2));
      return;
    }
    const rpc = new DevnetRpc(env("SOLANA_RPC_URL"));
    const result = await run({
      args,
      rpc,
      journal,
      remaining: BigInt(args["budget-lamports"] ?? "0"),
      report: (step) => console.error(JSON.stringify(step)),
    });
    console.log(JSON.stringify(result, null, 2));
    if ((Array.isArray(result) ? result : [result]).some(incomplete))
      process.exitCode = 2;
  } finally {
    journal?.close();
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const message =
      error instanceof CliError || error instanceof SdkError
        ? error.message
        : "Invalid command, file, signer, provider response or account. Check --help and the configured devnet identities. Inspect pending before retrying.";
    console.error(message);
    process.exitCode = 1;
  }
}
