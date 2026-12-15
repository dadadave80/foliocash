# Operating and recovering FolioCash

The worker is a single persistent Bun process. It can propose three-source sales and sign bounded devnet grants. It has no owner key and cannot change sale limits, move the LP positions or upgrade the program. The web service holds no Solana signing keys. [An owner can cancel and recover with the CLI](../examples/cli/README.md) during any outage.

## Before starting

**This launch already has a private journal. Skip `worker:init`.** On 15 December the opening check matched both payers, the launch digest and the unused marker. The encrypted local backup restored into a separate file with zero jobs, zero reserved attempts, a clean SQLite integrity check and the restore hold active. Preserve the original journal and marker directory together. This launch refuses reinitialization. Only its [reviewed handoff](deployment.md#transfer-the-unused-journal) can supply the off-volume marker and authenticated origin required to enable a signer. This rehearsal did not exercise off-volume storage or authorize service startup.

1. Check the [funding record](funding.md) and verify the deployed program, bootstrap signature, registry, original allocation, frozen lookup table and pool identities. Use only a reviewed devnet launch. Keep the four public files together. Set the two independent public pins as described in [the environment template](../.env.example). Never derive the trust pins from a replacement bundle.
2. Set `SOLANA_RPC_URL` and `SOLANA_WS_URL` for that devnet, `SOLANA_RPC_REQUESTS_PER_MINUTE` within actual allowances, `COINGECKO_PRO_API_KEY`, `NEXT_PUBLIC_PRIVY_APP_ID` and `PRIVY_APP_SECRET`. For a confirmed sponsor key, configure the server-only [Analyst access source](data-semantics.md#analyst-access). Set the same random `WORKER_SHARED_SECRET` on both servers. The worker independently verifies the user token and the selected linked Solana wallet.
3. Set `PLANNER_KEYPAIR_PATH`, `RELAYER_KEYPAIR_PATH` and `GRANT_TREASURY_KEYPAIR_PATH` to three separate private JSON key files outside the checkout. Each must belong to the process user, have mode 0600, and match its specific public key in the signed budget. Use a long-lived private directory and a dedicated `.sqlite` file at `DATABASE_PATH`. Default local addresses are `WORKER_HOST=127.0.0.1`, `WORKER_PORT=4100` and web-side `WORKER_INTERNAL_URL=http://127.0.0.1:4100`. An explicit `PORT` takes priority. Keep worker HTTP private.
4. Backups require `FOLIOCASH_BACKUP_KEY_PATH`, an externally held file with exactly 32 random bytes. Store a separate private recovery copy. On a local rehearsal, set `FOLIOCASH_BACKUP_DIR` to an existing private directory outside the project. Production requires the four dedicated off-volume settings and verification in the [deployment guide](deployment.md). Never combine destinations. Missing or unhealthy backups pause new signing.

5. After audit and preflight, use the [stopped release export](deployment.md#verify-a-stopped-release-export) even for the first hosted start. Remove all signing keys during that job. Keep the writer stopped. Verify the full envelope and the exact successful exit before every upload. Restore the approved signing configuration only on the serving worker with the same `DATABASE_PATH` and `FOLIOCASH_RESUME_EXPORT_SHA256` set to the verified job digest.

Run the following on the reviewed destination in separate steps. Stop after preflight until the export, the operator checks and explicit permission for worker startup are in place. Starting a configured worker enables signing and sending within the supplied budgets.

```sh
bun run devnet:verify-registry
bun run preflight
```

On the approved worker deployment only, after the stopped export and independent checks, the default entrypoint starts this command.

```sh
bun run worker
```

**Initialize once.** Use `worker:init` only on an empty volume for a new launch. Configure the backup key and destination first. Initialization checks both payers' signature history against the signed setup record, creates the database exclusively and verifies the first signing marker. Preserve any partially initialized files on failure. Use `preflight` with the worker stopped before first use. It checks the unused journal, authenticated marker and full opening treasury coverage. Restart only the same deployment with the same pin on the existing volume. A replacement requires a fresh export. Investigate a missing file or marker, inconsistent schema digest, different budget or restore hold. Never reset usage by initializing another journal.

### Retired source and held destination

The one-time transfer requires an entirely unused journal. A previously broadcast, failed, expired or reserved attempt rules it out. Verify the source against both payer histories back to the signed launch before applying the exact reviewed transfer. No process should hold a signer or write to the journal during this operation. Keep the old image stopped permanently.

The transfer locks SQLite, persists retirement and a restore hold, and occupies the local first signing position with a retirement marker. It then conditionally creates and authenticates the off-volume marker at position zero. Only the encrypted destination copy carries the matching new origin and empty position. An interruption leaves the old writer disabled after retirement. Keep every checkpoint, marker and both backup directories, including after timeouts. Only an identical approved operation can resume an interrupted transfer. Never reset the source, initialize the destination, copy a raw SQLite file or roll a retired writer back to an older image.

Installation on the sole production volume requires an unused file and matching service identity. A successful install remains held. Follow the audit commands below starting at `restore:audit -- --begin` for this already installed database. An authenticated marker protects the execution attempt counter. It does not provide a distributed lock for grant issuance. Never run two signing workers or use two copies of a restored journal.

A crash immediately after publishing a file can leave two hard links. Keep the worker stopped. Check the private destination and `.folio-handoff-*/sealed.fcb` for an export or `.folio-install-*/held.sqlite` for an install. Require exactly two links with the same device and inode, matching ownership, protected permissions and no unexpected sidecars. Check the encrypted file digest, authenticated approval, launch, hold, original transfer and marker against independent records. For a database, compare against the authenticated archive and the recorded restore hold. Only after separate review remove the redundant temporary link, sync its directory and recheck the surviving file. Preserve the source database, destination, archives and all markers. If any fact is uncertain, keep signing paused.

## What to monitor

| Signal | Interpretation and action |
| --- | --- |
| `/healthz` returns 200 | HTTP process available. Check `/readyz` on the private worker and `/api/status` on web separately. |
| `ready` is false | Read `reason`, `heartbeatAt`, `lastChainAt`, `lastReferenceAt` and `lastFillAt`. A running process can have stale observations. Keep approval paused until the underlying check recovers. |
| No active mandates | With a connected socket the scan interval can reach four minutes. Portfolio activity wakes the scheduler. Idle data may be stale and must refresh before approval. |
| Missing socket or RPC errors | Reconnect automatically and scan confirmed state. Socket notifications are hints. Backoff and the sliding RPC limit protect the provider. Check quotas and endpoint health before increasing traffic. |
| Missing or old prices | A reference older than 120 seconds or a pool snapshot older than five seconds cannot support funding. Do not replace a missing benchmark or relax a floor. An acknowledged wait requires healthy inputs. |
| `grantService` paused or exhausted | Verify each source balance, payer balance after retained rent, claim count and outstanding reservations. Never silently refill the treasury, issue a second claim or count a transfer as proceeds. |
| Relayer exhausted | New authorizations and sales pause. Previously authorized limits stay binding. Review the signed budget, committed fees and signing positions. |
| Storage, schema or backup error | Stop new work and investigate volume health, encryption key, rotation receipts and free capacity. Retain the journal and its WAL sidecars. |

The configured Helius client spaces at most ten requests, five filtered scans and one submission per second using a shared in-process queue. It rejects excess backlog without automatically resending. Check [provider limits](https://www.helius.dev/docs/billing/rate-limits) and [credit charges](https://www.helius.dev/docs/billing/credits). Other processes consume the same account allowance. The configured devnet WebSocket wakes the worker for a fresh HTTP scan. Unacknowledged subscriptions and duplicate IDs trigger reconnection. Confirm active and idle coverage with the [read-only transport check](preflight.md). The browser uses a separate public RPC for owner operations.

The worker allows 180 HTTP RPC requests per sliding minute by default. Active mandates and pending outcomes are checked at roughly 15-second intervals, with jitter and backoff. A pass rotates up to eight pending jobs within a five-second scheduling window before considering up to six new plans in a seven-second window. In-flight network calls may finish later. Persistent errors increase retry delay. Daily encrypted snapshots rotate across seven slots and a separate pre-deploy export. Hourly maintenance checks the launch and backup status.

### Discovery and provider usage

Only the list of mandate addresses survives between scheduled discovery reads. A confirmed read checks the clock, mandate states, market accounts, funding wallets and selected vaults together. The planner counts latency from the start of that read against the five-second freshness limit. After an attempted sale, subsequent planning uses a fresh read. A signer still refreshes the payer and mandate and simulates the transaction. A later response at an older slot cannot restore funding readiness.

A program notification, a new connection or a change in subscription mode prompts a full scan. While HTTP is catching up with a notification, the worker retries for up to 30 seconds for that slot. Pool notifications prompt an updated market read. Without a notification, the worker repeats the full search every four minutes with an acknowledged socket or every minute during an outage. A scan finding over 50 active records switches to ordinary full discovery and separate reads. It does not truncate the portfolio.

The [one-hour scheduling tests](../apps/worker/tests/discovery.test.ts) simulate a continuously active planner with unchanged markets and no jitter. Each 15-second check uses three ordinary calls for network identity, grouped accounts and the current deposit minimum. [Helius lists](https://www.helius.dev/docs/billing/credits) one credit per standard call, ten for a program scan and one million monthly credits on Free.

| Active background work | Ordinary calls per hour | Program scans per hour | Credits over 31 days |
| --- | ---: | ---: | ---: |
| WebSocket acknowledged | 720 | 15 | 647,280 |
| WebSocket unavailable | 720 | 60 | 982,080 |

These are scheduling estimates. Leave room for startup, operator and browser activity, subscriptions, account changes, hourly checks, simulations, transactions, retries and other projects. A continuous outage leaves only 17,920 credits under this example allowance. The minute limit cannot protect a monthly balance. Check actual remaining credits and billing controls before launch and during operation. If the allowance is inadequate, pause the service and report the constraint. Do not turn on paid overages. Owner recovery remains available independently.

## Pending signatures

SQLite uses a private file, WAL, full synchronization, atomic reservations and a unique live attempt per mandate. A claim is unique by both hashed Privy identity and operating wallet for this registry. Retain all signed identities, validity bounds, reservations, snapshots and final effects. Do not include private journal rows in public reports.

The launch allows 500 distinct signed executions, with at most 5,000,000 lamports in total fees and 10,000 per attempt. Failed and expired signatures count once even at lower or zero fees. Starter claims use a separate budget. The worker checks the serialized message, including its blockhash, against earlier signing records. Only reconciliation may resend identical bytes. It keeps the same signature and position.

Before signing, the worker creates and reads back an authenticated marker, takes the SQLite writer lock and checks quote freshness again. It binds the message digest and position to the job. If the quote has already expired before signing, only that running worker can reuse the unissued marker after another verified read. Failed writes, inconsistent reads or an interrupted signer stop new signing until restart and reconciliation. On restart every retained position counts, even if a crash prevented the signed bytes reaching SQLite. This can reduce remaining capacity. Never delete a marker to reclaim it.

Keep the original backup key, destination and all 501 possible markers, including marker 0, outside backup rotation. A conditional write collision or uncertain readback blocks further signing until the history is verified again. On restart a restored journal can catch up to later markers. A missing index, mismatched key or changed destination blocks startup. Losing the same trailing entries from both the journal and marker store can erase evidence of signatures that never landed. Keep signing paused if retention is uncertain.

| Stage | Response |
| --- | --- |
| Created | Reserved, unsigned. A stale plan is discarded on restart. An existing claim reuses its request identity. |
| Prepared | Signed bytes are durable. A send transition must commit before network access. An unsent grant may renew only after finalized expiry, absent signature history and a recorded expiration of the original bytes. |
| Submitted or unknown | Reconcile the stored signature with history. Only identical bytes may be retried during validity. A timeout, a closed browser, or a missing result after expiry never authorizes a new signature. Keep uncertain balances reserved. |
| Confirmed | Verify exact transaction bytes, payer and actual effects. Continue to finality. If observations disagree, return to unknown. |
| Finalized or failed | Inspect transaction metadata, charges and receipt provenance. A failed transaction may incur a fee. Failed CPI logs never create cash. |

If a signature status is missing, the worker queries finalized and then confirmed transaction history. A missing response differs from an explicit empty result. Malformed error details, a slot newer than the reporting bank, mismatched signatures or unexplained balance changes keep the reservation unresolved. For a rejection, only the payer fee can change native balances. Any reported token rows must match the expected accounts and mints, remain funded and agree before and after. Missing token observations are possible when account loading fails.

For a successful grant, the treasury pays the exact owner credit, network fee and any required deposits for the owner's new token accounts. A prior lamport donation can reduce a deposit. All existing token account deposits stay unchanged. The verifier compares each treasury debit with the corresponding starter credit and requires no change to settlement cash.

Use the [local restart harness](../tools/worker-loopback.ts) for hard stops and the [service harness](../tools/service-loopback.ts) for autonomous operation. They run against ephemeral validators. Follow [the network isolation instructions](program-tests.md#reproduce) first. Repeat on an approved live setup before claiming production durability.

## Restore and release the hold

Stop all original worker replicas and any other users of the signing keys. Keep their journals, sidecars and signed identity history. Select a known-good encrypted archive and compare its SHA-256 to a separately recorded receipt. Use the matching launch, schema and private key. Allow space for the original, recovered database and working files. A restored archive may lack later grants even if its integrity check passes.

```sh
bun --no-env-file run restore:db -- --archive "$ARCHIVE" --destination "$NEW_DATABASE" \
  --archive-sha256 "$ARCHIVE_SHA256" --target-sha256 "$INSTALLATION_TARGET_SHA256"
export DATABASE_PATH="$NEW_DATABASE"
bun run restore:audit -- --begin --archive-sha256 "$ARCHIVE_SHA256"
bun run restore:audit -- --release --archive-sha256 "$ARCHIVE_SHA256"
```

For a hosted recovery, start with the original `DATABASE_PATH`, a private archive outside `/data`, the reviewed target digest, bucket credentials and the original backup key. Do not supply transaction signers. The launcher refuses them for install, restore and audit. Use the [production recovery instructions](deployment.md#encrypted-backup-and-recovery) for the independent volume pin, first marker read and conditional export rules. Local restores take only the archive and destination options.

The new destination must be unused. The restored database is held across restarts. Begin records a fresh [confirmed blockhash lifetime](https://solana.com/docs/rpc/http/getlatestblockhash) **after all old signers stop**. A release attempt before expiry fails. Retry the release step once the [finalized bank's block height](https://solana.com/docs/rpc/http/getepochinfo) exceeds the recorded limit. All [address-history pages](https://solana.com/docs/rpc/http/getsignaturesforaddress) must be served at or beyond that bank's slot. The tool reads both payer histories back to the signed prefunding anchor, checks archived bytes and observed debits, and detects concurrent database changes. It cannot broadcast.

- Check the grant and attempt indexes, each job's reservation and charge, submission times, immutable signature records and remaining budgets. A created job still reserves funds. For an unsigned attempt, the journal itself is the only witness to the original fee quote. The audit checks its bounds and requires the full charge until a documented release.
- A missing anchor, incomplete history, unexplained activity, changed barrier or archived preparation leaves the hold in place. A previously unknown credit to a payer also requires review. Restore a later intact journal or reconcile against operator records. Never clear the checkpoint by hand. A lost user-to-wallet claim mapping cannot be reconstructed from an onchain recipient alone.
- A successful release records the payer history audit and invalidates the previous daily backup checkpoint. The hosted database stays paused after audit. Make a fresh stopped export against the audited path and original marker store. The exporter authenticates missed execution markers and charges their attempt slots conservatively. Verify the new receipt and deployment before resuming a single worker. The worker verifies the signing history separately before it can sign. Verify a new encrypted backup, the exact pending signatures, grant deduplication, reservations, cumulative receipts and worker health before reopening traffic.
- For rollback, retain the original image and matching schema for analysis. Account for intervening transactions. A serving rollback needs a compatible image that enforces the fresh export and journal check. If the restored state cannot be reconciled, leave signing stopped and direct owners to the independent recovery path.
