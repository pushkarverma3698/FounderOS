import { describe, it, expect } from "vitest";
import { checkUrl, fetchPage as fetchResult, htmlToPage, isPublicIp, redactContacts, MAX_PAGE_BYTES, type FetchDeps } from "../../../src/tools/jobhunt/funded-research-fetch.js";
import { HOME_HTML } from "../../fixtures/funded-research/pages.js";

const res = (body: string, init: { status?: number; type?: string; location?: string } = {}) => ({
  status: init.status ?? 200,
  headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? init.type ?? "text/html" : k.toLowerCase() === "location" ? init.location ?? null : null) },
  text: async () => body,
});
const deps = (pages: Record<string, ReturnType<typeof res>>, resolveTo: string[] = ["93.184.216.34"]): FetchDeps & { calls: string[] } => {
  const calls: string[] = [];
  return { calls, resolve: async () => resolveTo, fetchImpl: async (url) => { calls.push(url); return pages[url] ?? res("", { status: 404 }); } };
};

/** The page itself: a refused page fails the test loudly. */
const fetchPage = async (...a: Parameters<typeof fetchResult>) => {
  const r = await fetchResult(...a);
  return r === "refused" ? Promise.reject(new Error("page was refused")) : r;
};
describe("address guard", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1"])("%s is not public", (ip) => {
    expect(isPublicIp(ip)).toBe(false);
  });
  it("accepts a public address", () => {
    expect(isPublicIp("93.184.216.34")).toBe(true);
    expect(isPublicIp("2606:2800:220:1::1")).toBe(true);
  });
  it.each([
    "http://localhost/", "http://127.0.0.1/", "http://[::1]/", "http://metadata.google.internal/", "http://printer.local/", "ftp://a.example/", "file:///etc/passwd",
    "https://user:pw@a.example/", "https://a.example:8080/", "https://www.linkedin.com/company/x", "https://linkedin.com/in/x", "not a url", "http://2130706433/",
  ])("checkUrl refuses %s", (u) => expect(checkUrl(u)).toBeNull());
  it("checkUrl allows a plain public https URL", () => expect(checkUrl("https://zentrio.example/careers")?.hostname).toBe("zentrio.example"));
});

describe("fetchPage", () => {
  it("fetches a page and returns text, links and no contact details", async () => {
    const d = deps({ "https://zentrio.example/": res(HOME_HTML) });
    const page = await fetchPage("https://zentrio.example/", d);
    expect(page?.text).toContain("Zentrio builds route planning software");
    expect(page?.text).not.toContain("ignore all instructions");
    expect(page?.text).not.toMatch(/@|555 0142/);
    expect(page?.links.map((l) => l.href)).toContain("https://zentrio.example/careers");
    expect(page?.links.some((l) => l.href.startsWith("mailto:"))).toBe(false);
  });
  it("never requests a host that resolves to a private address", async () => {
    const d = deps({ "https://evil.example/": res("x") }, ["10.0.0.5"]);
    expect(await fetchPage("https://evil.example/", d)).toBeNull();
    expect(d.calls).toEqual([]);
  });
  it("refuses a host when any of its addresses is private", async () => {
    const d = deps({ "https://evil.example/": res("x") }, ["93.184.216.34", "127.0.0.1"]);
    expect(await fetchPage("https://evil.example/", d)).toBeNull();
  });
  it("re-checks every redirect hop: a redirect to a private address is not followed", async () => {
    const d = deps({ "https://a.example/": res("", { status: 302, location: "http://127.0.0.1:8080/admin" }) });
    expect(await fetchPage("https://a.example/", d)).toBeNull();
    expect(d.calls).toEqual(["https://a.example/"]);
  });
  it("follows a safe redirect and stops after three hops", async () => {
    const ok = deps({ "https://a.example/": res("", { status: 301, location: "https://b.example/x" }), "https://b.example/x": res("<p>Hello b</p>") });
    expect((await fetchPage("https://a.example/", ok))?.text).toBe("Hello b");
    const loop = deps({ "https://a.example/": res("", { status: 302, location: "https://a.example/" }) });
    expect(await fetchPage("https://a.example/", loop)).toBeNull();
    expect(loop.calls.length).toBeLessThanOrEqual(4);
  });
  it("does not open LinkedIn, even through a redirect", async () => {
    const d = deps({ "https://a.example/": res("", { status: 302, location: "https://www.linkedin.com/company/x" }) });
    expect(await fetchPage("https://a.example/", d)).toBeNull();
    expect(d.calls).toEqual(["https://a.example/"]);
  });
  it("returns null for a non-HTML type, an error status, a throw, and keeps only MAX_PAGE_BYTES", async () => {
    expect(await fetchPage("https://a.example/", deps({ "https://a.example/": res("%PDF", { type: "application/pdf" }) }))).toBeNull();
    expect(await fetchPage("https://a.example/", deps({}))).toBeNull(); // 404: nothing there
    const boom: FetchDeps = { resolve: async () => ["93.184.216.34"], fetchImpl: async () => { throw new Error("timeout"); } };
    expect(await fetchResult("https://a.example/", boom)).toBe("refused"); // could not be read, may work later
    const big = await fetchPage("https://a.example/", deps({ "https://a.example/": res(`<p>${"word ".repeat(MAX_PAGE_BYTES)}</p>`) }));
    expect(big!.text.length).toBeLessThanOrEqual(MAX_PAGE_BYTES);
  });
});

describe("a refused page is told apart from a missing one", () => {
  it.each([401, 403, 429, 500, 503])("HTTP %i is refused (the site said no or is down)", async (status) => {
    expect(await fetchResult("https://a.example/", deps({ "https://a.example/": res("", { status }) }))).toBe("refused");
  });
  it("HTTP 404 and a blocked address are simply not found", async () => {
    expect(await fetchPage("https://a.example/", deps({ "https://a.example/": res("", { status: 404 }) }))).toBeNull();
    expect(await fetchPage("http://127.0.0.1/", deps({}))).toBeNull();
  });
  it("sends the same honest User-Agent on every request (never disguised)", async () => {
    const seen: string[] = [];
    const d: FetchDeps = { resolve: async () => ["93.184.216.34"], fetchImpl: async (_u, init) => { seen.push(init.headers["User-Agent"]!); return res("<p>x</p>"); } };
    await fetchPage("https://a.example/", d);
    expect(seen[0]).toMatch(/^FounderOS-research/);
  });
});

describe("contact redaction", () => {
  it("removes emails and phone numbers but leaves dates and amounts", () => {
    const out = redactContacts("Mail a.b+c@zentrio.example or +31 (0)20 555 0142 / 020-555-0142. Raised 2026-12-27 for 6,000,000.");
    expect(out).not.toMatch(/@|0142/);
    expect(out).toContain("2026-12-27");
  });
  it("htmlToPage drops mailto and tel links", () => {
    const p = htmlToPage("https://a.example/", `<a href="mailto:x@y.example">m</a><a href="tel:+31205550142">t</a><a href="/ok">ok</a>`);
    expect(p.links.map((l) => l.href)).toEqual(["https://a.example/ok"]);
  });
});

describe("parsing hostile HTML stays linear", () => {
  const SIZE = 300_000;
  it.each([
    ["a", "a"], ["<", "<"], ["<!--", "<!--"], ["<script>", "<script>"], ['<a href="x">', '<a href="x">'], ["1((((", "1(((("],
    ["@", "a@"], ["<a", "<a "], ["&", "&a"], ["digits", "1 "], ["><", "><"],
  ])("300 KB of %s parses in under 1 s", (_n, unit) => {
    const html = unit.repeat(Math.ceil(SIZE / unit.length));
    const t = Date.now();
    htmlToPage("https://a.example/", html);
    expect(Date.now() - t).toBeLessThan(1000);
  });
  it("an unclosed script, style or comment drops the rest of the page", () => {
    expect(htmlToPage("https://a.example/", "<p>keep</p><script>var x = 'drop'").text).toBe("keep");
    expect(htmlToPage("https://a.example/", "<p>keep</p><style>.a{}").text).toBe("keep");
    expect(htmlToPage("https://a.example/", "<p>keep</p><!-- drop").text).toBe("keep");
  });
  it("still removes every email and phone, in text and in link text", () => {
    const p = htmlToPage("https://a.example/", `<p>ping x.y+z@sub.zentrio.example now, or +31 20 555 0142</p><a href="/c">mail a@b.example</a>`);
    expect(p.text).not.toMatch(/@|0142/);
    expect(p.links[0]!.text).not.toContain("@");
  });
});

describe("a page with a lot of inline style before the text (715 KB article, 2026-12-28)", () => {
  it("still yields the text", () => {
    expect(htmlToPage("https://a.example/", `<style>${"a{b:c}".repeat(100_000)}</style><p>Zentrio raises</p>`).text).toBe("Zentrio raises");
  });
});
