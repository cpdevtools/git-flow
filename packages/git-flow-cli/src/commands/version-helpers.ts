/**
 * Pure helpers for `gitflow version`, kept apart from the command so they can
 * be tested without a prompt or a repository.
 */

import type { BumpOption } from '@cpdevtools/git-flow';

/** One line per option: what the prompt would show, without the padding. */
function describeOptions(options: BumpOption[]): string {
  return options
    .map((o) => `  ${o.result}  (${o.label}${o.disabled ? `, blocked: ${o.disabledReason}` : ''})`)
    .join('\n');
}

/**
 * Find the bump a requested version stands for.
 *
 * A version given on the command line is checked exactly as the prompt would
 * check it: it has to be one of the versions the prompt offers from the current
 * version, and one the prompt would let you pick. Anything else throws, naming
 * the versions that are allowed.
 *
 * `options` must already have been through `filterExistingTags`.
 */
export function findRequestedBump(
  options: BumpOption[],
  requested: string,
  currentVersion: string,
): BumpOption {
  const match = options.find((o) => o.result === requested);

  if (!match) {
    throw new Error(
      `${requested} is not a next version from ${currentVersion}. The next versions are:\n` +
        describeOptions(options),
    );
  }

  if (match.disabled) {
    const allowed = options.filter((o) => !o.disabled);
    throw new Error(
      `${requested} cannot be used: ${match.disabledReason}.` +
        (allowed.length > 0
          ? ` The versions that can be used are:\n${describeOptions(allowed)}`
          : ' Every next version is already released.'),
    );
  }

  return match;
}
