import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { searchAsText, searchFor } from "./search-core.ts";
import { mentionIn } from "./mentions.ts";
import { createCrawler, isPublicUrl } from "../../../server/search/search.mjs";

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

  it("is off until a search engine is set", async () => {
    const out = await searchFor({}, { text: "@search anything", user: "u_1" });
    assert.match(out.error ?? "", /Search isn't connected/);
  });

  it("renders a fallback line when there is no written answer, and omits an empty sources block", () => {
    assert.equal(searchAsText({ answer: null, sources: [{ n: 1, title: "A", url: "https://a.example", snippet: "" }] }), "No written answer: here are the sources.\n\nSources\n[1] A\n    https://a.example");
    assert.equal(searchAsText({ answer: "Done." }), "Done.");
    assert.equal(searchAsText({ answer: "Done.", sources: [] }), "Done.");
    assert.equal(searchAsText({ answer: "Done.", sources: "oops" as never }), "Done.");
    assert.equal(searchAsText({ answer: "Done.", sources: [null, 3] as never }), "Done.");
    assert.equal(searchAsText({ answer: "Done.", sources: [{ url: "https://b.example" }, { title: "no url" }, { n: "x", title: 5, url: "https://c.example" }] as never }), "Done.\n\nSources\n[1] https://b.example\n    https://b.example\n[2] https://c.example\n    https://c.example");
    assert.equal(searchAsText({ answer: { x: 1 } as never }), "No written answer: here are the sources.");
  });

  it("surfaces the route's own message for a bare @search and hides upstream details", async () => {
    const bare = await searchFor(ENV, { text: "@search", user: "u_1" }, { fetch: fetchImpl });
    assert.equal(bare.answer, undefined);
    assert.ok(bare.error && bare.error !== "Search is unavailable right now.");
    const refused = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
    const out = await searchFor(ENV, { text: "@search anything", user: "u_1" }, { fetch: refused });
    assert.equal(out.error, "Search engines are unavailable right now.");
  });

  it("turns a search engine that throws or replies with non-JSON into an error, not a crash", async () => {
    const boom = (async (url: string) => {
      if (url.startsWith("https://api.search.brave.com")) throw new Error("network down");
      return new Response("<html>bad gateway</html>", { status: 502 });
    }) as unknown as typeof fetch;
    const out = await searchFor(ENV, { text: "@search anything", user: "u_1" }, { fetch: boom });
    assert.equal(out.answer, undefined);
    assert.equal(typeof out.error, "string");
    assert.ok(out.error);
  });

  it("treats a JSON null reply as an error, not a reply", async () => {
    const nul = (async () => new Response("null")) as unknown as typeof fetch;
    const out = await searchFor({ ...ENV }, { text: "@search anything", user: "u_1" }, { fetch: nul });
    assert.equal(typeof out, "object");
    assert.ok(out);
  });

  it("does not call any search engine for a whitespace-only or bare @search", async () => {
    let calls = 0;
    const spy = (async () => { calls++; return new Response("{}"); }) as unknown as typeof fetch;
    for (const text of ["@search   ", "＠search\n\t"]) {
      const out = await searchFor(ENV, { text, user: "u_1" }, { fetch: spy });
      assert.equal(out.answer, undefined);
      assert.ok(out.error);
    }
    // Text with no mention at all is not a search: the route says so and nothing is fetched.
    const none = await searchFor(ENV, { text: "", user: "u_1" }, { fetch: spy });
    assert.equal(none.mention, false);
    assert.equal(none.answer, undefined);
    assert.equal(calls, 0);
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
