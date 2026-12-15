/** This harness owns its validator, sockets, test keys and genesis. It accepts no network parameters. */
import assert from "node:assert/strict";
import { createHash, randomInt } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import { CpmmConfigInfoLayout } from "@raydium-io/raydium-sdk-v2";
import {
  CPMM_PROGRAM,
  DEVNET_GENESIS_HASH,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
} from "@foliocash/contracts";
import { type DevnetRpc } from "@foliocash/sdk";
import { connectLocalValidator } from "../program-tests/loopback";
import { validatorBinary } from "../program-tests/validator-binary";
import { CPMM_SHA256, verifyCpmm } from "../program-tests/gate-evidence";
import { verifyProgram } from "../../apps/worker/src/launch";
import { InputSchema } from "../bootstrap/input";
import { metadataId } from "../bootstrap/mints";
import { feeConfig } from "../bootstrap/funding";
import sample from "../../artifacts/public-devnet-probe.json";

const metadataHash =
  "bb0842f6d5740eabe8f9fb3b723b9ecd89cadf9f48ef9ad6a9dc6cfa8a9658e4";
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const sha = (s: Uint8Array | string) =>
  createHash("sha256").update(s).digest("hex");
const disposable = () => Keypair.generate().publicKey.toBase58();
async function seed(tmp: string) {
  const payer = Keypair.fromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 1),
    ),
    issuer = Keypair.generate(),
    creator = Keypair.generate(),
    reserve = Keypair.generate();
  const metadata = resolve(".tools/program-data/metaplex-devnet.so");
  const cpmm = resolve(".tools/program-data/raydium-devnet.so");
  const program = resolve("target/test-program/fixture/foliocash.so");
  assert.equal(
    sha(await readFile(metadata)),
    metadataHash,
    "Run bash tools/fetch-metadata.sh",
  );
  assert.equal(
    sha(await readFile(cpmm)),
    CPMM_SHA256,
    "Run bash tools/fetch-cpmm.sh",
  );
  const sidecar = await Bun.file(
    "target/test-program/fixture/build.json",
  ).json();
  const binary = await readFile(program);
  const x = InputSchema.parse({
    programAddress: disposable(),
    programSha256: sha(binary),
    genesisHash: DEVNET_GENESIS_HASH,
    bootstrapAuthority: payer.publicKey.toBase58(),
    liquidityAuthority: creator.publicKey.toBase58(),
    mintAuthority: issuer.publicKey.toBase58(),
    testReserveOwner: reserve.publicKey.toBase58(),
    upgradeAuthority: disposable(),
    planner: disposable(),
    grantTreasury: disposable(),
    relayer: disposable(),
    testReservePerSource: "5000000000",
    claimLimit: "50",
    relayerBudgetLamports: "10000",
    maxAttemptFeeLamports: "10000",
    ammConfigIndex: 0,
  });
  assert.deepEqual(sidecar, {
    fixture: true,
    bootstrapAuthority: x.bootstrapAuthority,
    sha256: x.programSha256,
  });
  const dir = join(tmp, "accounts");
  await mkdir(dir, { mode: 0o700 });
  const genesisAccount = async (
    pubkey: string,
    owner: string,
    data: Buffer,
    lamports: bigint,
  ) => {
    const body = JSON.stringify({
      pubkey,
      account: {
        owner,
        data: [data.toString("base64"), "base64"],
        executable: false,
        space: data.length,
        rentEpoch: 0,
        lamports: "GENESIS_AMOUNT",
      },
    }).replace('"GENESIS_AMOUNT"', String(lamports));
    await writeFile(join(dir, pubkey + ".json"), body, { mode: 0o600 });
  };
  await genesisAccount(
    x.liquidityAuthority,
    SYSTEM_PROGRAM,
    Buffer.alloc(0),
    2_000_000_000n,
  );
  const fees = sample.feeConfig;
  const [config, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("amm_config"), Buffer.from([0, 0])],
    new PublicKey(CPMM_PROGRAM),
  );
  assert.equal(config.toBase58(), feeConfig(x.ammConfigIndex));
  assert.equal(config.toBase58(), fees.address);
  // Only authority, rate and fee accounts are genesis fixtures. Every token,
  // allocation, metadata item, pool, reserve, LP and lookup table is created by a transaction.
  const info = Buffer.alloc(CpmmConfigInfoLayout.span);
  info.set(
    createHash("sha256").update("account:AmmConfig").digest().subarray(0, 8),
  );
  info[8] = bump;
  info.writeBigUInt64LE(BigInt(fees.tradeFeeRate), 12);
  info.writeBigUInt64LE(BigInt(fees.protocolFeeRate), 20);
  info.writeBigUInt64LE(BigInt(fees.fundFeeRate), 28);
  info.writeBigUInt64LE(BigInt(fees.createPoolFee), 36);
  info.set(new PublicKey(disposable()).toBuffer(), 44);
  info.set(new PublicKey(disposable()).toBuffer(), 76);
  info.writeBigUInt64LE(BigInt(fees.creatorFeeRate), 108);
  info.writeBigUInt64LE(BigInt(fees.creatorFeeShareRate), 116);
  await genesisAccount(fees.address, CPMM_PROGRAM, info, 10_000_000n);
  const fee = Buffer.alloc(165);
  fee.set(NATIVE_MINT.toBuffer());
  fee.set(new PublicKey(disposable()).toBuffer(), 32);
  fee[108] = 1;
  fee.writeUInt32LE(1, 109);
  fee.writeBigUInt64LE(10_000_000n, 113);
  await genesisAccount(fees.feeAccount, TOKEN_PROGRAM, fee, 10_000_000n);
  return {
    x,
    payer,
    issuer,
    creator,
    reserve,
    cpmm,
    program,
    metadata,
    dir,
    bytes: binary.length,
  };
}

async function connect(
  url: string,
  child: Bun.Subprocess,
  lab: Awaited<ReturnType<typeof seed>>,
) {
  let rpc: DevnetRpc | undefined,
    genesis = "";
  const alive = () =>
    assert.equal(child.exitCode, null, "Local bootstrap validator stopped");
  for (let i = 0; i < 150; i++) {
    alive();
    try {
      const result = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "getGenesisHash",
          params: [],
        }),
        redirect: "error",
        signal: AbortSignal.timeout(1500),
      });
      const body = (await result.json()) as { result?: string };
      if (body.result) {
        genesis = body.result;
        break;
      }
    } catch {
      /* The loopback port is still coming up. */
    }
    await Bun.sleep(200);
  }
  assert(genesis && genesis !== DEVNET_GENESIS_HASH);
  rpc = await connectLocalValidator(url, genesis, alive);
  // Genesis bootstrap can answer RPC while its first bank still rejects
  // execution of the bundled SPL programs. Require a post-genesis bank.
  for (let i = 0; i < 100; i++) {
    const current = await rpc.request("getSlot", [{ commitment: "finalized" }]);
    if (BigInt(String(current)) > 2n) break;
    assert(i < 99, "No post-genesis bank");
    await Bun.sleep(100);
  }
  const { x, bytes } = lab;
  const executable = {
    address: x.programAddress,
    programData: PublicKey.findProgramAddressSync(
      [new PublicKey(x.programAddress).toBuffer()],
      loader,
    )[0].toBase58(),
    bytes,
    slot: "0",
    upgradeAuthority: x.upgradeAuthority,
    sha256: x.programSha256,
  };
  await verifyProgram(rpc, executable);
  const { contextSlot: cpmmRead, ...cpmmState } = await verifyCpmm(rpc);
  const m = await rpc.getAccount(metadataId.toBase58(), {
    commitment: "finalized",
  });
  assert(m?.executable, "Missing Metaplex executable");
  const simulate = rpc.simulate.bind(rpc);
  rpc.simulate = async (bytes, opts) => {
    const s = await simulate(bytes, opts);
    if (s.err)
      console.error("LOCAL simulation rejection", s.err, s.logs?.slice(-20));
    return s;
  };
  return {
    ...lab,
    rpc,
    anotherReader: () => connectLocalValidator(url, genesis, alive),
    genesis,
    executable,
    cpmmRead,
    cpmmState,
    metadataHash,
  };
}
export type Lab = Awaited<ReturnType<typeof connect>> & {
  tmp: string;
  validatorSha256: string;
};
export async function withBootstrapValidator<T>(run: (lab: Lab) => Promise<T>) {
  const tmp = await mkdtemp(join(tmpdir(), "foliocash-bootstrap-"));
  try {
    const lab = await seed(tmp);
    const { x } = lab,
      port = randomInt(41000, 44750),
      url = "http://127.0.0.1:" + port;
    const validator = await validatorBinary();
    const child = Bun.spawn(
      [
        validator.path,
        "--log",
        "--config",
        join(tmp, "isolated.yml"),
        "--ledger",
        join(tmp, "ledger"),
        "--url",
        url,
        "--bind-address",
        "127.0.0.1",
        "--rpc-port",
        String(port),
        "--faucet-port",
        String(port + 2),
        "--gossip-port",
        String(port + 3),
        "--dynamic-port-range",
        port + 4 + "-" + (port + 204),
        "--ticks-per-slot",
        "16",
        "--mint",
        x.bootstrapAuthority,
        "--upgradeable-program",
        x.programAddress,
        lab.program,
        x.upgradeAuthority,
        "--upgradeable-program",
        CPMM_PROGRAM,
        lab.cpmm,
        disposable(),
        "--bpf-program",
        metadataId.toBase58(),
        lab.metadata,
        "--account-dir",
        lab.dir,
      ],
      {
        cwd: tmp,
        env: { PATH: process.env.PATH, TMPDIR: tmp },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stdout = new Response(child.stdout).text(),
      stderr = new Response(child.stderr).text();
    try {
      return await run({
        ...(await connect(url, child, lab)),
        tmp,
        validatorSha256: validator.sha256,
      });
    } catch (e) {
      if (child.exitCode !== null)
        console.error((await stdout).slice(-800), (await stderr).slice(-1400));
      throw e;
    } finally {
      if (child.exitCode === null) child.kill("SIGINT");
      await Promise.race([child.exited, Bun.sleep(5000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      await Promise.all([stdout, stderr]);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
