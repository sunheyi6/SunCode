/**
 * Detection and cleanup for malformed tool-call syntax leaking into assistant text.
 *
 * DeepSeek models occasionally emit their native tool-call markup
 * (`<｜DSML｜ calls> ... </｜DSML｜ invoke>`) as plain text instead of a structured
 * tool_call. Without handling, the harness treats the turn as a normal final
 * answer and stops even though no tool ran. Callers detect this, strip the
 * markup from visible text, and ask the model to retry with a real tool call.
 */

const MALFORMED_MARKER_PATTERNS: readonly RegExp[] = [
  /[<＜]?\s*[｜|]\s*DSML\s*[｜|]/,
  /[<＜]\s*[｜|]\s*tool[▁_]/,
  /[｜|]\s*tool[▁_]calls[▁_](?:begin|end)\s*[｜|]/,
];

/** First index of a malformed tool-call marker, or -1 when none is present. */
export function findMalformedToolCallMarkup(text: string | undefined | null): number {
  if (!text) return -1;
  let first = -1;
  for (const pattern of MALFORMED_MARKER_PATTERNS) {
    const match = pattern.exec(text);
    if (match && match.index >= 0 && (first < 0 || match.index < first)) {
      first = match.index;
    }
  }
  return first;
}

/** True when the text contains raw DSML / tool-call markup that should not be shown as prose. */
export function hasMalformedToolCallMarkup(text: string | undefined | null): boolean {
  return findMalformedToolCallMarkup(text) >= 0;
}

/**
 * Remove malformed tool-call markup from the end of a text chunk.
 * Returns the text before the first marker; untouched text is returned as-is.
 */
export function stripMalformedToolCallMarkup(text: string): string {
  const index = findMalformedToolCallMarkup(text);
  if (index < 0) return text;
  return text.slice(0, index).trimEnd();
}
