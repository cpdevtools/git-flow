/**
 * Type definitions for Phase 3 Publishing
 */

/**
 * Registry configuration (loaded from .publish/registries.yml)
 */
export interface RegistryConfig {
  /** Registry configurations by name */
  registries: Record<string, Registry>;
}

/**
 * Base registry configuration: what every registries.yml entry has.
 *
 * `type` names a registry type: a built-in (`npm`, `nuget`, `docker`) or one a
 * plugin supplies. Each type defines its own further fields (see RegistryType).
 */
export interface BaseRegistry {
  /** Registry type */
  type: string;
  /** Environment variable name for authentication token */
  auth: string;
}

/**
 * NPM registry configuration
 */
export interface NpmRegistry extends BaseRegistry {
  type: 'npm';
  /** Registry URL */
  url: string;
  /** NPM scope (e.g., '@cpdevtools') */
  scope?: string;
}

/**
 * NuGet registry configuration
 */
export interface NugetRegistry extends BaseRegistry {
  type: 'nuget';
  /** Registry URL */
  url: string;
}

/**
 * Docker registry configuration
 */
export interface DockerRegistry extends BaseRegistry {
  type: 'docker';
  /** Registry host */
  registry: string;
  /** Docker namespace/organization */
  namespace?: string;
  /** Username environment variable (optional - defaults to using token only) */
  usernameEnv?: string;
}

/**
 * Any registries.yml entry. Handlers that need their type's fields cast to it
 * (e.g. `registry as NpmRegistry`), since the type may come from a plugin.
 */
export type Registry = BaseRegistry;

/**
 * Options for publishing to NPM
 */
export interface NpmPublishOptions {
  artifactPath: string;
  registry: NpmRegistry;
  token: string;
  /** Package name, for `npm dist-tag add <name>@<version>` */
  packageName: string;
  /** Version being published */
  version: string;
  /** dist-tags this version earns, most important first (see floating-tags.ts) */
  floatingTags: string[];
}

/**
 * Options for publishing to NuGet
 */
export interface NugetPublishOptions {
  artifactPath: string;
  registry: NugetRegistry;
  apiKey: string;
}

/**
 * Options for publishing to Docker
 */
export interface DockerPublishOptions {
  imageName: string;
  /** Registry tag pushed at pack (`temp-<sha7>`); pulled and promoted here. */
  tempTag: string;
  finalTag: string;
  digest: string;
  registry: DockerRegistry;
  username?: string;
  token: string;
  /** Extra tags to push alongside `finalTag` (see floating-tags.ts) */
  floatingTags: string[];
}

/**
 * Result of a verification check
 */
export interface VerificationResult {
  published: boolean;
  version?: string;
  error?: string;
}

/**
 * Project information for publishing
 */
export interface PublishProjectInfo {
  name: string;
  version: string;
  releaseTag: string;
  prerelease: boolean;
  placeholder: string;
  /**
   * GitHub release id recorded in the release PR by build-pack. When present
   * the release is fetched by id; otherwise it is found by scanning the
   * release list (PRs built before ids were recorded).
   */
  releaseId?: number;
}

/**
 * Options for runPublishRelease
 */
export interface PublishReleaseOptions {
  workspaceRoot: string;
  prNumber: number;
  githubToken: string;
  owner: string;
  repo: string;
  sha: string;
  projects: PublishProjectInfo[];
}

/**
 * Result of publishing a single project
 */
export interface ProjectPublishResult {
  project: string;
  success: boolean;
  published: string[];
  verified: string[];
  error?: string;
}

/**
 * Result of runPublishRelease
 */
export interface PublishReleaseResult {
  published: string[];
  verified: string[];
  failed: ProjectPublishResult[];
  /** Markdown body listing published releases (also posted as the PR comment). */
  releaseComment?: string;
}
