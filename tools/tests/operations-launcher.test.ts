import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeKeys } from "../operations/start-worker";

test("only the worker receives ephemeral owner-only paths and no encoded key values survive in its environment", () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-launch-"));
  try {
    const raw = randomBytes(32),
      signing = Buffer.from(JSON.stringify([...randomBytes(64)]));
    const env: Record<string, string | undefined> = {
      FOLIOCASH_BACKUP_KEY_B64: raw.toString("base64"),
      FOLIOCASH_PLANNER_KEY_B64: signing.toString("base64"),
    };
    materializeKeys(dir, env);
    expect(Object.keys(env).sort()).toEqual([
      "FOLIOCASH_BACKUP_KEY_PATH",
      "PLANNER_KEYPAIR_PATH",
    ]);
    expect(readFileSync(env.PLANNER_KEYPAIR_PATH!)).toEqual(signing);
    expect(readFileSync(env.FOLIOCASH_BACKUP_KEY_PATH!)).toEqual(raw);
    expect(lstatSync(env.PLANNER_KEYPAIR_PATH!).mode & 0o777).toBe(0o600);
    const unsafe = join(dir, "unrelated");
    writeFileSync(unsafe, "intact");
    symlinkSync(unsafe, join(dir, "RELAYER_KEYPAIR_PATH"));
    expect(() => materializeKeys(dir, {})).toThrow("Unsafe");
    expect(readFileSync(unsafe, "utf8")).toBe("intact");
    expect(() =>
      materializeKeys(dir, { FOLIOCASH_PLANNER_KEY_B64: "not valid!" }),
    ).toThrow();
    expect(() =>
      materializeKeys(dir, {
        FOLIOCASH_PLANNER_KEY_B64: signing.toString("base64"),
        PLANNER_KEYPAIR_PATH: unsafe,
      }),
    ).toThrow("Conflicting");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
