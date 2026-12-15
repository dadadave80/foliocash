/** Workstation only. Build the two single-use images with no install step,
 * operator profile, account identity, application launcher or signer. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  contracts,
  safePath,
  pinnedBase,
  maintenanceCode,
} from "./maintenance-package";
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
  ...contracts,
]);

// The original Dockerfile commits to the private run ID. Reproduce exactly
// these bytes when authenticating a later read of the same rehearsal sample.
export function rehearsalDockerfile(args: string[]) {
  const [operation, target, bucket, run, expectedReceipt] = z
    .union([
      z.tuple([z.literal("save"), pin, pin, pin]),
      z.tuple([z.literal("verify"), pin, pin, pin, pin]),
    ])
    .parse(args);
  if (new Set([target, bucket, run]).size !== 3) throw Error("PINS_REQUIRED");
  const recipe = [
    pinnedBase(process.cwd()),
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
  return Buffer.from(recipe);
}

export async function rehearsalPayload(args: string[]) {
  const recipe = rehearsalDockerfile(args);
  const [operation, target, bucket, run, expectedReceipt] = args;
  const root = process.cwd();
  const migration = readFileSync(
    safePath(root, "apps/worker/migrations/001_initial.sql"),
  );
  const code = await maintenanceCode(
    root,
    "tools/operations/rehearse-storage.ts",
    required,
  );
  const payload = new Map([
    ["001_initial.sql", migration],
    ["Dockerfile", recipe],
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
