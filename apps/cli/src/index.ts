import { SignatureSchema } from "@foliocash/contracts";
import { DevnetRpc, SdkError } from "@foliocash/sdk";
import { cancel } from "./cancel";
import { prepare, create, readIntent } from "./create";
import {
  check,
  CliError,
  exactAddress,
  options,
  signer,
  env,
  type Context,
} from "./common";
import { execute, prepareDemoExecution, staleProbe } from "./execute";
import { Journal } from "./journal";
import { recover } from "./recover";
import { status } from "./status";
import { reconcile, type Result } from "./transaction";

const help = `FolioCash independent client · Solana devnet only
Run bun run cli -- COMMAND --network devnet [options]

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

function resolved(result: Result) {
  return result.stage === "confirmed" || result.stage === "finalized";
}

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
  const pricing = await prepareDemoExecution(ctx);
  const activated = await create(ctx, intent, pricing.validateFunding),
    results = [activated];
  if (!resolved(activated)) return results;
  ctx.report?.(activated);
  const address = activated.mandate;
  const trade = await pricing.execute(address);
  results.push(trade);
  ctx.report?.(trade);
  if (!resolved(trade)) return results;
  if (ctx.args["submit-stale-probe"]) {
    const replay = await staleProbe(
      ctx,
      SignatureSchema.parse(trade.signature),
    );
    results.push(replay);
    ctx.report?.(replay);
    if (!expectedFailure(replay)) return results;
  }
  const after = await status(ctx, address);
  if (after.mandate.accounting.lifecycle === "active") {
    const cancelled = await cancel(ctx, address);
    results.push(cancelled);
    ctx.report?.(cancelled);
    if (!resolved(cancelled)) return results;
  }
  results.push(...(await recover(ctx, address, "all")));
  return results;
}

export async function run(ctx: Context) {
  const { args } = ctx;
  if (args.command === "pending") {
    check(ctx.journal, "CLI journal unavailable.");
    return ctx.journal.pending();
  }
  await ctx.rpc.assertDevnet();
  switch (args.command) {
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

function expectedFailure(row: Result) {
  return (
    row.action === "stale-probe" &&
    row.stage === "failed" &&
    row.evidence &&
    typeof row.evidence === "object" &&
    "expectedRejection" in row.evidence &&
    row.evidence.expectedRejection === "StaleSequence"
  );
}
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
