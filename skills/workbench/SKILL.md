---
name: workbench
description: Plan, implement, verify, review and deliver a scoped change in its own git worktree with the Workbench engine. Use when starting a task in a repository that has a .workbench.json or .git/workbench.json, when splitting work into separate branches or PRs, or when landing, pushing or closing a Workbench task.
---

# Workbench

The engine is `${CLAUDE_PLUGIN_ROOT}/scripts/workbench.mjs` (Node 20+ and git). Run it with `node <path> <command>` from the primary checkout or from inside a task worktree. It prints JSON.

## Adopt the repository's policy

Run `inspect`. The configuration is `.workbench.json` at the repository root (shared, committed). If that file is absent, the engine reads `.git/workbench.json` (this clone only, never committed). The configuration fixes three things:

- **`mode`:**
  - `local` merges into the local base branch.
  - `direct` pushes to the remote base branch.
  - `pr` pushes the task branch for review.

  A remote existing does not by itself mean PR mode. If the policy is not stated, ask.
- **`hooks.prepare`:** commands run in a new worktree.
- **`hooks.check`:** commands that verify it.

Commands are argument arrays, run without a shell. Add `branchPrefix`, `branch`, `remote` and `integrate` (`merge` or `rebase`) as the repository requires; a repository that forbids rebase uses `merge`.

## Work a task

1. **Sync and read.** Run `sync` and read the recent commits it returns, before planning. Repeat after compaction and before delegating.
2. **Start.** In a session Claude Code already put in a worktree (`.claude/worktrees/<name>`), run `adopt <name> --objective "<outcome>" --scope <path>` there. Otherwise run `start <name> --objective "<outcome>" --scope <path>` from the primary checkout. Repeat `--scope` for each path. Pick `<name>` for the feature, not the session: it becomes branch `<branchPrefix><name>` in every repository. Work only in the task's worktree; never edit the primary checkout for a task. Fill the plan's Steps and Acceptance in `.workbench/tasks/<name>/plan.md` before editing.
   For a feature that spans repositories, add `--repo <path>` for each sibling (for example `--repo ../app`). The same task and branch then exist in each one, and `status`, `check` and `land` take the same `--repo` flags.
3. **Implement within scope.** The receipt lists files changed outside scope.
4. **Check.** Run `check`. It runs every registered check, writes `check.log` and `receipt.json`, and binds the receipt to a hash of the whole tree. A check that changes files voids verification.
5. **Review.** Read the full diff (`git -C <worktree> diff <baseSha>` plus untracked files). Then edit `review.md`: keep its `Tree:` and `Base:` lines, set `Result: pass` only when the acceptance items are proved, and record the findings, resolutions and limitations. Any later change to the tree requires `check` and review again.

## Deliver

Run `land --message "<conventional commit subject>"` only when the user or the repository policy authorises that commit and push. The engine refuses to land unless:
- the receipt passed;
- the receipt and `review.md` are bound to the current tree and base;
- `review.md` says `Result: pass`.

It commits through the repository's hooks and never bypasses them. If the base has moved, it integrates the base and asks for check and review again.

- **local:** fast-forwards the base branch in the primary checkout, then removes the worktree.
- **direct:** pushes to the remote base, then removes the worktree.
- **pr:** pushes only the task branch and returns `pushed`. With `--repo`, it pushes no repository until every one passes its gate: that is the concerted push of a feature. Merging follows the repository's approval rules; never merge without that approval.

## Pull requests belong to the app

From the push on, the Claude desktop app tracks the PR. It binds every PR a session creates with `gh pr create`, but Auto-fix and address-comments watch only the session's primary PR. Review comments and CI usually take several rounds, so:
1. Open each PR from a session working in that repository's task worktree: one PR per session, so that Auto-fix watches each of them. A session that started elsewhere enters the worktree with `EnterWorktree` (`path: <repo>/.claude/worktrees/<name>`); the PR bar and Auto-fix then work. `sync_with_base_branch` refuses any worktree the hook made, so merge a moved base with `land` or `git merge`.
2. Then read the PR with the app's PR tools (`get_status`), not by polling `gh`. Address review comments in that worktree; Auto-fix pushes there too. The workbench does not track PR state.
3. After the forge merges a PR, either archive its session (the `WorktreeRemove` hook closes the task) or run `land --merged <sha>`, which compares the merge against the PR branch's last pushed state before it removes the worktree.

`status` lists the tasks. `abandon <name>` removes a clean worktree. A task's evidence (task.json, plan.md, receipt.json, review.md, the logs) and its branch are kept after landing. In your report, separate a pushed branch, an open PR and a merged one.

## Started by Claude Code

A desktop-app worktree session, `claude -w <name>`, a subagent with `isolation: worktree`, and an isolated background session all start or resume Workbench task `<name>` through the `WorktreeCreate` hook. Its worktree is at `.claude/worktrees/<name>`, which the app treats as its own. The app picks a random name, so the session-start context asks you to adopt. In that case:
1. Run `adopt <feature-name> --objective "<the user's request>" --scope <path>` inside the worktree. This renames the task and its unpushed branch, and rewrites the untouched plan.
2. Add `--repo <path>` for each sibling repository the feature needs.
3. Continue from step 3 of "Work a task".

`WorktreeRemove` keeps the task's evidence and branch, refuses while the worktree has uncommitted work, and closes a pushed task (`closed`) or abandons an unpushed one.

## Hooks

At session start, resume and compaction, and at subagent start, the plugin prints a short context for configured repositories: the mode, the base and the active tasks. It prints nothing in other repositories.
