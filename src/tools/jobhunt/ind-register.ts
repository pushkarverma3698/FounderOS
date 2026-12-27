/**
 * IND public register scraper core (T-102): fetch + parse + CSV text. Shared by `scripts/ind-sponsors.ts`
 * (by hand) and the monthly refresh job (`sponsor-refresh.ts`). Free public page only.
 */

export const REGISTER_URL =
  "https://ind.nl/en/public-register-recognised-sponsors/public-register-work";

export interface Sponsor {
  readonly name: string;
  readonly kvk: string;
}

/** Strip tags and decode the handful of entities the register actually uses. */
export function cleanCell(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .trim();
}

/** Parse the register's HTML table into rows, skipping the header. */
export function parseRegister(html: string): Sponsor[] {
  const rows = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  const out: Sponsor[] = [];
  for (const row of rows) {
    const cells = (row.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/g) ?? []).map(cleanCell);
    if (cells.length < 2) continue;
    const [name, kvk] = cells;
    if (!name || !kvk) continue;
    if (!/^\d{6,10}$/.test(kvk)) continue; // drops the header row
    out.push({ name, kvk });
  }
  return out;
}

export function toCsv(rows: readonly Sponsor[], now: Date = new Date()): string {
  const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  // The scrape stamp is load-bearing, not decoration: the screening gate reads it
  // to decide whether a "not on the register" answer is still trustworthy. Without
  // it a stale file silently hard-rejects newly recognised sponsors.
  const stamp = `# scraped: ${now.toISOString().slice(0, 10)}`;
  return [stamp, "name,kvk", ...rows.map((r) => `${esc(r.name)},${r.kvk}`)].join("\n");
}

/** Fetch and parse the register. Throws on a bad status or a layout change (under 1000 rows). */
export async function fetchRegisterRows(fetchFn: typeof fetch = fetch): Promise<readonly Sponsor[]> {
  const res = await fetchFn(REGISTER_URL, {
    headers: { "user-agent": "Mozilla/5.0 (research; personal job search)" },
  });
  if (!res.ok) throw new Error(`IND register fetch failed: ${res.status}`);
  const rows = parseRegister(await res.text());
  if (rows.length < 1000) {
    throw new Error(`Suspiciously few rows (${rows.length}) — register layout may have changed`);
  }
  return rows;
}
