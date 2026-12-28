import { describe, it, expect } from "vitest";
import { insightLine, isDuplicateRound, scoreStartup, type RoundIdentity } from "../../../src/tools/jobhunt/funded-score.js";
import { DIGEST_MAX_ROWS, formatAmount, renderDigest, renderRow, type DigestRow } from "../../../src/tools/jobhunt/funded-digest-format.js";

describe("scoreStartup", () => {
  it("job target: NL based or on the IND register, AI or software", () => {
    expect(scoreStartup({ country: "NL", sector: "software", round: "series-b", isSponsor: false }).verdict).toBe("job_target");
    expect(scoreStartup({ country: "DE", sector: "ai", round: "series-b", isSponsor: true })).toMatchObject({ verdict: "job_target", reason: expect.stringContaining("IND recognised-sponsor register") });
  });
  it("says when a job target is also a client lead", () => {
    expect(scoreStartup({ country: "NL", sector: "ai", round: "seed", isSponsor: false }).reason).toContain("client lead");
    // A Dutch address alone never earns the visa claim: only the register does.
    expect(scoreStartup({ country: "NL", sector: "ai", round: "seed", isSponsor: false }).reason).not.toContain("can sponsor a visa");
    expect(scoreStartup({ country: "NL", sector: "ai", round: "seed", isSponsor: true }).reason).toContain("can sponsor a visa");
  });
  it("client lead: AI or dev tool, pre-seed to Series A, anywhere", () => {
    expect(scoreStartup({ country: "US", sector: "dev_tool", round: "pre-seed", isSponsor: false }).verdict).toBe("client_lead");
    expect(scoreStartup({ country: "US", sector: "ai", round: "series-a", isSponsor: false }).verdict).toBe("client_lead");
  });
  it("a seed software startup in India is a client lead", () => {
    expect(scoreStartup({ country: "IN", sector: "software", round: "seed", isSponsor: false })).toMatchObject({ verdict: "client_lead", reason: expect.stringContaining("software") });
    expect(scoreStartup({ country: null, sector: "software", round: "series-a", isSponsor: false }).verdict).toBe("client_lead");
  });
  it("flags a round above 10 times the usual top for its stage as doubtful, and keeps the verdict", () => {
    const big = scoreStartup({ country: "IN", sector: "ai", round: "seed", isSponsor: false, amountMillions: 400, currency: "USD" });
    expect(big.verdict).toBe("client_lead");
    expect(big.reason).toContain("Doubtful");
    expect(scoreStartup({ country: "IN", sector: "ai", round: "seed", isSponsor: false, amountMillions: 5, currency: "USD" }).reason).not.toContain("Doubtful");
    // 400 million rupees is about 5 million dollars: not doubtful
    expect(scoreStartup({ country: "IN", sector: "ai", round: "seed", isSponsor: false, amountMillions: 400, currency: "INR" }).reason).not.toContain("Doubtful");
  });
  it("skip, with the reason: late round abroad, plain software abroad, other sector, unknown round", () => {
    expect(scoreStartup({ country: "US", sector: "ai", round: "series-c-plus", isSponsor: false })).toMatchObject({ verdict: "skip", reason: expect.stringContaining("not pre-seed to Series A") });
    expect(scoreStartup({ country: "US", sector: "software", round: "series-b", isSponsor: false }).verdict).toBe("skip");
    expect(scoreStartup({ country: "NL", sector: "other", round: "seed", isSponsor: true })).toMatchObject({ verdict: "skip", reason: expect.stringContaining("not an AI or software") });
    expect(scoreStartup({ country: "US", sector: "ai", round: null, isSponsor: false }).verdict).toBe("skip");
  });
});

describe("isDuplicateRound", () => {
  const base: RoundIdentity = { companyKey: "acme", round: "seed", amountMillions: 5, currency: "EUR", announcedAt: new Date("2026-12-20") };
  it("is the same round from another site, even with a rounded amount", () => {
    expect(isDuplicateRound({ ...base, amountMillions: 5.1, announcedAt: new Date("2026-12-22") }, [base])).toBe(true);
  });
  it("a later round of the same company is a new row", () => {
    expect(isDuplicateRound({ ...base, round: "series-a", amountMillions: 20 }, [base])).toBe(false);
  });
  it("the same round label a year later is a new row", () => {
    expect(isDuplicateRound({ ...base, announcedAt: new Date("2027-12-20") }, [base])).toBe(false);
  });
  it("another company is a new row", () => {
    expect(isDuplicateRound({ ...base, companyKey: "acmeco" }, [base])).toBe(false);
  });
  it("with no round named, different amounts are different rounds and unknown amounts are the same", () => {
    const noRound = { ...base, round: null };
    expect(isDuplicateRound({ ...noRound, amountMillions: 50 }, [noRound])).toBe(false);
    expect(isDuplicateRound({ ...noRound, amountMillions: null }, [noRound])).toBe(true);
  });
});

describe("insightLine", () => {
  it("is computed from the rows and null when there are too few", () => {
    const rows = [
      { verdict: "job_target", country: "NL", sector: "ai" }, { verdict: "client_lead", country: "US", sector: "ai" }, { verdict: "skip", country: "NL", sector: "other" },
    ] as const;
    expect(insightLine(rows)).toBe("Last 7 days: 3 funded startups tracked, 2 in the Netherlands; most are AI (2); 1 job targets and 1 client leads.");
    expect(insightLine(rows.slice(0, 2))).toBeNull();
  });
});

const row = (over: Partial<DigestRow> = {}): DigestRow => ({
  company: "Acme", round: "seed", amountMillions: 4.5, currency: "EUR", country: "NL", whatItDoes: "Builds things", verdict: "job_target",
  reason: "Based in the Netherlands.", articleUrl: "https://x.example/a?b=1&c=2", articleTitle: "Acme raises", ...over,
});

describe("digest rendering", () => {
  it("formats amounts", () => {
    expect(formatAmount(500, "USD")).toBe("$500M");
    expect(formatAmount(4.5, "EUR")).toBe("€4.5M");
    expect(formatAmount(0.25, "EUR")).toBe("€250K");
    expect(formatAmount(1200, "GBP")).toBe("£1.2B");
    expect(formatAmount(12, "CHF")).toBe("12M CHF");
    expect(formatAmount(null, "EUR")).toBeNull();
  });

  it("escapes every feed string for Telegram HTML", () => {
    const html = renderRow(row({ company: "Bloom & <b>Wild</b>", whatItDoes: "Sells <script>x</script> & more", reason: "a < b", articleTitle: "T <i>" }), 1);
    expect(html).not.toMatch(/<script|<b>Wild|<i>"/);
    expect(html).toContain("Bloom &amp; &lt;b&gt;Wild&lt;/b&gt;");
    expect(html).toContain("&amp;c=2");
  });

  it("drops a non-http link and keeps the row", () => {
    const html = renderRow(row({ articleUrl: "javascript:alert(1)" }), 1);
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("javascript");
  });

  it("names at most 8 and stays under 4096 characters with long fields", () => {
    const long = "x".repeat(400);
    const rows = Array.from({ length: 20 }, (_, i) => row({ company: `Company ${i}`, whatItDoes: long, reason: long, articleTitle: long }));
    const out = renderDigest(rows, { dateLabel: "27 Dec", insight: "insight", notice: "Note: x." });
    expect(out.included).toBeLessThanOrEqual(DIGEST_MAX_ROWS);
    expect(out.text.length).toBeLessThanOrEqual(4096);
    expect(out.text).toContain("more are waiting");
  });
});

describe("mergeDuplicateRounds", () => {
  const mk = (over: Partial<import("../../../src/tools/jobhunt/funded-extract.js").ExtractedRound>) => ({
    company: "Desert Ant Labs", round: null, amountMillions: 21, currency: "EUR", country: null, whatItDoes: null, sector: "ai" as const,
    announcedAt: new Date("2026-12-26"), article: { key: "k", title: "t", url: "https://a.example/1", summary: "", source: "S", publishedAt: null }, ...over,
  });
  it("keeps the first link and fills the round the first headline did not name", async () => {
    const { mergeDuplicateRounds } = await import("../../../src/tools/jobhunt/funded-score.js");
    const second = mk({ round: "seed", whatItDoes: "AI on your own device", article: { key: "k2", title: "t2", url: "https://b.example/2", summary: "", source: "S", publishedAt: null } });
    const [one, ...rest] = mergeDuplicateRounds([mk({}), second]);
    expect(rest).toEqual([]);
    expect(one).toMatchObject({ round: "seed", whatItDoes: "AI on your own device", article: { url: "https://a.example/1" } });
  });
  it("keeps a different company as its own record", async () => {
    const { mergeDuplicateRounds } = await import("../../../src/tools/jobhunt/funded-score.js");
    expect(mergeDuplicateRounds([mk({}), mk({ company: "Other Co" })])).toHaveLength(2);
  });
});

describe("worldwide amounts and ranking (T-141)", async () => {
  const { amountInSource, countryInSource } = await import("../../../src/tools/jobhunt/funded-verify.js");
  const { rankRows } = await import("../../../src/jobs/funded-export.js");
  it("reads rupee crore amounts and an Estonian city", () => {
    expect(amountInSource(40, "INR", "Pune startup raises ₹4 crore in seed round")).toBe(true);
    expect(amountInSource(25, "INR", "Acme raises Rs 25 million")).toBe(true);
    expect(countryInSource("EE", "Tallinn-based Acme raises seed")).toBe("EE");
    expect(countryInSource("IN", "Bengaluru-based Acme raises seed")).toBe("IN");
  });
  it("ranks AI and developer tools above software among client leads", () => {
    const row = (company: string, sector: string, day: number) => ({ company, sector, verdict: "client_lead", announced_at: new Date(Date.UTC(2026, 11, day)) }) as never;
    expect(rankRows([row("soft", "software", 28), row("ai", "ai", 27)]).map((r) => (r as { company: string }).company)).toEqual(["ai", "soft"]);
  });
});
