/**
 * How a CV writes one skills line (pure): an optional label, a separator, then comma-separated items
 * =================================================================================================
 * "**Backend & Data** — Node.js, TypeScript", "Languages: Go, Python" and "- Cloud | AWS, Docker" all have a
 * label. Reading the separator as part of the first item is what moved the dash into the middle of the line
 * (T-161), so the reorder, its guard and the skill additions all split lines here.
 */

const SKILLS_HEADING_RE = /^#{1,3}\s*(technical skills|skills|core skills|key skills|technologies|tech stack|competenc\w*)\b/i;
const HEADING_RE = /^#{1,3}\s+\S/;

export const isHeading = (line: string): boolean => HEADING_RE.test(line);
export const isSkillsHeading = (line: string): boolean => SKILLS_HEADING_RE.test(line);

/** Bullet, then "**Label**" with an optional separator, or a plain "Label:" / "Label — " / "Label | ". */
const LABEL_RE = /^\s*(?:[-*]\s+)?(?:\*\*[^*]+\*\*(?!\s*,)\s*(?:[:—–|-]\s*)?|[^:,*—–|]{1,40}(?::\s*|\s+[—–|-]\s+))/;
const BULLET_RE = /^\s*[-*]\s+/;

export function splitSkillLabel(line: string): { readonly label: string; readonly rest: string } {
  const label = (LABEL_RE.exec(line) ?? BULLET_RE.exec(line))?.[0] ?? "";
  return { label, rest: line.slice(label.length) };
}

/** Split on commas outside parentheses, so "Python (FastAPI, Django)" stays one item. */
export function splitItems(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(" || ch === "[") depth++;
    if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** The non-empty lines of the skills section, with their index in the document. */
export function skillsSectionLines(markdown: string): { readonly index: number; readonly line: string }[] {
  const out: { index: number; line: string }[] = [];
  let inSkills = false;
  markdown.split("\n").forEach((line, index) => {
    if (isHeading(line)) inSkills = isSkillsHeading(line);
    else if (inSkills && line.trim()) out.push({ index, line });
  });
  return out;
}
