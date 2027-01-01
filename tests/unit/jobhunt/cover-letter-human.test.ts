/**
 * T-162: letters that read like him and claim only what he stated. Company names are invented; the sentence
 * shapes are the ones letters used on prod in December 2026.
 */
import { describe, expect, it } from "vitest";
import { buildCoverLetter, type CoverLetterModel } from "../../../src/tools/jobhunt/cover-letter.js";
import { cutStockClosers, findStock } from "../../../src/tools/jobhunt/cover-letter-stock.js";
import { checkLetterFacts, type LetterFactContext } from "../../../src/tools/jobhunt/cover-letter-facts.js";

const CV = "Built a job pipeline on Node.js and PostgreSQL. Cut failures from 36 a sweep to 7 with jittered retries. TypeScript, Docker.";
const ctx: LetterFactContext = {
  postingCountry: "NL",
  sourceText: CV,
  postingText: "We work Agile and run Kubernetes. You connect ITSM tools.",
  companyName: "Voltway",
};
const rules = (sentence: string, c: LetterFactContext = ctx): string[] => checkLetterFacts(sentence, c).map((v) => v.rule);

describe("a skill he never stated", () => {
  it.each([
    "I have experience managing dependencies and risks using agile ways of working.",
    "I am familiar with Kubernetes and Docker.",
    "Experience with Kubernetes is part of what I bring.",
    "I can write Kubernetes operators.",
    "I deploy to Kubernetes every week.",
    "I'd bring Kubernetes knowledge.",
    "Your team needs experience with Kubernetes, which I have.",
    "Solid hands-on experience with Kubernetes and Agile is what I bring.",
    "I have not used Docker Swarm, but I have run Agile ceremonies for a team.",
    "I have built Python clients that connect services with ITSM tools.",
    "I'm well versed in Kubernetes.",
    "My experience with Kubernetes is solid.",
    "My background is in Kubernetes and Agile.",
    "I learned Kubernetes at Turicks.",
    "Kubernetes is something I have used for years.",
    "Having managed Kubernetes at scale, I know how it fails.",
  ])("is a fact violation: %s", (s) => expect(rules(s)).toEqual(["skill"]));

  it.each([
    "I built a pipeline on Node.js and PostgreSQL and run it in Docker.",
    "Your platform runs on Kubernetes, and I have built the deploy side of a system like it.",
    "I built deploy checks that your Kubernetes platform would also need.",
    "I have not used Kubernetes in production.",
    "You will need experience with Kubernetes and Agile.",
    "This position asks for experience in Kubernetes.",
    "Voltway is looking for experience with Kubernetes and Agile.",
    "Voltway’s posting asks for experience in Kubernetes.",
    "Experience with Kubernetes is listed as a must in the posting.",
    "Voltway wants experience with Kubernetes, and I can learn it.",
    "I can learn Kubernetes quickly.",
    "I built it on Docker, not Kubernetes.",
    "I know Voltway runs on Kubernetes, but I have not used it yet.",
    "I am keen to pick up Kubernetes and Agile.",
    "I have run Docker and I am keen to pick up Agile.",
    "I have never worked with Kubernetes.",
    "You run Kubernetes and I read the posting closely.",
  ])("is not one when he states it, or the sentence is about the job: %s", (s) => expect(rules(s)).toEqual([]));

  it("reads a skill after a stated length of time as a claim too", () => {
    expect(rules("I spent two years running Kubernetes clusters.")).toContain("skill");
  });

  it("reads the finance vocabulary for a finance profile", () => {
    const finance = { ...ctx, sourceText: "Month-end close.", dictionaryName: "finance" };
    expect(rules("I have worked with IFRS reporting.", finance)).toEqual(["skill"]);
  });
});

describe("an interest he never stated", () => {
  it.each(["I have followed Voltway’s work on charging.", "I have long known Voltway as a leader.", "I have known about Voltway for years.", "I've long admired your product.", "Voltway’s charging work is something I have long admired.", "I'm a long-time admirer of Voltway."])("is a fact violation: %s", (s) =>
    expect(rules(s)).toEqual(["interest"]));

  it("leaves following a method alone", () => {
    expect(rules("I have followed the same retry rule since.")).toEqual([]);
    expect(rules("I have followed the same retry rule since.", { ...ctx, companyName: "The Ocean Cleanup" })).toEqual([]);
    expect(rules("I have followed the same testing rule since.", { ...ctx, companyName: "ING" })).toEqual([]);
    expect(rules("I followed the instructions in your posting.")).toEqual([]);
    expect(rules("I have followed ING closely.", { ...ctx, companyName: "ING" })).toEqual(["interest"]);
  });
});

const BODY = [
  "The sweep kept failing because one job board limited how fast we could read it. I stopped tuning the number of workers and added retries with a random delay, and failures fell from 36 a sweep to 7. The pipeline has kept that rule since, and nobody has had to restart it by hand.",
  "That is the kind of work I want to keep doing: find out why something breaks, fix the cause, and leave it so the next person can see what happened. I write the decision down next to the code, with the test that would have caught it, so a new colleague can follow it without asking me.",
].join("\n\n");
const letterOf = (opener: string, closer = "I am happy to walk you through the code."): string =>
  ["Dear Hiring Team,", opener, BODY, closer, "Pushkar Verma"].join("\n\n");
const PLAIN = letterOf("Charging sites that drop offline need software that recovers without a person. I built that for a job pipeline on Node.js and PostgreSQL.");
const STOCK = letterOf("I am writing to apply for the backend role because it aligns with my work on Node.js and PostgreSQL.");
const CLOSER = "I would welcome the chance to discuss how my experience fits.";

function model(...replies: string[]): CoverLetterModel & { calls: { content: string }[][] } {
  const calls: { content: string }[][] = [];
  return { calls, invoke: async (messages) => ({ content: replies[Math.min(calls.push([...messages]) - 1, replies.length - 1)] }) };
}
const build = (m: CoverLetterModel) =>
  buildCoverLetter({ companyName: "Voltway", jobTitle: "Backend Engineer", jobDescription: "Own the backend.", cvText: CV, postingCountry: "NL" }, m);

describe("stock wording", () => {
  it("earns one revision that names each phrase, and the revision is used", async () => {
    const m = model(STOCK, PLAIN);
    expect(await build(m)).toMatchObject({ success: true, letter: PLAIN });
    const asked = m.calls[1]!.at(-1)!.content;
    expect(asked).toMatch(/Stock opener.*I am writing/);
    expect(asked).toMatch(/Stock fit claim.*aligns with/);
  });

  it("costs no model call when the letter is plain", async () => {
    const m = model(PLAIN);
    expect((await build(m)).success).toBe(true);
    expect(m.calls).toHaveLength(1);
  });

  it("never costs the letter when the revision still has it", async () => {
    expect(await build(model(STOCK, STOCK))).toMatchObject({ success: true, letter: STOCK });
  });

  it("keeps a clean first draft when the revision comes back empty or as slop", async () => {
    expect(await build(model(STOCK, ""))).toMatchObject({ success: true, letter: STOCK });
    expect(await build(model(STOCK, PLAIN.replace("find out", "delve into")))).toMatchObject({ success: true, letter: STOCK });
  });

  it("cuts a stock closing sentence in code when the revision keeps it", async () => {
    const withCloser = PLAIN.replace("I am happy to walk you through the code.", CLOSER);
    const out = await build(model(withCloser, withCloser));
    expect(out.success).toBe(true);
    expect(out.letter).not.toContain("welcome the chance");
    expect(out.letter).toContain("Pushkar Verma");
  });

  it("cuts the closer from a letter written again for its facts", async () => {
    const long = PLAIN.replace("I am happy to walk you through the code.", CLOSER);
    const lie = "I have run Kubernetes clusters for a bank and kept them healthy through many releases with the same small team.";
    const wholeLie = ["Dear Hiring Team,", ...Array<string>(3).fill(`${lie} ${lie}`), CLOSER, "Pushkar Verma"].join("\n\n");
    const m = model(wholeLie, wholeLie, long);
    const out = await build(m);
    expect(m.calls).toHaveLength(3);
    expect(m.calls[2]!.some((c) => c.content.includes("welcome the chance"))).toBe(false);
    expect(out.success).toBe(true);
    expect(out.letter).not.toContain("welcome the chance");
  });

  it.each(["Thanks for reading, looking forward to hearing from you.", "Would welcome the chance to discuss it.", CLOSER, "I look forward to discussing this."])(
    "knows the closer: %s", (s) => expect(findStock(s).map((v) => v.rule)).toEqual(["Stock closer"]));

  it("leaves a body sentence about users alone", () => {
    const body = "Users love talking to the support bot I built, and it gave every request a chance to retry.";
    expect(cutStockClosers(PLAIN.replace("I am happy to walk you through the code.", body))).toContain(body);
  });

  it("drops a letter that still has an inflected banned word, as for the base word", async () => {
    const r = await build(model(PLAIN.replace("I built that", "I leveraged that")));
    expect(r).toMatchObject({ success: false, kind: "slop" });
  });

  it("catches a banned word in another form, which the exact list missed", async () => {
    const m = model(PLAIN.replace("I built that", "I leveraged that"), PLAIN);
    await build(m);
    expect(m.calls[1]!.at(-1)!.content).toContain("leveraged");
  });
});
