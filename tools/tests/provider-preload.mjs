// Synthetic transports for one Docker container with --network none.
// Only the isolated test launcher mounts this file.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
assert.equal(process.env.RAILWAY_GIT_REPO_OWNER, "");
const f = JSON.parse(readFileSync("/fixture.json", "utf8"));
Date.now = () => f.at;
let i = 0,
  subscriptions = 0,
  closed = false;
globalThis.fetch = async (url, init) => {
  assert.equal(Object.hasOwn(process.env, "RAILWAY_GIT_REPO_OWNER"), false);
  assert.equal(
    Object.hasOwn(process.env, "FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY"),
    false,
  );
  assert.equal(init.redirect, "error");
  if (i < 4) {
    assert.equal(url, "https://devnet.helius-rpc.com/?api-key=synthetic");
    const { id, method, params } = JSON.parse(init.body);
    assert.equal(
      method,
      [
        "getGenesisHash",
        "getAccountInfo",
        "getProgramAccounts",
        "getTransaction",
      ][i],
    );
    if (i === 2) assert.deepEqual(params[1].filters, f.filters);
    return Response.json({ id, jsonrpc: "2.0", result: f.results[i++] });
  }
  assert.equal(subscriptions, 12);
  assert.ok(closed);
  assert.equal(
    new Headers(init.headers).get("x-cg-pro-api-key"),
    "fake-price-key",
  );
  if (i++ === 4) {
    assert.equal(url, "https://pro-api.coingecko.com/api/v3/key");
    return Response.json({
      plan: "Other",
      rate_limit_request_per_minute: 500,
      monthly_call_credit: 500000,
      current_remaining_monthly_calls: 1000,
    });
  }
  assert.equal(i, 6);
  assert.equal(new URL(url).pathname, "/api/v3/simple/token_price/solana");
  return new Response(f.priceBody);
};
globalThis.WebSocket = class {
  constructor(url) {
    assert.equal(i, 4);
    assert.equal(url, "wss://devnet.helius-rpc.com/?api-key=synthetic");
    this.url = url;
    queueMicrotask(() => this.onopen());
  }
  send(frame) {
    const { id, method, params } = JSON.parse(frame);
    const result = ++subscriptions;
    assert.equal(id, String(result));
    if (result === 1) assert.equal(method, "slotSubscribe");
    else if (result === 2) {
      assert.equal(method, "programSubscribe");
      assert.deepEqual(params[1].filters, f.filters);
    } else {
      assert.equal(method, "accountSubscribe");
      assert.equal(params[0], f.markets[result - 3]);
    }
    this.onmessage({ data: JSON.stringify({ id, jsonrpc: "2.0", result }) });
    if (result === 12)
      this.onmessage({
        data: JSON.stringify({
          jsonrpc: "2.0",
          method: "slotNotification",
          params: { subscription: 1, result: { slot: f.slot } },
        }),
      });
  }
  close() {
    closed = true;
  }
};
