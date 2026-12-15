/** Workstation only. Build the two single-use images with no install step,
 * operator profile, account identity, application launcher or signer. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { stagePayload } from "./release";

const sha = (b: Buffer | string) =>
  createHash("sha256").update(b).digest("hex");
const pin = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .refine((s) => !/^0+$/.test(s));
const required = new Set([
  "tools/operations/rehearse-storage.ts",
  "tools/operations/download-archive.ts",
  "tools/operations/volume-target.ts",
  "tools/operations/volume-environment.ts",
  "tools/operations/backup.ts",
  "apps/worker/src/db.ts",
  ...[
    "budget",
    "domain",
    "errors",
    "index",
    "progress",
    "sdk-contract",
    "service",
    "wire",
  ].map((n) => "packages/contracts/src/" + n + ".ts"),
]);

function safePath(root: string, name: string) {
  let current = root;
  for (const part of name.split("/")) {
    if (!part || part === ".." || part === ".") throw Error("UNEXPECTED_PATH");
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw Error("REDIRECTED_PATH");
  }
  if (!lstatSync(current).isFile()) throw Error("NOT_FILE");
  return current;
}

export async function rehearsalPayload(args: string[]) {
  const [operation, target, bucket, run, expectedReceipt] = z
    .union([
      z.tuple([z.literal("save"), pin, pin, pin]),
      z.tuple([z.literal("verify"), pin, pin, pin, pin]),
    ])
    .parse(args);
  if (new Set([target, bucket, run]).size !== 3) throw Error("PINS_REQUIRED");
  const root = process.cwd();
  const from = readFileSync(safePath(root, "Dockerfile.worker"), "utf8").split(
    "\n",
    1,
  )[0];
  if (!/^FROM oven\/bun:\d+\.\d+\.\d+-slim@sha256:[a-f0-9]{64}$/.test(from))
    throw Error("PINNED_BASE_REQUIRED");
  const migration = readFileSync(
    safePath(root, "apps/worker/migrations/001_initial.sql"),
  );
  const b = await Bun.build({
    entrypoints: [safePath(root, "tools/operations/rehearse-storage.ts")],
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
      !/^node_modules\/(?:@scure\/base|zod)\/[\w./-]+\.js$/.test(name)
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
    /\b(?:sendTransaction|signTransaction|SOLANA_RPC_URL|PRIVY_APP_SECRET|RAILWAY_TOKEN|FOLIOCASH_BACKUP_KEY_B64|PLANNER_KEYPAIR_PATH|WORKER_SHARED_SECRET|journal\.sqlite)\b/.test(
      code,
    ) ||
    code.length > 1048576
  )
    throw Error("UNEXPECTED_PACKAGE");
  const recipe = [
    from,
    "WORKDIR /app/tools/operations",
    "COPY rehearsal.mjs ./",
    "COPY 001_initial.sql ../migrations/",
    "ENV NODE_ENV=production",
    "USER bun",
    "ENTRYPOINT " +
      JSON.stringify([
        "bun",
        "--no-env-file",
        "/app/tools/operations/rehearsal.mjs",
        operation,
        target,
        bucket,
        run,
        ...(expectedReceipt ? [expectedReceipt] : []),
      ]),
    "",
  ].join("\n");
  const payload = new Map([
    ["001_initial.sql", migration],
    ["Dockerfile", Buffer.from(recipe)],
    ["rehearsal.mjs", Buffer.from(code)],
  ]);
  return {
    payload,
    receipt: {
      status: "staged_locally" as const,
      operation,
      installationTargetSha256: target,
      bucketTargetSha256: bucket,
      run,
      expectedReceipt,
      contextSha256: sha(
        JSON.stringify([...payload].map(([path, bytes]) => [path, sha(bytes)])),
      ),
      bytes: [...payload.values()].reduce((total, b) => total + b.length, 0),
      files: [...payload.keys()],
      deploymentAuthorized: false,
    },
  };
}
if (import.meta.main) {
  try {
    const [flag, dir, ...rest] = process.argv.slice(2);
    if (flag !== "--stage" || !dir) throw Error();
    const { payload, receipt } = await rehearsalPayload(rest);
    stagePayload(dir, payload);
    console.log(JSON.stringify(receipt));
  } catch {
    console.error(
      "Rehearsal staging unconfirmed. Check the isolated inputs, operation, target digests, run identifier and empty private directory.",
    );
    process.exitCode = 1;
  }
}
