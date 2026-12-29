import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  PROBE_PLATFORMS,
  buildSponsorProbeJobs,
  probeSponsorBoard,
  runSponsorProbe,
  sponsorSlugs,
  employerMatchesSponsor,
  keepNlHits,
  probeStats,
} from "../../../src/tools/jobhunt/sponsor-board-probe.js";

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

describe("probeSponsorBoard BambooHR (T-100)", () => {
  const noSleep = async (): Promise<void> => {};
  const listPayload = {
    meta: { totalCount: 1 },
    result: [
      {
        id: "146",
        jobOpeningName: "Project Manager",
        departmentLabel: "Operations",
        employmentStatusLabel: "Full-Time",
        location: { city: "Amsterdam", state: null },
        atsLocation: { country: "Netherlands", state: null, city: "Amsterdam" },
        isRemote: null,
      },
    ],
  };

  const route = (
    listResponse: () => Response,
    pageResponse: () => Response,
    calls: string[] = [],
  ): typeof fetch =>
    (async (url: string) => {
      const s = String(url);
      calls.push(s);
      return s.endsWith("/careers/list") ? listResponse() : pageResponse();
    }) as unknown as typeof fetch;

  it("keeps bamboohr out of PROBE_PLATFORMS so probe-sponsor-boards.ts does not probe it at concurrency 10", () => {
    expect(PROBE_PLATFORMS).not.toContain("bamboohr");
  });

  it("returns a BambooHR board when /careers/list has jobs and /careers/ og:site_name matches the sponsor", async () => {
    const calls: string[] = [];
    const f = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response('<head><meta property="og:site_name" content="Acme"><title>Careers</title></head>', { status: 200 }),
      calls,
    );
    const hit = await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", f, noSleep);
    expect(hit).toEqual({ name: "Acme", ats: "bamboohr", token: "acme" });
    expect(calls).toEqual([
      "https://acme.bamboohr.com/careers/list",
      "https://acme.bamboohr.com/careers/",
    ]);
  });

  it("strips a trailing BambooHR brand suffix from the careers page title", async () => {
    const f = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response("<title>Acme - BambooHR</title>", { status: 200 }),
    );
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", f, noSleep)).toEqual({
      name: "Acme",
      ats: "bamboohr",
      token: "acme",
    });
  });

  it("falls back to <title> when og:site_name is just BambooHR", async () => {
    const good = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response('<head><meta property="og:site_name" content="BambooHR"><title>Acme Careers</title></head>', { status: 200 }),
    );
    const suffixed = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response('<head><meta property="og:site_name" content="BambooHR"><title>Acme - BambooHR</title></head>', { status: 200 }),
    );
    const other = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response('<head><meta property="og:site_name" content="BambooHR"><title>Other Co Jobs</title></head>', { status: 200 }),
    );
    const bothGeneric = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response('<head><meta property="og:site_name" content="BambooHR"><title>BambooHR</title></head>', { status: 200 }),
    );
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", good, noSleep)).toEqual({
      name: "Acme",
      ats: "bamboohr",
      token: "acme",
    });
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", suffixed, noSleep)).toEqual({
      name: "Acme",
      ats: "bamboohr",
      token: "acme",
    });
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", other, noSleep)).toBeNull();
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", bothGeneric, noSleep)).toBeNull();
  });

  it("rejects a mismatched company, a first-word-only title, and a bare BambooHR title", async () => {
    const other = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response("<title>Other Co Jobs</title>", { status: 200 }),
    );
    const firstWord = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response("<title>Blue Careers</title>", { status: 200 }),
    );
    const platformOnly = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response("<title>BambooHR</title>", { status: 200 }),
    );
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", other, noSleep)).toBeNull();
    expect(await probeSponsorBoard("Blue Ocean Engineering B.V.", "blue", "bamboohr", firstWord, noSleep)).toBeNull();
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", platformOnly, noSleep)).toBeNull();
  });

  it("does NOT fetch /careers/ when /careers/list returns 404 or zero jobs", async () => {
    const calls404: string[] = [];
    const f404 = route(
      () => new Response("", { status: 404 }),
      () => new Response('<meta property="og:site_name" content="Acme">', { status: 200 }),
      calls404,
    );
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", f404, noSleep)).toBeNull();
    expect(calls404).toEqual(["https://acme.bamboohr.com/careers/list"]);

    const callsEmpty: string[] = [];
    const fEmpty = route(
      () => new Response(JSON.stringify({ meta: { totalCount: 0 }, result: [] }), { status: 200 }),
      () => new Response('<meta property="og:site_name" content="Acme">', { status: 200 }),
      callsEmpty,
    );
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", fEmpty, noSleep)).toBeNull();
    expect(callsEmpty).toEqual(["https://acme.bamboohr.com/careers/list"]);
  });

  it("returns null on non-JSON /careers/list HTML or a 404 careers page", async () => {
    const htmlList = route(
      () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => new Response('<meta property="og:site_name" content="Acme">', { status: 200 }),
    );
    const deadPage = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response("", { status: 404 }),
    );
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", htmlList, noSleep)).toBeNull();
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", deadPage, noSleep)).toBeNull();
  });

  it("retries 429 responses on BambooHR careers list and careers page", async () => {
    let listTries = 0;
    let pageTries = 0;
    const waits: number[] = [];
    const f = route(
      () => (++listTries < 2 ? new Response("", { status: 429, headers: { "retry-after": "1" } }) : new Response(JSON.stringify(listPayload), { status: 200 })),
      () => (++pageTries < 2 ? new Response("", { status: 429 }) : new Response('<meta property="og:site_name" content="Acme">', { status: 200 })),
    );
    const hit = await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", f, async (ms) => void waits.push(ms));
    expect(hit).toEqual({ name: "Acme", ats: "bamboohr", token: "acme" });
    expect(listTries).toBe(2);
    expect(pageTries).toBe(2);
    expect(waits).toEqual([1000, 1000]);
  });

  it("decodes HTML entities in BambooHR og:site_name before matching and storing", async () => {
    const f = route(
      () => new Response(JSON.stringify(listPayload), { status: 200 }),
      () => new Response('<meta property="og:site_name" content="M&amp;S Logistics"/>', { status: 200 }),
    );
    expect(await probeSponsorBoard("M & S Logistics B.V.", "mslogistics", "bamboohr", f, noSleep)).toEqual({
      name: "M&S Logistics",
      ats: "bamboohr",
      token: "mslogistics",
    });
  });

  it("uses manual redirect on BambooHR /careers/list and drops 302 misses without fetching /careers/", async () => {
    const seen: Array<{ url: string; redirect?: RequestInit["redirect"] }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), redirect: init?.redirect });
      return new Response("", { status: 302, headers: { location: "https://www.bamboohr.com" } });
    }) as unknown as typeof fetch;
    expect(await probeSponsorBoard("Acme B.V.", "acme", "bamboohr", f, noSleep)).toBeNull();
    expect(seen).toEqual([{ url: "https://acme.bamboohr.com/careers/list", redirect: "manual" }]);
  });
});

describe("buildSponsorProbeJobs (T-100)", () => {
  it("skips already-known boards (case-insensitive) and restricts to the requested platforms", () => {
    const existing = [{ name: "Other Co", ats: "bamboohr" as const, token: "Acme", markets: ["NL" as const] }];
    const jobs = buildSponsorProbeJobs(["Acme B.V.", "Beta Labs B.V."], existing, ["bamboohr"]);
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs.every((j) => j.ats === "bamboohr")).toBe(true);
    expect(jobs.some((j) => j.slug === "acme")).toBe(false);
    expect(jobs.some((j) => j.name === "Beta Labs B.V." && j.slug === "betalabs")).toBe(true);
  });

  it("skips sponsors already covered by a board on another ATS or slug without over-skipping partial names", () => {
    const existing = [
      { name: "Acme", ats: "recruitee" as const, token: "acme-nl", markets: ["NL" as const] },
      { name: "Blue", ats: "recruitee" as const, token: "blue", markets: ["NL" as const] },
    ];
    const jobs = buildSponsorProbeJobs(
      ["Acme B.V.", "Acme Netherlands B.V.", "Blue Ocean Engineering B.V."],
      existing,
      ["bamboohr"],
    );
    expect(jobs.some((j) => j.name.startsWith("Acme"))).toBe(false);
    expect(jobs.some((j) => j.name === "Blue Ocean Engineering B.V." && j.slug === "blueoceanengineering")).toBe(true);
  });

  it("derives squashed alphanumeric slugs for BambooHR and keeps dashed slugs for other platforms", () => {
    const bambooJobs = buildSponsorProbeJobs(["Blue Ocean Netherlands B.V."], [], ["bamboohr"]);
    expect(bambooJobs.map((j) => j.slug)).toEqual(["blueocean", "blueoceannetherlands"]);
    const recruiteeJobs = buildSponsorProbeJobs(["Beta Labs B.V."], [], ["recruitee"]);
    expect(recruiteeJobs.some((j) => j.slug === "beta-labs")).toBe(true);
  });

  it("deduplicates repeated sponsor names and slug guesses", () => {
    const jobs = buildSponsorProbeJobs(["Beta Labs B.V.", "Beta Labs B.V."], [], ["bamboohr"]);
    const keys = jobs.map((j) => `${j.ats}:${j.slug}|${j.name}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("runSponsorProbe (T-100)", () => {
  it("deduplicates hits across jobs and skips boards already in existing", async () => {
    const jobs = [
      { name: "Acme B.V.", slug: "acme", ats: "bamboohr" as const },
      { name: "Acme NL B.V.", slug: "acme", ats: "bamboohr" as const },
      { name: "Known B.V.", slug: "known", ats: "bamboohr" as const },
    ];
    const existing = [{ name: "Known", ats: "bamboohr" as const, token: "Known", markets: ["NL" as const] }];
    const recorded: string[] = [];
    const found = await runSponsorProbe(jobs, existing, {
      concurrency: 2,
      probeImpl: async (_sponsor, slug, ats) => ({ name: slug, ats, token: slug }),
      onHit: (hit) => recorded.push(`${hit.ats}:${hit.token}`),
    });
    expect(found).toHaveLength(1);
    expect(recorded).toEqual(["bamboohr:acme"]);
  });
});

describe("keepNlHits (T-100)", () => {
  const hit = (token: string, sponsor: string) => ({
    hit: { name: sponsor, ats: "bamboohr" as const, token },
    job: { name: sponsor, slug: token, ats: "bamboohr" as const },
  });

  it("keeps a name match only when the board lists a Dutch vacancy", async () => {
    const found = [hit("nl", "Nl B.V."), hit("florida", "Itec B.V."), hit("dead", "Dead B.V.")];
    const { kept, dropped } = await keepNlHits(found, async (cands) =>
      cands.map((board) => ({
        board,
        live: board.token !== "dead",
        error: board.token === "dead" ? "HTTP 404" : null,
        postings: 3,
        nlPostings: board.token === "nl" ? 2 : 0,
      })),
    );
    expect(kept.map((v) => v.board.token)).toEqual(["nl"]);
    expect(dropped.map((v) => v.board.token)).toEqual(["florida", "dead"]);
  });
});
