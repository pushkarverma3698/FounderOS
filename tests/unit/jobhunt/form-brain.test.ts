import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import {
  buildDefaultDossierMarkdown,
  lookupLearnedAnswer,
  matchChoiceOption,
  normalizeQuestionKey,
  parseDossierMarkdown,
  recordLearnedAnswer,
} from "../../../src/tools/jobhunt/candidate-dossier.js";
import {
  answerSourceOf,
  isTrustedAnswer,
} from "../../../src/tools/jobhunt/answer-source.js";
import { routeLane } from "../../../src/tools/jobhunt/apply-lane.js";
import {
  buildFormFillPlan,
  chooseEligibility,
  ELIGIBILITY_CONFIDENCE_FLOOR,
  isEligibilityField,
  scoreEligibilityOption,
  summariseFormPlan,
  type ScrapedField,
} from "../../../src/tools/jobhunt/form-brain.js";

const PUSHKAR_PROFILE: ApplyProfile = {
  first_name: "Pushkar",
  last_name: "Verma",
  email: "pushkar3698@gmail.com",
  phone: "+91 97792 60517",
  linkedin: "https://www.linkedin.com/in/pushkar-verma-809155234",
  website: "https://github.com/pushkarverma3698",
  answers: {
    location_city: "Mohali",
    location_country: "India",
    work_authorization: "requires-sponsorship",
    salary_floor_eur_year: 52284,
    years_experience: 3.5,
    notice_period_days: 0,
    needs_relocation: true,
    willing_to_relocate: true,
  },
};

const TASHI_PROFILE: ApplyProfile = {
  first_name: "Tashi",
  last_name: "Goyal",
  email: "goyaltashi7@gmail.com",
  phone: "+31-616527081",
  linkedin: "linkedin.com/in/tashi-goyal",
  answers: {
    location_city: "Amsterdam",
    location_country: "Netherlands",
    work_authorization: "authorized-no-sponsorship",
    years_experience: 2.4,
    notice_period_days: 30,
  },
};

describe("candidate-dossier", () => {
  it("normalises question keys stripping required markers and punctuation", () => {
    expect(normalizeQuestionKey("What is your notice period? * (Required)")).toBe(
      "what is your notice period",
    );
    expect(normalizeQuestionKey("Wat is je opzegtermijn? (verplicht)")).toBe(
      "wat is je opzegtermijn",
    );
  });

  it("matches choice options unambiguously and returns null when ambiguous", () => {
    expect(matchChoiceOption("Yes", ["Please select", "Yes, I agree", "No"])).toBe("Yes, I agree");
    expect(matchChoiceOption("No", ["Ja", "Nee"])).toBe("Nee");
    expect(matchChoiceOption("LinkedIn", ["Company Website", "LinkedIn Job Board", "Referral"])).toBe(
      "LinkedIn Job Board",
    );
    // True negative: two options both contain "Netherlands" — refuses to guess
    expect(
      matchChoiceOption("Netherlands", [
        "Netherlands — already authorized",
        "Netherlands — requires sponsorship",
      ]),
    ).toBeNull();
  });

  it("parses facts and Q&A pairs from a candidate reference dossier markdown", () => {
    const md = [
      "# Pushkar Verma — Candidate Reference Dossier",
      "",
      "## Core Facts",
      "- **Current Company**: Turicks",
      "- **Current Title**: AI Engineer",
      "- **Highest Degree**: B.Tech Computer Science",
      "- **Referral Source**: LinkedIn",
      "",
      "## Learned Form Answers",
      "Q: Are you comfortable working in an Amsterdam hybrid setup (3 days/week)?",
      "A: Yes",
      "- **Do you have experience with PostgreSQL in production?**: Yes, 3.5 years in production",
    ].join("\n");

    const dossier = parseDossierMarkdown(md);
    expect(dossier.facts["current company"]).toBe("Turicks");
    expect(dossier.facts["current title"]).toBe("AI Engineer");

    const hybrid = lookupLearnedAnswer(
      "Are you comfortable working in an Amsterdam hybrid setup (3 days/week)? *",
      ["Yes", "No"],
      PUSHKAR_PROFILE,
      dossier,
    );
    expect(hybrid).toEqual({
      kind: "choose",
      value: "Yes",
      source: expect.stringContaining("dossier Q&A"),
    });

    const company = lookupLearnedAnswer("What is your current employer?", undefined, PUSHKAR_PROFILE, dossier);
    expect(company).toEqual({
      kind: "value",
      value: "Turicks",
      source: "dossier/profile rule (currentCompany)",
    });

    // True negative: an unknown custom question not in dossier or profile returns null
    expect(
      lookupLearnedAnswer("What is your favourite security conference?", undefined, PUSHKAR_PROFILE, dossier),
    ).toBeNull();
  });

  it("persists learned answers to both apply-profile JSON and candidate-dossier Markdown", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "dossier-test-"));
    const prevProfilePath = process.env["APPLY_PROFILE_PATH"];
    try {
      const profilePath = path.join(tmpDir, "apply-profile.json");
      await fs.writeFile(profilePath, JSON.stringify(PUSHKAR_PROFILE, null, 2));
      const { writeApplyProfile, readApplyProfile } = await import("../../../src/tools/jobhunt/apply-profile.js");
      await writeApplyProfile(PUSHKAR_PROFILE as unknown as Record<string, unknown>, profilePath);

      const starterMd = buildDefaultDossierMarkdown(PUSHKAR_PROFILE);
      expect(starterMd).toContain("Pushkar Verma");

      // Test recordLearnedAnswer against a custom profile path by setting APPLY_PROFILE_PATH
      process.env["APPLY_PROFILE_PATH"] = profilePath;
      await recordLearnedAnswer("alex-de-tech", "What is your German level?", "B1");
      const savedMd = await fs.readFile(path.join(tmpDir, "candidate-dossier-alex-de-tech.md"), "utf8");
      expect(savedMd).toContain("- **What is your German level?**: B1");
      const readBack = await readApplyProfile(profilePath);
      expect(readBack.ok).toBe(true);
    } finally {
      if (prevProfilePath === undefined) delete process.env["APPLY_PROFILE_PATH"];
      else process.env["APPLY_PROFILE_PATH"] = prevProfilePath;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("form-brain", () => {
  it("fills standard English & Dutch fields, dossier answers, and leaves unknown questions as ask", () => {
    const dossier = parseDossierMarkdown(
      "- **Current Company**: Turicks\n- **How did you hear about us?**: LinkedIn\n",
    );
    const fields: ScrapedField[] = [
      { selector: "#voornaam", type: "text", label: "Voornaam *", required: true },
      { selector: "#achternaam", type: "text", label: "Achternaam *", required: true },
      { selector: "#email", type: "email", label: "E-mailadres *", required: true },
      { selector: "#phone", type: "tel", label: "Telefoonnummer *", required: true },
      { selector: "#cv", type: "file", label: "CV *", required: true },
      { selector: "#notice", type: "text", label: "Wat is je opzegtermijn?", required: true },
      {
        selector: "#source",
        type: "select",
        label: "How did you hear about us?",
        required: false,
        options: ["Please select", "LinkedIn", "Referral"],
      },
      { selector: "#captcha", type: "captcha", label: "reCAPTCHA", required: true, isCaptcha: true },
      { selector: "#gdpr", type: "checkbox", label: "I agree to the privacy policy", required: true, isConsent: true },
      { selector: "#custom_q", type: "textarea", label: "Describe a time you debugged a race condition", required: true },
    ];

    const plan = buildFormFillPlan(
      fields,
      PUSHKAR_PROFILE,
      { resumePath: "/tmp/cv-pushkar.pdf" },
      dossier,
    );

    const summary = summariseFormPlan(plan, fields);
    expect(summary.hasCaptcha).toBe(true);
    expect(summary.filled).toBe(7);
    expect(summary.unanswered.map((u) => u.selector)).toEqual(["#gdpr", "#custom_q"]);
  });

  it("handles eligibility questions accurately for both requires-sponsorship (Pushkar) and authorized-no-sponsorship (Tashi)", () => {
    const ghEligibility: ScrapedField = {
      selector: 'input[name="work_auth"]',
      type: "radio-group",
      label: "Do you require visa sponsorship to work in the Netherlands?",
      required: true,
      options: ["Yes", "No"],
      isEligibility: true,
    };

    const pushkarChoice = chooseEligibility(ghEligibility, PUSHKAR_PROFILE);
    expect(pushkarChoice.kind).toBe("choose");
    if (pushkarChoice.kind === "choose") {
      expect(pushkarChoice.option).toBe("Yes");
      expect(pushkarChoice.confidence).toBeGreaterThanOrEqual(ELIGIBILITY_CONFIDENCE_FLOOR);
    }

    const tashiChoice = chooseEligibility(ghEligibility, TASHI_PROFILE);
    expect(tashiChoice.kind).toBe("choose");
    if (tashiChoice.kind === "choose") {
      expect(tashiChoice.option).toBe("No");
    }

    // True negative: when work_authorization is "unknown", chooseEligibility MUST return ask, never guess
    const unknownProfile: ApplyProfile = {
      ...PUSHKAR_PROFILE,
      answers: { work_authorization: "unknown" },
    };
    expect(chooseEligibility(ghEligibility, unknownProfile).kind).toBe("ask");
    expect(scoreEligibilityOption("Need sponsorship", "requires-sponsorship")).toBeGreaterThan(0.9);
  });

  it("answers Ashby's 'Do you require a visa to legally work…' Yes/No from work_authorization", () => {
    // Real Mollie (Ashby) label, scraped 2026-10-17; the scraper does not flag it as eligibility.
    const visa: ScrapedField = {
      selector: '[name="c384b593-fe20-4f59-bae8-1c83f7451920"]',
      type: "radio-group",
      label: "Do you require a visa to legally work in the country where you are applying?",
      required: true,
      options: ["Yes", "No"],
    };
    const tashi = buildFormFillPlan([visa], TASHI_PROFILE)[0]!;
    expect(tashi.kind).toBe("choose");
    if (tashi.kind === "choose") expect(tashi.option).toBe("No");
    const pushkar = buildFormFillPlan([visa], PUSHKAR_PROFILE)[0]!;
    expect(pushkar.kind).toBe("choose");
    if (pushkar.kind === "choose") expect(pushkar.option).toBe("Yes");
  });

  // Field builders keep the T-123 cases to one line per phrasing.
  const YN = ["Yes", "No"];
  const radio = (id: string, label: string, options: string[] = YN): ScrapedField => ({ selector: `#${id}`, type: "radio-group", label, required: true, options });
  const text = (id: string, label: string, type: ScrapedField["type"] = "text"): ScrapedField => ({ selector: `#${id}`, type, label, required: true });
  const select = (id: string, label: string, options: string[]): ScrapedField => ({ selector: `#${id}`, type: "select", label, required: true, options });
  const withAnswers = (base: ApplyProfile, answers: Record<string, unknown>): ApplyProfile => ({ ...base, answers: { ...base.answers, ...answers } as ApplyProfile["answers"] });
  const plan1 = (f: ScrapedField, p: ApplyProfile) => buildFormFillPlan([f], p)[0]!;
  const trusted = (a: ReturnType<typeof plan1>) =>
    isTrustedAnswer({ label: a.label, source: answerSourceOf(a.why), confidence: a.kind === "ask" ? 0 : a.confidence });
  const EU = "Do you have EU citizenship?";
  const NEG = "Is your notice period negotiable? *";
  const VISA_NL = "Do you need Visa sponsorship from your employer in order to move to the Netherlands?";

  it("T-123: answers every profile-backed phrasing with a trusted recognised source", () => {
    const profile = withAnswers(PUSHKAR_PROFILE, { auto_consent: true });
    const cases: Array<[ScrapedField, Record<string, unknown>, ApplyProfile?]> = [
      [radio("visa_nl", VISA_NL), { kind: "choose", option: "Yes" }],
      [radio("visa_nl_auth", VISA_NL), { kind: "choose", option: "No" }, TASHI_PROFILE],
      [radio("eu_cit", EU), { kind: "choose", option: "No" }],
      [text("eu_cit_text", EU), { kind: "value", value: "No" }],
      [text("loc_text", "Location"), { kind: "value", value: "Mohali, India" }],
      [select("loc_select", "Location", ["Mohali, Punjab, India", "Berlin, Germany"]), { kind: "choose", option: "Mohali, Punjab, India" }],
      [radio("notice_neg", NEG), { kind: "choose", option: "Yes" }],
      [text("notice_neg_text", NEG), { kind: "value", value: "Yes" }],
      [radio("consent_radio", "Data Consent", ["No", "Yes"]), { kind: "choose", option: "Yes" }],
      [text("consent_cb", "Data Consent", "checkbox"), { kind: "choose", option: "Yes" }],
      [select("hear", "How did you hear about Manychat?", ["Company website", "LinkedIn", "Referral"]), { kind: "choose", option: "LinkedIn" }],
    ];
    for (const [field, expected, who = profile] of cases) {
      const a = plan1(field, who);
      expect(a, field.selector).toMatchObject(expected);
      expect(answerSourceOf(a.why), field.selector).not.toBe("unknown");
      expect(trusted(a), field.selector).toBe(true);
    }
  });

  it("T-123: refuses to guess EU citizenship, negotiability without detail, consent when unset, or unknown phrasings", () => {
    const asks: ScrapedField[] = [
      radio("eu_cit", EU),
      text("notice_neg", NEG),
      radio("dc", "Data Consent"),
      text("gdpr_open", "Describe how you handle GDPR consent in production", "textarea"),
      text("unknown", "What is your commuting distance to the Utrecht office?"),
      radio("non_eu", "Are you a non-EU citizen?"),
      radio("non_eu2", "Do you have non-EU citizenship?"),
      text("non_eu_text", "Are you a non-EU citizen?"),
      radio("eu_res", "Are you an EU citizen or EU resident?"),
    ];
    // Tashi: authorized-no-sponsorship, 30 days notice (no detail), auto_consent unset
    for (const f of asks) expect(plan1(f, TASHI_PROFILE).kind, f.selector).toBe("ask");
    expect(plan1(radio("visa_without", "Are you authorized to work without needing visa sponsorship?"), TASHI_PROFILE)).toMatchObject({ kind: "choose", option: "Yes" });

    // Explicit notice_period_detail decides negotiability both ways
    const neg = radio("n", NEG);
    const detailCases: Array<[ApplyProfile, string, boolean]> = [
      [TASHI_PROFILE, "30 days, negotiable", true],
      [TASHI_PROFILE, "30 days, not negotiable", false],
      [PUSHKAR_PROFILE, "non-negotiable", false],
      [TASHI_PROFILE, "30 days, isn't negotiable", false],
      [TASHI_PROFILE, "not really negotiable", false],
    ];
    for (const [base, detail, yes] of detailCases) {
      const a = plan1(neg, withAnswers(base, { notice_period_detail: detail }));
      expect(a, detail).toMatchObject({ kind: "choose", option: yes ? "Yes" : "No" });
      expect(answerSourceOf(a.why)).toBe("profile");
    }

    // Affirmative consent option wins; no affirmative option stays unanswered
    const consent = withAnswers(PUSHKAR_PROFILE, { auto_consent: true });
    expect(plan1(radio("dc2", "Data Consent", ["I do not agree", "I agree"]), consent)).toMatchObject({ kind: "choose", option: "I agree" });
    expect(plan1(radio("dc3", "Data Consent", ["I decline", "Other"]), consent).kind).toBe("ask");
  });

  it("T-123: EU citizenship is refused for unknown work_authorization; EU-or-permit wording is an authorization question", () => {
    expect(plan1(radio("eu", EU), withAnswers(PUSHKAR_PROFILE, { work_authorization: "unknown" })).kind).toBe("ask");
    const euOrPermit = radio("eu_permit", "Are you an EU citizen or do you hold a valid work permit?");
    expect(plan1(euOrPermit, TASHI_PROFILE)).toMatchObject({ kind: "choose", option: "Yes" });
    expect(plan1(euOrPermit, PUSHKAR_PROFILE)).toMatchObject({ kind: "choose", option: "No" });
  });

  it("T-123 review: pure EU citizenship stays outside /profile-only eligibility so /questions can answer it", () => {
    const euOnly = radio("eu", EU);
    expect(isEligibilityField(euOnly)).toBe(false);
    const a = plan1(euOnly, { ...TASHI_PROFILE, question_bank: { [EU]: "No" } });
    expect(a).toMatchObject({ kind: "choose", option: "No" });
    expect(answerSourceOf(a.why)).toBe("approved");
  });

  it("T-123 review: question_bank answer unblocks Data Consent when auto_consent is unset, and 'No' does not tick a checkbox", () => {
    const dcRadio = radio("dc_r", "Data Consent");
    const dcSelect = select("dc_s", "Data Consent", ["No", "Yes"]);
    const dcCheckbox = text("dc_c", "Data Consent", "checkbox");
    // Real scraped consent checkbox (form-scraper.ts) always has options and isConsent
    const dcScraped: ScrapedField = { ...text("dc_scraped", "Data Consent", "checkbox"), isConsent: true, options: ["Data Consent"] };
    const dcAgree = radio("dc_agree", "Data Consent", ["I do not agree", "I agree"]);
    const yes = buildFormFillPlan([dcRadio, dcSelect, dcCheckbox, dcScraped, dcAgree], { ...TASHI_PROFILE, question_bank: { "Data Consent": "Yes" } });
    expect(yes[0]).toMatchObject({ kind: "choose", option: "Yes" });
    expect(yes[1]).toMatchObject({ kind: "choose", fieldType: "select", option: "Yes" });
    expect(yes[2]).toMatchObject({ kind: "choose", option: "Yes" });
    expect(yes[3]).toMatchObject({ kind: "choose", fieldType: "checkbox", option: "Data Consent" });
    expect(yes[4]).toMatchObject({ kind: "choose", option: "I agree" });
    for (const a of yes) {
      expect(answerSourceOf(a.why)).toBe("approved");
      expect(trusted(a)).toBe(true);
    }
    const noProfile = { ...TASHI_PROFILE, question_bank: { "Data Consent": "No" } };
    for (const f of [dcCheckbox, dcScraped, dcAgree]) expect(plan1(f, noProfile).kind, f.selector).toBe("ask");
    expect(plan1(dcRadio, noProfile)).toMatchObject({ kind: "choose", option: "No" });
    expect(plan1(dcSelect, noProfile)).toMatchObject({ kind: "choose", option: "No" });
  });

  it("T-123 review: bare work permit questions never invert legal status or type Yes/No into non-yes/no text fields", () => {
    const all = [
      radio("wp_en", "Do you require a work permit to work in the Netherlands?"),
      radio("wp_nl", "Heb je een werkvergunning nodig?"),
      text("wp_txt", "Do you require a work permit to work in the Netherlands?"),
      text("wp_num", "What is your work permit number?"),
      text("wp_exp", "Work permit expiry date"),
      text("vwp_exp", "What is your valid work permit expiry date?"),
      text("rtw_desc", "Please describe your right to work status"),
    ];
    for (const profile of [PUSHKAR_PROFILE, TASHI_PROFILE]) {
      for (const action of buildFormFillPlan(all, profile)) {
        expect(action.kind, `${profile.first_name}: ${action.label}`).toBe("ask");
      }
    }
  });

  it("T-123 review: auto_consent never answers eligibility assertions or non-privacy 'I agree/acknowledge' controls", () => {
    const elig = "I acknowledge that this role requires EU work authorization without visa sponsorship";
    const fields: ScrapedField[] = [
      radio("elig_ack_r", elig),
      { ...text("elig_ack_cb", elig, "checkbox"), isConsent: true, options: ["Yes, accept"] },
      radio("onsite", "I agree to work 5 days a week onsite in Amsterdam"),
      radio("priv", "I agree to the privacy policy and data processing terms", ["No", "Yes"]),
    ];
    for (const profile of [withAnswers(PUSHKAR_PROFILE, { auto_consent: true }), withAnswers(PUSHKAR_PROFILE, { work_authorization: "unknown", auto_consent: true })]) {
      const plan = buildFormFillPlan(fields, profile);
      expect(plan.slice(0, 3).map((a) => a.kind)).toEqual(["ask", "ask", "ask"]);
      expect(plan[3]).toMatchObject({ kind: "choose", option: "Yes" });
      expect(answerSourceOf(plan[3]!.why)).toBe("profile");
    }
  });

  it("T-123 review: free-text 'without ... sponsorship' never inverts legal work authorization answers", () => {
    const f = text("auth_text", "Are you authorized to work in the Netherlands without needing visa sponsorship?");
    for (const [profile, value] of [[PUSHKAR_PROFILE, "No"], [TASHI_PROFILE, "Yes"]] as const) {
      const a = plan1(f, profile);
      expect(a).toMatchObject({ kind: "value", value });
      expect(answerSourceOf(a.why)).toBe("profile");
    }
    expect(plan1(text("ambig", "Can you start without sponsorship?"), PUSHKAR_PROFILE).kind).toBe("ask");
  });

  it("T-123 review: location choice never matches a city inside a country when location_city is unset", () => {
    const countryOnly = withAnswers(TASHI_PROFILE, { location_city: undefined, location_country: "Netherlands" });
    expect(plan1(select("loc_city", "Location", ["Eindhoven, Netherlands", "Berlin, Germany"]), countryOnly).kind).toBe("ask");
    expect(plan1(select("loc_country", "Location", ["Netherlands", "Germany"]), countryOnly)).toMatchObject({ kind: "choose", option: "Netherlands" });
  });

  it("T-123 review: dossier referral_source falls back to REFERRAL_DEFAULTS when dropdown omits stored value", () => {
    const dossier = parseDossierMarkdown("- **Referral Source**: LinkedIn\n");
    const match = lookupLearnedAnswer("How did you hear about Manychat?", ["Company website", "Referral", "Other"], PUSHKAR_PROFILE, dossier);
    expect(match).toEqual({ kind: "choose", value: "Company website", source: "dossier/profile rule (referralSourceDefault)" });
  });

  it("T-123 review: routeLane moves both field-only needs_you reason sets to auto once profile/bank answers are present", () => {
    const base: ScrapedField[] = [text("fn", "First name"), text("ln", "Last name"), text("em", "Email", "email"), text("cv", "Resume/CV", "file")];
    const rowFacts = { resumePath: "/tmp/cv.pdf" };
    const sparse: ApplyProfile = { first_name: "Pushkar", last_name: "Verma", email: "pushkar@example.test", phone: "+91 90000 00000", answers: {} };
    const sets: Array<[string, ScrapedField[], ApplyProfile]> = [
      ["6b440835", [radio("eu", EU), radio("visa", VISA_NL)], PUSHKAR_PROFILE],
      ["af90339a", [select("hear", "How did you hear about Manychat?", ["Company website", "LinkedIn"]), radio("dc", "Data Consent", ["No", "Yes"])], withAnswers(PUSHKAR_PROFILE, { auto_consent: true })],
    ];
    for (const [id, extra, filled] of sets) {
      const fields = [...base, ...extra];
      const before = routeLane({ kind: "prepared", platform: "ashby", summary: summariseFormPlan(buildFormFillPlan(fields, sparse, rowFacts), fields) });
      const afterSummary = summariseFormPlan(buildFormFillPlan(fields, filled, rowFacts), fields);
      const after = routeLane({ kind: "prepared", platform: "ashby", summary: afterSummary });
      expect(before.lane, `${id} before`).toBe("needs_you");
      expect(afterSummary.readyToSubmit, `${id} ready`).toBe(true);
      expect(afterSummary.filledAnswers.every((a) => isTrustedAnswer(a)), `${id} trusted`).toBe(true);
      expect(after.lane, `${id} after`).toBe("auto");
    }
  });
});
