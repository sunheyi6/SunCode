import { describe, expect, it } from 'vitest';
import {
  findMalformedToolCallMarkup,
  hasMalformedToolCallMarkup,
  stripMalformedToolCallMarkup,
} from '../../src/shared/malformed-tool-calls';

describe('malformed tool-call markup', () => {
  it('detects DeepSeek DSML tool-call markup leaked as text', () => {
    const leaked =
      'Let\'s compute ranking."</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
    expect(hasMalformedToolCallMarkup(leaked)).toBe(true);
    expect(hasMalformedToolCallMarkup('<｜DSML｜ calls><｜DSML｜ invoke name="bash">')).toBe(true);
    expect(hasMalformedToolCallMarkup('<|DSML| calls>')).toBe(true);
  });

  it('ignores ordinary prose and normal tool JSON', () => {
    expect(hasMalformedToolCallMarkup('Done. Wrote /app/result.txt')).toBe(false);
    expect(hasMalformedToolCallMarkup('{"type":"suncode.message"}')).toBe(false);
    expect(hasMalformedToolCallMarkup('')).toBe(false);
    expect(hasMalformedToolCallMarkup(undefined)).toBe(false);
  });

  it('strips markup from the first marker onward and keeps prior prose', () => {
    const text = 'Now check the result.\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="bash">...';
    expect(stripMalformedToolCallMarkup(text)).toBe('Now check the result.');
    expect(findMalformedToolCallMarkup(text)).toBe('Now check the result.\n'.length);
    expect(stripMalformedToolCallMarkup('plain answer')).toBe('plain answer');
  });
});
