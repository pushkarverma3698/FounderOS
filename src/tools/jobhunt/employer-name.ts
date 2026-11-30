/**
 * Employer-name normaliser (T-18). Feeds sometimes send a placeholder instead of the company:
 * "Canonical_Managed_Posts", or a registration id in front ("200510503Z Thermo Fisher ...").
 * Pure; called once where a fetched listing becomes a job row (screenPosting).
 */

const PLACEHOLDER = /^(.*?)_Managed_Posts$/i;
const REG_ID = /^(?=[0-9A-Z]*\d)[0-9A-Z]{6,}\s+(?=\S)/i;
const ATS_HOSTS = /(?:^|\.)(?:greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com)$/i;
const MULTI_PART_SUFFIX = new Set(["co", "com", "org", "net", "gov", "ac"]);

function titleCase(slug: string): string {
  return slug
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function nameFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (/(?:^|\.)(?:arbeitnow|himalayas|jobicy)\./.test(host)) return null;
  if (ATS_HOSTS.test(host)) {
    const slug = u.pathname.split("/").find((s) => s.length > 0);
    return slug ? titleCase(slug) : null;
  }
  const labels = host.split(".");
  if (labels.length < 2) return null;
  const idx = labels.length >= 3 && MULTI_PART_SUFFIX.has(labels[labels.length - 2] ?? "") ? labels.length - 3 : labels.length - 2;
  const label = labels[idx];
  return label ? titleCase(label) : null;
}

export function normaliseEmployerName(name: string, applyUrl?: string | null): string {
  const original = name.trim();
  let out = original;
  const ph = PLACEHOLDER.exec(out);
  if (ph) {
    const prefix = (ph[1] ?? "").replace(/_/g, " ").trim();
    out = nameFromUrl(applyUrl) ?? prefix;
  } else {
    out = out.replace(REG_ID, "").trim();
  }
  return out.length > 0 ? out : original;
}
