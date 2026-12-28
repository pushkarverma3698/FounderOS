/**
 * Tests for the aggregator source adapters and sweep orchestrator.
 *
 * These test the pure conversion logic without hitting real APIs. Each adapter's
 * `toAggregatorJob` is tested via the public surface — constructing the source
 * and feeding it mocked fetch responses.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Arbeitnow ────────────────────────────────────────────────────────────────

describe("arbeitnow adapter", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses a single-page response into AggregatorJobs", async () => {
    const mockResponse = {
      data: [
        {
          slug: "test-job",
          company_name: "TestCorp",
          title: "Senior Engineer",
          description: "Build things",
          remote: true,
          url: "https://www.arbeitnow.com/view/test-job",
          tags: ["typescript", "react"],
          location: "Amsterdam, NL",
          created_at: 1725148800, // 2024-09-01T00:00:00Z
        },
        {
          // Missing title — should be skipped
          company_name: "SkipCorp",
          title: "",
          url: "https://example.com/skip",
        },
      ],
      links: { next: null },
      meta: { current_page: 1 },
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(mockResponse),
    });

    const { createArbeitnowSource } = await import(
      "../../../src/tools/jobhunt/aggregators/arbeitnow.js"
    );
    const source = createArbeitnowSource();
    const jobs = (await source.fetchJobs())!;

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      title: "Senior Engineer",
      company: "TestCorp",
      source: "arbeitnow",
      location: "Amsterdam, NL",
    });
    expect(jobs[0]!.postedAt).toBeInstanceOf(Date);
  });

  it("returns empty on HTTP error", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 500 });

    const { createArbeitnowSource } = await import(
      "../../../src/tools/jobhunt/aggregators/arbeitnow.js"
    );
    const source = createArbeitnowSource();
    const jobs = (await source.fetchJobs())!;

    expect(jobs).toHaveLength(0);
  });
});

// ── Himalayas ────────────────────────────────────────────────────────────────

describe("himalayas adapter", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses cursor-paginated response with applicationLink and unix pubDate", async () => {
    const page1 = {
      jobs: [
        {
          id: "abc",
          title: "Full Stack Dev",
          companyName: "HimCorp",
          applicationLink: "https://himalayas.app/jobs/abc/apply",
          description: "Build full stack",
          locationRestrictions: ["Netherlands", "Germany"],
          pubDate: 1725148800,
          categories: ["engineering"],
        },
      ],
      nextCursor: null,
      totalCount: 1,
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(page1),
    });

    const { createHimalayasSource } = await import(
      "../../../src/tools/jobhunt/aggregators/himalayas.js"
    );
    const source = createHimalayasSource();
    const jobs = (await source.fetchJobs())!;

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      title: "Full Stack Dev",
      company: "HimCorp",
      source: "himalayas",
      location: "Netherlands, Germany",
    });
  });
});

// ── Jobicy ───────────────────────────────────────────────────────────────────

describe("jobicy adapter", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses response into AggregatorJobs", async () => {
    const mockResponse = {
      jobCount: 1,
      jobs: [
        {
          id: 456,
          url: "https://jobicy.com/jobs/456-test",
          jobTitle: "DevOps Engineer",
          companyName: "CloudCo",
          jobGeo: "Europe",
          jobDescription: "Deploy things",
          pubDate: "2024-09-01",
          jobIndustry: ["cloud"],
        },
      ],
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(mockResponse),
    });

    const { createJobicySource } = await import(
      "../../../src/tools/jobhunt/aggregators/jobicy.js"
    );
    const source = createJobicySource();
    const jobs = (await source.fetchJobs())!;

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      title: "DevOps Engineer",
      company: "CloudCo",
      source: "jobicy",
      location: "Europe",
    });
  });
});

// ── Adzuna ───────────────────────────────────────────────────────────────────

describe("adzuna adapter", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.ADZUNA_APP_ID;
    delete process.env.ADZUNA_APP_KEY;
  });

  // Recorded shape of GET /v1/api/jobs/nl/search/1 (trimmed to two results).
  const payload = {
    count: 2,
    results: [
      {
        id: "4812345678",
        title: "Senior <strong>Backend</strong> Engineer",
        company: { display_name: "Bol B.V.", __CLASS__: "Adzuna::API::Response::Company" },
        location: { display_name: "Utrecht, Nederland", area: ["Nederland", "Utrecht"] },
        category: { label: "IT Jobs", tag: "it-jobs" },
        description: "Build the <strong>platform</strong> that ...",
        redirect_url: "https://www.adzuna.nl/land/ad/4812345678?se=abc",
        created: "2026-12-27T09:15:00Z",
      },
      { id: "1", title: "", company: { display_name: "NoTitle" }, redirect_url: "https://www.adzuna.nl/land/ad/1" },
    ],
  };

  it("is off without a key and makes no request", async () => {
    globalThis.fetch = vi.fn();
    const { createAdzunaSource } = await import("../../../src/tools/jobhunt/aggregators/adzuna.js");
    expect(await createAdzunaSource().fetchJobs()).toBeNull();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("is off with only one of the two env vars", async () => {
    process.env.ADZUNA_APP_ID = "id";
    globalThis.fetch = vi.fn();
    const { createAdzunaSource } = await import("../../../src/tools/jobhunt/aggregators/adzuna.js");
    expect(await createAdzunaSource().fetchJobs()).toBeNull();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("parses a recorded NL payload, labelled Adzuna, and stops on a short page", async () => {
    process.env.ADZUNA_APP_ID = "id";
    process.env.ADZUNA_APP_KEY = "key";
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(payload) });
    const { createAdzunaSource } = await import("../../../src/tools/jobhunt/aggregators/adzuna.js");
    const jobs = (await createAdzunaSource().fetchJobs())!;

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      title: "Senior Backend Engineer",
      company: "Bol B.V.",
      location: "Utrecht, Nederland",
      source: "adzuna",
      url: "https://www.adzuna.nl/land/ad/4812345678?se=abc",
      tags: ["Adzuna", "IT Jobs"],
    });
    expect(jobs[0]!.postedAt?.toISOString()).toBe("2026-12-27T09:15:00.000Z");
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const calledUrl = String((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]);
    expect(calledUrl).toContain("api.adzuna.com/v1/api/jobs/nl/search/1");
  });

  it("reports a failure (throws) and does not retry on 429 or a bad key", async () => {
    process.env.ADZUNA_APP_ID = "id";
    process.env.ADZUNA_APP_KEY = "key";
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    const { createAdzunaSource } = await import("../../../src/tools/jobhunt/aggregators/adzuna.js");
    await expect(createAdzunaSource().fetchJobs()).rejects.toThrow(/HTTP 429/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("asks for the IT category only", async () => {
    process.env.ADZUNA_APP_ID = "id";
    process.env.ADZUNA_APP_KEY = "key";
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ results: [] }) });
    const { createAdzunaSource } = await import("../../../src/tools/jobhunt/aggregators/adzuna.js");
    await createAdzunaSource().fetchJobs();
    expect(String((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0])).toContain("category=it-jobs");
  });

  it("skips a second fetch inside the 6-hour cooldown", async () => {
    process.env.ADZUNA_APP_ID = "id";
    process.env.ADZUNA_APP_KEY = "key";
    vi.stubEnv("NODE_ENV", "production");
    try {
      vi.resetModules();
      globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ results: [] }) });
      const { createAdzunaSource } = await import("../../../src/tools/jobhunt/aggregators/adzuna.js");
      const source = createAdzunaSource();
      expect(await source.fetchJobs()).toEqual([]);
      expect(await source.fetchJobs()).toBeNull();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("treats adzuna.nl rows as having no employer link and never fetches them", async () => {
    const { hasNoEmployerLink, isAdzunaUrl } = await import("../../../src/tools/jobhunt/aggregator-apply-url.js");
    expect(isAdzunaUrl("https://www.adzuna.nl/land/ad/1")).toBe(true);
    expect(hasNoEmployerLink("https://www.adzuna.nl/land/ad/1")).toBe(true);
    expect(hasNoEmployerLink("https://boards.greenhouse.io/acme/jobs/1")).toBe(false);

    globalThis.fetch = vi.fn();
    const { verifyLiveness } = await import("../../../src/tools/jobhunt/liveness.js");
    const [res] = await verifyLiveness([{ url: "https://www.adzuna.nl/land/ad/1", source: "adzuna" } as never]);
    expect(res!.liveness).toBe("unverifiable");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("never classifies an Adzuna page as a form to open", async () => {
    const { classifyFormUrl } = await import("../../../src/tools/jobhunt/form-platform.js");
    expect(classifyFormUrl("https://www.adzuna.nl/land/ad/4812345678?se=abc").supported).toBe(false);
  });

  it("resolves an Adzuna row by employer name without calling the redirect", async () => {
    const { resolveAggregatorRow } = await import("../../../src/tools/jobhunt/aggregator-resolve.js");
    const redirect = vi.fn();
    const out = await resolveAggregatorRow(
      { company: "Bol B.V.", title: "Backend Engineer", url: "https://www.adzuna.nl/land/ad/1" },
      { redirect, boards: () => [], fetchBoard: vi.fn(), register: vi.fn() } as never,
    );
    expect(redirect).not.toHaveBeenCalled();
    expect(out.url).toBeNull();
  });
});

// ── Aggregator Sweep ─────────────────────────────────────────────────────────

describe("sweepAggregators", () => {
  it("converts aggregator jobs to FreeCandidate shape", async () => {
    // The sweep calls all sources. Mock fetch to return a known job from one
    // source and empty from the rest.
    const originalFetch = globalThis.fetch;
    let callCount = 0;

    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      callCount++;
      if (typeof url === "string" && url.includes("arbeitnow")) {
        return {
          ok: true,
          json: () =>
            Promise.resolve({
              data: [
                {
                  title: "Engineer",
                  company_name: "ArbCorp",
                  url: "https://boards.greenhouse.io/arbcorp/jobs/123",
                  location: "NL",
                  description: "Build things",
                  created_at: 1725148800,
                },
              ],
              links: { next: null },
            }),
        };
      }
      // All other sources return empty
      return { ok: true, json: () => Promise.resolve({ data: [], jobs: [] }) };
    });

    try {
      const { sweepAggregators } = await import(
        "../../../src/tools/jobhunt/aggregator-source.js"
      );
      const result = await sweepAggregators();

      expect(result.candidates.length).toBeGreaterThanOrEqual(1);

      const arbCandidate = result.candidates.find(
        (c) => c.board.name === "ArbCorp",
      );
      expect(arbCandidate).toBeDefined();
      expect(arbCandidate!.title).toBe("Engineer");
      expect(arbCandidate!.description).toBe("Build things");

      // Board token should be harvested from the Greenhouse URL
      const ghToken = result.harvestedTokens.find(
        (t) => t.ats === "greenhouse" && t.token === "arbcorp",
      );
      expect(ghToken).toBeDefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
