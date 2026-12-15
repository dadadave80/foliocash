/** Local packaging only. Bind the private run to both earlier job digests
 * without including any prior executable or recovery inputs in this image. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { pinnedBase, safePath } from "./maintenance-package";
import { samplePins } from "./read-sample";
import { stagePayload } from "./release";
import { rehearsalDockerfile } from "./stage-rehearsal";

const sha = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");
const digest = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .refine((v) => !/^0+$/.test(v));
const job = z.object({
  contextSha256: digest,
  providerIdMatched: z.literal(true),
  dockerfileBuilt: z.literal(true),
  providerStatus: z.literal("SUCCESS"),
  stopped: z.literal(true),
  instance: z.literal("EXITED"),
});

export function verifySampleHistory(args: string[], history: unknown) {
  const { target, bucket, run, archive, bytes } = samplePins(args);
  const { migrationSha256, rehearsalJsSha256, attempts } = z
    .object({
      status: z.literal("verified"),
      sameRun: z.literal(true),
      differentDeploymentIds: z.literal(true),
      migrationSha256: digest,
      rehearsalJsSha256: digest,
      attempts: z.array(z.unknown()).min(2),
    })
    .parse(history);
  const record = z.object({
    installationTargetSha256: z.literal(target),
    bucketTargetSha256: z.literal(bucket),
    archiveSha256: z.literal(archive),
    bytes: z.literal(bytes),
    receiptSha256: digest,
  });
  const [saved, restored] = z
    .tuple([
      job.extend({
        operation: z.literal("save"),
        receipt: record.extend({ status: z.literal("sample_saved") }),
      }),
      job.extend({
        operation: z.literal("verify"),
        expectedReceipt: digest,
        receipt: record.extend({
          status: z.literal("sample_restored"),
          held: z.literal(true),
          empty: z.literal(true),
        }),
      }),
    ])
    .parse(attempts.slice(-2));
  if (
    saved.receipt.receiptSha256 !== restored.expectedReceipt ||
    restored.receipt.receiptSha256 !== restored.expectedReceipt
  )
    throw Error("RECEIPT_MISMATCH");
  for (const prior of [saved, restored]) {
    const recipe = rehearsalDockerfile([
      prior.operation,
      target,
      bucket,
      run,
      ...(prior.operation === "verify" ? [prior.expectedReceipt] : []),
    ]);
    // Use the recorded code and migration hashes. Rebuilding today's code
    // would change the historical context even for the right private run.
    if (
      sha(
        JSON.stringify([
          ["001_initial.sql", migrationSha256],
          ["Dockerfile", sha(recipe)],
          ["rehearsal.mjs", rehearsalJsSha256],
        ]),
      ) !== prior.contextSha256
    )
      throw Error("REHEARSAL_CONTEXT_MISMATCH");
  }
}

export function sampleReadPayload(args: string[]) {
  const { target, bucket, archive, bytes } = samplePins(args);
  const root = process.cwd();
  const files = [
    "download-archive.ts",
    "read-sample.ts",
    "volume-environment.ts",
    "volume-target.ts",
  ];
  const recipe = [
    pinnedBase(root),
    "WORKDIR /app",
    "COPY " + files.join(" ") + " ./",
    "ENV NODE_ENV=production",
    "USER bun",
    "ENTRYPOINT " +
      JSON.stringify(["bun", "--no-env-file", "/app/read-sample.ts", ...args]),
    "",
  ].join("\n");
  const payload = new Map([["Dockerfile", Buffer.from(recipe)]]);
  for (const name of files)
    payload.set(name, readFileSync(safePath(root, "tools/operations/" + name)));
  return {
    payload,
    receipt: {
      status: "staged_locally",
      operation: "sample_read",
      installationTargetSha256: target,
      bucketTargetSha256: bucket,
      archiveSha256: archive,
      archiveBytes: bytes,
      contextSha256: sha(
        JSON.stringify([...payload].map(([name, b]) => [name, sha(b)])),
      ),
      bytes: [...payload.values()].reduce((n, b) => n + b.length, 0),
      files: [...payload.keys()],
      deploymentAuthorized: false,
    } as const,
  };
}
if (import.meta.main) {
  try {
    const [flag, dir, ...args] = process.argv.slice(2);
    if (flag !== "--stage" || !dir) throw Error();
    const evidence = safePath(process.cwd(), "artifacts/hosting-gate.json");
    verifySampleHistory(
      args,
      JSON.parse(readFileSync(evidence, "utf8")).privateRecovery,
    );
    const { payload, receipt } = sampleReadPayload(args);
    stagePayload(dir, payload);
    console.log(JSON.stringify(receipt));
  } catch {
    console.error(
      "Sample staging unconfirmed. Verify the prior synthetic receipt, approved targets and empty private directory.",
    );
    process.exitCode = 1;
  }
}
