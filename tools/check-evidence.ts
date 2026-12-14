import { isDeepStrictEqual } from "node:util";
import { ensure, inventory, json } from "./evidence/files";
import { validatePackage } from "./evidence/report";
import { verifyLive } from "./evidence/live";

export function localOnly(argv: string[]) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (!args.length) return false;
  ensure(args.length === 1 && args[0] === "--local", "INVALID_ARGUMENTS");
  return true;
}
export function verifyIndex(record: unknown, expected: unknown) {
  ensure(isDeepStrictEqual(record, expected), "EVIDENCE_INDEX_MISMATCH");
}
export async function checkEvidence(args: string[]) {
  const local = localOnly(args);
  const { source, release, live, blocked } = await validatePackage();
  const index = { ...inventory(live), source };
  verifyIndex(json("artifacts/evidence-index.json"), index);
  if (!local && live) await verifyLive(release);
  const status = local
    ? "local_verified"
    : live
      ? "ready_for_human_review"
      : "blocked";
  return {
    status,
    sourceCommit: release.sourceCommit,
    sourceFiles: source.files,
    indexedFiles: index.entries.length,
    proof: release.proof.label,
    theorems: release.proof.theorems,
    liveReadback: !local && live ? "verified" : "not_checked",
    blocked,
    publication: "not_authorized",
  };
}
if (import.meta.main) {
  try {
    const result = await checkEvidence(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "blocked") process.exitCode = 1;
  } catch (error) {
    // No provider exceptions, JSON payloads, addresses or local operator paths.
    const code =
      error instanceof Error && /^[A-Z_]{4,60}$/.test(error.message)
        ? error.message
        : "INVALID_OR_UNAVAILABLE_EVIDENCE";
    console.error(JSON.stringify({ status: "blocked", reason: code }));
    process.exitCode = 1;
  }
}
