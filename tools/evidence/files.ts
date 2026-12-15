/** Deterministic, read-only evidence inventory. Never expand a path from a
 * report outside this checkout or echo its contents in a validation error. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HashSchema } from "@foliocash/contracts";

export const sha = (raw: string | Uint8Array) =>
  createHash("sha256").update(raw).digest("hex");
export const sha1 = z
  .string()
  .regex(/^[a-f0-9]{40}$/)
  .refine((s) => !/^0+$/.test(s));
export function ensure(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code);
}
const allowedPath = /^[.a-zA-Z0-9_/\[\]-]+$/;
export function file(name: string): Buffer {
  ensure(allowedPath.test(name), "UNSAFE_FILE_NAME");
  let path = process.cwd();
  const pieces = name.split("/");
  for (const [i, piece] of pieces.entries()) {
    ensure(
      piece !== "" &&
        piece !== "." &&
        piece !== ".." &&
        ![".git", ".tools", ".local", "node_modules"].includes(piece),
      "UNSAFE_FILE_PATH",
    );
    ensure(
      !piece.startsWith(".env") || name === ".env.example",
      "UNSAFE_FILE_PATH",
    );
    path = join(path, piece);
    const info = lstatSync(path);
    ensure(
      i === pieces.length - 1
        ? info.isFile() && info.size > 0 && info.size <= 10_000_000
        : info.isDirectory(),
      "UNSAFE_FILE_TYPE",
    );
  }
  return readFileSync(path);
}
const suspiciousKey =
  /^(secret(key)?|seed(phrase)?|mnemonic|pass(word|phrase)|keypair|private(key)?|privy(id|user|userid)|user(hash|id)|email|phone|session(id)?|api(key|secret)|access(token|key(id)?)|token|bearer|authorization|cookie|rpcurl|wsurl|signed(bytes|transaction|tx)|raw(transaction|tx)|transactionbytes|serializedtransaction|signaturebytes|identitytoken)$/i;
const credentialField =
  /(?:private[_-]?key|secret(?:[_-]?access[_-]?key)?|api[_-]?key|keypair|(?:signer|keypair|key)[_-]?(?:path|b64)|token|rpc[_-]?url|ws[_-]?url|access[_-]?key[_-]?id|connection[_-]?string|password)$/i;
const secretInProse =
  /(?:\b(?:[\w.-]+_)?(?:SECRET|TOKEN|API_KEY|X-Cg-Pro-Api-Key|RPC_URL|WS_URL|PRIVATE_KEY|KEYPAIR|KEYPAIR_PATH|KEY_PATH|ACCESS_KEY_ID|SECRET_ACCESS_KEY|KEY_B64)[ \t]*[:=][ \t]*["']?[^\s"'$`<>]+|\b(?:https?|wss?):\/\/[^\s<>]*?(?:[?&](?:key|api[-_]?key|token|access_token|auth|signature)=|[^\s/@]+@))/i;
export const safeText = (s: string) =>
  !sensitiveText.test(s) && !secretInProse.test(s);
const sensitiveText =
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:^|\s)Bearer\s+[\w.=+-]{8,}|(?:^|\b)(?:sk_live_|ghp_|github_pat_|AKIA|CG-)[A-Za-z0-9_-]{12,}|did:privy:|(?:^|[ "'(])(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|(?:^|[^\w-])eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]+\.[\w-]+|\b[A-Za-z0-9+/]{170,}={0,2}(?:$|\s))/i;
export function publicOnly(value: unknown, depth = 0): void {
  ensure(depth < 55, "UNSAFE_EXPORT_DEPTH");
  if (typeof value === "string") {
    ensure(safeText(value), "SENSITIVE_EXPORT_VALUE");
    if (/^(?:https?|wss?):\/\//i.test(value)) {
      const u = new URL(value);
      ensure(
        (u.protocol === "https:" || value === "http://localhost:3000") &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash,
        "PRIVATE_OR_UNSAFE_URL",
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    ensure(
      !(
        (value.length === 32 || value.length === 64) &&
        value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      ),
      "POSSIBLE_KEY_BYTES",
    );
    for (const v of value) publicOnly(v, depth + 1);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      ensure(
        (!suspiciousKey.test(k.replace(/[-_ ]/g, "")) ||
          (k === "email" && typeof v === "boolean")) &&
          !credentialField.test(k) &&
          !["__proto__", "prototype", "constructor"].includes(k),
        "SENSITIVE_EXPORT_FIELD",
      );
      ensure(!sensitiveText.test(k), "SENSITIVE_EXPORT_FIELD");
      publicOnly(v, depth + 1);
    }
  }
}
export function json(name: string): unknown {
  const parsed: unknown = JSON.parse(file(name).toString("utf8"));
  publicOnly(parsed);
  return parsed;
}
export function matchFiles(map: Record<string, string>) {
  for (const [name, digest] of Object.entries(map)) {
    ensure(
      HashSchema.parse(digest) === sha(file(name)),
      "SOURCE_DIGEST_MISMATCH",
    );
  }
}
const sourcePaths = [
  "apps",
  "packages",
  "tools",
  "test-vectors",
  "crates",
  "programs",
  "proofs",
  "examples",
  ".github/workflows",
  "config",
  ".dockerignore",
  ".env.example",
  ".gitignore",
  "Dockerfile.web",
  "Dockerfile.worker",
  "railway.web.toml",
  "railway.worker.toml",
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "Cargo.lock",
  "Cargo.toml",
  "rust-toolchain.toml",
  "tsconfig.json",
];
const git = (...args: string[]) =>
  execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
function sourceFiles(list: string) {
  return list
    .split("\0")
    .filter((f) => f && !f.endsWith(".md"))
    .sort();
}
export function checkProofRevision(
  commit: string,
  inputs: Record<string, string>,
) {
  sha1.parse(commit);
  ensure(
    git("rev-parse", "--is-shallow-repository").trim() === "false",
    "FULL_HISTORY_REQUIRED",
  );
  git("merge-base", "--is-ancestor", commit, "HEAD");
  const tree = git(
    "ls-tree",
    "-r",
    "-z",
    commit,
    "--",
    ...Object.keys(inputs),
  ).split("\0");
  const entries = new Map(
    tree.filter(Boolean).map((line) => {
      const [meta, name] = line.split("\t");
      return [name, meta.split(" ")[2]];
    }),
  );
  for (const path of Object.keys(inputs)) {
    const raw = file(path);
    const blob = createHash("sha1")
      .update("blob " + raw.length + "\0")
      .update(raw)
      .digest("hex");
    ensure(entries.get(path) === blob, "PROOF_REVISION_MISMATCH");
  }
}
export function sourceFingerprint(commit: string, requireHistory = false) {
  sha1.parse(commit);
  const extra = sourceFiles(
    git(
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ...sourcePaths,
    ),
  );
  ensure(extra.length === 0, "UNTRACKED_SOURCE_INPUT");
  const paths = sourceFiles(git("ls-files", "-z", "--", ...sourcePaths));
  ensure(
    paths.length >= 200 && paths.includes("tools/check-evidence.ts"),
    "SOURCE_INVENTORY_MISSING",
  );
  const entries = paths.map((p) => [p, sha(file(p))]);
  // The application CI checkout may be shallow. Still validate every byte
  // using the reviewed digest. Also compare Git history when it is available.
  const full = git("rev-parse", "--is-shallow-repository").trim() === "false";
  ensure(full || !requireHistory, "FULL_HISTORY_REQUIRED");
  if (full) {
    ensure(
      git("rev-parse", commit + "^{commit}").trim() === commit,
      "UNKNOWN_SOURCE_COMMIT",
    );
    git("merge-base", "--is-ancestor", commit, "HEAD");
    const changed = sourceFiles(
      git("diff", "--name-only", "-z", commit, "--", ...sourcePaths),
    );
    ensure(changed.length === 0, "SOURCE_CHANGED_SINCE_REVIEW");
  }
  return { sha256: sha(JSON.stringify(entries)), files: entries.length };
}

const previewWidths: Record<string, number> = {
  "artifacts/demo/home-light.png": 1440,
  "artifacts/demo/home-dark.png": 1440,
  "artifacts/demo/draft-desktop.png": 1366,
  "artifacts/demo/draft-mobile.png": 390,
  "artifacts/demo/holdings-isolated.png": 1280,
  "artifacts/demo/review-isolated.png": 1280,
};
export const previewFiles = Object.keys(previewWidths);
const documentation = [
  "README.md",
  "docs/acceptance.md",
  "docs/demo-script.md",
  "docs/integrator-guide.md",
  "docs/protocol-v1.md",
  "docs/program-tests.md",
  "docs/toolchain-lock.md",
  "docs/data-semantics.md",
  "docs/market-capacity.md",
  "docs/preflight.md",
  "docs/funding.md",
  "docs/deployment.md",
  "docs/worker-runbook.md",
  "docs/verification.md",
  "examples/cli/README.md",
  "examples/sdk/README.md",
  ".env.example",
];
const evidenceFiles = [
  "preflight",
  "public-devnet-probe",
  "extraction-probe",
  "program-local",
  "launch-rehearsal-local",
  "deployment-local",
  "bootstrap-local",
  "service-local",
  "browser-local",
  "worker-local",
  "restore-local",
  "cli-local",
  "hosting-gate",
  "transaction-capacity",
  "devnet/setup",
  "devnet/cli",
  "devnet/owner-exits",
  "proof-status",
  "release-manifest",
  "acceptance",
].map((n) => "artifacts/" + n + ".json");
export const liveFiles = [
  "config/devnet.json",
  "config/launch-input.json",
  "config/launch-budget.json",
  "config/benchmarks.json",
  "artifacts/bootstrap-manifest.json",
  "artifacts/devnet/execution.json",
  "artifacts/devnet/journeys.json",
  "artifacts/devnet/planner.json",
  "artifacts/devnet/review.json",
];
function checkPng(data: Buffer, width: number) {
  ensure(
    data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
      data.readUInt32BE(16) === width &&
      data.readUInt32BE(20) > 600,
    "INVALID_SCREENSHOT",
  );
  let end = 8;
  let last = "";
  while (end < data.length) {
    const size = data.readUInt32BE(end);
    last = data.toString("ascii", end + 4, end + 8);
    ensure(!["eXIf", "iTXt", "zTXt", "tEXt"].includes(last), "PNG_METADATA");
    end += size + 12;
  }
  ensure(end === data.length && last === "IEND", "INVALID_SCREENSHOT_END");
}

export function reviewedLiveFiles(tracked: string[], live: boolean) {
  const present = new Set(tracked);
  const launch = liveFiles.slice(0, 5);
  const staged = liveFiles.filter((p) => present.has(p));
  if (live)
    ensure(staged.length === liveFiles.length, "INCOMPLETE_LIVE_EXPORT");
  // The protected deployment workflow first runs local CI on the launch
  // bundle. Journey recordings and public links can arrive later.
  if (staged.some((p) => p !== "config/launch-input.json"))
    ensure(
      launch.every((p) => present.has(p)),
      "INCOMPLETE_LAUNCH_BUNDLE",
    );
  return staged;
}

export function inventory(live: boolean) {
  const tracked = git("ls-files", "-z", "--", "artifacts", "config")
    .split("\0")
    .filter(Boolean);
  const all = [
    ...documentation,
    ...evidenceFiles,
    ...previewFiles,
    ...reviewedLiveFiles(tracked, live),
  ].sort();
  const allowed = new Set([
    ...all,
    "artifacts/evidence-index.json",
    "config/launch-budget.example.json",
    "config/launch-input.example.json",
    "config/devnet.schema.json",
  ]);
  ensure(
    tracked.every((p) => allowed.has(p)),
    "UNREVIEWED_TRACKED_ARTIFACT",
  );
  const entries = all.map((path) => {
    const data = file(path);
    if (path.endsWith(".json")) json(path);
    else if (path.endsWith(".png")) checkPng(data, previewWidths[path]);
    else {
      const text = data.toString("utf8");
      ensure(safeText(text), "DOC_EXPORT_RISK");
      if (path === ".env.example") {
        for (const line of text.split("\n")) {
          const [key, ...v] = line.split("=");
          if (
            !line.startsWith("#") &&
            /SECRET|TOKEN|API_KEY|KEY_B64|KEYPAIR_PATH|ACCESS_KEY|KEY_PATH|RPC_URL|WS_URL/.test(
              key,
            )
          )
            ensure(v.join("=") === "", "NONEMPTY_CREDENTIAL_TEMPLATE");
        }
      }
    }
    return { path, bytes: data.length, sha256: sha(data) };
  });
  return { version: 1, algorithm: "sha256", entries };
}
