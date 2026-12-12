---
name: workspace
description: What the root of a cpdevtools git-flow pnpm workspace gives you and which tool owns each part. Covers the root scripts (pnpm build, test, typecheck, lint, format, check, fix, clean, reset, gitflow), which of them discard work, the files under .publish/ (versions.yml, registries.yml, deps.yml, dev-local.yml) and the tool that reads each, the postinstall dev-link step, and the husky pre-commit hook. Use in a repository that has .publish/versions.yml before running a root script you have not read, before committing, when `pnpm check` fails, when the pre-commit hook fails or stages more than expected, or when deciding which file a version, registry, dependency pin or local checkout belongs in.
---

# A git-flow workspace

A repository on git-flow is a pnpm workspace wired from the git-flow template
(<https://github.com/cpdevtools/git-flow-template>). Three tools meet at its root: git-flow (releases),
`devutil` from ts-dev-utilities (running scripts, dependency pins, local checkouts) and syncpack
(manifest consistency). This skill says which is which. How releases work is the `release` skill.

`devutil` has its own skills, in the `cpdevtools-devutil` plugin this one depends on. Use them for
anything past the summary here: `cpdevtools-devutil:run` (root scripts and what a green run means),
`cpdevtools-devutil:dep-versions` (`deps.yml`) and `cpdevtools-devutil:dev-link` (`dev-local.yml`).

## 0. Applies when

The repository has `.publish/versions.yml`. **The root `package.json` is the truth**: repositories
add and drop scripts, so read its `scripts` and `wireit` blocks before running one. What follows is
what the template ships.

## Who owns each `.publish/` file

| File             | Read by                              | Change it with                                                                              |
| ---------------- | ------------------------------------ | ------------------------------------------------------------------------------------------- |
| `versions.yml`   | git-flow                             | `pnpm gitflow version`, never by hand (the `release` skill)                                 |
| `registries.yml` | git-flow                             | an editor; `auth` is the name of an environment variable, never a token                     |
| `deps.yml`       | `devutil dep-versions`, not git-flow | an editor, then `pnpm fix` (the `cpdevtools-devutil:dep-versions` skill)                    |
| `dev-local.yml`  | `devutil dev-link`, not git-flow     | an editor, then `pnpm exec devutil dev-link link` (the `cpdevtools-devutil:dev-link` skill) |

## Root scripts

| Script                                    | What it runs                                                                                | Changes or discards                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `pnpm build`, `test`, `typecheck`, `lint` | `devutil run <script>`: the script in every project that has it, in dependency order        | nothing                                                             |
| `pnpm format`                             | syncpack format, prettier, then each project's own `format`                                 | rewrites files                                                      |
| `pnpm check`                              | `devutil dep-versions check .publish/deps.yml` and `syncpack list-mismatches`               | nothing; fails on drift                                             |
| `pnpm fix`                                | applies `deps.yml`, fixes syncpack mismatches, formats, and **deletes every local git tag** | rewrites files; local tags (they come back with `git fetch --tags`) |
| `pnpm clean`                              | `git clean -dfX`, then `pnpm install`                                                       | every ignored file: `node_modules`, build output, local env files   |
| `pnpm reset`                              | `git reset --hard`, then `pnpm install`                                                     | **all uncommitted changes**                                         |
| `pnpm gitflow`                            | the git-flow CLI                                                                            | see the `release` skill                                             |

`pnpm install` also runs `devutil dev-link auto` (postinstall): where `DEV_LOCAL=true` and the run
is not CI, it re-points the packages mapped in `.publish/dev-local.yml` at local checkouts.

**Mistakes to avoid:**

- `pnpm reset` or `pnpm clean` to "get a clean state" while there is uncommitted or ignored work.
  Say what would be lost and get a go first.
- Telling someone to run `pnpm --filter <project> <script>` when a root script exists.
- Reading a green `pnpm test` as "the tests ran". A project without the script is skipped; check
  with `pnpm exec devutil discover`.
- Fixing a `pnpm check` failure by editing one `package.json`. The pin is in `.publish/deps.yml`;
  change it there and run `pnpm fix`.

## The pre-commit hook

`.husky/pre-commit` always holds one guard: it fails the commit if an absolute `file:` path is in
the lockfile or a manifest, which means a local checkout path leaked in. A repository may add steps
after it; generated .NET and service repositories format each project and end with `git add -u`.

- **Never bypass it**: no `--no-verify`, no `HUSKY=0`. If it fails, fix the cause (a leaked path is
  fixed with a plain `pnpm install`, or by correcting the manifest).
- Where the hook ends with `git add -u`, a commit takes **every modified tracked file**, not only
  what was staged. Look at `git status` first, and don't commit while unrelated edits are modified.
- After committing, check `git show --stat HEAD` holds what was meant.

## Check it

`pnpm check`, then the root `typecheck`, `lint` and `test`.
