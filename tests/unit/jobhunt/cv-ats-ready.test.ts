/** T-161: what an ATS reads in a tailored CV. */
import { describe, expect, it, vi } from "vitest";
import { reorderForPosting, sameContent } from "../../../src/tools/jobhunt/cv-reorder.js";
import { addSkills, finishCv, ownStatedSkills } from "../../../src/tools/jobhunt/cv-own-skills.js";
import { checkReadiness } from "../../../src/tools/jobhunt/cv-readiness.js";
import { markdownToAtsHtml } from "../../../src/tools/jobhunt/cv-renderer.js";
import { CV_FORMAT, needsRebuild, parseAts } from "../../../src/tools/jobhunt/ats-record.js";
import { tailorForRow, type TailorDeps } from "../../../src/tools/jobhunt/ats-tailor.js";
import type { JobSearchProfile } from "../../../src/tools/jobhunt/profile-config.js";

vi.mock("../../../src/infra/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

describe("a skills line keeps its label and separator in front", () => {
  const skills = (line: string): string => reorderForPosting(`## SKILLS\n${line}`, ["PostgreSQL"]).split("\n")[1]!;
  it.each([
    ["**Backend & Data** — Node.js, TypeScript, PostgreSQL", "**Backend & Data** — PostgreSQL, Node.js, TypeScript"],
    ["**Data** – Redis, PostgreSQL", "**Data** – PostgreSQL, Redis"],
    ["**Data** | Redis, PostgreSQL", "**Data** | PostgreSQL, Redis"],
    ["**Data:** Redis, PostgreSQL", "**Data:** PostgreSQL, Redis"],
    ["**Data**: Redis, PostgreSQL", "**Data**: PostgreSQL, Redis"],
    ["- Data — Redis, PostgreSQL", "- Data — PostgreSQL, Redis"],
    ["Data | Redis, PostgreSQL", "Data | PostgreSQL, Redis"],
    ["- Redis, PostgreSQL", "- PostgreSQL, Redis"],
    ["**Redis**, PostgreSQL", "PostgreSQL, **Redis**"],
  ])("%s", (before, after) => {
    expect(skills(before)).toBe(after);
  });

  it("leaves a sentence alone", () => {
    const line = "Works daily with Redis, Docker and PostgreSQL, in production.";
    expect(skills(line)).toBe(line);
  });

  it("the guard catches a displaced separator", () => {
    expect(sameContent("## SKILLS\n**Data** — Redis, PostgreSQL", "## SKILLS\n**Data** PostgreSQL, — Redis")).toBe(false);
  });
});

describe("skills he lists in another of his own CVs", () => {
  const AI = "# T\n## SKILLS\n**AI** — LangGraph, RAG\n**Cloud** — AWS, Docker\n## EXPERIENCE\n- Built things";
  const BACKEND = "# T\n## SKILLS\n**Cloud** — Kubernetes, Terraform\nLearning: Rust\n## EXPERIENCE\n- Sat next to a Kafka team";

  it("takes only a term from another CV's skills section, never a weak claim or an experience line", () => {
    expect(ownStatedSkills(["Kubernetes", "Rust", "Kafka", "Java"], [AI, BACKEND])).toEqual(["Kubernetes"]);
  });

  it("infers nothing: PostgreSQL does not add SQL", () => {
    expect(ownStatedSkills(["SQL"], ["## SKILLS\nPostgreSQL, MySQL"])).toEqual([]);
  });

  it("adds it to the line of its kind, moves it forward and reports the rest as missing", () => {
    const out = finishCv(AI, { matched: ["Docker"], missing: ["Kubernetes", "Java"] }, [AI, BACKEND]);
    expect(out.markdown).toContain("**Cloud** — Docker, Kubernetes, AWS");
    expect(out.markdown).not.toContain("Java");
    expect(out.matched).toEqual(["Docker", "Kubernetes"]);
    expect(out.missing).toEqual(["Java"]);
  });

  it("opens a new line when no line holds that kind, and changes nothing with no skills section", () => {
    expect(addSkills("## SKILLS\n**AI** — LangGraph, RAG\n\n## X", ["Kubernetes"])).toBe("## SKILLS\n**AI** — LangGraph, RAG\n**Also:** Kubernetes\n\n## X");
    const none = finishCv("# T\n## EXPERIENCE", { matched: [], missing: ["Kubernetes"] }, [BACKEND]);
    expect(none).toEqual({ markdown: "# T\n## EXPERIENCE", matched: [], missing: ["Kubernetes"] });
  });
});

describe("rendered text", () => {
  const text = (md: string): string => markdownToAtsHtml(md).split("<body>")[1]!.replace(/<[^>]*>/g, "");

  it("prints contact addresses instead of hiding them behind labels", () => {
    const t = text("# T P\n[Email](mailto:t@example.com) | [LinkedIn](https://www.linkedin.com/in/tp/) | [Portfolio](https://tp.dev) | [t@x.nl](mailto:t@x.nl)\n## WORK\n- Built [Acme](https://acme.example)");
    expect(t).toContain("t@example.com | linkedin.com/in/tp | Portfolio: tp.dev | t@x.nl");
    expect(t).toContain("Built Acme\n");
  });

  it("escapes text that looks like markup and keeps entities", () => {
    const html = markdownToAtsHtml("- Cut p95 to <200ms & returned List<String> in R&amp;D");
    expect(html).toContain("<li>Cut p95 to &lt;200ms &amp; returned List&lt;String&gt; in R&amp;D</li>");
  });

  it("drops comments, rules and layout tags, and prints autolinks", () => {
    const t = text('<!-- private\nnote -->\n<div align="center">\n# T\n</div>\n---\n<t@example.com>');
    expect(t).not.toMatch(/private|note|div|---/);
    expect(t).toContain("t@example.com");
  });

  it("keeps an indented continuation inside its bullet, has no letter-spacing, titles the file with the name", () => {
    const html = markdownToAtsHtml("# Test Person\n- one\n  two\n- three");
    expect(html).toContain("<li>one two</li>");
    expect(html).not.toContain("letter-spacing");
    expect(html).toContain("<title>Test Person</title>");
  });
});

const MD = "# T P\n## SKILLS\n**Data** — PostgreSQL, Redis\n## EXPERIENCE\n### Engineer\n## EDUCATION";
const PDF_TEXT = "T P t@example.com +31 612345678 linkedin.com/in/tp SKILLS Data — PostgreSQL, Redis EXPERIENCE Engineer Jan 2023 – Present EDUCATION 2016 - 2020";

describe("checkReadiness", () => {
  const run = (over: Partial<Parameters<typeof checkReadiness>[0]> = {}) => checkReadiness({ pdfText: PDF_TEXT, markdown: MD, bytes: 40_960, pages: 2, matched: ["PostgreSQL", "Redis"], ...over });

  it("passes a readable CV and stores no personal data", () => {
    const r = run();
    expect(r).toEqual({ problems: [], pages: 2, kb: 40, dateRanges: 2, skills: 2 });
    expect(JSON.stringify(r)).not.toMatch(/example|612345678|linkedin/);
  });

  it.each([
    ["no email address in the text", { pdfText: PDF_TEXT.replace("t@example.com", "Email") }],
    ["no phone number in the text", { pdfText: PDF_TEXT.replace("+31 612345678", "") }],
    ["no LinkedIn or GitHub address in the text", { pdfText: PDF_TEXT.replace("linkedin.com/in/tp", "LinkedIn") }],
    ["no education section heading", { markdown: MD.replace("## EDUCATION", "") }],
    ["no skills section heading", { pdfText: PDF_TEXT.replace("SKILLS ", "") }],
    ["no employment date ranges read", { pdfText: PDF_TEXT.replace("Jan 2023 – Present", "").replace("2016 - 2020", "") }],
    ["file over 2.5 MB", { bytes: 3_000_000 }],
    ["4 pages", { pages: 4 }],
    ["1 matched skills not readable", { matched: ["PostgreSQL", "Kubernetes"] }],
    ["spaces between letters", { pdfText: `${PDF_TEXT} S U M M A R Y` }],
    ["markup left in the text", { pdfText: `${PDF_TEXT} **bold**` }],
    ["separator out of place in a skills line", { markdown: MD.replace("— PostgreSQL, Redis", "PostgreSQL, — Redis") }],
  ])("names the problem: %s", (problem, over) => {
    expect(run(over).problems).toEqual([problem]);
  });
});

describe("tailorForRow readiness and rebuild", () => {
  const profile = { id: "p1" } as JobSearchProfile;
  const OLD = JSON.stringify({ matchedSkills: ["Redis"], missingSkills: [], tailored: true });
  const row = (ats_json: string | null) => ({ id: "abcdef12-0", company: "Acme", title: "Eng", track: "ai", description: "We need PostgreSQL and Redis engineers for our data platform team in Utrecht.", ats_json });
  const mk = (over: Partial<TailorDeps> = {}) => ({
    tailor: vi.fn(async () => ({ success: true, tailoredMarkdown: MD, matchedSkills: ["Redis"], missingSkills: [], initialOverlapRatio: 0.5, track: "ai" })),
    render: async () => Buffer.from("pdf"),
    pdfText: async () => PDF_TEXT,
    pdfPages: async () => 1,
    fileExists: async () => true,
    writeFile: vi.fn(async () => undefined),
    recordAts: vi.fn(async () => undefined),
    recordFailure: vi.fn(async () => undefined),
    recordOutcome: vi.fn(async () => undefined),
    ...over,
  });

  it("stores the readiness record, and it survives a round trip", async () => {
    const deps = mk({ fileExists: async () => false });
    const out = await tailorForRow(deps, row(null), profile, "/a", { left: 1 });
    expect(out).toMatchObject({ cvFormat: CV_FORMAT, readiness: { problems: [], pages: 1 } });
    expect(parseAts(JSON.stringify(out))).toEqual(out);
    expect(needsRebuild(out)).toBe(false);
  });

  it("rebuilds an older CV over its file, only when asked", async () => {
    const plain = mk();
    await tailorForRow(plain, row(OLD), profile, "/a", { left: 1 });
    expect(plain.tailor).not.toHaveBeenCalled();
    const deps = mk();
    const out = await tailorForRow(deps, row(OLD), profile, "/a", { left: 1 }, { rebuildOld: true });
    expect(deps.writeFile).toHaveBeenCalledTimes(1);
    expect(out?.cvFormat).toBe(CV_FORMAT);
  });

  it("a failed rebuild keeps the old CV and its status, and is not tried again", async () => {
    const deps = mk({ tailor: vi.fn(async () => ({ success: false, matchedSkills: [], missingSkills: [], initialOverlapRatio: 0, error: "claim guard: Rust" })) });
    const out = await tailorForRow(deps, row(OLD), profile, "/a", { left: 1 }, { rebuildOld: true });
    expect(out).toMatchObject({ tailored: true, matchedSkills: ["Redis"], rebuild: "failed claim guard: Rust" });
    expect(deps.writeFile).not.toHaveBeenCalled();
    expect(deps.recordOutcome).not.toHaveBeenCalled();
    expect(deps.recordFailure).not.toHaveBeenCalled();
    expect(needsRebuild(out)).toBe(false);
  });

  it("a rebuild stopped by a dead model chain stores nothing and reports it, so the sweep stops", async () => {
    const deps = mk({ tailor: vi.fn(async () => ({ success: false, matchedSkills: [], missingSkills: [], initialOverlapRatio: 0, error: "LLM invocation failed: 429" })) });
    const out = await tailorForRow(deps, row(OLD), profile, "/a", { left: 1 }, { rebuildOld: true });
    expect(out?.tailor).toMatch(/^failed LLM invocation failed/);
    expect(deps.recordAts).not.toHaveBeenCalled();
  });
});
