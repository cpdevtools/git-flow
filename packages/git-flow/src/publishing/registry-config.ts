import { readFile } from 'fs/promises';
import { join } from 'path';
import { parse as parseYaml } from 'yaml';
import { describeRegistryTypes, findRegistryType, getRegistryType } from './registry-types.js';
import type { RegistryConfig, Registry } from './types.js';

/**
 * Load registry configuration from .publish/registries.yml
 */
export async function loadRegistryConfig(workspaceRoot: string): Promise<RegistryConfig> {
  const configPath = join(workspaceRoot, '.publish', 'registries.yml');

  try {
    const content = await readFile(configPath, 'utf-8');
    const config = parseYaml(content) as RegistryConfig;

    validateRegistryConfig(config);

    return config;
  } catch (error) {
    throw new Error(
      `Failed to load registry configuration from ${configPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Validate registry configuration structure.
 *
 * Checks `type` and `auth` here, then hands the entry to its registry type. Run
 * after plugins are loaded, so registry types from plugins are known.
 */
export function validateRegistryConfig(config: RegistryConfig): void {
  if (!config.registries || typeof config.registries !== 'object') {
    throw new Error('Registry config must have "registries" object');
  }

  for (const [name, registry] of Object.entries(config.registries)) {
    if (!registry.type) {
      throw new Error(`Registry "${name}" missing required field: type`);
    }

    if (!registry.auth) {
      throw new Error(`Registry "${name}" missing required field: auth`);
    }

    const registryType = findRegistryType(registry.type);
    if (!registryType) {
      throw new Error(
        `Registry "${name}" has invalid type: ${registry.type}. ` +
          `Registered types: ${describeRegistryTypes() || '(none)'}. ` +
          `A type from a plugin needs that plugin installed in the workspace root or the project.`,
      );
    }
    registryType.validate(name, registry);
  }
}

/**
 * Get registry by name from configuration
 */
export function getRegistry(config: RegistryConfig, name: string): Registry {
  const registry = config.registries[name];

  if (!registry) {
    throw new Error(
      `Registry "${name}" not found in configuration. ` +
        `Available registries: ${Object.keys(config.registries).join(', ')}`,
    );
  }

  return registry;
}

/**
 * GitHub-hosted registries (GitHub Packages npm/NuGet, ghcr). The only
 * destinations a `.build.*` version is allowed to reach — at pack (docker temp
 * tag) and at publish alike, so the two phases agree on the registry set. Each
 * registry type decides for its own entries; a type that does not say is not
 * GitHub-hosted.
 */
export function isGitHubRegistry(registry: Registry): boolean {
  return getRegistryType(registry.type).isGitHubHosted?.(registry) ?? false;
}

/** A `.build.<run>` version: a throwaway build of a release PR, not a release. */
export function isBuildVersion(version: string): boolean {
  return version.includes('.build.');
}

/**
 * Get authentication token for a registry from environment variables
 */
export function getToken(registry: Registry): string {
  const token = process.env[registry.auth];

  if (!token) {
    throw new Error(
      `Authentication token not found for registry. ` +
        `Expected environment variable: ${registry.auth}`,
    );
  }

  return token;
}
