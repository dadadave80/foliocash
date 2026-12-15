import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { AddressLookupTableProgram, PublicKey } from "@solana/web3.js";
import {
  DEVNET_GENESIS_HASH,
  U64_MAX,
  encodeMandate,
  registryRoles,
  type AccountRead,
} from "@foliocash/contracts";
import { deriveAta, mandatePda, type RpcFetch } from "@foliocash/sdk";
import execution from "../../artifacts/devnet/execution.json";
import exits from "../../artifacts/devnet/owner-exits.json";
import demo from "../../artifacts/devnet/cli.json";
import rehearsal from "../../artifacts/launch-rehearsal-local.json";
import { launchPins } from "../program-tests/launch-copy";
import {
  checkFrozenTable,
  pacePublicReplay,
  publicReplayInputs,
  readTerminalBank,
  replayDevnet,
  verifyExactProgram,
} from "../evidence/devnet-replay";

const files = { execution, exits, demo, rehearsal };
const pins = await launchPins();
const inputs = await publicReplayInputs(pins, files);
const { executable, registry, table } = inputs;

test("the public campaign has 21 distinct probe actions and a separate 6-action CLI history", () => {
  expect(new Set(inputs.signatures).size).toBe(27);
  expect(inputs.probes.effects.size).toBe(13);
  expect(inputs.probes.rows.length).toBe(8);
  expect(inputs.observed.legs).toHaveLength(7);
  expect(inputs.observed.receiptCount).toBe(4);
  expect(inputs.observed.failures).toHaveLength(4);
  expect(inputs.observed.observedCredit).toBe("16032922");
  expect(inputs.demo.cli.fills[0].raisedAfter).toBe("2992488");
});

test("the cross-campaign check rejects reused signatures, altered identities and overlapping slots", async () => {
  const mutations: Array<(r: typeof demo) => void> = [
    (r) => (r.stale.signature = execution.rows[0].signature),
    (r) => (r.cli.setup.signature = execution.setup[0].signature),
    (r) => (r.programAddress = table),
    (r) => (r.registryHash = "0".repeat(64)),
    (r) => (r.cli.setup.slot = execution.rows[0].slot),
    (r) =>
      (r.cli.mandate = r.cli.fills[0].mandate =
        exits.mandates[0].mandate.address),
  ];
  for (const change of mutations) {
    const copy = structuredClone(demo);
    change(copy);
    await expect(
      publicReplayInputs(pins, { ...files, demo: copy }),
    ).rejects.toThrow();
  }
});

test("the signed launch profile also has to agree with the launch input and derived asset identities", async () => {
  for (const fields of [
    { executable: { ...executable, upgradeAuthority: registry.address } },
    { lookupTable: registry.address },
    { mints: inputs.mints.slice(1) },
    { mints: inputs.mints.map((mint) => ({ ...mint, supply: "1" })) },
  ]) {
    const copy = structuredClone(pins);
    Object.assign(copy.launch.report, fields);
    await expect(publicReplayInputs(copy, files)).rejects.toThrow(
      "LAUNCH_PROFILE",
    );
  }
});

// Synthetic account headers and bytes only. No local program build, journal,
// signer material or remote service is involved.
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
function deployment() {
  const head = Buffer.alloc(36);
  head.writeUInt32LE(2);
  head.set(new PublicKey(executable.programData).toBytes(), 4);
  const raw = Buffer.alloc(45 + 64);
  raw.writeUInt32LE(3);
  raw.writeBigUInt64LE(BigInt(executable.slot), 4);
  raw[12] = 1;
  raw.set(new PublicKey(executable.upgradeAuthority).toBytes(), 13);
  raw.set([127, 69, 76, 70], 45);
  const expected = {
    ...executable,
    bytes: 64,
    sha256: createHash("sha256").update(raw.subarray(45)).digest("hex"),
  };
  const program: AccountRead = {
    address: executable.address,
    owner: loader,
    lamports: "1",
    executable: true,
    data: head,
    contextSlot: "533320000",
  };
  const data: AccountRead = {
    ...program,
    address: executable.programData,
    data: raw,
    executable: false,
  };
  const verify = () =>
    verifyExactProgram(
      {
        async getAccount(address, options) {
          expect(options?.commitment).toBe("finalized");
          if (address === executable.address) return program;
          expect(options?.minContextSlot).toBe(program.contextSlot);
          return address === executable.programData ? data : null;
        },
      },
      expected,
    );
  return { expected, program, data, verify };
}

test("program identity binds loader, derived data pointer, authority, slot, exact bytes, length and ELF magic", async () => {
  await deployment().verify();
  const mutations: Array<(d: ReturnType<typeof deployment>) => void> = [
    (d) => (d.program.data[4] ^= 1),
    (d) => (d.program.executable = false),
    (d) => (d.data.owner = table),
    (d) => (d.data.data[4] ^= 1),
    (d) => (d.data.data[12] = 0),
    (d) => (d.data.data[13] ^= 1),
    (d) => (d.data.data[80] ^= 1),
    (d) => (d.data.data = Buffer.concat([d.data.data, Buffer.alloc(1)])),
    (d) => (d.data.contextSlot = "1"),
    (d) => (d.expected.programData = table),
    (d) => {
      d.data.data[45] ^= 1;
      d.expected.sha256 = createHash("sha256")
        .update(d.data.data.subarray(45))
        .digest("hex");
    },
  ];
  for (const change of mutations) {
    const result = deployment();
    change(result);
    await expect(result.verify()).rejects.toThrow();
  }
});

const roles = [registry.address, ...registryRoles(registry)];
function lookup(keys = roles): AccountRead {
  const data = Buffer.alloc(56 + 32 * keys.length);
  data.writeUInt32LE(1);
  data.writeBigUInt64LE(U64_MAX, 4);
  data.writeBigUInt64LE(50n, 12);
  keys.forEach((key, i) => data.set(new PublicKey(key).toBytes(), 56 + i * 32));
  return {
    address: table,
    owner: AddressLookupTableProgram.programId.toBase58(),
    executable: false,
    lamports: "1",
    data,
    contextSlot: "100",
  };
}
test("the frozen lookup must be active, ready and contain exactly the approved ordered keys", () => {
  const check = (a: AccountRead) => checkFrozenTable(a, table, registry);
  check(lookup());
  const mutable = lookup();
  mutable.data[21] = 1;
  mutable.data.set(new PublicKey(table).toBytes(), 22);
  const deactivated = lookup();
  deactivated.data[4] = 1;
  for (const a of [
    mutable,
    deactivated,
    { ...lookup(), contextSlot: "50" },
    { ...lookup(), address: registry.address },
    { ...lookup(), owner: loader },
    lookup(roles.slice(1)),
    lookup([...roles, table]),
    lookup([...roles].reverse()),
  ])
    expect(() => check(a)).toThrow();
});

function terminalBank() {
  const copy = structuredClone(inputs);
  const mandates = copy.probes.exits.mandates.map((x) => x.mandate);
  const nonceHex = "ab".repeat(16),
    recipient = pins.input.upgradeAuthority;
  const terminal = {
    ...mandates[0],
    ...mandatePda(executable.address, copy.probes.owner, nonceHex),
    nonceHex,
    recipient,
    recipientAta: deriveAta(recipient, registry.settlementMint),
  };
  copy.demo.cli.mandate = terminal.address;
  const floor = "533400000";
  const accounts = new Map<string, AccountRead>();
  for (const m of [...mandates, terminal])
    accounts.set(m.address, {
      address: m.address,
      data: encodeMandate(m),
      contextSlot: floor,
      owner: registry.programAddress,
      executable: false,
      lamports: String(copy.probes.rent),
    });
  const reader: Parameters<typeof readTerminalBank>[0] = {
    latestFinalizedBank: BigInt(floor),
    async request(method, params) {
      expect([method, params]).toEqual([
        "getSlot",
        [{ commitment: "finalized" }],
      ]);
      return floor;
    },
    async getMultipleAccounts(keys, options) {
      expect(options).toEqual({
        commitment: "finalized",
        minContextSlot: floor,
      });
      expect(keys.length).toBe(26);
      return {
        accounts: keys.map((k) => accounts.get(k) ?? null),
        contextSlot: floor,
      };
    },
  };
  return {
    reader,
    terminal,
    accounts,
    verify: () => readTerminalBank(reader, copy, terminal),
  };
}

test("the fresh finalized bank rechecks all four terminal mandates, vault closures and independent beneficiary", async () => {
  await terminalBank().verify();
  const changes: Array<(b: ReturnType<typeof terminalBank>) => void> = [
    (b) => b.reader.latestFinalizedBank++,
    (b) => (b.accounts.get(b.terminal.address)!.contextSlot = "533399999"),
    (b) => (b.accounts.get(b.terminal.address)!.lamports = "1"),
    (b) => b.accounts.delete(exits.mandates[2].mandate.address),
    (b) => (b.terminal.recipient = b.terminal.owner),
    (b) => (b.terminal.recipient = demo.cli.relayer),
    (b) =>
      b.accounts.set(
        deriveAta(b.terminal.address, registry.sources[2].mint),
        lookup(),
      ),
  ];
  for (const change of changes) {
    const fixture = terminalBank();
    change(fixture);
    await expect(fixture.verify()).rejects.toThrow();
  }
});

test("a second account with identical CLI terms but different credit cannot replace the replayed terminal state", async () => {
  const { terminal, accounts, verify } = terminalBank();
  await verify();
  const changed = structuredClone(terminal);
  changed.accounting.raised = String(BigInt(terminal.accounting.raised) + 1n);
  accounts.get(terminal.address)!.data = encodeMandate(changed);
  await expect(verify()).rejects.toThrow("TERMINAL_STATE_CHANGED");
});

const endpoint = "https://offline.invalid/?api-key=never-echo";
const publicRpc = "https://api.devnet.solana.com/";

test("only the public replay is paced, including overlapping reads and a late wake-up", async () => {
  let now = 0;
  const calls: number[] = [];
  const waits: number[] = [];
  const read: RpcFetch = async (url, init) => {
    expect(url).toBe(publicRpc);
    expect(init.body).toBe(String(calls.length));
    calls.push(now);
    return Response.json({ ok: true });
  };
  const paced = pacePublicReplay(
    publicRpc,
    read,
    () => now,
    async (ms) => {
      waits.push(ms);
      now += ms + (waits.length === 1 ? 2800 : 0);
    },
  );
  await Promise.all(
    [0, 1, 2].map((i) => paced(publicRpc, { body: String(i) })),
  );
  now += 2000;
  await paced(publicRpc, { body: "3" });
  expect(calls).toEqual([0, 3900, 5000, 7000]);
  expect(waits).toEqual([1100, 1100]);
  for (const url of [
    endpoint,
    "https://api.devnet.solana.com.invalid/",
    "https://devnet.helius-rpc.com/",
  ]) {
    expect(pacePublicReplay(url, read)).toBe(read);
  }
});

test("an expired queued public read cannot reach the transport", async () => {
  const controller = new AbortController();
  let calls = 0;
  const paced = pacePublicReplay(
    publicRpc,
    async () => {
      calls++;
      return Response.json({});
    },
    () => 0,
    async () => controller.abort(),
  );
  await paced(publicRpc, {});
  await expect(
    paced(publicRpc, { signal: controller.signal }),
  ).rejects.toThrow();
  expect(calls).toBe(1);
});

test("HTTP 429 blocks the replay without retry, redirection or provider disclosure", async () => {
  for (const url of [publicRpc, endpoint]) {
    const calls: string[] = [];
    const result = await replayDevnet(
      ["--read-only"],
      url,
      async (target, init) => {
        calls.push(target);
        expect(init.redirect).toBe("error");
        return new Response("sensitive response", {
          status: 429,
          headers: { "retry-after": "1" },
        });
      },
    );
    expect(calls).toEqual([url]);
    expect(result).toEqual({ status: "blocked", reason: "RPC_RATE_LIMITED" });
  }
});

test("no request is made for a missing flag, unknown argument, implicit endpoint or unsafe URL", async () => {
  let calls = 0;
  const transport: RpcFetch = async () => {
    calls++;
    throw Error("unexpected transport");
  };
  for (const args of [
    [],
    ["--"],
    ["--apply"],
    ["--read-only", "--read-only"],
    ["--", "--", "--read-only"],
    ["--read-only", "--apply"],
  ])
    expect(await replayDevnet(args, endpoint, transport)).toEqual({
      status: "blocked",
      reason: "READ_ONLY_FLAG_REQUIRED",
    });
  for (const url of [
    undefined,
    "",
    "http://offline.invalid",
    "https://user:pass@offline.invalid",
    "https://offline.invalid#fragment",
    "https://offline.invalid/ bad",
    "https:///offline.invalid",
  ])
    expect(await replayDevnet(["--read-only"], url, transport)).toEqual({
      status: "blocked",
      reason: "HTTPS_RPC_REQUIRED",
    });
  expect(calls).toBe(0);
});

test("both explicit forms fail closed on wrong genesis and redact transport errors without fallback", async () => {
  for (const args of [["--read-only"], ["--", "--read-only"]]) {
    const calls: string[] = [];
    const result = await replayDevnet(args, endpoint, async (url, init) => {
      const { id, method } = JSON.parse(String(init.body));
      calls.push(method);
      if (args.length === 2) throw Error(url);
      return Response.json({ jsonrpc: "2.0", id, result: "wrong-cluster" });
    });
    expect(calls).toEqual(["getGenesisHash"]);
    expect(result).toEqual({
      status: "blocked",
      reason: "DEVNET_NOT_CONFIRMED",
    });
  }
});

test("a valid cluster response alone cannot stand in for finalized history", async () => {
  const calls: string[] = [];
  const result = await replayDevnet(
    ["--read-only"],
    endpoint,
    async (_url, init) => {
      const { id, method } = JSON.parse(String(init.body));
      calls.push(method);
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: method === "getGenesisHash" ? DEVNET_GENESIS_HASH : null,
      });
    },
  );
  expect(new Set(calls)).toEqual(
    new Set(["getGenesisHash", "getMultipleAccounts"]),
  );
  expect(result).toEqual({
    status: "blocked",
    reason: "PROBE_HISTORY_UNVERIFIED",
  });
});
