import { describe, it, expect } from "vitest";
import { probeSponsorBoard, sponsorSlugs, employerMatchesSponsor } from "../../../src/tools/jobhunt/sponsor-board-probe.js";

const json = (body: unknown, status = 200): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const text = (body: string, status = 200): typeof fetch =>
  (async () => new Response(body, { status })) as unknown as typeof fetch;

const recruitee = (company: string) => ({
  offers: [{ id: 1, title: "Analyst", company_name: company, careers_url: "https://x.recruitee.com/o/analyst", status: "published" }],
});

describe("probeSponsorBoard (T-100)", () => {
  it("returns a Recruitee board whose company matches the sponsor", async () => {
    const hit = await probeSponsorBoard("Acme B.V.", "acme", "recruitee", json(recruitee("Acme")));
    expect(hit).toEqual({ name: "Acme", ats: "recruitee", token: "acme" });
  });

  it("returns none for a different company on the same slug", async () => {
    expect(await probeSponsorBoard("Acme B.V.", "acme", "recruitee", json(recruitee("Acme Industries Ltd")))).toBeNull();
  });

  it("returns none on a 404", async () => {
    expect(await probeSponsorBoard("Acme B.V.", "acme", "recruitee", json({}, 404))).toBeNull();
  });

  it("returns none when the board states no employer", async () => {
    const tt = { items: [{ id: "1", title: "Dev", url: "https://a.teamtailor.com/jobs/1" }] };
    expect(await probeSponsorBoard("Acme B.V.", "acme", "teamtailor", json(tt))).toBeNull();
  });

  it("matches a Teamtailor board by hiringOrganization", async () => {
    const tt = { items: [{ id: "1", title: "Dev", url: "https://a.teamtailor.com/jobs/1", _jobposting: { hiringOrganization: { name: "Acme" } } }] };
    expect((await probeSponsorBoard("Acme B.V.", "acme", "teamtailor", json(tt)))?.token).toBe("acme");
  });

  it("matches a Personio board by subcompany and rejects a mismatch", async () => {
    const xml = (sub: string) =>
      `<workzag-jobs><position><id>1</id><subcompany>${sub}</subcompany><office>Utrecht</office><name>Analyst</name></position></workzag-jobs>`;
    expect((await probeSponsorBoard("Acme B.V.", "acme", "personio", text(xml("Acme"))))?.ats).toBe("personio");
    expect(await probeSponsorBoard("Acme B.V.", "acme", "personio", text(xml("Other Co")))).toBeNull();
  });

  it("returns none on a transport error", async () => {
    const boom = (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
    expect(await probeSponsorBoard("Acme B.V.", "acme", "recruitee", boom)).toBeNull();
  });
});

describe("sponsor matching helpers", () => {
  it("normalises legal suffixes on both sides only", () => {
    expect(employerMatchesSponsor("Acme", "Acme B.V.")).toBe(true);
    expect(employerMatchesSponsor("Acme Group", "Acme B.V.")).toBe(false);
    expect(employerMatchesSponsor(null, "Acme B.V.")).toBe(false);
  });
  it("derives distinct slugs", () => {
    expect(sponsorSlugs("Van der Berg & Zonen B.V.")).toContain("van-der-berg-zonen");
    expect(new Set(sponsorSlugs("Acme B.V.")).size).toBe(sponsorSlugs("Acme B.V.").length);
  });
});
