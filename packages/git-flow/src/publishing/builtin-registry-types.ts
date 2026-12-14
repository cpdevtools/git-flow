/**
 * The npm, nuget and docker registry types.
 *
 * Declared on git-flow's built-in plugin manifest (artifacts/index.ts) and
 * registered through applyPlugin, the same path a plugin's registry types take.
 */

import type { RegistryType } from './registry-types.js';
import type { DockerRegistry, NpmRegistry, NugetRegistry } from './types.js';
import { isDockerPublished, isNpmPublished, isNugetPublished } from './verification.js';

export const npmRegistryType: RegistryType<NpmRegistry> = {
  validate(name, registry) {
    if (!registry.url) throw new Error(`NPM registry "${name}" missing required field: url`);
  },
  isPublished: isNpmPublished,
  isGitHubHosted: (registry) => registry.url.includes('npm.pkg.github.com'),
};

export const nugetRegistryType: RegistryType<NugetRegistry> = {
  validate(name, registry) {
    if (!registry.url) throw new Error(`NuGet registry "${name}" missing required field: url`);
  },
  isPublished: isNugetPublished,
  isGitHubHosted: (registry) => registry.url.includes('nuget.pkg.github.com'),
};

export const dockerRegistryType: RegistryType<DockerRegistry> = {
  validate(name, registry) {
    if (!registry.registry) {
      throw new Error(`Docker registry "${name}" missing required field: registry`);
    }
  },
  isPublished: isDockerPublished,
  isGitHubHosted: (registry) =>
    registry.registry.includes('ghcr.io') || registry.registry.includes('docker.pkg.github.com'),
};
