<!-- Copied from wiki/Home.md by tools/sync-wiki.ts. Edit the wiki page, then run the sync. -->

# git-flow

Release automation for pnpm/TypeScript and .NET monorepos. It takes a branch from commit through
versioned build, published packages and live deployment, driven by GitHub Actions and the `gitflow`
CLI.

The system is **event-driven**. Pushing to a branch keeps a draft release pull request up to date.
**Merging that pull request is what builds, packs and publishes.** Deploying is a separate step that
you start from the CLI. Tests run on every commit, independent of the release line.

## The shape of it

```mermaid
flowchart LR
    push["push to any branch"] --> pr["draft release PR<br/><small>kept current automatically</small>"]
    pr -->|"you merge it"| build["build · pack · publish<br/><small>tags + GitHub Release</small>"]
    build --> rel[("release")]
    rel -.->|"gitflow deploy"| dep["deploy to an environment"]
    push --> test["tests<br/><small>every commit</small>"]
```

## Start here

- **[Branch Model](Branch-Model.md)** — the central rule, and what it buys you. Read this first.
- **[Versioning](Versioning.md)** — version keys, placeholders, and how a version is resolved.
- **[Release Pipeline](Release-Pipeline.md)** — what happens between a push and a published release.
- **[Adopting git-flow](Adopting-git-flow.md)** — the checklist for putting a repository on it.

## How a repository is arranged

- [Repository Structure](Repository-Structure.md) — what lives at the root of a managed repository.
- [Project Structure](Project-Structure.md) — what each project inside it has to provide.
- [Artifacts](Artifacts.md) — declaring what a project produces.
- [Registries](Registries.md) — declaring where those artifacts go.

## Reference

- [Deployment](Deployment.md) — deploy bundles, methods, slots, and the gateway contract.
- [Plugins](Plugins.md) — adding artifact types and deploy methods.
- [CLI](CLI.md) — the `gitflow` commands.
- [Actions and Workflows](Actions.md) — the composite actions and reusable workflows.
- [Packages](Packages.md) — the five packages this repository publishes.
- [Gotchas](Gotchas.md) — behaviour that is correct by design but easy to misread.

## What it assumes

git-flow is opinionated, and the opinions are load-bearing rather than stylistic. In short:

| Opinion                                                         | Consequence                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Every branch has a matching `release/` branch                   | The release line is a branch, so it has history, permissions and a diff         |
| A branch name containing `/` can never publish a stable version | Stability is a property of the branch name, checkable without configuration     |
| Versions live in one file, not in manifests                     | No version churn in `package.json`, and no merge conflicts over version numbers |
| Merging the release PR is the release trigger                   | There is one deliberate human action, and it is reviewable                      |
| Deploying is initiated by a person, not by a merge              | Publishing and deploying are separate decisions                                 |

Each of these is explained where it matters — the first two in [Branch Model](Branch-Model.md), the
third in [Versioning](Versioning.md), the last two in [Release Pipeline](Release-Pipeline.md) and
[Deployment](Deployment.md).
