export interface TocEntry {
  level: number;
  text: string;
  slug: string;
}

export function extractToc(markdown: string): TocEntry[] {
  const entries: TocEntry[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    // BUG: does not skip fenced code blocks, strip inline markdown, or deduplicate slugs
    const m = line.match(/^(#{1,6})\s+(.+)$/);
    if (!m) continue;
    const text = m[2]!.trim();
    entries.push({ level: m[1]!.length, text, slug: text.toLowerCase().replace(/\s+/g, '-') });
  }
  return entries;
}
