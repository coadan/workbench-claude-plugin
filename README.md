# Workbench for Claude Code

This is the Claude Code version of [workbench-codex-plugin](https://github.com/coadan/workbench-codex-plugin). Use it to iterate on a feature locally, across one or more repositories, before you push it all for review at once. Every task gets:
- a git worktree that Claude Code owns, at `<repo>/.claude/worktrees/<name>`;
- the same branch, `<type>/<name>`, in every repository it spans;
- a plan whose front matter is the task's data (type, objective, scope), applied by `sync`;
- the repository's own checks;
- a review bound to a hash of the exact tree it approves.

Delivery follows the repository's policy: merge locally, push to the base branch, or push a branch for a pull request. Once a branch is pushed, the Claude desktop app owns its PR. It binds the PR to the session, shows its state, and runs Auto-fix on review comments and CI. The plugin needs Node.js 20+ and git, and has no dependencies.

## Install

```bash
claude plugin marketplace add coadan/workbench-claude-plugin
claude plugin install workbench@workbench-local
```

Third-party marketplaces do not update on their own; `claude plugin update workbench@workbench-local` picks up a new version. To work on the plugin, install it from a clone instead, which loads it in place:

```bash
git clone https://github.com/coadan/workbench-claude-plugin.git
cd workbench-claude-plugin
claude plugin marketplace add ./
claude plugin install workbench@workbench-local
```

The plugin carries the skill and the context hooks. It needs no `WorktreeCreate` or `WorktreeRemove` hook: Claude Code makes every worktree itself, and the workbench adopts it. Remove any worktree hooks an earlier version put in your settings. While those hooks are set, the desktop app's `sync_with_base_branch` refuses the session.

Then open a worktree session in the desktop app (or run `claude -w <name>`) in a configured repository, and adopt it as the session's first step. The skill gives Claude the engine's installed path; from a clone, it is the clone's `scripts/workbench.mjs`:

```bash
node /path/to/workbench-claude-plugin/scripts/workbench.mjs adopt search-ranking
```

Write the task's type, objective and scope in the front matter of its `plan.md` (below), then run `sync`.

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
  "links": ["notes"],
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
| `branchPrefix` | Prefix for a task's branch while its plan names no type. Default: `claude/` |
| `integrate` | How a moved base enters a task branch: `merge` (default) or `rebase` |
| `links` | Git-ignored paths, relative to the root, that every new worktree gets as a relative symlink to the same path in the primary checkout, so notes and caches are shared instead of copied. Made on `start` and `adopt`, before the prepare hooks. A missing source becomes an empty directory. A path already in the worktree is never replaced. Each path must be ignored by a pattern without a trailing slash (`notes`, not `notes/`), because git does not match a `dir/` pattern against a symlink; a link git does not ignore fails setup like a prepare hook. Removing a worktree removes its links, never their targets |
| `hooks.prepare` | Commands run in a new worktree. A failure keeps the worktree for diagnosis |
| `hooks.check` | Commands that verify a task. A check that changes files voids verification |

Commands are argument arrays and run without a shell.

A worktree that contains submodules is removed with `git worktree remove --force` once `land` or `abandon` has found it clean, since git refuses to remove such a worktree otherwise. The clean check covers changes inside submodules too.

## The task's data: plan.md front matter

A task's type, objective and scope live in one place, the front matter of `<repo>/.workbench/tasks/<name>/plan.md`. You write the file; `sync` and `land` apply it. No command takes them as flags.

```markdown
---
type: feat
objective: Pick a dev profile, staging or local, for make up
scope:
  - platform/dev
  - Makefile
---
# platform-dev-profiles

## Steps
…
```

- **`type`:** a Conventional Commits type (`feat`, `fix`, `docs`, `chore`, `refactor`, `test`, `ci`, `build`, `perf`, `style`, `revert`). It names the branch: `<type>/<name>`. The type belongs to the feature, not to one PR: a feature's hub PR may be `docs(…)` and its app PR `feat(…)`, but both branches carry the plan's one type, so the branch name is the same in every repository. `sync --repo` refuses plans that name different types.
- **`objective`** and **`scope`:** what the task is for, and the paths it may change. `check` reads the scope from the plan as it stands and lists the files changed outside it.
- **The branch name, in order:** `<type>/<name>` when the plan names a type; else the policy's `branchPrefix` and `<name>`; else `claude/<name>`. `sync` and `land` rename an unpushed branch to match. A pushed branch keeps its name, since its PR is on it, and `sync` says so.
- **`start` and `adopt`** write the front matter with a placeholder objective and scope `.`; the session-start context asks for it to be filled in until it is.

## Commands

| Command | Does |
|---|---|
| `inspect` | Shows the resolved configuration |
| `sync [name]` | Inside a task (or for the task named), applies `plan.md`'s front matter: the task record takes its type, objective and scope, and an unpushed branch is renamed to `<type>/<name>`. Then fetches the base (in direct and pr modes) and reports drift and recent commits. In a `pr`-mode task with an open PR, it also brings the PR's title and description in line with a changed `pr.md`, without pushing |
| `status` | Lists tasks: state, changed files, whether the current tree is verified, and `worktreeGone` for an open task whose worktree Claude Code has removed |
| `start <name> [--base <ref>]` | Creates the worktree `.claude/worktrees/<name>` on branch `<branchPrefix><name>`, writes `plan.md` with its front matter, runs the prepare hooks. An explicit `--base` skips the fetch |
| `adopt [name]` | Run inside the worktree Claude Code put the session in (the desktop app names it `.claude/worktrees/<random>` on `<app prefix>/<random>`). Registers it as task `<name>`, which defaults to the directory name, writes `plan.md` with its front matter and runs the prepare hooks in place. A task an earlier version's hook made under a random name is renamed instead. An unpushed branch becomes `<branchPrefix><name>` (or `<type>/<name>` when the plan already names a type); one pushed under its own name keeps it, so adopt before the first push. A plan still at its template is rewritten |
| `check [name]` | Runs the checks and writes `check.log` and `receipt.json` (tree hash, base, results, files out of scope), plus a `review.md` template |
| `land [name] --message <text> [--draft true]` | Applies `plan.md` as `sync` does. Requires a passing receipt and `review.md` (`Result: pass`) bound to the current tree and base. Then commits (through the repository's hooks), integrates a moved base, and delivers by mode. A commit hook that changes files (a formatter) stops it at `changed-by-hooks`, the commit kept, for check and review again. In `local` mode the primary checkout must have the base branch checked out. In `pr` mode it pushes the branch, then opens the PR from the task's `pr.md` or, when the PR is already open, updates it if `pr.md` changed. Inside Claude Code (`CLAUDECODE=1`) it opens no PR and returns `prAction: printed` with `prCommand`, the `gh pr create` command for the agent to run (see [Sessions and pull requests](#sessions-and-pull-requests)). It records state `pushed`. PRs open ready for review unless `--draft true` is given. Run it again for every later round |
| `land [name] --merged <sha>` | After a PR merges: confirms the merge against the PR branch's last pushed state (comparing patches for a squash or rebase merge), records the PR's URL if no land or sync has yet, and removes the worktree |
| `abandon <name>` | Removes a clean worktree (if it still exists) and keeps the evidence and the branch |

Without a name, a command acts on the task whose worktree contains the current directory.

Task evidence lives under `<repo>/.workbench/tasks/<name>/` (`task.json`, `plan.md`, `receipt.json`, `review.md`, `pr.md`, `pr-body.md` for a printed `gh pr create`, the logs); `task.json` records the worktree's path and the PR's URL. The engine adds `.workbench/` and `.claude/worktrees/` to `.git/info/exclude`. A lock file serialises operations between cooperating agents. Tasks from earlier versions, whose worktree is at `.workbench/tasks/<name>/repo`, keep working as they are.

### One feature across repositories

`--repo <path>` (repeatable) runs a command in each sibling repository as well, under the same task name, so the branch name is the same in each. Each repository applies its own policy, and the output is keyed by repository root.

| Command | Across repositories |
|---|---|
| `start <name> --repo ../app` | Starts `<name>` in each one |
| `adopt <name> --repo ../app` | Adopts the current worktree, then starts `<name>` in each sibling with this plan's type and objective, and scope `.` |
| `sync --repo ../app` | Refuses when the repositories' plans name different types; otherwise applies each repository's own plan |
| `status`, `check`, `abandon` with `--repo` | Run in each one |
| `land --message <text> --repo ../app` | The concerted push: every repository's receipt and review must pass first, so a failing one stops all of them before anything is committed. Then every repository commits and brings in what moved before any of them pushes; one that must be checked again (`base-moved`, `branch-moved`) stops the push for all |

## Pull request descriptions: pr.md

In `pr` mode, `pr.md` beside `plan.md` is the source of the PR's title and description:

```markdown
# feat(search): rank exact title matches first PROJ-29

## The technical spec
…
```

- **First line:** `# <title>`. The rest of the file is the description.
- **First land:** refuses before it commits or pushes anything until `pr.md` has a title and a description, then opens the PR from it; inside Claude Code it prints the `gh pr create` command instead, with the description in `pr-body.md` (`--body-file`).
- **Later lands and `sync`:** update the open PR's title and description only when `pr.md` has changed since the last sync, so an edit made on the forge survives until then.
- **Not in the tree:** `pr.md` lives with the task's evidence, so editing it never voids the receipt.

## Review rounds

A PR usually comes back with review comments, automated or human, and CI failures. Each round goes the same way:
1. Fix the code in the task's worktree. Auto-fix does the same when it is on.
2. Run `check`, then re-record the review in `review.md`.
3. Run `land --message …` again. It commits, pushes and syncs `pr.md`.

If the PR branch has commits the worktree lacks, `land` merges them in first and stops at `branch-moved` with check and review to do again. Such commits come from a reviewer's suggestion committed on the forge, or from fixes pushed from another session.

A change to the description alone needs only an edit to `pr.md` and a `sync`.

A PR branch no one else has pushed to is the task's to rewrite. When the branch's remote tip is still the commit `land` last pushed, `land` pushes with `--force-with-lease` on that commit, so an amended commit or a rebase onto a moved base goes up as it is; git refuses the push if anyone pushes in between. Once someone else has pushed to it, `land` merges their commits in and pushes normally.

## Sessions and pull requests

The desktop app binds every PR that a session creates with `gh pr create` in its own Bash call, in any repository, and turns Auto-fix on only for such a PR. `sync_with_base_branch` accepts only a worktree the app made when the session started (checked 2026-10-16: it accepted an app-made worktree both before and after `adopt` renamed its branch, and it refused worktrees a `WorktreeCreate` hook made, including one a session entered with `EnterWorktree`). A feature's PRs usually need rounds of review comments and CI fixes. So give each repository its own app worktree session:
1. For each repository the feature touches, start a worktree session in the desktop app and run `adopt <feature>` in it, with the same `<feature>` in each. Write the same `type` in each plan's front matter and run `sync`. The branch is then `<type>/<feature>` everywhere.
2. Iterate locally from any of these sessions. Siblings are reached by `--repo`: `check --repo ../app` runs the checks there, and `land --message … --repo …` is the concerted push.
3. Open each repository's PR from its own session. With `--repo`, `land` pushes the siblings but opens a PR only in the repository it runs in, so no session ends up holding a PR it cannot watch. A PR opened inside `land` is bound with `bind_pr`, but the app refuses Auto-fix for it ("only for a PR the app is sure this session opened"). So inside Claude Code the first `land` pushes the branch and returns `prCommand`, a `gh pr create --base … --head … --title … --body-file …` command built from `pr.md`, instead of opening the PR. The agent runs it as its own Bash command, then calls `get_status` and `set_monitor` with `auto_fix: true` and the PR's URL. The app also requires the PR's author to be the account `gh` is signed in with (checked 2026-11-03: a PR opened from the printed command was bound and passed the session check, and Auto-fix was refused only because a second account had authored it). Auto-fix and `sync_with_base_branch` then act on it. Outside Claude Code, `land` opens the PR itself.
4. When a PR merges, archive its session; the app removes the worktree. `status` flags the task as `worktreeGone`, and `land <name> --merged <sha>` (or `abandon <name>`) closes it, keeping the evidence and the branch.

A shortcut for local work: `adopt <feature> --repo ../app` in one session creates sibling worktrees itself. Those worktrees get the PR bar and Auto-fix when a later session enters them with `EnterWorktree` (`path`), but the app did not make them, so expect `sync_with_base_branch` to refuse them; bring a moved base in with `land` (by `integrate`) or `git merge` there.

## Hooks

### Context

`SessionStart` (startup, resume, clear, compact, fork) and `SubagentStart` give the mode, the base and the active tasks: as plain output for `SessionStart`, and as `hookSpecificOutput.additionalContext` (`context --hook SubagentStart`) for `SubagentStart`, which takes context only that way. Inside a task worktree they also give:
- the task's objective, branch and last check;
- its `plan.md`;
- the rule: check, review, then land only when authorised;
- a reminder to fill in the plan's front matter and `sync` while the objective is still the placeholder.

In a linked worktree that is not a task yet, such as a new desktop-app session, they name its branch and ask for `adopt`, then the front matter and `sync`, before editing and before the first push.

Nothing is printed in a repository without a policy.

## Development

This repository uses its own policy (`.workbench.json`, local mode). Run the tests with:

```bash
node --test tests/*.test.mjs
```

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## License

[MIT](LICENSE)
