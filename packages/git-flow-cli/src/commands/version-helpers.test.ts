import { describe, it, expect } from 'vitest';
import { computeBumpOptions, type BumpOption } from '@cpdevtools/git-flow';
import { findRequestedBump } from './version-helpers.js';

/** Mark the options whose result is in `released` the way filterExistingTags does. */
function withReleased(options: BumpOption[], released: string[]): BumpOption[] {
  return options.map((o) =>
    released.includes(o.result)
      ? { ...o, disabled: true, disabledReason: 'tag already released' }
      : o,
  );
}

describe('findRequestedBump', () => {
  it('returns the option whose result is the requested version', () => {
    const options = computeBumpOptions('1.2.1-alpha.1');

    const bump = findRequestedBump(options, '1.2.1-alpha.2', '1.2.1-alpha.1');

    expect(bump.id).toBe('next');
    expect(bump.result).toBe('1.2.1-alpha.2');
  });

  it('accepts every version the prompt offers', () => {
    for (const current of ['2.1.0', '2.1.0-alpha.3', '2.1.0-beta.22', '2.1.0-rc.0']) {
      const options = computeBumpOptions(current);

      for (const option of options) {
        expect(findRequestedBump(options, option.result, current)).toBe(option);
      }
    }
  });

  it('refuses a version the prompt does not offer, and lists the ones it does', () => {
    const options = computeBumpOptions('1.2.0');

    // Stable 1.2.0 offers only the next patch/minor/major: not a jump straight to an rc.
    expect(() => findRequestedBump(options, '1.3.0-rc.0', '1.2.0')).toThrow(
      /1\.3\.0-rc\.0 is not a next version from 1\.2\.0[\s\S]*1\.2\.1-alpha\.0[\s\S]*1\.3\.0/,
    );
  });

  it('refuses a move back to an earlier channel', () => {
    const options = computeBumpOptions('2.1.0-rc.1');

    expect(() => findRequestedBump(options, '2.1.0-beta.0', '2.1.0-rc.1')).toThrow(
      /is not a next version/,
    );
  });

  it('refuses a released version, with the reason and the versions that can be used', () => {
    const options = withReleased(computeBumpOptions('1.2.1-alpha.1'), ['1.2.1-alpha.2']);

    expect(() => findRequestedBump(options, '1.2.1-alpha.2', '1.2.1-alpha.1')).toThrow(
      /1\.2\.1-alpha\.2 cannot be used: tag already released\.[\s\S]*1\.2\.1  \(release\)/,
    );
  });

  it('does not list a blocked version among the usable ones', () => {
    const options = withReleased(computeBumpOptions('1.2.1-alpha.1'), ['1.2.1-alpha.2']);

    let message = '';
    try {
      findRequestedBump(options, '1.2.1-alpha.2', '1.2.1-alpha.1');
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message.split('The versions that can be used are:')[1]).not.toContain('1.2.1-alpha.2');
  });

  it('refuses something that is not a version', () => {
    const options = computeBumpOptions('1.2.0');

    expect(() => findRequestedBump(options, 'next', '1.2.0')).toThrow(/is not a next version/);
  });
});
