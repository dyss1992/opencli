import { afterEach, describe, expect, it } from 'vitest';
import { normalizeBrowserTabPlacement, resolveBrowserTabPlacementFromEnv } from './tab-placement.js';

describe('tab placement config', () => {
  afterEach(() => {
    delete process.env.OPENCLI_TAB_PLACEMENT;
  });

  it('defaults to owned-container when env is unset', () => {
    expect(resolveBrowserTabPlacementFromEnv()).toBe('owned-container');
  });

  it('accepts existing-window and owned-container', () => {
    process.env.OPENCLI_TAB_PLACEMENT = 'existing-window';
    expect(resolveBrowserTabPlacementFromEnv()).toBe('existing-window');
    expect(normalizeBrowserTabPlacement('tabPlacement', 'owned-container')).toBe('owned-container');
  });

  it('rejects unknown values', () => {
    expect(() => normalizeBrowserTabPlacement('OPENCLI_TAB_PLACEMENT', 'popup')).toThrow(/owned-container, existing-window/);
  });
});
