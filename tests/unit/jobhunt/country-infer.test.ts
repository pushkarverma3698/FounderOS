/**
 * T-50: postings whose location field names no place. Fixtures are trimmed from
 * real unknown-country rows (company names and personal data removed).
 */
import { describe, it, expect } from "vitest";
import { inferCountry } from "../../../src/tools/jobhunt/country-infer.js";
import { PUSHKAR_PROFILE } from "../../../src/tools/jobhunt/profile-config.js";

const profile = PUSHKAR_PROFILE;
const infer = (title: string, description: string, location = "") =>
  inferCountry({ title, description, location, profile });

describe("inferCountry: reads what the ad says", () => {
  const cases: Array<[string, string, string, string, string?]> = [
    ["title names a foreign country", "Senior Forward Deployed Engineer - Canada", "Fully remote and global team.", "other", "Remote"],
    ["escaped HTML, Location label, one NL country", "Platform Engineer", "&lt;h3&gt;Location&lt;/h3&gt;&lt;p&gt;Location: Amsterdam, Netherlands&lt;/p&gt;", "NL"],
    ["foreign label in the body stays a question", "C++ Software Engineer", "<p><strong>Remote (UK-based) | Full-Time</strong></p><p>About us</p>", "unknown", "Remote"],
    ["body names only Bangalore", "Data Engineer", "You will join our Bangalore engineering centre and work onsite.", "IN"],
    ["body names only Rotterdam", "Backend Engineer", "Our team sits in Rotterdam, hybrid three days a week.", "NL"],
    ["title names a Dutch city", "Support Engineer (Utrecht)", "Help customers.", "NL"],
    ["feed location blank, title names Germany", "Account Executive Germany", "Sell.", "other"],
    ["location label names India", "SRE", "<p>Location: Hyderabad, India</p>", "IN"],
  ];
  it.each(cases)("%s", (_n, title, desc, want, loc) => {
    expect(infer(title, desc, loc ?? "")).toBe(want);
  });
});

describe("inferCountry: never asserts a wrong country", () => {
  it("office list across countries stays unknown", () => {
    expect(infer("Backend Engineer", "We have offices in Dublin, London, New York, Amsterdam and Berlin.")).toBe("unknown");
  });
  it("a foreign country in a body label stays a question, not a verdict", () => {
    expect(infer("Engineer", "This role is based in Germany.")).toBe("unknown");
  });
  it("two target markets in one ad stay unknown", () => {
    expect(infer("Engineer", "Work from Amsterdam or Bangalore.")).toBe("unknown");
  });
  it("a silent ad stays unknown: board markets are not a country", () => {
    expect(infer("Engineer", "Build things in Go.")).toBe("unknown");
  });
  it("global remote with no place stays unknown", () => {
    expect(infer("Engineer", "Fully remote team, choose where you live. Join us.", "Remote")).toBe("unknown");
  });
  it("Indiana is not India, the pronoun us is not the US", () => {
    expect(infer("Engineer", "Join us in Indiana.", "")).toBe("unknown");
  });
  it("a remote or region-wide ad that names its HQ city does not become that country", () => {
    expect(infer("Backend Engineer", "We are a fully remote company with our HQ in Amsterdam. Work from anywhere.", "")).toBe("unknown");
    expect(infer("Data Engineer", "Hiring across EMEA; our engineering hub is in Bangalore.", "")).toBe("unknown");
  });
  it("verifier cases from prod: title market, remote HQ, labelled foreign city", () => {
    expect(infer("Senior Solutions Architect, APJC (Developer Platform) - India Market", "This role is based in Singapore and supports customers across India and APJC.", "Hybrid")).toBe("unknown");
    expect(infer("Senior Data Engineer", "All Your BI is a remote-first data agency based in Rotterdam.", "")).toBe("unknown");
    expect(infer("Backend Engineer", "Location: Boston, MA. Relocation help if you move to our Amsterdam office.", "")).toBe("unknown");
  });
  it("an EU/UK remote title stays unknown, a UK-only title stays other", () => {
    expect(infer("Software Engineer, Backend/Funds Transfer *EU/UK remote*", "Join our team.", "Remote")).toBe("unknown");
    expect(infer("Sr Forward Deployed Engineer - UK", "Join our team.", "")).toBe("other");
  });
  it("a location the feed already read is returned untouched", () => {
    expect(infer("Engineer", "Offices in Berlin.", "Amsterdam, Netherlands")).toBe("NL");
  });
});

describe("inferCountry: a place word that starts a company name is not where the role is", () => {
  it.each([
    "Senior Engineer, Boston Consulting Group",
    "Platform Engineer - Austin Capital",
  ])("%s stays unknown", (title) => {
    expect(infer(title, "Join our team.")).toBe("unknown");
  });
  it.each([
    "Backend Engineer - Canada",
    "Backend Engineer (London)",
    "Backend Engineer, London Office",
    "Backend Engineer - New York City",
    "Backend Engineer - Berlin Germany",
  ])("%s still reads as another country", (title) => {
    expect(infer(title, "Join our team.")).toBe("other");
  });
});
