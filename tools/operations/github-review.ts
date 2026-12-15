/** Manual jobs only. Public GitHub metadata, no token or provider settings. */
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

type Env = Record<string, string | undefined>;
type Read = (url: string, init: RequestInit) => Promise<Response>;
const devnet = "devnet-readonly";
const railway = "railway-free";

function requireReview(ok: unknown): asserts ok {
  if (!ok) throw Error("INDEPENDENT_REVIEW_REQUIRED");
}

function object(value: unknown) {
  requireReview(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function numericId(value: unknown) {
  requireReview(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
  );
  return String(value);
}

function policy(input: unknown, name: string, actor: string) {
  const env = object(input);
  requireReview(env.name === name && Array.isArray(env.protection_rules));
  if ("can_admins_bypass" in env)
    requireReview(env.can_admins_bypass === false);
  const branches = object(env.deployment_branch_policy);
  requireReview(
    (branches.protected_branches === true &&
      branches.custom_branch_policies === false) ||
      (branches.protected_branches === false &&
        branches.custom_branch_policies === true),
  );
  const required = env.protection_rules
    .map(object)
    .filter((rule) => rule.type === "required_reviewers");
  requireReview(required.length === 1);
  const rule = required[0];
  requireReview(
    rule.prevent_self_review === true && Array.isArray(rule.reviewers),
  );
  const reviewers = rule.reviewers
    .map(object)
    .filter((entry) => entry.type === "User")
    .map((entry) => {
      const user = object(entry.reviewer);
      requireReview(user.type === "User");
      return numericId(user.id);
    })
    .filter((id) => id !== actor)
    .sort();
  requireReview(
    reviewers.length && new Set(reviewers).size === reviewers.length,
  );
  return {
    name,
    id: numericId(env.id),
    reviewers,
    protectedBranches: branches.protected_branches,
  };
}

function approved(records: unknown, expected: ReturnType<typeof policy>) {
  requireReview(Array.isArray(records));
  const matches = records.map(object).filter((record) => {
    requireReview(Array.isArray(record.environments));
    const selected = record.environments.map(object).filter((env) => {
      const sameId = numericId(env.id) === expected.id;
      requireReview(sameId === (env.name === expected.name));
      return sameId;
    });
    requireReview(selected.length <= 1);
    return selected.length === 1;
  });
  requireReview(matches.length === 1 && matches[0].state === "approved");
  const user = object(matches[0].user);
  requireReview(
    user.type === "User" && expected.reviewers.includes(numericId(user.id)),
  );
}

// GitHub's approval history identifies the run, not an individual attempt.
// Require a fresh dispatch even when a failed-job rerun reuses the first guard.
export async function githubReview(
  args: string[],
  env: Env,
  read: Read = fetch,
) {
  const [phase, target] = args;
  const repo = env.GITHUB_REPOSITORY ?? "";
  const run = env.GITHUB_RUN_ID ?? "";
  const actor = env.GITHUB_ACTOR_ID ?? "";
  const sha = env.GITHUB_SHA ?? "";
  requireReview(
    args.length === 2 &&
      (phase === "policy" || phase === "approval") &&
      (target === devnet || target === railway) &&
      env.GITHUB_ACTIONS === "true" &&
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_RUN_ATTEMPT === "1" &&
      /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repo) &&
      !repo.endsWith("/.") &&
      !repo.includes("..") &&
      /^[1-9][0-9]*$/.test(run) &&
      /^[1-9][0-9]*$/.test(actor) &&
      /^[a-f0-9]{40}$/.test(sha),
  );
  async function get(path: string) {
    const response = await read("https://api.github.com/repos/" + repo + path, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(12_000),
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "FolioCash-release-check",
      },
    });
    requireReview(
      response.status === 200 &&
        !response.redirected &&
        !response.headers.has("link") &&
        /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(
          response.headers.get("content-type") ?? "",
        ),
    );
    return response.json() as Promise<unknown>;
  }
  const policies = [];
  for (const name of target === railway ? [devnet, railway] : [devnet]) {
    policies.push(policy(await get("/environments/" + name), name, actor));
  }
  requireReview(
    new Set(policies.map((item) => item.id)).size === policies.length,
  );
  function fingerprint(rules: ReturnType<typeof policy>[]) {
    return createHash("sha256")
      .update(JSON.stringify([repo, run, sha, actor, rules]))
      .digest("hex");
  }
  const digest = fingerprint(policies);
  if (phase === "approval") {
    requireReview(env.REVIEW_POLICY_SHA256 === digest);
    // During a deployment, recheck the pre-CI snapshot before spending any
    // read allowance. Railway's own approval comes after the devnet job.
    if (target === devnet && env.RELEASE_POLICY_SHA256) {
      const host = policy(
        await get("/environments/" + railway),
        railway,
        actor,
      );
      requireReview(
        host.id !== policies[0].id &&
          env.RELEASE_POLICY_SHA256 === fingerprint([...policies, host]),
      );
    }
    const records = await get("/actions/runs/" + run + "/approvals");
    for (const expected of policies) approved(records, expected);
  }
  return digest;
}

if (import.meta.main) {
  try {
    const digest = await githubReview(process.argv.slice(2), process.env);
    if (process.argv[2] === "policy")
      appendFileSync(process.env.GITHUB_OUTPUT!, "digest=" + digest + "\n");
    console.log("Verified GitHub release " + process.argv[2]);
  } catch {
    console.error(
      "Independent GitHub review unavailable. Start a fresh dispatch only after checking the environment rules and approvals.",
    );
    process.exitCode = 1;
  }
}
