import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { probeSponsorBoard, sponsorSlugs, employerMatchesSponsor, probeStats } from "../../../src/tools/jobhunt/sponsor-board-probe.js";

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

describe("probeSponsorBoard against a real feed and throttling (T-108)", () => {
  const live = readFileSync(new URL("../../fixtures/jobhunt/teamtailor-live-feed-2026-12-14.json", import.meta.url), "utf8");
  const feed = (): Response => new Response(live, { status: 200, headers: { "content-type": "application/feed+json; charset=utf-8" } });
  const noSleep = async (): Promise<void> => {};

  it("hits a real Teamtailor feed (feed+json content type, hiringOrganization on each item)", async () => {
    const hit = await probeSponsorBoard("Adform Netherlands B.V.", "adform", "teamtailor", (async () => feed()) as unknown as typeof fetch);
    expect(hit).toEqual({ name: "Adform", ats: "teamtailor", token: "adform" });
  });

  it("still refuses a real feed whose employer is a different company (T-79)", async () => {
    expect(await probeSponsorBoard("Ad B.V.", "adform", "teamtailor", (async () => feed()) as unknown as typeof fetch)).toBeNull();
  });

  it("waits out a 429 and then reads the board", async () => {
    let calls = 0;
    const f = (async () => (++calls < 3 ? new Response("", { status: 429, headers: { "retry-after": "1" } }) : feed())) as unknown as typeof fetch;
    const waits: number[] = [];
    const hit = await probeSponsorBoard("Adform B.V.", "adform", "teamtailor", f, async (ms) => void waits.push(ms));
    expect(hit?.token).toBe("adform");
    expect(calls).toBe(3);
    expect(waits).toEqual([1000, 1000]);
  });

  it("counts a board that stays throttled instead of passing it off as absent", async () => {
    const before = probeStats.throttled;
    const f = (async () => new Response("", { status: 429 })) as unknown as typeof fetch;
    expect(await probeSponsorBoard("Adform B.V.", "adform", "teamtailor", f, noSleep)).toBeNull();
    expect(probeStats.throttled).toBe(before + 1);
  });

  it("retries the Personio careers-page fallback on 429 too", async () => {
    const xml = "<workzag-jobs><position><id>1</id><subcompany></subcompany><office>Utrecht</office><name>Analyst</name></position></workzag-jobs>";
    let page = 0;
    const f = (async (url: string) => {
      if (String(url).endsWith("/xml")) return new Response(xml, { status: 200 });
      return ++page < 2 ? new Response("", { status: 429 }) : new Response('<meta property="og:site_name" content="Acme">', { status: 200 });
    }) as unknown as typeof fetch;
    expect((await probeSponsorBoard("Acme B.V.", "acme", "personio", f, noSleep))?.name).toBe("Acme");
  });

  it("hits a real Personio feed by its subcompany and rejects the brand-only sponsor (T-79)", async () => {
    const xml = readFileSync(new URL("../../fixtures/jobhunt/personio-live-feed-2026-12-14.xml", import.meta.url), "utf8");
    const f = (async () => new Response(xml, { status: 200 })) as unknown as typeof fetch;
    expect((await probeSponsorBoard("Aryza UK Services B.V.", "aryza", "personio", f, noSleep))?.name).toBe("Aryza UK Services Ltd");
    expect(await probeSponsorBoard("Aryza B.V.", "aryza", "personio", f, noSleep)).toBeNull();
  });
});
