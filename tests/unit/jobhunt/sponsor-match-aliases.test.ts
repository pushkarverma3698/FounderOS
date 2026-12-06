/**
 * T-62: employers that the IND register lists under a local entity name
 * ("Capgemini Nederland B.V.") or a legal name ("Coöperatieve Rabobank U.A.")
 * used to come back `uncertain`. Every case below is hand-checked against the
 * committed register; the negatives pin the no-false-sponsor bar.
 */
import { describe, it, expect } from "vitest";
import { buildSponsorIndex, matchSponsor } from "../../../src/tools/jobhunt/sponsor-match.js";
import { getSponsorIndex } from "../../../src/tools/jobhunt/sponsor-registry.js";

const index = buildSponsorIndex([
  "Capgemini Nederland B.V.",
  "Thermo Fisher Scientific B.V.",
  "Hempel (The Netherlands) B.V.",
  "Aage Hempel Netherlands B.V.",
  "Centric Netherlands B.V.",
  "Data-Centric Engineering B.V.",
  "Coöperatieve Rabobank U.A.",
  "ING Bank N.V.",
  "Intel 471 Europe B.V.",
  "Planet Payment Netherlands B.V.",
  "Hitachi Energy The Netherlands B.V.",
  "Stage Entertainment Nederland Producties B.V.",
  "Sopra Steria Benelux",
  "Sopra Steria Nederland B.V.",
]);

describe("local-entity suffix", () => {
  it.each([
    ["Capgemini", "Capgemini Nederland B.V."],
    ["Capgemini Netherlands", "Capgemini Nederland B.V."],
    ["Hempel", "Hempel (The Netherlands) B.V."],
    ["Centric", "Centric Netherlands B.V."],
  ])("%s -> sponsor", (name, registered) => {
    const m = matchSponsor(name, index);
    expect(m.verdict).toBe("sponsor");
    expect(m.registered_name).toBe(registered);
  });

  it("two group entities under one name still resolve to the group", () => {
    expect(matchSponsor("Sopra Steria", index).verdict).toBe("sponsor");
  });

  it.each(["Intel", "Planet", "Hitachi", "Stage", "Aage"])("%s stays uncertain or not-sponsor", (name) => {
    expect(matchSponsor(name, index).verdict).not.toBe("sponsor");
  });
});

describe("feed junk and aliases", () => {
  it("drops a leading company-registry number", () => {
    expect(matchSponsor("200510503Z Thermo Fisher Scientific Pte. Ltd.", index).verdict).toBe("sponsor");
  });
  it("alias table maps a brand to its legal register name", () => {
    expect(matchSponsor("Rabobank", index)).toMatchObject({ verdict: "sponsor", registered_name: "Coöperatieve Rabobank U.A." });
    expect(matchSponsor("ING", index).registered_name).toBe("ING Bank N.V.");
  });
  it("an alias whose target is not in the register gives nothing", () => {
    expect(matchSponsor("Rabobank", buildSponsorIndex(["Adyen N.V."])).verdict).not.toBe("sponsor");
  });
});

describe("sample of 30 uncertain employers on the real register", () => {
  const real = getSponsorIndex();
  const sponsors = ["Akamai Technologies", "Anaplan", "Boeing", "Capgemini", "FactSet", "Gartner", "LinkedIn", "ServiceNow", "Stripe", "Twilio", "Zscaler", "Rabobank", "Experian", "SurveyMonkey", "Unilever", "Robeco"];
  const notSure = ["Hitachi", "Planet", "Swift", "Stage", "Lemon.io", "Lookout", "Fidelity", "Third Bridge", "Wide and Wise", "Private Equity Insights", "The Sharing Group", "HG International b.v.", "Smith+Nephew", "Gsk"];
  it.each(sponsors)("%s is a sponsor", (n) => expect(matchSponsor(n, real).verdict).toBe("sponsor"));
  it.each(notSure)("%s is never a sponsor", (n) => expect(matchSponsor(n, real).verdict).not.toBe("sponsor"));
});
