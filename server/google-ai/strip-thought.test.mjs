import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { stripThought, thoughtFilter, stripThoughtFromSse } from "./strip-thought.mjs";

/** @param {string[]} parts */
const run = (parts) => {
  const f = thoughtFilter();
  return parts.map((p) => f.push(p)).join("") + f.flush();
};

/** @param {string[]} chunks */
function sse(chunks) {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]));
      else c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
const ev = (/** @type {string} */ content) => `data: ${JSON.stringify({ id: "x", model: "gemma", choices: [{ index: 0, delta: { content } }] })}\n\n`;
/** @param {Response} res */
async function contents(res) {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((b) => /^data: (.*)$/m.exec(b)?.[1])
    .filter((d) => d && d !== "[DONE]")
    .map((d) => JSON.parse(/** @type {string} */ (d)).choices?.[0]?.delta?.content ?? "")
    .join("");
}

describe("stripThought", () => {
  it("removes a leading thought or think block and the whitespace after it", () => {
    assert.equal(stripThought("<thought>plan</thought>\n\nAnswer"), "Answer");
    assert.equal(stripThought("  <think>x</think> Answer"), "Answer");
  });
  it("leaves text without a leading block untouched", () => {
    assert.equal(stripThought("  Answer <thought>x</thought>"), "  Answer <thought>x</thought>");
    assert.equal(stripThought(null), "");
    assert.equal(stripThought(undefined), "");
  });
  it("keeps an unclosed block rather than losing the reply", () => {
    assert.equal(stripThought("<thought>never closed"), "<thought>never closed");
  });
});

describe("thoughtFilter (streamed)", () => {
  it("strips a block whose tags are split across chunks", () => {
    assert.equal(run(["<th", "ought>pl", "an</tho", "ught>\n", "Hello", " world"]), "Hello world");
  });
  it("passes through text that only starts like a tag", () => {
    assert.equal(run(["<", "b>bold</b>"]), "<b>bold</b>");
    assert.equal(run(["  ", "Hi"]), "  Hi");
  });
  it("flushes an unclosed block at the end", () => {
    assert.equal(run(["<think>", "partial"]), "<think>partial");
  });
  it("passes later chunks through unchanged once streaming text starts", () => {
    const f = thoughtFilter();
    assert.equal(f.push("Hi "), "Hi ");
    assert.equal(f.push("<thought>not leading</thought>"), "<thought>not leading</thought>");
    assert.equal(f.flush(), "");
  });
});

describe("stripThoughtFromSse", () => {
  it("drops the thought from SSE deltas split mid-event and with CRLF", async () => {
    const all = ev("<thought>") + ev("secret plan") + ev("</thought>\n") + ev("The answer.") + "data: [DONE]\n\n";
    const crlf = all.replace(/\n\n/g, "\r\n\r\n");
    const res = stripThoughtFromSse(sse([crlf.slice(0, 17), crlf.slice(17, 90), crlf.slice(90)]));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const out = await contents(res);
    assert.equal(out, "The answer.");
    assert.ok(!out.includes("secret"));
  });
  it("keeps the last event when the stream ends without a blank line", async () => {
    const res = stripThoughtFromSse(sse([ev("Hello"), ev(" world").trimEnd()]));
    assert.equal(await contents(res), "Hello world");
  });
  it("flushes buffered text before [DONE]", async () => {
    const res = stripThoughtFromSse(sse([ev("<thou"), "data: [DONE]\n\n"]));
    const text = await res.text();
    assert.equal(await contents(new Response(text)), "<thou");
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
  });
  it("returns body-less responses as-is", () => {
    const r = new Response(null, { status: 204 });
    assert.equal(stripThoughtFromSse(r), r);
  });
});
