import { describe, expect, it, vi } from 'vitest';
// Loading the artifacts module applies the built-in plugin, which registers the
// npm, nuget and docker registry types.
import '../artifacts/index.js';
import { applyPlugin } from '../artifacts/apply-plugin.js';
import { isGitHubRegistry, validateRegistryConfig } from './registry-config.js';
import type { RegistryType } from './registry-types.js';
import type { BaseRegistry } from './types.js';
import { verifyPublication } from './verification.js';

interface ExampleRegistry extends BaseRegistry {
  type: 'example';
  baseUrl: string;
}

/** Registers a registry type the way an installed plugin's manifest would. */
async function installRegistryType(
  type: string,
  handler: RegistryType<ExampleRegistry>,
): Promise<void> {
  await applyPlugin(
    { name: `@org/git-flow-plugin-${type}`, registryTypes: { [type]: handler as never } },
    `@org/git-flow-plugin-${type}`,
    'workspace',
  );
}

describe('validateRegistryConfig', () => {
  it('still checks the built-in types', () => {
    expect(() =>
      validateRegistryConfig({ registries: { npm: { type: 'npm', auth: 'NPM_TOKEN' } } }),
    ).toThrow('NPM registry "npm" missing required field: url');
  });

  it('names the registered types, and their plugins, for an unknown type', () => {
    expect(() =>
      validateRegistryConfig({ registries: { mods: { type: 'unknown-host', auth: 'TOKEN' } } }),
    ).toThrow(
      /Registry "mods" has invalid type: unknown-host\. Registered types: .*npm \(@cpdevtools\/git-flow\)/,
    );
  });

  it("hands a plugin type's entry to that type's validate", async () => {
    const validate = vi.fn((name: string, registry: ExampleRegistry) => {
      if (!registry.baseUrl) throw new Error(`Example registry "${name}" missing baseUrl`);
    });
    await installRegistryType('validated', { validate, isPublished: vi.fn() });

    const entry = { type: 'validated', auth: 'EXAMPLE_TOKEN' };
    expect(() => validateRegistryConfig({ registries: { mine: entry } })).toThrow(
      'Example registry "mine" missing baseUrl',
    );
    expect(validate).toHaveBeenCalledWith('mine', entry);
  });
});

describe('verifyPublication', () => {
  it("asks the registry's type, passing the artifact", async () => {
    const isPublished = vi.fn(async () => ({ published: true, version: '1.2.0' }));
    await installRegistryType('verified', { validate() {}, isPublished });
    const registry = { type: 'verified', auth: 'EXAMPLE_TOKEN', baseUrl: 'https://example.test' };

    const artifact = { type: 'example-artifact', name: 'my-mod', project: 'AbCd1234' };

    await expect(verifyPublication(artifact, '1.2.0', registry, 'secret')).resolves.toEqual({
      published: true,
      version: '1.2.0',
    });
    // The whole artifact, so the type can read its own settings (here, the project).
    expect(isPublished).toHaveBeenCalledWith(artifact, '1.2.0', registry, 'secret');
  });
});

describe('isGitHubRegistry', () => {
  it('is false for a type that does not say, so .build.* versions stay off it', async () => {
    await installRegistryType('external', { validate() {}, isPublished: vi.fn() });

    expect(isGitHubRegistry({ type: 'external', auth: 'EXAMPLE_TOKEN' })).toBe(false);
  });

  it("follows the type's isGitHubHosted", async () => {
    await installRegistryType('hosted', {
      validate() {},
      isPublished: vi.fn(),
      isGitHubHosted: (registry) => registry.baseUrl.endsWith('.github.com'),
    });

    const entry = (baseUrl: string) => ({ type: 'hosted', auth: 'GITHUB_TOKEN', baseUrl });
    expect(isGitHubRegistry(entry('https://example.github.com'))).toBe(true);
    expect(isGitHubRegistry(entry('https://example.test'))).toBe(false);
  });
});
