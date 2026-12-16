/**
 * Parses RFC 4180 CSV text into a 2D array of string cells.
 */
export function parseCsv(input: string): string[][] {
  if (!input) return [];
  // BUG: naive split breaks on quoted commas, escaped quotes, and embedded newlines
  return input
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split(','));
}
