/** Hash a reviewed set. Never set gate statuses, choose a source revision,
 * issue transactions or change the proof report on the operator's behalf. */
import { writeFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { inventory, ensure } from "./files";
import { validatePackage } from "./report";

if (import.meta.main) {
  try {
    ensure(process.argv.length === 2, "INVALID_ARGUMENTS");
    const { source, live } = await validatePackage();
    const report = { ...inventory(live), source };
    const target = "artifacts/evidence-index.json";
    const tmp = target + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    renameSync(tmp, target);
    console.log(
      `Indexed ${report.entries.length} reviewed files and ${source.files} source inputs. No gate status changed.`,
    );
  } catch (error) {
    const code =
      error instanceof Error && /^[A-Z_]{4,60}$/.test(error.message)
        ? error.message
        : "INVALID_OR_UNAVAILABLE_EVIDENCE";
    console.error(JSON.stringify({ status: "blocked", reason: code }));
    process.exitCode = 1;
  }
}
