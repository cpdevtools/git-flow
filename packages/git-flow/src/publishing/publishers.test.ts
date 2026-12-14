import { describe, it, expect, vi } from 'vitest';
import { readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname } from 'node:path';
import {
  isTransientRegistryError,
  dockerPushWithRetry,
  isFirstPushDenial,
  writeNpmUserConfig,
} from './publishers.js';

describe('isTransientRegistryError', () => {
  it('treats the GHCR secondary-rate-limit 403 as transient', () => {
    const output =
      'denied: permission_denied: Error from intermediary with HTTP status code 403 ' +
      '"Forbidden" - with-body: { "message": "You have exceeded a secondary rate limit. ' +
      'Please wait a few minutes before you try again." }';
    expect(isTransientRegistryError(output)).toBe(true);
  });

  it('treats a GHCR mid-push BLOB_UNKNOWN as transient', () => {
    // Observed on shop-in-shop's first image publish: several layers Pushed /
    // "Layer already exists", then one blob fails with a bare "unknown blob".
    const output =
      'The push refers to repository [ghcr.io/idealsupply/webservice-shop-in-shop]\n' +
      '5f432f4a79d4: Pushed\n5f70bf18a086: Layer already exists\nunknown blob';
    expect(isTransientRegistryError(output)).toBe(true);
  });

  it.each([
    'toomanyrequests: too many requests',
    'received unexpected HTTP status code 429',
    'received unexpected HTTP status code 503 Service Unavailable',
    'net/http: TLS handshake timeout',
    'read tcp: connection reset by peer',
    'unexpected EOF',
  ])('classifies %j as transient', (output) => {
    expect(isTransientRegistryError(output)).toBe(true);
  });

  it.each([
    'denied: installation not allowed to access this resource',
    'unauthorized: authentication required',
    'name unknown: repository name not known to registry',
    'manifest invalid',
  ])('classifies %j as NOT transient', (output) => {
    expect(isTransientRegistryError(output)).toBe(false);
  });
});

describe('dockerPushWithRetry', () => {
  it('returns after the first successful attempt', async () => {
    const push = vi.fn().mockResolvedValue({ exitCode: 0, output: '' });
    const sleep = vi.fn().mockResolvedValue(undefined);

    await dockerPushWithRetry('ghcr.io/org/img:1.0.0', { push, sleep });

    expect(push).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries a transient failure and then succeeds', async () => {
    const push = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 1, output: 'You have exceeded a secondary rate limit.' })
      .mockResolvedValueOnce({ exitCode: 1, output: 'HTTP status code 503' })
      .mockResolvedValueOnce({ exitCode: 0, output: '' });
    const sleep = vi.fn().mockResolvedValue(undefined);

    await dockerPushWithRetry('ghcr.io/org/img:1.0.0', { push, sleep });

    expect(push).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('fails immediately on a non-transient error (no waiting)', async () => {
    const push = vi
      .fn()
      .mockResolvedValue({ exitCode: 1, output: 'unauthorized: authentication required' });
    const sleep = vi.fn().mockResolvedValue(undefined);

    await expect(dockerPushWithRetry('ghcr.io/org/img:1.0.0', { push, sleep })).rejects.toThrow(
      /docker push .* failed/,
    );

    expect(push).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('gives up after exhausting retries on a persistent transient error', async () => {
    const push = vi
      .fn()
      .mockResolvedValue({ exitCode: 1, output: 'You have exceeded a secondary rate limit.' });
    const sleep = vi.fn().mockResolvedValue(undefined);

    await expect(
      dockerPushWithRetry('ghcr.io/org/img:1.0.0', { push, sleep, retries: 3 }),
    ).rejects.toThrow(/secondary rate limit/);

    // Initial attempt + 3 retries = 4 pushes; sleeps between them = 3.
    expect(push).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  describe('ghcr first-push denial (#232)', () => {
    // Exact output from dcm-images-devcontainers run 47690249839.
    const denied =
      'The push refers to repository [ghcr.io/cpdevtools/dcm-images-devcontainers/java-dc-image]\n' +
      'd01cc981e70d: Waiting\nerror from registry: denied\ndenied';

    it('retries a denied once and then succeeds', async () => {
      const push = vi
        .fn()
        .mockResolvedValueOnce({ exitCode: 1, output: denied })
        .mockResolvedValueOnce({ exitCode: 0, output: '' });
      const sleep = vi.fn().mockResolvedValue(undefined);

      await dockerPushWithRetry('ghcr.io/org/img:temp-abc', {
        push,
        sleep,
        deniedRetryDelayMs: 1234,
      });

      expect(push).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledWith(1234);
    });

    it('throws on a second denied, after exactly one retry', async () => {
      const push = vi.fn().mockResolvedValue({ exitCode: 1, output: denied });
      const sleep = vi.fn().mockResolvedValue(undefined);

      await expect(
        dockerPushWithRetry('ghcr.io/org/img:temp-abc', { push, sleep }),
      ).rejects.toThrow(/denied/);

      expect(push).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it('throws on the first denied from a non-GitHub registry', async () => {
      const push = vi.fn().mockResolvedValue({ exitCode: 1, output: denied });
      const sleep = vi.fn().mockResolvedValue(undefined);

      await expect(
        dockerPushWithRetry('myregistry.azurecr.io/img:temp-abc', { push, sleep }),
      ).rejects.toThrow(/denied/);

      expect(push).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('matches only ghcr hosts and denied output', () => {
      expect(isFirstPushDenial('ghcr.io/org/img:1', 'denied')).toBe(true);
      expect(isFirstPushDenial('ghcr.io/org/img:1', 'unauthorized')).toBe(false);
      expect(isFirstPushDenial('docker.io/ghcr.io/img:1', 'denied')).toBe(false);
      expect(isFirstPushDenial('registry.example.com/ghcr.io:1', 'denied')).toBe(false);
    });
  });
});

describe('writeNpmUserConfig', () => {
  it('writes the token to a private temp file, never ~/.npmrc', async () => {
    const path = await writeNpmUserConfig(
      { type: 'npm', url: 'https://registry.npmjs.org', auth: 'NPM_TOKEN', scope: '@org' },
      'secret',
    );
    try {
      expect(path.startsWith(tmpdir())).toBe(true);
      expect(path.startsWith(homedir())).toBe(false);
      expect(await readFile(path, 'utf-8')).toBe(
        '//registry.npmjs.org/:_authToken=secret\n@org:registry=https://registry.npmjs.org\n',
      );
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dirname(path), { recursive: true, force: true });
    }
  });
});
