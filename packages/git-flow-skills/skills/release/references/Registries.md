<!-- Copied from wiki/Registries.md by tools/sync-wiki.ts. Edit the wiki page, then run the sync. -->

# Registries

`.publish/registries.yml` names the places artifacts can be published to. Artifacts refer to them by
ID, never by URL.

```yaml
registries:
  github-npm:
    type: npm
    url: https://npm.pkg.github.com
    auth: GITHUB_TOKEN
    scope: '@cpdevtools'

  ghcr:
    type: docker
    registry: ghcr.io
    namespace: cpdevtools
    auth: GITHUB_TOKEN
```

```yaml
# packages/api/release-artifacts.yml
artifacts:
  - type: npm
    name: '${PACKAGE_NAME}'
    registries:
      - github-npm # ← the ID above
```

The indirection is what lets one artifact publish to several destinations, and lets a destination
change — a new host, a different token — without touching any project.

## Registry types

Three types are built in: `npm`, `nuget` and `docker`. A [plugin](Plugins.md) can add more, for
destinations such as Modrinth or PyPI. A registry type is more than an upload command: it checks its
entries here, and it drives the skip-if-published check and the post-publish verification. An
artifact type from the same plugin does the publishing.

A plugin's types are known once the plugin is installed, the same as its artifact types. An entry
whose `type` no installed plugin supplies fails validation with the list of registered types and the
packages they came from.

### `npm`

| Field   | Required | Notes                                                  |
| ------- | -------- | ------------------------------------------------------ |
| `type`  | yes      | `npm`                                                  |
| `url`   | yes      | Registry URL                                           |
| `auth`  | yes      | **Name of the environment variable** holding the token |
| `scope` | no       | e.g. `@cpdevtools`                                     |

### `nuget`

| Field  | Required | Notes                                         |
| ------ | -------- | --------------------------------------------- |
| `type` | yes      | `nuget`                                       |
| `url`  | yes      | Registry URL                                  |
| `auth` | yes      | Environment variable name holding the API key |

### `docker`

| Field         | Required | Notes                                                                  |
| ------------- | -------- | ---------------------------------------------------------------------- |
| `type`        | yes      | `docker`                                                               |
| `registry`    | yes      | Registry host, e.g. `ghcr.io`                                          |
| `auth`        | yes      | Environment variable name holding the token                            |
| `namespace`   | no       | Organisation or user segment                                           |
| `usernameEnv` | no       | Environment variable holding the username, when the registry needs one |

A `docker-image` artifact's `name` is the bare repository name. The full reference is composed per
destination from that registry's `registry` and `namespace`, so the same image publishes to several
registries without the artifact knowing where they are.

## `auth` holds a variable name, not a token

```yaml
auth: GITHUB_TOKEN # correct — the name of the variable
```

Never a token value. The publisher reads `process.env[registry.auth]` at publish time and fails with
the expected variable name if it is unset. Whatever the workflow puts in the environment is what is
used, so credentials stay in GitHub secrets.

## Validation

The file is validated when it loads, after plugins are loaded. Missing `registries`, a missing `type`
or `auth`, an unknown type, or a type-specific required field being absent all fail immediately with
the registry's name — before anything is published, rather than partway through. git-flow checks
`type` and `auth`; the registry type checks its own fields.

Referring to an unknown registry ID from an artifact fails with the list of IDs that do exist.

## Verification

After publishing, each artifact is looked up at the released version, and the check is chosen by the
**registry** type rather than the artifact type. An artifact type that publishes through an npm or
NuGet registry therefore gets verification without needing to implement anything.

A registry can take a few minutes to show a version it has just accepted (npmjs does for a package's
first version), so a version that is not there yet is looked up again every 30 seconds, for up to 15
minutes, before the publish is called failed.

## `.build.*` versions stay on GitHub

A `.build.*` version (a build of an unmerged release PR) is only published to GitHub-hosted
registries: GitHub Packages and ghcr. Each registry type says whether an entry is GitHub-hosted; a
type that does not say is treated as external, so a plugin's registry never receives a build version
unless its type opts in.
