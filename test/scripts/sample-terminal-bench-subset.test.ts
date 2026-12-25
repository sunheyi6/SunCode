import { describe, expect, it } from 'vitest';
import { sampleSubset } from '../../scripts/sample-terminal-bench-subset';

const names = Array.from({ length: 35 }, (_, i) => `task-${String(i).padStart(2, '0')}`);

describe('sampleSubset', () => {
  it('is deterministic for the same seed and input order', () => {
    expect(sampleSubset(names, 'suncode-tb2-v1', 20)).toEqual(sampleSubset(names, 'suncode-tb2-v1', 20));
  });

  it('selects count tasks, disjoint alternates, all from input', () => {
    const { selected, alternates } = sampleSubset(names, 'suncode-tb2-v1', 20);
    expect(selected).toHaveLength(20);
    expect(alternates).toHaveLength(10);
    expect(new Set([...selected, ...alternates]).size).toBe(30);
    expect([...selected, ...alternates].every((n) => names.includes(n))).toBe(true);
  });

  it('changes selection when seed changes', () => {
    expect(sampleSubset(names, 'other', 20).selected).not.toEqual(sampleSubset(names, 'suncode-tb2-v1', 20).selected);
  });
});
