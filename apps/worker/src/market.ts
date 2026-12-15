import { isDeepStrictEqual as equal } from "node:util";
import {
  BuildResponseSchema,
  CREATE_COMPUTE_LIMIT,
  CreateMandateParamsSchema,
  PlanResponseSchema,
  routeState,
  PortfolioSchema,
  MandateStatusSchema,
  type AccountRead,
  type CreateMandateParams,
  type DevnetConfig,
  type MandateTerms,
  type SourceIndex,
} from "@foliocash/contracts";
import {
  buildCreateAndFundInstruction,
  buildTransaction,
  checkAccountRead,
  deriveMandateAddress,
  verifyMandateAccount,
} from "@foliocash/sdk";
import {
  loadSnapshot,
  MAX_SNAPSHOT_AGE_MS,
  checkReferences,
  plan,
  assertFresh,
  benchmarkValue,
  suggestedFloor,
  explainCandidate,
  type ReferenceSeries,
  type MarketSnapshot,
  type ResearchPanel,
} from "@foliocash/planner";
import { ServiceError, type Principal } from "@foliocash/service-auth";
import { Jobs } from "./jobs";
import { assertOwner, grantFunding } from "./grants";
import { WorkerHealth } from "./health";
import {
  nativeBalance,
  spendable,
  readPortfolio,
  mandateState,
  scanMandates,
  feeFor,
  rent,
  type Chain,
} from "./chain";

// A fresh recipient may not have received any SOL yet. An existing address
// must be the wallet itself, never a token account or a program.
function checkRecipient(
  account: AccountRead | null | undefined,
  address: string,
  slot: string,
) {
  if (account === undefined) throw Error("Incomplete recipient read");
  if (account === null) return;
  checkAccountRead(account, address, slot);
  if (account.contextSlot !== slot) throw Error("Mixed recipient context");
  try {
    nativeBalance(account, address);
  } catch {
    throw new ServiceError(
      422,
      "INVALID_RECIPIENT_ACCOUNT",
      "Enter the recipient’s Solana wallet address. Token accounts and programs cannot receive this payout.",
    );
  }
}

export type ResearchProvider = {
  references: () => Promise<ReferenceSeries>;
  research: (index: SourceIndex) => Promise<ResearchPanel>;
};
export class Markets {
  readonly health: WorkerHealth;
  constructor(
    readonly jobs: Jobs,
    readonly rpc: Chain,
    readonly config: DevnetConfig,
    readonly data: ResearchProvider,
  ) {
    if (
      config.registry.registryHash !== jobs.budget.registryHash ||
      config.planner !== jobs.budget.planner
    )
      throw Error("Worker configuration and launch budget disagree");
    this.health = new WorkerHealth(jobs);
  }
  async chain<T>(f: () => Promise<T>) {
    return this.health.circuits.run("chain", async () => {
      const v = await f();
      this.health.observedChain();
      return v;
    });
  }
  async references() {
    try {
      return await this.health.circuits.run("reference", async () => {
        const refs = checkReferences(
          await this.data.references(),
          this.config.registry.sources.map((s) => s.mint),
        );
        this.health.observedReferences(refs);
        return refs;
      });
    } catch (e) {
      this.health.expiresAt = 0;
      throw e;
    }
  }
  #balanceRevision = 0;
  #directReads = 0;
  #balanceFloor = 0n;
  #lastDirect?: { revision: number; startedAt: number; slot: bigint };
  get hasCurrentDirectBalance() {
    const last = this.#lastDirect;
    if (
      !last ||
      this.#directReads ||
      last.revision !== this.#balanceRevision ||
      last.slot < this.#balanceFloor
    )
      return false;
    const age = Date.now() - last.startedAt;
    return age >= 0 && age <= MAX_SNAPSHOT_AGE_MS;
  }
  // A grouped observation begins before the RPC read, even if a direct
  // wallet readiness request starts and finishes while that read is in flight.
  get balanceRevision() {
    return this.#directReads ? -1 : this.#balanceRevision;
  }
  pauseRelayer() {
    this.#balanceRevision++;
    this.health.relayerAvailable = null;
  }
  async balances(
    reader: Pick<Chain, "getMultipleAccounts" | "getAccount"> = this.rpc,
    expectedRevision?: number,
    passSlot?: string,
  ) {
    if (passSlot !== undefined && BigInt(passSlot) > this.#balanceFloor)
      this.#balanceFloor = BigInt(passSlot);
    const direct = expectedRevision === undefined;
    if (
      !direct &&
      (this.#directReads || expectedRevision !== this.#balanceRevision)
    ) {
      if (!this.hasCurrentDirectBalance) {
        this.health.relayerAvailable = null;
        this.health.grantService = "paused";
      }
      return false;
    }
    const revision = ++this.#balanceRevision;
    const startedAt = Date.now();
    if (direct) this.#directReads++;
    try {
      const b = this.jobs.budget;
      const retained = await rent(this.rpc, 0);
      const [grants, relayer] = await Promise.allSettled([
        grantFunding(
          this.rpc,
          this.config.registry,
          b,
          retained,
          reader,
          String(this.#balanceFloor),
        ),
        reader
          .getAccount(b.relayer, {
            commitment: "confirmed",
            minContextSlot: String(this.#balanceFloor),
          })
          .then((account) => {
            if (!account) throw Error("Missing relayer");
            checkAccountRead(account, b.relayer, String(this.#balanceFloor));
            return {
              slot: BigInt(account.contextSlot),
              amount: spendable(nativeBalance(account, b.relayer), retained),
            };
          }),
      ]);
      if (revision !== this.#balanceRevision) return false;
      this.health.grantService =
        grants.status === "rejected" ||
        BigInt(grants.value.contextSlot) < this.#balanceFloor
          ? "paused"
          : this.jobs.grantCapacity(grants.value) > 0n
            ? "available"
            : "exhausted";
      // A direct refresh may finish last but observe an earlier RPC slot.
      // Do not restore readiness from an older payer observation.
      if (
        relayer.status !== "fulfilled" ||
        relayer.value.slot < this.#balanceFloor
      ) {
        this.health.relayerAvailable = null;
      } else {
        this.#balanceFloor = relayer.value.slot;
        this.health.relayerAvailable = relayer.value.amount;
        if (direct)
          this.#lastDirect = { revision, startedAt, slot: relayer.value.slot };
      }
      return true;
    } catch (error) {
      if (revision === this.#balanceRevision) {
        this.health.relayerAvailable = null;
        this.health.grantService = "paused";
      }
      throw error;
    } finally {
      if (direct) this.#directReads--;
    }
  }
  async portfolio(p: Principal) {
    const { owner } = p,
      r = this.config.registry;
    const [summary, refs] = await Promise.all([
      this.chain(async () => {
        await this.rpc.assertDevnet();
        const discovered = await scanMandates(this.rpc, r, "owner", owner);
        const observed = await readPortfolio(
          this.rpc,
          r,
          owner,
          discovered.contextSlot,
        );
        return { ...observed, mandates: discovered.mandates };
      }),
      this.references().catch(() => null),
      this.balances(),
    ]);
    return PortfolioSchema.parse({
      owner,
      config: this.config,
      ...summary,
      grant: this.jobs.grantFor(p),
      health: this.health.read(),
      references: refs,
      suggestedFloors: refs?.map(suggestedFloor) ?? null,
      benchmarkValues:
        refs?.map((o, i) => benchmarkValue(summary.balances[i], o)) ?? null,
    });
  }
  async status(p: Principal, address: string) {
    const observed = await this.chain(async () => {
      await this.rpc.assertDevnet();
      return mandateState(this.rpc, this.config.registry, address);
    });
    if (!observed || observed.mandate.owner !== p.owner)
      throw new ServiceError(
        404,
        "MANDATE_NOT_FOUND",
        "This wallet has no matching mandate.",
      );
    const activity = this.jobs.read<{ message: string }>("activity:" + address);
    return MandateStatusSchema.parse({
      ...observed,
      health: this.health.read(),
      lastObservation: activity?.message ?? null,
    });
  }
  async snapshot(
    params: {
      owner?: string;
      mandateAddress?: string;
      minContextSlot?: string;
    },
    selectReader?: () =>
      | Pick<Chain, "getMultipleAccounts" | "assertDevnet">
      | undefined,
  ) {
    const references = await this.references();
    return this.chain(() =>
      loadSnapshot({
        rpc: selectReader?.() ?? this.rpc,
        registry: this.config.registry,
        references,
        ...params,
      }),
    );
  }
  compare(m: MarketSnapshot, terms: MandateTerms, stage: "draft" | "funding") {
    const result = plan(m, terms, { explainDraftShortfall: stage === "draft" });
    const details = result.candidates
      .filter((c) => c.feasibility === "feasible")
      .map((c) => ({ id: c.id, ...explainCandidate(m, c, terms) }));
    return PlanResponseSchema.parse({
      owner: m.owner,
      terms,
      result,
      details,
      references: m.references,
    });
  }
  async build(p: Principal, request: CreateMandateParams) {
    const params = CreateMandateParamsSchema.parse(request),
      { owner } = p,
      separateRecipient = params.recipient !== owner,
      r = this.config.registry;
    if (params.owner !== owner || params.planner !== this.config.planner)
      throw new ServiceError(
        403,
        "WALLET_MISMATCH",
        "The selected owner or designated planner does not match.",
      );
    assertOwner(owner, r, this.jobs.budget);
    if (separateRecipient) {
      try {
        assertOwner(params.recipient, r, this.jobs.budget);
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        throw new ServiceError(
          403,
          "RECIPIENT_INELIGIBLE",
          "Choose a Solana recipient wallet outside the FolioCash service and market accounts.",
        );
      }
    }
    if (!(await this.balances()))
      throw new ServiceError(
        503,
        "WORKER_PAUSED",
        "Funding changed during the balance check. Refresh before approving.",
        true,
      );
    const m = await this.snapshot({ owner });
    this.health.requireReady();
    const comparison = this.compare(m, params.terms, "funding");
    if (routeState(comparison.result) === "blocked")
      throw new ServiceError(
        422,
        "PLAN_UNAVAILABLE",
        "Complete a current search with valid limits before approving.",
        true,
      );
    const mandate = deriveMandateAddress(
      r.programAddress,
      owner,
      params.nonceHex,
    );
    const lifetime = await this.rpc.getLatestBlockhash({
      commitment: "confirmed",
      minContextSlot: m.snapshot.contextSlot,
    });
    const tx = buildTransaction({
      version: 0,
      feePayer: owner,
      blockhash: lifetime.blockhash,
      computeUnitLimit: CREATE_COMPUTE_LIMIT,
      priorityFeeMicroLamports: 0n,
      instructions: [buildCreateAndFundInstruction(r, params)],
    });
    const addresses = [owner, mandate];
    if (separateRecipient) addresses.push(params.recipient);
    const [wallet, fee, accountRent, ataRent] = await Promise.all([
      this.rpc.getMultipleAccounts(addresses, {
        commitment: "confirmed",
        minContextSlot: lifetime.contextSlot,
      }),
      feeFor(this.rpc, tx.message.serialize()),
      rent(this.rpc, 388),
      rent(this.rpc, 165),
    ]);
    if (separateRecipient)
      checkRecipient(wallet.accounts[2], params.recipient, wallet.contextSlot);
    const before = BigInt(nativeBalance(wallet.accounts[0], owner));
    const max =
      fee +
      accountRent +
      ataRent *
        (1n + BigInt(params.terms.caps.filter((v) => v !== "0").length));
    if (before < max)
      throw new ServiceError(
        409,
        "INSUFFICIENT_SOL",
        "This wallet needs more devnet SOL for account deposits and the fee.",
      );
    const bytes = tx.serialize();
    const simulation = await this.rpc.simulate(bytes, {
      minContextSlot: wallet.contextSlot,
      accounts: addresses,
    });
    if (simulation.err !== null || !simulation.accounts?.[1])
      throw new ServiceError(
        409,
        "SETUP_REJECTED",
        "The full funding transaction failed simulation. Refresh balances and review your limits.",
        true,
      );
    if (separateRecipient)
      checkRecipient(
        simulation.accounts[2],
        params.recipient,
        simulation.contextSlot,
      );
    const created = verifyMandateAccount(simulation.accounts[1], mandate, r);
    const estimated =
      before - BigInt(nativeBalance(simulation.accounts[0], owner));
    if (
      estimated < fee ||
      estimated > max ||
      created.accounting.raised !== "0" ||
      created.accounting.sequence !== "0" ||
      created.accounting.lifecycle !== "active" ||
      created.accounting.spent.some((s) => s !== "0") ||
      created.recipient !== params.recipient ||
      created.owner !== owner ||
      created.nonceHex !== params.nonceHex ||
      created.planner !== params.planner ||
      !equal(created.terms, params.terms)
    )
      throw Error("Simulated funding mismatch");
    this.health.requireReady();
    assertFresh(m);
    this.jobs.remember(
      m.snapshot,
      {
        snapshot: m.snapshot,
        pools: m.pools,
        unixTimestamp: m.unixTimestamp,
        balances: m.balances,
        comparison,
      },
      m.references,
    );
    return BuildResponseSchema.parse({
      params,
      mandate,
      blockhash: lifetime.blockhash,
      lastValidBlockHeight: lifetime.lastValidBlockHeight,
      contextSlot: simulation.contextSlot,
      transactionBase64: Buffer.from(bytes).toString("base64"),
      feeLamports: String(fee),
      estimatedDebitLamports: String(estimated),
      maximumDebitLamports: String(max),
      lookupTableAddress: null,
      plan: comparison,
    });
  }
}
