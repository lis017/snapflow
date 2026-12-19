const normalization = new Map(Object.entries({
  맥박: "heartbeat", 배정: "rebalance", 재할당: "rebalance", 한도: "429", 제한율: "429",
  허용시간: "window", 재처리: "replay", 동일건: "중복", 밀림: "lag", 죽은편지함: "dlq",
  재시도: "retry", 색인: "index", 시간대: "timezone",
}));
const stop = new Set(["어디", "뭐", "보면", "너무", "오래", "현재", "기준", "오래된", "확인", "확인한다"]);
const supportedServices = new Set(["scheduler", "delivery", "search", "broker"]);
const minimumScore = 1.15;
const minimumMargin = 0.25;

function tokenize(value) {
  return (value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [])
    .filter(word => !stop.has(word)).map(word => normalization.get(word) ?? word);
}

function index(documents) {
  const indexed = documents.map(doc => {
    const words = tokenize(doc.tags + " " + doc.text);
    const frequency = words.reduce((terms, word) => terms.set(word, (terms.get(word) ?? 0) + 1), new Map());
    return { doc, length: words.length, frequency };
  });
  const averageLength = indexed.reduce((sum, item) => sum + item.length, 0) / Math.max(1, indexed.length);
  return { indexed, averageLength };
}

export function retrieve(corpus, { query, service, access }) {
  if (typeof query !== "string" || query.length > 512 || !supportedServices.has(service) ||
      !["public", "operator"].includes(access)) return [];
  const visible = corpus.filter(doc => doc.status === "current" && doc.service === service
    && (doc.access === "public" || (access === "operator" && doc.access === "operator")));
  const { indexed, averageLength } = index(visible);
  const queryWords = [...new Set(tokenize(query))];
  const weights = new Map(queryWords.map(term => {
    const count = indexed.filter(item => item.frequency.has(term)).length;
    return [term, Math.log(1 + (indexed.length - count + 0.5) / (count + 0.5))];
  }));
  return indexed.map(item => {
    const lengthPenalty = 1.2 * (1 - 0.75 + 0.75 * item.length / Math.max(1, averageLength));
    const score = queryWords.reduce((sum, term) => {
      const count = item.frequency.get(term) ?? 0;
      return sum + weights.get(term) * count * 2.2 / (count + lengthPenalty);
    }, 0);
    return { doc: item.doc, score };
  }).filter(hit => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id)).slice(0, 3);
}

export async function guide(corpus, request, generate) {
  const ranked = retrieve(corpus, request);
  const candidates = ranked.map(hit => hit.doc);
  const abstain = { candidates, answer: null };
  const top = ranked[0];
  if (!top || top.score < minimumScore ||
      (ranked[1] && top.score - ranked[1].score < minimumMargin)) return abstain;
  try {
    // The generator receives no excluded documents or privileged caller context.
    const excerpts = candidates.map(({ id, text }) => Object.freeze({ id, text }));
    const draft = await generate(Object.freeze(excerpts));
    if (!draft || Object.keys(draft).length !== 2 || draft.source !== top.doc.id ||
        typeof draft.quote !== "string" || draft.quote !== top.doc.text) return abstain;
    return { candidates, answer: { source: draft.source, quote: draft.quote } };
  } catch {
    return abstain;
  }
}
