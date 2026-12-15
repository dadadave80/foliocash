/** Local staging only. Never upload or set any service variables. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stagePayload } from "./release";

export function volumePayload(root: string, expected: string) {
  if (!/^[a-f0-9]{64}$/.test(expected) || /^0+$/.test(expected))
    throw Error("EXPECTED_TARGET_REQUIRED");
  function read(...parts: string[]) {
    let here = root;
    for (const part of parts.slice(0, -1)) {
      here = join(here, part);
      if (!lstatSync(here).isDirectory()) throw Error("SOURCE_PARENT");
    }
    const path = join(root, ...parts);
    if (!lstatSync(path).isFile()) throw Error("SOURCE_FILE");
    return readFileSync(path);
  }
  // Resolve exactly the worker's pinned runtime, with its same user database.
  const from = read("Dockerfile.worker").toString().split("\n", 1)[0];
  if (!/^FROM oven\/bun:\d+\.\d+\.\d+-slim@sha256:[0-9a-f]{64}$/.test(from))
    throw Error("PINNED_IMAGE_REQUIRED");
  const recipe = [
    from,
    "WORKDIR /setup",
    "COPY prepare-volume.ts volume-target.ts ./",
    "ENV NODE_ENV=production",
    "USER 0",
    "ENTRYPOINT " +
      JSON.stringify([
        "bun",
        "--no-env-file",
        "/setup/prepare-volume.ts",
        "--target-sha256",
        expected,
      ]),
    "",
  ].join("\n");
  return new Map([
    ["Dockerfile", Buffer.from(recipe)],
    ["prepare-volume.ts", read("tools", "operations", "prepare-volume.ts")],
    ["volume-target.ts", read("tools", "operations", "volume-target.ts")],
  ]);
}

export function stageVolume(root: string, args: string[]) {
  const [stage, directory, pin, expected, ...extra] = args;
  if (
    stage !== "--stage" ||
    !directory ||
    pin !== "--target-sha256" ||
    !expected ||
    extra.length
  )
    throw Error("STAGE_ARGUMENTS_REQUIRED");
  const files = volumePayload(root, expected);
  const inputs = [...files].map(([name, bytes]) => [
    name,
    createHash("sha256").update(bytes).digest("hex"),
  ]);
  stagePayload(directory, files);
  return {
    status: "staged_locally",
    installationTargetSha256: expected,
    contextSha256: createHash("sha256")
      .update(JSON.stringify(inputs))
      .digest("hex"),
    files: [...files.keys()],
    bytes: [...files.values()].reduce((total, b) => total + b.length, 0),
    deploymentAuthorized: false,
  };
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(stageVolume(process.cwd(), process.argv.slice(2))),
    );
  } catch {
    console.error(
      "Staging unconfirmed. Verify the target hash, pinned base and a fresh private directory.",
    );
    process.exitCode = 1;
  }
}
