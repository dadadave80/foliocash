/** Assemble a local evidence snapshot from completed test logs, never a live gate. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { CPMM_PROGRAM, DEVNET_GENESIS_HASH } from "@foliocash/contracts";
import { CPMM_SHA256 } from "./gate-evidence";

const bytes = await readFile("target/test-program/fixture/foliocash.so");
const digest = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const sha256 = digest(bytes);
const build = z
  .strictObject({
    sha256: z.literal(sha256),
    bootstrapAuthority: z.literal(
      "9C6hybhQ6Aycep9jaUnP6uL9ZYvDjUp1aSkFWPUFJtpj",
    ),
    fixture: z.literal(true),
  })
  .parse(await Bun.file("target/test-program/fixture/build.json").json());
const expectedCpmm = CPMM_SHA256;
const gates = z
  .looseObject({
    localProgramSha256: z.literal(sha256),
    devnetCpmmSha256: z.literal(expectedCpmm),
    genesis: z.string(),
    observedAt: z.iso.datetime(),
    setup: z
      .array(
        z.looseObject({
          signatures: z.literal(1),
          bytes: z.int().positive().max(1232),
        }),
      )
      .length(3),
    rows: z
      .array(
        z.looseObject({
          name: z.string(),
          signatures: z.literal(2),
          bytes: z.int().positive().max(1232),
          observedError: z.string().nullable(),
          preStateDigest: z.string(),
          postStateDigest: z.string(),
        }),
      )
      .length(8),
    readOnlyAudit: z.literal(true),
    reconciledLostAcknowledgement: z.literal(true),
    restartedWithUnknownOutcome: z.literal(true),
    rejectedAlteredSignedIntent: z.literal(true),
  })
  .parse(await Bun.file(".tools/program-data/gate.json").json());
assert.notEqual(gates.genesis, DEVNET_GENESIS_HASH);
assert.deepEqual(
  gates.rows.map((r) => r.observedError),
  [null, "6110", "6128", "6005", "6113", null, null, null],
);
for (const r of gates.rows)
  assert.equal(r.preStateDigest === r.postStateDigest, !!r.observedError);
const report = z
  .looseObject({
    localProgramSha256: z.literal(sha256),
    devnetCpmmSha256: z.literal(expectedCpmm),
    genesis: z.string(),
    observedAt: z.iso.datetime(),
    rows: z
      .array(
        z.looseObject({
          name: z.string(),
          receiptVerified: z.boolean().optional(),
          expectedError: z.string().nullable(),
          preStateDigest: z.string().optional(),
          postStateDigest: z.string().optional(),
        }),
      )
      .length(25),
  })
  .parse(await Bun.file(".tools/program-data/validator.json").json());
assert.notEqual(report.genesis, DEVNET_GENESIS_HASH);
assert.equal(report.rows.filter((r) => r.receiptVerified).length, 4);
assert.deepEqual(
  report.rows.filter((r) => r.expectedError).map((r) => r.expectedError),
  ["6110", "6128", "6005", "6113"],
);
for (const row of report.rows)
  if (row.expectedError) {
    assert(row.preStateDigest);
    assert.equal(row.preStateDigest, row.postStateDigest);
  }

const log = await readFile(".tools/program-data/tests.log", "utf8");
assert(log.includes(sha256 + "  "));
const suites = Object.fromEntries(
  Array.from(
    log.matchAll(
      /Running tests\/(\w+)\.rs[\s\S]*?test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; 0 filtered out/g,
    ),
    (m) => [m[1], Number(m[2])],
  ),
);
assert.deepEqual(Object.keys(suites).sort(), [
  "accounts",
  "capacity",
  "execution",
  "lifecycle",
  "recovery",
  "rollback",
]);
const capacity = Array.from(
  log.matchAll(
    /SVM CU: registry=(\d+) setup=(\d+) legs=(\d+) execute=(\d+) actual_cash=(\d+)/g,
  ),
  ([, registry, setup, legs, execute, actualCash]) => ({
    registry,
    setup,
    legs: Number(legs),
    execute,
    actualCash,
  }),
).sort((a, b) => a.legs - b.legs);
assert.deepEqual(
  capacity.map((c) => c.legs),
  [1, 2, 3],
);

const files = [
  "Cargo.toml",
  "Cargo.lock",
  "tools/build-sbf.sh",
  "tools/test-program.sh",
  "tools/fetch-cpmm.sh",
  "tools/program-tests/validator.ts",
  "tools/program-tests/loopback.ts",
  "tools/program-tests/fixtures.ts",
  "tools/program-tests/validator-gates.ts",
  "tools/program-tests/gate-input.ts",
  "tools/program-tests/gate-evidence.ts",
  "tools/program-tests/gate-journal.ts",
  "tools/program-tests/gate-runner.ts",
  "tools/devnet-execution-gates.ts",
];
for (const crate of [
  "crates/mandate-wire",
  "crates/mandate-core",
  "programs/foliocash",
]) {
  files.push(crate + "/Cargo.toml");
  for await (const name of new Bun.Glob("src/**/*.rs").scan(crate))
    files.push(crate + "/" + name);
}
for await (const path of new Bun.Glob("programs/foliocash/tests/**/*.rs").scan(
  ".",
))
  files.push(path);
const hashes: Record<string, string> = {};
for (const path of files.sort()) hashes[path] = digest(await readFile(path));
const version = (...cmd: string[]) => {
  const result = Bun.spawnSync(cmd);
  assert.equal(result.exitCode, 0);
  return result.stdout.toString().trim().split("\n")[0];
};
const program = {
  ...build,
  bytes: (await stat("target/test-program/fixture/foliocash.so")).size,
  toolchain: {
    bun: Bun.version,
    rustc: version("rustc", "--version"),
    builder: version(".tools/bin/cargo-build-sbf", "--version"),
    sbfRust: version(
      (process.env.FOLIOCASH_PLATFORM_TOOLS ||
        process.env.HOME + "/.cache/solana/v1.58/platform-tools") +
        "/rust/bin/rustc",
      "--version",
    ),
    validator: version("solana-test-validator", "--version"),
  },
  sourceSha256: hashes,
};
console.log(
  JSON.stringify(
    {
      ...report,
      gateSelfTest: gates,
      program,
      cpmm: {
        devnetProgram: CPMM_PROGRAM,
        devnetGenesis: DEVNET_GENESIS_HASH,
        sha256: expectedCpmm,
      },
      mollusk: {
        suites,
        passed: Object.values(suites).reduce((a, b) => a + b, 0),
        capacity,
      },
    },
    null,
    2,
  ),
);
