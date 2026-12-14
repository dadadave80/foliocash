#!/usr/bin/env bash
# No published ports, operator variables, mounted checkout or external service.
set -euo pipefail
cd "$(dirname "$0")/../.."
id="foliocash-test-$(openssl rand -hex 8)"
web="$id-web"
worker="$id-worker"
net="$id-net"
volume="$id-volume"
created=()
cleanup() {
  local failed=0 i
  for ((i=${#created[@]}-1; i>=0; i--)); do
    case "${created[$i]}" in
      web) docker container rm -f "$web" >/dev/null || failed=1 ;;
      worker) docker container rm -f "$worker" >/dev/null || failed=1 ;;
      network) docker network rm "$net" >/dev/null || failed=1 ;;
      volume) docker volume rm "$volume" >/dev/null || failed=1 ;;
      web-image) docker image rm "$web:test" >/dev/null || failed=1 ;;
      worker-image) docker image rm "$worker:test" >/dev/null || failed=1 ;;
    esac
  done
  if ((failed)); then echo "Check cleanup for $id" >&2; exit 1; fi
}
trap cleanup EXIT

docker build --file Dockerfile.web --tag "$web:test" .
created+=(web-image)
docker build --file Dockerfile.worker --tag "$worker:test" .
created+=(worker-image)
docker image inspect --format='{{.Id}} bytes={{.Size}} arch={{.Architecture}}' "$web:test" "$worker:test"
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
docker network create --internal "$net" >/dev/null
created+=(network)
docker volume create "$volume" >/dev/null
created+=(volume)
export WORKER_SHARED_SECRET
WORKER_SHARED_SECRET=$(openssl rand -hex 32)
common=(--network "$net" --memory=500000000 --memory-swap=500000000 --cpus=1 --cap-drop=ALL --security-opt=no-new-privileges --env WORKER_SHARED_SECRET)
start_worker() {
  docker run --detach "${common[@]}" --name "$worker" --network-alias worker \
    --mount "type=volume,source=$volume,target=/data" "$worker:test" >/dev/null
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
    const page = await request(web+"/");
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
  '
}

probe
echo "Local startup and health checks only, no provider estimate"
echo "web"
usage "$web"
echo "worker"
usage "$worker"
docker exec "$worker" bun --no-env-file -e '
  import { Database } from "bun:sqlite";
  import assert from "node:assert/strict";
  import { existsSync } from "node:fs";
  assert.equal(existsSync(process.env.DATABASE_PATH),false);
  const db = new Database("/data/worker/smoke.sqlite",{create:true});
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE marker(id INTEGER PRIMARY KEY); INSERT INTO marker VALUES(19)");
  db.close();
'
docker container rm -f "$worker" >/dev/null
start_worker
probe
docker exec "$worker" bun --no-env-file -e '
  import { Database } from "bun:sqlite";
  import assert from "node:assert/strict";
  const db = new Database("/data/worker/smoke.sqlite",{readonly:true});
  assert.equal(db.query("SELECT id FROM marker").get().id,19);
  assert.equal(db.query("PRAGMA integrity_check").get().integrity_check,"ok");
  db.close();
  console.log("SQLite marker survived replacement on the same private worker volume");
'
