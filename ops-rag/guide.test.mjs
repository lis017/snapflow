import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { guide } from "./guide.mjs";

const corpus = JSON.parse(await readFile(new URL("./corpus.json", import.meta.url)));

test("expired, restricted and wrong-service documents are excluded before generation", async () => {
  const request = { service: "delivery", access: "public", query: "429 retry 재시도" };
  const result = await guide(corpus, request, hits => {
    assert.ok(hits.length > 0);
    assert.ok(hits.every(hit => Object.keys(hit).sort().join() === "id,text"));
    assert.ok(hits.every(hit => {
      const doc = corpus.find(item => item.id === hit.id);
      return doc.service === "delivery" && doc.access === "public" && doc.status === "current";
    }));
    return { source: hits[0].id, quote: hits[0].text };
  });
  assert.equal(result.answer?.source, "delivery-retry");
});

test("lack of scoped evidence never invokes generation", async () => {
  let calls = 0;
  for (const query of ["internal incident 비공개", "결제 영수증", "스케줄 맥박 끊김"]) {
    const result = await guide(corpus, { service: "scheduler", access: "public", query }, () => calls++);
    assert.equal(result.answer, null);
  }
  assert.equal(calls, 0);
});

test("model unavailability and forged citations keep the answer unconfirmed", async () => {
  const request = { service: "search", access: "public", query: "검색 응답 본문 deadline" };
  for (const draft of [
    () => { throw new Error("synthetic provider failure"); },
    () => ({ source: "private-advanced", quote: "운영자 전용" }),
    hits => ({ source: hits[0].id, quote: "창작한 근거" }),
  ]) assert.equal((await guide(corpus, request, draft)).answer, null);
});
