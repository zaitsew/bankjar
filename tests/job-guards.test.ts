import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The launchd jobs stopped for weeks on two guards: "a worktree is left from an
// earlier run" (benchmark refresh, 2026-12-01 on) and "an earlier verifier PR is
// still open" (weekly verifier, 2026-11-22 on). scripts/lib/jobs.sh now decides from
// facts. These tests run it against real git repositories and a fake `gh`.

const root = path.resolve(__dirname, "..");
const lib = path.join(root, "scripts/lib/jobs.sh");
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "tester",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "tester",
};

let tmp: string;
let origin: string;
let repo: string;
let wt: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).trim();
}

/** Run a bash snippet with the library sourced; returns stdout+stderr and the exit code. */
function run(snippet: string, env: Record<string, string> = {}): { out: string; code: number } {
  const r = spawnSync("bash", ["-c", `set -Eeuo pipefail\n. "${lib}"\n${snippet}`], {
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV, ...env },
  });
  return { out: `${r.stdout}${r.stderr}`, code: r.status ?? -1 };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bankjar-jobs-"));
  origin = path.join(tmp, "origin.git");
  repo = path.join(tmp, "repo");
  wt = path.join(tmp, "wt", "benchmark-refresh");
  git(tmp, "init", "-q", "--bare", "-b", "main", origin);
  git(tmp, "clone", "-q", origin, repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "first");
  git(repo, "branch", "-M", "main");
  git(repo, "push", "-q", "-u", "origin", "main");
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", "benchmark-refresh-1", wt, "origin/main");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("clear_leftover_worktree: the start-of-run guard", () => {
  it("passes when there is no worktree", () => {
    fs.rmSync(wt, { recursive: true, force: true });
    git(repo, "worktree", "prune");
    expect(run(`clear_leftover_worktree "${repo}" "${wt}"`).code).toBe(0);
  });

  it("removes a clean leftover whose commits are on the remote, and its branch", () => {
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", "b.txt");
    git(wt, "commit", "-q", "-m", "data");
    git(wt, "push", "-q", "-u", "origin", "benchmark-refresh-1");
    // A job's own scratch files never count as work.
    fs.writeFileSync(path.join(wt, "pr-body.md"), "body\n");
    fs.writeFileSync(path.join(wt, "fetch.log"), "log\n");
    const r = run(`clear_leftover_worktree "${repo}" "${wt}"`);
    expect(r.code).toBe(0);
    expect(r.out).toContain("removing");
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(repo, "branch", "--list", "benchmark-refresh-1")).toBe("");
  });

  it("stops and names a commit that is on no remote branch", () => {
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", "b.txt");
    git(wt, "commit", "-q", "-m", "local only");
    const head = git(wt, "rev-parse", "HEAD");
    const r = run(`clear_leftover_worktree "${repo}" "${wt}"`);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`commit ${head}`);
    expect(r.out).toContain("on no remote branch");
    expect(fs.existsSync(wt)).toBe(true);
  });

  it("stops and names uncommitted work in a tracked file", () => {
    fs.writeFileSync(path.join(wt, "a.txt"), "edited\n");
    const r = run(`clear_leftover_worktree "${repo}" "${wt}"`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("uncommitted work");
    expect(r.out).toContain("a.txt");
    expect(fs.existsSync(wt)).toBe(true);
  });

  it("does not trust a remote-tracking ref whose branch was deleted on the remote", () => {
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", "b.txt");
    git(wt, "commit", "-q", "-m", "data");
    git(wt, "push", "-q", "-u", "origin", "benchmark-refresh-1");
    // Someone deletes the branch on the remote; the local origin/... ref is now stale.
    git(origin, "branch", "-D", "benchmark-refresh-1");
    const r = run(`clear_leftover_worktree "${repo}" "${wt}"`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("on no remote branch");
    expect(fs.existsSync(wt)).toBe(true);
  });

  it("does not count a branch on a second remote as the commit being safe", () => {
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", "b.txt");
    git(wt, "commit", "-q", "-m", "data");
    const other = path.join(tmp, "other.git");
    git(tmp, "init", "-q", "--bare", "-b", "main", other);
    git(repo, "remote", "add", "other", other);
    git(wt, "push", "-q", "other", "benchmark-refresh-1");
    git(repo, "fetch", "-q", "other");
    const r = run(`clear_leftover_worktree "${repo}" "${wt}"`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("on no remote branch");
    expect(fs.existsSync(wt)).toBe(true);
  });

  it("stops, rather than guessing, when the remote cannot be read", () => {
    git(repo, "remote", "set-url", "origin", path.join(tmp, "gone.git"));
    const r = run(`clear_leftover_worktree "${repo}" "${wt}"`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("git fetch origin failed");
    expect(fs.existsSync(wt)).toBe(true);
  });
});

describe("finish_worktree: the end-of-run cleanup", () => {
  it("removes the worktree after a successful run, even with the run's own scratch edits", () => {
    fs.writeFileSync(path.join(wt, "a.txt"), "a dry run's edit\n");
    const r = run(`finish_worktree "${repo}" "${wt}"`);
    expect(r.code).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain("benchmark-refresh");
  });

  it("keeps the worktree and names the cause when a commit reached no remote", () => {
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", "b.txt");
    git(wt, "commit", "-q", "-m", "local only");
    const r = run(`finish_worktree "${repo}" "${wt}"`);
    expect(r.out).toContain("KEPT");
    expect(r.out).toContain("on no remote branch");
    expect(fs.existsSync(wt)).toBe(true);
  });
});

describe("push_branch: a push that errors after the remote took it", () => {
  it("goes on when origin already holds the same commit", () => {
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", "b.txt");
    git(wt, "commit", "-q", "-m", "data");
    git(wt, "push", "-q", "origin", "benchmark-refresh-1");
    // A pre-push hook that always fails: the push reports an error although the remote has the commit.
    const hook = path.join(repo, ".git", "hooks", "pre-push");
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const r = run(`cd "${wt}"; push_branch benchmark-refresh-1`);
    expect(r.code).toBe(0);
    expect(r.out).toContain("already holds");
  });

  it("fails and names both commits when origin differs", () => {
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", "b.txt");
    git(wt, "commit", "-q", "-m", "data");
    const hook = path.join(repo, ".git", "hooks", "pre-push");
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const r = run(`cd "${wt}"; push_branch benchmark-refresh-1`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("FAILED: git push of benchmark-refresh-1 was rejected");
    expect(r.out).toContain("origin none");
  });
});

describe("job_exit_note: a failure names its command", () => {
  it("logs the failing command and line", () => {
    const r = run(`job_trap_failures\nf() { false; }\ntrap 'job_exit_note $?' EXIT\nf`);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAILED \(exit 1\) at line \d+: false/);
  });
});

describe("supersede_prs and open_pr, against a fake gh", () => {
  let bin: string;
  let calls: string;

  beforeEach(() => {
    bin = path.join(tmp, "bin");
    calls = path.join(tmp, "gh-calls.txt");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "gh"),
      `#!/bin/sh
echo "$@" >> "${calls}"
if [ "$1 $2" = "pr list" ]; then
  [ -n "$FAKE_EXISTING_PR" ] && echo "$FAKE_EXISTING_PR"
  exit 0
fi
if [ "$1 $2" = "pr create" ]; then echo "https://github.com/zaitsew/bankjar/pull/99"; exit 0; fi
if [ "$1 $2" = "pr close" ] && [ "$FAKE_CLOSE_FAILS" = "$3" ]; then exit 1; fi
exit 0
`,
      { mode: 0o755 },
    );
  });

  const withGh = { PATH: "" };
  const env = () => ({ ...withGh, PATH: `${bin}:${process.env.PATH}` });

  it("closes every earlier verifier PR with a comment that names the new one", () => {
    const r = run(`supersede_prs zaitsew/bankjar "Superseded by https://github.com/zaitsew/bankjar/pull/99: newer." 63 70`, env());
    expect(r.code).toBe(0);
    const log = fs.readFileSync(calls, "utf8").trim().split("\n");
    expect(log).toHaveLength(2);
    expect(log[0]).toContain("pr close 63 --repo zaitsew/bankjar --delete-branch --comment Superseded by https://github.com/zaitsew/bankjar/pull/99");
    expect(log[1]).toContain("pr close 70");
  });

  it("goes on to the next PR when one cannot be closed, and says so", () => {
    const r = run(`supersede_prs zaitsew/bankjar "reason" 63 70`, { ...env(), FAKE_CLOSE_FAILS: "63" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("could not close #63");
    expect(fs.readFileSync(calls, "utf8")).toContain("pr close 70");
  });

  it("open_pr creates a PR when the branch has none", () => {
    fs.writeFileSync(path.join(tmp, "body.md"), "b\n");
    const r = run(`open_pr zaitsew/bankjar some-branch "A title" "${path.join(tmp, "body.md")}"`, env());
    expect(r.out.trim()).toBe("https://github.com/zaitsew/bankjar/pull/99");
    expect(fs.readFileSync(calls, "utf8")).toContain("pr create");
  });

  it("open_pr reuses the open PR instead of failing on 'already exists'", () => {
    fs.writeFileSync(path.join(tmp, "body.md"), "b\n");
    const r = run(`open_pr zaitsew/bankjar some-branch "A title" "${path.join(tmp, "body.md")}"`, {
      ...env(),
      FAKE_EXISTING_PR: "https://github.com/zaitsew/bankjar/pull/73",
    });
    expect(r.out.trim()).toBe("https://github.com/zaitsew/bankjar/pull/73");
    expect(fs.readFileSync(calls, "utf8")).not.toContain("pr create");
  });
});

describe("the three job scripts use the guards", () => {
  const scripts = ["refresh-benchmarks.sh", "refresh-apps.sh", "verify-weekly.sh"];
  it.each(scripts)("%s parses and sources the shared library", (name) => {
    const file = path.join(root, "scripts", name);
    expect(spawnSync("bash", ["-n", file]).status).toBe(0);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("scripts/lib/jobs.sh");
    expect(text).toContain("clear_leftover_worktree");
    expect(text).toContain("finish_worktree");
    // The EXIT trap may remove only a worktree this run created.
    expect(text).toContain("WT_OWNED=1");
    expect(text).not.toContain("is left from an earlier run; inspect it");
  });

  it("verify-weekly.sh touches a worktree's node_modules only inside the owned-run branch", () => {
    const text = fs.readFileSync(path.join(root, "scripts/verify-weekly.sh"), "utf8");
    const cleanup = text.slice(text.indexOf("cleanup() {"), text.indexOf("trap cleanup EXIT"));
    const unguarded = cleanup.split("\n").filter((l) => l.includes("node_modules") && !l.trim().startsWith("#"));
    expect(unguarded).toHaveLength(1);
    expect(cleanup.indexOf('if [ "$WT_OWNED" = 1 ]')).toBeLessThan(cleanup.indexOf("node_modules"));
  });

  it("verify-weekly.sh no longer stops for good on an open verifier PR", () => {
    const text = fs.readFileSync(path.join(root, "scripts/verify-weekly.sh"), "utf8");
    expect(text).not.toContain("review or close it first");
    expect(text).toContain("supersede_prs");
  });
});
