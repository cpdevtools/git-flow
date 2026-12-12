<!-- Copied from wiki/Packages.md by tools/sync-wiki.ts. Edit the wiki page, then run the sync. -->

# Packages

Five packages, published to GitHub Packages under the `@cpdevtools` scope. They divide along where
the code runs: two in CI, three on a deploy host. A sixth project, the skills for Claude Code, is
not published as a package — see [below](#skills-for-claude-code).

```
git-flow/
├── packages/
│   ├── git-flow/                 core library — runs in CI
│   ├── git-flow-cli/             the gitflow CLI — runs in CI and on your machine
│   ├── git-flow-deploy/          deploy core — runs on the target host
│   ├── git-flow-deploy-cli/      deploy-gateway CLI — runs on the target host
│   ├── git-flow-deploy-service/  reference gateway — runs on the target host
│   └── git-flow-skills/          skills for Claude Code — these pages, as a plugin
├── actions/                      nine composite actions
├── .github/workflows/            this repository's own workflows, plus reusable ones
└── wiki/                         these pages
```

## `@cpdevtools/git-flow`

The core library: version resolution, branch classification, build/pack orchestration, publishing,
and the artifact and deploy-method registries. The composite actions are thin layers over it.

| Entry point    | Contents                                                                            |
| -------------- | ----------------------------------------------------------------------------------- |
| `.`            | Everything below, re-exported                                                       |
| `./artifacts`  | Artifact types, the plugin contract, deploy-method registry — what a plugin imports |
| `./publishing` | Registry configuration and publishers                                               |

A [plugin](Plugins.md) should import from `./artifacts` using `import type` only.

## `@cpdevtools/git-flow-cli`

The `gitflow` binary — `version`, `deploy`, `pack`, `pack-deploy`, `apply-version`. Built on oclif.
See [CLI](CLI.md).

Install it in any repository git-flow manages: projects call `gitflow pack` from their
`github.actions.pack` script, and you call `gitflow version` and `gitflow deploy`.

## `@cpdevtools/git-flow-deploy`

Framework-free deploy core, for the receiving end: manifest parsing and validation, HMAC signing and
verification, bundle fetch, shared storage preparation, deployment slots, swarm rollout monitoring,
and repository authorisation rules.

No HTTP framework and no process supervision — it is the logic a gateway needs, so a gateway can be
built with whatever stack suits the host.

## `@cpdevtools/git-flow-deploy-cli`

The `deploy-gateway` CLI, installed on the deploy host. Wraps the core for use from a shell or a
service:

| Area          | Commands                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------- |
| Deploying     | `deploy`, `run`, `fetch`                                                                 |
| Signing       | `hmac sign`, `hmac verify`                                                               |
| Authorisation | `repos list`, `repos check`, `repos allow add/remove/list`, `repos deny add/remove/list` |
| Swarm         | `swarm status`                                                                           |

## `@cpdevtools/git-flow-deploy-service`

A reference deploy gateway built on the core, published as an npm package and a Docker image. It
implements the HMAC-verified `POST /deploy` endpoint, log streaming, deployment state and the
self-update supervisor.

**It is a reference implementation.** It shows what a gateway must do and is a working starting
point, but a production deployment may equally wrap the CLI or implement the endpoint itself.

> **`SupervisorPlan` is additive-only and optional-only.** During a self-update the _outgoing_
> release's supervisor executes the plan written by the _incoming_ one. A newly required field
> therefore breaks upgrades from every existing version — new fields must always be optional.

## Skills for Claude Code

`packages/git-flow-skills` is a [Claude Code](https://claude.com/claude-code) plugin,
`cpdevtools-gitflow`, with two skills:

| Skill       | What it is                                                                                |
| ----------- | ----------------------------------------------------------------------------------------- |
| `release`   | A short index over these wiki pages: which page answers which question                    |
| `workspace` | The root scripts and `.publish/` files of a git-flow workspace, and which tool owns which |

The `release` skill does not restate the wiki. It carries a copy of every page under
`skills/release/references/`, written by `pnpm sync.skills`, so the skill and the tool are documented
from one place and released together.

- **After editing a wiki page, run `pnpm sync.skills`** and commit the result. The project's test
  compares the copies with `wiki/` and fails when they differ.
- The plugin is installed from the project folder on `release/main`, so what Claude reads is the
  documentation of the last release, not of work in progress.
- `plugin.json` carries no `version` on purpose: a plugin with a fixed version is only updated when
  that number changes, and without one every release is picked up.
- The plugin depends on `cpdevtools-devutil`, the skills project of
  [ts-dev-utilities](https://github.com/cpdevtools/ts-dev-utilities). `devutil run`, `dep-versions`
  and `dev-link` are documented there, and the `workspace` skill only points at them. Installing
  this plugin installs that one, from the same marketplace.

It is listed in the `cpdevtools` plugin marketplace
([cpdevtools/ai-skills](https://github.com/cpdevtools/ai-skills)):

```json
{
  "name": "cpdevtools-gitflow",
  "source": {
    "source": "git-subdir",
    "url": "https://github.com/cpdevtools/git-flow.git",
    "path": "packages/git-flow-skills",
    "ref": "release/main"
  }
}
```

## How the pieces relate

```mermaid
flowchart TD
    subgraph ci["in CI"]
        acts["composite actions"] --> core["@cpdevtools/git-flow"]
        cli["@cpdevtools/git-flow-cli"] --> core
        core --> tdu["@cpdevtools/ts-dev-utilities<br/><small>parallel runner, project graph, artifact types</small>"]
    end

    subgraph host["on the deploy host"]
        svc["@cpdevtools/git-flow-deploy-service<br/><small>reference gateway</small>"] --> dep["@cpdevtools/git-flow-deploy"]
        dcli["@cpdevtools/git-flow-deploy-cli"] --> dep
    end

    core -.->|"deploy-&lt;method&gt;.zip<br/>HMAC-signed request"| dep
```

The two halves share only a contract — the bundle format and the signed request — not a runtime.

## Relationship to ts-dev-utilities

git-flow builds on
[`@cpdevtools/ts-dev-utilities`](https://github.com/cpdevtools/ts-dev-utilities/wiki) for the
parallel script runner, project discovery and the artifact descriptor types. That library is
deliberately generic: it knows about projects, scripts and dependency graphs, and nothing about
releases, tags or GitHub. Everything release-shaped lives here.

The two repositories are released together, so each excludes the other from pnpm's
minimum-release-age check.

## Developing this repository

```bash
pnpm install
pnpm build
pnpm test
pnpm lint
pnpm format
```

Set `DEV_LOCAL=true` to resolve `@cpdevtools/ts-dev-utilities` and `@cpdevtools/git-flow` from
sibling checkouts instead of the registry.
