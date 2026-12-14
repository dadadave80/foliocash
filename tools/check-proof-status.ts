import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

// Changing a reviewed input invalidates the claim until the corresponding
// source, statements, proof dependencies and integration path are inspected.
const reviewed = {
  core: "9cf86e5ce18fae92d23951914f1c11c76513ffcd7c78a8895d137cfa6726df66",
  wrapper: "0fed409063f7171bfe01fbf165f80dbfb5a11afc2bbce396addd96a8f1f44f7c",
  generated: "95bd792886f2b12fd3aa233349a1bc94498365ce7ad2cf91ffcd5d7b6e915ab4",
  statements:
    "4c80e97ea803ef7b4897c5656558260d83cbf0ed123235452dabea7ee43e7c12",
  tooling: "337df30153b805e07eaa65400a0c40319633d5340cce6f321d209fbfeb266252",
  regression:
    "494570c3e90eb1e25fc2a78cdeebb368ea6e8afa8cf78026f6738694d1004292",
};
const checkedTypes =
  "7e742c6ee794773f972897d28b93b7d621006b9dd97306e19fd98ba8f90a1e37";
const backendSha =
  "1fb38858377feca31da99d7199991bada8e8b50dfea91c65e6cde67c1d29e0ff";
const statusFile = "artifacts/proof-status.json";
const route = "translated_core";
const checks: { name: string; elapsedMs: number }[] = [];
const read = (path: string) => readFileSync(path, "utf8");
const digest = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const snapshot = (files: string[]) =>
  Object.fromEntries(
    [...files].sort().map((f) => [f, digest(readFileSync(f))]),
  );
const tree = (dir: string, suffix: string) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((n) => n.endsWith(suffix))
    .map((n) => dir + "/" + n)
    .sort();

function groups() {
  return {
    core: [
      "crates/mandate-core/Cargo.toml",
      ...tree("crates/mandate-core/src", ".rs"),
    ],
    wrapper: [
      "Cargo.toml",
      "crates/mandate-wire/Cargo.toml",
      "programs/foliocash/Cargo.toml",
      ...tree("crates/mandate-wire/src", ".rs"),
      ...tree("programs/foliocash/src", ".rs"),
    ],
    generated: tree("proofs/FolioCash/Generated", ".lean"),
    statements: tree("proofs/FolioCash", ".lean").filter(
      (p) => !p.includes("/Generated/"),
    ),
    tooling: [
      "proofs/lake-manifest.json",
      "proofs/lakefile.lean",
      "proofs/lean-toolchain",
      "rust-toolchain.toml",
      "tools/install-extraction.sh",
      "tools/extract-core.sh",
    ],
    regression: [
      "test-vectors/core/boundaries.json",
      ...tree("crates/mandate-core/tests", ".rs"),
    ],
  };
}

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function run(cmd: string[], cwd = ".", binary = false) {
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd,
    maxBuffer: binary ? 128 * 1024 * 1024 : 16 * 1024 * 1024,
    timeout: 30 * 60 * 1000,
    env: {
      ...process.env,
      LEAN_NUM_THREADS: cmd.includes("leanchecker") ? "1" : "2",
      GIT_OPTIONAL_LOCKS: "0",
      CARGO_NET_OFFLINE: "true",
    },
  });
  if (res.status !== 0 || res.error) {
    // Never include raw ambient environment, command output or local paths in evidence.
    const hint = (res.stdout?.toString() ?? "").match(
      /FolioCash\/[\w/.]+\.lean:\d+:\d+: error/,
    )?.[0];
    throw Error(
      cmd[0] +
        " failed (" +
        (res.signal ?? res.status ?? "unavailable") +
        ")" +
        (hint ? " at " + hint : ""),
    );
  }
  return binary
    ? digest(res.stdout)
    : [res.stdout.toString(), res.stderr.toString()]
        .map((x) => x.trim())
        .filter(Boolean)
        .join("\n");
}
function stage<T>(name: string, f: () => T): T {
  console.log("[proof] " + name);
  const t = performance.now();
  const value = f();
  checks.push({ name, elapsedMs: Math.round(performance.now() - t) });
  return value;
}

function verifyGroup(
  name: keyof typeof reviewed,
  hashes: Record<string, string>,
) {
  ensure(
    digest(JSON.stringify(hashes)) === reviewed[name],
    "Review required for " + name + " inputs. Source hash mismatch",
  );
}

function sources() {
  const paths = groups();
  for (const name of Object.keys(paths) as (keyof typeof reviewed)[]) {
    verifyGroup(name, snapshot(paths[name]));
  }
  const forbidden =
    /\b(?:axiom|admit|sorry|sorryAx|opaque|unsafe|native_decide|ofReduceBool|implemented_by|extern)\b/;
  for (const name of [...paths.statements, ...paths.generated]) {
    ensure(
      !forbidden.test(read(name)),
      "Unsupported trust or unfinished proof in " + name,
    );
  }
  return snapshot([
    ...Object.values(paths).flat(),
    "Cargo.lock",
    "tools/build-sbf.sh",
    "tools/check-proof-status.ts",
    "artifacts/extraction-probe.json",
  ]);
}

function tools() {
  const backend = ".tools/extraction/backends/lean";
  const files = [
    backend + "/lakefile.lean",
    backend + "/lean-toolchain",
    backend + "/Aeneas.lean",
    backend + "/AeneasMeta.lean",
    ...tree(backend + "/Aeneas", ".lean"),
    ...tree(backend + "/AeneasMeta", ".lean"),
  ];
  ensure(
    digest(JSON.stringify(snapshot(files))) === backendSha,
    "Aeneas Lean input drift",
  );
  const machine =
    process.platform === "darwin" && process.arch === "arm64"
      ? "macos-aarch64"
      : process.platform === "linux" && process.arch === "x64"
        ? "linux-x86_64"
        : process.platform === "linux" && process.arch === "arm64"
          ? "linux-aarch64"
          : null;
  ensure(machine, "Run on a platform pinned in tools/install-extraction.sh");
  const archive = ".tools/aeneas-" + machine + ".tar.gz";
  const archiveSha = digest(readFileSync(archive));
  ensure(
    read("tools/install-extraction.sh").includes(
      "machine=" + machine + "; digest=" + archiveSha + " ;;",
    ),
    "Unreviewed extraction archive",
  );
  const binaries: Record<string, string> = {};
  for (const binary of ["aeneas", "charon", "charon-driver"]) {
    const path = ".tools/extraction/" + binary;
    const hash = digest(readFileSync(path));
    ensure(
      hash === run(["tar", "-xOzf", archive, binary], ".", true),
      "Installed binary differs from pinned archive",
    );
    binaries[path] = hash;
  }
  for (const tool of ["lean", "leanchecker", "lake"]) {
    const path = run(["elan", "which", tool], "proofs");
    binaries[tool] = digest(readFileSync(path));
  }
  const packages = JSON.parse(read("proofs/lake-manifest.json")).packages as {
    name: string;
    type: string;
    rev: string;
  }[];
  const imports: Record<string, string> = {};
  for (const pkg of packages.filter((x) => x.type === "git")) {
    const path = "proofs/.lake/packages/" + pkg.name;
    ensure(
      run(["git", "rev-parse", "HEAD"], path) === pkg.rev &&
        run(["git", "status", "--porcelain", "--untracked-files=no"], path) ===
          "",
      "Pinned dependency drift in " + pkg.name,
    );
    imports[pkg.name] = pkg.rev;
  }
  const lean = run(["lean", "--version"], "proofs");
  ensure(
    lean.includes("version 4.36.0,") &&
      lean.includes("611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9"),
    "Unexpected Lean version",
  );
  const aeneas = run([".tools/extraction/aeneas", "-version"]);
  const charon = run([".tools/extraction/charon", "version"]);
  const extractionRust = run(["rustc", "+nightly-2026-11-25", "--version"]);
  ensure(extractionRust.includes("739adecd4"), "Unexpected extraction rustc");
  return {
    lean,
    lake: run(["lake", "--version"], "proofs"),
    aeneas,
    aeneasCommit: "b89ab1eb38812ae8d668fae9974bbb92ca3eb37f",
    charon,
    extractionRust,
    hostRust: run(["rustc", "--version"]),
    bun: Bun.version,
    archive,
    archiveSha,
    backendSha,
    binaries,
    imports,
  };
}

function allTheorems() {
  const names = groups().statements.flatMap((file) => {
    const prefix = file.endsWith("/Examples.lean")
      ? "FolioCash.Examples."
      : "FolioCash.";
    return [...read(file).matchAll(/^theorem\s+(\w+)\b/gm)].map(
      (m) => prefix + m[1],
    );
  });
  ensure(
    names.length === 64 && new Set(names).size === names.length,
    "Unexpected theorem list",
  );
  return names;
}

function audit(raw: string, names: string[]) {
  const fields = raw.trim().split(/\r?\n/);
  const records: Record<string, { statementSha256: string; axioms: string[] }> =
    {};
  let current = "";
  for (const line of fields) {
    if (!line.startsWith("'")) {
      current += (current ? " " : "") + line.trim();
      continue;
    }
    const match = line.match(
      /^'(FolioCash[.\w]+)' depends on axioms: \[([^\]]+)\]$/,
    );
    if (!match || current.split(" ")[0] !== match[1] || records[match[1]])
      throw Error("Unpaired theorem statement or missing dependency report");
    const axioms = match[2].split(", ");
    if (
      axioms.some(
        (x) => !["propext", "Classical.choice", "Quot.sound"].includes(x),
      )
    )
      throw Error("Unapproved theorem dependency for " + match[1]);
    records[match[1]] = {
      statementSha256: digest(current.replace(/\s+/g, " ")),
      axioms,
    };
    current = "";
  }
  if (
    current ||
    Object.keys(records).sort().join(",") !== [...names].sort().join(",")
  )
    throw Error("Missing or extra theorem audit");
  return records;
}

function checkTypes(raw: string, names: string[]) {
  const records = audit(raw, names);
  ensure(
    digest(JSON.stringify(records)) === checkedTypes,
    "Compiled statement or transitive axiom list changed",
  );
  return records;
}

function mustFail(name: string, f: () => unknown) {
  try {
    f();
  } catch {
    return;
  }
  throw Error("Negative check passed unexpectedly: " + name);
}

function regressions(raw: string, names: string[]) {
  const entries = raw.split("\n");
  const missing = entries
    .filter((e) => !e.startsWith("'FolioCash.stopAtTarget'"))
    .join("\n");
  mustFail("missing audit", () => checkTypes(missing, names));
  mustFail("unsupported trust", () =>
    checkTypes(raw.replace("propext", "sorryAx"), names),
  );
  mustFail("changed statement", () =>
    checkTypes(raw.replace("Bool.false", "Bool.true"), names),
  );
  for (const name of ["core", "wrapper", "generated", "statements"] as const) {
    const src = snapshot(groups()[name]);
    const path = Object.keys(src).find(
      (p) => p.endsWith(".rs") || p.endsWith(".lean"),
    )!;
    src[path] = digest(read(path) + "\n");
    mustFail("drift in " + name, () => verifyGroup(name, src));
  }
}

function ciUrl() {
  const {
    GITHUB_ACTIONS,
    GITHUB_SERVER_URL,
    GITHUB_REPOSITORY,
    GITHUB_RUN_ID,
  } = process.env;
  if (GITHUB_ACTIONS !== "true") return null;
  ensure(
    GITHUB_SERVER_URL === "https://github.com" &&
      /^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPOSITORY ?? "") &&
      /^\d+$/.test(GITHUB_RUN_ID ?? ""),
    "Missing GitHub run identity",
  );
  return (
    GITHUB_SERVER_URL +
    "/" +
    GITHUB_REPOSITORY +
    "/actions/runs/" +
    GITHUB_RUN_ID
  );
}
function evidence() {
  const hashes = stage(
    "Review pinned Rust, generated code, wrapper and proof inputs",
    sources,
  );
  const versions = stage(
    "Verify toolchain, binaries and pinned Lake imports",
    tools,
  );
  const paths = groups();
  const sourceCommit = run(["git", "rev-parse", "HEAD"]);
  const code = [...paths.core, ...paths.wrapper];
  ensure(
    !run(["git", "status", "--porcelain", "--", ...code]),
    "Commit reviewed Rust inputs before claiming source correspondence",
  );
  const workingProofChanges = Boolean(
    run([
      "git",
      "status",
      "--porcelain",
      "--",
      "proofs",
      "tools/check-proof-status.ts",
    ]),
  );
  const tests = stage(
    "cargo test --locked --offline -p mandate-core --test transitions --test properties",
    () => {
      const out = run([
        "cargo",
        "test",
        "--locked",
        "--offline",
        "-p",
        "mandate-core",
        "--test",
        "transitions",
        "--test",
        "properties",
      ]);
      const passed = [...out.matchAll(/^test (\w+) \.\.\. ok$/gm)]
        .map((m) => m[1])
        .sort();
      ensure(
        passed.length === 9 && new Set(passed).size === 9,
        "Expected all nine core regression tests to run",
      );
      return passed;
    },
  );
  stage("bash tools/extract-core.sh", () => {
    const output = run(["bash", "tools/extract-core.sh"]);
    for (const path of [
      ...paths.core.filter((x) => x.endsWith(".rs")),
      ...paths.generated,
    ]) {
      ensure(
        output.includes(hashes[path] + "  " + path),
        "Missing regenerated source hash for " + path,
      );
    }
  });
  stage("cd proofs && lake --wfail build", () => {
    const out = run(["lake", "--wfail", "build"], "proofs");
    ensure(
      out.includes("Build completed successfully"),
      "Lean build did not complete",
    );
  });
  const names = allTheorems();
  const raw = stage(
    "cd proofs && lake env lean -DwarningAsError=true FolioCash/AxiomAudit.lean",
    () =>
      run(
        [
          "lake",
          "env",
          "lean",
          "-DwarningAsError=true",
          "FolioCash/AxiomAudit.lean",
        ],
        "proofs",
      ),
  );
  const theorems = stage(
    "Match elaborated statements and transitive axiom lists",
    () => checkTypes(raw, names),
  );
  stage(
    "Reject absent audits, changed types, unsupported trust and input drift",
    () => regressions(raw, names),
  );
  stage(
    "cd proofs && LEAN_NUM_THREADS=1 lake env leanchecker --verbose --fresh FolioCash.AxiomAudit",
    () => {
      const res = run(
        [
          "lake",
          "env",
          "leanchecker",
          "--verbose",
          "--fresh",
          "FolioCash.AxiomAudit",
        ],
        "proofs",
      );
      ensure(
        res === "replaying FolioCash.AxiomAudit with --fresh",
        "No fresh replay evidence",
      );
    },
  );
  stage("Confirm checked inputs did not change during verification", () => {
    ensure(
      JSON.stringify(hashes) === JSON.stringify(sources()),
      "Checked inputs changed during verification",
    );
    ensure(
      run(["git", "rev-parse", "HEAD"]) === sourceCommit ||
        !run([
          "git",
          "diff",
          "--name-only",
          sourceCommit,
          "HEAD",
          "--",
          ...code,
        ]),
      "Rust sources changed during verification",
    );
  });
  const corpus = JSON.parse(read("test-vectors/core/boundaries.json"));
  return {
    status: "verified",
    route,
    label: "Lean-checked properties of the translated Rust accounting core.",
    sourceCommit,
    workingProofChanges,
    hashes,
    reviewed,
    checkedTypes,
    versions,
    ci: ciUrl(),
    checks,
    theorems,
    correspondence: {
      crate: "crates/mandate-core",
      features: [],
      preset: "aeneas",
      exclusions: ["Derived Debug in types and transition only"],
      regression: {
        tests,
        corpus,
        arithmeticSamples: 20000,
        kind: "Translated definitions checked directly in Lean, with Rust regression tests and Lean boundary witnesses. No separate model.",
      },
      callSiteReview: "docs/verification.md",
      checker:
        "Lean 4.36.0 kernel replay from an empty environment, including the dependencies imported by FolioCash.AxiomAudit. Same implementation as the compiler kernel.",
    },
    assumptions: [
      "Soundness of Lean and the listed foundational axioms.",
      "Faithful Charon normalization, Aeneas translation and Aeneas standard library semantics for Rust scalars, arrays, bit operations, Result, control flow and loops.",
      "The caller supplies an authenticated immutable policy and ledger, chain clock, signed terms, and correct observed balance deltas. It persists only successful finalization.",
    ],
    exclusions: [
      "No proof of raw account authentication, token attribution, custody or recovery conservation, or DEX correctness.",
      "No proof of rollback, compiler or SBF equivalence, deployment or upgrade security, planner, worker, frontend or whole-system correctness.",
    ],
  };
}

function emit(data: object) {
  writeFileSync(
    statusFile,
    JSON.stringify({ checkedAt: new Date().toISOString(), ...data }, null, 2) +
      "\n",
  );
}
if (import.meta.main) {
  const unavailable = {
    status: "blocked",
    route,
    label: "Verification in progress.",
    checks,
    ci: null,
  };
  emit({ ...unavailable, reason: "No completed run yet" });
  try {
    const report = evidence();
    emit(report);
    console.log(
      "[proof] " +
        Object.keys(report.theorems).length +
        " audited theorems. " +
        report.label,
    );
  } catch (e) {
    const reason = e instanceof Error ? e.message : "Verification failed";
    emit({ ...unavailable, reason: reason.slice(0, 300) });
    console.error("[proof] " + reason);
    process.exitCode = 1;
  }
}
