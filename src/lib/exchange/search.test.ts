import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { searchAsText, searchFor } from "./search-core.ts";
import { mentionIn } from "./mentions.ts";
import { createCrawler, createSearch, isPublicUrl } from "../../../server/search/search.mjs";

const ENV = { BRAVE_SEARCH_API_KEY: "brave_key", OMNIROUTE_BASE_URL: "https://omni.test/v1" };
const fetchImpl = (async (url: string) => {
  if (url.startsWith("https://api.search.brave.com")) {
    return new Response(JSON.stringify({ web: { results: [{ title: "Sentinel pricing", url: "https://sentinel.example/pricing", description: "Plans from $10" }] } }));
  }
  if (url.startsWith("https://omni.test/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: "Sentinel starts at $10 a month [1]." } }] }));
  if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
  return new Response("<title>Sentinel pricing</title><article>Plans from $10 a month.</article>", { headers: { "content-type": "text/html" } });
}) as unknown as typeof fetch;

describe("@search in the Exchange search box", () => {
  it("routes @search, after @conjure and @scalvs", () => {
    assert.equal(mentionIn("@search Sentinel pricing"), "search");
    assert.equal(mentionIn("＠search погода"), "search");
    assert.equal(mentionIn("write to me@search.app"), null);
    assert.equal(mentionIn("@scalvs and @search"), "scalvs");
  });

  it("answers with cited sources for this person", async () => {
    const out = await searchFor(ENV, { text: "@search how much is Sentinel?", user: "u_1" }, { fetch: fetchImpl });
    assert.equal(out.mention, true);
    assert.equal(out.answer, "Sentinel starts at $10 a month [1].");
    assert.equal(searchAsText(out), "Sentinel starts at $10 a month [1].\n\nSources\n[1] Sentinel pricing\n    https://sentinel.example/pricing");
  });

  it("keeps the per-person limit across calls (12 a minute)", async () => {
    // searchFor used to build fresh routes on every call, so the limiter never saw a second search.
    const env = { ...ENV };
    const outcomes = [];
    for (let i = 0; i < 13; i++) outcomes.push(await searchFor(env, { text: "@search Sentinel", user: "u_limit" }, { fetch: fetchImpl }));
    assert.equal(outcomes.slice(0, 12).every((o) => !o.error), true);
    assert.ok(outcomes[12].error, "the 13th search in a minute is refused");
    // Another person is not held back by u_limit.
    assert.equal((await searchFor(env, { text: "@search Sentinel", user: "u_other" }, { fetch: fetchImpl })).error, undefined);
  });

  it("is off until a search engine is set", async () => {
    const out = await searchFor({}, { text: "@search anything", user: "u_1" });
    assert.match(out.error ?? "", /Search isn't connected/);
  });
});

describe("search crawler stays on the public internet", () => {
  it("refuses private, loopback, special-use and trailing-dot hosts", () => {
    for (const url of [
      "http://localhost/", "http://localhost./", "http://metadata.google.internal./",
      "http://127.0.0.1/", "http://10.1.2.3/", "http://169.254.169.254/latest", "http://198.18.0.1/",
      "http://192.0.0.8/", "http://[::1]/", "http://[2002:7f00:1::]/", "http://[2001:0:4136:e378::1]/",
      "http://2130706433/", "ftp://example.com/", "http://user:pw@example.com/", "http://example.com:8080/",
    ]) assert.equal(isPublicUrl(url), false, url);
    for (const url of ["https://example.com/", "http://93.184.216.34/", "https://[2606:4700::1111]/", "https://[2001:4860::8888]/"]) {
      assert.equal(isPublicUrl(url), true, url);
    }
  });

  it("refuses single-label and cluster-internal names", () => {
    for (const url of ["http://intranet/", "http://metadata/computeMetadata", "http://kubernetes.default.svc/", "http://db.corp/", "http://box.localdomain/", "http://router.home.arpa/"]) {
      assert.equal(isPublicUrl(url), false, url);
    }
  });

  it("refuses a public name that resolves to a private address, before any request", async () => {
    const asked: string[] = [];
    const net = (async (url: string) => {
      asked.push(url);
      return new Response("<title>inside</title>", { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const dns: Record<string, string[]> = { "rebind.example": ["10.0.0.7"], "mapped.example": ["::ffff:127.0.0.1"], "fine.example": ["93.184.216.34"] };
    const resolve = async (host: string) => {
      if (!dns[host]) throw Object.assign(new Error("nope"), { code: "ENOTFOUND" });
      return dns[host];
    };
    const crawl = createCrawler({ fetch: net, robots: false, resolve });
    assert.equal(await crawl("https://rebind.example/"), null);
    assert.equal(await crawl("https://mapped.example/"), null);
    assert.equal(await crawl("https://missing.example/"), null);
    assert.deepEqual(asked, []);
    assert.equal((await crawl("https://fine.example/"))?.title, "inside");
  });

  it("one search stops reading pages when its read budget is spent", async () => {
    let aborted = 0;
    const crawl = (url: string, { signal }: { signal?: AbortSignal } = {}) =>
      url.includes("fast")
        ? Promise.resolve({ url, title: "Fast", description: "", text: "fast page" })
        : new Promise<null>((_, reject) => signal?.addEventListener("abort", () => { aborted++; reject(new Error("aborted")); }));
    const engine = { name: "stub", search: async () => [{ title: "", url: "https://fast.example/", snippet: "" }, { title: "", url: "https://stuck.example/", snippet: "" }] };
    const started = Date.now();
    const out = await createSearch({ engines: [engine], crawl, readBudgetMs: 150 }).ask("anything");
    assert.ok(Date.now() - started < 2_000, "the stuck page does not hold the search");
    assert.equal(out.sources[0].title, "Fast");
    assert.equal(out.sources[1].title, "stuck.example");
    assert.equal(aborted, 1, "the stuck crawl is told to stop");
  });

  it("re-checks every page redirect hop", async () => {
    const asked: string[] = [];
    const net = (async (url: string) => {
      asked.push(url);
      if (url === "https://hop.example/a") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
      return new Response("<title>metadata</title>", { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    assert.equal(await createCrawler({ fetch: net, robots: false })("https://hop.example/a"), null);
    assert.deepEqual(asked, ["https://hop.example/a"]);
  });

  it("does not follow a robots.txt redirect to an internal address", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(url);
      if (url === "https://site.example/robots.txt") {
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      }
      return new Response("<title>ok</title><p>hello</p>", { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const page = await createCrawler({ fetch: fetchImpl })("https://site.example/page");
    assert.equal(page?.title, "ok");
    assert.equal(seen.some((u) => u.includes("169.254")), false);
  });

  it("follows a public robots.txt redirect and applies its rules", async () => {
    const fetchImpl = (async (url: string) => {
      if (url === "https://site.example/robots.txt") return new Response(null, { status: 301, headers: { location: "https://cdn.example/robots.txt" } });
      if (url === "https://cdn.example/robots.txt") return new Response("User-agent: *\nDisallow: /private", { headers: { "content-type": "text/plain" } });
      return new Response("<title>ok</title>", { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const crawl = createCrawler({ fetch: fetchImpl });
    assert.equal(await crawl("https://site.example/private/x"), null);
    assert.equal((await crawl("https://site.example/open"))?.title, "ok");
  });

  it("gives up on a body that never finishes (robots.txt and page)", async () => {
    const endless = (type: string, first: string) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(first));
          },
        }),
        { headers: { "content-type": type } },
      );
    const robotsHang = (async (url: string) =>
      url.endsWith("/robots.txt") ? endless("text/plain", "User-agent: *\n") : new Response("<title>ok</title>", { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const started = Date.now();
    assert.equal((await createCrawler({ fetch: robotsHang, timeoutMs: 300 })("https://slow.example/a"))?.title, "ok");
    const pageHang = (async (url: string) =>
      url.endsWith("/robots.txt") ? new Response("", { status: 404 }) : endless("text/html", "<title>partial</title><p>")) as unknown as typeof fetch;
    assert.equal((await createCrawler({ fetch: pageHang, timeoutMs: 300 })("https://slow2.example/a"))?.title, "partial");
    assert.ok(Date.now() - started < 6_000, "crawl must not wait on a stalled body");
  });
});
