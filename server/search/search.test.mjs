// @ts-check

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SEARCH_NEEDS_QUERY,
  SEARCH_NOT_CONNECTED,
  SearchError,
  checkCitations,
  createSearch,
  createSearchRoutes,
  decodeEntities,
  escapeRobotsPattern,
  extractText,
  hasSearchMention,
  parseRobots,
  parseSearchMention,
  parseYandexXml,
  robotsAllows,
  robotsPath,
  robotsPatternMatches,
} from "./search.mjs";

describe("@search mentions", () => {
  it("takes the mention out and keeps the rest of the text as the query", () => {
    assert.deepEqual(parseSearchMention("@search best open models"), { query: "best open models" });
    assert.deepEqual(parseSearchMention("please @search:  weather in Kazan"), { query: "please weather in Kazan" });
    assert.deepEqual(parseSearchMention("＠search погода"), { query: "погода" });
    assert.deepEqual(parseSearchMention("@SEARCH"), { query: "" });
  });

  it("ignores emails, longer handles, domains and non-strings", () => {
    for (const text of ["me@search.app", "@searchbot hi", "@search-team hi", "a/@search", "x@search", ""]) {
      assert.equal(parseSearchMention(text), null, text);
      assert.equal(hasSearchMention(text), false, text);
    }
    assert.equal(parseSearchMention(undefined), null);
    assert.equal(parseSearchMention(42), null);
  });
});

describe("text helpers", () => {
  it("decodes named and numeric entities, drops invalid code points, keeps unknown names", () => {
    assert.equal(decodeEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#x27; &mdash;"), `a & b <c> "d" 'e' —`);
    assert.equal(decodeEntities("&#x1F600;"), "😀");
    assert.equal(decodeEntities("x&#0;y&#x110000;z"), "xyz");
    assert.equal(decodeEntities("&bogus; &AMP;"), "&bogus; &");
  });

  it("extracts title, description and readable text without scripts or chrome", () => {
    const html = `<html><head><title>Kazan &amp; weather</title>
      <meta name="description" content="Forecast for today">
      <script>alert("x")</script><style>p{}</style></head>
      <body><nav>Menu Home</nav><!-- hidden --><p>Sunny</p><p>Warm&nbsp;day</p><footer>Copyright</footer></body></html>`;
    const out = extractText(html);
    assert.equal(out.title, "Kazan & weather");
    assert.equal(out.description, "Forecast for today");
    assert.match(out.text, /Sunny/);
    assert.match(out.text, /Warm/);
    for (const gone of ["alert", "Menu", "hidden", "Copyright", "p{}"]) assert.doesNotMatch(out.text, new RegExp(gone));
  });

  it("reads the description when content comes before name", () => {
    assert.equal(extractText(`<meta content="Reversed" name="description">`).description, "Reversed");
  });

  it("prefers a long <article> over the rest of the page", () => {
    const long = "word ".repeat(120);
    const out = extractText(`<div>sidebar text</div><article>${long}</article>`);
    assert.doesNotMatch(out.text, /sidebar/);
    assert.match(out.text, /word/);
  });
});

describe("robots.txt", () => {
  it("uses our own group when one names us, ignoring the global group", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: InfinitumSearch\nDisallow: /private\n");
    assert.equal(rules.group, "specific");
    assert.equal(robotsAllows(rules, "/public"), true);
    assert.equal(robotsAllows(rules, "/private/x"), false);
  });

  it("falls back to the global group, and to no rules at all", () => {
    const global = parseRobots("User-agent: *\nDisallow: /tmp\n");
    assert.equal(global.group, "global");
    assert.equal(robotsAllows(global, "/tmp/a"), false);
    const none = parseRobots("User-agent: OtherBot\nDisallow: /\n");
    assert.equal(none.group, "none");
    assert.equal(robotsAllows(none, "/anything"), true);
  });

  it("accepts common typos, missing colons, a BOM and CR line ends; empty Disallow matches nothing", () => {
    const rules = parseRobots("﻿useragent infinitumsearch\rdissallow: /a\r\nDisallow:\n");
    assert.equal(rules.group, "specific");
    assert.deepEqual(rules.disallow, ["/a"]);
    assert.equal(robotsAllows(rules, "/b"), true);
  });

  it("longest match wins and Allow wins a tie; /robots.txt is always allowed", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /docs\nAllow: /docs/public\nAllow: /x\nDisallow: /x\nDisallow: /robots.txt\n");
    assert.equal(robotsAllows(rules, "/docs/secret"), false);
    assert.equal(robotsAllows(rules, "/docs/public/page"), true);
    assert.equal(robotsAllows(rules, "/x"), true);
    assert.equal(robotsAllows(rules, "/robots.txt"), true);
  });

  it("Allow /dir/index.html also allows /dir/", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /dir/\nAllow: /dir/index.html\n");
    assert.equal(robotsAllows(rules, "/dir/"), true);
    assert.equal(robotsAllows(rules, "/dir/other"), false);
  });

  it("matches * wildcards and a final $ anchor", () => {
    assert.equal(robotsPatternMatches("/a/b.pdf", "/*.pdf$"), true);
    assert.equal(robotsPatternMatches("/a/b.pdf?x=1", "/*.pdf$"), false);
    assert.equal(robotsPatternMatches("/fish/salmon", "/fish*"), true);
    assert.equal(robotsPatternMatches("/Fish", "/fish"), false);
    assert.equal(robotsPatternMatches("/", "/$"), true);
  });

  it("percent-encodes non-ASCII patterns and upper-cases escapes", () => {
    assert.equal(escapeRobotsPattern("/ä"), "/%C3%A4");
    assert.equal(escapeRobotsPattern("/a%2fb"), "/a%2Fb");
    assert.equal(escapeRobotsPattern("/😀"), "/%F0%9F%98%80");
    assert.equal(escapeRobotsPattern("/100%"), "/100%");
  });

  it("takes the path, params and query of a URL, never the fragment", () => {
    assert.equal(robotsPath("https://ex.com/a/b?q=1#frag"), "/a/b?q=1");
    assert.equal(robotsPath("https://ex.com"), "/");
    assert.equal(robotsPath("https://ex.com#x/y"), "/");
    assert.equal(robotsPath("//ex.com/p"), "/p");
    assert.equal(robotsPath("https://ex.com?q"), "/?q");
  });
});

describe("engine result parsing", () => {
  it("reads Yandex XML docs, passages first, headline as fallback; docs without a url are skipped", () => {
    const xml = `<yandexsearch><doc><url>https://a.ru/</url><title>A &amp; <hlword>B</hlword></title>
      <passages><passage>one</passage><passage>two</passage></passages></doc>
      <doc><url>https://c.ru/</url><title>C</title><headline>head</headline></doc>
      <doc><title>no url</title></doc></yandexsearch>`;
    assert.deepEqual(parseYandexXml(xml), [
      { title: "A & B", url: "https://a.ru/", snippet: "one two" },
      { title: "C", url: "https://c.ru/", snippet: "head" },
    ]);
    assert.deepEqual(parseYandexXml(""), []);
  });

  it("keeps only citations that point at real sources", () => {
    assert.deepEqual(checkCitations("A [1] B [3][2] C [9] D [0] [1]", 3), { text: "A [1] B [3][2] C  D  [1]", used: [1, 2, 3] });
    assert.deepEqual(checkCitations("  no sources  ", 0), { text: "no sources", used: [] });
  });
});

/** @param {string} name @param {any} results @returns {any} */
const engine = (name, results) => ({ name, search: async () => (results instanceof Error ? Promise.reject(results) : results) });
const noCrawl = async () => null;

describe("createSearch", () => {
  it("needs an engine and a query", async () => {
    assert.throws(() => createSearch({ engines: [] }));
    const search = createSearch({ engines: [engine("a", [])], crawl: noCrawl });
    await assert.rejects(search.ask("   "), (err) => err instanceof SearchError && err.status === 400 && err.message === SEARCH_NEEDS_QUERY);
  });

  it("falls through a failing engine, dedupes URLs and drops private ones", async () => {
    const search = createSearch({
      engines: [
        engine("broken", new Error("down")),
        engine("good", [
          { title: "One", url: "https://one.example/page?utm_source=x", snippet: "s1" },
          { title: "One again", url: "https://one.example/page#top", snippet: "dup" },
          { title: "Local", url: "http://127.0.0.1/admin", snippet: "private" },
          { title: "Two", url: "https://two.example/", snippet: "s2" },
        ]),
      ],
      crawl: noCrawl,
    });
    const out = await search.ask("q");
    assert.equal(out.engine, "good");
    assert.equal(out.answer, null);
    assert.deepEqual(out.sources.map((s) => [s.n, s.title]), [[1, "One"], [2, "Two"]]);
    assert.equal(out.read, 0);
  });

  it("is a 502 when every engine fails, and an empty result when none finds anything", async () => {
    const failing = createSearch({ engines: [engine("a", new Error("x")), engine("b", new Error("y"))], crawl: noCrawl });
    await assert.rejects(failing.ask("q"), (err) => err instanceof SearchError && err.status === 502);
    const empty = createSearch({ engines: [engine("a", [])], crawl: noCrawl });
    assert.deepEqual((await empty.ask("q")).sources, []);
  });

  it("returns the sources without an answer when the model fails, and strips bogus citations when it answers", async () => {
    const results = [{ title: "One", url: "https://one.example/", snippet: "s" }];
    const broken = createSearch({ engines: [engine("a", results)], crawl: noCrawl, chat: async () => { throw new Error("model down"); } });
    const out = await broken.ask("q");
    assert.equal(out.answer, null);
    assert.equal(out.sources.length, 1);
    const good = createSearch({ engines: [engine("a", results)], crawl: noCrawl, chat: async () => "Yes [1][4]." });
    const answered = await good.ask("q");
    assert.equal(answered.answer, "Yes [1].");
    assert.deepEqual(answered.cited, [1]);
  });

  it("handleMention: null without a mention, 400 for a bare mention", async () => {
    const search = createSearch({ engines: [engine("a", [])], crawl: noCrawl });
    assert.equal(await search.handleMention("hello"), null);
    await assert.rejects(search.handleMention("@search"), (/** @type {any} */ err) => err.status === 400);
    assert.equal((await search.handleMention("@search cats"))?.query, "cats");
  });
});

describe("createSearchRoutes", () => {
  /** @param {unknown} body @param {Record<string, string>} [headers] */
  const post = (body, headers = { "content-type": "application/json" }) =>
    new Request("https://app.test/api/search", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  /** @type {any} */
  const fake = { engines: ["fake"], answers: false, ask: async (/** @type {string} */ query) => ({ query, sources: [] }) };
  /** A routes handler whose reply is known to exist (null is only for other paths). */
  const routesFor = (/** @type {any} */ options) => {
    const handle = createSearchRoutes(options);
    return async (/** @type {Request} */ request, /** @type {any} */ ctx) => {
      const res = await handle(request, ctx);
      assert.ok(res, "expected a response");
      return res;
    };
  };

  it("owns only its path and needs a signed-in user", async () => {
    assert.equal(await createSearchRoutes({ search: fake })(new Request("https://app.test/api/other"), { user: "u" }), null);
    const routes = routesFor({ search: fake });
    assert.equal((await routes(new Request("https://app.test/api/search"), {})).status, 401);
  });

  it("reports status on GET and refuses other methods and non-JSON", async () => {
    const routes = routesFor({ search: fake });
    const status = await routes(new Request("https://app.test/api/search"), { user: "u" });
    assert.deepEqual(await status.json(), { connected: true, engines: ["fake"], answers: false });
    assert.equal((await routes(new Request("https://app.test/api/search", { method: "PUT" }), { user: "u" })).status, 405);
    assert.equal((await routes(post("q=1", { "content-type": "text/plain" }), { user: "u" })).status, 415);
    assert.equal((await routes(post("{not json"), { user: "u" })).status, 400);
    assert.equal((await routes(post({ other: 1 }), { user: "u" })).status, 400);
  });

  it("answers mentions, non-mentions and an unconnected search", async () => {
    const routes = routesFor({ search: fake });
    assert.deepEqual(await (await routes(post({ text: "just chatting" }), { user: "u" })).json(), { mention: false });
    assert.deepEqual(await (await routes(post({ text: "@search cats" }), { user: "u" })).json(), { mention: true, query: "cats", sources: [] });
    assert.equal((await routes(post({ text: "@search" }), { user: "u" })).status, 400);
    assert.equal((await routes(post({ text: "x".repeat(32_001) }), { user: "u" })).status, 400);
    const off = routesFor({});
    const res = await off(post({ query: "cats" }), { user: "u" });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, SEARCH_NOT_CONNECTED);
  });

  it("limits each person to perMinute searches, independently of other people", async () => {
    const routes = routesFor({ search: fake, perMinute: 2 });
    assert.equal((await routes(post({ query: "a" }), { user: "u1" })).status, 200);
    assert.equal((await routes(post({ query: "b" }), { user: "u1" })).status, 200);
    assert.equal((await routes(post({ query: "c" }), { user: "u1" })).status, 429);
    assert.equal((await routes(post({ query: "d" }), { user: "u2" })).status, 200);
  });

  it("a crowd of idle accounts does not reset the limit of someone searching now", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const routes = routesFor({ search: fake, perMinute: 2 });
    for (let i = 0; i < 10_000; i++) assert.equal((await routes(post({ query: "q" }), { user: `idle_${i}` })).status, 200);
    t.mock.timers.tick(61_000);
    assert.equal((await routes(post({ query: "a" }), { user: "u1" })).status, 200);
    assert.equal((await routes(post({ query: "b" }), { user: "u1" })).status, 200);
    assert.equal((await routes(post({ query: "c" }), { user: "u1" })).status, 429);
  });

  it("maps a SearchError to its status and passes only a well-formed language", async () => {
    /** @type {any} */
    let seen;
    const routes = routesFor({
      search: { engines: [], answers: false, ask: async (/** @type {string} */ _q, /** @type {any} */ opts) => { seen = opts; throw new SearchError("engines down", 502); } },
    });
    const res = await routes(post({ query: "q", language: "ru-RU", context: "ctx" }), { user: "u", context: "extra" });
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "engines down" });
    assert.equal(seen.language, "ru-RU");
    assert.equal(seen.context, "ctx\n\nextra");
    await routes(post({ query: "q", language: "../etc" }), { user: "u" });
    assert.equal(seen.language, undefined);
  });
});
