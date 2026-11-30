/**
 * Employer-name normaliser (T-18). Feeds sometimes send a placeholder instead of the company:
 * "Canonical_Managed_Posts", or a registration id in front ("200510503Z Thermo Fisher ...").
 * Pure; called once where a fetched listing becomes a job row (screenPosting).
 */

const PLACEHOLDER = /^(.*?)_Managed_Posts$/i;
// A registration id is digits then a check letter (Singapore UEN "200510503Z"), so "1Password Inc" and "10000000 Inc" keep their names.
const REG_ID = /^\d{8,}[A-Z]\s+(?=\S)/i;
// Path segments that are routing, not a board slug (apply.workable.com/j/<id>, boards.greenhouse.io/embed/...).
const NOT_A_SLUG = new Set(["j", "jobs", "embed", "job_app", "careers"]);
const ATS_HOSTS = /(?:^|\.)(?:greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com)$/i;
// Job boards and generic ATS hosts: the host names the platform, never the employer (T-20).
const JOB_BOARD_HOSTS =
  /(?:^|\.)(?:arbeitnow|himalayas|jobicy|linkedin|indeed|glassdoor|myworkdayjobs|smartrecruiters|bamboohr)\./;
const GENERIC_LABELS = new Set(["jobs", "job", "careers", "career", "vacatures", "werkenbij"]);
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
  if (JOB_BOARD_HOSTS.test(host)) return null;
  if (ATS_HOSTS.test(host)) {
    const slug = u.pathname.split("/").find((s) => s.length > 0);
    return slug && !NOT_A_SLUG.has(slug.toLowerCase()) ? titleCase(slug) : null;
  }
  const labels = host.split(".");
  if (labels.length < 2) return null;
  const idx = labels.length >= 3 && MULTI_PART_SUFFIX.has(labels[labels.length - 2] ?? "") ? labels.length - 3 : labels.length - 2;
  const label = labels[idx];
  // jobs.ch, jobs.nl: the registered name is a board word, not an employer (jobs.acme.com still gives Acme).
  return label && !GENERIC_LABELS.has(label) ? titleCase(label) : null;
}

export function normaliseEmployerName(name: string, applyUrl?: string | null): string {
  const original = name.trim();
  let out = original.replace(REG_ID, "").trim();
  const ph = PLACEHOLDER.exec(out);
  if (ph) {
    // The prefix is the company; the URL is only a fallback (a LinkedIn or Workday host is not the employer).
    const prefix = (ph[1] ?? "").replace(/_/g, " ").trim();
    const named = prefix === prefix.toLowerCase() ? titleCase(prefix) : prefix;
    out = named.length > 0 ? named : (nameFromUrl(applyUrl) ?? "");
  }
  return out.length > 0 ? out : original;
}
