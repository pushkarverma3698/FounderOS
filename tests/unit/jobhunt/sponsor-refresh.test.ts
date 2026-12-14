/**
 * T-102: the IND register was 138 days old and every employer recognised since read `not-sponsor`.
 * Pins the staleness downgrade, the 90% swap guard, the runtime-path preference and the digest line.
 */
import { describe, test, expect } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyStaleness, registerPathFrom, registerStaleness, SPONSOR_REGISTER_PATH } from "../../../src/tools/jobhunt/sponsor-registry.js";
import { buildSponsorIndex, matchSponsor } from "../../../src/tools/jobhunt/sponsor-match.js";
import { swapRegister, registerAgeLine, runSponsorRefresh, REFRESH_MIN_RATIO } from "../../../src/tools/jobhunt/sponsor-refresh.js";

const NOW = new Date("2026-12-14T09:00:00Z");
const index = buildSponsorIndex(["Adyen N.V.", "Booking.com B.V."]);
const stale = registerStaleness(new Date("2026-07-29T00:00:00Z"), NOW);
const fresh = registerStaleness(new Date("2026-12-02T00:00:00Z"), NOW);

describe("applyStaleness", () => {
  test("stale register + miss -> uncertain, with the age in the evidence", () => {
    const m = applyStaleness(matchSponsor("Brand New Recognised Co", index), stale);
    expect(m.verdict).toBe("uncertain");
    expect(m.staleMiss).toBe(true);
    expect(m.evidence).toContain("138 days old");
  });
  test("fresh register + miss -> not-sponsor", () => {
    expect(applyStaleness(matchSponsor("Brand New Recognised Co", index), fresh).verdict).toBe("not-sponsor");
  });
  test("a positive stays a positive however old the register is", () => {
    expect(applyStaleness(matchSponsor("Adyen N.V.", index), stale).verdict).toBe("sponsor");
  });
});

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `Company ${i} B.V.`, kvk: String(10000000 + i) }));
const tmp = () => join(mkdtempSync(join(tmpdir(), "t102-")), "reg.csv");

describe("swapRegister", () => {
  test("refuses a file with under 90% of the old entries and leaves the old one", () => {
    const path = tmp();
    expect(swapRegister(path, rows(1000), NOW, tmp()).swapped).toBe(true);
    const r = swapRegister(path, rows(Math.floor(1000 * REFRESH_MIN_RATIO) - 1), NOW);
    expect(r.swapped).toBe(false);
    expect(readFileSync(path, "utf8").split("\n").length).toBe(1002);
  });
  test("accepts exactly 90% and stamps the scrape date", () => {
    const path = tmp();
    swapRegister(path, rows(1000), NOW, tmp());
    expect(swapRegister(path, rows(900), new Date("2027-01-02T03:00:00Z")).swapped).toBe(true);
    expect(readFileSync(path, "utf8").startsWith("# scraped: 2027-01-02")).toBe(true);
  });
  test("writes a first file when none exists and no fallback exists", () => {
    const path = tmp();
    expect(swapRegister(path, rows(1200), NOW, tmp())).toMatchObject({ swapped: true, before: 0, after: 1200 });
    expect(existsSync(path)).toBe(true);
  });
  test("first run: the guard counts the git fallback, so a short scrape is refused", () => {
    const fallback = tmp();
    swapRegister(fallback, rows(1000), NOW, tmp());
    const path = tmp();
    expect(swapRegister(path, rows(899), NOW, fallback)).toMatchObject({ swapped: false, before: 1000, after: 899 });
    expect(existsSync(path)).toBe(false);
  });
});

describe("runSponsorRefresh", () => {
  test("a failed fetch swaps nothing and reports", async () => {
    const path = tmp();
    const out = await runSponsorRefresh({ path, fetchRows: async () => { throw new Error("boom"); }, now: NOW, send: async () => {} });
    expect(out.swapped).toBe(false);
    expect(existsSync(path)).toBe(false);
  });
  test("runSponsorRefresh never throws even if send fails", async () => {
    const path = tmp();
    swapRegister(path, rows(5), NOW, tmp());
    const out = await runSponsorRefresh({ path, fetchRows: async () => rows(5), now: NOW, send: async () => { throw new Error("tg down"); } });
    expect(out.swapped).toBe(true);
    expect(existsSync(path)).toBe(true);
  });
});

describe("registerPathFrom", () => {
  test("prefers the runtime copy when it exists, else the git file", () => {
    expect(registerPathFrom({}, () => false)).toBe(SPONSOR_REGISTER_PATH);
    expect(registerPathFrom({ IND_SPONSOR_REGISTER_PATH: "/x/y.csv" }, () => true)).toBe("/x/y.csv");
    expect(registerPathFrom({ HOME: "/h" }, () => true)).toBe("/h/.founderos/ind-sponsors-work.csv");
  });
});

describe("registerAgeLine", () => {
  test("one line with the age while stale, nothing while fresh", () => {
    expect(registerAgeLine(stale)).toContain("138");
    expect(registerAgeLine(fresh)).toBeNull();
  });
});

