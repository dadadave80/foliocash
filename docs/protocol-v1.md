# FolioCash protocol v1

**T01 freeze, 14 December 2026.** The five instruction layouts, account roles, state, errors and integer units below are unchanged. TypeScript exports live in `packages/contracts/src/index.ts`, the program's byte codecs in `crates/mandate-wire`, and core types in `crates/mandate-core`. Independent golden bytes live in `test-vectors/wire/v1.json`. These tests establish wire compatibility. Runtime, deployment and transaction capacity have separate gates.

## 1. Domain, numbers, and lifecycle

All token quantities, caps, cumulative receipts, sequence numbers, slots and block heights crossing JSON are canonical base-10 strings representing unsigned 64-bit integers: `0` or a nonzero digit followed by digits, at most `18446744073709551615`. JSON numbers, signs, leading zeros, fractions and exponent notation are rejected. `expiresAtUnixSeconds` is a canonical signed i64 string, from `-9223372036854775808` to `9223372036854775807`; `-0` is rejected.

Amounts are mint minor units. All four launch mints use six decimals and legacy SPL Token. Floor `num/den` means settlement minor units per source minor unit. Denominator is positive. A protected source has cap zero and exactly floor `0/1`; an eligible source has positive cap and numerator. Eligible ratios need not be reduced. Creation requires positive target, at least one eligible source, representable `target + surplus`, and expiry strictly later than the chain Unix time.

Accepted observed effects satisfy `debit == authorized amountIn`, positive debit/credit, `credit >= minOut`, `spent + debit <= cap`, and `credit * floor.den >= debit * floor.num`. Products use u128 in Rust and BigInt in TypeScript. A planner minimum of zero is allowed; immutable positive floors remain binding. `minimumReceipt` uses quotient/remainder ceiling division and rejects a result exceeding u64. Human-unit conversion rejects excess decimal places instead of rounding an approval.

| Enum | Value 0 | Value 1 | Value 2 |
| --- | --- | --- | --- |
| PolicyMode / `mode` | Patient / `patient` | CompleteOnly / `complete_only` | invalid |
| ExecutionKind / `kind` | Partial / `partial` | Complete / `complete` | invalid |
| Lifecycle | Active / `active` | Completed / `completed` | Cancelled / `cancelled` |
| Registry network | invalid | devnet | invalid |
| Source token index | pool token_0 is source | pool token_1 is source | invalid |

Initial accounting is raised `0`, spent `[0,0,0]`, sequence `0`, Active. `begin` requires Active, raised below target, exact expected sequence, `now.unix_timestamp < expires_at`, and `now.slot <= valid_until_slot`. Thus expiry is exclusive and the attempt slot deadline is inclusive. Partial is prohibited for Complete-only. Each batch declares one to three distinct sources.

Call `begin` once; check whether more cash is needed before each leg; apply the observed effects of each executed CPI; then call `finalize` **once after the loop**. Finalization requires at least one executed leg, all declared legs unless the target has already been reached, and the final target for Complete. It increments sequence once with checked arithmetic and marks Completed when raised reaches target. Surplus above the approved ceiling causes failure; output is not clipped. No intermediate working accounting may be stored.

Cancellation changes Active to Cancelled without incrementing sequence, including at maximum sequence. Terminal states cannot be cancelled or executed again. Expiry is derived from Clock and is not a stored lifecycle variant. Recovery is allowed after cancellation, completion, or expiry. Token donations never raise caps or recorded cash. Recipient spending never decreases historical recorded cash.

## 2. Fixed identities and PDA domains

| Identity | Canonical v1 value |
| --- | --- |
| Legacy Token program | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| Associated Token program | `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL` |
| System program | `11111111111111111111111111111111` |
| Devnet Raydium CPMM program | `DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb` |
| Devnet CPMM authority | `CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq` |
| Devnet genesis hash | `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` |

The CPMM program is the [published Raydium devnet identity](https://docs.raydium.io/raydium/for-developers/program-addresses). The authority is the PDA under that program with UTF-8 seed `vault_and_lp_mint_auth_seed`; independently derive/check the documented identity and bump in T01/T04 rather than trusting registry bytes. The target configuration validator, proposed as `DevnetConfigSchema`, must bind the full devnet genesis hash shown above. Revalidate it through public RPC in T00; clients compare `getGenesisHash` before mutation. The stored network byte is a domain marker, not an onchain proof of the RPC cluster.

Mandate seeds are `[UTF8("mandate"), owner_pubkey_32_bytes, nonce_16_raw_bytes]` under the FolioCash program. Nonce JSON is exactly 32 lowercase hexadecimal characters. The hex text itself is not a seed. Registry seeds are `[UTF8("registry"), [0x01,0x00]]`, with registry version encoded as u16 little endian. Store and validate the canonical PDA bump.

Mandate source vaults are the canonical legacy-token ATAs of the mandate PDA and each registered source mint. Recovery destinations are the owner's canonical source ATAs. Payout is the canonical legacy-token ATA of the immutable recipient and settlement mint. The default owner-facing flow uses owner as recipient; the reusable SDK accepts an explicit recipient.

The actual FolioCash program ID, bootstrap signer, source/settlement mints and pools come from the reviewed deployment configuration. `InitializeRegistry` checks the compile-time bootstrap authority. There is no registry amendment/close instruction. Every mandate stores the registry address and payload hash. The stored `programAddress` must match both the actual invoked program and the RPC account owner; trusting the self-reported field alone is invalid.

## 3. Instruction data

All integers are packed little endian, without alignment padding. Every instruction begins with tag u8 and schema-version u8 equal to 1. Reject unknown tags, unknown enum values, malformed booleans, any truncated input, any trailing byte and noncanonical protected entries. No Rust `repr(C)` or in-memory struct serialization defines this codec.

### CreateAndFundMandate — tag 0, exactly 115 bytes

| Offset | Length | Field |
| --- | --- | --- |
| 0 | 1 | tag = 0 |
| 1 | 1 | schema version = 1 |
| 2 | 16 | nonce |
| 18 | 1 | policy mode |
| 19 | 8 | target u64 |
| 27 | 8 | surplus u64 |
| 35 | 8 | expires_at i64 |
| 43 | 24 | source 0: cap u64, floor_num u64, floor_den u64 |
| 67 | 24 | source 1: same fields |
| 91 | 24 | source 2: same fields |

The owner, planner, recipient, registry and token accounts are supplied as validated accounts and stored in state, not duplicated in instruction data. The owner's approval must display all immutable identities and terms. Funding transfers exactly each positive cap. A protected source causes no deposit and does not require creation of its otherwise unused ATA. Existing canonical mandate ATAs may contain unsolicited deposits; those deposits never increase cap or raised.

### ExecuteBatch — tag 1, exactly `20 + 17 * leg_count` bytes

| Offset | Length | Field |
| --- | --- | --- |
| 0 | 1 | tag = 1 |
| 1 | 1 | schema version = 1 |
| 2 | 8 | expected_sequence u64 |
| 10 | 8 | valid_until_slot u64 |
| 18 | 1 | execution kind |
| 19 | 1 | leg_count: 1–3 |
| 20 + 17j | 1 | leg j source index: 0–2 |
| 21 + 17j | 8 | leg j authorized amount_in u64 |
| 29 + 17j | 8 | leg j planner min_out u64 |

The lengths are 37, 54 and 71 bytes. Leg order is significant. Only a prefix may execute when the target is reached early. All declared account groups must be validated before any CPI, including groups that later become unnecessary. The exact stored planner is a required signer. A relayer fee payer is assembled outside this instruction; signature verification covers the complete transaction message.

### Cancel — tag 2, exactly two bytes

Data is `[2,1]`; no payload. The owner signs. A retained terminal record prevents the same owner/nonce PDA from being reinitialized, even after all source ATAs are closed.

### Recover — tag 3, exactly four bytes

Data is `[3,1,source_index,close_empty]`. Source index is 0–2; boolean is exactly 0 or 1. The owner signs and pays any destination ATA setup. Recover the entire actual source vault balance, including donations, to the owner's canonical source ATA. If requested, close the now-empty source ATA with rent returned to the owner. Do not close the mandate record or change cumulative raised, spent or sequence. An already missing source ATA is not an initialized token account; clients may omit that recovery instruction after a confirmed read.

### InitializeRegistry — tag 4, exactly 749 bytes

The two-byte header is followed by the 747-byte canonical registry payload below. Check the fixed bootstrap signer, registry PDA and absence of an initialized registry. Read/validate supplied mint and CPMM account relationships before writing the immutable registry. Normal system-owned, empty-data PDA prefunding must not be mistaken for a previously initialized mandate/registry; creation must securely allocate/assign/top up as appropriate. An initialized program record must always be rejected.

## 4. Canonical registry protocol payload

Hash is SHA-256 over **exactly these 747 bytes**, without JSON, account header, program address, bump or client lookup-table metadata. The mandate separately binds program and registry address. Hashing an ALT identity would make later transaction encoding choices incorrectly change protocol identity.

| Payload offset | Length | Field |
| --- | --- | --- |
| 0 | 2 | registry_version = 1 (u16 LE) |
| 2 | 1 | network = 1 (devnet) |
| 3 | 1 | source_count = 3 |
| 4 | 32 | legacy Token program |
| 36 | 32 | Associated Token program |
| 68 | 32 | devnet CPMM program |
| 100 | 32 | CPMM authority PDA |
| 132 | 32 | settlement mint |
| 164 | 1 | settlement decimals = 6 |
| 165 | 194 | source 0 |
| 359 | 194 | source 1 |
| 553 | 194 | source 2 |

Each 194-byte source record has:

| Relative offset | Length | Field |
| --- | --- | --- |
| 0 | 32 | source mint |
| 32 | 1 | source decimals = 6 |
| 33 | 32 | pool state |
| 65 | 32 | AMM config |
| 97 | 32 | source reserve vault |
| 129 | 32 | settlement reserve vault |
| 161 | 32 | observation state |
| 193 | 1 | source_token_index, 0 or 1 |

`source_token_index=0` means the exact source mint/vault are token_0 and the exact settlement mint/vault are token_1 in the actual pool state. Index 1 reverses those roles. Bootstrap and every execution validate these relationships through actual account readback. The registry fixes identities; it does not pretend external reserves, fees or activity are immutable. Quotes must read current fee configuration, including creator fees, through the pinned Raydium quote adapter.

## 5. State accounts

### Registry: exactly 821 bytes

| Offset | Length | Field |
| --- | --- | --- |
| 0 | 8 | ASCII `FLCREG01` |
| 8 | 1 | schema version = 1 |
| 9 | 1 | PDA bump |
| 10 | 32 | FolioCash program address |
| 42 | 32 | canonical payload SHA-256 bytes |
| 74 | 747 | canonical protocol payload |

`RegistryView` adds the account address from the read context and optional `clientMetadata: { lookupTableAddress?, label? }`. Client metadata is neither encoded nor hashed. `verifyRegistryHash` performs the separate cryptographic check; decoding bytes alone is not an account-owner/PDA/hash verification.

### Mandate: exactly 388 bytes

| Offset | Length | Field |
| --- | --- | --- |
| 0 | 8 | ASCII `FLCMAND1` |
| 8 | 1 | schema version = 1 |
| 9 | 1 | PDA bump |
| 10 | 16 | nonce |
| 26 | 32 | FolioCash program address |
| 58 | 32 | owner |
| 90 | 32 | planner |
| 122 | 32 | recipient owner |
| 154 | 32 | recipient settlement ATA |
| 186 | 32 | immutable registry address |
| 218 | 32 | canonical registry payload hash |
| 250 | 8 | target |
| 258 | 8 | surplus |
| 266 | 8 | expiry Unix seconds i64 |
| 274 | 1 | policy mode |
| 275 | 24 | source 0 cap/floor_num/floor_den |
| 299 | 24 | source 1 cap/floor_num/floor_den |
| 323 | 24 | source 2 cap/floor_num/floor_den |
| 347 | 8 | cumulative attributable raised |
| 355 | 24 | cumulative spent[0], spent[1], spent[2] |
| 379 | 8 | sequence |
| 387 | 1 | lifecycle |

The DTO exposes immutable fields under `terms`, mutable fields under `accounting`. Its validation checks spent ≤ caps, raised ≤ target + surplus, Completed at/above target, and Active/Cancelled below target. Vault balances are read separately; they are not substitutes for stored accounting.

## 6. Instruction account order and privileges

`R` means read access, `W` means writable, `S` means required signer. Privileges describe minimum requirements: Solana may aggregate writable/signer flags when an allowed address occupies multiple roles or pays transaction fees. Do not reject the legitimate aggregation merely because a read-only role receives an extra flag.

### CreateAndFundMandate: 19 accounts

| Index | Role | Privileges |
| --- | --- | --- |
| 0 | owner; setup payer | W,S |
| 1 | planner to store | R |
| 2 | recipient owner to store | R |
| 3 | registry | R |
| 4 | derived mandate PDA | W |
| 5 | settlement mint | R |
| 6 | recipient settlement ATA | W |
| 7 | legacy Token program | R, executable |
| 8 | Associated Token program | R, executable |
| 9 | System program | R, executable |
| 10 + 3i | source i mint | R |
| 11 + 3i | owner source i ATA | W |
| 12 + 3i | mandate source i ATA | W |

All three source groups exist in source-index order. For a protected source, canonical-address checks still apply; absent source token accounts need not be initialized or funded. If a supplied protected ATA already exists, validate its legacy token semantics before use. No planner signature is needed for creation.

### ExecuteBatch: `8 + 7 * leg_count` accounts

| Index | Role | Privileges |
| --- | --- | --- |
| 0 | exact stored planner | R,S |
| 1 | stored immutable registry | R |
| 2 | mandate PDA | W |
| 3 | exact stored recipient settlement ATA | W |
| 4 | legacy Token program | R, executable |
| 5 | exact devnet CPMM program | R, executable |
| 6 | exact CPMM authority PDA | R |
| 7 | settlement mint | R |
| 8 + 7j | leg j source mint | R |
| 9 + 7j | leg j mandate source ATA | W |
| 10 + 7j | leg j registered pool state | W |
| 11 + 7j | leg j registered AMM config | R |
| 12 + 7j | leg j registered source reserve vault | W |
| 13 + 7j | leg j registered settlement reserve vault | W |
| 14 + 7j | leg j registered observation state | W |

Groups follow signed leg order, not sorted source order. The vetted Raydium exact-input CPI accounts are: mandate signer, CPMM authority, AMM config, pool state, mandate source ATA, recipient settlement ATA, source reserve, settlement reserve, legacy input Token program, legacy output Token program, source mint, settlement mint, observation state. The repeated legacy Token address in the CPI is an allowed alias. Read Clock via the runtime sysvar interface, not an extra unlisted account.

Validate every declared group before CPI. Snapshot vault and recipient amounts, release data borrows, invoke, reload, use checked balance differences, and apply actual effects. Failed transaction logs cannot become committed receipts. CPI errors propagate rather than being converted to success or partial accounting.

### Cancel: two accounts

| Index | Role | Privileges |
| --- | --- | --- |
| 0 | exact stored owner | R,S |
| 1 | mandate PDA | W |

No registry, DEX account, planner or web backend is needed.

### Recover: nine accounts

| Index | Role | Privileges |
| --- | --- | --- |
| 0 | owner; ATA payer and rent recipient | W,S |
| 1 | stored registry | R |
| 2 | mandate PDA, used as token authority | R |
| 3 | selected source mint | R |
| 4 | selected mandate source ATA | W |
| 5 | owner source ATA | W |
| 6 | legacy Token program | R, executable |
| 7 | Associated Token program | R, executable |
| 8 | System program | R, executable |

No pool, planner, settlement recipient, worker or reference-price account is required. The mandate record is read-only because recovery does not revise its historical receipt.

### InitializeRegistry: 26 accounts

| Index | Role | Privileges |
| --- | --- | --- |
| 0 | compile-time bootstrap authority; payer | W,S |
| 1 | registry PDA | W |
| 2 | System program | R, executable |
| 3 | legacy Token program | R, executable |
| 4 | Associated Token program | R, executable |
| 5 | devnet CPMM program | R, executable |
| 6 | CPMM authority PDA | R |
| 7 | settlement mint | R |
| 8 + 6i | source i mint | R |
| 9 + 6i | source i pool state | R |
| 10 + 6i | source i AMM config | R |
| 11 + 6i | source i source reserve vault | R |
| 12 + 6i | source i settlement reserve vault | R |
| 13 + 6i | source i observation state | R |

### Aliases and token-account validation

Owner, planner and recipient identity roles may equal each other. Owner as recipient is the default. AMM config may be shared by several registered pools. The fixed Token/ATA/CPMM programs, CPMM authority and settlement mint are shared across per-source work as their roles require. A transaction fee payer may also be an existing signer role.

The three source mints and settlement mint are distinct. Pools, all six reserve vaults, observation states, mints and executable program identities must not collide with each other or with a mandate/user ATA. A shared AMM config must not alias another role. Mandate and registry PDAs must be distinct from each other and all inappropriate authorities/program/mint/token/pool roles. Mandate source ATAs, owner source ATAs and recipient settlement ATA cannot alias across different mint/authority roles. Source reserve and settlement reserve are never the same account; three pools have distinct reserve accounts despite sharing a settlement mint.

Require the exact legacy Token program ID **and** correct account ownership, expected mint, expected token authority, canonical ATA, initialized/non-frozen state, no unexpected delegate, and no unexpected close authority for mandate-controlled and payout token accounts. The registered mints have six decimals and no freeze authority. Creation source ATAs must have the expected owner/mint and satisfy the supported token semantics. Token-helper validation is not sufficient authorization for this protocol. Inspect the pinned helper source and enforce the explicit legacy Token program identity even if the helper also accepts Token-2022.

## 7. Stable program errors

These are `ProgramError::Custom` integers. Native Solana and Raydium CPI errors can still propagate in their own domains; an unknown custom code must not be mislabeled as FolioCash without checking the failing program. Messages are explanatory; code/name pairs are stable. Implement the canonical executable mapping in `packages/contracts/src/errors.ts` in T01 and verify it against this table.

| Code | Wrapper / codec error |
| --- | --- |
| 6000 | InvalidInstructionLength |
| 6001 | UnsupportedSchemaVersion |
| 6002 | UnknownInstruction |
| 6003 | InvalidEnum |
| 6004 | InvalidBoolean |
| 6005 | InvalidAccountCount |
| 6006 | MissingRequiredSignature |
| 6007 | AccountNotWritable |
| 6008 | WrongProgramOwner |
| 6009 | InvalidDiscriminator |
| 6010 | InvalidAccountSize |
| 6011 | InvalidPda |
| 6012 | InvalidOwner |
| 6013 | InvalidPlanner |
| 6014 | RegistryMismatch |
| 6015 | RegistryHashMismatch |
| 6016 | RegistryAlreadyInitialized |
| 6017 | MandateAlreadyInitialized |
| 6018 | InvalidBootstrapAuthority |
| 6019 | UnsupportedNetwork |
| 6020 | WrongTokenProgram |
| 6021 | WrongAssociatedTokenProgram |
| 6022 | WrongSystemProgram |
| 6023 | InvalidMint |
| 6024 | InvalidTokenAccount |
| 6025 | InvalidTokenAuthority |
| 6026 | InvalidRecipient |
| 6027 | ForbiddenAccountAlias |
| 6028 | UnexpectedDelegate |
| 6029 | UnexpectedCloseAuthority |
| 6030 | InvalidMintDecimals |
| 6031 | MintHasFreezeAuthority |
| 6032 | RecoveryNotAllowed |
| 6033 | InvalidRegistryVersion |
| 6034 | InvalidRegistryBindings |
| 6035 | InsufficientInventory |
| 6036 | WrongExecutableProgram |
| 6037 | MalformedAccountData |

| Code | Pure `mandate-core::Reject` |
| --- | --- |
| 6100 | ZeroTarget |
| 6101 | NoPermittedInventory |
| 6102 | InvalidFloorDenominator |
| 6103 | InvalidEligibleFloor |
| 6104 | NoncanonicalProtectedFloor |
| 6105 | TargetSurplusOverflow |
| 6106 | PolicyExpired |
| 6107 | Inactive |
| 6108 | InvalidAccounting |
| 6109 | TargetAlreadyReached |
| 6110 | StaleSequence |
| 6111 | AttemptExpired |
| 6112 | InvalidLegCount |
| 6113 | PartialNotAllowed |
| 6114 | InvalidSourceIndex |
| 6115 | SourceIndexMismatch |
| 6116 | DuplicateSource |
| 6117 | TooManyLegs |
| 6118 | ZeroEffect |
| 6119 | DebitMismatch |
| 6120 | MinimumOutputNotMet |
| 6121 | SpentOverflow |
| 6122 | CapExceeded |
| 6123 | FloorNotMet |
| 6124 | RaisedOverflow |
| 6125 | SurplusExceeded |
| 6126 | NoLegsExecuted |
| 6127 | IncompleteBatch |
| 6128 | CompleteTargetNotMet |
| 6129 | SequenceOverflow |

| Code | Adapter validation / observation |
| --- | --- |
| 6200 | PoolBindingMismatch |
| 6201 | PoolDirectionMismatch |
| 6202 | InvalidPoolState |
| 6203 | InvalidPoolAuthority |
| 6204 | InvalidPoolVault |
| 6205 | InvalidObservationState |
| 6206 | SourceBalanceIncreased |
| 6207 | RecipientBalanceDecreased |

The pure core's `WorkingState` remains uncommitted, with read-only accessors for accounting, kind, original sequence, declared count, processed-source mask and executed count. Wrapper authentication and correct effect observation are assumptions of the core, not untrusted booleans.

## 8. Library-neutral SDK and DTO contract

T01 must define `FolioCashSdk` in `packages/contracts/src/sdk-contract.ts` with the required methods: `deriveMandateAddress`, `decodeMandate`, `buildCreateAndFundInstruction`, `buildExecuteBatchInstruction`, `buildCancelInstruction`, `buildRecoverInstruction`, `buildInitializeRegistryInstruction`, and `readMandate`. Keep this interface free of placeholder runtime success paths. T07 implements its runtime exports.

Builders return `InstructionPlan = { programAddress, accounts: [{ address, writable, signer }], data: Uint8Array }`. They do not sign/broadcast, choose an execution fee payer, or access a hidden connection. Adapters convert this neutral type to web3.js or Solana Kit at the client boundary. `RpcReader.getAccount(address, options?)` is an injected interface; when options are supplied, `commitment` is required and is `confirmed` or `finalized`, and `minContextSlot` is optional. It returns null or `{ address, owner, lamports, executable, data, contextSlot }`. Integer fields remain strings. `readMandate` checks returned address, executable flag, actual account owner and canonical PDA against decoded state.

Runtime validators use strict objects and reject unknown properties. The required shared exports are `MandateView`, `RegistryView`, `MandateTerms`, `CreateMandateParams`, `ExecuteBatchParams`, `ReferenceObservation`, `StoredReferenceObservation`, `QuoteSnapshot`, `CandidatePlan`, `PlanningResult`, `GrantStatus`, `AttemptStatus`, `ExecutionReceipt`, `ApiError`, and stable program error types. Monetary HTTP/JSON values are strings; signed binary instruction data remains a Uint8Array in-process and must be encoded explicitly by transport adapters.

Reference prices and benchmark costs use exact plain decimal strings, never floating-point JSON numbers or exponent notation. Reference factors are arbitrary positive integer strings bounded to 128 digits, not restricted to u64. Provider update timestamps use UTC Unix **seconds**; local `fetchedAt`, progress timestamps and elapsed scheduling metadata use UTC Unix **milliseconds** (elapsed values are durations). Temporal freshness must be checked by the adapter separately. Successful structural parsing does not make data fresh.

`PlanningResult` can report `unknown` with an empty candidate list and explicit reasons when a quote/reference is missing. This avoids inventing a zero-valued quote merely to populate a candidate. A feasible candidate must meet its declared required cash. `no_plan_found` is a bounded-search observation; a search truncation cannot establish a global constraint violation.

Both grant and attempt progress keep `created`, `prepared`, `submitted`, `confirmed`, `finalized`, `failed`, and `unknown` distinct. Prepared means signed bytes/signature and blockhash lifetime have been durably recorded before broadcast. Submitted adds a broadcast time. Confirmed/finalized require a chain slot, and only those stages may carry a committed execution receipt. Unknown requires a signature, broadcast history and `OUTCOME_UNKNOWN`; it is not permission to mint/grant or submit a replacement without reconciliation. Failed includes an error and never a committed receipt from diagnostic logs.

`GrantStatus` includes stable `idempotencyKey`, owner, registry hash, the exact three source amounts and native SOL lamports. `AttemptStatus` includes mandate, snapshot, expected sequence, slot deadline, execution kind, signed legs, progress and nullable receipt. A receipt binds signature/slot/mandate/sequence/kind and a prefix of the signed legs; its credits exactly sum to the cumulative raised change and its sequence increments exactly once.

T01 must implement `config/devnet.schema.json` for public deployment configuration. The runtime validator must additionally check semantic constraints that JSON Schema cannot express, including decoded public-key lengths and forbidden aliases. The actual registry hash, account ownership, PDAs and pool contents still require chain verification. Do not store provider keys, signer secrets or raw authentication tokens in this configuration or exported evidence.

## 9. Capacity and verification gates

Instruction byte sizes are not transaction sizes. Registry initialization has a 749-byte payload and 26 account positions; account compression through a client ALT is likely necessary. Provision and verify that table before initializing if measured serialization requires it. Its address stays in client metadata, outside the immutable protocol payload. Measure creation/funding and initialization transactions as well as one-, two-, and three-source executions with real signatures, compute instructions and required ATA setup. A table reduces account encoding, not compute. Complete execution cannot be split across transactions to pass this gate.

T01 must generate independent cross-language golden vectors and verify exact max-u64/i64 values and malformed-input rejection. Include invalid runtime enum values as well as malformed wire bytes; inherited object-property names must never coerce to a valid enum tag. Codec tests do not establish production parser behavior, formal equivalence, or runtime atomicity. Include retained Completed/Cancelled nonce-reuse cases and verify actual reinitialization rejection in T05 program-state tests. Deployment, real mint/pool validation, substituted accounts, signer failures, CPI rollback, three-source transaction capacity, actual SDK builders and the minimal production Next/Privy build remain their owning task gates.

## 10. Execution record

After successful finalization emit one binary `sol_log_data` field. Pack ASCII `FLCRCP01` (8), mandate key (32), sequence before (8), raised before (8), execution kind (1), executed count (1), then each accepted leg as source index (1), debit (8), credit (8). Integers are little endian. Record length is 58 + 17 × executed count. The final sequence is the previous sequence plus one and the final raised total includes only the logged credits. The signing planner authorizes the instruction's entire list. The record contains its executed prefix.

Attribute records only to the expected executing program at the correct invocation depth, in a successful confirmed or finalized transaction with the expected signature, mandate and signed instruction. Require exactly one matching record, reject truncation or ambiguity, and cross-check actual token changes and onchain accounting. A failed transaction can contain convincing event bytes and still have no committed receipt.
