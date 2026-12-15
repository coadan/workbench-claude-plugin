import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { failing, fakeCodex, ok, passed, prompts, setup } from "./review-fixture.mjs";

// review.mjs: Codex reviews first, Claude when Codex is unavailable.
const runner = fileURLToPath(new URL("../scripts/review.mjs", import.meta.url));
const legacy = fileURLToPath(new URL("../scripts/claude-review.mjs", import.meta.url));
const run = (s, ...args) => spawnSync("node", [runner, "--prompt", path.join(prompts, "task.md"), ...args], { cwd: s.wt, env: s.env, encoding: "utf8" });
const flag = (args, name) => args[args.indexOf(name) + 1];
const event = (e) => `${JSON.stringify(e)}\n`;
const usageLimit = { answer: null, status: 1, stdout: event({ type: "thread.started" }) + event({ type: "error", message: "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits" }) + event({ type: "turn.failed", error: { message: "You've hit your usage limit." } }) };

test("by default Codex reviews at gpt-6.1-sol xhigh with the blind prompt and schema, and Claude is not asked", () => {
  const s = setup(ok);
  const codex = fakeCodex(s, { answer: passed });
  const r = run(s);
  assert.equal(r.status, 0, r.stderr);
  const c = codex.call();
  assert.equal(c.cwd, s.wt);
  assert.equal(flag(c.args, "--model"), "gpt-6.1-sol");
  assert.ok(c.args.includes('model_reasoning_effort="xhigh"'));
  for (const arg of ["--ignore-user-config", "--ignore-rules", "--ephemeral", "features.hooks=false", "features.memories=false"]) assert.ok(c.args.includes(arg), arg);
  assert.ok(c.schema.properties.findings);
  assert.match(c.input, /change a/);
  assert.match(c.input, /\+brand new/);
  assert.doesNotMatch(c.input, /my private reasoning step|Tried an empty|SECRET-AUTHOR-NOTE/);
  assert.equal(s.called(), false);
  assert.deepEqual(s.out(), passed);
  assert.deepEqual(s.runner(), { backend: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
  assert.match(r.stdout, /pass: 0 finding\(s\) via codex/);
});

test("the prompt says the registered checks passed and the reviewer never asks to run them", () => {
  const s = setup(ok);
  const codex = fakeCodex(s);
  assert.equal(run(s).status, 0);
  const input = codex.call().input;
  assert.match(input, /registered checks .* passed on this tree and base before this\s+review started/s);
  assert.match(input, /Never write a finding that asks to run, re-run or\s+record the checks/);
  assert.match(input, /a command that fails or cannot start in your sandbox is not evidence/);
});

test("--model and --effort set the Codex reviewer's model and effort", () => {
  const s = setup(ok);
  const codex = fakeCodex(s);
  assert.equal(run(s, "--model", "gpt-other", "--effort", "high").status, 0);
  assert.equal(flag(codex.call().args, "--model"), "gpt-other");
  assert.ok(codex.call().args.includes('model_reasoning_effort="high"'));
  assert.deepEqual(s.runner(), { backend: "codex", model: "gpt-other", effort: "high" });
  assert.notEqual(run(s, "--effort", "extreme").status, 0);
});

test("a Codex usage limit falls back to Claude with the same prompt, and the runner file records why", () => {
  const s = setup({ type: "result", is_error: false, structured_output: passed });
  const codex = fakeCodex(s, usageLimit);
  const r = run(s, "--fallback-model", "claude-sonnet-5-5", "--fallback-effort", "xhigh");
  assert.equal(r.status, 0, r.stderr);
  const { args, input } = s.call();
  assert.equal(input, codex.call().input);
  assert.deepEqual(JSON.parse(flag(args, "--json-schema")), codex.call().schema);
  assert.equal(flag(args, "--model"), "claude-sonnet-5-5");
  assert.equal(flag(args, "--effort"), "xhigh");
  for (const f of ["--restricted", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(args.includes(f), f);
  assert.deepEqual(s.out(), passed);
  assert.deepEqual(s.runner(), { backend: "claude", model: "claude-sonnet-5-5", effort: "xhigh", fallbackReason: "usage-limit" });
});

test("a failed Codex login, a Codex service failure and a missing codex fall back to Claude", () => {
  for (const [codex, reason] of [
    [{ answer: null, status: 1, stderr: "Your access token could not be refreshed. Please log out and sign in again." }, "authentication-unavailable"],
    [{ answer: null, status: 1, stdout: event({ type: "error", message: "exceeded retry limit, last status: 503 Service Unavailable" }) }, "service-unavailable"],
    [null, "executable-unavailable"],
  ]) {
    const s = setup(ok);
    if (codex) fakeCodex(s, codex);
    const r = run(s);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.called(), true);
    assert.deepEqual(s.runner(), { backend: "claude", model: null, effort: null, fallbackReason: reason });
    assert.equal(s.out().verdict, "fail"); // Claude's failing verdict stands
  }
});

test("a valid failing Codex verdict is the review: Claude is never asked", () => {
  const s = setup(ok);
  fakeCodex(s, { answer: failing });
  assert.equal(run(s).status, 0);
  assert.equal(s.called(), false);
  assert.deepEqual(s.out(), failing);
  assert.equal(s.runner().backend, "codex");
});

test("Codex failures that are not about availability fail closed without Claude or a stale result", () => {
  for (const codex of [
    { answer: null, status: 1, stdout: event({ type: "error", message: "model gpt-6.1-sol not found" }) },
    { answer: null, status: 0 },
    { answer: passed, status: 1 },
    { answer: { verdict: "pass" }, status: 0 },
    // a usage limit quoted in what the reviewer read is not Codex being limited
    { answer: null, status: 1, stdout: event({ type: "item.completed", item: { type: "agent_message", text: "You've hit your usage limit" } }) + event({ type: "turn.failed", error: { message: "internal error" } }) },
    { answer: null, status: 130, stderr: "You've hit your usage limit" },
  ]) {
    const s = setup(ok);
    fakeCodex(s, codex);
    fs.writeFileSync(s.env.WORKBENCH_REVIEW_OUT, JSON.stringify(passed));
    fs.writeFileSync(`${s.env.WORKBENCH_REVIEW_OUT}.runner.json`, "{}");
    assert.notEqual(run(s).status, 0, JSON.stringify(codex));
    assert.equal(s.called(), false, JSON.stringify(codex));
    assert.equal(s.wrote(), false, JSON.stringify(codex));
  }
});

test("--fallback-runner none, or Claude unavailable too, leaves the review failed", () => {
  const none = setup(ok);
  fakeCodex(none, usageLimit);
  const r = run(none, "--fallback-runner", "none");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /usage limit/);
  assert.equal(none.called(), false);
  assert.equal(none.wrote(), false);
  const both = setup({ type: "result", is_error: true, result: "You've hit your usage limit" });
  fakeCodex(both, usageLimit);
  const b = run(both);
  assert.notEqual(b.status, 0);
  assert.match(b.stderr, /codex is unavailable \(usage-limit\), and so is the claude fallback/);
  assert.equal(both.wrote(), false);
  assert.notEqual(run(both, "--fallback-runner", "codex").status, 0);
});

test("--runner claude puts Claude first, with Codex at gpt-6.1-sol xhigh as its fallback", () => {
  const s = setup({ type: "result", is_error: true, result: "You've hit your usage limit" });
  const codex = fakeCodex(s, { answer: passed });
  const r = run(s, "--runner", "claude", "--model", "claude-opus-5-5");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(flag(s.call().args, "--model"), "claude-opus-5-5");
  assert.equal(flag(codex.call().args, "--model"), "gpt-6.1-sol");
  assert.deepEqual(s.runner(), { backend: "codex", model: "gpt-6.1-sol", effort: "xhigh", fallbackReason: "usage-limit" });
});

test("claude-review.mjs keeps Claude first and asks Codex only when a fallback model is named", () => {
  const s = setup(ok);
  const codex = fakeCodex(s);
  const r = spawnSync("node", [legacy, "--prompt", path.join(prompts, "task.md")], { cwd: s.wt, env: s.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(codex.called(), false);
  assert.deepEqual(s.runner(), { backend: "claude", model: null, effort: null });
  const limited = setup({ type: "result", is_error: true, result: "You've hit your usage limit" });
  const unused = fakeCodex(limited);
  assert.notEqual(spawnSync("node", [legacy, "--prompt", path.join(prompts, "task.md")], { cwd: limited.wt, env: limited.env, encoding: "utf8" }).status, 0);
  assert.equal(unused.called(), false);
});

test("--with previous gives a rerun its last round, the answers and the diff since; a first round is told it is one", () => {
  const s = setup(ok);
  const codex = fakeCodex(s);
  assert.equal(run(s, "--with", "acceptance,previous").status, 0);
  assert.match(codex.call().input, /<previous>\n\(none: this is the reviewer's first round on this task\)/);

  const prev = path.join(s.dir, "task", "previous.json");
  const finding = (id, title) => ({ id, severity: "blocking", escalate: false, title, detail: `${title} detail`, evidence: "a.txt:1" });
  fs.writeFileSync(prev, JSON.stringify({ tree: s.env.WORKBENCH_BASE, base: s.env.WORKBENCH_BASE, verdict: "fail", summary: "two gaps", findings: [finding("F1", "Refuse an empty a.txt"), finding("F2", "Name the field")], answers: { "task/F2": { kind: "not-needed", text: "no field exists" } } }));
  s.env.WORKBENCH_PREVIOUS = prev;
  assert.equal(run(s, "--with", "acceptance,previous").status, 0);
  const input = codex.call().input;
  assert.match(input, /This is a follow-up round/);
  assert.match(input, /- F1 \(blocking\): Refuse an empty a\.txt\n  Refuse an empty a\.txt detail\n  Answer: \(none\)/);
  assert.match(input, /- F2 \(blocking\): Name the field\n  Name the field detail\n  Answer: not-needed: no field exists/);
  assert.match(input, /Changes since that round \(git diff [0-9a-f]{12} to the checked tree\):[\s\S]*\+a changed[\s\S]*\+brand new/);

  fs.writeFileSync(prev, JSON.stringify({ tree: "0123456789abcdef0123456789abcdef01234567", verdict: "pass", summary: "", findings: [] }));
  assert.equal(run(s, "--with", "previous").status, 0);
  assert.match(codex.call().input, /\(the earlier round had no findings\)[\s\S]*no longer in the repository: review the whole change at the usual bar/);
});

// A tree that is `parent` (a commit or tree) with `files` written over it, built in a scratch index.
function treeWith(s, parent, files) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(s.dir, "scratch-index") };
  const g = (args, input) => execFileSync("git", args, { cwd: s.wt, env, input, encoding: "utf8" }).trim();
  g(["read-tree", parent]);
  for (const [file, text] of Object.entries(files)) g(["update-index", "--add", "--cacheinfo", `100644,${g(["hash-object", "-w", "--stdin"], text)},${file}`]);
  return g(["write-tree"]);
}
const commitOf = (s, tree, parent) => execFileSync("git", ["commit-tree", tree, "-p", parent, "-m", "c"], { cwd: s.wt, encoding: "utf8" }).trim();

test("--with previous after the base moved between rounds gives only the task's own edits since, even in a file both changed", () => {
  const s = setup(ok);
  const codex = fakeCodex(s);
  const lines = (...l) => `${l.join("\n")}\n`;
  // Round one: the task edits line 1 of shared.txt on base b0.
  const b0 = commitOf(s, treeWith(s, s.env.WORKBENCH_BASE, { "shared.txt": lines(1, 2, 3, 4, 5, 6) }), s.env.WORKBENCH_BASE);
  const round1 = treeWith(s, b0, { "shared.txt": lines("1 task", 2, 3, 4, 5, 6) });
  // Main then edits line 6 and adds a file; the task merges it and edits line 3.
  const b1 = commitOf(s, treeWith(s, b0, { "shared.txt": lines(1, 2, 3, 4, 5, "6 main"), "main.txt": "from main\n" }), b0);
  const round2 = treeWith(s, b1, { "shared.txt": lines("1 task", 2, "3 later", 4, 5, "6 main") });
  const prev = path.join(s.dir, "task", "previous.json");
  fs.writeFileSync(prev, JSON.stringify({ tree: round1, base: b0, verdict: "pass", summary: "", findings: [] }));
  Object.assign(s.env, { WORKBENCH_PREVIOUS: prev, WORKBENCH_BASE: b1, WORKBENCH_TREE: round2 });
  fs.writeFileSync(s.env.WORKBENCH_CHANGED, "shared.txt\n");
  assert.equal(run(s, "--with", "previous").status, 0);
  const since = codex.call().input.split("Changes since that round").pop();
  assert.match(since, /^ \(the base moved from [0-9a-f]{12} to [0-9a-f]{12} since then;[^\n]*only the task's own edits\):/);
  assert.match(since, /^\+3 later$/m);
  // Main's line may show as unchanged context, never as an edit.
  assert.doesNotMatch(since, /^[+-]6 main$|from main|main\.txt/m);

  // A task that only took in the base has no edits of its own since.
  fs.writeFileSync(prev, JSON.stringify({ tree: round1, base: b0, verdict: "pass", summary: "", findings: [] }));
  s.env.WORKBENCH_TREE = treeWith(s, b1, { "shared.txt": lines("1 task", 2, 3, 4, 5, "6 main") });
  assert.equal(run(s, "--with", "previous").status, 0);
  assert.match(codex.call().input, /only the task's own edits\):\n\n\(no change: the task only took in the base\)/);
});

test("--with previous keeps to the task's own files, deletions and unusual names included, when that round does not replay onto the moved base", () => {
  const s = setup(ok);
  const codex = fakeCodex(s);
  const b0 = commitOf(s, treeWith(s, s.env.WORKBENCH_BASE, { "shared.txt": "one\n" }), s.env.WORKBENCH_BASE);
  // Round one adds two files and edits shared.txt; main then edits the same line, so the replay conflicts.
  const round1 = treeWith(s, b0, { "shared.txt": "task\n", "gone.txt": "flagged in round one\n", "café.txt": "v1\n", " lead.txt": "l1\n" });
  const b1 = commitOf(s, treeWith(s, b0, { "shared.txt": "main\n", "main.txt": "from main\n" }), b0);
  // Round two resolves the conflict, deletes gone.txt and edits café.txt.
  const round2 = treeWith(s, b1, { "shared.txt": "task and main\n", "café.txt": "v2\n", " lead.txt": "l2\n" });
  const prev = path.join(s.dir, "task", "previous.json");
  fs.writeFileSync(prev, JSON.stringify({ tree: round1, base: b0, verdict: "pass", summary: "", findings: [] }));
  Object.assign(s.env, { WORKBENCH_PREVIOUS: prev, WORKBENCH_BASE: b1, WORKBENCH_TREE: round2 });
  assert.equal(run(s, "--with", "previous").status, 0);
  const since = codex.call().input.split("Changes since that round").pop().split("</previous>")[0];
  assert.match(since, /^, in the files the task changed only \(the base moved [^\n]*does not replay onto it cleanly\)\. Edits the base made to these files may show here/);
  assert.match(since, /^\+task and main$/m);
  assert.match(since, /^-flagged in round one$/m);
  assert.match(since, /^-v1\n\+v2$/m);
  assert.match(since, /^-l1\n\+l2$/m);
  assert.doesNotMatch(since, /from main|main\.txt/);

  // A base no longer in the repository: no replay and no file list, so the plain diff under a warning.
  fs.writeFileSync(prev, JSON.stringify({ tree: round1, base: "0123456789abcdef0123456789abcdef01234567", verdict: "pass", summary: "", findings: [] }));
  assert.equal(run(s, "--with", "previous").status, 0);
  assert.match(codex.call().input, /could not be cut to the task's own edits, so it also holds what the base gained\. Those edits are not the task's own: never report on them/);
});

test("--with previous on a round that recorded no base gives the plain diff since that round's tree", () => {
  const s = setup(ok);
  const codex = fakeCodex(s);
  const prev = path.join(s.dir, "task", "previous.json");
  fs.writeFileSync(prev, JSON.stringify({ tree: s.env.WORKBENCH_BASE, verdict: "pass", summary: "", findings: [] }));
  s.env.WORKBENCH_PREVIOUS = prev;
  assert.equal(run(s, "--with", "previous").status, 0);
  assert.match(codex.call().input, /Changes since that round \(git diff [0-9a-f]{12} to the checked tree\):[\s\S]*\+a changed[\s\S]*\+brand new/);
});

test("every reviewer is told that a problem wholly outside the change is never a finding", () => {
  const s = setup(ok);
  const codex = fakeCodex(s);
  assert.equal(run(s).status, 0);
  assert.match(codex.call().input, /## Scope\n\nReview this change: what it adds, edits or removes, and what that causes\.[\s\S]*wholly in lines the change does not\ntouch was there before it: it is never a finding[\s\S]*An acceptance item the change does not meet is always in scope/);
});
