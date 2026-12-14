/**
 * The registry-type registry.
 *
 * A registries.yml entry's `type` names a registry type. Like artifact types,
 * every registry type arrives through a plugin manifest — the built-in npm,
 * nuget and docker types included (see `builtinPlugin` in artifacts/index.ts) —
 * so a plugin can add a destination such as Modrinth or PyPI without git-flow
 * knowing about it.
 *
 * The artifact type still does the publishing: its `publish(artifact, registry)`
 * receives the registry entry and dispatches on `registry.type` itself. A
 * registry type only answers what the publish pipeline asks of every registry:
 * is this entry well-formed, is this version already there, and may a `.build.*`
 * version go there.
 */

import type { Artifact } from '@cpdevtools/ts-dev-utilities/artifacts';
import { ProviderRegistry, type PluginAnchor } from '../artifacts/provider-registry.js';
import type { BaseRegistry, VerificationResult } from './types.js';

export interface RegistryType<R extends BaseRegistry = BaseRegistry> {
  /**
   * Check the type-specific fields of a registries.yml entry, throwing with a
   * message that names the entry. `type` and `auth` are already checked.
   */
  validate(name: string, registry: R): void;
  /**
   * Whether this version of the artifact is already in this registry. Publish
   * asks before publishing (to skip) and after (to verify). `version` is the
   * artifact type's `getVersion`. The whole artifact is passed, not just its
   * name, because a type may keep per-artifact settings on it (a project id).
   */
  isPublished(
    artifact: Artifact,
    version: string,
    registry: R,
    token?: string,
  ): Promise<VerificationResult>;
  /**
   * Whether this registry is hosted by GitHub. Only GitHub-hosted registries
   * receive `.build.*` versions. Absent means false.
   */
  isGitHubHosted?(registry: R): boolean;
}

const registryTypeRegistry = new ProviderRegistry<RegistryType<any>>('registry type');

/**
 * Register a registry type. Called by applyPlugin; like registerArtifactType,
 * `provider` and `anchor` are required so nothing registers anonymously.
 */
export function registerRegistryType(
  type: string,
  handler: RegistryType<any>,
  provider: string,
  anchor: PluginAnchor,
): void {
  registryTypeRegistry.register(type, handler, provider, anchor);
}

/** Every registered registry type with the packages supplying it, for error messages. */
export function describeRegistryTypes(): string {
  return registryTypeRegistry
    .keys()
    .map((type) => `${type} (${registryTypeRegistry.providersOf(type).join(', ')})`)
    .join(', ');
}

/** The handler for a registry type, or undefined when no loaded plugin supplies it. */
export function findRegistryType(type: string): RegistryType | undefined {
  return registryTypeRegistry.resolve(type);
}

/** The handler for a registry type; throws when no loaded plugin supplies it. */
export function getRegistryType(type: string): RegistryType {
  const handler = findRegistryType(type);
  if (!handler) {
    throw new Error(
      `Unknown registry type: '${type}'. Registered types: ${describeRegistryTypes() || '(none)'}`,
    );
  }
  return handler;
}
