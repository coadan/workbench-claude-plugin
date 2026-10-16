import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../scripts/workbench.mjs";

const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

function repo(config) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wb-test-")));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  if (config) fs.writeFileSync(path.join(dir, ".git", "workbench.json"), JSON.stringify(config));
  return dir;
}

// A repository whose origin is a bare repository, with a pr-mode policy.
function prRepo(prefix = "docs/") {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "wb-remote-"));
  git(remote, "init", "-q", "--bare", "-b", "main");
  const dir = repo();
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "origin", "main");
  fs.writeFileSync(path.join(dir, ".git", "workbench.json"), JSON.stringify({ mode: "pr", branchPrefix: prefix, hooks: { check: [checkOk] } }));
  return { dir, remote };
}

const checkOk = { name: "ok", command: ["node", "-e", "process.exit(0)"] };
const taskFile = (dir, name) => path.join(dir, ".workbench", "tasks", name, "task.json");
const readTask = (dir, name) => JSON.parse(fs.readFileSync(taskFile(dir, name), "utf8"));

function passReview(dir, name) {
  const f = path.join(dir, ".workbench", "tasks", name, "review.md");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("Result: pending", "Result: pass"));
}

// A forge-side clone that merges the task branch the way a PR merge would.
function forge(remote) {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "wb-forge-"));
  git(other, "clone", "-q", remote, ".");
  git(other, "config", "user.email", "f@example.com");
  git(other, "config", "user.name", "f");
  return other;
}

test("context is silent in an unconfigured repository", () => {
  assert.equal(run(["context"], repo()), "");
});

test("local lifecycle: start, check, review, land", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  const s = run(["start", "t1", "--objective", "add b", "--scope", "b.txt"], dir);
  assert.equal(s.task.path, path.join(dir, ".claude", "worktrees", "t1"));
  fs.writeFileSync(path.join(s.task.path, "b.txt"), "b\n");
  assert.throws(() => run(["land", "t1", "--message", "feat: b"], dir), /no receipt/);
  const c = run(["check", "t1"], dir);
  assert.equal(c.receipt.passed, true);
  assert.deepEqual(c.receipt.outOfScope, []);
  assert.throws(() => run(["land", "t1", "--message", "feat: b"], dir), /Result: pass/);
  passReview(dir, "t1");
  const l = run(["land", "t1", "--message", "feat: b"], dir);
  assert.equal(l.state, "landed");
  assert.equal(fs.readFileSync(path.join(dir, "b.txt"), "utf8"), "b\n");
  assert.equal(fs.existsSync(s.task.path), false);
  const exclude = fs.readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8");
  assert.match(exclude, /^\.workbench\/$/m);
  assert.match(exclude, /^\.claude\/worktrees\/$/m);
});

test("a change after check voids verification", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  const s = run(["start", "t2", "--objective", "x", "--scope", "x.txt"], dir);
  fs.writeFileSync(path.join(s.task.path, "x.txt"), "1\n");
  run(["check", "t2"], dir);
  passReview(dir, "t2");
  fs.writeFileSync(path.join(s.task.path, "x.txt"), "2\n");
  assert.throws(() => run(["land", "t2", "--message", "feat: x"], dir), /tree changed/);
});

test("failing check and out-of-scope files are reported", () => {
  const dir = repo({ mode: "local", hooks: { check: [{ name: "bad", command: ["node", "-e", "process.exit(3)"] }] } });
  const s = run(["start", "t3", "--objective", "y", "--scope", "docs"], dir);
  fs.writeFileSync(path.join(s.task.path, "outside.txt"), "o\n");
  const c = run(["check", "t3"], dir);
  assert.equal(c.receipt.passed, false);
  assert.deepEqual(c.receipt.outOfScope, ["outside.txt"]);
});

test("pr mode pushes only the task branch; land --merged closes after a squash of the PR's last state", () => {
  const { dir, remote } = prRepo();
  const s = run(["start", "t4", "--objective", "z", "--scope", "z.txt"], dir);
  fs.writeFileSync(path.join(s.task.path, "z.txt"), "z\n");
  run(["check", "t4"], dir);
  passReview(dir, "t4");
  const l = run(["land", "t4", "--message", "docs: z"], dir);
  assert.equal(l.state, "pushed");
  assert.equal(readTask(dir, "t4").pushed, l.head);
  assert.ok(git(remote, "branch", "--list", "docs/t4"));
  assert.equal(git(remote, "rev-parse", "main"), git(dir, "rev-parse", "main"));
  // Review and CI fixes land on the PR branch after land (Auto-fix, a reviewer's suggestion).
  fs.writeFileSync(path.join(s.task.path, "z.txt"), "z2\n");
  git(s.task.path, "commit", "-qam", "fix: review comment");
  git(s.task.path, "push", "-q", "origin", "docs/t4");
  // The forge squash-merges the PR as it stands.
  const other = forge(remote);
  git(other, "merge", "-q", "--squash", "origin/docs/t4");
  git(other, "commit", "-qm", "docs: z (#1)");
  git(other, "push", "-q", "origin", "main");
  const done = run(["land", "t4", "--merged", git(other, "rev-parse", "HEAD")], dir);
  assert.equal(done.state, "landed");
  assert.equal(fs.existsSync(s.task.path), false);
});

test("land --merged refuses a merge whose patch differs from the PR branch", () => {
  const { dir, remote } = prRepo();
  const s = run(["start", "t6", "--objective", "z", "--scope", "z.txt"], dir);
  fs.writeFileSync(path.join(s.task.path, "z.txt"), "z\n");
  run(["check", "t6"], dir);
  passReview(dir, "t6");
  run(["land", "t6", "--message", "docs: z"], dir);
  const other = forge(remote);
  fs.writeFileSync(path.join(other, "z.txt"), "something else\n");
  git(other, "add", ".");
  git(other, "commit", "-qm", "docs: unrelated");
  git(other, "push", "-q", "origin", "main");
  assert.throws(() => run(["land", "t6", "--merged", git(other, "rev-parse", "HEAD")], dir), /patch differs/);
  assert.ok(fs.existsSync(s.task.path));
});

test("context lists active tasks in a configured repository", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  run(["start", "t5", "--objective", "w", "--scope", "w"], dir);
  assert.match(run(["context"], dir), /t5 \[active/);
});

test("adopt renames a hook-made task and its branch to the task's real name", () => {
  const dir = repo({ mode: "local", branchPrefix: "me/", hooks: { check: [checkOk] } });
  // What the WorktreeCreate hook makes for the app's random session name.
  const wt = run(["start", "sharp-volhard-f2a5cf", "--objective", "Agent task sharp-volhard-f2a5cf, started from Claude Code. Write the objective, steps and acceptance in plan.md before editing.", "--scope", "."], dir).task.path;
  const a = run(["adopt", "tax-returns", "--objective", "file the tax returns", "--scope", "tax"], wt);
  assert.equal(a.task.name, "tax-returns");
  assert.equal(a.task.path, wt);
  assert.equal(git(wt, "branch", "--show-current"), "me/tax-returns");
  assert.equal(fs.existsSync(taskFile(dir, "sharp-volhard-f2a5cf")), false);
  assert.deepEqual(readTask(dir, "tax-returns").scope, ["tax"]);
  assert.match(fs.readFileSync(path.join(dir, ".workbench", "tasks", "tax-returns", "plan.md"), "utf8"), /file the tax returns/);
  // The task now resolves from inside its worktree.
  fs.mkdirSync(path.join(wt, "tax"));
  fs.writeFileSync(path.join(wt, "tax", "r.txt"), "r\n");
  assert.equal(run(["check"], path.join(wt, "tax")).receipt.passed, true);
});

test("adopt keeps a plan the agent already wrote", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  const wt = run(["start", "rough", "--objective", "o", "--scope", "."], dir).task.path;
  const plan = path.join(dir, ".workbench", "tasks", "rough", "plan.md");
  fs.writeFileSync(plan, "# my plan\n");
  run(["adopt", "--objective", "o2"], wt);
  assert.equal(fs.readFileSync(plan, "utf8"), "# my plan\n");
  assert.equal(readTask(dir, "rough").objective, "o2");
});

test("adopt registers a worktree Claude Code made without the hook", () => {
  const dir = repo({ mode: "local", branchPrefix: "me/", hooks: { prepare: [{ name: "mark", command: ["node", "-e", "require('fs').writeFileSync('prepared','1')"] }], check: [checkOk] } });
  const wt = path.join(dir, ".claude", "worktrees", "bold-turing-1a2b3c");
  git(dir, "worktree", "add", "-q", "-b", "claude/bold-turing-1a2b3c", wt);
  const a = run(["adopt", "bank-match"], wt);
  assert.equal(a.task.path, wt);
  assert.equal(a.task.adopted, true);
  assert.equal(a.renamedFrom, "claude/bold-turing-1a2b3c");
  assert.equal(git(wt, "branch", "--show-current"), "me/bank-match");
  assert.equal(a.task.baseSha, git(dir, "rev-parse", "main"));
  assert.deepEqual(a.task.scope, ["."]);
  assert.ok(fs.existsSync(path.join(wt, "prepared")), "prepare hooks ran in place");
  assert.match(run(["context"], wt), /placeholder: run adopt/);
});

test("adopt leaves a pushed branch's name alone and refuses the primary checkout", () => {
  const { dir } = prRepo("me/");
  const wt = path.join(dir, ".claude", "worktrees", "pushed-one");
  git(dir, "worktree", "add", "-q", "-b", "claude/pushed-one", wt);
  git(wt, "push", "-q", "-u", "origin", "claude/pushed-one");
  assert.throws(() => run(["adopt", "pushed-one"], wt), /is pushed; it keeps its name/);
  assert.equal(fs.existsSync(taskFile(dir, "pushed-one")), false);
  assert.throws(() => run(["adopt", "x"], dir), /primary checkout/);
});

test("a legacy task under .workbench/tasks/<name>/repo still resolves and lists", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  const wt = path.join(dir, ".workbench", "tasks", "old", "repo");
  git(dir, "worktree", "add", "-q", "-b", "wb/old", wt);
  const task = { name: "old", objective: "o", scope: ["."], branch: "wb/old", path: wt, base: "main", baseSha: git(dir, "rev-parse", "main"), mode: "local", state: "awaiting-pr", created: "2026-10-01T00:00:00.000Z" };
  fs.writeFileSync(taskFile(dir, "old"), JSON.stringify(task));
  assert.equal(run(["status"], dir)[0].state, "awaiting-pr");
  assert.equal(run(["check"], wt).receipt.passed, true);
  assert.match(run(["context"], wt), /You are working in Workbench task "old"/);
});

test("one task across repositories: same branch everywhere, and a concerted land pushes none until all pass", () => {
  const hub = prRepo("me/");
  const app = prRepo("me/");
  const s = run(["start", "feat-x", "--objective", "x across repos", "--scope", "x.txt", "--repo", app.dir], hub.dir);
  const hubWt = s[hub.dir].task.path;
  const appWt = s[app.dir].task.path;
  assert.equal(git(hubWt, "branch", "--show-current"), "me/feat-x");
  assert.equal(git(appWt, "branch", "--show-current"), "me/feat-x");
  assert.deepEqual(s[app.dir].task.scope, ["."]);
  fs.writeFileSync(path.join(hubWt, "x.txt"), "hub\n");
  fs.writeFileSync(path.join(appWt, "x.txt"), "app\n");
  const c = run(["check", "--repo", app.dir], hubWt);
  assert.equal(c[hub.dir].receipt.passed, true);
  assert.equal(c[app.dir].receipt.passed, true);
  passReview(hub.dir, "feat-x"); // the app's review is still pending
  assert.throws(() => run(["land", "--message", "feat: x", "--repo", app.dir], hubWt), /Result: pass/);
  assert.equal(git(hub.remote, "branch", "--list", "me/feat-x"), "");
  passReview(app.dir, "feat-x");
  const l = run(["land", "--message", "feat: x", "--repo", app.dir], hubWt);
  assert.equal(l[hub.dir].state, "pushed");
  assert.equal(l[app.dir].state, "pushed");
  assert.ok(git(app.remote, "branch", "--list", "me/feat-x"));
  const st = run(["status", "--repo", app.dir], hub.dir);
  assert.equal(st[app.dir][0].name, "feat-x");
});

test("adopt --repo starts the same task in a sibling repository", () => {
  const hub = repo({ mode: "local", branchPrefix: "me/", hooks: { check: [checkOk] } });
  const eng = repo({ mode: "local", branchPrefix: "me/", hooks: { check: [checkOk] } });
  const wt = run(["start", "musing-booth-3ecebd", "--objective", "o", "--scope", "."], hub).task.path;
  const a = run(["adopt", "seal-format", "--objective", "seal rows", "--repo", eng], wt);
  assert.equal(a[hub].task.name, "seal-format");
  assert.equal(a[eng].task.objective, "seal rows");
  assert.equal(git(a[eng].task.path, "branch", "--show-current"), "me/seal-format");
});
