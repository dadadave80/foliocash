/** Build workstation-only maintenance images without inlining an operator environment.
 * Reject new local dependencies and packaging drift until explicitly reviewed. */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const contracts = [
  "budget",
  "domain",
  "errors",
  "index",
  "progress",
  "sdk-contract",
  "service",
  "wire",
].map((n) => "packages/contracts/src/" + n + ".ts");

export function safePath(root: string, name: string) {
  let current = root;
  for (const part of name.split("/")) {
    if (!part || part === ".." || part === ".") throw Error("UNEXPECTED_PATH");
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw Error("REDIRECTED_PATH");
  }
  if (!lstatSync(current).isFile()) throw Error("NOT_FILE");
  return current;
}

export function pinnedBase(root: string) {
  const from = readFileSync(safePath(root, "Dockerfile.worker"), "utf8").split(
    "\n",
    1,
  )[0];
  if (!/^FROM oven\/bun:\d+\.\d+\.\d+-slim@sha256:[a-f0-9]{64}$/.test(from))
    throw Error("PINNED_BASE_REQUIRED");
  return from;
}

export async function maintenanceCode(
  root: string,
  entry: string,
  required: Set<string>,
  provider = false,
) {
  const b = await Bun.build({
    entrypoints: [safePath(root, entry)],
    target: "bun",
    format: "esm",
    packages: "bundle",
    env: "disable",
    sourcemap: "none",
    metafile: true,
  });
  if (!b.success || b.outputs.length !== 1 || !b.metafile)
    throw Error("PACKAGE_FAILED");
  const inputs = new Set(Object.keys(b.metafile.inputs));
  for (const name of inputs) {
    if (
      !required.has(name) &&
      !/^node_modules\/(?:@scure\/base|zod)\/[\w./-]+\.js$/.test(name) &&
      !(
        provider &&
        /^node_modules\/(?:lossless-json\/lib\/esm\/[\w-]+|@noble\/hashes\/(?:sha2|utils|_md|_u64))\.js$/.test(
          name,
        )
      )
    )
      throw Error("UNEXPECTED_INPUT");
    safePath(root, name);
  }
  if ([...required].some((name) => !inputs.has(name)))
    throw Error("INCOMPLETE_PACKAGE");
  const code = await b.outputs[0].text();
  if (
    code.includes(root) ||
    code.includes("/Users/") ||
    /\b(?:sendTransaction|signTransaction|PRIVY_APP_SECRET|RAILWAY_TOKEN|FOLIOCASH_BACKUP_KEY_B64|PLANNER_KEYPAIR_PATH|WORKER_SHARED_SECRET|journal\.sqlite)\b/.test(
      code,
    ) ||
    (!provider && code.includes("SOLANA_RPC_URL")) ||
    Buffer.byteLength(code) > 1048576
  )
    throw Error("UNEXPECTED_PACKAGE");
  return code;
}
