/**
 * Artifact type handler registry
 *
 * Each artifact type implements six lifecycle methods:
 *   pack          — run by `gitflow pack`; copies/validates output files
 *   packDeploy    — run by `gitflow pack-deploy`; finalises deploy bundles
 *   upload        — run by the build-pack orchestrator; uploads to the draft release
 *   publish       — run by the publish-release orchestrator; publishes to registries
 *   getRegistries — returns registry IDs to publish to (empty = skip publishing)
 *   getVersion    — returns the version string to use (docker uses finalTag)
 */

// Definitions only — registration happens once, at the bottom of this module,
// where the built-in manifest is applied through the same path as any plugin.
import '../platform-shell.js';
import './deploy-methods.js';
export {
  registerDeployMethod,
  getDeployMethod,
  listDeployMethods,
  listDeployMethodProviders,
  type DeployMethodHandler,
  type DeployMethodContext,
} from './deploy-methods.js';

// The plugin contract and the registry that backs precedence.
export {
  BUILTIN_PROVIDER,
  isGitFlowPlugin,
  type GitFlowPlugin,
  type PluginApi,
  type DeployMethodRegistration,
  type RegistryType,
  type BaseRegistry,
  type Registry,
  type VerificationResult,
} from './plugin.js';
export { ProviderConflictError, type PluginAnchor } from './provider-registry.js';
export type {
  DockerServiceArtifact,
  DotnetLibArtifact,
  ExecutableArtifact,
  NgLibArtifact,
  StaticSiteArtifact,
} from './builtin-plugins.js';
export { executableAssetName, normalizeBinaryVersion } from './builtin-plugins.js';
export { parsePeVersion, readPeVersion, PeParseError, type PeVersionInfo } from './pe-version.js';
export {
  loadPlugins,
  findWorkspaceRoot,
  type LoadedPlugin,
  type LoadPluginsOptions,
} from './load-plugins.js';

// Context and handler types moved to types.ts so the plugin contract can
// reference them without importing this module back.
export type {
  PackContext,
  PackDeployContext,
  UploadContext,
  PublishContext,
  ArtifactType,
} from './types.js';

import type {
  Artifact,
  DeployArtifact,
  DockerArtifact,
  NpmArtifact,
  NuGetArtifact,
  ReleaseAttachment,
} from '@cpdevtools/ts-dev-utilities/artifacts';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { $ } from 'zx';
import { uploadArtifact } from '../build-pack/github.js';
import { zipDirectory } from '../build-pack/zip.js';
import {
  publishToNpm,
  publishToNuget,
  publishToDocker,
  getToken,
  getRegistry,
  loadRegistryConfig,
  isBuildVersion,
  isGitHubRegistry,
  dockerLogin,
  dockerLogout,
  dockerPushWithRetry,
  resolveDockerImageBase,
  floatingTagsFor,
  type NpmRegistry,
  type NugetRegistry,
  type DockerRegistry,
} from '../publishing/index.js';
import {
  dockerRegistryType,
  npmRegistryType,
  nugetRegistryType,
} from '../publishing/builtin-registry-types.js';
import type { RegistryType } from '../publishing/registry-types.js';
import { BUILTIN_PROVIDER } from './provider-registry.js';
import { applyPlugin } from './apply-plugin.js';
import { builtinDeployMethods } from './deploy-methods.js';
import type { GitFlowPlugin } from './plugin.js';
import { firstPartyPlugin } from './builtin-plugins.js';
import type { ArtifactType } from './types.js';

// Re-export artifact types so consumers of @cpdevtools/git-flow/artifacts
// don't need a direct dependency on @cpdevtools/ts-dev-utilities
export type {
  Artifact,
  DeployArtifact,
  DockerArtifact,
  NpmArtifact,
  NuGetArtifact,
  ReleaseAttachment,
} from '@cpdevtools/ts-dev-utilities/artifacts';
export type { ProjectArtifactDescriptor } from '@cpdevtools/ts-dev-utilities/artifacts';
export { writeArtifact } from '@cpdevtools/ts-dev-utilities/artifacts';

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

/** Convert a package name to a safe filename component (strips @ and replaces / with -) */
export function safeName(name: string): string {
  return name.replace(/@/g, '').replace(/\//g, '-');
}

// ---------------------------------------------------------------------------
// Type implementations
// ---------------------------------------------------------------------------

const npm: ArtifactType<NpmArtifact> = {
  async pack(artifact, ctx) {
    await mkdir(ctx.artifactOutputDir, { recursive: true });
    await $({ cwd: ctx.projectCwd })`pnpm pack --pack-destination ${ctx.artifactOutputDir}`;
    // Derive name from project name if absent in release-artifacts.yml
    const resolvedName = artifact.name || ctx.projectName;
    if (!artifact.name) (artifact as { name: string }).name = resolvedName;
    const tarballName = `${safeName(resolvedName)}-${ctx.version}.tgz`;
    artifact.path = join(ctx.artifactOutputDir, tarballName);
    console.log(`  ✓ npm: ${tarballName}`);
  },
  async packDeploy() {
    // no-op
  },
  async upload(artifact, ctx) {
    if (!artifact.path) throw new Error(`npm artifact ${artifact.name} missing path`);
    const path = isAbsolute(artifact.path) ? artifact.path : join(ctx.workspaceRoot, artifact.path);
    await uploadArtifact(ctx.githubToken, ctx.owner, ctx.repo, ctx.releaseId, ctx.uploadUrl, path);
  },
  async publish(artifact, registry, ctx) {
    if (!artifact.path) throw new Error(`npm artifact ${artifact.name} missing path`);
    await publishToNpm({
      artifactPath: join(ctx.workspaceRoot, '.artifacts', basename(artifact.path)),
      registry: registry as NpmRegistry,
      token: getToken(registry),
      packageName: artifact.name,
      version: ctx.projectVersion,
      floatingTags: floatingTagsFor(artifact, ctx),
    });
  },
  getRegistries(artifact) {
    return artifact.registries ?? [];
  },
  getVersion(_, projectVersion) {
    return projectVersion;
  },
};

const nuget: ArtifactType<NuGetArtifact> = {
  async pack(artifact, ctx) {
    const nupkgName = `${safeName(artifact.name)}.${ctx.version}.nupkg`;
    const src = join(ctx.projectCwd, nupkgName);
    const dest = join(ctx.artifactOutputDir, nupkgName);
    if (!existsSync(src)) {
      throw new Error(`NuGet package not found: ${src}`);
    }
    await mkdir(ctx.artifactOutputDir, { recursive: true });
    await copyFile(src, dest);
    artifact.path = dest;
    console.log(`  ✓ nuget: ${nupkgName}`);
  },
  async packDeploy() {
    // no-op
  },
  async upload(artifact, ctx) {
    const path = isAbsolute(artifact.path) ? artifact.path : join(ctx.workspaceRoot, artifact.path);
    await uploadArtifact(ctx.githubToken, ctx.owner, ctx.repo, ctx.releaseId, ctx.uploadUrl, path);
  },
  async publish(artifact, registry, ctx) {
    if (!artifact.path) throw new Error(`nuget artifact ${artifact.name} missing path`);
    await publishToNuget({
      artifactPath: join(ctx.workspaceRoot, '.artifacts', basename(artifact.path)),
      registry: registry as NugetRegistry,
      apiKey: getToken(registry),
    });
  },
  getRegistries(artifact) {
    return artifact.registries ?? [];
  },
  getVersion(_, projectVersion) {
    return projectVersion;
  },
};

/**
 * Temporary registry tag for an image built from `sha`. One per commit, so a
 * re-run of the same merge commit re-pushes (idempotently) rather than
 * accumulating tags.
 */
export function dockerTempTag(sha: string): string {
  const short = sha.trim().slice(0, 7);
  if (!/^[0-9a-f]{7}$/i.test(short)) {
    throw new Error(`dockerTempTag: expected a commit sha, got '${sha}'`);
  }
  return `temp-${short.toLowerCase()}`;
}

async function currentSha(cwd: string): Promise<string> {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  return (await $({ cwd })`git rev-parse HEAD`).stdout.trim();
}

/**
 * Docker — push the built image to each destination registry under a temp tag
 * at pack; publish promotes that tag to the release tag by digest.
 *
 * The image is transported between the build-pack and publish jobs through the
 * registry itself, not as a release asset: GitHub caps release assets at 2 GiB,
 * which a devcontainer or SDK-laden service image exceeds, and re-pushing at
 * publish would upload every layer twice. Publish only pulls the temp tag,
 * verifies it, and pushes tags — layers are already there.
 */
const docker: ArtifactType<DockerArtifact> = {
  async pack(artifact, ctx) {
    // The name is the image's BARE repository name — no registry host, no
    // namespace. `registries:` is a list: the same image can publish to ghcr
    // and ACR in one release, so the host/namespace cannot live on the
    // artifact. Each registry entry in .publish/registries.yml carries its own
    // `registry:` + `namespace:`, and resolveDockerImageBase composes
    // `<registry>/<namespace>/<name>` per destination at pack, publish and verify.
    //
    // Default: the unscoped project name. The npm scope is DROPPED, not
    // flattened — the registry namespace already carries the org, so
    // safeName('@cpdevtools/git-flow-deploy-service') would repeat it.
    // Override `name:` when the historical image name differs from the
    // package (e.g. webservice-deploy-gateway vs deploy-gateway-service).
    if (!artifact.name) {
      (artifact as { name: string }).name = safeName(ctx.projectName.replace(/^@[^/]+\//, ''));
    }
    if (artifact.name.includes('/')) {
      throw new Error(
        `docker-image '${artifact.name}': name must be the bare image name, without ` +
          `registry host or namespace.\n` +
          `Those come from the registry entries in .publish/registries.yml ` +
          `(registry: + namespace:), composed per destination — a full path here would ` +
          `pin every registry in 'registries:' to one host.\n` +
          `Use name: ${artifact.name.split('/').pop()}`,
      );
    }
    // localTag is the image as it was built locally (no registry prefix). This
    // one KEEPS the flattened scope (`cpdevtools-git-flow-deploy-service`)
    // because local tags share a flat namespace across the workspace and must
    // match what the project's own `build:docker` script tagged.
    const source = artifact.localTag ?? `${safeName(ctx.projectName)}:latest`;

    // The image config id (.Id) is content-addressed and survives push/pull, so
    // publish can check the temp tag it pulls is exactly this image.
    const digest = (await $`docker inspect --format='{{.Id}}' ${source}`).stdout
      .trim()
      .replace(/^'|'$/g, '');

    const tempTag = dockerTempTag(await currentSha(ctx.projectCwd));
    const registryConfig = await loadRegistryConfig(ctx.workspaceRoot);
    const build = isBuildVersion(ctx.version);

    for (const registryId of artifact.registries ?? []) {
      const registry = getRegistry(registryConfig, registryId);
      if (registry.type !== 'docker') {
        throw new Error(
          `docker-image '${artifact.name}': registry '${registryId}' is type '${registry.type}', ` +
            `expected 'docker'`,
        );
      }
      // Same rule publish applies: a .build.* version never leaves GitHub.
      if (build && !isGitHubRegistry(registry)) {
        console.log(`  ⏭️  ${registryId}: build version, not pushed to non-GitHub registry`);
        continue;
      }
      const dockerRegistry = registry as DockerRegistry;
      const tempImage = `${resolveDockerImageBase(artifact.name, dockerRegistry)}:${tempTag}`;
      await dockerLogin(
        dockerRegistry,
        getToken(registry),
        dockerRegistry.usernameEnv ? process.env[dockerRegistry.usernameEnv] : undefined,
      );
      try {
        await $`docker tag ${source} ${tempImage}`;
        await dockerPushWithRetry(tempImage);
        await $`docker rmi ${tempImage}`.catch(() => {
          // local alias only; the pushed tag is what matters
        });
      } finally {
        await dockerLogout(dockerRegistry);
      }
      console.log(`  ✓ docker: pushed ${source} → ${tempImage}`);
    }

    artifact.tempTag = tempTag;
    artifact.finalTag = ctx.version;
    artifact.digest = digest;
    // No artifact.registry: the destination is a per-registry fact decided at
    // publish, not a property of the image.
    artifact.pushedAt = new Date().toISOString();

    console.log(`  ✓ digest: ${digest}`);
  },
  async packDeploy() {
    // no-op
  },
  async upload() {
    // Nothing to attach: the image travels through the registry (temp tag), and
    // the descriptor the orchestrator uploads carries tempTag + digest.
  },
  async publish(artifact, registry, ctx) {
    if (!artifact.tempTag || !artifact.finalTag || !artifact.digest) {
      throw new Error(
        `docker artifact ${artifact.name} missing required fields (tempTag, finalTag, digest)`,
      );
    }
    const dockerRegistry = registry as DockerRegistry;
    await publishToDocker({
      imageName: artifact.name,
      tempTag: artifact.tempTag,
      finalTag: artifact.finalTag,
      digest: artifact.digest,
      registry: dockerRegistry,
      username: dockerRegistry.usernameEnv ? process.env[dockerRegistry.usernameEnv] : undefined,
      token: getToken(registry),
      floatingTags: floatingTagsFor(artifact, ctx),
    });
  },
  getRegistries(artifact) {
    return artifact.registries ?? [];
  },
  getVersion(artifact, projectVersion) {
    return artifact.finalTag || projectVersion;
  },
};

const releaseAttachment: ArtifactType<ReleaseAttachment> = {
  async pack(artifact) {
    if (!existsSync(artifact.path)) {
      throw new Error(`Release attachment not found: ${artifact.path}`);
    }
    console.log(`  ✓ release-attachment: ${artifact.path}`);
  },
  async packDeploy() {
    // no-op
  },
  async upload(artifact, ctx) {
    const path = isAbsolute(artifact.path) ? artifact.path : join(ctx.workspaceRoot, artifact.path);
    await uploadArtifact(ctx.githubToken, ctx.owner, ctx.repo, ctx.releaseId, ctx.uploadUrl, path);
  },
  async publish(artifact) {
    // Release attachments are already attached to the GitHub release; no external registry
    console.log(
      `  \u2139\ufe0f  ${artifact.name} is a release attachment \u2014 no external publishing needed`,
    );
  },
  getRegistries() {
    return [];
  },
  getVersion(_, projectVersion) {
    return projectVersion;
  },
};

const deploy: ArtifactType<DeployArtifact> = {
  async pack() {
    // Deploy zip is produced by packDeploy; nothing to do at pack time
  },
  async packDeploy(artifact, ctx) {
    const { deployOutputDir } = ctx;
    const deployYmlPath = join(deployOutputDir, 'deploy.yml');

    if (!existsSync(deployOutputDir)) {
      throw new Error(
        `Deploy output dir not found: ${deployOutputDir}\n` +
          `The project's github.actions.pack-deploy script must write files to DEPLOY_OUTPUT_DIR.`,
      );
    }
    if (!existsSync(deployYmlPath)) {
      throw new Error(
        `deploy.yml not found in ${deployOutputDir}.\n` +
          `The project's github.actions.pack-deploy script must write deploy.yml.`,
      );
    }

    const existing = parse(await readFile(deployYmlPath, 'utf-8')) as Record<string, unknown>;
    if (!existing.deployCommand) {
      throw new Error(`deploy.yml is missing required field: deployCommand`);
    }

    // Inject git-flow-managed metadata (overwrites any project-supplied values)
    await writeFile(
      deployYmlPath,
      stringify({
        ...existing,
        name: artifact.name,
        version: ctx.version,
        repo: `https://github.com/${ctx.githubRepository}`,
        releaseId: ctx.releaseId,
      }),
    );

    // Zip the deploy output dir. The on-disk name stays unique per-artifact so
    // parallel projects don't collide in the shared staging dir; the release
    // asset is always published as `deploy.zip` (one deploy bundle per release).
    const zipName = `${safeName(artifact.name)}-deploy.zip`;
    await mkdir(ctx.artifactOutputDir, { recursive: true });
    const zipPath = join(ctx.artifactOutputDir, zipName);
    await zipDirectory(deployOutputDir, zipPath);

    artifact.path = zipPath;
    console.log(`  ✓ deploy: deploy.zip`);
  },
  async upload(artifact, ctx) {
    if (!artifact.path) {
      throw new Error(`Deploy artifact '${artifact.name}' has no path — was packDeploy run?`);
    }
    const path = isAbsolute(artifact.path) ? artifact.path : join(ctx.workspaceRoot, artifact.path);
    await uploadArtifact(
      ctx.githubToken,
      ctx.owner,
      ctx.repo,
      ctx.releaseId,
      ctx.uploadUrl,
      path,
      'deploy.zip',
    );
  },
  async publish() {
    // Deploy zips are consumed from the GitHub release by the deploy service;
    // no external registry publishing needed
  },
  getRegistries() {
    return [];
  },
  getVersion(_, projectVersion) {
    return projectVersion;
  },
};

// ---------------------------------------------------------------------------
// Registry & lookup
// ---------------------------------------------------------------------------

/**
 * Everything git-flow ships with, expressed as a plugin.
 *
 * Not a privileged set seeded behind the registry's back: the built-ins declare
 * themselves the same way an installed package does, reach the registry through
 * the same applyPlugin, and sit at the lowest rung of the same ladder — so
 * anything a repo installs outranks them. It also means the published plugin
 * contract is exercised by first-party code, and cannot quietly rot.
 */
export const builtinPlugin: GitFlowPlugin = {
  name: BUILTIN_PROVIDER,
  artifactTypes: {
    npm: npm as unknown as ArtifactType<Artifact>,
    nuget: nuget as unknown as ArtifactType<Artifact>,
    'docker-image': docker as unknown as ArtifactType<Artifact>,
    'release-attachment': releaseAttachment as unknown as ArtifactType<Artifact>,
    deploy: deploy as unknown as ArtifactType<Artifact>,
    ...(firstPartyPlugin.artifactTypes ?? {}),
  },
  deployMethods: [...builtinDeployMethods, ...(firstPartyPlugin.deployMethods ?? [])],
  registryTypes: {
    npm: npmRegistryType as RegistryType<never>,
    nuget: nugetRegistryType as RegistryType<never>,
    docker: dockerRegistryType as RegistryType<never>,
  },
};

// Registered at module load, before anything can dispatch an artifact.
void applyPlugin(builtinPlugin, BUILTIN_PROVIDER, 'builtin');

// Registry accessors live in registry.ts so applyPlugin can use them without
// importing this module back.
export {
  registerArtifactType,
  getArtifactType,
  listArtifactTypes,
  listArtifactTypeProviders,
  providerOf,
} from './registry.js';
