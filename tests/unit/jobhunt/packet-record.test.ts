/** T-161: a CV made by /draft carries the same record as a swept one, so the sweep never replaces it. */
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobApplication } from "../../../src/db/schema.js";

const recordAts = vi.hoisted(() => vi.fn(async (_id: string, _json: string) => undefined));
const TEXT = "T P t@example.com +31 612345678 linkedin.com/in/tp SKILLS Data — Redis EXPERIENCE Engineer Jan 2023 – Present EDUCATION 2016 - 2020";
const MD = "# T P\n## SKILLS\n**Data** — Redis\n## EXPERIENCE\n## EDUCATION";

vi.mock("../../../src/db/job-apply-lane-queries.js", () => ({ recordAts }));
vi.mock("../../../src/db/job-queries.js", () => ({ recordTailoringResult: vi.fn(async () => undefined), getApplicationByBriefRank: vi.fn() }));
vi.mock("../../../src/infra/storage/s3-client.js", () => ({ uploadFile: vi.fn(async () => "key") }));
vi.mock("../../../src/tools/jobhunt/cv-renderer.js", () => ({ renderCvToPdf: vi.fn(async () => ({ pdfBuffer: Buffer.from("pdf") })) }));
vi.mock("../../../src/tools/jobhunt/pdf-check.js", () => ({ extractPdfText: vi.fn(async () => TEXT), countPdfPages: vi.fn(async () => 2) }));
vi.mock("../../../src/tools/jobhunt/tailor-cv.js", () => ({
  tailorCv: vi.fn(async () => ({ success: true, tailoredMarkdown: MD, matchedSkills: ["Redis"], missingSkills: ["SQL"], initialOverlapRatio: 0.5, track: "ai" })),
}));

const { buildApplicationPacket } = await import("../../../src/tools/jobhunt/apply-packet.js");
const { needsRebuild, parseAts } = await import("../../../src/tools/jobhunt/ats-record.js");
const { DEFAULT_PROFILE_ID } = await import("../../../src/tools/jobhunt/profile-config.js");

const row = {
  id: "abcdef12-0000", company: "Acme", title: "Engineer", track: "ai", url: "https://example.com/job", profile_id: DEFAULT_PROFILE_ID,
  description: "We need Redis and SQL engineers for our data platform team in Utrecht.",
} as unknown as JobApplication;

describe("a drafted CV", () => {
  beforeEach(() => recordAts.mockClear());

  it("is stored with its readiness and is never rebuilt by the sweep", async () => {
    const out = await buildApplicationPacket(row, await mkdtemp(join(tmpdir(), "packet-")));
    expect(out.ok).toBe(true);
    if (out.ok) expect(await readFile(out.packet.pdfPath, "utf8")).toBe("pdf");
    expect(recordAts).toHaveBeenCalledTimes(1);
    const stored = parseAts(recordAts.mock.calls[0]![1]);
    expect(stored).toMatchObject({ tailored: true, matchedSkills: ["Redis"], missingSkills: ["SQL"], readiness: { problems: [], pages: 2, skills: 1 } });
    expect(needsRebuild(stored)).toBe(false);
  });

  it("is still delivered when the record cannot be stored", async () => {
    recordAts.mockRejectedValueOnce(new Error("db down"));
    expect((await buildApplicationPacket(row, await mkdtemp(join(tmpdir(), "packet-")))).ok).toBe(true);
  });
});
