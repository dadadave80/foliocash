// Synthetic identities only. This independent fixture writer uses absolute offsets
// and deliberately imports neither implementation of the FolioCash codec.
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
const hash = (x: string | Buffer) => createHash("sha256").update(x).digest();
const key = (n: number) => new PublicKey(hash("test-only-" + n));
const program = key(1),
  owner = key(2),
  planner = key(3),
  recipient = key(4),
  settlement = key(5);
const token = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ata = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const cpmm = new PublicKey("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb");
const [authority, authorityBump] = PublicKey.findProgramAddressSync(
  [Buffer.from("vault_and_lp_mint_auth_seed")],
  cpmm,
);
const [registry, rb] = PublicKey.findProgramAddressSync(
  [Buffer.from("registry"), Buffer.from([1, 0])],
  program,
);
const nonce = Buffer.from("00112233445566778899aabbccddeeff", "hex");
const [mandate, mb] = PublicKey.findProgramAddressSync(
  [Buffer.from("mandate"), owner.toBuffer(), nonce],
  program,
);
const recipientAta = getAssociatedTokenAddressSync(settlement, recipient, true);
const max = 18446744073709551615n;
const payload = Buffer.alloc(747);
payload.set([1, 0, 1, 3]);
[token, ata, cpmm, authority, settlement].forEach((k, i) =>
  payload.set(k.toBytes(), 4 + 32 * i),
);
payload[164] = 6;
for (let i = 0; i < 3; i++) {
  const start = 165 + i * 194,
    base = 10 + i * 5;
  payload.set(key(base).toBytes(), start);
  payload[start + 32] = 6;
  [key(base + 1), key(6), key(base + 2), key(base + 3), key(base + 4)].forEach(
    (k, j) => payload.set(k.toBytes(), start + 33 + 32 * j),
  );
  payload[start + 193] = i % 2;
}
const digest = hash(payload);
const reg = Buffer.concat([
  Buffer.from("FLCREG01"),
  Buffer.from([1, rb]),
  program.toBuffer(),
  digest,
  payload,
]);
const create = Buffer.alloc(115);
create.set([0, 1]);
create.set(nonce, 2);
create[18] = 1;
create.writeBigUInt64LE(100n, 19);
create.writeBigUInt64LE(5n, 27);
create.writeBigInt64LE(9223372036854775807n, 35);
[max, 2n, 3n, 0n, 0n, 1n, 88n, 7n, 11n].forEach((n, i) =>
  create.writeBigUInt64LE(n, 43 + i * 8),
);
const min = Buffer.from(create);
min[18] = 0;
min.writeBigInt64LE(-9223372036854775808n, 35);
const account = Buffer.alloc(388);
account.write("FLCMAND1");
account.set([1, mb], 8);
account.set(nonce, 10);
[program, owner, planner, recipient, recipientAta, registry].forEach((k, i) =>
  account.set(k.toBytes(), 26 + 32 * i),
);
account.set(digest, 218);
account.set(create.subarray(19, 43), 250);
account[274] = 1;
account.set(create.subarray(43), 275);
account.writeBigUInt64LE(max, 379);
const completed = Buffer.from(account);
completed[387] = 1;
completed.writeBigUInt64LE(105n, 347);
completed.writeBigUInt64LE(123n, 355);
const cancelled = Buffer.from(account);
cancelled[387] = 2;
function execute(n: number) {
  const buf = Buffer.alloc(20 + 17 * n);
  buf.set([1, 1]);
  buf.writeBigUInt64LE(max, 2);
  buf.writeBigUInt64LE(max - 1n, 10);
  buf.set([n === 3 ? 1 : 0, n], 18);
  for (let i = 0; i < n; i++) {
    buf[20 + i * 17] = [2, 0, 1][i];
    buf.writeBigUInt64LE([max, 10n, 1n][i], 21 + i * 17);
    buf.writeBigUInt64LE([0n, 4n, 1n][i], 29 + i * 17);
  }
  return buf;
}
const ix = {
  create,
  createMinTime: min,
  execute1: execute(1),
  execute2: execute(2),
  execute3: execute(3),
  cancel: Buffer.from([2, 1]),
  recover: Buffer.from([3, 1, 2, 1]),
  initialize: Buffer.concat([Buffer.from([4, 1]), payload]),
};
const mutate = (b: Buffer, i: number, n: number) => {
  const x = Buffer.from(b);
  x[i] = n;
  return x;
};
const hex = (obj: Record<string, Buffer>) =>
  Object.fromEntries(
    Object.entries(obj).map(([k, b]) => [k, b.toString("hex")]),
  );
const out = {
  scope: "Synthetic codec vectors only",
  authority: authority.toBase58(),
  authorityBump,
  program: program.toBase58(),
  mandate: mandate.toBase58(),
  registry: registry.toBase58(),
  registryHash: digest.toString("hex"),
  instructions: hex(ix),
  accounts: hex({ registry: reg, active: account, completed, cancelled }),
  invalid: hex({
    empty: Buffer.alloc(0),
    truncated: create.subarray(0, 114),
    extra: Buffer.from([2, 1, 0]),
    badTag: Buffer.from([99, 1]),
    version: Buffer.from([2, 2]),
    mode: mutate(create, 18, 2),
    floor: mutate(create, 75, 1),
    kind: mutate(ix.execute1, 18, 2),
    count: mutate(ix.execute1, 19, 0),
    duplicate: mutate(ix.execute3, 37, 2),
    badIndex: mutate(ix.execute1, 20, 3),
    badBoolean: Buffer.from([3, 1, 0, 2]),
    badRegistry: mutate(ix.initialize, 4, 0),
    badDirection: mutate(ix.initialize, 360, 2),
  }),
};
await Bun.write(
  import.meta.dir + "/v1.json",
  JSON.stringify(out, null, 2) + "\n",
);
