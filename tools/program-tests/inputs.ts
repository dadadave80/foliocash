/** Capture every Rust module and the shared runtime test harness. */
export function programInputs() {
  const files = [
    "Cargo.toml",
    "Cargo.lock",
    "tools/build-sbf.sh",
    "tools/test-program.sh",
    "tools/fetch-cpmm.sh",
    "tools/program-tests/validator.ts",
    "tools/cli-loopback.ts",
    "examples/cli/patient-small.example.json",
    "tools/measure-setup.ts",
    "tools/price-probes.ts",
    "tools/program-tests/launch-copy.ts",
    "tools/program-tests/rehearsal.ts",
    "tools/capture-rehearsal.ts",
    "tools/program-tests/loopback.ts",
    "tools/program-tests/validator-binary.ts",
    "tools/program-tests/fixtures.ts",
    "tools/program-tests/validator-gates.ts",
    "tools/program-tests/gate-input.ts",
    "tools/program-tests/gate-evidence.ts",
    "tools/program-tests/gate-effects.ts",
    "tools/program-tests/gate-history.ts",
    "tools/program-tests/gate-journal.ts",
    "tools/program-tests/gate-runner.ts",
    "tools/program-tests/gate-dispatch.ts",
    "tools/fund-cli.ts",
    "tools/fund-devnet.ts",
    "tools/devnet-execution-gates.ts",
  ];
  for (const crate of [
    "crates/mandate-wire",
    "crates/mandate-core",
    "programs/foliocash",
  ]) {
    files.push(crate + "/Cargo.toml");
    for (const name of new Bun.Glob("src/**/*.rs").scanSync(crate))
      files.push(crate + "/" + name);
  }
  for (const path of new Bun.Glob("programs/foliocash/tests/**/*.rs").scanSync(
    ".",
  ))
    files.push(path);
  return files.sort();
}
