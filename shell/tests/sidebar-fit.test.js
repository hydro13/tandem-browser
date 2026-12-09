import { describe, it, expect } from 'vitest';
import { computeScale, MIN_SCALE, MAX_SCALE } from '../js/sidebar/fit.js';

describe('sidebar fit computeScale', () => {
  it('keeps full size when content fits', () => {
    expect(computeScale(900, 700, 1)).toBe(MAX_SCALE);
  });

  it('shrinks proportionally when content overflows', () => {
    // 715px needed at scale 1, 600px available → ~0.83
    const s = computeScale(600, 715, 1);
    expect(s).toBeGreaterThan(0.82);
    expect(s).toBeLessThan(0.84);
    expect(715 * s).toBeLessThanOrEqual(600);
  });

  it('grows back when measured at a reduced scale and room is available', () => {
    // Content measured at 0.8 is 560px → natural 700px; 900px available → 1
    expect(computeScale(900, 560, 0.8)).toBe(MAX_SCALE);
  });

  it('never goes below the minimum scale', () => {
    expect(computeScale(200, 1000, 1)).toBe(MIN_SCALE);
  });

  it('ignores invalid measurements', () => {
    expect(computeScale(0, 700, 0.9)).toBe(0.9);
    expect(computeScale(600, 0, 0.9)).toBe(0.9);
    expect(computeScale(600, 700, 0)).toBe(MAX_SCALE);
  });
});
