import { describe, it, expect } from "vitest";
import { dossierLines } from "../../../src/tools/jobhunt/funded-dossier.js";
import { countryOf, verifiedFacts } from "../../../src/tools/jobhunt/funded-facts.js";
import { boardOn } from "../../../src/tools/jobhunt/funded-roles.js";
import { findSite, guessSites, ownPages } from "../../../src/tools/jobhunt/funded-site.js";
import { githubRecord, parseBingNews, realSources, ycRecord, type CompanySources } from "../../../src/tools/jobhunt/funded-sources.js";
import { focus, isOrdinaryWord, isSameCompany, topicOf } from "../../../src/tools/jobhunt/funded-text.js";
import { researchCompany, type Brief, type ResearchInput } from "../../../src/tools/jobhunt/funded-research.js";
import { htmlToPage } from "../../../src/tools/jobhunt/funded-research-fetch.js";

const NOW = new Date("2026-12-28T09:20:00Z");
const ARTICLE = "https://news.example/zentrio";
const STORY = "<p>Zentrio raised a seed round. Zentrio builds dispatch and route planning software for bicycle couriers in crowded cities.</p>";
const HOME = "<h1>Zentrio</h1><p>Zentrio plans every route for bicycle couriers and their dispatch desk.</p>";
const page = (html: string, url = "https://zentrio.example/") => htmlToPage(url, html);
const none: CompanySources = { news: async () => [], yc: async () => [], github: async () => [] };

describe("which company a page is about", () => {
  const topic = topicOf("Zentrio", "Route planning for bicycle couriers", []);
  it("needs the name and the subject: another company with the same name is refused", () => {
    expect(isSameCompany("Zentrio plans routes for couriers", topic)).toBe(true);
    expect(isSameCompany("Zentrio is a wedding photography studio", topic)).toBe(false);
    expect(isSameCompany("We plan routes for couriers", topic)).toBe(false);
  });
  it("uses the funding story when there is no one-liner, and the name alone is never enough", () => {
    const story = topicOf("Zentrio", null, ["Zentrio builds dispatch and route planning for bicycle couriers in crowded cities."]);
    expect(isSameCompany("Zentrio: dispatch and route planning for bicycle couriers", story)).toBe(true);
    expect(isSameCompany("Zentrio wedding photography", story)).toBe(false);
    expect(isSameCompany("Zentrio Zentrio", topicOf("Zentrio", null, []))).toBe(false);
  });
  it("a story that writes the name as an ordinary word is not about the company", () => {
    expect(isOrdinaryWord("Amorphous alloys: an amorphous solid, unlike a crystal, is amorphous.", "Amorphous")).toBe(true);
    expect(isOrdinaryWord("Amorphous raised a round. Amorphous reads hospital notes. See amorphous.health.", "Amorphous")).toBe(false);
    expect(isOrdinaryWord("zentrio zentrio", "zentrio")).toBe(false);
  });
  it("focus keeps the parts around the name of a long page", () => {
    const text = `${"menu ".repeat(500)}Zentrio raised money.${" other".repeat(500)}`;
    const cut = focus(text, "Zentrio", 900);
    expect(cut).toContain("Zentrio raised money.");
    expect(cut.length).toBeLessThanOrEqual(900);
  });
});

describe("finding the site", () => {
  const topic = topicOf("Zentrio AI", "Route planning for bicycle couriers", []);
  it("guesses from the name with the country's own ending, and never from a name a domain cannot hold", () => {
    const g = guessSites("Zentrio AI", "NL");
    expect(g[0]).toBe("https://zentrio.ai/");
    expect(g).toEqual(expect.arrayContaining(["https://zentrioai.com/", "https://zentrio.com/", "https://zentrio.nl/"]));
    expect(g.length).toBeLessThanOrEqual(14);
    expect(guessSites("Žentrio", null)).toEqual([]);
  });
  it("takes a guessed address only when its page is about the same company", async () => {
    const site = (text: string) => findSite([], ["https://zentrio.ai/"], topic, async (u) => page(text, u));
    expect((await site("<p>Zentrio AI plans routes for couriers</p>")).home?.url).toBe("https://zentrio.ai/");
    expect((await site("<p>Zentrio AI wedding photography</p>")).home).toBeNull();
  });
  it("drops a guess that lands on a host without the name, and prefers the address that spells the name", async () => {
    const about = "Zentrio AI plans routes for bicycle couriers";
    const read = async (u: string) => (u.includes("zentrio.com") ? page(`<p>${about}</p>`, "https://bought.example/blog") : page(`<p>${about}${u.includes("zentrio-ai") ? " planning" : ""}</p>`, u));
    expect((await findSite([], ["https://zentrio.com/"], topic, read)).home).toBeNull();
    expect((await findSite([], ["https://zentrio-ai.com/", "https://zentrio.ai/"], topic, read)).home?.url).toBe("https://zentrio.ai/");
  });
  it("reads one page per subject, on the company's own host only", () => {
    const p = page('<a href="/about">About</a><a href="/team">Team</a><a href="/careers">Careers</a><a href="https://evil.example/pricing">Pricing</a><a href="/customers">Customers</a>');
    expect(ownPages(p)).toEqual({ careers: ["https://zentrio.example/careers"], others: ["https://zentrio.example/about", "https://zentrio.example/team", "https://zentrio.example/customers"] });
  });
});

describe("a thin one-liner", () => {
  const input: ResearchInput = { company: "Zentrio", whatItDoes: "less work", verdict: "client_lead", articleUrl: ARTICLE };
  const run = (title: string, at?: string) => researchCompany(input, {
    fetchPage: async (u) => (u === "https://paper.example/1" ? page("<p>Zentrio closed its round this week.</p>", u) : "refused"),
    model: async () => ({ content: '{"facts":[]}' }), sources: { ...none, news: async () => [{ title, url: "https://paper.example/1", ...(at ? { at } : {}) }] },
  }, NOW);
  it("a recent headline about this name's funding is used; an old, undated or other one is not", async () => {
    expect((await run("Zentrio raises $6M seed round", "2026-12-20T00:00:00Z")).news).toHaveLength(1);
    expect((await run("Zentrio raises $6M seed round", "2026-06-20T00:00:00Z")).news ?? []).toHaveLength(0);
    expect((await run("Zentrio raises $6M seed round")).news ?? []).toHaveLength(0);
    expect((await run("Zentrio opens a studio", "2026-12-20T00:00:00Z")).news ?? []).toHaveLength(0);
  });
});

describe("public records", () => {
  it("Bing: keeps stories that name the company, with the publisher's address", () => {
    const item = (title: string, url: string) => `<item><title>${title}</title><link>http://www.bing.com/news/apiclick.aspx?ref=x&amp;url=${encodeURIComponent(url)}&amp;c=1</link><description>d</description></item>`;
    expect(parseBingNews(item("Zentrio raises 6M", "https://a.example/1") + item("Othercorp raises", "https://a.example/2") + item("Zentrio again", "javascript:alert(1)"), "Zentrio")).toEqual([{ title: "Zentrio raises 6M", url: "https://a.example/1" }]);
  });
  it("Y Combinator: text, team size and site; a record without a YC address is refused", () => {
    const r = ycRecord({ name: "Zentrio", url: "https://www.ycombinator.com/companies/zentrio", website: "zentrio.example", one_liner: "Routes for couriers", team_size: 7, all_locations: "Utrecht, Netherlands", batch: "Winter 2026" });
    expect(r?.site).toBe("https://zentrio.example/");
    expect(r?.page.text).toContain("Zentrio team size: 7 people.");
    expect(ycRecord({ name: "Zentrio", url: "https://evil.example/" })).toBeNull();
  });
  it("GitHub: languages and own repositories, never an email or a social name", () => {
    const r = githubRecord({ html_url: "https://github.com/zentrio", login: "zentrio", name: "Zentrio", blog: "https://zentrio.example", email: "x@zentrio.example", twitter_username: "zentriohq" }, [{ name: "router", description: "Route solver", language: "Rust" }, { name: "forked", description: "Not theirs", language: "Go", fork: true }]);
    expect(r?.page.text).toContain("Zentrio writes its public code in: Rust.");
    expect(JSON.stringify(r)).not.toMatch(/x@|zentriohq|Not theirs/);
  });
  it("a source that fails or returns garbage is an empty list, and the YC list is read once", async () => {
    let yc = 0;
    const s = realSources(async (url) => { if (url.includes("yc-oss")) { yc += 1; return { url, body: '[{"name":"Zentrio","url":"https://www.ycombinator.com/companies/z"}]' }; } if (url.includes("bing")) throw new Error("net"); return { url, body: "<html>" }; }, () => NOW.getTime());
    expect(await s.news("Zentrio")).toEqual([]);
    expect(await s.github("Zentrio")).toEqual([]);
    expect((await s.yc("Zentrio")).length).toBeGreaterThan(0);
    const reads = yc;
    await s.yc("Othercorp");
    expect(yc).toBe(reads);
  });
});

describe("job boards", () => {
  const link = (html: string) => page(html);
  it("reads the board of the careers page, and on a home page only one that carries the company's name", () => {
    expect(boardOn(link('<a href="https://jobs.lever.co/zentrio">Jobs</a>'), "Zentrio", false)).toMatchObject({ ats: "lever", token: "zentrio" });
    expect(boardOn(link('<a href="https://jobs.lever.co/othercorp">Customer</a>'), "Zentrio", false)).toBeNull();
    expect(boardOn(link('<a href="https://apply.workable.com/zentrio/">Jobs</a>'), "Zentrio", true)).toMatchObject({ ats: "workable", token: "zentrio" });
  });
});

describe("facts", () => {
  const news = page("<p>Othercorp opened an office. Zentrio raised money from North Fund. The company will use it to enter Germany. Othercorp has 900 customers in total.</p><p>Mira Okafor, CEO of Zentrio, said so.</p>", ARTICLE);
  const facts = (list: unknown, people: unknown = []) => verifiedFacts({ facts: list, people }, [news], "Zentrio", () => false);
  it("on a news page a fact names the company or follows a sentence that does", () => {
    const got = facts([{ kind: "investors", quote: "Zentrio raised money from North Fund." }, { kind: "use_of_funds", quote: "The company will use it to enter Germany." }, { kind: "customers", quote: "Othercorp has 900 customers in total." }, { kind: "gossip", quote: "Zentrio raised money from North Fund." }]);
    expect(got.facts.map((f) => f.kind)).toEqual(["investors", "use_of_funds"]);
  });
  it("a person needs a name and a role inside one real quote; the LinkedIn link is a search, not a profile", () => {
    const got = facts([], [{ name: "Mira Okafor", role: "CEO", quote: "Mira Okafor, CEO of Zentrio, said so." }, { name: "Jon Doe", role: "CTO", quote: "Mira Okafor, CEO of Zentrio, said so." }, { name: "the team", role: "CEO", quote: "Mira Okafor, CEO of Zentrio, said so." }]);
    expect(got.people).toEqual([{ name: "Mira Okafor", role: "CEO", source: ARTICLE, search: "https://www.linkedin.com/search/results/people/?keywords=Mira%20Okafor%20Zentrio" }]);
  });
  it("a country counts only when the texts name exactly one", () => {
    expect(countryOf(["Zentrio is based in Amsterdam"])).toBe("NL");
    expect(countryOf(["Offices in Amsterdam and Berlin"])).toBeNull();
    expect(countryOf([])).toBeNull();
  });
});

describe("the whole dossier", () => {
  const INPUT: ResearchInput = { company: "Zentrio", whatItDoes: null, verdict: "client_lead", articleUrl: ARTICLE };
  const read = (pages: Record<string, string>) => async (url: string) => (pages[url] === undefined ? null : page(pages[url]!, url));
  const model = (claims: unknown) => async (m: readonly { content: string }[]) => ({ content: JSON.stringify(m[0]!.content.includes("CLAIMS") ? claims : { draft: "Hello Zentrio, could we talk?" }) });

  it("an article without a link still finds the site by name, reads its pages and its job board", async () => {
    const quote = "Zentrio has its head office in Utrecht, the Netherlands.";
    const b = await researchCompany(INPUT, {
      fetchPage: read({ [ARTICLE]: STORY, "https://zentrio.com/": `${HOME}<a href="/about">About</a><a href="/careers">Careers</a>`, "https://zentrio.com/about": `<p>${quote}</p>`, "https://zentrio.com/careers": '<a href="https://jobs.lever.co/zentrio">See jobs</a>' }),
      model: model({ facts: [{ kind: "location", quote }] }), sources: none, rescore: (c) => (c === "NL" ? "job_target" : "skip"),
      readBoard: async (board) => (board.token === "zentrio" ? [{ title: "Backend Engineer", url: "https://jobs.lever.co/zentrio/1", location: "Utrecht" }, { title: "Office Manager", url: "https://jobs.lever.co/zentrio/2" }] : []),
    }, NOW);
    expect(b).toMatchObject({ v: 2, website: { text: "https://zentrio.com/", guessed: true }, country: "NL", kind: "job", complete: true });
    expect(b.roles).toEqual([{ title: "Backend Engineer", url: "https://jobs.lever.co/zentrio/1", location: "Utrecht" }]);
  });
  it("a namesake on the guessed address, in the news or on GitHub adds nothing", async () => {
    const other = "<h1>Zentrio</h1><p>Zentrio is a wedding photography studio.</p>";
    const b = await researchCompany(INPUT, {
      fetchPage: read({ [ARTICLE]: STORY, "https://zentrio.com/": other, "https://b.example/": other }), model: model({ builds: { quote: "Zentrio is a wedding photography studio." } }),
      sources: { ...none, news: async () => [{ title: "Zentrio raises", url: "https://b.example/" }], github: async () => [{ site: "https://b.example/", page: page(other, "https://github.com/zentrio") }] },
    }, NOW);
    expect(b).toMatchObject({ website: null, builds: null, news: [], complete: true });
  });
  it("an unreadable article is replaced by another story and the record's site", async () => {
    const quote = "Zentrio builds dispatch and route planning software for bicycle couriers in crowded cities.";
    const b = await researchCompany({ ...INPUT, whatItDoes: "Route planning for bicycle couriers" }, {
      fetchPage: async (u) => (u === ARTICLE ? "refused" : read({ "https://b.example/": STORY, "https://zentrio.example/": HOME })(u)), model: model({ builds: { quote } }),
      sources: { ...none, news: async () => [{ title: "Zentrio raises seed", url: "https://b.example/" }], yc: async () => [{ site: "https://zentrio.example/", page: page("<p>Zentrio: routes for bicycle couriers.</p>", "https://www.ycombinator.com/companies/zentrio") }] },
    }, NOW);
    expect(b).toMatchObject({ complete: true, unreadable: false, builds: { source: "https://b.example/" }, website: { text: "https://zentrio.example/", source: "https://www.ycombinator.com/companies/zentrio" }, news: [{ url: "https://b.example/" }] });
  });
});

describe("the dossier as lines for the Mini App and the hub", () => {
  const brief: Brief = {
    v: 2, company: "Zentrio", kind: "job", website: { text: "https://zentrio.example/", source: "https://zentrio.example/", guessed: true }, builds: null, roles: [], need: null, contact: null, draft: "Hi", researchedAt: NOW.toISOString(),
    facts: [{ kind: "customers", text: "Two cities use it", source: "https://zentrio.example/customers" }], news: [{ title: "Zentrio raises", url: "javascript:alert(1)" }],
    people: [{ name: "Ada Mock", role: "CEO", source: "https://zentrio.example/team", search: "https://www.linkedin.com/search/results/people/?keywords=Ada%20Mock%20Zentrio" }],
  };
  it("shows people, facts and news before the draft, marks a guessed site and drops an unsafe link", () => {
    expect(dossierLines(brief).map((l) => [l.label, l.text, l.url !== undefined])).toEqual([
      ["Website (found by name, check it)", "https://zentrio.example/", true], ["Person (link searches LinkedIn)", "Ada Mock, CEO", true],
      ["Customers", "Two cities use it", true], ["News", "Zentrio raises", false], ["Draft (job)", "Hi", false],
    ]);
  });
  it("a brief of the older shape still reads", () => {
    expect(dossierLines({ ...brief, facts: undefined, people: undefined, news: undefined } as Brief).map((l) => l.label)).toEqual(["Website (found by name, check it)", "Draft (job)"]);
  });
});
