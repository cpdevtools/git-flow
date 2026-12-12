<!-- Copied from wiki/Artifacts.md by tools/sync-wiki.ts. Edit the wiki page, then run the sync. -->

# Artifacts

An artifact is one thing a project publishes. A project declares its artifacts in
`release-artifacts.yml`; git-flow dispatches each one to the handler registered for its `type`.

```yaml
artifacts:
  - type: npm
    name: '${PACKAGE_NAME}'
    registries:
      - github-npm
```

The file is declarative — nothing in it is executed as a command. Building is the project's
`github.actions.build` script; artifact handlers package what that build produced.

## Built-in types

| Type                 | Produces                                                   | Publishes to      |
| -------------------- | ---------------------------------------------------------- | ----------------- |
| `npm`                | A `.tgz` from the project directory                        | npm registries    |
| `nuget`              | Copies an existing `.nupkg`                                | NuGet registries  |
| `dotnet-lib`         | Runs `dotnet build` + `dotnet pack` at the release version | NuGet registries  |
| `ng-lib`             | Packs an npm package built outside the project directory   | npm registries    |
| `docker-image`       | Builds, saves and pushes one image                         | Docker registries |
| `docker-service`     | Nothing — the product is the deploy bundle                 | —                 |
| `static-site`        | Zips a built site; deploys to GitHub Pages via `gh-pages`  | —                 |
| `executable`         | Verifies and attaches one built binary, with a checksum    | —                 |
| `release-attachment` | Attaches an arbitrary file to the GitHub Release           | —                 |
| `deploy`             | A deploy bundle zip                                        | —                 |

### `npm`

| Field          | Notes                                                                 |
| -------------- | --------------------------------------------------------------------- |
| `name`         | Package name. Usually `'${PACKAGE_NAME}'`.                            |
| `path`         | Filled in by pack — omit it.                                          |
| `registries`   | Registry IDs from `.publish/registries.yml`.                          |
| `floatingTags` | `false` to publish no dist-tags. See [Floating tags](#floating-tags). |

### `nuget`

Copies a `.nupkg` the build already produced — typically via `GeneratePackageOnBuild`. It does not
pack, and does not control the version, so the package version is whatever the build stamped.

| Field        | Notes                                                   |
| ------------ | ------------------------------------------------------- |
| `name`       | Package id                                              |
| `path`       | Path to the `.nupkg`, relative to the project directory |
| `registries` | Registry IDs                                            |

### `dotnet-lib`

Owns both the pack and the version, so the package version always matches the release. It builds
with `-p:Version` and `-p:PackageVersion` set to the release version, then packs `--no-build`.

| Field           | Notes                                                                          |
| --------------- | ------------------------------------------------------------------------------ |
| `name`          | NuGet package id. Must match the csproj `PackageId`.                           |
| `project`       | csproj path relative to the project directory. Defaults to the only one found. |
| `configuration` | Defaults to `Release`.                                                         |
| `registries`    | Registry IDs                                                                   |

Prefer this over `nuget` for a library you own. Use `nuget` only when something else must control
the packaging.

### `ng-lib`

For an npm package generated _outside_ the project directory — a generated API client, say — and
published from its own build output.

| Field        | Notes                                                      |
| ------------ | ---------------------------------------------------------- |
| `name`       | Package name, as published                                 |
| `directory`  | Where the package lives, relative to the project directory |
| `packDir`    | Subdirectory the build emits. Defaults to `dist`.          |
| `registries` | Registry IDs                                               |

It **verifies rather than builds**. Generating and building the client belongs in the project's
`github.actions.build`. Pack fails if the build output is missing, or if its `package.json` version
does not equal the release version — a stale `dist` left over from a previous release would
otherwise publish successfully and then fail verification.

### `docker-image`

| Field          | Notes                                                                      |
| -------------- | -------------------------------------------------------------------------- |
| `name`         | **The bare repository name** — `my-service`, not `ghcr.io/org/my-service`  |
| `localTag`     | Local tag to push. Defaults to `name:latest`.                              |
| `registries`   | Registry IDs                                                               |
| `deploy`       | Deploy methods to build bundles for                                        |
| `floatingTags` | `false` to push only the version tag. See [Floating tags](#floating-tags). |

> **`name` must not contain a `/`.** Host and namespace come from each registry entry and are
> composed per destination, so one image can publish to several registries. Baking a full path into
> the name pins it to one host, which stops making sense the moment a second registry is added.

The image itself is built by the project's `github.actions.build`, usually stamping
`${PROJECT_VERSION}` as a tag.

A `swarm` bundle can also carry jobs — one-shot services in `.deploy/swarm/jobs/`, such as
database migrations from a second image — that the gateway runs to completion before the service
is deployed. See [Jobs before the deploy](Deployment.md#jobs-before-the-deploy).

A push that fails with a transient registry error (rate limit, 5xx, network) is retried with
backoff. On ghcr, the first push to a package that does not exist yet is refused with `denied` and
creates the package as a side effect, so a `denied` from ghcr is retried once, after a short delay.
A second `denied` fails the push: a token without `packages: write` costs one extra attempt.

### `docker-service`

`docker-image` without the image: for third-party infrastructure — traefik, mysql, grafana — where
the repository's entire product is the deploy bundle. Nothing is packed, uploaded or published.

| Field    | Notes                                                               |
| -------- | ------------------------------------------------------------------- |
| `name`   | Service name. Defaults to the project name.                         |
| `deploy` | Deploy methods, same `compose` / `swarm` handlers as `docker-image` |

Declaring `registries` on this type is an error rather than a no-op, because a silently ignored
`registries` looks exactly like a publish that never happened.

A `docker-service` project has nothing to build, so it needs no `github.actions.build` script —
`github.actions.pack` alone is what makes a project take part in a release, and `build-pack` packs
and uploads it whether or not a build script exists.

### `static-site`

A built static site — an Angular, Vite or Astro app, generated docs, anything whose product is a
directory of files served as-is. The type only needs to know which directory the build emitted;
what produced it is irrelevant.

| Field       | Notes                                                                                 |
| ----------- | ------------------------------------------------------------------------------------- |
| `name`      | Site name — drives the slot, and so the folder it is served from. Defaults to project |
| `directory` | Where the site's project lives, relative to the project directory. Defaults to `.`    |
| `packDir`   | Subdirectory the build emits, relative to `directory`. Defaults to `dist`.            |
| `pagesRoot` | `true` for the one site that owns the Pages root. See [Deployment](Deployment.md).    |
| `deploy`    | `[gh-pages]`                                                                          |

```yaml
artifacts:
  - type: static-site
    name: '@org/portal'
    packDir: dist/portal/browser # what `ng build` emits
    deploy: [gh-pages]
```

Like `ng-lib` it **verifies rather than builds**: `github.actions.build` produces the site, pack
checks that `packDir` exists and holds an `index.html`, zips it onto the release as
`<name>-site.zip`, and hands it to the `gh-pages` deploy method. `packDir` must be the directory
that is served — for an Angular app that is `dist/<project>/browser`, not `dist/<project>`.

Build with the default `<base href="/">`. The deploy rewrites it to wherever the site lands, so
the project never has to know its URL prefix.

Declaring `registries` is an error, as for `docker-service`.

### `executable`

One built binary attached to the release — a PyInstaller one-file, a Go or Rust binary, a .NET
single-file publish, a Deno or Node SEA bundle. The type never knows what produced it.

| Field            | Notes                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------- |
| `name`           | Bare base name, e.g. `heroes-capture`. Defaults to the project name.                  |
| `path`           | The built file, relative to the project directory                                     |
| `platform`       | e.g. `win-x64`; part of the asset name and the asset label                            |
| `version`        | `pe` \| `exec` \| `none` — how pack verifies the build. See below.                    |
| `versionArgs`    | For `exec`. Defaults to `['--version']`.                                              |
| `versionPattern` | For `exec`. Regex; group 1 or the whole match is the version.                         |
| `checksum`       | Attach `<asset>.sha256` in `sha256sum -c` format. Defaults to `true`.                 |
| `versionInName`  | `true` for `name-1.2.3-win-x64.exe`. Off by default — see the note on the asset name. |
| `contentType`    | Defaults to the PE type for `.exe`, otherwise `application/octet-stream`              |

```yaml
artifacts:
  - type: executable
    name: heroes-capture
    path: dist/heroes-capture.exe
    platform: win-x64
```

The asset is published as `<name>-<platform><ext>`, here `heroes-capture-win-x64.exe`, beside
`heroes-capture-win-x64.exe.sha256`. The version is **not** in the name by default: the release tag
already carries it, and a stable name keeps `releases/latest/download/<asset>` working as a permanent
URL. Set `versionInName: true` if a self-describing filename matters more. Several platforms are
several entries.

**Verifying the build.** Like `ng-lib`, the type verifies rather than builds: `github.actions.build`
produces the binary, and pack refuses to ship it unless its version equals the release version.
A `dist` directory survives between runs, so a build that silently failed would otherwise ship
yesterday's binary.

| Mode   | How                                                                                                                                                                   | Default for     |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `pe`   | Parses the Windows version resource and reads its `ProductVersion` string. Never executes the file, so it works on any runner, including for cross-compiled binaries. | `.exe`, `.dll`  |
| `exec` | Runs `<path> <versionArgs>` and matches `versionPattern` against the output. Needs a host that can run the binary.                                                    | everything else |
| `none` | Skips the check and warns on every pack. Must be explicit.                                                                                                            | never           |

`pe` compares the string, not the four-part numeric version, because the numeric form cannot hold a
prerelease (`1.2.3-beta.1`). A leading `v` and `+metadata` (as .NET's `InformationalVersion` adds) are
ignored. The build stamps it from `PROJECT_VERSION`: PyInstaller's version file, .NET's
`<InformationalVersion>`, Go's `goversioninfo`, Rust's `winres` or `embed-resource`.

Declaring `registries` is an error, as for `docker-service`.

### `release-attachment`

| Field         | Notes                                  |
| ------------- | -------------------------------------- |
| `name`        | Display name                           |
| `path`        | Path relative to the project directory |
| `contentType` | e.g. `application/octet-stream`        |

### `deploy`

A standalone deploy bundle, for a project whose only output is deployment instructions. Most
projects get bundles through `deploy:` on another artifact instead.

## Floating tags

Docker images and npm packages are published under their version and under whichever of these
pointers the version earns:

| pointer               | points at                                 |
| --------------------- | ----------------------------------------- |
| `latest`              | the highest **stable** version            |
| `next`                | the highest version, prereleases included |
| `alpha`, `beta`, `rc` | the highest version of that channel       |

A pointer moves only when the version being published _is_ the highest of its class, judged against
every version the project has ever tagged — so a `1.8.5` maintenance patch cut after `2.0.0` leaves
`latest` on `2.0.0`, and an `alpha.0` published after `alpha.1` moves nothing. `next` is never below
`latest`. On npm, a mainline version that earns no pointer is published under the `previous`
dist-tag rather than npm's default `latest`.

Only mainline releases carry pointers: `X.Y.Z` or `X.Y.Z-{alpha|beta|rc}.N`. Development-branch
versions (`2.0.0-feature.auth.beta.0`) and `.build.N` versions never move one; they keep their
first prerelease identifier as an npm dist-tag (`feature`, `dev`) as before.

Docker carries the pointers as image tags, npm as dist-tags. NuGet has no pointer concept and
needs none — its clients resolve the same three from version ordering: the highest stable by
default, the highest prerelease with `--prerelease` (or a floating `*-*`), a channel with `*-alpha*`.

`floatingTags: false` on a `docker-image` or `npm` artifact publishes the version only.

## Deployment keys

Any artifact may carry these. They configure the bundle, not the artifact.

| Key             | Default                   | Meaning                                                                                |
| --------------- | ------------------------- | -------------------------------------------------------------------------------------- |
| `deploy`        | —                         | List of methods to build bundles for, e.g. `[swarm]`                                   |
| `versioning`    | `singleton`               | `singleton` replaces the running instance; `major` runs one instance per major version |
| `stack`         | the package scope         | Shared stack this service deploys into                                                 |
| `service`       | the unscoped package name | Service token used in generated names and storage paths                                |
| `sharedStorage` | —                         | Directories that persist across deployments                                            |
| `seedStorage`   | —                         | Directories populated once, if missing                                                 |

`versioning: major` is refused unless the deploy method declares that it supports parallel majors —
running two majors side by side requires the handler to derive every shared identity (service names,
published ports, volume names) from the deployment slot. See [Deployment](Deployment.md).

## Substitution

`${…}` placeholders in `name` and `path` are replaced at pack time:

| Placeholder              | Value                                              |
| ------------------------ | -------------------------------------------------- |
| `${PACKAGE_NAME}`        | The project's `package.json` name, e.g. `@org/api` |
| `${PACKAGE_VERSION}`     | The resolved release version                       |
| `${PROJECT_NAME}`        | The name with `@` and `/` removed, e.g. `org-api`  |
| `${ARTIFACT_OUTPUT_DIR}` | Directory artifacts are written to                 |

## Choosing a handler when two supply the same type

If an installed plugin and another source both provide the same type name, the artifact names the
one it wants:

```yaml
artifacts:
  - type: helm-chart
    provider: '@org/git-flow-plugin-helm'
```

Precedence, most local first: `provider:` on the artifact, then plugins declared by the project,
then plugins declared at the workspace root, then git-flow's built-ins. A tie within a level is a
hard error naming both packages. See [Plugins](Plugins.md).

## What pack writes

After the handlers run, git-flow writes `<project>.artifact.yml` — the same declarations with the
produced paths, tags and digests filled in — and uploads it to the draft release alongside the
artifacts. `publish-release` reads it back. Its presence is also what marks a project complete, so a
re-run skips it.
