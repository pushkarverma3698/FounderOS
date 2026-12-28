/**
 * T-137: Required EEO disability-signature field (`eeo[disabilitySignature]`)
 * =========================================================================
 * Proves the rule decided for Saviynt:
 *  1. When the disability choice already selected comes from `answers.self_identification.disability`,
 *     fill `eeo[disabilitySignature]` with `<full name> <YYYY-MM-DD>`, trusted as `profile` for auto-send.
 *  2. When no `answers.self_identification.disability` exists (or the disability choice was not selected
 *     from it), do NOT fill or invent a signature: return a required `ask` naming `eeo[disabilitySignature]`
 *     so `routeLane` / `canAutoSend` / `submitApplicationForm` stop before submit.
 *  3. Do not let `matchStandardTextField` or `question_bank` hijack `eeo[disabilitySignature]` when its
 *     label is plain "Name".
 *  4. When `eeo[disabilitySignature]` is revealed or turned required after `eeo[disability]` is selected
 *     in the live DOM, `syncDisabilitySignature` fills it (if allowed) or adds a required `ask` naming it.
 */

import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import { answerSourceOf, isTrustedAnswer } from "../../../src/tools/jobhunt/answer-source.js";
import { routeLane } from "../../../src/tools/jobhunt/apply-lane.js";
import { canAutoSend } from "../../../src/tools/jobhunt/auto-send-rules.js";
import { buildFormFillPlan, type ScrapedField } from "../../../src/tools/jobhunt/form-brain.js";
import { summariseFormPlan } from "../../../src/tools/jobhunt/form-filled.js";
import { syncDisabilitySignature } from "../../../src/tools/jobhunt/form-disability-signature.js";
import { isDisabilitySignatureField } from "../../../src/tools/jobhunt/self-identification.js";

const TODAY = "2026-12-28";

const BASE_PROFILE: ApplyProfile = {
  first_name: "Mira",
  last_name: "Haldane",
  email: "mira.haldane@example.test",
  phone: "+31 6 5550 0142",
  answers: { work_authorization: "authorized-no-sponsorship" },
};

const DISABILITY_OPTIONS = [
  "Yes, I have a disability, or have had one in the past",
  "No, I do not have a disability and have not had one in the past",
  "I do not want to answer",
];

const SAVIYNT_FIELDS: readonly ScrapedField[] = [
  { selector: "#first_name", type: "text", label: "First Name", required: true },
  { selector: "#last_name", type: "text", label: "Last Name", required: true },
  { selector: "#email", type: "email", label: "Email", required: true },
  { selector: "#resume", type: "file", label: "Resume/CV", required: true },
  {
    selector: 'select[name="eeo[disability]"]',
    name: "eeo[disability]",
    type: "select",
    label: "Voluntary Self-Identification of Disability",
    required: true,
    options: DISABILITY_OPTIONS,
  },
  {
    selector: 'input[name="eeo[disabilitySignature]"]',
    name: "eeo[disabilitySignature]",
    type: "text",
    label: "Name",
    required: true,
  },
];

describe("eeo[disabilitySignature] fill plan and auto-send trust", () => {
  it("fills full name and today's date when disability choice comes from profile self-id", () => {
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: {
        ...BASE_PROFILE.answers,
        self_identification: { disability: "No, I do not have a disability and have not had one in the past" },
      },
    };
    const plan = buildFormFillPlan(SAVIYNT_FIELDS, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    expect(sig).toMatchObject({
      kind: "value",
      label: "eeo[disabilitySignature]",
      value: "Mira Haldane 2026-12-28",
      confidence: 1,
    });
    expect(answerSourceOf(sig!.why)).toBe("profile");
    expect(isTrustedAnswer({ label: sig!.label, source: answerSourceOf(sig!.why), confidence: 1 })).toBe(true);

    const summary = summariseFormPlan(plan, SAVIYNT_FIELDS);
    expect(summary.requiredUnanswered).toHaveLength(0);
    const verdict = routeLane({ kind: "prepared", platform: "lever", summary });
    expect(verdict.lane).toBe("auto");
    expect(
      canAutoSend(
        { company: "Saviynt", url: "https://jobs.lever.co/saviynt/123" },
        { ...verdict, summary },
        { envOn: true, runtimeOn: true, dailyCap: 10, now: new Date("2026-12-28T10:00:00Z") },
        { sentToday: 0, recent: [] },
      ),
    ).toEqual({ ok: true });
  });

  it("fills full name and today's date when profile self-id explicitly declines and matches decline option", () => {
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: {
        ...BASE_PROFILE.answers,
        self_identification: { disability: "Prefer not to say" },
      },
    };
    const plan = buildFormFillPlan(SAVIYNT_FIELDS, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    expect(sig).toMatchObject({ kind: "value", value: "Mira Haldane 2026-12-28" });
    expect(answerSourceOf(sig!.why)).toBe("profile");
  });

  it("does NOT sign when no profile self-id disability answer exists, and blocks before submit naming the field", () => {
    const plan = buildFormFillPlan(SAVIYNT_FIELDS, BASE_PROFILE, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    expect(sig).toMatchObject({
      kind: "ask",
      label: "eeo[disabilitySignature]",
      question: "eeo[disabilitySignature]",
      required: true,
    });
    expect(sig?.why).toContain("eeo[disabilitySignature]");

    const summary = summariseFormPlan(plan, SAVIYNT_FIELDS);
    expect(summary.requiredUnanswered.map((u) => u.question)).toContain("eeo[disabilitySignature]");
    const verdict = routeLane({ kind: "prepared", platform: "lever", summary });
    expect(verdict.lane).not.toBe("auto");
    expect(verdict.reason).toContain("eeo[disabilitySignature]");
    expect(
      canAutoSend(
        { company: "Saviynt", url: "https://jobs.lever.co/saviynt/123" },
        { ...verdict, summary },
        { envOn: true, runtimeOn: true, dailyCap: 10, now: new Date("2026-12-28T10:00:00Z") },
        { sentToday: 0, recent: [] },
      ).ok,
    ).toBe(false);
  });

  it("does NOT sign when profile self-id disability matches none of the form options", () => {
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: { ...BASE_PROFILE.answers, self_identification: { disability: "Something unlisted" } },
    };
    const plan = buildFormFillPlan(SAVIYNT_FIELDS, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    expect(sig?.kind).toBe("ask");
    expect(sig?.label).toBe("eeo[disabilitySignature]");
  });

  it("does NOT sign when no disability choice field exists on the form", () => {
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: { ...BASE_PROFILE.answers, self_identification: { disability: "No, I do not have a disability" } },
    };
    const fields = SAVIYNT_FIELDS.filter((f) => f.name !== "eeo[disability]");
    const plan = buildFormFillPlan(fields, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    expect(sig?.kind).toBe("ask");
    expect(sig?.label).toBe("eeo[disabilitySignature]");
  });

  it("does NOT let question_bank for 'Name' override eeo[disabilitySignature]", () => {
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      question_bank: { Name: "Should Not Be Used" },
    };
    const plan = buildFormFillPlan(SAVIYNT_FIELDS, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    expect(sig?.kind).toBe("ask");
    expect(sig?.label).toBe("eeo[disabilitySignature]");
  });

  it("matches eeo[disabilitySignature] from selector even when ScrapedField.name is absent", () => {
    const fields: ScrapedField[] = [
      {
        selector: 'select[name="eeo[disability]"]',
        type: "select",
        label: "Disability Status",
        required: true,
        options: DISABILITY_OPTIONS,
      },
      {
        selector: 'input[name="eeo[disabilitySignature]"]',
        type: "text",
        label: "Your Name",
        required: true,
      },
    ];
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: { ...BASE_PROFILE.answers, self_identification: { disability: "I do not want to answer" } },
    };
    const plan = buildFormFillPlan(fields, profile, {}, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    expect(sig).toMatchObject({ kind: "value", label: "eeo[disabilitySignature]", value: "Mira Haldane 2026-12-28" });
  });

  it("handles a signature field that appears BEFORE the disability choice field", () => {
    const reversed = [SAVIYNT_FIELDS[5]!, SAVIYNT_FIELDS[4]!];
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: { ...BASE_PROFILE.answers, self_identification: { disability: "I do not want to answer" } },
    };
    const plan = buildFormFillPlan(reversed, profile, {}, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    expect(sig).toMatchObject({ kind: "value", value: "Mira Haldane 2026-12-28" });
  });

  it("does NOT sign if the profile has no full name", () => {
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      first_name: "",
      last_name: "",
      answers: { ...BASE_PROFILE.answers, self_identification: { disability: "I do not want to answer" } },
    };
    const plan = buildFormFillPlan(SAVIYNT_FIELDS, profile, {}, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    expect(sig?.kind).toBe("ask");
    expect(sig?.label).toBe("eeo[disabilitySignature]");
  });

  it("leaves non-disability signature fields untouched", () => {
    const fields: ScrapedField[] = [
      { selector: "#nda_sig", name: "nda_signature", type: "text", label: "Signature", required: true },
    ];
    const plan = buildFormFillPlan(fields, BASE_PROFILE, {}, undefined, TODAY);
    expect(plan[0]?.kind).toBe("ask");
    expect(plan[0]?.label).toBe("Signature");
    expect(plan[0]?.why).not.toContain("self_identification");
  });

  it("does NOT match or overwrite Lever's sibling eeo[disabilitySignatureDate] field", () => {
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: {
        ...BASE_PROFILE.answers,
        self_identification: { disability: "No, I do not have a disability and have not had one in the past" },
      },
    };
    const dateField: ScrapedField = {
      selector: 'input[name="eeo[disabilitySignatureDate]"]',
      name: "eeo[disabilitySignatureDate]",
      type: "text",
      label: "Date",
      required: false,
    };
    expect(isDisabilitySignatureField(dateField)).toBe(false);
    expect(
      isDisabilitySignatureField({
        selector: 'input[name="eeo[disabilitySignatureDate]"]',
        type: "text",
        label: "Disability Signature Date",
        required: true,
      }),
    ).toBe(false);
    expect(
      isDisabilitySignatureField({
        selector: 'input[name="disability_signature_date"]',
        name: "disability_signature_date",
        type: "text",
        label: "Date",
        required: true,
      }),
    ).toBe(false);
    expect(
      isDisabilitySignatureField({
        selector: '[id="eeo-disability-signature-date"]',
        type: "text",
        label: "Disability Signature",
        required: true,
      }),
    ).toBe(false);

    const fields = [...SAVIYNT_FIELDS, dateField];
    const plan = buildFormFillPlan(fields, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const sig = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignature]"]');
    const date = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignatureDate]"]');
    expect(sig).toMatchObject({ kind: "value", label: "eeo[disabilitySignature]", value: "Mira Haldane 2026-12-28" });
    expect(date?.kind).toBe("ask");
    expect(date?.label).toBe("Date");

    const summary = summariseFormPlan(plan, fields);
    expect(summary.requiredUnanswered).toHaveLength(0);
    expect(summary.filledAnswers.some((a) => a.label === "eeo[disabilitySignatureDate]")).toBe(false);
    expect(routeLane({ kind: "prepared", platform: "lever", summary }).lane).toBe("auto");
  });

  it("does NOT overwrite a required eeo[disabilitySignatureDate] with name + date", () => {
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: {
        ...BASE_PROFILE.answers,
        self_identification: { disability: "No, I do not have a disability and have not had one in the past" },
      },
    };
    const requiredDate: ScrapedField = {
      selector: 'input[name="eeo[disabilitySignatureDate]"]',
      name: "eeo[disabilitySignatureDate]",
      type: "text",
      label: "Date",
      required: true,
    };
    const fields = [...SAVIYNT_FIELDS, requiredDate];
    const plan = buildFormFillPlan(fields, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const date = plan.find((a) => a.selector === 'input[name="eeo[disabilitySignatureDate]"]');
    expect(date).toMatchObject({ kind: "ask", required: true });
  });
});

interface FakeInputSpec {
  readonly id?: string;
  readonly name?: string;
  readonly type?: string;
  readonly tagName?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly ariaRequired?: string;
  readonly ariaLabel?: string;
  readonly width?: number;
  readonly height?: number;
  readonly valid?: boolean;
  readonly forLabel?: string;
}

function fakeDomPage(inputs: readonly FakeInputSpec[]): Page {
  const els = inputs.map((spec) => ({
    id: spec.id ?? "",
    name: spec.name ?? "",
    tagName: spec.tagName ?? "INPUT",
    required: Boolean(spec.required),
    disabled: Boolean(spec.disabled),
    getAttribute(attr: string): string | null {
      if (attr === "type") return spec.type ?? "text";
      if (attr === "name") return spec.name ?? null;
      if (attr === "aria-required") return spec.ariaRequired ?? null;
      if (attr === "aria-label") return spec.ariaLabel ?? null;
      return null;
    },
    getBoundingClientRect: () => ({ width: spec.width ?? 200, height: spec.height ?? 30 }),
    checkValidity: () => (spec.disabled ? true : (spec.valid ?? !spec.required)),
  }));
  const labels = new Map(inputs.filter((s) => s.id && s.forLabel).map((s) => [s.id!, s.forLabel!] as const));

  const evaluate = vi.fn(async (fn: (...args: unknown[]) => unknown, arg?: unknown) => {
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    const prevCss = g["CSS"];
    g["document"] = {
      querySelector: (sel: string) => {
        const m = /^label\[for="(.+)"\]$/.exec(sel);
        if (!m) return null;
        const text = labels.get(m[1]!.replace(/\\(.)/g, "$1"));
        return text ? { textContent: text } : null;
      },
      querySelectorAll: () => els,
    };
    g["CSS"] = { escape: (s: string) => s.replace(/([^\w-])/g, "\\$1") };
    try {
      return fn(arg);
    } finally {
      if (prevDoc === undefined) delete g["document"];
      else g["document"] = prevDoc;
      if (prevCss === undefined) delete g["CSS"];
      else g["CSS"] = prevCss;
    }
  });
  return { evaluate } as unknown as Page;
}

describe("syncDisabilitySignature for dynamically revealed or required fields", () => {
  const revealedProbe = [
    {
      selector: 'input[name="eeo[disabilitySignature]"]',
      name: "eeo[disabilitySignature]",
      label: "Name",
      type: "text" as const,
      isRequired: true,
      isInvalid: true,
    },
  ];

  const fakePage = (found: typeof revealedProbe): Page =>
    ({ evaluate: vi.fn().mockResolvedValue(found) }) as unknown as Page;

  it("fills a newly revealed required eeo[disabilitySignature] when disability came from profile", async () => {
    const baseFields = SAVIYNT_FIELDS.filter((f) => f.name !== "eeo[disabilitySignature]");
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: { ...BASE_PROFILE.answers, self_identification: { disability: "I do not want to answer" } },
    };
    const plan = buildFormFillPlan(baseFields, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const verified = new Set(plan.filter((a) => a.kind !== "ask").map((a) => a.selector));
    const typeInto = vi.fn().mockResolvedValue(true);

    const out = await syncDisabilitySignature(fakePage(revealedProbe), baseFields, plan, profile, verified, typeInto, TODAY);
    expect(typeInto).toHaveBeenCalledWith(expect.anything(), 'input[name="eeo[disabilitySignature]"]', "Mira Haldane 2026-12-28");
    expect(out.verified.has('input[name="eeo[disabilitySignature]"]')).toBe(true);
    const summary = summariseFormPlan(out.plan, out.fields, out.verified);
    expect(summary.requiredUnanswered).toHaveLength(0);
    expect(summary.filledAnswers.some((a) => a.label === "eeo[disabilitySignature]" && a.source === "profile")).toBe(true);
  });

  it("adds a required ask naming eeo[disabilitySignature] when revealed without profile self-id", async () => {
    const baseFields = SAVIYNT_FIELDS.filter((f) => f.name !== "eeo[disabilitySignature]");
    const plan = buildFormFillPlan(baseFields, BASE_PROFILE, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const verified = new Set(plan.filter((a) => a.kind !== "ask").map((a) => a.selector));
    const typeInto = vi.fn().mockResolvedValue(true);

    const out = await syncDisabilitySignature(fakePage(revealedProbe), baseFields, plan, BASE_PROFILE, verified, typeInto, TODAY);
    expect(typeInto).not.toHaveBeenCalled();
    const summary = summariseFormPlan(out.plan, out.fields, out.verified);
    expect(summary.requiredUnanswered.map((u) => u.question)).toContain("eeo[disabilitySignature]");
  });

  it("upgrades an initially optional eeo[disabilitySignature] ask to required when DOM marks it required", async () => {
    const optionalFields = SAVIYNT_FIELDS.map((f) =>
      f.name === "eeo[disabilitySignature]" ? { ...f, required: false } : f,
    );
    const plan = buildFormFillPlan(optionalFields, BASE_PROFILE, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    expect(summariseFormPlan(plan, optionalFields).requiredUnanswered).toHaveLength(0);

    const verified = new Set(plan.filter((a) => a.kind !== "ask").map((a) => a.selector));
    const out = await syncDisabilitySignature(fakePage(revealedProbe), optionalFields, plan, BASE_PROFILE, verified, vi.fn(), TODAY);
    const summary = summariseFormPlan(out.plan, out.fields, out.verified);
    expect(summary.requiredUnanswered.map((u) => u.question)).toContain("eeo[disabilitySignature]");
  });

  it("ignores eeo[disabilitySignatureDate] in the live DOM probe", async () => {
    const baseFields = SAVIYNT_FIELDS.filter((f) => f.name !== "eeo[disabilitySignature]");
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: { ...BASE_PROFILE.answers, self_identification: { disability: "I do not want to answer" } },
    };
    const plan = buildFormFillPlan(baseFields, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const verified = new Set(plan.filter((a) => a.kind !== "ask").map((a) => a.selector));
    const typeInto = vi.fn().mockResolvedValue(true);
    const page = fakeDomPage([
      { name: "eeo[disabilitySignatureDate]", required: true, valid: false, width: 200, height: 30 },
    ]);

    const out = await syncDisabilitySignature(page, baseFields, plan, profile, verified, typeInto, TODAY);
    expect(typeInto).not.toHaveBeenCalled();
    expect(out.plan).toHaveLength(plan.length);
  });

  it("catches a required display:none (zero-size) eeo[disabilitySignature] and hands off naming the field instead of failing late", async () => {
    const baseFields = SAVIYNT_FIELDS.filter((f) => f.name !== "eeo[disabilitySignature]");
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: { ...BASE_PROFILE.answers, self_identification: { disability: "I do not want to answer" } },
    };
    const plan = buildFormFillPlan(baseFields, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const verified = new Set(plan.filter((a) => a.kind !== "ask").map((a) => a.selector));
    const typeInto = vi.fn().mockResolvedValue(true);
    const page = fakeDomPage([
      { name: "eeo[disabilitySignature]", required: true, valid: false, width: 0, height: 0 },
    ]);

    const out = await syncDisabilitySignature(page, baseFields, plan, profile, verified, typeInto, TODAY);
    expect(typeInto).not.toHaveBeenCalled();
    const summary = summariseFormPlan(out.plan, out.fields, out.verified);
    expect(summary.requiredUnanswered.map((u) => u.question)).toContain("eeo[disabilitySignature]");
    const verdict = routeLane({ kind: "prepared", platform: "lever", summary });
    expect(verdict.lane).not.toBe("auto");
    expect(verdict.reason).toContain("eeo[disabilitySignature]");
  });

  it("ignores a zero-size disabled eeo[disabilitySignature] that does not fail native validity", async () => {
    const baseFields = SAVIYNT_FIELDS.filter((f) => f.name !== "eeo[disabilitySignature]");
    const plan = buildFormFillPlan(baseFields, BASE_PROFILE, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const verified = new Set(plan.filter((a) => a.kind !== "ask").map((a) => a.selector));
    const page = fakeDomPage([
      { name: "eeo[disabilitySignature]", required: true, disabled: true, width: 0, height: 0 },
    ]);

    const out = await syncDisabilitySignature(page, baseFields, plan, BASE_PROFILE, verified, vi.fn(), TODAY);
    const summary = summariseFormPlan(out.plan, out.fields, out.verified);
    expect(summary.requiredUnanswered).toHaveLength(0);
  });

  it("catches a hidden required eeo[disabilitySignature] without profile self-id and names the field", async () => {
    const baseFields = SAVIYNT_FIELDS.filter((f) => f.name !== "eeo[disabilitySignature]");
    const plan = buildFormFillPlan(baseFields, BASE_PROFILE, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const verified = new Set(plan.filter((a) => a.kind !== "ask").map((a) => a.selector));
    const typeInto = vi.fn().mockResolvedValue(true);
    const page = fakeDomPage([
      { name: "eeo[disabilitySignature]", required: true, valid: false, width: 0, height: 0 },
    ]);

    const out = await syncDisabilitySignature(page, baseFields, plan, BASE_PROFILE, verified, typeInto, TODAY);
    expect(typeInto).not.toHaveBeenCalled();
    const summary = summariseFormPlan(out.plan, out.fields, out.verified);
    expect(summary.requiredUnanswered.map((u) => u.question)).toContain("eeo[disabilitySignature]");
    expect(summary.requiredUnanswered[0]?.why).toContain("answers.self_identification.disability");
  });

  it("leaves the selector unverified and blocks submit cleanly when typeInto throws on a revealed signature", async () => {
    const baseFields = SAVIYNT_FIELDS.filter((f) => f.name !== "eeo[disabilitySignature]");
    const profile: ApplyProfile = {
      ...BASE_PROFILE,
      answers: { ...BASE_PROFILE.answers, self_identification: { disability: "I do not want to answer" } },
    };
    const plan = buildFormFillPlan(baseFields, profile, { resumePath: "/tmp/cv.pdf" }, undefined, TODAY);
    const verified = new Set(plan.filter((a) => a.kind !== "ask").map((a) => a.selector));
    const typeInto = vi.fn().mockRejectedValue(new Error("Element is not visible"));

    const out = await syncDisabilitySignature(fakePage(revealedProbe), baseFields, plan, profile, verified, typeInto, TODAY);
    expect(out.verified.has('input[name="eeo[disabilitySignature]"]')).toBe(false);
    const summary = summariseFormPlan(out.plan, out.fields, out.verified);
    expect(summary.requiredUnanswered.map((u) => u.question)).toContain("eeo[disabilitySignature]");
  });
});
