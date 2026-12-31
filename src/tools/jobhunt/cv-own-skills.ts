/**
 * Last step of a tailored CV: add the skills his own other CVs list, then put the matched ones first (pure, $0)
 * ============================================================================================================
 * One candidate keeps several CVs (ai, backend, frontend). A posting can ask for a skill that the chosen CV
 * leaves out and another one lists. He has already stated it, so adding it is not a claim made for him.
 * The rule is narrow on purpose:
 *   - only a term the posting asks for and the chosen CV lacks;
 *   - only when the SKILLS SECTION of another of his CVs lists it, and not on a "learning" or "familiar" line;
 *   - nothing is inferred. PostgreSQL does not add SQL: only the candidate can say that (see cv-compose.ts).
 * Every other missing skill stays a reported gap and is never written.
 */

import { reorderForPosting } from "./cv-reorder.js";
import { skillsSectionLines, splitItems, splitSkillLabel } from "./cv-skill-line.js";
import { categoryOf, extractSkillTerms } from "./skills.js";

const WEAK_CLAIM_RE = /\b(learning|familiar\w*|exposure|basic\w*|beginner|interest\w*|studying|exploring|no|not|without)\b/i;
const NEW_LINE_LABEL = "Also";

/** The missing terms that another of the candidate's own CVs lists in its skills section. */
export function ownStatedSkills(missing: readonly string[], ownCvs: readonly string[], dict = "tech"): string[] {
  const stated = new Set<string>();
  for (const cv of ownCvs) {
    for (const { line } of skillsSectionLines(cv)) {
      if (WEAK_CLAIM_RE.test(line)) continue;
      for (const s of extractSkillTerms(line, dict)) stated.add(s.term);
    }
  }
  // The term must read back as itself, or the PDF check would call it missing.
  return missing.filter((t) => stated.has(t) && extractSkillTerms(t, dict).some((s) => s.term === t));
}

const isList = (line: string): boolean => splitItems(splitSkillLabel(line).rest).length >= 2 && !/[.!?,]\s*$/.test(line);

/** Each skill joins the list line that already holds most skills of its kind; with none, a new last line. */
export function addSkills(markdown: string, skills: readonly string[], dict = "tech"): string {
  const section = skillsSectionLines(markdown);
  if (skills.length === 0 || section.length === 0) return markdown;
  const lines = markdown.split("\n");
  const leftover: string[] = [];
  for (const skill of skills) {
    const kind = categoryOf(skill);
    let best: { index: number; n: number } | null = null;
    for (const { index, line } of section) {
      if (!isList(line)) continue;
      const n = extractSkillTerms(line, dict).filter((s) => kind !== undefined && s.category === kind).length;
      if (n > (best?.n ?? 0)) best = { index, n };
    }
    if (best) lines[best.index] = `${lines[best.index]!.trimEnd()}, ${skill}`;
    else leftover.push(skill);
  }
  if (leftover.length > 0) {
    const last = section[section.length - 1]!;
    const bullet = /^\s*[-*]\s+/.exec(last.line)?.[0] ?? "";
    lines.splice(last.index + 1, 0, `${bullet}**${NEW_LINE_LABEL}:** ${leftover.join(", ")}`);
  }
  return lines.join("\n");
}

export interface FinishedCv {
  readonly markdown: string;
  readonly matched: readonly string[];
  readonly missing: readonly string[];
}

export function finishCv(
  markdown: string,
  overlap: { readonly matched: readonly string[]; readonly missing: readonly string[] },
  ownCvs: readonly string[],
  dict = "tech",
): FinishedCv {
  const candidates = ownStatedSkills(overlap.missing, ownCvs, dict);
  const withSkills = addSkills(markdown, candidates, dict);
  const added = withSkills === markdown ? [] : candidates;
  const matched = [...overlap.matched, ...added];
  return {
    markdown: reorderForPosting(withSkills, matched, dict),
    matched,
    missing: overlap.missing.filter((t) => !added.includes(t)),
  };
}
