# FolioCash operations

## Current status

**[FolioCash](https://foliocash.up.railway.app/planner) supports wallet access without the worker.** In this mode, **Sign in** opens Privy. The browser reads finalized SOL and test token balances, mandates and receipts directly from devnet. Visitors can also save a draft or inspect the past sale without signing in. The site disables transaction signing, grants, live quotes and sales.

Use the Free web service on port 3000 with sleeping enabled. Keep the port, program ID and bootstrap authority. Set `NEXT_PUBLIC_PRIVY_APP_ID`, the exact HTTPS `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_WALLET_ONLY=true` on the web service at build time and runtime. Allow the same origin in Privy. The image includes the signed public launch files. This mode needs no worker credentials, signing keys or journal. Check the Sign in dialog on the deployed origin and confirm the worker stays stopped.

At 21:06 UTC on 15 December 2026 Railway reported one running web replica, zero running worker replicas and US$0 billed and projected. The earlier inventory in the [hosting record](../artifacts/hosting-gate.json) predates the web deployment. The private worker has no public domain or TCP proxy. It has a 500 MB volume at `/data` and a private bucket. The [first GitHub Actions run](https://github.com/dadadave80/foliocash/actions/runs/49559022569) passed all four jobs on standard Linux runners. The hosting gate still requires evidence for ongoing costs, live worker operation, production journal recovery and hosted wallet journeys.

**The synthetic storage check and initial directory setup passed.** The private bucket retained one synthetic 64-byte marker and rejected an attempted overwrite. A separate [replacement check](#check-conditional-backup-replacement) used a fresh path. Railway accepted a matching ETag, rejected the stale version and returned the expected newer bytes. Following two stopped setups and metadata checks, the reviewed job verified an empty, Bun-owned 0700 directory on the intended worker volume. The [receipt and stopped status](../artifacts/hosting-gate.json) establish initial ownership only. The first recovery upload failed before a build. Its approved replacement and the subsequent verification job used four native bucket references. The second job authenticated the same 127,020-byte sample, verified a restore hold and left the worker directory empty. Keep the synthetic object separate from the live signing history.

**The private provider check passed and stopped.** Three earlier checks stopped before network access. A [separate diagnostic](#identify-an-empty-runtime-setting) identified the blank `RAILWAY_GIT_REPO_OWNER`. The corrected job verified Helius devnet and CoinGecko from the worker service. Its [receipt](../artifacts/hosting-gate.json) matched the expected installation and launch input. The three provider settings and the bucket secret stayed sealed. A separate [read of the existing sample](#verify-a-sealed-bucket-credential) confirmed that the sealed secret works for reads. The hosted worker remains off.

Do not rerun these jobs. Do not repeat setup. Keep automatic restarts disabled for maintenance. No deployment, provider setup, public URL, remote workflow, funding or publication follows from running local tests. Get explicit authorization for the exact accounts, protected revision, devnet limits, target services and any public exposure first. Additional infrastructure spend must stay at US$0. If recurring Free fails, record the reason and review the conditional OCI alternative with the owner before any provisioning. Keep the worker persistent.

## Wallet demo limits

These limits describe the funded [devnet launch](../config/launch-budget.json). The hosted worker is off. The separate local demonstration used its own starter and fee wallets. Its one starter claim and two sales left the hosted allowance unchanged.

| Item | Per action | Whole launch |
| --- | --- | --- |
| Starter tokens | 500 each of Test A, B and C, zero Test USD | 50 packs, 25,000 of each token |
| Starter SOL | 0.009952538 to the wallet, up to 0.003022900 for account deposits and fees | 0.648771900 devnet SOL |
| Automatic sales | Up to 0.000010000 devnet SOL per distinct signed attempt | 500 attempts, up to 0.005000000 devnet SOL |
| Combined service allowance | No automatic refill | 0.653771900 devnet SOL, US$0 additional infrastructure spending |

A starter claim requires a signed-in user and their linked wallet. A second claim under the same account or wallet is blocked. Failed and expired signatures consume an attempt. Sending identical signed bytes again does not consume another attempt. Users approve the amounts, price floors, surplus, deadline, mode and recipient of their own request. The wallet pays for its own setup and any recovery transactions. These costs are separate from the service allowance. A sale is never guaranteed.

The hosted origin is `https://foliocash.up.railway.app`. Before enabling funded operations, check the private service settings and worker startup requirements below. Preserve the sole journal and verify the matching stopped export before first start. Enabling funded operations requires separate authorization.

## Verify locally

Run from the repository root with [the pinned toolchain](toolchain-lock.md). The container test invokes Docker only after an engine is available.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run test:ops
actionlint .github/workflows/*.yml
shellcheck -x tools/*.sh tools/operations/*.sh
bun run build
bun run test:containers
bun run check:budget
```

The last command exits nonzero until measured evidence is available. The container test stages the exact release trees, builds the digest-pinned Linux Bun 1.4.5 images, prepares a disposable volume in a separate one-off image, caps each at one CPU and 500,000,000 bytes, and uses an internal network with no host ports. It checks both processes, a denied private request, web proxy authorization, the proof report, draft and paused readiness, then replaces the worker on its original SQLite volume. It removes only its own temporary resources. [Next runs through Bun](https://bun.com/docs/guides/ecosystem/nextjs). Browser values are fixed at build time. The production command starts the built app through `bun --bun next start`.

| Probe | Expected signal |
| --- | --- |
| Web `GET /api/healthz` and private worker `GET /healthz` | 200 means the process answers. Configure these as [deployment health checks](https://docs.railway.com/deployments/healthchecks). |
| Private worker `GET /readyz` | 200 if ready, 503 when paused. Missing inputs and restore holds must keep authorization paused. |
| Web `GET /api/status` | Read `ready`, `reason`, `heartbeatAt`, `lastChainAt`, `lastReferenceAt`, `lastFillAt` and `grantService` separately. A connected web proxy can report 200 with `ready: false`. A standalone web app without worker settings returns 503. The private worker endpoint without the shared credential must return 401. |
| Web `GET /api/config` and `GET /api/verification` | Compare the signed deployment, registry and upgrade authority with reviewed inputs. The proof report covers the translated core only. |

When authorization pauses, show the service reason, leave existing onchain terms unchanged and preserve [independent owner recovery](../apps/cli/). Never infer a completed sale from a status probe.

## Configure an approved rehearsal

Use [.env.example](../.env.example) as a list of names. Supply each value through its service's secret store or a private file outside source control. Do not paste keys into chat, issue descriptions, logs, command arguments or build arguments. Never use owner wallets, mainnet keys or bootstrap, mint, liquidity or upgrade keys as worker signers.

1. Verify the account's **recurring Free** status, available credit, outbound connectivity, billing controls and capacity. A 30-day trial cannot clear this check. Railway documents [one Free project with constrained CPU, memory, volume and bucket](https://docs.railway.com/pricing/free-plan). Confirm that the provider stops at the allowance, with no paid overage, upgrade or automatic refill. Confirm GitHub Actions spending is disabled beyond included usage.
2. Verify the approved devnet launch separately. Check the program build against the reviewed authority and byte hash, then run `bun run devnet:verify-registry` on the approved endpoint. Require the signed `artifacts/bootstrap-manifest.json`, `config/devnet.json`, `config/launch-budget.json`, `config/benchmarks.json` and reviewed `artifacts/proof-status.json`. Keep operator journals private. Neither workflow initializes a registry or sends a Solana transaction.
3. For a separately authorized host rehearsal use a dedicated project and environment with two existing services named `web` and `worker`. Give each one replica, no cron or automatic repository deploy, and a root `Dockerfile` in each staged directory. Railway [detects that filename automatically](https://docs.railway.com/builds/dockerfiles). Confirm Dockerfile use in the build log. Attach the sole persistent volume at `/data` on the worker only. Reserve one private bucket if eligible. Only web may have the reviewed `https://<name>.up.railway.app` domain. Verify no worker domain, TCP proxy or public port exists. Use [private networking](https://docs.railway.com/networking/private-networking/how-it-works) within that environment.
4. Use the settings below in the service dashboard. [Railway Config as Code](https://docs.railway.com/reference/config-as-code) is retired for new services. The checked-in `railway.web.toml` and `railway.worker.toml` describe legacy checkout settings through the documented 2027-01-01 cutoff. The release tool stages each selected Dockerfile as `Dockerfile` at the upload root. Use the default Dockerfile path, a 120-second health check, restart on failure with three retries and no normal start override. Keep Free idle behavior. Use real reconciliation and subscriptions while active, never artificial keepalives.

| Location | Required settings |
| --- | --- |
| Both services | `NEXT_PUBLIC_PRIVY_APP_ID`, sealed `PRIVY_APP_SECRET`, a shared random `WORKER_SHARED_SECRET` of at least 32 bytes, and public `FOLIOCASH_PROGRAM_ID` and `FOLIOCASH_BOOTSTRAP_AUTHORITY` pinned independently of the bundle. Both read `FOLIOCASH_REGISTRY_PATH`, `FOLIOCASH_MANIFEST_PATH`, `FOLIOCASH_LAUNCH_BUDGET_PATH` and `FOLIOCASH_BENCHMARKS_PATH` at the template paths, or from a read-only mount. |
| Web only | Set `PORT=3000`, `NEXT_PUBLIC_SOLANA_CLUSTER=devnet`, the exact HTTPS `NEXT_PUBLIC_APP_URL` origin without a trailing slash, optional `NEXT_PUBLIC_PRIVY_CLIENT_ID` and `WORKER_INTERNAL_URL=http://worker.railway.internal:4100`. Set public values before building. In Privy, check the selected app, allowed origin and exact provider callbacks with a real sign-in and linked operating wallet. |
| Worker only | Set `PORT=4100`, `WORKER_PORT=4100`, `WORKER_HOST=::`, `DATABASE_PATH=/data/worker/journal.sqlite`, `SOLANA_RPC_URL`, `SOLANA_WS_URL`, `SOLANA_RPC_REQUESTS_PER_MINUTE` within quota, and `COINGECKO_PRO_API_KEY` for Analyst. Use [the access source](data-semantics.md#analyst-access) for confirmed sponsor keys only. For the serving worker, configure the three budget-bound signers, the backup credentials below and `FOLIOCASH_RESUME_EXPORT_SHA256` from the [verified stopped export](#verify-a-stopped-release-export). Use the exact reviewed database path after recovery. |
| Worker files | Prefer absolute owner-only `PLANNER_KEYPAIR_PATH`, `RELAYER_KEYPAIR_PATH`, `GRANT_TREASURY_KEYPAIR_PATH` and `FOLIOCASH_BACKUP_KEY_PATH`. Each signer file is a distinct dedicated devnet JSON byte array. The fourth file contains 32 independently random raw bytes. Keep a separate protected recovery copy of that key. |
| Worker without mounted secrets | Use the corresponding sealed `FOLIOCASH_PLANNER_KEY_B64`, `FOLIOCASH_RELAYER_KEY_B64`, `FOLIOCASH_GRANT_TREASURY_KEY_B64` and `FOLIOCASH_BACKUP_KEY_B64` for base64 file contents. Omit the corresponding path settings. Base64 only encodes. The launcher writes mode 0600 files in its private ephemeral directory, strips encoded variables and replaces itself with the requested command. |

[Railway sealed variables](https://docs.railway.com/variables) can be supplied to builds. Review [Dockerfile arguments](https://docs.railway.com/builds/dockerfiles) before every release. Only public identifiers and origin are build arguments. Keep private settings out of the web bundle and all private key material out of the build context. A changed origin or app ID requires rebuilding web.

### Stage the approved revision

Provide only the five private Railway resource IDs and three public web settings listed under [release controls](#release-controls), omitting the optional client ID when unused. On a clean reviewed revision, these commands prepare the two upload directories and print their combined fingerprint without contacting Railway.

```sh
stage=$(mktemp -d)
bun --no-env-file tools/operations/release.ts --stage "$stage"
bun --no-env-file tools/operations/release.ts --fingerprint
```

Review the staged files. Unexpected credentials, keys or private data block the rehearsal. For a specifically approved **first** host measurement, the authorized operator may upload a single staged directory to its corresponding existing service with the pinned Railway CLI 5.81.1. Use a project token scoped to that environment. Upload the normal worker **only after** the [stopped export](#verify-a-stopped-release-export), the explicit signing decision and a fresh check of the exact stopped job. For an initial build of both services, upload web first while the worker remains stopped. Substitute `$stage/web` and `RAILWAY_WEB_SERVICE_ID` for the upload and deployment list only. The commands below show the worker step. Always check the **worker** service ID for public TCP exposure, including before uploading web.

The [pinned status query](https://github.com/railwayapp/cli/blob/v5.81.1/src/gql/queries/strings/EnvironmentInstances.graphql) reports HTTP domains separately from [public TCP proxies](https://docs.railway.com/cli/tcp-proxy). The [pinned list command](https://github.com/railwayapp/cli/blob/v5.81.1/src/commands/tcp_proxy.rs) must return exactly `{"proxies":[]}` for the reviewed worker, environment and project. A proxy, missing list, inconsistent status, malformed result or denied read blocks the upload. Private DNS such as `worker.railway.internal` remains enabled. The deployment driver repeats this read immediately before each upload and after both deployments. Stop if networking changes during a release. A linked repository or image, changed service name, additional region or replica blocks the release. The driver also checks the [serving and latest deployments](https://github.com/railwayapp/cli/blob/v5.81.1/src/commands/output/service_summary.rs) before uploading the second service, after both uploads and again after the public probes. Each submitted ID must still be latest, active and successful with one running instance.

```bash
set -euo pipefail
railway status --project "$RAILWAY_PROJECT_ID" --environment "$RAILWAY_ENVIRONMENT_ID" --json
railway tcp-proxy list --service "$RAILWAY_WORKER_SERVICE_ID" \
  --project "$RAILWAY_PROJECT_ID" --environment "$RAILWAY_ENVIRONMENT_ID" --json \
  | jq -se 'length == 1 and .[0] == {"proxies":[]}' >/dev/null
railway up "$stage/worker" --path-as-root --detach --json \
  --project "$RAILWAY_PROJECT_ID" --environment "$RAILWAY_ENVIRONMENT_ID" \
  --service "$RAILWAY_WORKER_SERVICE_ID"
railway deployment list --json --project "$RAILWAY_PROJECT_ID" \
  --environment "$RAILWAY_ENVIRONMENT_ID" --service "$RAILWAY_WORKER_SERVICE_ID"
```

Keep provider output private. [A detached upload](https://docs.railway.com/cli/up) returns a deployment ID. Require that exact ID as the newest [successful deployment](https://docs.railway.com/cli/deployment) and check runtime health. If the result is ambiguous, investigate that ID before any further upload.

### Prepare the private worker volume

[Railway mounts a volume as root](https://docs.railway.com/volumes). Keep the normal app image unprivileged. For the first mount only, the [standalone setup](../tools/operations/prepare-volume.ts) needs no packages, application sources, signing material, database, storage keys or external requests. Use a fresh empty volume attached solely to the intended worker. Complete the empty-service, target and conditional storage checks in the [handoff procedure](#transfer-the-unused-journal) first.

Use the full `installationTargetSha256` from the scoped inventory. Version 2 binds the project, environment, worker, volume ID, name and mount path. The runtime independently recomputes it. Original name-only digests are unusable. The [stager](../tools/operations/stage-volume.ts) includes only a generated Dockerfile, the selected entrypoint and two shared checks. It reuses the pinned Bun runtime of `Dockerfile.worker`. Run this stage locally with no service secrets.

```sh
volume_stage=$(mktemp -d)
bun --no-env-file tools/operations/stage-volume.ts --stage "$volume_stage" \
  --target-sha256 "$INSTALLATION_TARGET"
```

Before any upload, verify all four file hashes and the combined context digest against the specific approval. Recheck the Free bill, project privacy, pending changes, sources, domains, TCP proxies, environment, both service IDs, worker volume ID and mount. Require an empty service variable list with no inherited credentials. Disable automatic restarts for the authorized one-time run. Use no health, cron, start, build, UID or repository override. Check the resulting service settings. Keep the full worker application away from this root job.

With an explicit approval, run the scoped `railway up` command above with **only** `"$volume_stage"` in place of `"$stage/worker"`. Confirm the Dockerfile was used. Match the resulting deployment ID to its private logs and require the exact `prepared_empty` receipt, target digest, nonzero available bytes, mode 0700, Bun ownership and successful exit. Check that no process remains, the same volume is still attached and neither service is public. Record the stopped deployment ID. The earlier empty-service check no longer applies once a deployment exists. A one-off job cannot satisfy the running-service release check.

Use the exact latest ID from the private upload record in this read-only check after a maintenance run. It accepts a stopped success with one exited instance or a stopped failure with one crashed instance. A crashed job gives no evidence of successful preparation. Check the job receipt separately.

```sh
bun --env-file=.env.railway.local tools/operations/railway-readiness.ts \
  --read-only --stopped-maintenance "$LAST_JOB_ID"
```

The check requires a separate service status read, web still undeployed, a matching volume and no contradictory deployment identity, state or reported restart policy. Verify all other service settings, private endpoints, project changes and costs independently before a subsequent operation.

The isolation guard permits the exact [Railway Runtime V2 marker](https://railway.com/changelog/2024-04-19-drag-and-drop-docker) with the documented value `1`. Do not configure it yourself. The zero-custom-settings inventory and the diagnostic showed this field comes from the running platform. Other nonempty flag values and names are rejected.

Stop on an ambiguous outcome. An interrupted mkdir or ownership change may leave an empty root-owned or worker-owned directory. The tool refuses repeat setup, pre-existing data, unsafe permissions, nested mounts, a mismatched target or unexpected environment variables. Inspect the existing mount before any remediation. Never delete, truncate or reinitialize an existing journal. Recheck the exact volume, privacy, absence of a running writer, lack of UID overrides and the non-root runtime before an independently approved installation. A successful setup only establishes the empty directory.

### Inspect an interrupted setup

When the previous job stopped without a receipt, use `--stage-inspection` in place of `--stage` in a fresh local directory. The [inspection image](../tools/operations/inspect-volume.ts) excludes the preparation script. Under a separate approval, run this image only after verifying the exact prior deployment ID is stopped, its instance exited or crashed, the attached volume is unchanged, automatic restarts are disabled and the services are still private with no application settings. The inspector runs as root on the ordinary writable mount. It uses metadata and directory listings only. Filesystem access times may change.

The [non-root metadata diagnostic](../tools/operations/metadata-volume.ts) uses `--stage-metadata` and has no volume or network client. Run it only with separate approval and verified absence of custom, shared and sealed settings. It reports either a fixed refusal phase or the target hash, up to four unexpected nonempty Railway field names and counts of empty, unrelated and withheld fields. An identifier can include words like KEY or URL. Never log a field value or treat a name alone as authorization for a setup.

Confirm the exact target and `inspected_only` receipt with a single accepted mount. Check available bytes, top-level permissions, any recovery directory and the worker path. Missing, changed or unreadable metadata is inconclusive. An absent worker directory means preparation has yet to occur. An occupied directory requires investigation. Never infer that an inspection installed anything. Verify stopped status separately.

### Rehearse private storage

Use this procedure only on an empty, verified worker directory before a real installation. The worker must have no signing, backup encryption or app settings. On the worker alone, map the four `FOLIOCASH_BACKUP_S3_` names ending in `ENDPOINT`, `BUCKET`, `ACCESS_KEY_ID` and `SECRET_ACCESS_KEY` to the corresponding [Railway bucket references](https://docs.railway.com/storage-buckets#variable-references). For example, `FOLIOCASH_BACKUP_S3_BUCKET` refers to `${{foliocash-backup.BUCKET}}`. Keep them out of shared variables, web and build arguments. These give the worker read and write access to the private bucket. Use explicit service scope and skip automatic deployment. Verify the four names and unchanged deployment identity before any upload.

Use the approved installation and bucket digests and a fresh random 32-byte hex identifier per rehearsal. Stage each image in an empty owner-only directory. These commands perform local packaging only. The [stager](../tools/operations/stage-rehearsal.ts) checks its input tree and emits a pinned Dockerfile, the bundled [rehearsal](../tools/operations/rehearse-storage.ts) and the actual migration.

```sh
save_stage=$(mktemp -d)
env -i PATH="$PATH" bun --no-env-file tools/operations/stage-rehearsal.ts \
  --stage "$save_stage" save "$INSTALLATION_TARGET" "$BUCKET_DIGEST" "$RUN_ID"
```

Under the approved bounds, upload just that directory using the scoped worker command. Require a matching `sample_saved` receipt, the same run and target hashes, the archive hash and size, and a successful, stopped job. Keep the receipt digest independently of the volume. The first process makes one conditional write under `foliocash/rehearsals/v1/` and reads it back. A conflicting, missing or uncertain receipt blocks the second operation. Never retry automatically.

```sh
verify_stage=$(mktemp -d)
env -i PATH="$PATH" bun --no-env-file tools/operations/stage-rehearsal.ts \
  --stage "$verify_stage" verify "$INSTALLATION_TARGET" "$BUCKET_DIGEST" "$RUN_ID" "$RECEIPT_SHA256"
```

Only the operation and receipt pin in the Dockerfile change. Compare both file hashes for the executable and migration. After an authorized second upload, require a new deployment ID and the same volume, run, archive, size and receipt. Require `sample_restored`, `held=true`, `empty=true` and a successful exit. The replacement reads the encrypted object, verifies the restored SQLite hold and removes only the authenticated local sample files. The bucket keeps one synthetic encrypted object. A sample cannot prove live journal reconciliation, scheduled retention or monthly cost.

When an upload fails before a build and the prior successful job is still listed as active, the following check requires both IDs from the private records.

```sh
bun --env-file=.env.railway.local tools/operations/railway-readiness.ts \
  --read-only --stopped-maintenance "$PRIOR_JOB_ID" --failed-upload "$FAILED_UPLOAD_ID"
```

Require an exited, stopped predecessor and a failed, stopped latest upload with zero instances. Independently verify `SNAPSHOT_CODE`, no snapshot, no build or deploy logs, the exact service history and the other privacy and billing checks. This read alone cannot establish the failure stage or grant permission for another upload.

### Verify a sealed bucket credential

On 15 December 2026 at 17:53 UTC the approved [five-file check](../artifacts/hosting-gate.json) read the original 127,020-byte encrypted sample exactly once. The receipt matched the saved archive digest, bucket and installation. Railway confirmed the job stopped successfully and all four seals remained in place. This approval has been used. Do not repeat the upload.

This [sample reader](../tools/operations/read-sample.ts) has one operation. It requests a previously verified encrypted rehearsal sample and checks the declared length, complete digest and envelope prefix. It cannot list the bucket, access the real journal, decrypt a backup or prove write access. Do not use the original save or restore job for this check.

The [local stager](../tools/operations/stage-sample-read.ts) checks both completed jobs in the [prior recovery record](../artifacts/hosting-gate.json). It reproduces both Dockerfile digests using the original private run identifier, then checks both context hashes with the original code and migration hashes. Use the previously verified base image. A different base, receipt, installation, bucket, run, hash or byte count blocks staging. Retain the private run identifier with the original operator receipts. Do not publish the staged Dockerfile.

```sh
sample_stage=$(mktemp -d)
env -i PATH="$PATH" bun --no-env-file tools/operations/stage-sample-read.ts \
  --stage "$sample_stage" "$INSTALLATION_TARGET" "$BUCKET_DIGEST" \
  "$RUN_ID" "$ARCHIVE_SHA256" "$ARCHIVE_BYTES"
```

Local staging creates five files and grants no permission to deploy. Require explicit approval for the exact context before any upload. Confirm the previous stopped deployment, four seals, seven worker settings, private service, volume, disabled restarts, lack of pending changes and Free billing. The non-root job drops the provider settings without using them, validates the bucket identity and removes its local copies of the remaining service settings before the GET. It has a 20-second deadline. Require one `sample_read` receipt matching both targets, the expected archive digest, size and one GET, then verify the same deployment exited successfully and stopped. Never infer success from the upload response or retry an uncertain result.

### Check private provider access

The [private provider check](../tools/operations/probe-host.ts) passed once at 17:37 UTC on 15 December 2026. The approved three-file bundle had SHA-256 `17ba83d8a62ed0a07dd79c0e2c212184dc7dbf40cb91f7d838d4d234cf479b9a`. It confirmed four RPC reads, 12 subscription acknowledgments on one socket and two CoinGecko reads. Railway recorded four DNS lookups and returned no network flow rows. Use the receipt for the request counts. Future checks require a new authorization. The stopped worker should have its four existing bucket references and three additional sealed variables. Set `SOLANA_RPC_URL` and `SOLANA_WS_URL` to the same Helius devnet project, then set `COINGECKO_PRO_API_KEY` using the confirmed sponsor account. In Railway use **Commit without deploying**. Confirm the [sealed variable names](https://docs.railway.com/variables#sealed-variables) and [pending change state](https://docs.railway.com/deployments/staged-changes) before any upload. Do not put the values into a shell command, build context or evidence. Never rerun the prior rehearsal to apply settings.

For local staging, pass only the two public launch identities, the verified installation target and the bucket digest. The stager authenticates the signed launch and includes only public registry data, the planner, the finalized registration signature and slot, and the sponsor label. It uses the pinned Bun base, a single bundle and an explicit dependency list.

```sh
stage=$(mktemp -d)
env -i PATH="$PATH" FOLIOCASH_PROGRAM_ID="$FOLIOCASH_PROGRAM_ID" \
  FOLIOCASH_BOOTSTRAP_AUTHORITY="$FOLIOCASH_BOOTSTRAP_AUTHORITY" \
  bun --no-env-file tools/operations/stage-provider-check.ts \
  --stage "$stage" "$INSTALLATION_TARGET_SHA256" "$BUCKET_TARGET_SHA256"
```

After separate authorization for that exact context, recheck the Free workspace, stopped prior jobs, single private replica, no staged changes, automatic restarts disabled and no public exposure. Require exactly the four worker-only bucket settings and the three sealed provider settings. On the current installation, the existing bucket secret is also sealed. Verify that exact set of four seals. Compare the latest deployment identity after any change to variables. Stop to reconcile any unexpected job, even if the dashboard has no pending changes.

[Railway supplies sealed values at runtime](https://docs.railway.com/variables#sealed-variables). The dashboard and API cannot verify the underlying value or whether the bucket reference still resolves. Leave the seal in place. The provider check only validates the bucket settings' presence, format and endpoint and bucket identity. The [separate sample read](#verify-a-sealed-bucket-credential) confirmed read access after sealing. Earlier conditional writes predated sealing.

Upload just the stage once to the reviewed worker. No retry follows an uncertain result. Require a matching deployment ID, one successful exit, the provider's stopped status and the redacted `providers_checked` receipt bound to the same target and input digests.

The original `worker` refusal did not identify the failing check. The revised image reports a fixed category and omits names, values and exceptions. All of the following failures precede network access.

The standalone provider check permits the exact empty `RAILWAY_GIT_REPO_OWNER` field observed by the [private diagnostic](#identify-an-empty-runtime-setting). The field can also be absent. A space, a nonempty owner, a similar Git variable, an endpoint field (even blank), or any other unrecognized setting stops the check. All seven required worker settings must still pass validation. The process removes those settings and the blank owner from its own environment and verifies their absence before connecting. This rule is specific to the diagnostic provider client and leaves the application, recovery and setup jobs unchanged.

| Failure stage | What to check privately |
| --- | --- |
| `worker_volume`, `worker_identity` | Mount, volume identity, service placement, production environment and non-root user |
| `worker_extra_setting`, `worker_extra_empty_setting` | An unrecognized runtime field or a nonempty repository owner. Keep unknown settings blocked until reviewed. |
| `backup_target`, `backup_access_id`, `backup_secret` | The pinned endpoint and bucket, or the presence and format of the indicated credential |
| `backup_reference` | Whether the runtime received a literal bucket reference expression instead of a resolved value |
| `helius_http`, `helius_ws`, `helius_pair` | Helius devnet HTTPS and WSS URLs with identical paths and API keys |
| `coingecko_key` | Sponsor key format, with no surrounding quotes or whitespace |
| `worker_cleanup` | The process could not remove all required settings and the optional blank repository owner from its own environment before the first read |

The process checks mount metadata without reading volume files and discards the storage settings without using the bucket. It allows four HTTP reads for genesis, the exact finalized registry, confirmed mandate discovery for the signed planner and the original finalized transaction. Discovery must be empty. One socket requires a recent slot and 12 distinct acknowledgments covering the slot, planner filter and ten unique market accounts. Only then does it check the CoinGecko allowance and all three reference prices in two requests. It stops within 65 seconds. A single observation cannot verify a later empty scan, live mandate execution, continuous availability, reconnects or the monthly quota.

### Identify an empty runtime setting

The [8,625-byte diagnostic](../artifacts/hosting-gate.json) ran once on 15 December 2026. It reported exactly one blank field, `RAILWAY_GIT_REPO_OWNER`. [Railway lists this as GitHub trigger metadata](https://docs.railway.com/variables/reference). The CLI-uploaded service had no connected GitHub source. Keep this field out of the custom settings.

A `worker_extra_empty_setting` receipt does not identify the name or count. Preserve the receipt and keep the worker stopped. The [standalone diagnostic](../tools/operations/empty-settings.ts) is a separate maintenance image for the seven-setting worker. The earlier setup diagnostic requires an unconfigured service and cannot be used here.

```sh
stage=$(mktemp -d)
env -i PATH="$PATH" bun --no-env-file tools/operations/stage-volume.ts \
  --stage-empty-settings "$stage" --target-sha256 "$INSTALLATION_TARGET_SHA256"
```

Local staging produces four files. Before any separately authorized upload, compare the exact byte count and digest, the target and the last stopped job. Verify the Free bill and project privacy again. Require one non-root job with automatic restarts disabled, no public endpoints, exactly the seven expected worker settings and four seals, no web settings, no shared settings and no pending changes. Keep the backup secret sealed. Never send a variable value to the diagnostic through an argument or build file.

The process checks the presence of the seven names and removes them from its own environment before inspecting other values. This leaves the Railway configuration unchanged. It checks the worker and deployment metadata without inspecting the volume. Scope drift, failed cleanup or an unexpected nonempty setting returns `withheld`. A missing required setting on an otherwise matching target returns `missing_service_setting`. Neither returns names. The image includes no provider, storage or signing clients.

Require a new deployment ID, successful exit, stopped status, one matching `empty_settings` receipt and no evidence of network activity. A receipt contains the installation digest, up to four blank `RAILWAY_` or `BUN_` names or selected system names, and a count of excluded names. Do not infer a withheld name. Review each name independently before considering a narrowly scoped change. This diagnostic cannot establish provider reachability, authorize an upload or verify the mounted data.

### Check conditional backup replacement

The [workstation probe](../tools/operations/probe-replacement.ts) checks the [conditional write](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) used to replace a pre-deployment archive. This check passed on 15 December 2026. No repeat is needed for this result. The review command makes zero requests.

```sh
bun --env-file=.env.railway.local tools/operations/probe-replacement.ts --review
```

For an independently approved test on a verified target, replace `--review` with `--probe-private-replacement --target-sha256 "$BUCKET_DIGEST"`. The tool chooses a new random key outside the journal and archive paths. It creates 64 random bytes, reads the object, writes a new value with its matching ETag and reads it back. A third write with the original ETag must fail with HTTP 412. The final GET must return the second value and ETag. The tool makes at most three conditional PUTs and three GETs, leaves one test object and never lists, retries or deletes. An ambiguous acknowledgement stops the test. Establishing conditional write behavior still leaves retention and production recovery to verify.

### Transfer the unused journal

**The live launch already has a journal.** Its launch identity is blocked from `worker:init`. Keep the old worker stopped. Do not put a journal, a marker or any secrets in the upload directory. The receipts and fingerprints below belong in private operator records. A successful check never grants permission to make a change.

For initial inventory, use a mode 0600 ignored `.env.railway.local` with the five Railway IDs and a production environment project token from [Project Settings](https://docs.railway.com/integrations/api). Keep `RAILWAY_TOKEN` on the operator machine. Use the four bucket settings described [below](#encrypted-backup-and-recovery). Keep the existing local backup key, source directory and database path in the separate owner-only `.env.local`. Keep this profile out of the normal worker runtime. Use Railway CLI 5.81.1 on `PATH`. The inventory requires two undeployed services, no public domains, no worker TCP proxy, one matching worker volume and no contradictory provider state. Railway CLI 5.81.1 can report explicit `null` values for the replica count or unmerged fork changes. The resulting `needs_provider_confirmation` indicates which observations need a second view. Confirm the matching production environment, its fork status and one replica in one region per service in the project inventory. Independently require zero staged changes and no pending work in the provider dashboard or connected Railway tools, even if the fork count was zero. Missing fields, unexpected deployments and conflicting results block further steps. A preview never authorizes a deployment.

```sh
bun --env-file=.env.railway.local tools/operations/railway-readiness.ts --read-only
bun --env-file=.env.railway.local tools/operations/probe-storage.ts --review
bun --env-file=.env.local tools/handoff-journal.ts --check-source
```

Review the exact bucket target digest. A separately approved `--probe-private-store --target-sha256 "$BUCKET_DIGEST"` in place of `--review` uses a new synthetic prefix. It attempts two conditional writes, expects one collision, verifies the original value and leaves one 64-byte test object. It never addresses the real signing history. If conditional writes or complete reads cannot be established, stop before transferring. Complete and verify the [separate volume setup](#prepare-the-private-worker-volume) before retiring the local source.

Choose a new absolute `HANDOFF_FILE` ending in `.fcb` inside an owner-only directory outside the checkout. Check all old signers are stopped and retain the original backup, key and marker directory independently. The combined profiles below are only for the local transfer commands. Review checks the opening payer balances and history, SQLite identity, original signing position and whether the target marker prefix is unused. It writes no marker or archive.

```sh
bun --env-file=.env.local --env-file=.env.railway.local tools/handoff-journal.ts \
  --review --output "$HANDOFF_FILE"
```

If a review response is lost, use `--local-fingerprint` in place of `--review` with the same output path and storage settings to recompute its local digest. It checks the signed launch, untouched source, backup key and target identity without reading the remote prefix or the chain. It cannot verify the remote destination, open balances or prior review. Capture standard output separately from diagnostics. Verify the remote state before retiring a writer.

**Irreversible retirement requires separate approval of the exact review digest.** The first command below disables the source, binds a new signing marker and creates a held encrypted copy. It does not upload the database. The second requires approval to stage that specific ciphertext in the private bucket under its launch and archive digests. It verifies the original hold, approval, key, opening marker, authenticated scope and content. A failed acknowledgement never authorizes an overwrite. Resolve uncertainty by inspecting the original operation and checking exact readback. Do not change keys, allow other writers or modify storage during transfer. The tool checks the target after RPC verification and reinspects local state before retirement. A subsequent remote change can still interrupt the move. Retain the old key, original source and both marker histories even on failure.

```sh
bun --env-file=.env.local --env-file=.env.railway.local tools/handoff-journal.ts \
  --apply --output "$HANDOFF_FILE" --approval-sha256 "$APPROVAL_SHA256"
bun --env-file=.env.local --env-file=.env.railway.local tools/stage-handoff.ts \
  --archive "$HANDOFF_FILE" --approval-sha256 "$APPROVAL_SHA256" --archive-sha256 "$ARCHIVE_SHA256"
```

On the authorized private maintenance image, disable restarts and keep every worker signer unset. Use the signed launch, both public pins, sealed backup key, bucket credentials and `DATABASE_PATH=/data/worker/journal.sqlite`. Confirm the volume ID first. Check `installationTargetSha256` against the verified inventory before using it below. The [provider metadata](https://docs.railway.com/variables/reference) must match the exact project, environment, service and volume name. The installer requires a non-root process, a dedicated writable persistent mount and no nested mount. It rejects an existing file or SQLite sidecar. Override the command for this one-off operation only after approval.

```sh
bun --no-env-file tools/operations/start-worker.ts handoff:install \
  --target-sha256 "$INSTALLATION_TARGET" --approval-sha256 "$APPROVAL_SHA256" \
  --archive-sha256 "$ARCHIVE_SHA256"
```

Require `installed_held` and the original digests. Preserve the archive, both marker histories and source retirement record. Follow the [interruption and reconciliation instructions](worker-runbook.md#retired-source-and-held-destination) before enabling the signing service. Supply the devnet RPC for the audit with signers still absent. Wait past the finalized block height barrier. Application startup, live grants and execution require their own approval.

### Initializing a different launch

Only for a previously unprovisioned launch, configure the signed inputs, RPC, pinned identities, database path, backup key and private bucket. Use an empty mounted volume, a non-root service user and no trading signers. Never run the following command for the current launch.

```sh
bun --no-env-file tools/operations/start-worker.ts worker:init
```

Initialization creates the private journal and a permanent first marker in the private bucket. It exits without starting the worker. Disable restarts for one-off commands. If initialization stops, preserve both locations and investigate the partial state. Never initialize a replacement journal for a used launch.

### Check coverage before granting

Keep the normal worker stopped. On the same mounted volume, add the worker's private runtime settings and the web service's three nonsecret values `NEXT_PUBLIC_SOLANA_CLUSTER`, `NEXT_PUBLIC_APP_URL` and `WORKER_INTERNAL_URL` for this check. Do not move the journal or signers to web, CI or another computer. Run the following one-off command as the normal image user with restarts disabled. Use the full command when overriding the image entrypoint. When keeping the Docker entrypoint, supply just `preflight` as its command.

```sh
bun --no-env-file tools/operations/start-worker.ts preflight
```

The launcher prepares private signer files in ephemeral storage before the read-only checks. It checks the signed fee configuration, RPC and provider access, the three signer identities, opening funds and backup settings. It verifies the SQLite schema, integrity and launch, requires an unused journal without a restore hold, then reads the corresponding marker and checks for a concurrent change. It exits without starting the trading loop. Check a zero exit and privately review the JSON output for [opening evidence](acceptance.md#collect-live-evidence-after-authorization). Storage retention, account allowances and actual restore behavior still need separate checks. The operator input file is excluded from the image.

Keep the worker stopped after preflight. The first hosted start also requires a [verified release export](#verify-a-stopped-release-export). Remove the signer settings before the export. Never rerun the launcher inside a serving worker container. Key preparation replaces its own ephemeral files.

## Encrypted backup and recovery

Only a tested, independent destination can clear the host gate. [Railway volume restore](https://docs.railway.com/volumes/backups) has storage and lifecycle implications. Verify the one-volume constraints before relying on it. The implemented alternative uses a private [Railway bucket](https://docs.railway.com/storage-buckets). Configure `FOLIOCASH_BACKUP_S3_ENDPOINT=https://t3.storageapi.dev`, `FOLIOCASH_BACKUP_S3_BUCKET` with the actual bucket name, and sealed bucket-only `FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID` and `FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY`. Leave `FOLIOCASH_BACKUP_DIR` empty. A dedicated mode 0700 directory outside the checkout is supported for local tests only. The production worker pauses without a verified off-volume destination.

The same private bucket holds a separate `foliocash/attempts/v1/<launch digest>/` prefix. Preserve that prefix without rotation, expiry or overwrites. The worker requires [conditional creation](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) with `If-None-Match: *`. At initialization a second write to marker 0 must return HTTP 412. The worker verifies the original contents by readback and requires a single complete ListObjectsV2 response for up to 501 items. Each marker holds a 64-byte authentication code. Include object overhead, requests and traffic in the cost measurements. Verify the actual bucket's behavior, access controls and retention before allowing any worker signature.

The [loopback storage test](../tools/operations/storage-loopback.test.ts) runs in its own Bun process in the isolated CI network. To repeat it in a disposable environment with only loopback, run `bun --no-env-file test ./tools/operations/storage-loopback.test.ts`. It redirects Bun’s native S3 client to an in-memory HTTP server using synthetic credentials. The test checks a conditional write collision, a complete 501-object listing, a missing marker, a truncated response and a corrupted archive readback. It restores an encrypted SQLite snapshot and verifies that an unresolved grant retains its original bytes, claim identity and reconciliation hold. Real bucket authentication, TLS, persistence and quota require separate evidence.

The active worker makes a [consistent SQLite snapshot](https://sqlite.org/lang_vacuum.html) including committed WAL changes, checks the reviewed schema, integrity, foreign keys and launch identity, then encrypts with AES-256-GCM using a fresh nonce. The header and launch are authenticated. Temporary plaintext lives in private scratch space. Seven rotating daily slots plus a separate pre-deployment slot are scoped by launch. The worker reads the encrypted object back and compares its SHA-256 before checkpointing. Include upload egress, readback, retained objects, WAL, scratch space and growth in measurements.

Before a change or migration, pause new work and let the one active signer finish reconciling. Stop the writer. Preserve pending signatures, validity, budgets and claim records. Use the reviewed production image, the same worker volume and bucket, and a separate private backup key outside the volume. The launcher can materialize this key from its sealed value. Omit all transaction signer settings for maintenance.

Get `INSTALLATION_TARGET_SHA256` from the independently verified [volume receipt](../artifacts/hosting-gate.json). For the first empty slot only, use `PREVIOUS_ARCHIVE_SHA256=none`. For a replacement, obtain the existing slot's SHA-256 from its verified receipt and confirm the stored object independently. Do not derive the approved target from the container being checked.

The following command measures the backup path on an unfenced journal. It cannot authorize a hosted start. Use the [release export](#verify-a-stopped-release-export) for the first start and every replacement.

```sh
bun --no-env-file run backup:db -- --pre-deploy \
  --target-sha256 "$INSTALLATION_TARGET_SHA256" \
  --previous-sha256 "$PREVIOUS_ARCHIVE_SHA256"
```

The [exporter](../tools/backup-db.ts) verifies the signed launch, non-root worker mount, journal, key and bucket. It checks one complete marker listing and authenticates marker zero and the highest occupied index. The launch journal must agree with the remote count. The first write uses `If-None-Match: *`. Replacement first reads the previous ciphertext, checks its entire digest and requires a strong ETag for `If-Match`. The [separate synthetic replacement](#check-conditional-backup-replacement) rejected a stale ETag with HTTP 412 and preserved the current bytes on the private Free bucket.

The command persists each pending digest in SQLite before its single PUT. It checks the complete ciphertext after writing, then commits the receipt. A lost reply, failed condition, missing object or conflicting hash stops this command. Do not assume that a timeout left the slot empty. Reconcile the actual remote hash against the retained candidates and obtain authorization for any new request. A restored export is eligible as a predecessor only after its matching chain audit. The previous object must still match before any replacement.

Require the complete ten-field `saved` receipt including `offVolume=true`, `readbackVerified=true`, `sha256`, `backupUtc` and the launch, volume and bucket digests. Keep it in the private measurement record. The release command below embeds this ten-field receipt in its output.

### Verify a stopped release export

**Keep a single journal and leave the worker stopped through both uploads.** Automatic sales and grants pause. Owners retain [independent cancellation and recovery](../examples/cli/README.md). For the first hosted start, finish the handoff, payer audit and opening checks first. After recovery, select the exact audited destination in `DATABASE_PATH`. Retain the old journal without reactivating it.

1. From the clean reviewed revision, provide the same target inputs as for [staging](#stage-the-approved-revision). Use the independently reviewed volume digest and approved slot predecessor. The following command only builds a private upload directory. Verify its printed context digest and file count. Its fingerprint covers the serving files for both roles and the target settings.

```sh
export_stage=$(mktemp -d)
bun --no-env-file tools/operations/release.ts --stage-export "$export_stage" \
  "$INSTALLATION_TARGET_SHA256" "$PREVIOUS_ARCHIVE_SHA256"
```

2. Only after approval, verify the private worker service, sole volume, empty TCP inventory and Free allowance. Use one replica, restart policy `NEVER`, no health check and no command override. Provide the signed launch inputs, journal path, backup key and four bucket references. **Remove** every transaction signer setting, even empty paths, and the resume pin. Use **Commit without deploying**. Confirm no pending change or active writer. Upload the reviewed directory once to the worker.

```sh
railway up "$export_stage" --path-as-root --detach --json \
  --project "$RAILWAY_PROJECT_ID" --environment "$RAILWAY_ENVIRONMENT_ID" \
  --service "$RAILWAY_WORKER_SERVICE_ID"
```

3. The image runs `backup:db` with the fixed predecessor, volume and `--release-sha256`. It authenticates the signing position before snapshot and again before upload. After an audited restore it verifies every missed marker and consumes those positions before export. The journal blocks signing from the pending write through verified ciphertext readback. A missing reply requires reconciliation. Keep the full `foliocash-predeploy-v1` envelope with `jobSha256`, `journalSha256`, `releaseSha256` and `receipt` in a protected record. Never substitute a bare measurement receipt.

4. Independently check the returned job ID against scoped `railway status`, `railway service status`, the private logs and the provider dashboard. Require latest `SUCCESS`, stopped, exactly one `EXITED` instance, its historical restart policy `NEVER` and no other active revision. Preserve the worker's volume name in `RAILWAY_VOLUME_NAME` and the confirmed job ID in `FOLIOCASH_EXPORT_DEPLOYMENT_ID` on the operator machine. Set `FOLIOCASH_PREDEPLOY_RECEIPT` to the complete envelope and `DATABASE_PATH` to the reviewed worker path. With the same staged revision and target settings, run this offline comparison.

```sh
bun --no-env-file tools/operations/release.ts --verify-export
```

5. Require `binding_matched_locally` and the same `jobSha256`. This verifies the receipt against the launch, prepared bucket and volume, journal path, source, supplied job ID and 24-hour window. It makes no provider reads and cannot verify the exit, give permission or clear the usage gate. Before each upload, repeat the exact stopped-job and privacy checks. A superseding job, inconsistent view or expired approval stops deployment.

6. Only with permission for the serving release, set worker-only `FOLIOCASH_RESUME_EXPORT_SHA256` to **jobSha256**, keep the same journal path, and restore the three approved sealed signer settings. Configure health checks at `/healthz` on worker and `/api/healthz` on web with 120-second timeouts, restart on failure with three retries, and sleep enabled. Commit service changes without deploying. No start override. Keep the worker stopped until its reviewed image is uploaded last. Check both IDs, service health, backup access and reconciled activity before opening traffic.

The first successful journal claim must occur less than 24 hours after backup. It binds one distinct worker deployment to this export. The same deployment can restart with the same pin. A failed startup can still have claimed the job before checking bucket access. Investigate it and keep the worker paused. A new deployment requires a new export even when no transaction landed. First-host measurements require separate authorization because the protected workflow requires completed measurements.

### Restore a journal

For a separate local export, configure the same deployment budget and key, then use an unused filename in a private directory.

```sh
bun run backup:db -- --output /private/export/worker.fcb
bun run restore:db -- --archive /private/export/worker.fcb --destination /private/recovery/new.sqlite
```

For a real restore, stop the worker, preserve the original journal and sidecars, and fetch the selected encrypted object into private scratch storage using approved read-only credentials. Verify its archive digest against the receipt. Ensure the existing volume has room for the original and new journal. If it does not, leave the writer paused and resolve safe storage first. Use the original reviewed schema, launch budget and key. Set the destination to a **new** path under `/data/worker`. The restore authenticates, checks integrity and identity, writes a durable `restoreHold` and publishes the new file without replacing another database or its sidecars.

Keep the original `DATABASE_PATH` configured for the restore. Use the two independently reviewed digests. The archive and key must be in private locations outside the worker volume. The command reads marker zero once before publishing. It leaves the original database and sidecars untouched. It never starts a worker.

```sh
bun --no-env-file run restore:db -- --archive "$ARCHIVE" --destination "$NEW_DATABASE" \
  --archive-sha256 "$ARCHIVE_SHA256" --target-sha256 "$INSTALLATION_TARGET_SHA256"
```

The hold prevents fresh grants and signing. Follow the [worker recovery procedure](worker-runbook.md) for the separate `restore:audit` begin and release checks against the archive digest. Compare treasury and relayer history, unresolved signed identities, final chain outcomes, grant ownership, cumulative charges and claim limits. An archived prepared row needs manual review. A missing journal interval can otherwise issue a second grant. Never clear the hold by hand or sign replacements on timeout. If reconciliation is impossible, remain paused. A restored journal always requires a fresh release export after audit. For rollback, account for every intervening transaction and use a compatible reviewed image that enforces the new export. Never reactivate an older signing copy. Record the reviewed rollback, restart, reconnect, deduplication and exact-identity reconciliation results. Owner cancellation and recovery remain available through the independent CLI.

## Measure the release

[Current container rates](https://docs.railway.com/pricing/plans) drive a 30-day projection. The calculator weights actual RAM and CPU by elapsed seconds and extrapolates egress deltas to 30 days. The formula in US dollars is `10 × RAM_GB + 20 × CPU_vCPU + 0.05 × egress_GB + 0.15 × volume_GB + backup_usage`. Include every worker, web and backup charge. Check for current rate changes before authorization.

Collect non-overlapping production windows covering realistic login, quote and transaction bursts and a browser-closed worker soak beyond the idle threshold. Confirm actual progress and recovery after a WebSocket interruption, restart and redeploy. Exercise quota and funding pauses, unknown transaction reconciliation, a one-volume restore and a migration rollback. Archive sanitized provider observations and recovery records independently. Record their SHA-256 digests and review them against the provider dashboard. Local Docker counters cannot substitute for this evidence.

Use the exact [measurement schema](../tools/check-budget.ts) in `artifacts/hosting-gate.json` under `measurement`. Use canonical unsigned decimal strings for meter readings, bytes, elapsed seconds and millionths of a US dollar. Copy backup and restore receipt fields verbatim, retaining their bounded numeric byte counts and millisecond timestamps. Use booleans for checks and ISO 8601 UTC timestamps with millisecond precision.

Both the upload and the later held restore must fall inside the measured interval. Store the production output objects under `recovery.backup` and `recovery.restore`, with `recovery.sidecarPeakBytes` equal to the measured peak of the new journal's working files. Hash this three-field object with `bun --no-env-file tools/check-budget.ts --recovery-digest /private/review/recovery.json`. The result is independent of field order. Hash the reviewed raw provider meter export separately for `providerUsageSha256`. Keep raw provider records private.

[Railway charges worker egress for uploads](https://docs.railway.com/storage-buckets/billing). The intervals overlapping export through restore must cover at least the uploaded bytes. Budget for seven daily archives, a pre-deployment archive, all 501 signing markers, other retained test or transfer objects, growth and overhead. The conservative monthly storage floor prices peak bytes at US$0.015 per GB-month. Include space for the existing volume contents and restored database together with its sidecars.

| Fields | Input |
| --- | --- |
| `source`, `plan`, `recurringCreditMicrousd`, `paidUsageDisabled` | `railway-production`, `free`, verified recurring credit of at least `5000000` and true only when overage is disabled |
| `measuredUntil`, `providerUsageSha256`, `recoveryEvidenceSha256`, `deploymentFingerprint` | Latest measurement time, reviewed evidence digests and exact staged input fingerprint |
| `browserClosedSeconds`, `projectedVolumePeakBytes`, `backupPeakBytes`, `backupMonthlyMicrousd` | Observed closed-browser interval, projected peak with WAL and recovery space, bucket peak and total monthly backup charge |
| `checks` | Record each named check in the schema. Any missing or false observation blocks release. |
| `windows[]` | Contiguous intervals with `startedAt`, `endedAt`, `seconds`, `browserClosed`, `averageVolumeBytes`, `peakVolumeBytes`, `web` and `worker`. Each service reports `state` (`awake` or `asleep`), `averageRamBytes`, `peakRamBytes`, `averageCpuMicros` (one vCPU equals 1000000) and `egressBytes` over that window. |

Run `bun run check:budget` or `bun run check:budget -- --input /private/review/hosting-gate.json`. The US$4 ceiling is inclusive, compared before rounding. The default freshness limit is seven days, the closed-browser interval must exceed ten minutes, each service peak and the volume must stay below 500,000,000 bytes, and bucket use must be within 10,000,000,000 bytes. These conservative implementation thresholds complement manual provider review. A passing calculation validates the supplied records only. Remove items from `unverified` individually as evidence arrives. Mark the artifact verified only after independent review and an empty outstanding list, then pin its file digest separately.

## Release controls

A read-only check at 15:54 UTC on 15 December 2026 confirmed that the public repository used a read-only workflow token by default. Pull request approval by Actions was disabled. The default branch was unprotected and neither release environment existed. Leave live workflows gated until the owner designates an independent reviewer. Normal CI remains available.

After designation and authorization to configure GitHub, protect the default branch. Restrict [each environment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) to the protected branch or explicitly select the default branch. Add the designated person directly as a required reviewer, prevent self-review and disable administrator bypass. Team membership alone is insufficient. If the account cannot enforce these protections within US$0, leave the live workflows gated. Follow [GitHub's secure workflow guidance](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions). Review workflow, installer and deployment-tool changes as privileged code.

The [policy job](../.github/workflows/review-policy.yml) checks existing [environment rules](https://docs.github.com/en/rest/deployments/environments#get-an-environment) before a job can reference an environment. This avoids relying on GitHub's automatic creation of an unprotected environment. Deployment checks both environments before CI. The [review check](../tools/operations/github-review.ts) binds the repository, run, commit, initiator, environment IDs, branch policy mode and eligible reviewer IDs to that initial check. It rechecks both configurations before the nested devnet reads and before deployment. Each job requires an affirmative decision for its environment from a listed user other than the initiator in [that run's review history](https://docs.github.com/en/rest/actions/workflow-runs#get-the-review-history-for-a-workflow-run). The deployment job requires both decisions.

These checks read public metadata without tokens or provider credentials. A missing, ambiguous, paginated or unavailable result stops the job. Use a fresh reviewed dispatch after resolving a failure. Re-running failed jobs cannot reuse a previous approval. These controls depend on GitHub enforcing the repository rules and the owner restricting who may modify the workflows. They do not authorize a release or replace an operator's review of the exact backup and target.

- **CI** runs on pull requests, merge groups, main pushes and explicit requests. It uses read-only checkout without persisted credentials, pinned actions and reviewed tool hashes. The program job obtains pinned public CPMM and metadata binaries using read-only devnet requests. It checks the deployment builder against the native loader at two rent rates, then stages Chromium and runs the storage test and [eight validator suites](program-tests.md#reproduce) in a temporary loopback network namespace. Hash drift or unavailable dependencies fail the job. The proof job runs the pinned extraction installer and checks the translated core. No service credentials are available to these jobs.
- **Trusted devnet reads** requires the reviewed commit, explicit quota approval and `devnet-readonly` environment. Configure secrets `SOLANA_RPC_URL` and `COINGECKO_PRO_API_KEY`, plus variables `FOLIOCASH_PROGRAM_ID`, `FOLIOCASH_BOOTSTRAP_AUTHORITY`, `FOLIOCASH_UPGRADE_AUTHORITY` and `FOLIOCASH_TEST_RESERVE_OWNER`. For a confirmed sponsor key, also set the environment variable `COINGECKO_ACCESS_SOURCE` to `long-tail-2026`. It checks the release executable and launch identities, verifies live references and observes both planner modes. The separately approved operator-run transaction gates still require finalized evidence.
- **Approved Railway Free deployment** reruns CI and the trusted devnet checks, then requires `railway-free` protection. Store the scoped `RAILWAY_TOKEN`, `RAILWAY_PROJECT_ID`, `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_WEB_SERVICE_ID`, `RAILWAY_WORKER_SERVICE_ID`, `RAILWAY_VOLUME_ID` and the complete verified `FOLIOCASH_PREDEPLOY_RECEIPT` envelope as environment secrets. Use environment variables for `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_PRIVY_APP_ID`, optional `NEXT_PUBLIC_PRIVY_CLIENT_ID` and `FOLIOCASH_HOSTING_EVIDENCE_SHA256`. Verify public settings match the web build. The [stopped export](#verify-a-stopped-release-export) must follow the measurement, match the fingerprint, launch and storage, differ from the earlier recovery sample and be less than 24 hours old. Supply the full reviewed commit and both approvals plus `backup_sha256` and `backup_utc` from the nested receipt. Keep the envelope and raw service identities private.

The deployment driver checks the protected evidence hash, staged source fingerprint, exact project, environment, service identities, domains and volume before uploading. Both before web upload and before worker upload it requires the exact stopped export and a running web deployment. A separate [scoped API read](https://docs.railway.com/cli/api) confirms a private project, no preview or fork, no pending work, and matching service settings and latest IDs. A null legacy replica count requires a one-region, one-replica manifest and exactly one observed instance. A null fork counter needs independent confirmation. Conflicting reports block release. A different worker during the web build halts the rollout. During a reviewed redeploy it updates web first and the worker last so a long build cannot age out the worker's initial observations. It waits for each matching deployment to succeed, then checks the published configuration, proof summary and fresh service readiness. Treat any post-upload failure as a possible partial release. Keep operations paused, inspect private records and recover by reviewed identity. No workflow runs on a trading schedule, controls a signer or proves the final [acceptance scenarios](acceptance.md).
