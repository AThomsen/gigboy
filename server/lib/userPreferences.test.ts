// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { sanitizeUserPreferences } from './userPreferences.js';

describe('sanitizeUserPreferences', () => {
  it('keeps the capo switch when it is a boolean', () => {
    expect(sanitizeUserPreferences({ showCapo: false })).toEqual({ showCapo: false });
    expect(sanitizeUserPreferences({ showCapo: true })).toEqual({ showCapo: true });
  });

  it('drops a capo switch that is not a boolean', () => {
    expect(sanitizeUserPreferences({ showCapo: 'no' })).toEqual({});
  });
});
