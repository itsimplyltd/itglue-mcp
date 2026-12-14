// Test helper: unwraps a result wrapped by src/utils/untrusted-content.ts the
// way a strict consumer does (text must start with "<itglue-data>\n", payload
// ends at the final "\n</itglue-data>", anything after it is the trailing
// note). Text that is not wrapped is returned unchanged.
const OPEN = "<itglue-data>\n";
const CLOSE = "\n</itglue-data>";

export function unwrapUntrusted(text: string): string {
  if (!text.startsWith(OPEN)) return text;
  const end = text.lastIndexOf(CLOSE);
  if (end < OPEN.length) return text;
  let inner = text.slice(OPEN.length, end);
  // Leading "NOTE: ..." advisory paragraphs (each ending in a blank line) are dropped.
  while (inner.startsWith("NOTE:")) {
    const i = inner.indexOf("\n\n");
    if (i < 0) break;
    inner = inner.slice(i + 2);
  }
  return inner;
}
