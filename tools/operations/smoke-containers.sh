#!/usr/bin/env bash
# No published ports, operator variables, mounted checkout or external service.
set -euo pipefail
cd "$(dirname "$0")/../.."
id="foliocash-test-$(openssl rand -hex 8)"
web="$id-web"
worker="$id-worker"
net="$id-net"
volume="$id-volume"
stage=""
created=()
cleanup() {
  local failed=0 i
  if [[ -n $stage ]]; then rm -rf -- "$stage" || failed=1; fi
  for ((i=${#created[@]}-1; i>=0; i--)); do
    case "${created[$i]}" in
      web) docker container rm -f "$web" >/dev/null || failed=1 ;;
      worker) docker container rm -f "$worker" >/dev/null || failed=1 ;;
      network) docker network rm "$net" >/dev/null || failed=1 ;;
      volume) docker volume rm "$volume" >/dev/null || failed=1 ;;
      providers-image) docker image rm "$id-providers:test" >/dev/null || failed=1 ;;
      sample-read-image) docker image rm "$id-sample-read:test" >/dev/null || failed=1 ;;
      save-image) docker image rm "$id-save:test" >/dev/null || failed=1 ;;
      verify-image) docker image rm "$id-verify:test" >/dev/null || failed=1 ;;
      test-bucket) docker container rm -f "$id-bucket" >/dev/null || failed=1 ;;
      setup-image) docker image rm "$id-setup:test" >/dev/null || failed=1 ;;
      metadata-image) docker image rm "$id-metadata:test" >/dev/null || failed=1 ;;
      empty-settings-image) docker image rm "$id-empty-settings:test" >/dev/null || failed=1 ;;
      inspection-image) docker image rm "$id-inspection:test" >/dev/null || failed=1 ;;
      web-image) docker image rm "$web:test" >/dev/null || failed=1 ;;
      export-image) docker image rm "$id-export:test" >/dev/null || failed=1 ;;
      worker-image) docker image rm "$worker:test" >/dev/null || failed=1 ;;
    esac
  done
  if ((failed)); then echo "Check cleanup for $id" >&2; exit 1; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Stage exactly the two public upload trees. Use the release library directly
# so the local check needs no provider identity, credentials or target.
stage=$(mktemp -d /tmp/foliocash-smoke.XXXXXXXX)
env -i PATH="$PATH" bun --no-env-file -e '
  import assert from "node:assert/strict";
  import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
  import { join } from "node:path";
  import { privateDirectory } from "./tools/operations/backup";
  import { exportPayload, payload, stagePayload } from "./tools/operations/release";
  const base = privateDirectory(process.argv[1]);
  for (const role of ["web", "worker"]) {
    const dir = join(base, role);
    mkdirSync(dir, { mode: 0o700 });
    const files = payload(process.cwd(), role);
    const required = role === "web"
      ? ["apps/web/app/page.tsx", "apps/web/app/planner/page.tsx", "apps/web/app/folio-envelope.webp", "artifacts/proof-status.json"]
      : ["apps/worker/src/main.ts", "tools/operations/start-worker.ts", "tools/install-handoff.ts"];
    for (const p of [".dockerignore", "artifacts/bootstrap-manifest.json", ...required])
      assert.ok(files.has(p), "Missing " + role + " input " + p);
    for (const p of ["tools/operations/prepare-volume.ts", "tools/operations/probe-storage.ts",
                      "tools/operations/inspect-volume.ts", "tools/operations/volume-environment.ts",
                      "tools/operations/metadata-volume.ts", "tools/operations/empty-settings.ts", "tools/operations/probe-host.ts",
                      "tools/operations/probe-host-rpc.ts", "tools/operations/stage-provider-check.ts",
                      "tools/operations/read-sample.ts", "tools/operations/stage-sample-read.ts",
                      "tools/stage-handoff.ts", "tools/handoff-journal.ts", "tools/operations/journal-handoff.ts"])
      assert.ok(!files.has(p), "Unexpected operator tool " + p);
    assert.ok(files.get("Dockerfile")?.equals(readFileSync("Dockerfile." + role)));
    // The Railway builder rejects bind mounts even when local BuildKit accepts them.
    const dockerfile = files.get("Dockerfile").toString("utf8");
    assert.doesNotMatch(dockerfile, /--mount=(?!type=cache(?:,|\s))/);
    assert.match(dockerfile, /^COPY artifacts\/bootstrap-manifest\.json /m);
    for (const p of files.keys()) {
      assert.ok(!p.startsWith("apps/") || p.startsWith("apps/" + role + "/") ||
        /^apps\/[^/]+\/package\.json$/.test(p), "Unexpected app source " + p);
      if (role === "web") assert.ok(!p.startsWith("tools/"));
      else assert.notEqual(p, "artifacts/proof-status.json");
    }
    stagePayload(dir, files);
    if (role === "worker") {
      const backup = join(base,"export");
      mkdirSync(backup,{mode:0o700});
      stagePayload(backup,exportPayload(files,"1".repeat(64),"none","2".repeat(64)));
    }
    // Inspect the actual Docker contexts before allowing either build.
    assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    let count = 0;
    for (const p of readdirSync(dir, { recursive: true })) {
      const path = join(dir, p);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        assert.equal(stat.mode & 0o777, 0o755);
        continue;
      }
      assert.ok(stat.isFile() && files.has(p), "Unexpected stage entry " + p);
      assert.equal(stat.mode & 0o777, 0o644);
      assert.ok(readFileSync(path).equals(files.get(p)), "Staged bytes changed for " + p);
      count++;
    }
    assert.equal(count, files.size);
    console.log("Verified " + role + " release context (" + count + " files)");
  }
' "$stage"

docker build --tag "$web:test" "$stage/web"
created+=(web-image)
docker build --tag "$worker:test" "$stage/worker"
created+=(worker-image)
docker image inspect --format='{{.Id}} bytes={{.Size}} arch={{.Architecture}}' "$web:test" "$worker:test"
# An export is the same public worker bundle with a signer-free maintenance
# command. It must exit without serving when the approved volume is absent.
docker build --tag "$id-export:test" "$stage/export"
created+=(export-image)
test "$(docker image inspect --format='{{.Config.User}}' "$id-export:test")" = bun
docker image inspect --format='{{json .Config.Cmd}}' "$id-export:test" | bun --no-env-file -e '
  import assert from "node:assert/strict";
  assert.deepEqual(JSON.parse(await Bun.stdin.text()),[
    "backup:db","--","--pre-deploy","--target-sha256","1".repeat(64),
    "--previous-sha256","none","--release-sha256","2".repeat(64)
  ]);
'
assert_export_refused() {
  local output status=0 pattern=$1
  shift
  output=$(docker run --rm --network none --cap-drop=ALL --security-opt=no-new-privileges \
    "$@" "$id-export:test" 2>&1) || status=$?
  test "$status" = 1
  grep -q "$pattern" <<<"$output"
  if grep -Eq 'Worker listening|synthetic-private|"saved"' <<<"$output"; then exit 1; fi
}
assert_export_refused 'Backup unconfirmed'
assert_export_refused 'Worker launch failed' --env PLANNER_KEYPAIR_PATH=/run/synthetic-private
assert_export_refused 'Worker launch failed' --env FOLIOCASH_GRANT_TREASURY_KEY_B64=synthetic-private
echo "Signer-free export command verified. Unmounted exports and both signer input forms blocked."
# Exercise the same image command used before enabling grants. No volume,
# signing material, operator environment or network is available to this run.
preflight_status=0
opening=$(docker run --rm --network none --cap-drop=ALL --security-opt=no-new-privileges \
  "$worker:test" preflight) || preflight_status=$?
test "$preflight_status" = 1
printf '%s' "$opening" | bun --no-env-file -e '
  import assert from "node:assert/strict";
  const {gates} = JSON.parse(await Bun.stdin.text());
  assert.equal(gates.length, 12);
  assert.ok(gates.slice(0,9).every(g => g.status === "blocked"));
  assert.ok(gates.slice(9).every(g => g.status === "not_checked"));
  assert.ok(gates.find(g => g.gate === "worker_signers").missing.includes("PLANNER_KEYPAIR_PATH"));
  console.log("Opening preflight exited blocked without settings, before worker startup");
'
# Verify the worker image carries the held-archive reader only. With
# neither a volume nor a reviewed service identity it must refuse to install.
docker run --rm --network none --cap-drop=ALL --security-opt=no-new-privileges \
  --entrypoint bun "$worker:test" --no-env-file -e '
    import assert from "node:assert/strict";
    import { existsSync } from "node:fs";
    import { installHandoff } from "./tools/install-handoff";
    assert.equal(typeof installHandoff,"function");
    for (const path of ["./tools/stage-handoff.ts","./tools/handoff-journal.ts",
                        "./tools/operations/journal-handoff.ts","./tools/operations/probe-storage.ts"])
      assert.equal(existsSync(path),false);
  '
blocked=0
handoff=$(docker run --rm --network none --cap-drop=ALL --security-opt=no-new-privileges \
  "$worker:test" handoff:install --target-sha256 "$(printf '%064d' 1)" \
  --approval-sha256 "$(printf '%064d' 2)" --archive-sha256 "$(printf '%064d' 3)" 2>&1) || blocked=$?
test "$blocked" = 1
grep -q 'Installation unconfirmed' <<<"$handoff"
echo "Held archive installer present, workstation transfer tools absent, unmounted installation blocked"
docker network create --internal "$net" >/dev/null
created+=(network)
docker volume create "$volume" >/dev/null
created+=(volume)
# Use the same volume that will be remounted by the unprivileged runtime.
# Each image has one exclusive entrypoint, two shared checks and a synthetic pin.
mkdir -m 700 "$stage/volume"
sample_project=874ca6fb-f46f-4ffb-8151-08db030ac429
sample_environment=7ab2f8b3-05de-4014-a32a-3e8f7fc9c0bd
sample_service=82684ab6-2257-43b6-a938-2df3457b8384
sample_volume=e673e81a-f139-4d4a-a84f-b040dd81866b
target=$(env -i PATH="$PATH" bun --no-env-file -e '
  import { installationTarget } from "./tools/operations/volume-target";
  console.log(installationTarget(...process.argv.slice(1)));
' "$sample_project" "$sample_environment" "$sample_service" worker-data "$sample_volume")
env -i PATH="$PATH" bun --no-env-file tools/operations/stage-volume.ts \
  --stage "$stage/volume" --target-sha256 "$target"
docker build --network none --tag "$id-setup:test" "$stage/volume"
created+=(setup-image)
mkdir -m 700 "$stage/inspection"
env -i PATH="$PATH" bun --no-env-file tools/operations/stage-volume.ts \
  --stage-inspection "$stage/inspection" --target-sha256 "$target"
docker build --network none --tag "$id-inspection:test" "$stage/inspection"
created+=(inspection-image)
mkdir -m 700 "$stage/metadata"
env -i PATH="$PATH" bun --no-env-file tools/operations/stage-volume.ts \
  --stage-metadata "$stage/metadata" --target-sha256 "$target"
docker build --network none --tag "$id-metadata:test" "$stage/metadata"
created+=(metadata-image)
metadata_only=(--network none --cap-drop=ALL --security-opt=no-new-privileges --read-only
  --env "RAILWAY_PROJECT_ID=$sample_project" --env "RAILWAY_ENVIRONMENT_ID=$sample_environment"
  --env "RAILWAY_SERVICE_ID=$sample_service" --env RAILWAY_SERVICE_NAME=worker
  --env RAILWAY_ENVIRONMENT=production --env RAILWAY_ENVIRONMENT_NAME=production
  --env RAILWAY_REPLICA_ID=70a56aae-4c76-4ad2-b868-23a91b6f197d
  --env "RAILWAY_VOLUME_ID=$sample_volume" --env RAILWAY_VOLUME_NAME=worker-data --env RAILWAY_VOLUME_MOUNT_PATH=/data
  --env RAILWAY_DEPLOYMENT_ID=667d79b8-0828-4e26-90f7-d174d063ef0a)
# The diagnostic has no mount, capabilities, application or network.
field_report=$(docker run --rm "${metadata_only[@]}" \
  --env RAILWAY_PRIVATE_RUNTIME_LABEL=must-not-log \
  --env RAILWAY_TEST_EMPTY= --env OTHER_SETTING=must-not-log "$id-metadata:test")
printf '%s' "$field_report" | bun --no-env-file -e '
  import assert from "node:assert/strict";
  const line = await Bun.stdin.text();
  assert.doesNotMatch(line,/must-not-log|OTHER_SETTING|RAILWAY_TEST_EMPTY/);
  assert.deepEqual(JSON.parse(line),{
    status:"platform_fields", installationTargetSha256:process.argv[1],
    empty:1, unrelated:1, unreported:0, platformNames:["RAILWAY_PRIVATE_RUNTIME_LABEL"]
  });
' "$target"
withhold_fields() {
  local phase=$1 report code=0
  shift
  report=$(docker run --rm "${metadata_only[@]}" --env RAILWAY_UNFAMILIAR=must-not-log \
    "$@" "$id-metadata:test" 2>&1) || code=$?
  test "$code" = 1
  test "$report" = "{\"status\":\"withheld\",\"phase\":\"$phase\"}"
}
withhold_fields user --user 0
withhold_fields privacy --env RAILWAY_TCP_PROXY_PORT=4000
withhold_fields target_match --env RAILWAY_VOLUME_ID=9aaef523-4981-4a0a-a3d0-c1c07df4615b
withhold_fields environment --env RAILWAY_ENVIRONMENT=other
echo "Bounded platform names, empty and unrelated counts verified. Root, public settings, wrong target and alias refused."

# Separate from the zero-configuration image. Use synthetic service keys
# without a mount or network, and require exact, value-free output.
mkdir -m 700 "$stage/empty-settings"
env -i PATH="$PATH" bun --no-env-file tools/operations/stage-volume.ts \
  --stage-empty-settings "$stage/empty-settings" --target-sha256 "$target"
docker build --network none --tag "$id-empty-settings:test" "$stage/empty-settings"
created+=(empty-settings-image)
empty_args=("${metadata_only[@]}" --env RAILWAY_BETA_ENABLE_RUNTIME_V2=1
  --env FOLIOCASH_BACKUP_S3_ENDPOINT=discard --env FOLIOCASH_BACKUP_S3_BUCKET=discard
  --env FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID=discard --env FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY=discard
  --env SOLANA_RPC_URL=discard --env SOLANA_WS_URL=discard --env COINGECKO_PRO_API_KEY=discard
  --env RAILWAY_GIT_BRANCH= --env OLDPWD= --env PRIVATE_SETTING=)
empty_report=$(docker run --rm "${empty_args[@]}" "$id-empty-settings:test" 2>&1)
printf '%s' "$empty_report" | bun --no-env-file -e '
  import assert from "node:assert/strict";
  assert.deepEqual(JSON.parse(await Bun.stdin.text()),{
    status:"empty_settings",installationTargetSha256:process.argv[1],
    names:["OLDPWD","RAILWAY_GIT_BRANCH"],withheldCount:1
  });
' "$target"
check_empty_refusal() {
  local expected=$1 actual code=0
  shift
  actual=$(docker run --rm "${empty_args[@]}" "$@" "$id-empty-settings:test" 2>&1) || code=$?
  test "$code" = 1
  test "$actual" = "{\"status\":\"$expected\"}"
}
check_empty_refusal withheld --user 0
check_empty_refusal withheld --env RAILWAY_VOLUME_ID=9aaef523-4981-4a0a-a3d0-c1c07df4615b
check_empty_refusal withheld --env RAILWAY_PUBLIC_DOMAIN=example.invalid
check_empty_refusal withheld --env RAILWAY_TOKEN=forbidden
check_empty_refusal withheld --env PLANNER_KEYPAIR_PATH=forbidden
(unset SOLANA_WS_URL; check_empty_refusal missing_service_setting --env SOLANA_WS_URL)
echo "Empty-setting diagnostic removed service settings and withheld names on six refusal paths."
setup=("${metadata_only[@]}" --cap-add=CHOWN
  --env RAILWAY_BETA_ENABLE_RUNTIME_V2=1 --env RAILWAY_OTHER_EMPTY=)
mount=(--mount "type=volume,source=$volume,target=/data,volume-nocopy")
inspect_disposable_volume() {
  local observation expected=$1
  shift
  observation=$(docker run --rm "${setup[@]}" "${mount[@]}" \
    --env UNFAMILIAR_CREDENTIAL=never-report-this "$@" "$id-inspection:test")
  printf '%s' "$observation" | bun --no-env-file -e '
    import assert from "node:assert/strict";
    const line=await Bun.stdin.text();
    assert.doesNotMatch(line,/never-report-this|UNFAMILIAR_CREDENTIAL/);
    const r=JSON.parse(line);
    assert.equal(r.status,"inspected_only");
    assert.equal(r.installationTargetSha256,process.argv[1]);
    assert.equal(r.guard.mountAccepted,true);
    assert.equal(r.guard.unrecognized,1);
    assert.equal(r.directory.otherEntries,false);
    assert.equal(r.directory.worker.state,process.argv[2]);
    if (process.argv[2]==="empty") {
      assert.equal(r.directory.worker.mode,"0700");
      assert.equal(r.directory.worker.owner,"bun");
    }
    console.log("Inspection reports worker directory "+r.directory.worker.state+" without disclosing metadata values");
  ' "$target" "$expected"
}
blocked=0
no_chown=$(docker run --rm "${metadata_only[@]}" "${mount[@]}" "$id-setup:test" 2>&1) || blocked=$?
test "$blocked" = 1
grep -q '"phase":"capabilities"' <<<"$no_chown"
inspect_disposable_volume absent
refuse_setup() {
  local receipt code=0
  receipt=$(docker run --rm "${setup[@]}" "$@" "$id-setup:test" 2>&1) || code=$?
  test "$code" = 1
  grep -q 'Volume preparation unconfirmed' <<<"$receipt"
}
refuse_setup
refuse_setup "${mount[@]}" --env RAILWAY_SERVICE_NAME=web
refuse_setup "${mount[@]}" --env RAILWAY_VOLUME_ID=9aaef523-4981-4a0a-a3d0-c1c07df4615b
refuse_setup "${mount[@]}" --env RAILWAY_ENVIRONMENT=other
refuse_setup "${mount[@]}" --env RAILWAY_BETA_ENABLE_RUNTIME_V2=0
refuse_setup "${mount[@]}" --env RAILWAY_BETA_ENABLE_RUNTIME_V3=1
refuse_setup "${mount[@]}" --env RAILWAY_REPLICA_UNKNOWN=1
refuse_setup "${mount[@]}" --env FOLIOCASH_BACKUP_KEY_B64=synthetic
refuse_setup "${mount[@]}" --user bun
receipt=$(docker run --rm "${setup[@]}" "${mount[@]}" "$id-setup:test")
printf '%s' "$receipt" | bun --no-env-file -e '
  import assert from "node:assert/strict";
  const r=JSON.parse(await Bun.stdin.text());
  assert.equal(r.status,"prepared_empty");
  assert.equal(r.installationTargetSha256,process.argv[1]);
  assert.equal(r.owner,"bun");
  assert.equal(r.mode,"0700");
  assert.ok(BigInt(r.availableBytesBefore)>0n);
  console.log("Disposable volume prepared by the isolated image on "+r.filesystem);
' "$target"
refuse_setup "${mount[@]}"
inspect_disposable_volume empty --user bun
docker run --rm --network none --cap-drop=ALL --security-opt=no-new-privileges \
  "${mount[@]}" --entrypoint bun "$worker:test" --no-env-file -e '
    import assert from "node:assert/strict";
    import {lstatSync, readdirSync} from "node:fs";
    const dir = lstatSync("/data/worker");
    assert.ok(process.getuid()>0 && dir.isDirectory());
    assert.equal(dir.mode & 0o7777,0o700);
    assert.equal(dir.uid,process.getuid());
    assert.equal(dir.gid,process.getgid());
    assert.deepEqual(readdirSync("/data/worker"),[]);
  '
echo "No mount, wrong target, credentials, wrong UID and repeat setup rejected. Empty non-root directory verified."
# Rehearse off-volume readback on the same disposable mount, before the
# synthetic worker starts. Only the test preload changes the network target.
run=$(openssl rand -hex 32)
bucket_pin=$(env -i PATH="$PATH" bun --no-env-file -e '
  import {createHash} from "node:crypto";
  console.log(createHash("sha256").update(JSON.stringify(["FolioCash:storage-target:v1","https://t3.storageapi.dev","synthetic-private"])).digest("hex"));
')
cat >"$stage/rehearsal-preload.mjs" <<'PRELOAD'
const original = globalThis.fetch;
globalThis.fetch=(url,init)=>{
  const signed=new URL(url);
  if(signed.origin!=="https://synthetic-private.t3.storageapi.dev"||!signed.searchParams.has("X-Amz-Signature"))throw Error("Unexpected test URL");
  return original("http://test-bucket:4501"+signed.pathname,init);
};
PRELOAD
chmod 644 "$stage/rehearsal-preload.mjs"
docker run -d --name "$id-bucket" --network "$net" --network-alias test-bucket \
  --read-only --cap-drop=ALL --security-opt=no-new-privileges --entrypoint bun "$worker:test" --no-env-file -e '
  let key="",data,puts=0,gets=0;
  Bun.serve({hostname:"0.0.0.0",port:4501,async fetch(r){
    const path=new URL(r.url).pathname;
    if(path==="/counts")return Response.json({puts,gets});
    if(!/^\/foliocash\/rehearsals\/v1\/[a-f0-9]{64}\/[a-f0-9]{64}\.fcb$/.test(path))return new Response("",{status:404});
    if(r.method==="PUT"){
      puts++;
      if(data||r.headers.get("if-none-match")!=="*")return new Response("",{status:412});
      data=Buffer.from(await r.arrayBuffer());key=path;
      if(data.length>1048576||data.subarray(0,8).toString()!=="FOLIOCB1")return new Response("",{status:400});
      return new Response(null,{status:201});
    }
    gets++;
    if(r.method!=="GET"||path!==key||!data)return new Response("",{status:404});
    return new Response(data,{headers:{"content-length":String(data.length)}});
  }});
' >/dev/null
created+=(test-bucket)
sample_args=("${metadata_only[@]:2}" --network "$net" "${mount[@]}" --tmpfs "/tmp:rw,nosuid,nodev,mode=1777,size=32m"
  --mount "type=bind,source=$stage/rehearsal-preload.mjs,target=/test.mjs,readonly"
  --env FOLIOCASH_BACKUP_S3_ENDPOINT=https://t3.storageapi.dev --env FOLIOCASH_BACKUP_S3_BUCKET=synthetic-private
  --env FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID=synthetic --env FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY=testing-only
  --env RAILWAY_BETA_ENABLE_RUNTIME_V2=1)
expected=()
for action in save verify; do
  mkdir -m 700 "$stage/$action"
  env -i PATH="$PATH" bun --no-env-file tools/operations/stage-rehearsal.ts \
    --stage "$stage/$action" "$action" "$target" "$bucket_pin" "$run" ${expected[@]+"${expected[@]}"}
  docker build --network none --tag "$id-$action:test" "$stage/$action"
  created+=("$action-image")
  entry=()
  while IFS= read -r arg; do
    if [[ -n $arg ]]; then entry+=("$arg"); fi
  done < <(docker image inspect --format '{{range .Config.Entrypoint}}{{println .}}{{end}}' "$id-$action:test")
  test "${entry[0]}" = bun
  test "${entry[1]}" = --no-env-file
  test "${entry[3]}" = "$action"
  attempt=$(docker run --rm "${sample_args[@]}" --env "RAILWAY_DEPLOYMENT_ID=$(bun --no-env-file -e 'console.log(crypto.randomUUID())')" \
    --entrypoint bun "$id-$action:test" --no-env-file --preload /test.mjs "${entry[@]:2}")
  echo "$attempt"
  digest=$(printf '%s' "$attempt" | bun --no-env-file -e '
    import assert from "node:assert/strict";
    const result=JSON.parse(await Bun.stdin.text());
    assert.equal(result.status,process.argv[1]==="save"?"sample_saved":"sample_restored");
    assert.equal(result.installationTargetSha256,process.argv[2]);
    assert.equal(result.bucketTargetSha256,process.argv[3]);
    assert.equal(result.run,process.argv[4]);
    assert.match(result.archiveSha256,/^[0-9a-f]{64}$/);
    assert.match(result.receiptSha256,/^[0-9a-f]{64}$/);
    if(process.argv[1]==="verify"){
      assert.equal(result.held,true);
      assert.equal(result.empty,true);
      assert.equal(result.receiptSha256,process.argv[5]);
    }
    console.log(result.receiptSha256);
  ' "$action" "$target" "$bucket_pin" "$run" ${expected[@]+"${expected[@]}"})
  expected=("$digest")
done
docker exec "$id-bucket" bun --no-env-file -e '
  import assert from "node:assert/strict";
  assert.deepEqual(await (await fetch("http://127.0.0.1:4501/counts")).json(),{puts:1,gets:2});
'
echo "Two isolated deployments verified one encrypted WAL snapshot, two downloads, a held restore and empty mount."

# A third process only reads the same synthetic ciphertext. The fixture
# transport sees all requests and never passes them to an external network.
archive=$(printf '%s' "$attempt" | bun --no-env-file -e 'console.log((await Bun.stdin.json()).archiveSha256)')
size=$(printf '%s' "$attempt" | bun --no-env-file -e 'console.log((await Bun.stdin.json()).bytes)')
mkdir -m 700 "$stage/sample-read"
# These disposable pins come from the running local fixture, never the private
# installation's historical record required by the operator CLI.
env -i PATH="$PATH" bun --no-env-file -e '
  import {stagePayload} from "./tools/operations/release";
  import {sampleReadPayload} from "./tools/operations/stage-sample-read";
  const [dir,...args]=process.argv.slice(1);
  const {payload,receipt}=sampleReadPayload(args);
  stagePayload(dir,payload);
  console.log(JSON.stringify(receipt));
' "$stage/sample-read" "$target" "$bucket_pin" "$run" "$archive" "$size"
docker build --network none --tag "$id-sample-read:test" "$stage/sample-read"
created+=(sample-read-image)
test "$(docker image inspect --format='{{.Config.User}}' "$id-sample-read:test")" = bun
read_args=("${sample_args[@]}" --env RAILWAY_GIT_REPO_OWNER= --env SOLANA_RPC_URL=unread \
  --env SOLANA_WS_URL=unread --env COINGECKO_PRO_API_KEY=unread)
for extra in 'RAILWAY_GIT_REPO_OWNER=other' "FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY=\${{sample.SECRET}}" \
  'PLANNER_KEYPAIR_PATH=unused' 'RAILWAY_PRIVATE_UNKNOWN='; do
  blocked=0
  failed_read=$(docker run --rm "${read_args[@]}" --env "$extra" "$id-sample-read:test" 2>&1) || blocked=$?
  test "$blocked" = 1
  test "$failed_read" = '{"status":"sample_unconfirmed","stage":"settings"}'
done
entry=()
while IFS= read -r arg; do
  if [[ -n $arg ]]; then entry+=("$arg"); fi
done < <(docker image inspect --format '{{range .Config.Entrypoint}}{{println .}}{{end}}' "$id-sample-read:test")
test "${entry[0]}" = bun
test "${entry[1]}" = --no-env-file
test "${entry[2]}" = /app/read-sample.ts
sample_read=$(docker run --rm "${read_args[@]}" --entrypoint bun \
  "$id-sample-read:test" --no-env-file --preload /test.mjs "${entry[@]:2}")
printf '%s' "$sample_read" | bun --no-env-file -e '
  import assert from "node:assert/strict";
  const [installationTargetSha256,bucketTargetSha256,archiveSha256,bytes]=process.argv.slice(1);
  assert.deepEqual(await Bun.stdin.json(),{status:"sample_read",installationTargetSha256,
    bucketTargetSha256,archiveSha256,bytes:Number(bytes),gets:1});
' "$target" "$bucket_pin" "$archive" "$size"
docker exec "$id-bucket" bun --no-env-file -e '
  import assert from "node:assert/strict";
  assert.deepEqual(await (await fetch("http://127.0.0.1:4501/counts")).json(),{puts:1,gets:3});
'
inspect_disposable_volume empty --user bun
echo "Private sample reader rejected four settings changes and verified one extra GET without a write."

# Verify the provider image and both transport boundaries without egress.
mkdir -m 700 "$stage/providers"
env -i PATH="$PATH" bun --no-env-file -e '
  import {writeFileSync} from "node:fs";
  import {stagePayload} from "./tools/operations/release";
  import {providerPayload} from "./tools/operations/stage-provider-check";
  import {encodeRegistry} from "@foliocash/contracts";
  import {rawResponse} from "./packages/planner/tests/references";
  import config from "./config/devnet.json";
  import budget from "./config/launch-budget.json";
  const [base,target,bucket]=process.argv.slice(1);
  const {payload,receipt}=await providerPayload([target,bucket],{FOLIOCASH_PROGRAM_ID:config.registry.programAddress,FOLIOCASH_BOOTSTRAP_AUTHORITY:budget.bootstrapAuthority});
  stagePayload(base+"/providers",payload);
  console.log(JSON.stringify(receipt));
  const {transaction:tx,registry:r}=JSON.parse(payload.get("probe.json").toString());
  const account={owner:r.programAddress,executable:false,lamports:1,data:[Buffer.from(encodeRegistry(r)).toString("base64"),"base64"]};
  const slot=Number(tx.slot)+100,context={slot},at=Date.parse("2026-12-15T12:00:00Z");
  const results=[config.genesisHash,{context,value:account},{context,value:[]},{slot:Number(tx.slot),transaction:{signatures:[tx.signature]},meta:{err:null}}];
  const markets=[...new Set(r.sources.flatMap(s=>[s.pool,s.sourceVault,s.settlementVault,s.ammConfig]))];
  const filters=[{dataSize:388},{memcmp:{offset:90,bytes:config.planner}}];
  writeFileSync(base+"/fixture.json",JSON.stringify({results,markets,filters,at,slot,priceBody:rawResponse(undefined,at)}));
' "$stage" "$target" "$bucket_pin"
cp tools/tests/provider-preload.mjs "$stage/providers-preload.mjs"
chmod 644 "$stage/providers-preload.mjs" "$stage/fixture.json"
docker build --network none --tag "$id-providers:test" "$stage/providers"
created+=(providers-image)
provider_args=("${metadata_only[@]}" "${mount[@]}" --env RAILWAY_BETA_ENABLE_RUNTIME_V2=1 --env RAILWAY_GIT_REPO_OWNER=
  --env FOLIOCASH_BACKUP_S3_ENDPOINT=https://t3.storageapi.dev --env FOLIOCASH_BACKUP_S3_BUCKET=synthetic-private
  --env FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID=synthetic --env FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY=testing-only
  --env "SOLANA_RPC_URL=https://devnet.helius-rpc.com/?api-key=synthetic"
  --env "SOLANA_WS_URL=wss://devnet.helius-rpc.com/?api-key=synthetic" --env COINGECKO_PRO_API_KEY=fake-price-key)
check_provider_refusal() {
  local rejected=0 denied
  denied=$(docker run --rm "${provider_args[@]}" --env "$1" "${@:3}" "$id-providers:test") || rejected=$?
  test "$rejected" = 1
  test "$denied" = "{\"status\":\"providers_unconfirmed\",\"stage\":\"$2\"}"
}
check_provider_refusal RELAYER_KEYPAIR_PATH=forbidden worker_extra_setting
check_provider_refusal RAILWAY_TOKEN= worker_extra_empty_setting
check_provider_refusal RAILWAY_GIT_REPO_OWNER=nonempty worker_extra_setting
check_provider_refusal RAILWAY_GIT_BRANCH= worker_extra_empty_setting
check_provider_refusal RAILWAY_PUBLIC_DOMAIN= worker_extra_empty_setting
check_provider_refusal RAILWAY_PUBLIC_DOMAIN= worker_extra_empty_setting --env RAILWAY_STATIC_URL=
check_provider_refusal RAILWAY_PUBLIC_DOMAIN=example.invalid worker_volume
check_provider_refusal FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY= backup_secret
check_provider_refusal "FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY=\${{synthetic.SECRET_ACCESS_KEY}}" backup_reference
check_provider_refusal 'SOLANA_WS_URL=wss://devnet.helius-rpc.com/?api-key=different' helius_pair
provider_entry=()
while IFS= read -r arg; do
  if [[ -n $arg ]]; then provider_entry+=("$arg"); fi
done < <(docker image inspect --format '{{range .Config.Entrypoint}}{{println .}}{{end}}' "$id-providers:test")
test "${provider_entry[0]}" = bun
test "${provider_entry[1]}" = --no-env-file
test "${provider_entry[2]}" = /app/probe.mjs
attempt=$(docker run --rm "${provider_args[@]}" \
  --mount "type=bind,source=$stage/providers-preload.mjs,target=/test.mjs,readonly" \
  --mount "type=bind,source=$stage/fixture.json,target=/fixture.json,readonly" \
  --entrypoint bun "$id-providers:test" --no-env-file --preload /test.mjs "${provider_entry[@]:2}")
printf '%s' "$attempt" | bun --no-env-file -e '
  import assert from "node:assert/strict";
  const line=await Bun.stdin.text();
  assert.doesNotMatch(line,/api-key|synthetic|testing-only|fake-price-key/);
  const result=JSON.parse(line);
  assert.equal(result.status,"providers_checked");
  assert.equal(result.installationTargetSha256,process.argv[1]);
  assert.equal(result.inputSha256,process.argv[2]);
  assert.equal(result.subscriptions,12);
  assert.equal(result.plannerScanEmpty,true);
  assert.equal(result.prices.length,3);
' "$target" "${provider_entry[5]}"
inspect_disposable_volume empty --user bun
echo "Isolated provider image passed with synthetic transports, 12 acknowledgments and no volume files."

export WORKER_SHARED_SECRET
WORKER_SHARED_SECRET=$(openssl rand -hex 32)
common=(--network "$net" --memory=500000000 --memory-swap=500000000 --cpus=1 --cap-drop=ALL --security-opt=no-new-privileges --env WORKER_SHARED_SECRET)
start_worker() {
  docker run --detach "${common[@]}" --name "$worker" --network-alias worker \
    "${mount[@]}" "$worker:test" >/dev/null
}

start_worker
created+=(worker)
docker run --detach "${common[@]}" --name "$web" --network-alias web \
  --env WORKER_INTERNAL_URL=http://worker:4100 --env NEXT_PUBLIC_APP_URL=http://localhost:3000 \
  "$web:test" >/dev/null
created+=(web)

# The probe process runs outside both measured containers.
probe() {
  docker run --rm --network "$net" --cap-drop=ALL --security-opt=no-new-privileges \
    --entrypoint bun "$worker:test" --no-env-file -e '
    import assert from "node:assert/strict";
    const web = "http://web:3000", worker = "http://worker:4100";
    async function request(url) {
      const end = Date.now()+45000;
      while (true) {
        try { return await fetch(url, {redirect:"error", signal:AbortSignal.timeout(2500)}); }
        catch { if (Date.now() >= end) throw Error("Service did not start"); await Bun.sleep(250); }
      }
    }
    for (const url of [web+"/api/healthz",worker+"/healthz"]) {
      const res = await request(url);
      assert.equal(res.status,200);
      assert.equal((await res.json()).ok,true);
    }
    const ready = await request(worker+"/readyz");
    assert.equal(ready.status,503);
    assert.equal((await ready.json()).ready,false);
    assert.equal((await request(worker+"/api/status")).status,401);
    const status = await request(web+"/api/status");
    assert.equal(status.status,200);
    const health = await status.json();
    assert.equal(health.ready,false);
    assert.equal(health.lastChainAt,null);
    assert.equal(health.lastReferenceAt,null);
    assert.equal(health.grantService,"paused");
    const proof = await (await request(web+"/api/verification")).json();
    assert.equal(proof.theoremCount,64);
    assert.equal(proof.upgradeAuthority,null);
    const home = await request(web+"/");
    assert.equal(home.status,200);
    const html = await home.text();
    assert.match(html,/Open planner/);
    const image = html.match(/\/_next\/static\/media\/folio-envelope\.[a-zA-Z0-9_.-]+\.webp/);
    assert.ok(image,"Missing receipt envelope asset");
    const asset = await request(web+image[0]);
    assert.equal(asset.status,200);
    assert.equal(asset.headers.get("content-type"),"image/webp");
    const page = await request(web+"/planner");
    assert.equal(page.status,200);
    assert.match(await page.text(),/FolioCash/i);
    console.log("Both health probes, private service auth, paused readiness and public draft passed");
  '
}
usage() {
  docker exec "$1" sh -ec '
    read -r field micros < /sys/fs/cgroup/cpu.stat
    test "$field" = usage_usec
    echo "peakRamBytes=$(cat /sys/fs/cgroup/memory.peak) cpuMicros=$micros internalTxBytes=$(cat /sys/class/net/eth0/statistics/tx_bytes)"
    test "$(id -u)" != 0
    test ! -e /app/.env
    test ! -e /app/.git
    test ! -e /app/tools/operations/prepare-volume.ts
  '
}

# Exercise the packaged migration and signing history across replacement.
# The synthetic directory adapter only tests persistence on this disposable
# volume. Production still requires the off-volume destination.
check_journal() {
  docker exec --env "SMOKE_PHASE=$1" "$worker" bun --no-env-file -e '
    import assert from "node:assert/strict";
    import { randomBytes } from "node:crypto";
    import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
    import { PublicKey } from "@solana/web3.js";
    import { DEVNET_GENESIS_HASH, STARTER_AMOUNTS } from "@foliocash/contracts";
    import { deploymentId } from "./apps/worker/src/db";
    import { Jobs } from "./apps/worker/src/jobs";
    import { inspectUnusedJournal } from "./apps/worker/src/attempt-ledger";
    import { attemptStore } from "./apps/worker/src/attempt-store";
    const dir = "/data/worker/smoke";
    const file = dir+"/test.sqlite", input = dir+"/budget.json";
    const first = process.env.SMOKE_PHASE === "initialize";
    assert.equal(existsSync(process.env.DATABASE_PATH),false);
    if (first) {
      mkdirSync(dir,{mode:0o700});
      const address = () => new PublicKey(randomBytes(32)).toBase58();
      writeFileSync(input,JSON.stringify({
        version:1, genesisHash:DEVNET_GENESIS_HASH, registryHash:"a".repeat(64),
        planner:address(), relayer:address(), grantTreasury:address(),
        bootstrapAuthority:address(), mintAuthority:address(),
        liquidityAuthority:address(), upgradeAuthority:address(),
        claimLimit:"1", sourceAmounts:STARTER_AMOUNTS, sourceBudgets:STARTER_AMOUNTS,
        lifecycleLamports:"6635025", grantLamports:"9952538",
        grantFeeAndRentLamports:"3022900", grantBudgetLamports:"12975438",
        relayerBudgetLamports:"5000000", maxAttemptFeeLamports:"10000"
      }),{flag:"wx",mode:0o600});
    }
    const b=JSON.parse(readFileSync(input,"utf8")), launch=deploymentId(b);
    const local={FOLIOCASH_BACKUP_DIR:dir};
    assert.throws(()=>attemptStore({...local,NODE_ENV:"production"}, launch));
    const store=attemptStore(local,launch);
    const key=Buffer.alloc(32,19); // Public fixture for the disposable volume.
    const mode=first?"initialize":"resume";
    const jobs=new Jobs(file,b,mode);
    try {
      await jobs.connectAttempts(store,key,mode);
      if(first) jobs.checkpoint("smoke",19);
      assert.equal(jobs.read("smoke"),19);
      assert.equal(jobs.usage("attempt").signedOrReserved,0n);
    } finally { jobs.close() }
    await inspectUnusedJournal(file,b,store,key);
    await assert.rejects(inspectUnusedJournal(file,b,store,Buffer.alloc(32,20)));
    if(!first) console.log("SQLite marker survived replacement on the same private worker volume. Launch, schema and signing marker verified.");
  '
}

check_public_files() {
  # Production runs as bun. A build from owner-only files must also give the
  # unprivileged process read access to the signed launch and its public inputs.
  docker exec "$1" bun --no-env-file -e '
    import assert from "node:assert/strict";
    import {readFileSync} from "node:fs";
    import {readLaunch} from "@foliocash/service-auth";
    const config=JSON.parse(readFileSync("/app/config/devnet.json","utf8"));
    const budget=JSON.parse(readFileSync("/app/config/launch-budget.json","utf8"));
    const launch=await readLaunch({
      FOLIOCASH_PROGRAM_ID:config.registry.programAddress,
      FOLIOCASH_BOOTSTRAP_AUTHORITY:budget.bootstrapAuthority
    }, "/app");
    assert.equal(launch.report.registryHash,budget.registryHash);
    assert.equal(launch.config.planner,budget.planner);
    console.log("Non-root process loaded and verified the signed launch.");
  '
}

check_public_files "$web"
check_public_files "$worker"
probe
echo "Local startup and health checks only, no provider estimate"
echo "web"
usage "$web"
echo "worker"
usage "$worker"
check_journal initialize
docker container rm -f "$worker" >/dev/null
start_worker
probe
check_journal resume
