/** Workstation only. This stage consumes two independently provisioned public
 * launch identities. Only the validated public subset enters the image. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { readLaunch } from "../../packages/service-auth/src/launch";
import {
  contracts,
  maintenanceCode,
  pinnedBase,
  safePath,
} from "./maintenance-package";
import { pin, providerInput } from "./probe-host";
import { stagePayload } from "./release";

const sha = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const entry = "tools/operations/probe-host.ts";
const required = new Set([
  entry,
  "tools/operations/probe-host-rpc.ts",
  "tools/operations/volume-environment.ts",
  "tools/operations/volume-target.ts",
  ...["coingecko", "decimal", "provenance", "access", "reference"].map(
    (n) => "packages/planner/src/data/" + n + ".ts",
  ),
  ...contracts,
]);

export async function providerPayload(
  args: string[],
  env: Record<string, string | undefined>,
) {
  const [target, bucket] = z.tuple([pin, pin]).parse(args);
  if (target === bucket) throw Error("DISTINCT_PINS_REQUIRED");
  const root = process.cwd();
  for (const path of [
    "artifacts/bootstrap-manifest.json",
    "config/devnet.json",
    "config/launch-budget.json",
    "config/benchmarks.json",
  ])
    safePath(root, path);
  const { report, config } = await readLaunch(
    {
      FOLIOCASH_PROGRAM_ID: env.FOLIOCASH_PROGRAM_ID,
      FOLIOCASH_BOOTSTRAP_AUTHORITY: env.FOLIOCASH_BOOTSTRAP_AUTHORITY,
    },
    root,
  );
  const records = z
    .array(
      z.object({
        name: z.string(),
        state: z.literal("finalized"),
        signature: z.string(),
        slot: z.string(),
      }),
    )
    .parse(report.transactions)
    .filter((t) => t.name === "registry");
  const [row] = records;
  if (records.length !== 1) throw Error("REGISTRY_RECEIPT_REQUIRED");
  const data = JSON.stringify(
    providerInput.parse({
      registry: config.registry,
      transaction: {
        signature: row.signature,
        slot: row.slot,
        planner: config.planner,
      },
      accessSource: "long-tail-2026",
    }),
  );
  const digest = sha(data);
  const code = await maintenanceCode(root, entry, required, true);
  if (
    /\b(?:S3Client|signMessage|decryptSnapshot|Bun\.serve|WebSocketServer|openDatabase|writeFileSync|signingPosition)\b/.test(
      code,
    )
  )
    throw Error("UNEXPECTED_PACKAGE");
  const recipe = [
    pinnedBase(root),
    "WORKDIR /app",
    "COPY probe.mjs probe.json ./",
    "ENV NODE_ENV=production",
    "USER bun",
    "ENTRYPOINT " +
      JSON.stringify([
        "bun",
        "--no-env-file",
        "/app/probe.mjs",
        target,
        bucket,
        digest,
      ]),
    "",
  ].join("\n");
  const payload = new Map([
    ["Dockerfile", Buffer.from(recipe)],
    ["probe.json", Buffer.from(data)],
    ["probe.mjs", Buffer.from(code)],
  ]);
  return {
    payload,
    receipt: {
      status: "staged_locally" as const,
      operation: "providers" as const,
      installationTargetSha256: target,
      bucketTargetSha256: bucket,
      inputSha256: digest,
      codeSha256: sha(code),
      contextSha256: sha(
        JSON.stringify([...payload].map(([path, bytes]) => [path, sha(bytes)])),
      ),
      bytes: [...payload.values()].reduce((s, b) => s + b.length, 0),
      files: [...payload.keys()],
      deploymentAuthorized: false,
    },
  };
}

if (import.meta.main) {
  try {
    const [flag, dir, ...args] = process.argv.slice(2);
    if (flag !== "--stage" || !dir) throw Error();
    const { payload, receipt } = await providerPayload(args, process.env);
    stagePayload(dir, payload);
    console.log(JSON.stringify(receipt));
  } catch {
    console.error(
      "Provider check staging unconfirmed. Check signed launch, public pins, input set and empty private stage.",
    );
    process.exitCode = 1;
  }
}
