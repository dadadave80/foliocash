import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { LaunchBudget } from "@foliocash/contracts";
import {
  cliArgs,
  decryptSnapshot,
  launchBudget,
  privateDirectory,
  publishNew,
} from "./operations/backup";

// Restore while stopped. Never swap a live journal, start a worker or make a
// submission. Activity since the authenticated snapshot needs separate review.
export async function restoreDatabase({
  archive,
  destination,
  keyPath,
  budget,
}: {
  archive: string;
  destination: string;
  keyPath: string;
  budget: LaunchBudget;
}) {
  if (
    !isAbsolute(destination) ||
    !destination.endsWith(".sqlite") ||
    !isAbsolute(archive)
  )
    throw Error("Use absolute paths and a new SQLite destination");
  const parent = privateDirectory(dirname(destination));
  function requireUnused() {
    for (const suffix of ["", "-wal", "-shm", "-journal"])
      if (lstatSync(destination + suffix, { throwIfNoEntry: false }))
        throw Error("Restore requires a new, unused database path");
  }
  requireUnused();
  const temp = mkdtempSync(join(parent, ".folio-restore-"));
  try {
    const file = join(temp, "recovered.sqlite");
    const result = await decryptSnapshot(archive, file, keyPath, budget);
    requireUnused();
    publishNew(file, destination);
    return result;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const [a, archive, d, destination, ...rest] = cliArgs();
    if (a !== "--archive" || d !== "--destination" || rest.length)
      throw Error();
    const result = await restoreDatabase({
      archive,
      destination,
      budget: launchBudget(),
      keyPath: process.env.FOLIOCASH_BACKUP_KEY_PATH ?? "",
    });
    console.log(JSON.stringify({ ...result, requiresReconciliation: true }));
  } catch {
    console.error(
      "Restore failed. Check archive, launch identity, key and new destination. Use --archive /absolute/path/worker.fcb --destination /absolute/path/new.sqlite.",
    );
    process.exitCode = 1;
  }
}
