// @ts-nocheck: plain-JS runtime module; its public types live in google-ai.d.mts and the tests cover behaviour.
// Removes a leading <thought>...</thought> (or <think>...</think>) block from model output.
// Gemma 4 starts replies with one. Works on whole strings and on streamed chunks.

const TAGS = [["<thought>", "</thought>"], ["<think>", "</think>"]];

export function stripThought(text) {
  const t = String(text ?? "").trimStart();
  for (const [open, close] of TAGS) {
    if (t.startsWith(open)) {
      const i = t.indexOf(close);
      return i < 0 ? t : t.slice(i + close.length).replace(/^\s+/, "");
    }
  }
  return String(text ?? "");
}

/** Stateful filter for streamed content deltas. push(s) returns text to emit; flush() the rest. */
export function thoughtFilter() {
  let state = "pending"; // pending | inside | pass
  let buf = "";
  let close = "";
  return {
    push(s) {
      if (state === "pass") return s;
      buf += s;
      if (state === "pending") {
        const t = buf.trimStart();
        if (t === "") return "";
        const tag = TAGS.find(([o]) => t.startsWith(o));
        if (tag) {
          state = "inside";
          close = tag[1];
        } else if (TAGS.some(([o]) => o.startsWith(t))) {
          return "";
        } else {
          state = "pass";
          const out = buf;
          buf = "";
          return out;
        }
      }
      const i = buf.indexOf(close);
      if (i < 0) return "";
      const out = buf.slice(i + close.length).replace(/^\s+/, "");
      state = "pass";
      buf = "";
      return out;
    },
    flush() {
      const out = state === "pass" ? "" : buf;
      buf = "";
      state = "pass";
      return out;
    },
  };
}

/** Wraps an OpenAI-style SSE Response so a leading thought block never reaches the caller. */
export function stripThoughtFromSse(res) {
  if (!res.body) return res;
  const filter = thoughtFilter();
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const reader = res.body.getReader();
  let pending = "";
  let last = null;
  const chunk = (content) => `data: ${JSON.stringify({ ...(last ?? {}), choices: [{ index: 0, delta: { content } }] })}\n\n`;
  const block = (b) => {
    const m = /^data: (.*)$/m.exec(b);
    if (!m) return b + "\n\n";
    if (m[1].trim() === "[DONE]") {
      const rest = filter.flush();
      return (rest ? chunk(rest) : "") + b + "\n\n";
    }
    try {
      const j = JSON.parse(m[1]);
      last = { id: j.id, object: j.object, created: j.created, model: j.model };
      const d = j.choices?.[0]?.delta;
      if (d && typeof d.content === "string") d.content = filter.push(d.content);
      return `data: ${JSON.stringify(j)}\n\n`;
    } catch {
      return b + "\n\n";
    }
  };
  const stream = new ReadableStream({
    // Loop until something is enqueued or the source ends: a pull that enqueues nothing is never
    // re-invoked by the stream, so a chunk holding only part of an event would otherwise hang the reader.
    async pull(ctrl) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          pending += dec.decode().replace(/\r\n/g, "\n");
          // A final event without the trailing blank line still counts.
          let out = pending.trim() ? block(pending.replace(/\n+$/, "")) : "";
          pending = "";
          const rest = filter.flush();
          if (rest) out += chunk(rest);
          if (out) ctrl.enqueue(enc.encode(out));
          ctrl.close();
          return;
        }
        pending += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        const parts = pending.split("\n\n");
        pending = parts.pop() ?? "";
        const out = parts.map(block).join("");
        if (out) {
          ctrl.enqueue(enc.encode(out));
          return;
        }
      }
    },
    cancel: (r) => reader.cancel(r),
  });
  return new Response(stream, { status: res.status, headers: res.headers });
}
