# Workbench for Claude Code

This is the Claude Code version of [workbench-codex-plugin](https://github.com/coadan/workbench-codex-plugin). Use it to iterate on a feature locally, across one or more repositories, before you push it all for review at once. Every task gets:
- a git worktree that Claude Code owns, at `<repo>/.claude/worktrees/<name>`;
- the same branch, `<branchPrefix><name>`, in every repository it spans;
- a plan;
- the repository's own checks;
- a review bound to a hash of the exact tree it approves.

Delivery follows the repository's policy: merge locally, push to the base branch, or push a branch for a pull request. Once a branch is pushed, the Claude desktop app owns its PR. It binds the PR to the session, shows its state, and runs Auto-fix on review comments and CI. The plugin needs Node.js 20+ and git, and has no dependencies.

## Install

```bash
claude plugin marketplace add /path/to/workbench-claude-plugin
```

```bash
claude plugin install workbench@workbench-local
```

The plugin carries the skill and the context hooks. It needs no `WorktreeCreate` or `WorktreeRemove` hook: Claude Code makes every worktree itself, and the workbench adopts it. Remove any worktree hooks an earlier version put in your settings. While those hooks are set, the desktop app's `sync_with_base_branch` refuses the session.

Then open a worktree session in the desktop app (or run `claude -w <name>`) in a configured repository, and adopt it as the session's first step:

```bash
node /path/to/workbench-claude-plugin/scripts/workbench.mjs adopt fix-search --objective "<outcome>" --scope src/search
```

Or run the engine directly:

```bash
node /path/to/workbench-claude-plugin/scripts/workbench.mjs --help
```

## Configure a repository

Put one of these files in the repository:
- `.workbench.json` at the root, to share the policy with everyone;
- `.git/workbench.json`, for this clone only (never committed). The engine reads it only when `.workbench.json` is absent.

```json
{
  "mode": "pr",
  "branch": "main",
  "remote": "origin",
  "branchPrefix": "docs/",
  "integrate": "merge",
  "hooks": {
    "prepare": [{ "name": "deps", "command": ["npm", "ci"] }],
    "check": [{ "name": "test", "command": ["npm", "test"] }]
  }
}
```

| Key | Meaning |
|---|---|
| `mode` | Required: `local`, `direct` or `pr`. A remote existing does not select PR mode |
| `branch`, `remote` | The base branch and its remote. Defaults: `main`, `origin` |
| `branchPrefix` | Prefix for task branches. Default: `wb/` |
| `integrate` | How a moved base enters a task branch: `merge` (default) or `rebase` |
| `hooks.prepare` | Commands run in a new worktree. A failure keeps the worktree for diagnosis |
| `hooks.check` | Commands that verify a task. A check that changes files voids verification |

Commands are argument arrays and run without a shell.

## Commands

| Command | Does |
|---|---|
| `inspect` | Shows the resolved configuration |
| `sync` | Fetches the base (in direct and pr modes) and reports drift and recent commits. Inside a `pr`-mode task with an open PR, it also brings the PR's title and description in line with a changed `pr.md`, without pushing |
| `status` | Lists tasks: state, changed files, whether the current tree is verified, and `worktreeGone` for an open task whose worktree Claude Code has removed |
| `start <name> --objective <text> --scope <path>… [--base <ref>]` | Creates branch `<branchPrefix><name>` and the worktree `.claude/worktrees/<name>`, writes `plan.md`, runs the prepare hooks. An explicit `--base` skips the fetch |
| `adopt [name] [--objective <text>] [--scope <path>…]` | Run inside the worktree Claude Code put the session in (the desktop app names it `.claude/worktrees/<random>` on `claude/<random>`). Registers it as task `<name>`, which defaults to the directory name, and runs the prepare hooks in place. A task an earlier version's hook made under a random name is renamed instead. An unpushed branch becomes `<branchPrefix><name>`; one pushed under its own name keeps it, so adopt before the first push. A plan still at its template is rewritten |
| `check [name]` | Runs the checks and writes `check.log` and `receipt.json` (tree hash, base, results, files out of scope), plus a `review.md` template |
| `land [name] --message <text> [--draft true]` | Requires a passing receipt and `review.md` (`Result: pass`) bound to the current tree and base. Then commits (through the repository's hooks), integrates a moved base, and delivers by mode. In `pr` mode it pushes the branch, then opens the PR from the task's `pr.md` or, when the PR is already open, updates it if `pr.md` changed. It records state `pushed`. PRs open ready for review unless `--draft true` is given. Run it again for every later round |
| `land [name] --merged <sha>` | After a PR merges: confirms the merge against the PR branch's last pushed state (comparing patches for a squash or rebase merge) and removes the worktree |
| `abandon <name>` | Removes a clean worktree (if it still exists) and keeps the evidence and the branch |

Without a name, a command acts on the task whose worktree contains the current directory.

Task evidence lives under `<repo>/.workbench/tasks/<name>/` (`task.json`, `plan.md`, `receipt.json`, `review.md`, `pr.md`, the logs); `task.json` records the worktree's path and the PR's URL. The engine adds `.workbench/` and `.claude/worktrees/` to `.git/info/exclude`. A lock file serialises operations between cooperating agents. Tasks from earlier versions, whose worktree is at `.workbench/tasks/<name>/repo`, keep working as they are.

### One feature across repositories

`--repo <path>` (repeatable) runs a command in each sibling repository as well, under the same task name, so the branch name is the same in each. Each repository applies its own policy, and the output is keyed by repository root.

| Command | Across repositories |
|---|---|
| `start <name> … --repo ../app` | Starts `<name>` in each one. Siblings get the same objective, with scope `.` |
| `adopt <name> … --repo ../app` | Adopts the current worktree, then starts `<name>` in each sibling |
| `status`, `sync`, `check`, `abandon` with `--repo` | Run in each one |
| `land --message <text> --repo ../app` | The concerted push: every repository's receipt and review must pass first, so a failing one stops all of them before anything is committed or pushed |

## Pull request descriptions: pr.md

In `pr` mode, `pr.md` beside `plan.md` is the source of the PR's title and description:

```markdown
# feat(search): rank exact title matches first PROJ-29

## The technical spec
…
```

- **First line:** `# <title>`. The rest of the file is the description.
- **First land:** refuses before it commits or pushes anything until `pr.md` has a title and a description, then opens the PR from it.
- **Later lands and `sync`:** update the open PR's title and description only when `pr.md` has changed since the last sync, so an edit made on the forge survives until then.
- **Not in the tree:** `pr.md` lives with the task's evidence, so editing it never voids the receipt.

## Review rounds

A PR usually comes back with review comments, automated or human, and CI failures. Each round goes the same way:
1. Fix the code in the task's worktree. Auto-fix does the same when it is on.
2. Run `check`, then re-record the review in `review.md`.
3. Run `land --message …` again. It commits, pushes and syncs `pr.md`.

If the PR branch has commits the worktree lacks, `land` merges them in first and stops at `branch-moved` with check and review to do again. Such commits come from a reviewer's suggestion committed on the forge, or from fixes pushed from another session.

A change to the description alone needs only an edit to `pr.md` and a `sync`.

## Sessions and pull requests

The desktop app binds every PR that a session creates with `gh pr create`, in any repository, but Auto-fix and address-comments watch only the session's primary PR. `sync_with_base_branch` accepts only a worktree the app made when the session started (checked 2026-10-16: it accepted an app-made worktree both before and after `adopt` renamed its branch, and it refused worktrees a `WorktreeCreate` hook made, including one a session entered with `EnterWorktree`). A feature's PRs usually need rounds of review comments and CI fixes. So give each repository its own app worktree session:
1. For each repository the feature touches, start a worktree session in the desktop app and run `adopt <feature> --objective … --scope …` in it, with the same `<feature>` in each. The branch is then `<branchPrefix><feature>` everywhere.
2. Iterate locally from any of these sessions. Siblings are reached by `--repo`: `check --repo ../app` runs the checks there, and `land --message … --repo …` is the concerted push.
3. Open each repository's PR from its own session: `land` there opens it from that repository's `pr.md`. With `--repo`, `land` pushes the siblings but opens a PR only in the repository it runs in, so no session ends up holding a PR it cannot watch. The app picks up only a `gh pr create` typed in the session itself, not one run inside `land`. So after the first `land`, bind the PR in that session with the app's `bind_pr` and the URL `land` printed (checked 2026-10-16). It then becomes the session's primary PR, and Auto-fix and `sync_with_base_branch` act on it.
4. When a PR merges, archive its session; the app removes the worktree. `status` flags the task as `worktreeGone`, and `land <name> --merged <sha>` (or `abandon <name>`) closes it, keeping the evidence and the branch.

A shortcut for local work: `adopt <feature> --repo ../app` in one session creates sibling worktrees itself. Those worktrees get the PR bar and Auto-fix when a later session enters them with `EnterWorktree` (`path`), but the app did not make them, so expect `sync_with_base_branch` to refuse them; bring a moved base in with `land` (by `integrate`) or `git merge` there.

## Hooks

### Context

`SessionStart` (startup, resume, clear, compact, fork) and `SubagentStart` print the mode, the base and the active tasks. Inside a task worktree they also give:
- the task's objective, branch and last check;
- its `plan.md`;
- the rule: check, review, then land only when authorised;
- a reminder to `adopt` while the objective is still the placeholder.

In a linked worktree that is not a task yet, such as a new desktop-app session, they name its branch and ask for `adopt` before editing and before the first push.

Nothing is printed in a repository without a policy.

## Development

This repository uses its own policy (`.workbench.json`, local mode). Run the tests with:

```bash
node --test tests/
```

## License

MIT
