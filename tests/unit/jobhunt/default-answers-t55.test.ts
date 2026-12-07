/**
 * T-55: the common required questions that sent rows to needs_you. The referral question has a signed-off default;
 * state, postal code, nationality, years and Dutch level answer only from a stored fact. All values are fake.
 */
import { describe, expect, it } from "vitest";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import { answerSourceOf, isTrustedAnswer } from "../../../src/tools/jobhunt/answer-source.js";
import { lookupLearnedAnswer } from "../../../src/tools/jobhunt/candidate-dossier.js";
import { factCategoryOf } from "../../../src/tools/jobhunt/fact-sheet.js";
import { buildFormFillPlan, type ScrapedField } from "../../../src/tools/jobhunt/form-brain.js";

const profile = (answers: ApplyProfile["answers"] = {}): ApplyProfile => ({
  first_name: "Test", last_name: "Candidate", email: "test@example.test", phone: "+31 6 12345678", answers,
});
const field = (label: string, type: ScrapedField["type"] = "text", options?: readonly string[]): ScrapedField => ({
  selector: `#f-${label.length}`, type, label, required: true, options,
});
const one = (f: ScrapedField, p: ApplyProfile) => buildFormFillPlan([f], p)[0]!;
const out = (a: ReturnType<typeof one>): string => (a.kind === "value" ? a.value : a.kind === "choose" ? a.option : a.kind);

const empty = profile();
const sheet = profile({
  years_experience: 6,
  fact_sheet: { address_state: "Noord-Test", postal_code: "1234 AB", nationality: "Fakeland", dutch_level: "No" },
});

describe("how did you hear: default when no referral source is stored", () => {
  it.each([
    "How did you hear about us?*",
    "How did you hear about this job?*",
    "How did you learn about this job?*",
    "How did you hear about the opportunity?*",
    "Where did you hear about us?",
  ])("%s -> company website in a text box", (label) => {
    const a = one(field(label), empty);
    expect(out(a)).toBe("Company website");
    expect(isTrustedAnswer({ label, source: answerSourceOf(a.why), confidence: a.kind === "value" ? a.confidence : 0 })).toBe(true);
  });

  it("picks LinkedIn when the list has it", () => {
    expect(out(one(field("How did you hear about us?", "select", ["Company website", "LinkedIn", "Other"]), empty))).toBe("LinkedIn");
  });

  it("picks the website option when there is no LinkedIn", () => {
    expect(out(one(field("How did you hear about us?", "select", ["Company website", "Friend", "Other"]), empty))).toBe("Company website");
  });

  it("asks when no option fits, and never answers an open-source question", () => {
    expect(one(field("How did you hear about us?", "select", ["Friend", "Event"]), empty).kind).toBe("ask");
    expect(one(field("Which open source projects have you contributed to?"), empty).kind).toBe("ask");
  });

  it("a stored referral source still wins", () => {
    expect(out(one(field("How did you hear about us?"), profile({ referral_source: "A friend" })))).toBe("A friend");
  });
});

describe("fact-sheet-only answers", () => {
  it.each([
    ["State*", "Noord-Test"],
    ["State/Province*", "Noord-Test"],
    ["Zip/Postal Code*", "1234 AB"],
    ["Postal Code*", "1234 AB"],
    ["Nationality", "Fakeland"],
    ["Nationality *", "Fakeland"],
    ["How many years of experience do you have?", "6"],
    ["Spreek je vloeiend Nederlands? / Do you speak Dutch fluently? *", "No"],
    ["Do you speak Dutch?", "No"],
  ])("%s -> %s", (label, expected) => {
    const a = one(field(label), sheet);
    expect(out(a)).toBe(expected);
    expect(isTrustedAnswer({ label, source: answerSourceOf(a.why), confidence: a.kind === "value" || a.kind === "choose" ? a.confidence : 0 })).toBe(true);
  });

  it("Dutch yes/no radio takes the stored No", () => {
    expect(out(one(field("Do you speak Dutch fluently?", "radio-group", ["Yes", "No"]), sheet))).toBe("No");
  });

  it.each(["State*", "Zip/Postal Code*", "Nationality", "Do you speak Dutch fluently? *", "How many years of experience do you have?"])(
    "%s stays an ask when the fact sheet has no value",
    (label) => {
      expect(one(field(label), empty).kind).toBe("ask");
    },
  );

  it("unknown labels are still refused", () => {
    expect(one(field("What is your favourite colour?"), sheet).kind).toBe("ask");
  });
});

describe("T-76: learn phrases only mean the referral question", () => {
  it.each(["Where did you learn to code?", "How did you learn to program?", "Where did you learn Python?"])("%s is not a referral question", (label) => {
    expect(lookupLearnedAnswer(label, undefined, {} as ApplyProfile)).toBeNull();
    expect(one(field(label), empty).kind).toBe("ask");
  });

  it.each(["How did you learn about this job?", "Where did you learn about this position?", "How did you learn about us?"])("%s still gets the default", (label) => {
    expect(out(one(field(label), empty))).toBe("Company website");
  });
});

describe("T-76: learn phrases only mean the referral question", () => {
  it.each(["Where did you learn to code?", "How did you learn to program?", "Where did you learn Python?"])("%s is not a referral question", (label) => {
    expect(lookupLearnedAnswer(label, undefined, {} as ApplyProfile)).toBeNull();
    expect(one(field(label), empty).kind).toBe("ask");
  });

  it.each(["How did you learn about this job?", "Where did you learn about this position?", "How did you learn about us?"])("%s still gets the default", (label) => {
    expect(out(one(field(label), empty))).toBe("Company website");
  });
});

describe("review findings on PR 1465", () => {
  it("the referral default never fires on the bare word source", () => {
    expect(lookupLearnedAnswer("Which source control system do you use?", undefined, {} as ApplyProfile)).toBeNull();
    expect(one(field("Which source control system do you use?"), empty).kind).toBe("ask");
  });

  it("Dutch postal code is a postal code, not a Dutch level", () => {
    expect(factCategoryOf("Dutch postal code")?.key).toBe("postal_code");
  });

  it.each(["Do you have a Dutch bank account?", "Dutch BSN number", "Are you based in the Dutch market?"])("%s is not a Dutch level question", (label) => {
    expect(factCategoryOf(label)?.key).not.toBe("dutch_level");
    expect(one(field(label), sheet).kind).toBe("ask");
  });

  it.each(["Do you speak Dutch?", "Dutch language level", "Spreek je vloeiend Nederlands?", "Dutch proficiency"])("%s is a Dutch level question", (label) => {
    expect(factCategoryOf(label)?.key).toBe("dutch_level");
  });
});
