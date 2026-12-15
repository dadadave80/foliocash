import { z } from "zod";
import { base64 } from "@scure/base";
import {
  AddressSchema,
  BuildResponseSchema,
  CreateMandateParamsSchema,
  CREATE_COMPUTE_LIMIT,
  DevnetConfigSchema,
  MandateViewSchema,
  PositiveU64Schema,
  SourceIndexSchema,
  U64Schema,
  RegistryViewSchema,
  type BuildResponse,
  type CreateMandateParams,
  type DevnetConfig,
  type SourceIndex,
  routeState,
} from "@foliocash/contracts";
import {
  buildTransaction,
  buildCreateAndFundInstruction,
  buildRecoverInstruction,
  buildCancelInstruction,
  deriveMandateAddress,
  readLookupTable,
  readMandate,
  verifyDeployment,
  sameBytes,
} from "@foliocash/sdk";
import { assertPlan } from "../api";
import { ensure, freshReferences, freshSnapshot, readUnsigned } from "../draft";
import { object, readRecovery, type BrowserRpc } from "./chain";
import { checkRecipientAccount, recipientWallet } from "./recipient";

export const ActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("create"),
    params: CreateMandateParamsSchema,
    config: DevnetConfigSchema,
    lookupTableAddress: AddressSchema.nullable(),
    // Internal to the owner journal. Earlier approvals retained only the
    // combined rent ceiling. Bind new quotes to the journal's action check.
    ataRentLamports: PositiveU64Schema.optional(),
  }),
  z.strictObject({ kind: z.literal("cancel"), mandate: MandateViewSchema }),
  z.strictObject({
    kind: z.literal("recover"),
    mandate: MandateViewSchema,
    registry: RegistryViewSchema,
    index: SourceIndexSchema,
    amount: U64Schema,
  }),
]);
export type Action = z.infer<typeof ActionSchema>;
export const TermsOfSendSchema = z.strictObject({
  action: ActionSchema,
  blockhash: AddressSchema,
  contextSlot: U64Schema,
  lastValidBlockHeight: U64Schema,
  feeLamports: PositiveU64Schema,
  maximumDebitLamports: PositiveU64Schema,
});
export type TermsOfSend = z.infer<typeof TermsOfSendSchema>;
export type Order = TermsOfSend & {
  unsigned: Uint8Array;
  reviewed?: BuildResponse;
};
export function ownerOf(action: Action) {
  return action.kind === "create" ? action.params.owner : action.mandate.owner;
}
export function addressOf(action: Action) {
  return action.kind === "create"
    ? deriveMandateAddress(
        action.config.registry.programAddress,
        action.params.owner,
        action.params.nonceHex,
      )
    : action.mandate.address;
}
export function conflictKey(action: Action) {
  // No second create while any authorization from this wallet is unresolved.
  // Such an authorization must never prevent independent cancellation or recovery.
  if (action.kind === "create") return "create";
  return (
    action.kind +
    ":" +
    action.mandate.address +
    (action.kind === "recover" ? ":" + String(action.index) : "")
  );
}
export function instruction(action: Action) {
  switch (action.kind) {
    case "create":
      ensure(
        action.params.planner === action.config.planner,
        "This request changed the authorized planner.",
      );
      if (action.params.recipient !== action.params.owner)
        recipientWallet(
          action.params.owner,
          action.config,
          action.params.recipient,
        );
      return buildCreateAndFundInstruction(
        action.config.registry,
        action.params,
      );
    case "cancel":
      return buildCancelInstruction(action.mandate);
    case "recover":
      return buildRecoverInstruction(
        action.registry,
        action.mandate,
        action.index,
        true,
      );
  }
}
export async function compose(
  rpc: BrowserRpc,
  action: Action,
  blockhash: string,
) {
  let lookupTable;
  if (action.kind === "create" && action.lookupTableAddress) {
    ensure(
      action.lookupTableAddress ===
        action.config.registry.clientMetadata?.lookupTableAddress,
      "Unrecognized lookup table.",
    );
    lookupTable = await readLookupTable(rpc, action.lookupTableAddress);
    ensure(
      !lookupTable.state.authority,
      "The launch lookup table can still change.",
    );
  }
  return buildTransaction({
    feePayer: ownerOf(action),
    blockhash,
    version: 0,
    lookupTable,
    instructions: [instruction(action)],
    computeUnitLimit: action.kind === "create" ? CREATE_COMPUTE_LIMIT : 200_000,
    priorityFeeMicroLamports: 0n,
  });
}
async function costs(
  rpc: BrowserRpc,
  action: Action,
  message: Uint8Array,
  minContextSlot: string,
) {
  const rent = async (size: number) =>
    readUnsigned(
      await rpc.request("getMinimumBalanceForRentExemption", [
        size,
        { commitment: "confirmed" },
      ]),
    );
  const count =
    action.kind === "create"
      ? 1 + action.params.terms.caps.filter((c) => c !== "0").length
      : action.kind === "recover"
        ? 1
        : 0;
  const [account, quote, mandate, ata] = await Promise.all([
    rpc.getAccount(ownerOf(action), {
      commitment: "confirmed",
      minContextSlot,
    }),
    rpc.request("getFeeForMessage", [
      base64.encode(message),
      { commitment: "confirmed", minContextSlot: BigInt(minContextSlot) },
    ]),
    action.kind === "create" ? rent(388) : 0n,
    count ? rent(165) : 0n,
  ]);
  const fee = readUnsigned(object(quote).value);
  ensure(
    fee > 0n &&
      (!count || ata > 0n) &&
      (action.kind !== "create" || mandate > 0n),
    "The network fee or rent could not be verified. Refresh your review.",
  );
  const maximum = fee + mandate + BigInt(count) * ata;
  // Recovery may return token account rent in the same transaction. A successful
  // simulation can use an existing destination even if new ATA rent is unaffordable.
  ensure(
    account &&
      BigInt(account.lamports) >= (action.kind === "create" ? maximum : fee),
    "Add devnet SOL to cover the network fee and required account deposits.",
  );
  return {
    action:
      action.kind === "create"
        ? { ...action, ataRentLamports: String(ata) }
        : action,
    feeLamports: String(fee),
    maximumDebitLamports: String(maximum),
  };
}

export { routeState };
export function checkBuild(
  config: DevnetConfig,
  reviewed: CreateMandateParams,
  raw: BuildResponse,
  now = Date.now(),
) {
  const build = BuildResponseSchema.parse(raw);
  const action = ActionSchema.parse({
    kind: "create",
    params: reviewed,
    config,
    lookupTableAddress: build.lookupTableAddress,
  });
  ensure(
    action.kind === "create" &&
      JSON.stringify(action.params) === JSON.stringify(build.params) &&
      build.mandate === addressOf(action),
    "The build differs from your review. Check the wallet, address and sale limits.",
  );
  assertPlan(config, reviewed.owner, reviewed.terms, build.plan);
  ensure(
    freshReferences(build.plan.references, now),
    "The price references expired. Refresh the review.",
  );
  ensure(
    routeState(build.plan.result) !== "blocked",
    "Planning is incomplete or unavailable. Compare the plans again.",
  );
  ensure(
    freshSnapshot(build.plan.result.snapshot, now),
    "The pool snapshot expired. Refresh the review.",
  );
  return action;
}
export async function verifyCreate(
  rpc: BrowserRpc,
  config: DevnetConfig,
  params: CreateMandateParams,
  build: BuildResponse,
): Promise<Order> {
  const action = checkBuild(config, params, build);
  await verifyDeployment(rpc, config);
  if (params.recipient !== params.owner)
    await checkRecipientAccount(rpc, params.recipient, build.contextSlot);
  const tx = await compose(rpc, action, build.blockhash),
    unsigned = tx.serialize();
  ensure(
    sameBytes(unsigned, base64.decode(build.transactionBase64)),
    "The funding transaction differs from the exact approval. Nothing was signed.",
  );
  const fees = await costs(
    rpc,
    action,
    tx.message.serialize(),
    build.contextSlot,
  );
  ensure(
    fees.feeLamports === build.feeLamports &&
      fees.maximumDebitLamports === build.maximumDebitLamports,
    "Account rent or network fees changed. Refresh your review.",
  );
  return {
    ...fees,
    blockhash: build.blockhash,
    contextSlot: build.contextSlot,
    lastValidBlockHeight: build.lastValidBlockHeight,
    unsigned,
    reviewed: build,
  };
}

export async function prepareReturn(
  rpc: BrowserRpc,
  config: DevnetConfig,
  owner: string,
  address: string,
  index?: SourceIndex,
): Promise<Order> {
  await rpc.assertDevnet();
  let action: Action, minimumSlot: string | undefined;
  if (index === undefined) {
    const mandate = await readMandate(rpc, address, {
      commitment: "confirmed",
    });
    ensure(
      mandate &&
        mandate.owner === owner &&
        mandate.programAddress === config.registry.programAddress &&
        mandate.accounting.lifecycle === "active",
      "This mandate is no longer active under the selected owner. Refresh its status.",
    );
    action = { kind: "cancel", mandate };
  } else {
    const { mandate, registry, amount, contextSlot } = await readRecovery(
      rpc,
      config,
      owner,
      address,
      index,
    );
    action = { kind: "recover", mandate, registry, index, amount };
    minimumSlot = contextSlot;
  }
  const validity = await rpc.getLatestBlockhash({
    commitment: "confirmed",
    minContextSlot: minimumSlot,
  });
  const tx = await compose(rpc, action, validity.blockhash);
  const fees = await costs(
    rpc,
    action,
    tx.message.serialize(),
    validity.contextSlot,
  );
  return { ...fees, ...validity, unsigned: tx.serialize() };
}
export async function verifyPrompt(rpc: BrowserRpc, order: Order) {
  await rpc.assertDevnet();
  const tx = await compose(rpc, order.action, order.blockhash);
  ensure(
    sameBytes(tx.serialize(), order.unsigned),
    "This transaction changed. Open a fresh review.",
  );
  const [height, simulation] = await Promise.all([
    rpc.request("getBlockHeight", [{ commitment: "confirmed" }]),
    rpc.simulate(order.unsigned, { minContextSlot: order.contextSlot }),
    order.action.kind === "create" &&
    order.action.params.recipient !== order.action.params.owner
      ? checkRecipientAccount(
          rpc,
          order.action.params.recipient,
          order.contextSlot,
        )
      : undefined,
  ]);
  ensure(
    readUnsigned(height) < BigInt(order.lastValidBlockHeight),
    "This blockhash expired. Refresh before signing.",
  );
  ensure(
    simulation.err === null,
    "Simulation failed. Check your wallet balance, fees and mandate status, then refresh before signing.",
  );
  return tx.message.serialize();
}
