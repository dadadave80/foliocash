# Operating and recovering FolioCash

The worker is a single persistent Bun process. It can propose three-source sales and sign bounded devnet grants. It has no owner key and cannot change sale limits, move the LP positions or upgrade the program. The web service holds no Solana signing keys. [An owner can cancel and recover with the CLI](../examples/cli/README.md) during any outage.

## Before starting

1. Check the [funding record](funding.md) and verify the deployed program, bootstrap signature, registry, original allocation, frozen lookup table and pool identities. Use only a reviewed devnet launch. Keep the four public files together. Set the two independent public pins as described in [the environment template](../.env.example). Never derive the trust pins from a replacement bundle.
2. Set `SOLANA_RPC_URL` and `SOLANA_WS_URL` for that devnet, `SOLANA_RPC_REQUESTS_PER_MINUTE` within actual allowances, `COINGECKO_PRO_API_KEY`, `NEXT_PUBLIC_PRIVY_APP_ID` and `PRIVY_APP_SECRET`. Set the same random `WORKER_SHARED_SECRET` on both servers. The worker independently verifies the user token and the selected linked Solana wallet.
3. Set `PLANNER_KEYPAIR_PATH`, `RELAYER_KEYPAIR_PATH` and `GRANT_TREASURY_KEYPAIR_PATH` to three separate private JSON key files outside the checkout. Each must belong to the process user, have mode 0600, and match its specific public key in the signed budget. Use a long-lived private directory and a dedicated `.sqlite` file at `DATABASE_PATH`. Default local addresses are `WORKER_HOST=127.0.0.1`, `WORKER_PORT=4100` and web-side `WORKER_INTERNAL_URL=http://127.0.0.1:4100`. An explicit `PORT` takes priority. Keep worker HTTP private.
4. Backups require `FOLIOCASH_BACKUP_KEY_PATH`, an externally held file with exactly 32 random bytes. Store a separate private recovery copy. On a local rehearsal, set `FOLIOCASH_BACKUP_DIR` to an existing private directory outside the project. Production requires the four dedicated off-volume settings and verification in the [deployment guide](deployment.md). Never combine destinations. Missing or unhealthy backups pause new signing.

Run the following from the repository root after operator approval for the selected devnet resources. Starting a configured worker enables signing and sending with the supplied budgets.

```sh
bun run devnet:verify-registry
bun run worker:init
bun run preflight
bun run worker
```

**Initialize once.** Use `worker:init` only on an empty volume for a new launch. It checks both payers' signature history against the signed setup record, and creates the database exclusively. Restart directly with `bun run worker` on the existing volume. A missing file, inconsistent schema digest, different budget or restore hold must be investigated. Do not create a new budget by reinitializing a lost journal. Preflight's opening treasury coverage is intentionally stricter than the steady-state balance test.

## What to monitor

| Signal | Interpretation and action |
| --- | --- |
| `/healthz` returns 200 | HTTP process available. Check `/readyz` on the private worker and `/api/status` on web separately. |
| `ready` is false | Read `reason`, `heartbeatAt`, `lastChainAt`, `lastReferenceAt` and `lastFillAt`. A running process can have stale observations. Keep approval paused until the underlying check recovers. |
| No active mandates | With a connected socket the scan interval can reach four minutes. Portfolio activity wakes the scheduler. Idle data may be stale and must refresh before approval. |
| Missing socket or RPC errors | Reconnect automatically and scan confirmed state. Socket notifications are hints. Backoff and the sliding RPC limit protect the provider. Check quotas and endpoint health before increasing traffic. |
| Missing or old prices | A reference older than 120 seconds or a pool snapshot older than five seconds cannot support funding. Do not replace a missing benchmark or relax a floor. An acknowledged wait requires healthy inputs. |
| `grantService` paused or exhausted | Verify each source balance, payer balance after retained rent, claim count and outstanding reservations. Never silently refill the treasury, issue a second claim or count a transfer as proceeds. |
| Relayer exhausted | New authorizations and sales pause. Previously authorized limits stay binding. Review the signed budget and committed fees. |
| Storage, schema or backup error | Stop new work and investigate volume health, encryption key, rotation receipts and free capacity. Retain the journal and its WAL sidecars. |

Default operating limits are 180 HTTP RPC requests per sliding minute, 15 seconds between active scans and 60 seconds between disconnected idle scans, with jitter. A pass rotates up to eight pending jobs within a five-second scheduling window before considering up to six new plans in a seven-second window. In-flight network calls may finish later. Persistent errors increase retry delay. Daily encrypted snapshots rotate across seven slots and a separate pre-deploy export. Hourly maintenance checks the launch and backup status.

## Pending signatures

SQLite uses a private file, WAL, full synchronization, atomic reservations and a unique live attempt per mandate. A claim is unique by both hashed Privy identity and operating wallet for this registry. Retain all signed identities, validity bounds, reservations, snapshots and final effects. Do not include private journal rows in public reports.

| Stage | Response |
| --- | --- |
| Created | Reserved, unsigned. A stale plan is discarded on restart. An existing claim reuses its request identity. |
| Prepared | Signed bytes are durable. A send transition must commit before network access. An unsent grant may renew only after finalized expiry, absent signature history and a recorded expiration of the original bytes. |
| Submitted or unknown | Reconcile the stored signature with history. Only identical bytes may be retried during validity. A timeout, a closed browser, or a missing result after expiry never authorizes a new signature. Keep uncertain balances reserved. |
| Confirmed | Verify exact transaction bytes, payer and actual effects. Continue to finality. If observations disagree, return to unknown. |
| Finalized or failed | Inspect transaction metadata, charges and receipt provenance. A failed transaction may incur a fee. Failed CPI logs never create cash. |

Use the [local restart harness](../tools/worker-loopback.ts) for hard stops and the [service harness](../tools/service-loopback.ts) for autonomous operation. They run against ephemeral validators. Follow [the network isolation instructions](program-tests.md#reproduce) first. Repeat on an approved live setup before claiming production durability.

## Restore and release the hold

Stop all original worker replicas and any other users of the signing keys. Keep their journals, sidecars and signed identity history. Select a known-good encrypted archive and compare its SHA-256 to a separately recorded receipt. Use the matching launch, schema and private key. Allow space for the original, recovered database and working files. A restored archive may lack later grants even if its integrity check passes.

```sh
bun run restore:db -- --archive "$ARCHIVE" --destination "$NEW_DATABASE"
export DATABASE_PATH="$NEW_DATABASE"
bun run restore:audit -- --begin --archive-sha256 "$ARCHIVE_SHA256"
bun run restore:audit -- --release --archive-sha256 "$ARCHIVE_SHA256"
```

The new destination must be unused. The restored database is held across restarts. Begin records a fresh [confirmed blockhash lifetime](https://solana.com/docs/rpc/http/getlatestblockhash) **after all old signers stop**. A release attempt before expiry fails. Retry the release step once the [finalized bank's block height](https://solana.com/docs/rpc/http/getepochinfo) exceeds the recorded limit. All [address-history pages](https://solana.com/docs/rpc/http/getsignaturesforaddress) must be served at or beyond that bank's slot. The tool reads both payer histories back to the signed prefunding anchor, checks archived bytes and observed debits, and detects concurrent database changes. It cannot broadcast.

- A missing anchor, incomplete history, unexplained activity, changed barrier or archived preparation leaves the hold in place. A previously unknown credit to a payer also requires review. Restore a later intact journal or reconcile against operator records. Never clear the checkpoint by hand. A lost user-to-wallet claim mapping cannot be reconstructed from an onchain recipient alone.
- A successful release records the audit and invalidates the previous daily backup checkpoint. Restart a single worker on the reviewed file. Verify a new encrypted backup, the exact pending signatures, grant deduplication, reservations, cumulative receipts and worker health before reopening traffic.
- To roll back code, keep the original image and matching schema. Account for any transactions since the snapshot before switching. If the restored state cannot be reconciled, leave signing stopped and direct owners to the independent recovery path.
