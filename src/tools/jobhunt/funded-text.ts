/**
 * FounderOS - name, host and topic matching for company research (T-140)
 * =======================================================================
 * Pure helpers shared by the research files: does this text name the company, is this host the company's own, and
 * does this page talk about the same thing. Many startups share a name, so a name alone never ties a page to one.
 */

export const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export const mentions = (haystack: string, needle: string): boolean => norm(needle).length > 0 && ` ${norm(haystack)} `.includes(` ${norm(needle)} `);
/** Same name with separators removed ("XIOS/3" is "XIOS3"): 5+ characters, whole words only, so short names never match inside other words. */
function mentionsSquashed(haystack: string, name: string): boolean {
  const target = norm(name).replace(/ /g, "");
  if (target.length < 5) return false;
  const words = norm(haystack).split(" ");
  for (let i = 0; i < words.length; i += 1) {
    let joined = "";
    for (let j = i; j < Math.min(i + 3, words.length) && joined.length < target.length; j += 1) {
      joined += words[j];
      if (joined === target) return true;
    }
  }
  return false;
}
/** The text names the company, as written or with its separators removed. */
export const namesCompany = (text: string, company: string): boolean => mentions(text, company) || mentionsSquashed(text, company);

export function hostOf(url: string): string { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } } // allow-failopen: no host means no match

/** Equal, or a subdomain of the company's own host (never evilacme.com for acme.com). */
export const sameSite = (host: string, site: string): boolean => host === site || host.endsWith(`.${site}`);

/** Words that any startup page or funding story carries: they say nothing about which company it is. */
const COMMON = new Set(("about above accept across after agree also amid backed based been before behind being better between beyond billion both build builder builders building builds business businesses called capital ceo close closed closes companies company contact cookie cookies copyright could create customer customers data early email enable english every fast faster first founded founder founders from fund funding funds future get global great group growth have help helping helps home investment investor investors into just latest launch launches lead leading learn led less like login made make makes making market menu million more most need news newsletter next offer only other over partner partners people plan platform policy press pricing privacy product products raise raised raises read reserved rights round search seed series service services should sign site software solution solutions some start started startup startups subscribe support team teams tech technology terms than that their them then there these they this through today tool tools trust under user users using venture ventures very want website week well what when where which while will with without work workflow workflows working world would year years your").split(" "));

/** The telling words of a text, without a plural "s" and cut to 6 letters, so "routes" meets "route". */
export function topicWords(text: string, company: string): Set<string> {
  const name = new Set(norm(company).split(" "));
  return new Set(norm(text).split(" ").filter((w) => w.length >= 4 && !COMMON.has(w) && !name.has(w) && !/^\d+$/.test(w)).map((w) => w.replace(/s$/, "").slice(0, 6)));
}

/** What we know the company does: the stored one-liner, and the sentences of the funding story around its name. */
export interface Topic { readonly company: string; readonly known: Set<string>; readonly story: Set<string> }
export const topicOf = (company: string, whatItDoes: string | null, stories: readonly string[]): Topic => ({
  company, known: topicWords(whatItDoes ?? "", company), story: topicWords(stories.slice(0, 3).map((s) => focus(s, company, stories.length > 1 ? 1_200 : 2_500)).join(" "), company),
});

/** The text uses the name as an ordinary word ("amorphous alloys"): written small more often than as the company writes it. */
export function isOrdinaryWord(text: string, company: string): boolean {
  const small = company.toLowerCase();
  if (small === company) return false;
  const count = (name: string): number => text.split(new RegExp(`(?<![\\p{L}\\p{N}@./-])${name.replace(/[^\p{L}\p{N} ]/gu, "\\$&")}(?![\\p{L}\\p{N}]|\\.[a-z])`, "u")).length - 1;
  return count(small) > count(company);
}

/** How much a text shares with what we know: words of the one-liner, and of the funding stories. Null when it never names the company. */
export function overlap(text: string, topic: Topic): { readonly known: number; readonly story: number; readonly words: number } | null {
  if (!namesCompany(text, topic.company)) return null;
  const words = topicWords(text, topic.company);
  const shared = (set: Set<string>): number => [...set].filter((w) => words.has(w)).length;
  return { known: shared(topic.known), story: shared(topic.story), words: words.size };
}

/** The text names the company AND talks about the same thing: 2 words of its one-liner, or 4 words of the funding story that are a fifth of the shorter text. */
export function isSameCompany(text: string, topic: Topic): boolean {
  const o = overlap(text, topic);
  return o !== null && (o.known >= 2 || (o.story >= 4 && o.story >= 0.2 * Math.min(topic.story.size, o.words)));
}

/** The parts of a long page around each mention of the company, at most `max` characters: a news page opens with menus and other stories. */
export function focus(text: string, company: string, max: number): string {
  if (text.length <= max) return text;
  const lower = text.toLowerCase();
  const name = company.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (let at = lower.indexOf(name); at >= 0 && spans.length < 40; at = lower.indexOf(name, at + name.length)) {
    const from = Math.max(0, at - 200);
    const last = spans.at(-1);
    if (last && from <= last[1]) last[1] = at + 500;
    else spans.push([from, at + 500]);
  }
  if (spans.length === 0) return text.slice(0, max);
  return spans.map(([a, b]) => text.slice(a, b)).join(" [...] ").slice(0, max);
}
