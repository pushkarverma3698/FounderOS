/**
 * T-165: a Greenhouse-style form with separate Degree, Discipline, School and End date year fields and a
 * Current company field is filled from the one combined highest_degree answer and the title-employer answer.
 * A profile without the value leaves each field a question. All values are fake.
 */
import { describe, expect, it } from "vitest";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import { answerSourceOf, isTrustedAnswer } from "../../../src/tools/jobhunt/answer-source.js";
import { parseDossierMarkdown } from "../../../src/tools/jobhunt/candidate-dossier.js";
import { buildFormFillPlan, type ScrapedField } from "../../../src/tools/jobhunt/form-brain.js";
import { degreeLevelOf, parseHighestDegree } from "../../../src/tools/jobhunt/education-answer.js";

const profile = (answers: ApplyProfile["answers"] = {}): ApplyProfile => ({
  first_name: "Test", last_name: "Candidate", email: "test@example.test", phone: "+31 6 12345678", answers,
});
const field = (label: string, type: ScrapedField["type"] = "text", options?: readonly string[]): ScrapedField => ({
  selector: `#f-${label.replace(/\W/g, "")}`, type, label, required: true, options,
});
const one = (f: ScrapedField, p: ApplyProfile, dossier?: ReturnType<typeof parseDossierMarkdown>) =>
  buildFormFillPlan([f], p, {}, dossier)[0]!;

const FULL = profile({ highest_degree: "B.Tech in Computer Science, Example Institute of Technology, 2019", current_company: "Example BV" });

describe("parseHighestDegree", () => {
  it("splits degree, discipline, school and year", () => {
    expect(parseHighestDegree("B.Tech in Computer Science, Example Institute of Technology, 2019")).toEqual({
      degree: "B.Tech", discipline: "Computer Science", school: "Example Institute of Technology", year: "2019",
    });
  });
  it("splits the form the dossier template writes", () => {
    expect(parseHighestDegree("B.Tech Computer Science")).toEqual({ degree: "B.Tech", discipline: "Computer Science" });
  });
  it("reads the long degree spelling without garbling the discipline", () => {
    expect(parseHighestDegree("Bachelor of Science in Computer Science, Example University, 2019")).toEqual({
      degree: "Bachelor of Science", discipline: "Computer Science", school: "Example University", year: "2019",
    });
    expect(parseHighestDegree("Master of Science (MSc) in Data Science, Uni College, 2021")).toEqual({
      degree: "Master of Science", discipline: "Data Science", school: "Uni College", year: "2021",
    });
  });
  it("takes the end of a date range as the graduation year and keeps it out of the school", () => {
    expect(parseHighestDegree("B.Tech in CS, XYZ University (2015-2019)")).toEqual({ degree: "B.Tech", discipline: "CS", school: "XYZ University", year: "2019" });
    expect(parseHighestDegree("B.Tech in CS, XYZ Institute, 2015 - 2019")).toMatchObject({ school: "XYZ Institute", year: "2019" });
  });
  it("gives no year when several unrelated years are named", () => {
    expect(parseHighestDegree("B.Tech in CS, XYZ University, 2015, 2019").year).toBeUndefined();
  });
  it("never invents a part the text lacks", () => {
    expect(parseHighestDegree("Bachelor's degree")).toEqual({ degree: "Bachelor's degree" });
    expect(parseHighestDegree("something unrecognisable")).toEqual({});
  });
  it("maps listed synonyms to one level", () => {
    for (const s of ["Bachelor", "BSc", "B.Sc.", "B.Tech", "Bachelor of Science"]) expect(degreeLevelOf(s)).toBe("bachelor");
    expect(degreeLevelOf("Master of Science")).toBe("master");
    expect(degreeLevelOf("Gibberish")).toBeNull();
  });
});

describe("separate education fields fill from a combined highest_degree", () => {
  it("fills Degree (select) by a listed synonym", () => {
    const a = one(field("Degree", "select", ["Select...", "High School", "Associate's Degree", "Bachelor's Degree", "Master's Degree"]), FULL);
    expect(a).toMatchObject({ kind: "choose", option: "Bachelor's Degree" });
  });
  it("leaves a Degree select open when no option matches", () => {
    expect(one(field("Degree", "select", ["Diploma", "Doctorate"]), FULL).kind).toBe("ask");
  });
  it("fills Discipline, School, End date year and Current company", () => {
    expect(one(field("Discipline"), FULL)).toMatchObject({ kind: "value", value: "Computer Science" });
    expect(one(field("School"), FULL)).toMatchObject({ kind: "value", value: "Example Institute of Technology" });
    expect(one(field("End date year"), FULL)).toMatchObject({ kind: "value", value: "2019" });
    expect(one(field("Current company"), FULL)).toMatchObject({ kind: "value", value: "Example BV" });
  });
  it("fills End date year and Discipline selects from their option lists", () => {
    expect(one(field("End date year", "select", ["2018", "2019", "2020"]), FULL)).toMatchObject({ kind: "choose", option: "2019" });
    expect(one(field("Discipline", "select", ["Computer Science", "Biology"]), FULL)).toMatchObject({ kind: "choose", option: "Computer Science" });
  });
  it("every fill has a recognised, trusted answer source", () => {
    for (const label of ["Degree", "Discipline", "School", "End date year", "Current company", "Preferred name", "Nationality"]) {
      const a = one(field(label), { ...FULL, answers: { ...FULL.answers, fact_sheet: { nationality: "Fakeland" } } });
      expect(a.kind).not.toBe("ask");
      expect(answerSourceOf(a.why)).not.toBe("unknown");
      expect(isTrustedAnswer({ label, source: answerSourceOf(a.why), confidence: a.kind === "ask" ? 0 : a.confidence })).toBe(true);
    }
  });
  it("leaves every field open when the profile lacks the value", () => {
    const bare = profile({});
    for (const label of ["Degree", "Discipline", "School", "End date year", "Current company"]) {
      expect(one(field(label), bare).kind).toBe("ask");
    }
  });
  it("does not invent a school or year the combined answer lacks", () => {
    const partial = profile({ highest_degree: "B.Tech Computer Science" });
    expect(one(field("Discipline"), partial)).toMatchObject({ kind: "value", value: "Computer Science" });
    expect(one(field("School"), partial).kind).toBe("ask");
    expect(one(field("End date year"), partial).kind).toBe("ask");
  });
  it("keeps an explicit university answer ahead of the parsed one", () => {
    expect(one(field("School"), profile({ highest_degree: "B.Tech, Parsed University, 2019", university: "Stored University" }))).toMatchObject({ value: "Stored University" });
  });
});

describe("current company, preferred name, nationality", () => {
  it("takes the current company from the dossier title-employer answer", () => {
    const d = parseDossierMarkdown("- **Current or most recent job title and employer**: QA Engineer at Sample Corp\n");
    expect(one(field("Current company"), profile({}), d)).toMatchObject({ kind: "value", value: "Sample Corp" });
  });
  it("fills preferred name from the profile first name, and nothing when unset", () => {
    expect(one(field("Preferred name"), profile({}))).toMatchObject({ kind: "value", value: "Test" });
    expect(one(field("Preferred first name"), profile({}))).toMatchObject({ kind: "value", value: "Test" });
  });
  it("fills nationality from the dossier and leaves it open without one", () => {
    const d = parseDossierMarkdown("- **Nationality**: Fakeland\n");
    expect(one(field("Nationality"), profile({}), d)).toMatchObject({ kind: "value", value: "Fakeland" });
    expect(one(field("Nationality"), profile({})).kind).toBe("ask");
  });
});

describe("privacy acknowledgement", () => {
  const box = field("I acknowledge the privacy policy and consent to processing of my personal data", "checkbox", ["I acknowledge"]);
  it("is ticked only from a question-bank consent answer", () => {
    const withBank = profile({});
    withBank.question_bank = { [box.label]: "Yes" };
    expect(one(box, withBank)).toMatchObject({ kind: "choose", option: "I acknowledge" });
  });
  it("stays open, as a missing profile key, when no consent answer exists", () => {
    expect(one(box, profile({}))).toMatchObject({ kind: "ask" });
  });
});
