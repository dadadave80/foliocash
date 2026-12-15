import { expect, test } from "bun:test";
import { checkValidatorNetwork } from "../program-tests/validator-binary";

test("raw validators require a loopback-only host or the reviewed macOS binary", () => {
  const pin =
    "9989750b06ec4bc077c099cc248b380c4d0115116588407b1290efcd165a231a";
  const stock =
    "91da8536b11ef145f59469bca4ea95d6416f33f0db695a91726576303cd01e7e";
  const ipv4 = { address: "127.0.0.1", internal: true };
  const ipv6 = { address: "::1", internal: true };
  const lan = { address: "192.0.2.1", internal: false };
  const connected = { lo0: [ipv4, ipv6], en0: [lan] };
  expect(() => checkValidatorNetwork("darwin", pin, connected)).not.toThrow();
  expect(() => checkValidatorNetwork("linux", pin, connected)).toThrow();
  expect(() => checkValidatorNetwork("darwin", stock, connected)).toThrow();
  expect(() =>
    checkValidatorNetwork("linux", stock, { lo: [ipv4, ipv6] }),
  ).not.toThrow();
  expect(() =>
    checkValidatorNetwork("darwin", stock, { lo0: [ipv4] }),
  ).not.toThrow();
  for (const changed of [
    {},
    { lo: undefined },
    { lo: [] },
    { lo: [ipv6] },
    { lo: [ipv4, lan] },
    { lo: [ipv4, { ...lan, internal: true }] },
    { lo: [{ ...ipv4, internal: false }] },
    { lo: [ipv4], eth0: [] },
    { eth0: [ipv4] },
  ]) {
    expect(() => checkValidatorNetwork("linux", stock, changed)).toThrow(
      "before startup",
    );
  }
});

const path = "tools/operations/isolated-validator.sh";
const host = "net:[4026531992]";
const child = "net:[4026532701]";
const uid = "1001";
const capabilities =
  ["Inh", "Prm", "Eff", "Bnd", "Amb"]
    .map((name) => "Cap" + name + ":\t0000000000000000")
    .join("\n") + "\nNoNewPrivs:\t1";
const loopback = "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536";
const address = "1: lo    inet 127.0.0.1/8 scope host lo";

function run(args: string[]) {
  return Bun.spawnSync(["bash", ...args], {
    env: { PATH: "/usr/bin:/bin" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("the validator launcher refuses a host outside the disposable runner", () => {
  const r = run([path]);
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toContain("Requires a disposable");
  expect(r.stdout.toString()).toBeEmpty();
});

test("the offline check requires a new network namespace, only active loopback and dropped privileges", () => {
  const verify = (args: string[]) =>
    run([
      "-c",
      'source "$1"; shift; check_validator_namespace "$@"',
      "test",
      path,
      ...args,
    ]);
  const good = [host, child, uid, uid, capabilities, loopback, address];
  expect(verify(good).exitCode).toBe(0);
  for (const [index, value] of [
    [1, host],
    [0, ""],
    [1, "not-a-namespace"],
    [2, "0"],
    [3, "0"],
    [4, capabilities.replace("CapEff:\t0", "CapEff:\t1")],
    [4, capabilities.replace("CapBnd:\t0", "CapBnd:\t1")],
    [4, capabilities.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0")],
    [5, loopback + "\n2: eth0: <BROADCAST,UP> mtu 1500"],
    [5, "1: eth0: <BROADCAST,UP> mtu 1500"],
    [6, ""],
  ] as const) {
    const invalid = [...good];
    invalid[index] = value;
    expect(verify(invalid).exitCode).toBe(1);
  }
});

test("the harness runs isolated storage and all eight validator suites, stopping at the original failure", () => {
  const storage = "./tools/operations/storage-loopback.test.ts";
  const suites = [
    "test:validator",
    "test:deployment:validator",
    "test:bootstrap:validator",
    "test:worker:validator",
    "test:services:validator",
    "test:browser:validator",
    "test:cli:validator",
    "test:restore:validator",
  ];
  const invoke = (stopAt: string) =>
    run([
      "-c",
      `source "$1"
      failure=$2
      bun() {
        [[ $# == 3 && $1 == --no-env-file ]] || return 111
        if [[ $3 == "${storage}" ]]; then
          [[ $2 == test ]] || return 112
        else
          [[ $2 == run ]] || return 113
        fi
        [[ $3 != "$failure" ]] || return 27
        echo "ran $3"
      }
      run_isolated_suites`,
      "test",
      path,
      stopAt,
    ]);
  const all = invoke("");
  expect(all.exitCode).toBe(0);
  const ordered = [storage, ...suites];
  const completed = (output: Buffer) =>
    output
      .toString()
      .split("\n")
      .filter((s) => s.startsWith("ran "))
      .map((s) => s.slice(4));
  expect(completed(all.stdout)).toEqual(ordered);
  for (const [i, suite] of ordered.entries()) {
    const fail = invoke(suite);
    expect(fail.exitCode).toBe(27);
    expect(completed(fail.stdout)).toEqual(ordered.slice(0, i));
  }
});
