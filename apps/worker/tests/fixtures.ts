// Isolated execution and restart fixtures only. Never connect synthetic signers to a network.
import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TOKEN_PROGRAM,
  DEVNET_GENESIS_HASH,
  LaunchBudgetSchema,
  STARTER_AMOUNTS,
} from "@foliocash/contracts";
import {
  registry,
  signer,
  planner,
  payer,
  mandate,
  owner,
  execute,
  key,
} from "../../../packages/sdk/tests/fixtures";
import { decodeTransaction, deriveAta } from "@foliocash/sdk";
import { Jobs, type AttemptIntent, type Funding } from "../src/jobs";

export const r = registry(),
  treasury = signer("grants");
export const b = LaunchBudgetSchema.parse({
  version: 1,
  genesisHash: DEVNET_GENESIS_HASH,
  registryHash: r.registryHash,
  planner: planner.publicKey.toBase58(),
  grantTreasury: treasury.publicKey.toBase58(),
  relayer: payer.publicKey.toBase58(),
  bootstrapAuthority: key("bootstrap"),
  mintAuthority: key("mint"),
  upgradeAuthority: key("upgrade"),
  liquidityAuthority: key("lp"),
  claimLimit: "2",
  sourceAmounts: STARTER_AMOUNTS,
  sourceBudgets: ["1000000000", "1000000000", "1000000000"],
  lifecycleLamports: "6635025",
  grantLamports: "9952538",
  grantFeeAndRentLamports: "3022900",
  grantBudgetLamports: "25950876",
  maxAttemptFeeLamports: "10000",
  relayerBudgetLamports: "20000",
});
export const funds: Funding = {
  native: b.grantBudgetLamports,
  sources: b.sourceBudgets,
};
export const principal = {
  userHash: "1".repeat(64),
  owner: owner.publicKey.toBase58(),
};
export const other = {
  userHash: "2".repeat(64),
  owner: signer("other").publicKey.toBase58(),
};
export const validity = {
  blockhash: key("latest"),
  lastValidBlockHeight: "160",
  contextSlot: "111",
};
export function attempt(): AttemptIntent {
  return {
    mandate: mandate(r),
    params: execute(1),
    snapshot: {
      id: "test",
      fetchedAt: Date.now(),
      accountDigest: "2".repeat(64),
      contextSlot: "100",
      registryHash: r.registryHash,
      referenceObservationIds: ["a", "b", "c"],
    },
  };
}
const cleanup: { file: string; stores: Jobs[] }[] = [];
export function db(budget = b) {
  const dir = mkdtempSync(join(tmpdir(), "folio-worker-")),
    file = join(dir, "test.sqlite");
  const jobs = new Jobs(file, budget, "initialize"),
    stores = [jobs];
  cleanup.push({ file: dir, stores });
  return {
    file,
    jobs,
    reopen() {
      const resumed = new Jobs(file, budget);
      stores.push(resumed);
      return resumed;
    },
  };
}
afterEach(() => {
  for (const { file, stores } of cleanup.splice(0)) {
    for (const s of stores) s.close();
    rmSync(file, { recursive: true, force: true });
  }
});

export function committedGrant(bytes: Uint8Array) {
  const keys = decodeTransaction(bytes).message.staticAccountKeys.map((k) =>
    k.toBase58(),
  );
  const preBalances = keys.map(() => "0"),
    postBalances = [...preBalances];
  const ataRent = 754_475n;
  for (const { mint } of r.sources) {
    const i = keys.indexOf(deriveAta(b.grantTreasury, mint));
    preBalances[i] = postBalances[i] = String(ataRent);
  }
  for (const mint of [...r.sources.map((s) => s.mint), r.settlementMint])
    postBalances[keys.indexOf(deriveAta(principal.owner, mint))] =
      String(ataRent);
  preBalances[0] = "40000000";
  postBalances[0] = String(
    40000000n - BigInt(b.grantLamports) - 4n * ataRent - 5000n,
  );
  postBalances[keys.indexOf(principal.owner)] = b.grantLamports;
  const token = (mint: string, owner: string, amount: string) => ({
    mint,
    owner,
    accountIndex: String(keys.indexOf(deriveAta(owner, mint))),
    programId: TOKEN_PROGRAM,
    uiTokenAmount: { amount, decimals: "6" },
  });
  return {
    slot: "150",
    transaction: [Buffer.from(bytes).toString("base64"), "base64"],
    meta: {
      err: null,
      fee: "5000",
      preBalances,
      postBalances,
      preTokenBalances: r.sources.map((s, i) =>
        token(s.mint, b.grantTreasury, b.sourceAmounts[i]),
      ),
      postTokenBalances: [
        ...r.sources.flatMap((s, i) => [
          token(s.mint, principal.owner, b.sourceAmounts[i]),
          token(s.mint, b.grantTreasury, "0"),
        ]),
        token(r.settlementMint, principal.owner, "0"),
      ],
    },
  };
}
