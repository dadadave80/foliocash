/** Read-only export. The validator is run separately with no endpoint or operator secrets. */
import assert from "node:assert/strict";
import { DEVNET_GENESIS_HASH } from "@foliocash/contracts";
import { DevnetRpc } from "@foliocash/sdk";
import { checkLaunch } from "../apps/worker/src/launch";
import { checkOperatorPins } from "./bootstrap/input";
import {
  copyAddresses,
  copyScope,
  launchPins,
  validateCopy,
} from "./program-tests/launch-copy";

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 2);
    const pins = await launchPins();
    checkOperatorPins(pins.input, process.env);
    const rpc = new DevnetRpc(process.env.SOLANA_RPC_URL ?? "");
    await checkLaunch(rpc, pins.launch);
    const registry = pins.launch.config.registry;
    const addresses = copyAddresses(registry);
    const { accounts, contextSlot } = await rpc.getMultipleAccounts(addresses, {
      commitment: "finalized",
    });
    const copy = {
      scope: copyScope,
      genesisHash: DEVNET_GENESIS_HASH,
      slot: contextSlot,
      registryHash: registry.registryHash,
      programSha256: pins.programSha256,
      accounts: accounts.map((a, i) => {
        assert(
          a && a.address === addresses[i] && a.contextSlot === contextSlot,
        );
        const { address, owner, lamports, executable, data } = a;
        return {
          address,
          owner,
          lamports,
          executable,
          data: Buffer.from(data).toString("base64"),
        };
      }),
    };
    validateCopy(copy, pins);
    console.log(JSON.stringify(copy, null, 2));
  } catch {
    console.error(
      "Public launch account capture failed. Check the signed launch, public pins and devnet RPC.",
    );
    process.exitCode = 1;
  }
}
