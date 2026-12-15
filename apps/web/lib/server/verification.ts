import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { manifestHash, readLaunch } from "@foliocash/service-auth";

// The historical report is scoped to a reviewed set of Rust + generated + Lean
// file hashes, elaborated statements, transitive axioms, ordered checks,
// correspondence, assumptions and exclusions.
// A later CI rerun may change the timestamp, source revision and elapsed times.
const reviewed =
  "5772b072ccdf3ef6f8ffdb66e99f51fdbb71e646bc0166890d445cca8c9b3bfb";
const label = "Lean-checked properties of the translated Rust accounting core.";
const reportSchema = z.object({
  status: z.literal("verified"),
  route: z.literal("translated_core"),
  label: z.literal(label),
  workingProofChanges: z.literal(false),
  checkedAt: z.iso.datetime({ offset: true }),
  sourceCommit: z.string().regex(/^[0-9a-f]{40}$/),
  hashes: z.record(z.string(), z.string()),
  reviewed: z.record(z.string(), z.string()),
  checkedTypes: z.string(),
  theorems: z.record(z.string(), z.unknown()),
  checks: z.array(z.object({ name: z.string() })),
  correspondence: z.record(z.string(), z.unknown()),
  assumptions: z.array(z.string()),
  exclusions: z.array(z.string()),
});

export function proofSummary(report: unknown) {
  const parsed = reportSchema.safeParse(report);
  if (parsed.success) {
    const r = parsed.data;
    if (
      manifestHash([
        r.hashes,
        r.reviewed,
        r.checkedTypes,
        r.theorems,
        r.checks.map((c) => c.name),
        r.correspondence,
        r.assumptions,
        r.exclusions,
      ]) === reviewed
    ) {
      return {
        label,
        checkedAt: r.checkedAt,
        sourceCommit: r.sourceCommit,
        theoremCount: Object.keys(r.theorems).length,
      };
    }
  }
  return {
    label: "Verification in progress.",
    checkedAt: null,
    sourceCommit: null,
    theoremCount: 0,
  };
}

export async function verification(
  env: Record<string, string | undefined>,
  root = resolve(process.cwd(), "../.."),
) {
  const [proof, upgradeAuthority] = await Promise.all([
    readFile(resolve(root, "artifacts/proof-status.json"), "utf8")
      .then((raw) => proofSummary(JSON.parse(raw)))
      .catch(() => proofSummary(null)),
    readLaunch(env, root)
      .then((l) => l.budget.upgradeAuthority)
      .catch(() => null),
  ]);
  return { ...proof, upgradeAuthority };
}
