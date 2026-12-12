---
name: release
description: How cpdevtools git-flow takes a branch from commit to published release and live deployment, and how to drive it. Covers mainline and development branches and their release/ branches, version keys and .publish/versions.yml, setting a version with `gitflow version`, the draft release pull request and what merging it does, build suffixes (.build.N), tags, artifacts (npm, nuget, dotnet-lib, ng-lib, docker-image, docker-service, static-site, executable) and registries, the github.actions.* project scripts, deploying with `gitflow deploy`, deploy bundles, slots and methods (compose, swarm, swarm-job, node, gh-pages), the composite actions, and git-flow's own plugins. Use in a repository that has .publish/versions.yml before setting or changing a version, creating a branch, preparing or explaining a release, deploying, adding a project, artifact, registry or environment, or putting a repository on git-flow; and when a release pull request, a pre-release-only branch, a .build.N version, a green run that ran no tests, or a failed publish needs explaining.
---

# cpdevtools git-flow

The documentation is git-flow's own wiki, copied into [references/](references/) from the same
release as the tool. This file says which page answers what. **Read the page before acting**; the
summary below is for finding your way, not for working from.

The root scripts and `.publish/` files of a git-flow workspace are in the `workspace` skill.

## 0. Applies when

The repository has `.publish/versions.yml` (or `.github/versions.yml`). If it has neither, it is not
on git-flow: don't apply any of this, and don't adopt git-flow unless asked
([Adopting git-flow](references/Adopting-git-flow.md) is the checklist when asked).

Before relying on a command, check the installed CLI has it: `pnpm gitflow <command> --help`.

## The model

- A branch name **without** `/` is a mainline branch (`main`, `v1`, `v1.3`) and can publish stable
  versions. A name **with** `/` is a development branch and only ever publishes pre-releases.
- Every branch has a permanent `release/<branch>` branch. Pushing to a branch keeps a **draft**
  pull request from it into `release/<branch>` up to date. **Merging that pull request is what
  builds, packs and publishes.**
- Manifests hold a placeholder (`0.0.0-MAIN`). The real version is in `.publish/versions.yml`,
  which is a normal file in the branch, so each branch has its own.
- Tests run on every push, apart from the release path.
- Publishing does not deploy. A person deploys, with `gitflow deploy`.

## The two commands that are yours

Everything else the CLI has is called by projects and the pipeline ([CLI](references/CLI.md)).

### `gitflow version`: set the version

```bash
pnpm gitflow version                              # prompts for the next version
pnpm gitflow version 2.1.0-beta.23 --key MAIN     # no prompt
```

- The version is one of the **legal next versions** from the current one: finish the pre-release,
  next in the channel, a later channel (alpha → beta → rc, never back), or the next
  patch/minor/major. Given as an argument it is held to the same list; a refusal names the versions
  that can be used. [Versioning](references/Versioning.md) has the rules.
- Without a terminal, give the version and `--key`. Don't pipe keystrokes into the prompt.
- It writes `.publish/versions.yml` and commits (`chore: set MAIN → <version>`); `--no-commit`
  leaves the commit to you.
- If the version in `versions.yml` has already been released, the next release from that branch
  goes out as a build (`2.1.0-main.build.42`, `2.1.0-rc.1.build.42`). Set the next version before
  the release pull request is merged.

**Mistakes to avoid:** editing `.publish/versions.yml` by hand, which skips the legal-next-version
and collision checks; putting a real version in a `package.json` or `.csproj`; taking `main`'s
version into a maintenance branch when merging `main` into it.

### `gitflow deploy`: deploy a release

```bash
pnpm gitflow deploy
pnpm gitflow deploy --target production --package @org/api --version latest --yes
```

Environments are the `deploy-<env>.yml` workflows. `latest` is the highest stable release and is
empty on a development branch; `next` is the highest release of any kind. With `--target`,
`--package`, `--version` and `--yes` nothing is asked. Read [Deployment](references/Deployment.md)
before deploying or changing a bundle.

## Which page answers what

| Question                                                                                                                                              | Page                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Can this branch publish a stable version? What is `release/<branch>`? How is a maintenance line cut?                                                  | [Branch Model](references/Branch-Model.md)                               |
| What version will this build get? Why `.build.N`? What does `gitflow version` offer? Which tags exist?                                                | [Versioning](references/Versioning.md)                                   |
| What runs on a push and on a merge? What is in the release pull request body? Force Rebuild, the vulnerable-packages check, resuming a failed release | [Release Pipeline](references/Release-Pipeline.md)                       |
| What must a project provide? `github.actions.build` / `.test` / `.pack`, the variables scripts receive, `.deploy/<method>/`                           | [Project Structure](references/Project-Structure.md)                     |
| What lives at the repository root? `.publish/`, the workflows, how projects are found                                                                 | [Repository Structure](references/Repository-Structure.md)               |
| Which artifact type, and its fields? Floating tags (`latest`, `next`, channels), `versioning`, `stack`, `service`                                     | [Artifacts](references/Artifacts.md)                                     |
| Where does an artifact publish? `registries.yml`                                                                                                      | [Registries](references/Registries.md)                                   |
| How does a deploy travel? Environments, which ref runs, bundles, slots, template tokens, deploy methods, `gh-pages`, the gateway                      | [Deployment](references/Deployment.md)                                   |
| Every command and flag                                                                                                                                | [CLI](references/CLI.md)                                                 |
| A composite action's or reusable workflow's inputs                                                                                                    | [Actions and Workflows](references/Actions.md)                           |
| Adding an artifact type or deploy method                                                                                                              | [Plugins](references/Plugins.md) (git-flow's plugins, not Claude Code's) |
| What each published package is for                                                                                                                    | [Packages](references/Packages.md)                                       |
| Putting a repository on git-flow                                                                                                                      | [Adopting git-flow](references/Adopting-git-flow.md)                     |
| Something is correct by design but surprising                                                                                                         | [Gotchas](references/Gotchas.md)                                         |

## Mistakes to avoid

Each is explained in [Gotchas](references/Gotchas.md); read it before changing release or deploy
configuration.

- Naming a maintenance branch `v/1.8`. The slash makes it a development branch: every release is a
  pre-release and nothing fails. Name it `v1.8`.
- Tests under a plain `test` script. CI runs `github.actions.test`; a project without it is reported
  as _no-script_ and the run is green.
- Expecting a merge to deploy, or a push to publish. A push updates the draft pull request; the
  merge publishes; `gitflow deploy` deploys.
- Ticking a box on the release pull request and then pushing again. The body is rewritten on every
  push, so the box has to be ticked again.
- A token in `registries.yml`. `auth` is the **name** of the environment variable.
- A `/` in a `docker-image` name, `registries` on a `docker-service`, or `nuget` for a library you
  own (use `dotnet-lib`).
- `{{SERVICE}}` in a deploy file. The tokens are written `@{ SERVICE }`.
- `latest` on a development branch. It has no stable release; use `next`.

## Check it

- The draft release pull request's body lists every project being released and the version each
  gets. Read it before the merge; a missing project has no `release-artifacts.yml`.
- `pnpm exec devutil discover` shows which scripts each project defines.
- After a merge into `release/**`, watch `build-pack-publish`: `gh run list --limit 5`.
