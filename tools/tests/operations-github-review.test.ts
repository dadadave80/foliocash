import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { githubReview } from "../operations/github-review";

const devnet = "devnet-readonly";
const railway = "railway-free";
const dispatch = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_RUN_ID: "992",
  GITHUB_ACTOR_ID: "12",
  GITHUB_REPOSITORY: "org/app",
  GITHUB_SHA: "a".repeat(40),
};
const api = "https://api.github.com/repos/org/app";
const history = "/actions/runs/992/approvals";
const denied = "INDEPENDENT_REVIEW_REQUIRED";
const user = (id: number) => ({ id, type: "User" });
const reviewer = (id: number) => ({ type: "User", reviewer: user(id) });
const dev = { name: devnet, id: 123 };
const host = { name: railway, id: 456 };

function rules(env: typeof dev, id: number) {
  return {
    ...env,
    deployment_branch_policy: {
      protected_branches: true,
      custom_branch_policies: false,
    },
    protection_rules: [
      {
        type: "required_reviewers",
        prevent_self_review: true,
        reviewers: [reviewer(id), reviewer(12)],
      },
    ],
  };
}

function fixture() {
  const one = rules(dev, 24),
    two = rules(host, 25);
  const approvals = [
    { environments: [dev], user: user(24), state: "approved" },
    { environments: [host], user: user(25), state: "approved" },
  ];
  const calls: string[] = [];
  const read = async (url: string, init: RequestInit) => {
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect([...new Headers(init.headers).keys()].sort()).toEqual([
      "accept",
      "user-agent",
    ]);
    expect(url.startsWith(api + "/")).toBe(true);
    const path = url.slice(api.length);
    calls.push(path);
    if (path === history) return Response.json(approvals);
    if (path === "/environments/" + devnet) return Response.json(one);
    if (path === "/environments/" + railway) return Response.json(two);
    throw Error("unexpected request");
  };
  return {
    one,
    two,
    calls,
    approvals,
    read,
    check: (target = railway) =>
      githubReview(["policy", target], dispatch, read),
    verify: (digest: string, target = railway) =>
      githubReview(
        ["approval", target],
        { ...dispatch, REVIEW_POLICY_SHA256: digest },
        read,
      ),
  };
}

test("standalone checks consult only the named environment and the current run", async () => {
  const f = fixture();
  f.approvals.pop();
  f.one.deployment_branch_policy = {
    protected_branches: false,
    custom_branch_policies: true,
  };
  const digest = await f.check(devnet);
  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  f.one.protection_rules[0].reviewers.reverse();
  expect(await f.verify(digest, devnet)).toBe(digest);
  expect(f.calls).toEqual([
    "/environments/" + devnet,
    "/environments/" + devnet,
    history,
  ]);
});

test("Railway requires both existing policies and both affirmative decisions", async () => {
  const f = fixture();
  const digest = await f.check();
  expect(f.calls).toEqual([
    "/environments/" + devnet,
    "/environments/" + railway,
  ]);
  expect(await f.verify(digest)).toBe(digest);
  expect(f.calls.slice(2)).toEqual([...f.calls.slice(0, 2), history]);
  for (const i of [0, 1]) {
    const g = fixture();
    g.approvals.splice(i, 1);
    await expect(g.verify(digest)).rejects.toThrow(denied);
  }
});

test("refuse changed reviewer policy, target, run, revision, actor or environment before reading decisions", async () => {
  const digest = await fixture().check();
  for (const change of [
    { GITHUB_ACTOR_ID: "45" },
    { GITHUB_RUN_ID: "993" },
    { GITHUB_SHA: "f".repeat(40) },
  ]) {
    const f = fixture();
    await expect(
      githubReview(
        ["approval", railway],
        { ...dispatch, ...change, REVIEW_POLICY_SHA256: digest },
        f.read,
      ),
    ).rejects.toThrow(denied);
    expect(f.calls).not.toContain(history);
  }
  const f = fixture();
  await expect(f.verify(digest, devnet)).rejects.toThrow(denied);
  await expect(f.verify("")).rejects.toThrow(denied);
  f.one.id++;
  await expect(f.verify(digest)).rejects.toThrow(denied);
  f.one.id--;
  f.two.protection_rules[0].reviewers.push(reviewer(44));
  await expect(f.verify(digest)).rejects.toThrow(denied);
  expect(f.calls).not.toContain(history);
});

test("a dispatch flag or an unprotected or misconfigured environment cannot grant access", async () => {
  for (const patch of [
    { can_admins_bypass: true },
    { id: 0 },
    { id: dev.id },
    { id: Number.MAX_SAFE_INTEGER + 1 },
    { id: "456" },
    { name: devnet },
    { deployment_branch_policy: null },
    {
      deployment_branch_policy: {
        protected_branches: false,
        custom_branch_policies: false,
      },
    },
    { protection_rules: [] },
    { protection_rules: [{ type: "wait_timer" }] },
    {
      protection_rules: [
        ...rules(host, 1).protection_rules,
        ...rules(host, 2).protection_rules,
      ],
    },
  ]) {
    const f = fixture();
    Object.assign(f.two, patch);
    await expect(f.check()).rejects.toThrow(denied);
  }
  for (const rule of [
    { prevent_self_review: false },
    { prevent_self_review: undefined },
    { reviewers: [] },
    { reviewers: [reviewer(12)] },
    { reviewers: [reviewer(24), reviewer(24)] },
    { reviewers: [{ type: "Team", reviewer: { id: 24 } }] },
    { reviewers: [{ type: "User", reviewer: { type: "Bot", id: 24 } }] },
  ]) {
    const f = fixture();
    Object.assign(f.one.protection_rules[0], rule);
    await expect(f.check()).rejects.toThrow(denied);
  }
});

test("nested devnet reads require the original deployment rules even before Railway approval", async () => {
  const original = await fixture().check();
  for (const scenario of [
    "unchanged",
    "new-reviewer",
    "different-host",
    "missing",
  ]) {
    const f = fixture();
    f.approvals.pop();
    if (scenario === "new-reviewer") {
      f.one.protection_rules[0].reviewers[0] = reviewer(77);
      f.approvals[0].user = user(77);
    }
    if (scenario === "different-host") f.two.id++;
    const fresh = await f.check(devnet);
    const result = githubReview(
      ["approval", devnet],
      {
        ...dispatch,
        REVIEW_POLICY_SHA256: fresh,
        RELEASE_POLICY_SHA256: scenario === "missing" ? "missing" : original,
      },
      f.read,
    );
    if (scenario === "unchanged") expect(await result).toBe(fresh);
    else {
      await expect(result).rejects.toThrow(denied);
      expect(f.calls).not.toContain(history);
    }
  }
});

test("reject ambiguous approval records, self-review and an administrative bypass", async () => {
  const digest = await fixture().check();
  for (const patch of [
    { state: "rejected" },
    { state: "bypassed" },
    { state: undefined },
    { user: user(12) },
    { user: user(25) },
    { user: { type: "Bot", id: 24 } },
    { user: null },
    { environments: [] },
    { environments: [dev, dev] },
    { environments: [{ ...dev, id: 234 }] },
    { environments: [{ ...dev, name: railway }] },
  ]) {
    const f = fixture();
    Object.assign(f.approvals[0], patch);
    await expect(f.verify(digest)).rejects.toThrow(denied);
  }
  for (const state of ["approved", "rejected"]) {
    const f = fixture();
    f.approvals.push({ ...f.approvals[0], state });
    await expect(f.verify(digest)).rejects.toThrow(denied);
  }
});

test("a failed-job rerun cannot reuse the original approval, even with its policy digest", async () => {
  const digest = await fixture().check();
  for (const phase of ["policy", "approval"]) {
    const f = fixture();
    for (const patch of [
      { GITHUB_REF_PROTECTED: "false" },
      { GITHUB_ACTIONS: "false" },
      { GITHUB_EVENT_NAME: "pull_request_target" },
      { GITHUB_RUN_ATTEMPT: "2" },
      { GITHUB_RUN_ATTEMPT: undefined },
      { GITHUB_REPOSITORY: "org/.." },
      { GITHUB_REPOSITORY: "x@y/app" },
      { GITHUB_ACTOR_ID: "" },
      { GITHUB_RUN_ID: "10?!" },
      { GITHUB_SHA: "main" },
    ])
      await expect(
        githubReview(
          [phase, railway],
          { ...dispatch, ...patch, REVIEW_POLICY_SHA256: digest },
          f.read,
        ),
      ).rejects.toThrow(denied);
    for (const args of [
      [phase, "production"],
      [phase, railway, "ignored"],
      ["other", railway],
    ])
      await expect(githubReview(args, dispatch, f.read)).rejects.toThrow(
        denied,
      );
    expect(f.calls).toEqual([]);
  }
});

test("missing, unavailable and paginated public responses stop before any further request", async () => {
  for (const response of [
    Response.json(rules(dev, 24), { status: 404 }),
    Response.json(rules(dev, 24), { status: 429 }),
    Response.redirect("https://example.invalid/"),
    Response.json(rules(dev, 24), { headers: { link: "next" } }),
    new Response(JSON.stringify(rules(dev, 24))),
    Response.json(null),
  ]) {
    let calls = 0;
    await expect(
      githubReview(["policy", railway], dispatch, async () => {
        calls++;
        return response;
      }),
    ).rejects.toThrow(denied);
    expect(calls).toBe(1);
  }
  const f = fixture();
  const digest = await f.check();
  await expect(
    githubReview(
      ["approval", railway],
      { ...dispatch, REVIEW_POLICY_SHA256: digest },
      async (url, init) =>
        url.endsWith(history)
          ? Response.json(f.approvals, { headers: { link: "next" } })
          : f.read(url, init),
    ),
  ).rejects.toThrow(denied);
});

test("the CLI exits unsuccessfully without revealing inputs outside an Actions dispatch", () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "tools/operations/github-review.ts",
      "approval",
      railway,
    ],
    { env: { GITHUB_REPOSITORY: "withheld-test-value" } },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toContain(
    "Independent GitHub review unavailable",
  );
  expect(result.stderr.toString()).not.toContain("withheld-test-value");
});

test("the workflow graph checks both rules before CI and actual decisions before secrets or installs", () => {
  const workflow = (file: string) =>
    Bun.YAML.parse(
      readFileSync(".github/workflows/" + file + ".yml", "utf8"),
    ) as {
      permissions: Record<string, string>;
      jobs: Record<
        string,
        {
          environment?: string;
          needs?: string | string[];
          uses?: string;
          with?: Record<string, string>;
          steps: { run?: string; env?: Record<string, string> }[];
        }
      >;
    };
  const preflight = workflow("review-policy");
  expect(preflight.permissions).toEqual({ contents: "read" });
  expect(preflight.jobs.policy.environment).toBeUndefined();
  expect(JSON.stringify(preflight)).not.toMatch(
    /secrets\.|secrets":|bun install/,
  );
  expect(preflight.jobs.policy.steps.at(-1)?.run).toContain(
    'github-review.ts policy "$REVIEW_TARGET"',
  );
  for (const [file, key, target] of [
    ["devnet-check", "devnet", devnet],
    ["deploy", "release", railway],
  ]) {
    const { jobs, permissions } = workflow(file);
    expect(permissions).toEqual({ contents: "read" });
    expect(jobs.guard.steps[0].run).toContain('test "$GITHUB_RUN_ATTEMPT" = 1');
    const guard = (ref: string, sha: string) =>
      Bun.spawnSync(["bash", "-e", "-c", jobs.guard.steps[0].run!], {
        env: {
          ALLOWED: "true",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_REF: ref,
          DEFAULT_REF: "refs/heads/main",
          GITHUB_SHA: dispatch.GITHUB_SHA,
          REVIEWED_SHA: sha,
        },
      }).exitCode;
    expect(guard("refs/heads/main", dispatch.GITHUB_SHA)).toBe(0);
    expect(guard("refs/heads/MAIN", dispatch.GITHUB_SHA)).toBe(1);
    expect(guard("refs/heads/main", dispatch.GITHUB_SHA.toUpperCase())).toBe(1);
    for (const flag of [
      "workflow_dispatch",
      "github.ref_protected",
      "default_branch",
      "inputs.commit == github.sha",
      "inputs.approve_reads",
      ...(file === "deploy" ? ["inputs.approve_deploy"] : []),
    ])
      expect(jobs.guard.steps[0].env?.ALLOWED).toContain(flag);
    expect(jobs.policy.needs).toBe("guard");
    expect(jobs.policy.uses).toBe("./.github/workflows/review-policy.yml");
    expect(jobs.policy.with?.target).toBe(target);
    if (file === "deploy") {
      expect(jobs.verify.needs).toBe("policy");
      expect(jobs.live.needs).toEqual(["verify", "policy"]);
      expect(jobs.live.with?.release_policy).toBe(
        "${{ needs.policy.outputs.digest || 'missing' }}",
      );
      expect(jobs.live.uses).toBe("./.github/workflows/devnet-check.yml");
      expect(jobs.release.needs).toEqual(["live", "policy"]);
    } else expect(jobs.devnet.needs).toBe("policy");
    const { steps, ...settings } = jobs[key];
    expect(settings.environment).toBe(target);
    const decision = steps.findIndex((step) =>
      step.run?.endsWith("github-review.ts approval " + target),
    );
    expect(decision).toBeGreaterThan(0);
    expect(steps[decision].env?.REVIEW_POLICY_SHA256).toBe(
      "${{ needs.policy.outputs.digest }}",
    );
    if (file === "devnet-check")
      expect(steps[decision].env?.RELEASE_POLICY_SHA256).toBe(
        "${{ inputs.release_policy }}",
      );
    expect(
      JSON.stringify([settings, ...steps.slice(0, decision + 1)]),
    ).not.toMatch(/secrets\.|bun install/);
    expect(JSON.stringify(steps.slice(decision + 1))).toContain("secrets.");
  }
});
