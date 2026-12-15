import { expect, test } from "bun:test";
import { AddressLookupTableProgram, PublicKey } from "@solana/web3.js";
import { z } from "zod";
import {
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  DEVNET_GENESIS_HASH,
  TOKEN_PROGRAM,
  U64_MAX,
  encodeRegistry,
  registryRoles,
} from "@foliocash/contracts";
import {
  copyAddresses,
  copyScope,
  launchPins,
  validateCopy,
} from "../program-tests/launch-copy";

// Use only tracked, signed launch pins. Pool bytes model copy framing only.
const pins = await launchPins();
const r = pins.launch.config.registry;
const table = r.clientMetadata!.lookupTableAddress!;
const roles = [r.address, ...registryRoles(r)];
const supplies = z
  .array(z.object({ address: z.string(), supply: z.string() }))
  .parse(pins.launch.report.mints);
const supply = (mint: string) =>
  BigInt(supplies.find((s) => s.address === mint)!.supply);
const key = (address: string) => new PublicKey(address).toBytes();
function row(address: string, owner: string, data: Uint8Array) {
  return {
    address,
    owner,
    lamports: "50000000",
    executable: false,
    data: Buffer.from(data).toString("base64"),
  };
}
function lookup(addresses: string[]) {
  const data = Buffer.alloc(56 + 32 * addresses.length);
  data.writeUInt32LE(1);
  data.writeBigUInt64LE(U64_MAX, 4);
  data.writeBigUInt64LE(7n, 12);
  addresses.forEach((a, i) => data.set(key(a), 56 + i * 32));
  return row(table, AddressLookupTableProgram.programId.toBase58(), data);
}
function mint(address: string, amount = supply(address)) {
  const data = Buffer.alloc(82);
  data.writeBigUInt64LE(amount, 36);
  data[44] = 6;
  data[45] = 1;
  return row(address, TOKEN_PROGRAM, data);
}
function vault(address: string, mint: string) {
  const data = Buffer.alloc(165);
  data.set(key(mint));
  data.set(key(CPMM_AUTHORITY), 32);
  data.writeBigUInt64LE(5000n, 64);
  data[108] = 1;
  return row(address, TOKEN_PROGRAM, data);
}
const first = r.sources[0];
const accounts = [
  row(r.address, r.programAddress, encodeRegistry(r)),
  lookup(roles),
  mint(r.settlementMint),
  ...r.sources.flatMap((s) => [
    mint(s.mint),
    row(s.pool, CPMM_PROGRAM, Buffer.alloc(637)),
    vault(s.sourceVault, s.mint),
    vault(s.settlementVault, r.settlementMint),
    row(s.observation, CPMM_PROGRAM, Buffer.alloc(4075)),
  ]),
  row(first.ammConfig, CPMM_PROGRAM, Buffer.alloc(236)),
];
const copy = {
  scope: copyScope,
  genesisHash: DEVNET_GENESIS_HASH,
  slot: "9",
  registryHash: r.registryHash,
  programSha256: pins.input.programSha256,
  accounts,
};
function replace(address: string, patch: Partial<(typeof accounts)[number]>) {
  return {
    ...copy,
    accounts: accounts.map((a) =>
      a.address === address ? { ...a, ...patch } : a,
    ),
  };
}
function reject(value: unknown) {
  expect(() => validateCopy(value, pins)).toThrow();
}
function corrupt(address: string, edit: (data: Buffer) => void) {
  const data = Buffer.from(
    accounts.find((a) => a.address === address)!.data,
    "base64",
  );
  edit(data);
  reject(replace(address, { data: data.toString("base64") }));
}

test("only the 19 public market accounts are copied at a single slot", () => {
  const checked = validateCopy(copy, pins);
  expect(checked.accounts).toHaveLength(19);
  expect(copyAddresses(r)).toEqual(accounts.map((a) => a.address));
  expect(checked.accounts.every((a) => a.contextSlot === copy.slot)).toBe(true);
  expect(checked.registry.registryHash).toBe(r.registryHash);
  expect(checked.programSha256).toBe(pins.input.programSha256);
  expect(checked.tableAddress).toBe(table);
});

test("copy rejects different launch pins, malformed rows and substitutions", () => {
  reject({ ...copy, genesisHash: r.address });
  reject({ ...copy, registryHash: "0".repeat(64) });
  reject({ ...copy, programSha256: "0".repeat(64) });
  reject({ ...copy, accounts: accounts.slice(1) });
  reject({ ...copy, accounts: [...accounts, accounts[0]] });
  reject({ ...copy, accounts: accounts.toReversed() });
  reject(replace(first.pool, { address: first.observation }));
  reject(replace(first.pool, { address: pins.input.bootstrapAuthority }));
  reject(replace(first.pool, { executable: true }));
  reject(replace(first.pool, { lamports: "0" }));
  reject(replace(r.address, { owner: TOKEN_PROGRAM }));
  corrupt(r.address, (d) => {
    d[42] ^= 1;
  });
});

test("lookup must be active, frozen and exactly ordered, even for the same key set", () => {
  reject(replace(table, lookup(roles.toReversed())));
  reject(replace(table, lookup([...roles, pins.input.bootstrapAuthority])));
  reject({ ...copy, slot: "7" });
  corrupt(table, (d) => d.writeBigUInt64LE(8n, 4));
  corrupt(table, (d) => {
    d[21] = 1;
    d.set(key(pins.input.bootstrapAuthority), 22);
  });
});

test("mint supplies allow burns but reject one extra unit or retained authorities", () => {
  for (const address of [r.settlementMint, ...r.sources.map((s) => s.mint)]) {
    const amount = supply(address);
    expect(
      validateCopy(replace(address, mint(address, amount - 1n)), pins).slot,
    ).toBe(copy.slot);
    reject(replace(address, mint(address, amount + 1n)));
    reject(replace(address, { owner: CPMM_PROGRAM }));
    corrupt(address, (d) => d.writeUInt32LE(1, 0));
    corrupt(address, (d) => d.writeUInt32LE(1, 46));
    corrupt(address, (d) => d.writeUInt8(9, 44));
  }
});

test("each vault binds its token program, mint, PDA authority and initialized state", () => {
  for (const s of r.sources) {
    reject(replace(s.sourceVault, vault(s.sourceVault, r.settlementMint)));
    reject(replace(s.settlementVault, vault(s.settlementVault, s.mint)));
    for (const address of [s.sourceVault, s.settlementVault]) {
      reject(replace(address, { owner: CPMM_PROGRAM }));
      corrupt(address, (d) => d.set(key(r.address), 32));
      corrupt(address, (d) => d.writeUInt32LE(1, 72));
      corrupt(address, (d) => d.writeUInt8(2, 108));
      corrupt(address, (d) => d.writeUInt32LE(1, 129));
    }
  }
});

test("every copied CPMM account requires its program owner and exact size", () => {
  for (const a of accounts.filter((a) => a.owner === CPMM_PROGRAM)) {
    reject(replace(a.address, { owner: TOKEN_PROGRAM }));
    const data = Buffer.from(a.data, "base64");
    reject(replace(a.address, { data: data.subarray(1).toString("base64") }));
    reject(
      replace(a.address, {
        data: Buffer.concat([data, Buffer.alloc(1)]).toString("base64"),
      }),
    );
  }
});
