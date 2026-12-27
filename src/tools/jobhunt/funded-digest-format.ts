/**
 * FounderOS - the funded-startups Telegram message (T-132)
 * ========================================================
 * Pure rendering. Every feed or model string is escaped for Telegram HTML, links must be http(s), and the
 * message always fits one Telegram message (4096 characters): rows are added until the next would not fit, and
 * the rest wait for the next digest.
 */

import { TELEGRAM_MAX_CHARS, esc, link, sanitizeTelegramUrl, truncateAtWord } from "./telegram-format.js";

/** Most startups named in one digest. */
export const DIGEST_MAX_ROWS = 8;
/** Characters kept free for the header, insight and footer lines. */
const FRAME_RESERVE = 600;
const DIGEST_TITLE_MAX = 90;

export interface DigestRow {
  readonly company: string;
  readonly round: string | null;
  readonly amountMillions: number | null;
  readonly currency: string | null;
  readonly country: string | null;
  readonly whatItDoes: string | null;
  readonly verdict: "job_target" | "client_lead" | "skip";
  readonly reason: string;
  readonly articleUrl: string;
  readonly articleTitle: string;
}

const CURRENCY_SYMBOL: Readonly<Record<string, string>> = { EUR: "€", USD: "$", GBP: "£" };
const ROUND_LABEL: Readonly<Record<string, string>> = {
  "pre-seed": "pre-seed", seed: "seed", "series-a": "Series A", "series-b": "Series B", "series-c-plus": "Series C+", grant: "grant", debt: "debt", other: "funding",
};
const VERDICT_LABEL = { job_target: "Job target", client_lead: "Client lead", skip: "Skipped" } as const;

/** "$500M", "€4.5M", "€250K", "12M CHF". Plain text; escape before use. */
export function formatAmount(millions: number | null, currency: string | null): string | null {
  if (millions === null || !Number.isFinite(millions) || !currency) return null;
  const number =
    millions >= 1000 ? `${trim(millions / 1000)}B` : millions >= 1 ? `${trim(millions)}M` : `${trim(millions * 1000)}K`;
  const symbol = CURRENCY_SYMBOL[currency];
  return symbol ? `${symbol}${number}` : `${number} ${currency}`;
}

const trim = (n: number): string => String(Number(n.toFixed(1)));

function countryName(code: string | null): string | null {
  if (!code) return null;
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;
  } catch {
    return code; // allow-failopen: an unrecognised code is shown as it is
  }
}

/** One startup as an HTML block. Every dynamic string goes through esc() or link(). */
export function renderRow(row: DigestRow, index: number): string {
  const facts = [
    formatAmount(row.amountMillions, row.currency),
    row.round ? ROUND_LABEL[row.round] ?? row.round : null,
    countryName(row.country),
  ].filter((f): f is string => f !== null);
  const head = `${index}. <b>${esc(row.company)}</b>${facts.length ? ` · ${esc(facts.join(" · "))}` : ""}`;
  const lines = [head];
  if (row.whatItDoes) lines.push(esc(row.whatItDoes));
  lines.push(`<i>${esc(VERDICT_LABEL[row.verdict])}:</i> ${esc(row.reason)}`);
  const title = truncateAtWord(row.articleTitle, DIGEST_TITLE_MAX);
  lines.push(sanitizeTelegramUrl(row.articleUrl) ? link(title, row.articleUrl) : esc(title));
  return lines.join("\n");
}

export interface RenderedDigest {
  readonly text: string;
  /** How many of the given rows are in the text, from the front. */
  readonly included: number;
}

/**
 * The digest for `rows` (already ranked). Names at most DIGEST_MAX_ROWS and stays under one Telegram message.
 * `waiting` counts rows left for tomorrow; `insight` and `notice` are plain lines, escaped here.
 */
export function renderDigest(
  rows: readonly DigestRow[],
  opts: { readonly dateLabel: string; readonly insight: string | null; readonly notice: string | null; readonly waiting?: number },
): RenderedDigest {
  const budget = TELEGRAM_MAX_CHARS - FRAME_RESERVE;
  const blocks: string[] = [];
  let used = 0;
  for (const row of rows.slice(0, DIGEST_MAX_ROWS)) {
    const block = renderRow(row, blocks.length + 1);
    if (used + block.length + 2 > budget) break;
    blocks.push(block);
    used += block.length + 2;
  }
  const later = rows.length - blocks.length + (opts.waiting ?? 0);
  const parts = [
    `<b>Funded startups, ${esc(opts.dateLabel)}</b>`,
    ...blocks,
    ...(later > 0 ? [`${later} more are waiting for the next digest.`] : []),
    ...(opts.insight ? [esc(opts.insight)] : []),
    ...(opts.notice ? [esc(opts.notice)] : []),
  ];
  return { text: parts.join("\n\n"), included: blocks.length };
}

/** The one line for a day with nothing new. */
export function emptyDigestLine(): string {
  return "No new funded startups worth your attention today.";
}

/** The one line when feeds or the model failed and there is nothing else to send. */
export function failureLine(cause: string): string {
  return esc(`Funded startups digest could not run: ${cause}. It will try again tomorrow.`);
}
