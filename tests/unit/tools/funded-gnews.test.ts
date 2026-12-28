/** The publisher's URL behind a Google News link (T-135). Replies are shaped like the real ones of 2026-12-28. */
import { describe, expect, it, vi } from "vitest";
import { fetchGoogle, googleNewsId, parseResolved, resolveGoogleNews } from "../../../src/tools/jobhunt/funded-gnews.js";
import { readResearchPage } from "../../../src/jobs/funded-research-run.js";

const ID = "CBMiU0FVX3lxTE92WHNPczI4Z1cy";
const LINK = `https://news.google.com/rss/articles/${ID}?oc=5`;
const reply = (url: string): string => `)]}'\n\n${JSON.stringify([["wrb.fr", "Fbv4je", JSON.stringify(["garturlres", url, 1]), null, null, null, "generic"], ["di", 17]])}`;
const res = (body: string, status = 200) => ({ ok: status === 200, status, text: async () => body });
const PAGE = `${"x".repeat(590_000)}<div data-n-a-ts="1798455816" data-n-a-sg="AcrgZTDO"></div>`;

describe("Google News links", () => {
  it("reads the id only from a Google News article link", () => {
    expect(googleNewsId(LINK)).toBe(ID);
    expect(googleNewsId(`https://news.google.com/articles/${ID}`)).toBe(ID);
    for (const other of ["https://eu-startups.com/a", `https://news.google.com.evil.example/articles/${ID}`, "https://news.google.com/rss/search?q=x"]) expect(googleNewsId(other)).toBeNull();
  });

  it("posts the page's signature back and returns the publisher's URL", async () => {
    const f = vi.fn().mockResolvedValueOnce(res(PAGE)).mockResolvedValueOnce(res(reply("https://news.example/zentrio")));
    expect(await resolveGoogleNews(ID, f)).toBe("https://news.example/zentrio");
    const sent = new URLSearchParams(f.mock.calls[1]![1].body as string).get("f.req")!;
    for (const part of [ID, "1798455816", "AcrgZTDO"]) expect(sent).toContain(part);
  });

  it("is null, never a throw, when Google limits, changes the page or answers something else", async () => {
    expect(await resolveGoogleNews(ID, vi.fn().mockResolvedValue(res("", 429)))).toBeNull();
    expect(await resolveGoogleNews(ID, vi.fn().mockResolvedValue(res("<html></html>")))).toBeNull();
    expect(await resolveGoogleNews(ID, vi.fn().mockResolvedValueOnce(res(PAGE)).mockResolvedValueOnce(res(")]}'\n\nnope")))).toBeNull();
    expect(await resolveGoogleNews(ID, vi.fn().mockRejectedValue(new Error("net")))).toBeNull();
    expect(parseResolved(reply("javascript:alert(1)"))).toBeNull();
    expect(parseResolved(reply(LINK))).toBeNull();
  });

  it("follows Google's own consent hop back to the article, and a redirect to anywhere else fails", async () => {
    const init = { headers: {}, signal: AbortSignal.timeout(1_000), redirect: "manual" as const };
    const to = (location: string) => new Response(null, { status: 302, headers: { location } });
    const good = vi.fn().mockResolvedValueOnce(to("https://consent.google.com/c/o?x=1")).mockResolvedValueOnce(to(`${LINK}&ucbcb=1`)).mockResolvedValueOnce(new Response("page"));
    expect(await (await fetchGoogle(LINK, init, good)).text()).toBe("page");
    expect(good.mock.calls[2]![0]).toBe(`${LINK}&ucbcb=1`);
    for (const bad of ["https://evil.example/", "http://news.google.com/x", "https://news.google.com.evil.example/"]) {
      const f = vi.fn().mockResolvedValue(to(bad));
      expect((await fetchGoogle(LINK, init, f)).ok).toBe(false);
      expect(f).toHaveBeenCalledTimes(1);
    }
    const loop = vi.fn(async () => to(LINK));
    expect((await fetchGoogle(LINK, init, loop as unknown as typeof fetch)).ok).toBe(false);
    expect(loop).toHaveBeenCalledTimes(5);
  });

  it("research opens the publisher, retries later when it is unknown, and leaves other links alone", async () => {
    const read = vi.fn(async (url: string) => ({ url, text: "t", links: [] }));
    expect(await readResearchPage(LINK, async () => "https://news.example/zentrio", read)).toMatchObject({ url: "https://news.example/zentrio" });
    expect(await readResearchPage(LINK, async () => null, read)).toBe("refused");
    const resolve = vi.fn();
    await readResearchPage("https://eu-startups.com/a", resolve, read);
    expect(resolve).not.toHaveBeenCalled();
    expect(read).toHaveBeenLastCalledWith("https://eu-startups.com/a");
  });
});
