# Workbench for Claude Code

Use local Workbench delivery. Publish commits or releases only when the user asks.
See [contribution guidance](CONTRIBUTING.md) and [the Workbench skill](skills/workbench/SKILL.md).

- This repository owns the task engine (`scripts/workbench.mjs`), the context hooks,
  the workflow skill and the plugin and marketplace manifests. Product checks belong
  in the repository that uses Workbench.
- Before work, check Git status, run `node scripts/workbench.mjs sync` and read the
  recent commits. Tasks live in `.claude/worktrees/<name>` and land into local `main`.
- The engine has no dependencies and needs Node.js 20+ and Git. Keep it one file.
- Hook and check commands are argument arrays, run without a shell.
- Tests use isolated local repositories and the fake `gh` in `tests/fake-gh.mjs`; local
  mode never touches the network. The registered check runs each `tests/*.test.mjs`
  file by name; add a new test file to `.workbench.json` too.
- Update the skill and the README when the configuration, CLI or delivery contract changes.
- Report the checks and the landed commit.
