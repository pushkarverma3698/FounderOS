/**
 * T-52: every profile/track must resolve a base CV PDF, and the upload labels seen on prod
 * ("Resume", "Cv *", "Lebenslauf") must route to the resume file. Prod rows blocked only by the CV
 * were 2026-11-16..20, before the shadow resume chain (151b7648) and the whole-word "cv" match (72097a73).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import type { JobSearchProfile } from "../../../src/tools/jobhunt/profile-config.js";

const mockRender = vi.fn();
const mockReadCv = vi.fn();
vi.mock("../../../src/tools/jobhunt/cv-renderer.js", () => ({ renderCvToPdf: (...a: unknown[]) => mockRender(...a) }));
vi.mock("../../../src/tools/career.js", () => ({ readFullCvText: (...a: unknown[]) => mockReadCv(...a) }));

const { resolveResumePdf } = await import("../../../src/tools/jobhunt/resume-pdf.js");
const { labelMatches } = await import("../../../src/tools/jobhunt/form-brain.js");

const TRACKS = [
  { profileId: "pushkar-nl-tech", track: "ai" },
  { profileId: "pushkar-nl-tech", track: "backend" },
  { profileId: "pushkar-nl-tech", track: "fullstack" },
  { profileId: "pushkar-nl-tech", track: "frontend" },
  { profileId: "pushkar-nl-tech", track: "unclassified" },
  { profileId: "wife-nl-finance", track: "auditor" },
];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "resume-track-"));
  mockRender.mockReset().mockResolvedValue({ pdfBuffer: Buffer.from("%PDF-rendered") });
  mockReadCv.mockReset().mockReturnValue({ ok: true, text: "# CV" });
});

describe("resolveResumePdf per profile and track", () => {
  it.each(TRACKS)("$profileId / $track resolves a PDF with no configured resume", async ({ profileId, track }) => {
    const profile = { id: profileId, tracks: { [track]: { cvPath: `/cv/${track}/cv.md` } } } as unknown as JobSearchProfile;
    const out = await resolveResumePdf({ id: "abcdef12-0", company: "Acme", track }, profile, {} as ApplyProfile, dir);
    expect(out).toEqual({ ok: true, pdfPath: path.join(dir, `cv-base-${profileId}.pdf`) });
    expect(mockReadCv).toHaveBeenCalledWith(track, [`/cv/${track}/cv.md`]);
  });
});

describe("resume upload labels from the 2026-12-03 audit", () => {
  it.each(["Resume", "Resume/CV", "Cv *", "CV", "Lebenslauf"])("%s matches resume", (label) => {
    expect(labelMatches(label, "resume")).toBe(true);
  });
});
