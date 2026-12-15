/** Local-only. Publish just the approved authenticated ciphertext. A matching
 * existing object permits readback after a lost acknowledgement. */
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaunchBudget } from "@foliocash/contracts";
import { readLaunch } from "@foliocash/service-auth";
import { cliArgs, outsideRepository } from "./operations/backup";
import {
  MAX_HANDOFF_BYTES,
  transferPins,
  transferTarget,
} from "./operations/handoff-archive";

function readArchive(path: string) {
  outsideRepository(path);
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      stat.size > MAX_HANDOFF_BYTES ||
      stat.size <= 44
    )
      throw Error("UNSAFE_HANDOFF_ARCHIVE");
    const b = Buffer.alloc(stat.size + 1);
    if (readSync(fd, b, 0, b.length, 0) !== stat.size)
      throw Error("HANDOFF_ARCHIVE_CHANGED");
    return b.subarray(0, stat.size);
  } finally {
    closeSync(fd);
  }
}

export async function stageHandoff(
  args: string[],
  env: Record<string, string | undefined>,
  budget: LaunchBudget,
) {
  const [op, archive, ...rest] = args;
  if (
    op !== "--archive" ||
    !archive?.startsWith("/") ||
    !archive.endsWith(".fcb") ||
    env.NODE_ENV === "production" ||
    env.RAILWAY_SERVICE_ID ||
    env.GITHUB_ACTIONS
  )
    throw Error("INVALID_STAGE_REQUEST");
  const pins = transferPins(rest);
  // A workstation can have both profiles. Do not pass local backup settings
  // or any unrelated operator secrets to the object storage client.
  const target = transferTarget(
    {
      NODE_ENV: "production",
      FOLIOCASH_BACKUP_S3_ENDPOINT: env.FOLIOCASH_BACKUP_S3_ENDPOINT,
      FOLIOCASH_BACKUP_S3_BUCKET: env.FOLIOCASH_BACKUP_S3_BUCKET,
      FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: env.FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID,
      FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY:
        env.FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY,
      FOLIOCASH_BACKUP_KEY_PATH: env.FOLIOCASH_BACKUP_KEY_PATH,
    },
    budget,
    pins,
  );
  const bytes = readArchive(archive);
  const scratch = mkdtempSync(join(tmpdir(), "folio-stage-"));
  try {
    await target.authenticate(bytes, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  let response: Response | undefined;
  try {
    response = await fetch(
      target.client.presign(target.name, { method: "PUT", expiresIn: 60 }),
      {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: bytes,
        signal: AbortSignal.timeout(15_000),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      },
    );
    if (
      response.redirected ||
      ![200, 201, 204, 412].includes(response.status) ||
      (response.status !== 412 && response.headers.has("x-amz-error-code"))
    )
      throw Error();
  } catch {
    throw Error("HANDOFF_STAGE_UNCONFIRMED");
  } finally {
    void response?.body?.cancel().catch(() => {});
  }
  const saved = await target.download();
  if (!bytes.equals(saved)) throw Error("HANDOFF_READBACK_MISMATCH");
  return {
    status: "encrypted_readback_verified",
    ...pins,
    bytes: saved.length,
    requiresInstallation: true,
  };
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const { budget } = await readLaunch(process.env, process.cwd());
    console.log(
      JSON.stringify(await stageHandoff(cliArgs(), process.env, budget)),
    );
  } catch {
    console.error(
      "Encrypted staging unconfirmed. Check the exact approved archive and private destination before resuming.",
    );
    process.exitCode = 1;
  }
}
