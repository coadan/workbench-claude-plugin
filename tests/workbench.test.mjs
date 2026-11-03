import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { install, merged, read as forgeState } from "./fake-gh.mjs";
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

install();

// The PR source land reads in pr mode.
function writePr(dir, name, title = `feat: ${name}`, body = "What and why.\n") {
  fs.writeFileSync(path.join(dir, ".workbench", "tasks", name, "pr.md"), `# ${title}\n\n${body}`);
}

const checkOk = { name: "ok", command: ["node", "-e", "process.exit(0)"] };

// Start task <name> with its scope written in its plan.
function begin(dir, name, scope = ".") {
  const s = run(["start", name], dir);
  frontMatter(dir, name, { objective: name, scope: [scope] });
  return s;
}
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
  const s = begin(dir, "t1", "b.txt");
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
  const s = begin(dir, "t2", "x.txt");
  fs.writeFileSync(path.join(s.task.path, "x.txt"), "1\n");
  run(["check", "t2"], dir);
  passReview(dir, "t2");
  fs.writeFileSync(path.join(s.task.path, "x.txt"), "2\n");
  assert.throws(() => run(["land", "t2", "--message", "feat: x"], dir), /tree changed/);
});

test("failing check and out-of-scope files are reported", () => {
  const dir = repo({ mode: "local", hooks: { check: [{ name: "bad", command: ["node", "-e", "process.exit(3)"] }] } });
  const s = begin(dir, "t3", "docs");
  fs.writeFileSync(path.join(s.task.path, "outside.txt"), "o\n");
  const c = run(["check", "t3"], dir);
  assert.equal(c.receipt.passed, false);
  assert.deepEqual(c.receipt.outOfScope, ["outside.txt"]);
});

test("pr mode pushes only the task branch; land --merged closes after a squash of the PR's last state", () => {
  const { dir, remote } = prRepo();
  const s = begin(dir, "t4", "z.txt");
  fs.writeFileSync(path.join(s.task.path, "z.txt"), "z\n");
  run(["check", "t4"], dir);
  passReview(dir, "t4");
  writePr(dir, "t4");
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
  const s = begin(dir, "t6", "z.txt");
  fs.writeFileSync(path.join(s.task.path, "z.txt"), "z\n");
  run(["check", "t6"], dir);
  passReview(dir, "t6");
  writePr(dir, "t6");
  run(["land", "t6", "--message", "docs: z"], dir);
  const other = forge(remote);
  fs.writeFileSync(path.join(other, "z.txt"), "something else\n");
  git(other, "add", ".");
  git(other, "commit", "-qm", "docs: unrelated");
  git(other, "push", "-q", "origin", "main");
  assert.throws(() => run(["land", "t6", "--merged", git(other, "rev-parse", "HEAD")], dir), /patch differs/);
  assert.ok(fs.existsSync(s.task.path));
});

// The forge squash-merges the PR on <branch> as it stands, deletes the branch (delete_branch_on_merge) and keeps
// the PR's head under refs/pull, as GitHub does. Returns the merge commit.
function squashAndDelete(remote, branch) {
  const other = forge(remote);
  const head = git(other, "rev-parse", `origin/${branch}`);
  git(other, "merge", "-q", "--squash", `origin/${branch}`);
  git(other, "commit", "-qm", `squash ${branch} (#1)`);
  git(other, "push", "-q", "origin", "main", `${head}:refs/pull/1/head`);
  git(other, "push", "-q", "origin", "--delete", branch);
  merged(remote, branch, head);
  return git(other, "rev-parse", "HEAD");
}

test("land --merged closes a PR whose branch was deleted on merge after a push land did not make", () => {
  const { dir, remote, wt } = landed("docs/", "m1", "m.txt");
  const pushed = readTask(dir, "m1").pushed;
  // main moves; the author merges it into the PR branch to clear a conflict and pushes by hand.
  const other = forge(remote);
  fs.writeFileSync(path.join(other, "main.txt"), "main\n");
  git(other, "add", ".");
  git(other, "commit", "-qm", "chore: main moves");
  git(other, "push", "-q", "origin", "main");
  git(wt, "fetch", "-q", "origin", "main");
  git(wt, "merge", "-q", "--no-edit", "origin/main");
  fs.writeFileSync(path.join(wt, "m.txt"), "2\n");
  git(wt, "commit", "-qam", "fix: review comment");
  git(wt, "push", "-q", "origin", "docs/m1");
  assert.equal(readTask(dir, "m1").pushed, pushed);
  const sha = squashAndDelete(remote, "docs/m1");
  const done = run(["land", "m1", "--merged", sha], dir);
  assert.equal(done.state, "landed");
  assert.equal(fs.existsSync(wt), false);
});

test("land --merged fetches a deleted PR branch's head that only the forge has", () => {
  const { dir, remote, wt } = landed("docs/", "m2", "m.txt");
  // Auto-fix pushes to the PR branch from another session; this clone never sees the commit.
  const other = forge(remote);
  git(other, "checkout", "-q", "docs/m2");
  fs.writeFileSync(path.join(other, "m.txt"), "fixed\n");
  git(other, "commit", "-qam", "fix: ci");
  git(other, "push", "-q", "origin", "docs/m2");
  const head = git(other, "rev-parse", "HEAD");
  assert.notEqual(spawnSync("git", ["cat-file", "-e", head], { cwd: dir }).status, 0);
  const sha = squashAndDelete(remote, "docs/m2");
  assert.equal(run(["land", "m2", "--merged", sha], dir).state, "landed");
  assert.equal(fs.existsSync(wt), false);
});

test("land --merged still refuses a differing patch when the PR branch was deleted", () => {
  const { dir, remote, wt } = landed("docs/", "m3", "m.txt");
  squashAndDelete(remote, "docs/m3");
  const other = forge(remote);
  fs.writeFileSync(path.join(other, "m.txt"), "something else\n");
  git(other, "add", ".");
  git(other, "commit", "-qm", "docs: unrelated");
  git(other, "push", "-q", "origin", "main");
  assert.throws(() => run(["land", "m3", "--merged", git(other, "rev-parse", "HEAD")], dir), /patch differs/);
  assert.ok(fs.existsSync(wt));
});

// A merged hook that writes the environment it was given, as JSON, to <out>; with fail, it then exits 1.
function envHook(out, fail = false) {
  const keys = ["WORKBENCH_TASK", "WORKBENCH_TASK_DIR", "WORKBENCH_BRANCH", "WORKBENCH_BASE", "WORKBENCH_MERGED", "WORKBENCH_PR"];
  const src = `const fs=require("fs");const k=${JSON.stringify(keys)};fs.appendFileSync(${JSON.stringify(out)},JSON.stringify(Object.fromEntries(k.map(x=>[x,process.env[x]])))+"\\n");process.exit(${fail ? 1 : 0})`;
  return { name: "record", command: ["node", "-e", src] };
}
const hookRuns = (out) => (fs.existsSync(out) ? fs.readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

test("land --merged runs hooks.merged in the primary checkout once the PR's squash is on the base", () => {
  const { dir, remote } = prRepo();
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-hook-")), "runs.jsonl");
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, ".git", "workbench.json"), "utf8"));
  cfg.hooks.merged = [envHook(out)];
  fs.writeFileSync(path.join(dir, ".git", "workbench.json"), JSON.stringify(cfg));
  const s = begin(dir, "h1", "z.txt");
  fs.writeFileSync(path.join(s.task.path, "z.txt"), "z\n");
  run(["check", "h1"], dir);
  passReview(dir, "h1");
  writePr(dir, "h1");
  const l = run(["land", "h1", "--message", "docs: z"], dir);
  assert.equal(hookRuns(out).length, 0, "a pushed branch is not on the base yet");
  const sha = squashAndDelete(remote, "docs/h1");
  const done = run(["land", "h1", "--merged", sha], dir);
  assert.equal(done.state, "landed");
  assert.deepEqual(done.merged.map((r) => [r.name, r.ok]), [["record", true]]);
  assert.equal(done.mergedNote, undefined);
  const [env] = hookRuns(out);
  assert.deepEqual(env, {
    WORKBENCH_TASK: "h1",
    WORKBENCH_TASK_DIR: path.join(dir, ".workbench", "tasks", "h1"),
    WORKBENCH_BRANCH: "docs/h1",
    WORKBENCH_BASE: "main",
    WORKBENCH_MERGED: sha,
    WORKBENCH_PR: l.pr,
  });
  assert.match(fs.readFileSync(path.join(dir, ".workbench", "tasks", "h1", "merged.log"), "utf8"), /===== record \(exit 0\) =====/);
});

test("a local land runs hooks.merged on the commit it put on the base; no hook, no merged answer", () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-hook-")), "runs.jsonl");
  const dir = repo({ mode: "local", hooks: { check: [checkOk], merged: [envHook(out)] } });
  const s = begin(dir, "h2", "b.txt");
  fs.writeFileSync(path.join(s.task.path, "b.txt"), "b\n");
  run(["check", "h2"], dir);
  passReview(dir, "h2");
  const l = run(["land", "h2", "--message", "feat: b"], dir);
  assert.equal(l.state, "landed");
  const [env] = hookRuns(out);
  assert.equal(env.WORKBENCH_MERGED, git(dir, "rev-parse", "main"));
  assert.equal(env.WORKBENCH_PR, "");
  const plain = repo({ mode: "local", hooks: { check: [checkOk] } });
  const p = begin(plain, "h3", "c.txt");
  fs.writeFileSync(path.join(p.task.path, "c.txt"), "c\n");
  run(["check", "h3"], plain);
  passReview(plain, "h3");
  assert.equal(run(["land", "h3", "--message", "feat: c"], plain).merged, undefined);
});

test("a failed merged hook leaves the task landed, and land --merged runs the hooks again for that merge only", () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-hook-")), "runs.jsonl");
  const dir = repo({ mode: "local", hooks: { check: [checkOk], merged: [envHook(out, true)] } });
  const s = begin(dir, "h4", "b.txt");
  fs.writeFileSync(path.join(s.task.path, "b.txt"), "b\n");
  run(["check", "h4"], dir);
  passReview(dir, "h4");
  const l = run(["land", "h4", "--message", "feat: b"], dir);
  assert.equal(l.state, "landed");
  assert.equal(l.merged[0].ok, false);
  assert.match(l.mergedNote, new RegExp(`land h4 --merged ${l.landed}`));
  assert.equal(readTask(dir, "h4").mergedHooks[0].ok, false);
  // The cause is fixed: the policy's hook now passes.
  fs.writeFileSync(path.join(dir, ".git", "workbench.json"), JSON.stringify({ mode: "local", hooks: { check: [checkOk], merged: [envHook(out)] } }));
  assert.throws(() => run(["land", "h4", "--merged", git(dir, "rev-parse", "main~1")], dir), /landed as/);
  const again = run(["land", "h4", "--merged", l.landed], dir);
  assert.equal(again.state, "landed");
  assert.equal(again.merged[0].ok, true);
  assert.equal(hookRuns(out).length, 2);
  assert.equal(readTask(dir, "h4").mergedHooks[0].ok, true);
});

test("context lists active tasks in a configured repository", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  begin(dir, "t5", "w");
  assert.match(run(["context"], dir), /t5 \[active/);
});

test("adopt renames a hook-made task and its branch to the task's real name", () => {
  const dir = repo({ mode: "local", branchPrefix: "me/", hooks: { check: [checkOk] } });
  // What the WorktreeCreate hook makes for the app's random session name.
  const wt = run(["start", "sharp-volhard-f2a5cf"], dir).task.path;
  const a = run(["adopt", "tax-returns"], wt);
  frontMatter(dir, "tax-returns", { objective: "file the tax returns", scope: ["tax"] });
  run(["sync"], wt);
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
  const wt = begin(dir, "rough", ".").task.path;
  const plan = path.join(dir, ".workbench", "tasks", "rough", "plan.md");
  fs.writeFileSync(plan, "# my plan\n");
  run(["adopt"], wt);
  assert.equal(fs.readFileSync(plan, "utf8"), "# my plan\n");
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
  assert.match(run(["context"], wt), /placeholder objective: write the type, objective and scope there, then run sync/);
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
  const s = run(["start", "feat-x", "--repo", app.dir], hub.dir);
  frontMatter(hub.dir, "feat-x", { objective: "x across repos", scope: ["x.txt"] });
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
  writePr(hub.dir, "feat-x");
  const l = run(["land", "--message", "feat: x", "--repo", app.dir], hubWt);
  assert.equal(l[hub.dir].state, "pushed");
  assert.equal(l[app.dir].state, "pushed");
  assert.ok(git(app.remote, "branch", "--list", "me/feat-x"));
  // Only the repository land ran in opens its PR; the sibling's session opens its own.
  assert.equal(l[hub.dir].prAction, "created");
  assert.equal(l[app.dir].pr, undefined);
  const ours = Object.keys(forgeState().prs).filter((k) => k.startsWith(`${hub.remote}#`) || k.startsWith(`${app.remote}#`));
  assert.deepEqual(ours, [`${hub.remote}#me/feat-x`]);
  const st = run(["status", "--repo", app.dir], hub.dir);
  assert.equal(st[app.dir][0].name, "feat-x");
});

test("adopt --repo starts the same task in a sibling repository", () => {
  const hub = repo({ mode: "local", branchPrefix: "me/", hooks: { check: [checkOk] } });
  const eng = repo({ mode: "local", branchPrefix: "me/", hooks: { check: [checkOk] } });
  const wt = begin(hub, "musing-booth-3ecebd", ".").task.path;
  frontMatter(hub, "musing-booth-3ecebd", { type: "feat", objective: "seal rows", scope: ["."] });
  const a = run(["adopt", "seal-format", "--repo", eng], wt);
  assert.equal(a[hub].task.name, "seal-format");
  assert.equal(git(wt, "branch", "--show-current"), "feat/seal-format");
  // The sibling starts from the same type and objective, so its branch is the same.
  assert.equal(a[eng].task.objective, "seal rows");
  assert.equal(git(a[eng].task.path, "branch", "--show-current"), "feat/seal-format");
});

test("pr mode land opens the PR from pr.md, then syncs only a changed pr.md", () => {
  const { dir, remote } = prRepo("me/");
  const s = begin(dir, "p1", "p.txt");
  fs.writeFileSync(path.join(s.task.path, "p.txt"), "p\n");
  run(["check", "p1"], dir);
  passReview(dir, "p1");
  // No pr.md: refused before anything is committed or pushed.
  assert.throws(() => run(["land", "p1", "--message", "feat: p"], dir), /pr\.md first/);
  assert.equal(git(remote, "branch", "--list", "me/p1"), "");
  assert.notEqual(git(s.task.path, "status", "--porcelain"), "");
  fs.writeFileSync(path.join(dir, ".workbench", "tasks", "p1", "pr.md"), "# \n\nbody\n");
  assert.throws(() => run(["land", "p1", "--message", "feat: p"], dir), /needs "# <PR title>"/);
  writePr(dir, "p1", "feat(p): add p PROJ-1", "## The technical spec\n\np.txt holds p.\n");
  const first = run(["land", "p1", "--message", "feat: p"], dir);
  assert.equal(first.prAction, "created");
  const pr = forgeState().prs[`${remote}#me/p1`];
  assert.deepEqual([pr.title, pr.body, pr.base, pr.draft], ["feat(p): add p PROJ-1", "## The technical spec\n\np.txt holds p.\n", "main", false]);
  assert.equal(first.pr, pr.url);
  // Unchanged pr.md: the PR is left alone, so edits made on the forge survive.
  const edits = () => forgeState().calls.filter((c) => c[1] === "edit").length;
  assert.equal(run(["land", "p1", "--message", "feat: p"], dir).prAction, "unchanged");
  assert.equal(edits(), 0);
  // A changed pr.md updates the open PR's title and description.
  writePr(dir, "p1", "feat(p): add p and q PROJ-1", "Now q too.\n");
  assert.equal(run(["land", "p1", "--message", "feat: p"], dir).prAction, "updated");
  assert.equal(edits(), 1);
  assert.equal(forgeState().prs[`${remote}#me/p1`].title, "feat(p): add p and q PROJ-1");
});

test("land --draft true opens a draft PR", () => {
  const { dir, remote } = prRepo("me/");
  const s = begin(dir, "d1", "d.txt");
  fs.writeFileSync(path.join(s.task.path, "d.txt"), "d\n");
  run(["check", "d1"], dir);
  passReview(dir, "d1");
  writePr(dir, "d1");
  run(["land", "d1", "--message", "feat: d", "--draft", "true"], dir);
  assert.equal(forgeState().prs[`${remote}#me/d1`].draft, true);
});

// Run fn as land runs inside Claude Code (CLAUDECODE=1).
function inClaudeCode(fn) {
  process.env.CLAUDECODE = "1";
  try {
    return fn();
  } finally {
    delete process.env.CLAUDECODE;
  }
}

// Run land's printed command as the agent's own Bash call would, with the fake gh as `gh`.
function runPrinted(command) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "wb-bin-"));
  fs.symlinkSync(process.env.WORKBENCH_GH, path.join(bin, "gh"));
  execFileSync("sh", ["-c", command], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
}

test("inside Claude Code, land pushes and prints the gh pr create command, which opens the PR from pr.md", () => {
  const { dir, remote } = prRepo("me/");
  const s = begin(dir, "c1", "c.txt");
  fs.writeFileSync(path.join(s.task.path, "c.txt"), "c\n");
  run(["check", "c1"], dir);
  passReview(dir, "c1");
  const title = `feat(c): it's "c" for $HOME`;
  const body = "## The technical spec\n\nUses `c.txt`, $PATH and it's \"quoted\".\n";
  writePr(dir, "c1", title, body);
  const l = inClaudeCode(() => run(["land", "c1", "--message", "feat: c", "--draft", "true"], dir));
  assert.equal(l.state, "pushed");
  assert.equal(git(remote, "rev-parse", "me/c1"), l.head);
  assert.equal(l.prAction, "printed");
  assert.equal(l.pr, undefined);
  assert.match(l.prCommand, /^cd \S+ && gh pr create --base main --head me\/c1 --title .+ --draft --body-file \S+$/);
  assert.deepEqual(forgeState().calls.filter((c) => c[1] === "create" && c.includes("me/c1")), []);
  runPrinted(l.prCommand);
  const pr = forgeState().prs[`${remote}#me/c1`];
  assert.deepEqual([pr.title, pr.body, pr.base, pr.draft], [title, body, "main", true]);
  // The open PR is the one later rounds update, as outside Claude Code.
  const edits = () => forgeState().calls.filter((c) => c[1] === "edit" && c[2] === pr.url).length;
  assert.equal(inClaudeCode(() => run(["land", "c1", "--message", "feat: c"], dir)).prAction, "unchanged");
  assert.equal(edits(), 0);
  assert.equal(readTask(dir, "c1").pr, pr.url);
  writePr(dir, "c1", "feat(c): add c, retitled", "Reworded.\n");
  assert.equal(inClaudeCode(() => run(["sync"], s.task.path)).prAction, "updated");
  assert.equal(forgeState().prs[`${remote}#me/c1`].title, "feat(c): add c, retitled");
  assert.equal(edits(), 1);
});

test("land --merged records the URL of a PR the agent opened from the printed command", () => {
  const { dir, remote } = prRepo("me/");
  const s = begin(dir, "c2", "c.txt");
  fs.writeFileSync(path.join(s.task.path, "c.txt"), "c\n");
  run(["check", "c2"], dir);
  passReview(dir, "c2");
  writePr(dir, "c2");
  runPrinted(inClaudeCode(() => run(["land", "c2", "--message", "feat: c"], dir)).prCommand);
  assert.equal(readTask(dir, "c2").pr, undefined);
  const other = forge(remote);
  git(other, "merge", "-q", "--squash", "origin/me/c2");
  git(other, "commit", "-qm", "feat: c (#1)");
  git(other, "push", "-q", "origin", "main");
  const done = inClaudeCode(() => run(["land", "c2", "--merged", git(other, "rev-parse", "HEAD")], dir));
  assert.equal(done.state, "landed");
  assert.equal(readTask(dir, "c2").pr, forgeState().prs[`${remote}#me/c2`].url);
});

// Land a task with one file through to an open PR.
function landed(prefix, name, file) {
  const r = prRepo(prefix);
  const s = begin(r.dir, name, ".");
  fs.writeFileSync(path.join(s.task.path, file), "1\n");
  run(["check", name], r.dir);
  passReview(r.dir, name);
  writePr(r.dir, name);
  run(["land", name, "--message", `feat: ${name}`], r.dir);
  return { ...r, wt: s.task.path };
}

test("a review round: a suggestion committed on the forge is merged in and re-gated before the next push", () => {
  const { dir, remote, wt } = landed("me/", "r1", "r.txt");
  // A reviewer commits a suggestion on the PR branch.
  const other = forge(remote);
  git(other, "checkout", "-q", "me/r1");
  fs.writeFileSync(path.join(other, "suggested.txt"), "s\n");
  git(other, "add", ".");
  git(other, "commit", "-qm", "suggestion from review");
  git(other, "push", "-q", "origin", "me/r1");
  // The author addresses another comment locally and lands again.
  fs.writeFileSync(path.join(wt, "r.txt"), "2\n");
  run(["check", "r1"], dir);
  passReview(dir, "r1");
  const moved = run(["land", "r1", "--message", "fix: address review"], dir);
  assert.equal(moved.state, "branch-moved");
  assert.ok(fs.existsSync(path.join(wt, "suggested.txt")));
  assert.throws(() => run(["land", "r1", "--message", "fix: address review"], dir), /tree changed|base changed/);
  run(["check", "r1"], dir);
  passReview(dir, "r1");
  const again = run(["land", "r1", "--message", "fix: address review"], dir);
  assert.equal(again.state, "pushed");
  assert.equal(again.prAction, "unchanged");
  assert.equal(git(remote, "rev-parse", "me/r1"), git(wt, "rev-parse", "HEAD"));
  assert.equal(git(remote, "show", "me/r1:r.txt"), "2");
});

test("sync inside a task pushes a changed pr.md to the open PR and nothing else", () => {
  const { remote, wt } = landed("me/", "s1", "s.txt");
  const tip = git(remote, "rev-parse", "me/s1");
  assert.equal(run(["sync"], wt).prAction, "unchanged");
  writePr(path.dirname(path.dirname(path.dirname(wt))), "s1", "feat: s1, retitled after review", "Reworded.\n");
  const r = run(["sync"], wt);
  assert.equal(r.prAction, "updated");
  assert.equal(forgeState().prs[`${remote}#me/s1`].title, "feat: s1, retitled after review");
  assert.equal(git(remote, "rev-parse", "me/s1"), tip);
  // From the primary checkout sync only reports drift.
  assert.equal(run(["sync"], path.dirname(path.dirname(path.dirname(wt)))).prAction, undefined);
});

// The task's data lives in its plan.md front matter.
function frontMatter(dir, name, data) {
  const f = path.join(dir, ".workbench", "tasks", name, "plan.md");
  const body = fs.readFileSync(f, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
  const lines = Object.entries(data).flatMap(([k, v]) => (Array.isArray(v) ? [`${k}:`, ...v.map((x) => `  - ${x}`)] : [`${k}: ${v}`]));
  fs.writeFileSync(f, `---\n${lines.join("\n")}\n---\n${body}`);
}

test("start writes the task's data as plan.md front matter, on the policy's prefix until a type is set", () => {
  const dir = repo({ mode: "local", branchPrefix: "team/", hooks: { check: [checkOk] } });
  const s = run(["start", "profiles"], dir);
  assert.equal(s.task.branch, "team/profiles");
  const plan = fs.readFileSync(path.join(dir, ".workbench", "tasks", "profiles", "plan.md"), "utf8");
  assert.match(plan, /^---\ntype: \nobjective: .+\nscope:\n {2}- \.\n---\n/);
});

test("sync applies the front matter: an unpushed branch becomes <type>/<name>, and the task record follows", () => {
  const dir = repo({ mode: "local", branchPrefix: "team/", hooks: { check: [checkOk] } });
  const wt = run(["start", "profiles"], dir).task.path;
  frontMatter(dir, "profiles", { type: "feat", objective: "pick a dev profile: staging or local", scope: ["platform/dev", "Makefile"] });
  const out = run(["sync"], wt);
  assert.equal(out.branch, "feat/profiles");
  assert.equal(git(wt, "branch", "--show-current"), "feat/profiles");
  const t = readTask(dir, "profiles");
  assert.equal(t.type, "feat");
  assert.equal(t.objective, "pick a dev profile: staging or local");
  assert.deepEqual(t.scope, ["platform/dev", "Makefile"]);
});

test("without a type or a policy prefix the branch is claude/<name>", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  assert.equal(run(["start", "notes"], dir).task.branch, "claude/notes");
});

test("a type outside Conventional Commits fails sync, naming the allowed ones", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  const wt = run(["start", "x"], dir).task.path;
  frontMatter(dir, "x", { type: "feature", objective: "o", scope: ["."] });
  assert.throws(() => run(["sync"], wt), /type in plan\.md: one of feat, fix, docs, chore/);
});

test("check reads the scope from plan.md without a sync", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  const wt = run(["start", "scoped"], dir).task.path;
  frontMatter(dir, "scoped", { type: "fix", objective: "o", scope: ["docs"] });
  fs.writeFileSync(path.join(wt, "outside.txt"), "o\n");
  assert.deepEqual(run(["check", "scoped"], dir).receipt.outOfScope, ["outside.txt"]);
});

test("a pushed branch keeps its name when the type changes, and sync says so", () => {
  const { dir } = prRepo("team/");
  const wt = run(["start", "kept"], dir).task.path;
  frontMatter(dir, "kept", { objective: "o", scope: ["k.txt"] });
  fs.writeFileSync(path.join(wt, "k.txt"), "k\n");
  run(["check", "kept"], dir);
  passReview(dir, "kept");
  writePr(dir, "kept");
  run(["land", "kept", "--message", "fix: k"], dir);
  frontMatter(dir, "kept", { type: "fix", objective: "o", scope: ["k.txt"] });
  const out = run(["sync"], wt);
  assert.equal(git(wt, "branch", "--show-current"), "team/kept");
  assert.match(out.note, /pushed.*keeps its name/);
});

test("land pushes on the type's branch", () => {
  const { dir, remote } = prRepo("team/");
  const wt = run(["start", "typed"], dir).task.path;
  frontMatter(dir, "typed", { type: "feat", objective: "o", scope: ["t.txt"] });
  fs.writeFileSync(path.join(wt, "t.txt"), "t\n");
  run(["check", "typed"], dir);
  passReview(dir, "typed");
  writePr(dir, "typed");
  assert.equal(run(["land", "typed", "--message", "feat: t"], dir).branch, "feat/typed");
  assert.ok(git(remote, "branch", "--list", "feat/typed"));
});

test("sync --repo refuses repositories whose plans name different types", () => {
  const hub = repo({ mode: "local", hooks: { check: [checkOk] } });
  const app = repo({ mode: "local", hooks: { check: [checkOk] } });
  const s = run(["start", "both", "--repo", app], hub);
  frontMatter(hub, "both", { type: "docs", objective: "o", scope: ["."] });
  frontMatter(app, "both", { type: "feat", objective: "o", scope: ["."] });
  assert.throws(() => run(["sync", "--repo", app], s[hub].task.path), /one type across repositories: docs here, feat in /);
  assert.equal(git(s[hub].task.path, "branch", "--show-current"), "claude/both");
});

test("the dropped flags point at plan.md", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  assert.throws(() => run(["start", "x", "--objective", "o"], dir), /--objective is gone: write type, objective and scope in the task's plan\.md front matter/);
});

test("land force-pushes a rewritten PR branch no one else has pushed to, with a lease on its last push", () => {
  const { dir, remote } = prRepo("team/");
  const wt = run(["start", "amend"], dir).task.path;
  frontMatter(dir, "amend", { type: "fix", objective: "o", scope: ["a2.txt"] });
  fs.writeFileSync(path.join(wt, "a2.txt"), "1\n");
  run(["check", "amend"], dir);
  passReview(dir, "amend");
  writePr(dir, "amend");
  run(["land", "amend", "--message", "fix: one"], dir);
  git(wt, "commit", "-q", "--amend", "-m", "fix: reworded");
  const l = run(["land", "amend", "--message", "fix: reworded"], dir);
  assert.equal(l.state, "pushed");
  assert.equal(git(remote, "rev-parse", "fix/amend"), git(wt, "rev-parse", "HEAD"));
});

test("sync leaves an earlier version's task alone: a plan without front matter renames nothing", () => {
  const dir = repo({ mode: "local", branchPrefix: "team/", hooks: { check: [checkOk] } });
  const wt = run(["start", "older"], dir).task.path;
  git(wt, "branch", "-m", "team/older", "me/older");
  const t = readTask(dir, "older");
  fs.writeFileSync(taskFile(dir, "older"), JSON.stringify({ ...t, branch: "me/older" }));
  fs.writeFileSync(path.join(dir, ".workbench", "tasks", "older", "plan.md"), "# older\n\n## Objective\n\nan earlier plan\n");
  run(["sync"], wt);
  assert.equal(git(wt, "branch", "--show-current"), "me/older");
});

test("a branch on the remote counts as pushed even without an upstream", () => {
  const { dir } = prRepo("team/");
  const wt = run(["start", "manual"], dir).task.path;
  git(wt, "push", "-q", "origin", "team/manual"); // pushed by hand: no -u, no land
  git(wt, "fetch", "-q", "origin");
  frontMatter(dir, "manual", { type: "feat", objective: "o", scope: ["."] });
  assert.match(run(["sync"], wt).note, /pushed.*keeps its name/);
  assert.equal(git(wt, "branch", "--show-current"), "team/manual");
});

// ---------------------------------------------------------------- review findings

// A copy of the engine at a path with a space in it, run as the CLI.
function cli(dir, ...args) {
  return spawnSync(process.execPath, [path.join(dir, "workbench.mjs"), ...args], { cwd: dir, encoding: "utf8" });
}

test("the CLI runs from a path with a space in it, and the context hook stays silent there", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wb space-")));
  fs.copyFileSync(new URL("../scripts/workbench.mjs", import.meta.url), path.join(dir, "workbench.mjs"));
  const help = cli(dir, "--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: node workbench\.mjs <command>/m);
  const ctx = cli(dir, "context");
  assert.deepEqual([ctx.status, ctx.stdout, ctx.stderr], [0, "", ""]);
});

test("usage for no command, --help and help; an unknown command fails", () => {
  const dir = repo();
  for (const argv of [[], ["--help"], ["-h"], ["help"]]) assert.match(run(argv, dir), /^Usage: node workbench\.mjs <command>/m);
  assert.throws(() => run(["lnad", "--message", "feat: x"], dir), /unknown command lnad/);
});

test("local land refuses while the primary checkout is on another branch, and delivers nothing", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  const s = begin(dir, "elsewhere", ".");
  fs.writeFileSync(path.join(s.task.path, "e.txt"), "e\n");
  run(["check", "elsewhere"], dir);
  passReview(dir, "elsewhere");
  git(dir, "checkout", "-q", "-b", "other");
  const other = git(dir, "rev-parse", "other");
  assert.throws(() => run(["land", "elsewhere", "--message", "feat: e"], dir), /primary checkout is on other, not main/);
  assert.equal(git(dir, "rev-parse", "other"), other);
  assert.equal(git(dir, "rev-parse", "main"), other);
  assert.ok(fs.existsSync(s.task.path));
  // Back on main, the same task lands.
  git(dir, "checkout", "-q", "main");
  assert.equal(run(["land", "elsewhere", "--message", "feat: e"], dir).state, "landed");
  assert.equal(git(dir, "show", "main:e.txt"), "e");
});

test("a commit hook that changes the tree stops land before delivery, for check and review again", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  const hook = path.join(dir, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hook, "#!/bin/sh\necho formatted >> h.txt && git add h.txt\n");
  fs.chmodSync(hook, 0o755);
  const s = begin(dir, "hooked", ".");
  fs.writeFileSync(path.join(s.task.path, "h.txt"), "h\n");
  run(["check", "hooked"], dir);
  passReview(dir, "hooked");
  const main = git(dir, "rev-parse", "main");
  assert.throws(() => run(["land", "hooked", "--message", "feat: h"], dir), /commit hooks changed the tree.*run check and review again/);
  assert.equal(git(dir, "rev-parse", "main"), main);
  assert.equal(readTask(dir, "hooked").state, "changed-by-hooks");
  // The hook's change is now committed in the worktree; checked and reviewed, it lands as it is.
  fs.rmSync(hook);
  run(["check", "hooked"], dir);
  passReview(dir, "hooked");
  assert.equal(run(["land", "hooked", "--message", "feat: h"], dir).state, "landed");
  assert.equal(git(dir, "show", "main:h.txt"), "h\nformatted");
});

test("an adopt that fails leaves the task it would have renamed as it was", () => {
  const { dir } = prRepo("me/");
  const wt = run(["start", "eager-hopper-9f1e2d"], dir).task.path;
  git(wt, "push", "-q", "-u", "origin", "me/eager-hopper-9f1e2d");
  assert.throws(() => run(["adopt", "search-ranking"], wt), /is pushed; it keeps its name/);
  assert.equal(readTask(dir, "eager-hopper-9f1e2d").name, "eager-hopper-9f1e2d");
  assert.equal(fs.existsSync(path.join(dir, ".workbench", "tasks", "search-ranking")), false);
  assert.equal(run(["status"], dir)[0].name, "eager-hopper-9f1e2d");
});

test("land --merged closes a squash merge onto a base that shifted the changed lines", () => {
  const { dir, remote } = prRepo();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  fs.writeFileSync(path.join(dir, "f.txt"), lines.join("\n") + "\n");
  git(dir, "add", "f.txt");
  git(dir, "commit", "-qm", "f");
  git(dir, "push", "-q", "origin", "main");
  const s = begin(dir, "shift", "f.txt");
  fs.writeFileSync(path.join(s.task.path, "f.txt"), lines.map((l, i) => (i === 8 ? "line 9, changed" : l)).join("\n") + "\n");
  run(["check", "shift"], dir);
  passReview(dir, "shift");
  writePr(dir, "shift");
  run(["land", "shift", "--message", "docs: change line 9"], dir);
  // main gains a header in the same file, then the forge squash-merges the PR on top of it.
  const other = forge(remote);
  fs.writeFileSync(path.join(other, "f.txt"), "header 1\nheader 2\nheader 3\n" + fs.readFileSync(path.join(other, "f.txt"), "utf8"));
  git(other, "commit", "-qam", "docs: header");
  git(other, "merge", "-q", "--squash", "origin/docs/shift");
  git(other, "commit", "-qm", "docs: change line 9 (#2)");
  git(other, "push", "-q", "origin", "main");
  assert.equal(run(["land", "shift", "--merged", git(other, "rev-parse", "HEAD")], dir).state, "landed");
});

test("a lock whose process is alive is kept however old; a dead process's lock is cleared", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  begin(dir, "locked", ".");
  const lock = path.join(dir, ".workbench", "operation.lock");
  fs.writeFileSync(lock, String(process.pid));
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  assert.throws(() => run(["sync", "locked"], dir), /another workbench operation/);
  assert.ok(fs.existsSync(lock));
  const gone = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim();
  fs.writeFileSync(lock, gone);
  assert.equal(run(["sync", "locked"], dir).task, "locked");
  assert.equal(fs.existsSync(lock), false);
});

test("a concerted land pushes no repository when a sibling's base moved after the gates passed", () => {
  const hub = prRepo("me/");
  const app = prRepo("me/");
  const s = run(["start", "feat-y", "--repo", app.dir], hub.dir);
  const hubWt = s[hub.dir].task.path;
  const appWt = s[app.dir].task.path;
  fs.writeFileSync(path.join(hubWt, "y.txt"), "hub\n");
  fs.writeFileSync(path.join(appWt, "y.txt"), "app\n");
  run(["check", "--repo", app.dir], hubWt);
  passReview(hub.dir, "feat-y");
  passReview(app.dir, "feat-y");
  writePr(hub.dir, "feat-y");
  // The app's base moves on its remote: its gate still passes, but land must integrate it.
  const other = forge(app.remote);
  fs.writeFileSync(path.join(other, "moved.txt"), "m\n");
  git(other, "add", ".");
  git(other, "commit", "-qm", "chore: move main");
  git(other, "push", "-q", "origin", "main");
  const l = run(["land", "--message", "feat: y", "--repo", app.dir], hubWt);
  assert.equal(l[app.dir].state, "base-moved");
  assert.equal(git(hub.remote, "branch", "--list", "me/feat-y"), "");
  assert.equal(git(app.remote, "branch", "--list", "me/feat-y"), "");
  assert.match(l[hub.dir].note, /not pushed/);
  // After the app's check and review, the concerted land pushes both.
  run(["check"], appWt);
  passReview(app.dir, "feat-y");
  const again = run(["land", "--message", "feat: y", "--repo", app.dir], hubWt);
  assert.deepEqual([again[hub.dir].state, again[app.dir].state], ["pushed", "pushed"]);
});

test("context --hook gives the context as the event's additionalContext, and nothing where it is silent", () => {
  const dir = repo({ mode: "local", hooks: { check: [checkOk] } });
  begin(dir, "sub", ".");
  const out = JSON.parse(run(["context", "--hook", "SubagentStart"], dir));
  assert.equal(out.hookSpecificOutput.hookEventName, "SubagentStart");
  assert.match(out.hookSpecificOutput.additionalContext, /sub \[active/);
  assert.equal(run(["context", "--hook", "SubagentStart"], repo()), "");
});
