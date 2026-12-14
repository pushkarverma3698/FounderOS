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

  describe("Personio careers page fallback (T-104)", () => {
    const empty = `<workzag-jobs><position><id>1</id><subcompany></subcompany><name>Analyst</name></position></workzag-jobs>`;
    const routed = (page: string, pageStatus = 200): typeof fetch =>
      (async (url: string) =>
        String(url).endsWith("/xml") ? new Response(empty) : new Response(page, { status: pageStatus })) as unknown as typeof fetch;

    it("accepts when og:site_name names the sponsor", async () => {
      const page = `<head><meta property="og:site_name" content="Netconomy GmbH"><title>Jobs</title></head>`;
      const hit = await probeSponsorBoard("Netconomy Netherlands B.V.", "netconomy", "personio", routed(page));
      expect(hit).toEqual({ name: "Netconomy GmbH", ats: "personio", token: "netconomy" });
    });

    it("accepts when the <title> names the sponsor behind Careers wording", async () => {
      const page = `<title>Acme - Careers</title>`;
      expect((await probeSponsorBoard("Acme B.V.", "acme", "personio", routed(page)))?.name).toBe("Acme");
    });

    it("rejects a title naming another company, a first-word-only title, and a failed page", async () => {
      expect(await probeSponsorBoard("Acme B.V.", "acme", "personio", routed("<title>Other Co Jobs</title>"))).toBeNull();
      expect(await probeSponsorBoard("Blue Ocean Engineering B.V.", "blue", "personio", routed("<title>Blue Careers</title>"))).toBeNull();
      expect(await probeSponsorBoard("Acme B.V.", "acme", "personio", routed("", 404))).toBeNull();
    });

    it("does not fetch a careers page for non-Personio boards", async () => {
      const tt = { items: [{ id: "1", title: "Dev", url: "https://a.teamtailor.com/jobs/1" }] };
      expect(await probeSponsorBoard("Acme B.V.", "acme", "teamtailor", json(tt))).toBeNull();
    });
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
  it("accepts the same brand across legal form and locale words (T-104)", () => {
    expect(employerMatchesSponsor("Netconomy GmbH", "Netconomy Netherlands B.V.")).toBe(true);
  });
  it("rejects a first-word-only match (T-104)", () => {
    expect(employerMatchesSponsor("Blue", "Blue Ocean Engineering B.V.")).toBe(false);
    expect(employerMatchesSponsor("Blue Ocean Engineering B.V.", "Blue")).toBe(false);
  });
  it("derives distinct slugs", () => {
    expect(sponsorSlugs("Van der Berg & Zonen B.V.")).toContain("van-der-berg-zonen");
    expect(new Set(sponsorSlugs("Acme B.V.")).size).toBe(sponsorSlugs("Acme B.V.").length);
  });
});
