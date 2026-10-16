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
   For a feature that spans repositories, give each repository its own desktop-app worktree session that adopts the same `<name>` (see "Pull requests belong to the app"). For local-only work, `--repo <path>` on `adopt` or `start` creates the sibling task in one go (for example `--repo ../app`). Either way, `status`, `check` and `land` take `--repo` to act on every repository.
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
- **pr:** pushes only the task branch, then opens the PR from `.workbench/tasks/<name>/pr.md`, or updates the open PR when `pr.md` changed. It returns `pushed` with the PR's URL. Write `pr.md` before the first land: `# <PR title>` on the first line, then the description, written per the repository's PR-description convention. PRs open ready for review; `--draft true` opens a draft. With `--repo`, no repository is pushed until every one passes its gate, which makes it the concerted push of a feature. A PR opens only in the repository `land` runs in; each sibling's own session runs `land` to open its PR. Merging follows the repository's approval rules; never merge without that approval.

**Review rounds.** After review comments or a CI failure:
1. Fix the code in the worktree.
2. Run `check`, and review again.
3. Run `land --message "<subject>"` again.

If the PR branch gained commits elsewhere (a suggestion committed on the forge, Auto-fix in another session), `land` merges them in and stops at `branch-moved`; run check and review again, then land. To change only the title or description, edit `pr.md` and run `sync` inside the worktree; that pushes no code.

## Pull requests belong to the app

From the push on, the Claude desktop app tracks the PR. It binds every PR a session creates with `gh pr create`, but Auto-fix and address-comments watch only the session's primary PR. Review comments and CI usually take several rounds, so:
1. Open each PR from that repository's own desktop-app worktree session: one PR per session, so that Auto-fix watches each of them and `sync_with_base_branch` works, since the app made that worktree. A session that entered a worktree with `EnterWorktree` gets the PR bar and Auto-fix, but expect `sync_with_base_branch` to refuse it; merge a moved base with `land` or `git merge` there.
2. Then read the PR with the app's PR tools (`get_status`), not by polling `gh`. The app does not see a PR that `land` opened, so bind it right after the first land: call `bind_pr` with the URL `land` returned. It becomes the session's primary PR. Address review comments in that worktree, as review rounds. The workbench records the PR's URL but does not track its state.
3. After the forge merges a PR, run `land --merged <sha>`. It compares the merge against the PR branch's last pushed state, then removes the worktree. If the session was archived first, the app has already removed the worktree, and `status` shows the task as `worktreeGone` until `land --merged` or `abandon` closes it.

`status` lists the tasks. `abandon <name>` removes a clean worktree. A task's evidence (task.json, plan.md, receipt.json, review.md, the logs) and its branch are kept after landing. In your report, separate a pushed branch, an open PR and a merged one.

## Started by Claude Code

The desktop app, `claude -w <name>`, a subagent with `isolation: worktree`, and an isolated background session make their own worktree under `.claude/worktrees/`. The app gives it a random name and branch (`claude/<random>`). The session-start context names that branch and asks for `adopt`. Before editing, and always before the first push:
1. Run `adopt <feature-name> --objective "<the user's request>" --scope <path>` inside the worktree. This registers the task, runs the prepare hooks in place, and renames the branch to `<branchPrefix><feature-name>`. A branch already pushed under its own name keeps it.
2. Continue from step 3 of "Work a task".

Worktree hooks (`WorktreeCreate`, `WorktreeRemove`) are not part of this flow. If your settings still carry them from an earlier version, the app refuses `sync_with_base_branch` in those sessions.

## Hooks

At session start, resume and compaction, and at subagent start, the plugin prints a short context for configured repositories: the mode, the base and the active tasks. It prints nothing in other repositories.
