// Exercise the actual Privy build without using a developer's .env files or
// overwriting their production .next output. No wallet is created or connected.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const temp = join(root, ".tools");
mkdirSync(temp, { recursive: true });
const stage = mkdtempSync(join(temp, "wallet-"));
const publicId = "cofflinetest0000000000000";
try {
  for (const dir of [
    "app",
    "lib",
    "components",
    "package.json",
    "tsconfig.json",
    "next.config.ts",
  ])
    cpSync(join(root, "apps/web", dir), join(stage, dir), { recursive: true });
  const env: Record<string, string> = {
    NEXT_PUBLIC_PRIVY_APP_ID: publicId,
    NEXT_PUBLIC_PRIVY_CLIENT_ID: "",
    NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3247",
    NEXT_PUBLIC_SOLANA_CLUSTER: "devnet",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "CI",
    "PLAYWRIGHT_BROWSERS_PATH",
    "LANG",
  ])
    if (process.env[key]) env[key] = process.env[key]!;
  const names = readFileSync(join(root, ".env.example"), "utf8")
    .split(/\r?\n/)
    .filter(
      (line) =>
        /^[A-Z][A-Z_0-9]*=/.test(line) && !line.startsWith("NEXT_PUBLIC_"),
    )
    .map((line) => line.split("=")[0]);
  assert(
    names.includes("PRIVY_APP_SECRET") &&
      names.includes("WORKER_SHARED_SECRET") &&
      names.includes("COINGECKO_PRO_API_KEY"),
  );
  const marker = "folio" + randomBytes(20).toString("hex");
  const build = Bun.spawnSync(
    ["bun", "--no-env-file", "--bun", "next", "build"],
    {
      cwd: stage,
      env: {
        ...env,
        ...Object.fromEntries(names.map((name, i) => [name, marker + i])),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  assert(
    !build.stdout.includes(marker) && !build.stderr.includes(marker),
    "A synthetic private value appeared in build output",
  );
  if (!build.success)
    throw Error(
      "Wallet build failed. " +
        (build.stdout.toString() + build.stderr.toString()).slice(-2000),
    );
  const files = (dir: string) => {
    const parent = join(stage, ".next", dir);
    return readdirSync(parent, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile())
      .map((file) => join(file.parentPath, file.name));
  };
  const assets = files("static");
  const pages = files("server/app").filter((name) =>
    /\.(html|rsc|body|txt|json)$/.test(name),
  );
  const testBridge = [
    "validatorTest",
    "validatorRpc",
    "validatorSign",
    "isolated.test.token",
    "Unexpected test genesis",
  ];
  assert(assets.length && pages.length, "Browser build is missing");
  let configured = false;
  for (const file of [...assets, ...pages]) {
    const bytes = readFileSync(file);
    assert(
      !bytes.includes(marker),
      "Private setting in browser output " + basename(file),
    );
    assert(
      !testBridge.some((value) => bytes.includes(value)),
      "Test wallet code in browser output " + basename(file),
    );
    if (bytes.includes(publicId)) configured = true;
  }
  assert(
    configured,
    "The public Privy app ID was not compiled into this build",
  );
  console.log(
    "No private markers from",
    names.length,
    "settings in",
    assets.length,
    "assets or",
    pages.length,
    "prerendered payloads",
  );
  const run = Bun.spawnSync(
    [
      join(root, "node_modules/.bin/playwright"),
      "test",
      "-c",
      "apps/web/playwright.config.ts",
    ],
    {
      cwd: root,
      env: { ...env, FOLIOCASH_TEST_WALLET_STAGE: basename(stage) },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (!run.success) process.exitCode = run.exitCode || 1;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
