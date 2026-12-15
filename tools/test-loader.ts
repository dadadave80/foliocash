import { createHash } from "node:crypto";
import { Keypair, TransactionMessage } from "@solana/web3.js";
import { uploadMessage, uploadSteps } from "./bootstrap/loader";

// Only the reproducible fixture belongs in this offline exercise.
const root = "target/test-program/fixture/";
const bytes = await Bun.file(root + "foliocash.so").bytes();
const build = await Bun.file(root + "build.json").json();
if (
  build.fixture !== true ||
  createHash("sha256").update(bytes).digest("hex") !== build.sha256
)
  throw Error(
    "Expected the intact test-only build. Run bun run test:program first.",
  );

const id = () => Keypair.generate().publicKey.toBase58();
const roles = { authority: id(), program: id(), buffer: id() };
function sample(rate: bigint) {
  const rent = (size: number) => String(BigInt(128 + size) * rate);
  const steps = uploadSteps(roles, bytes, {
    buffer: rent(37 + bytes.length),
    program: rent(36),
  });
  const transactions = steps.map((step) => {
    // Compiling coalesces a signer's privileges across instructions. Retain
    // original account flags for comparison to the native loader API.
    const { message } = uploadMessage(step, roles, id());
    const { instructions } = TransactionMessage.decompile(message);
    if (instructions.length !== step.instructions.length + 2)
      throw Error("Unexpected deployment instruction count");
    return [...instructions.slice(0, 2), ...step.instructions].map((ix) => ({
      programId: ix.programId.toBase58(),
      keys: ix.keys.map((k) => ({ ...k, pubkey: k.pubkey.toBase58() })),
      data: ix.data.toString("hex"),
    }));
  });
  return { ...roles, payer: roles.authority, transactions };
}
const run = Bun.spawnSync(
  [
    "cargo",
    "run",
    "--offline",
    "--locked",
    "--manifest-path",
    "tools/loader-svm/Cargo.toml",
  ],
  {
    stdin: Buffer.from(JSON.stringify([sample(6960n), sample(2575n)])),
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CARGO_HOME: process.env.CARGO_HOME,
      RUSTUP_HOME: process.env.RUSTUP_HOME,
      TMPDIR: process.env.TMPDIR,
      RUST_LOG: "error",
    },
  },
);
if (!run.success) throw Error("Isolated deployment test failed");
