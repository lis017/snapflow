import { randomBytes } from 'node:crypto';

const approvedCloud = new Set([
  'https://cloud.langfuse.com', 'https://us.cloud.langfuse.com',
  'https://jp.cloud.langfuse.com', 'https://hipaa.cloud.langfuse.com',
]);
const route = '/api/public/otel/v1/traces';
const randomId = bytes => randomBytes(bytes).toString('hex');
const attribute = (key, value) => ({
  key, value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value },
});

export function createTrace(jobId) {
  const traceId = randomId(16);
  const rootId = randomId(8);
  const startedAt = BigInt(Date.now()) * 1_000_000n;
  const monotonicStart = process.hrtime.bigint();
  const time = () => String(startedAt + process.hrtime.bigint() - monotonicStart);
  const startTimeUnixNano = time();
  const children = [];
  return {
    stage(name, action) {
      const start = time();
      const result = action();
      children.push({ traceId, spanId: randomId(8), parentSpanId: rootId, name: 'research.' + name,
        startTimeUnixNano: start, endTimeUnixNano: time(), status: { code: 1 },
        attributes: [attribute('research.job_id', jobId)] });
      return result;
    },
    finish(count, held, retryOf) {
      const root = { traceId, spanId: rootId, name: 'research.run', startTimeUnixNano,
        endTimeUnixNano: time(), status: { code: 1 }, attributes: [
          attribute('research.job_id', jobId), attribute('research.state', held ? 'held' : 'ready'),
          attribute('research.note_count', count), attribute('research.held_count', held),
          ...(retryOf ? [attribute('research.retry_of', retryOf)] : []),
        ] };
      return { resourceSpans: [{
        resource: { attributes: [attribute('service.name', 'snapflow-pilot-research')] },
        scopeSpans: [{ scope: { name: 'snapflow.pilot-research' }, spans: [root, ...children] }],
      }] };
    },
  };
}

export async function exportTrace(payload, env = process.env) {
  const mode = env.PILOT_RESEARCH_TRACE;
  if (!mode) return 'disabled';
  try {
    const target = new URL(env.PILOT_RESEARCH_TRACE_ORIGIN);
    const allowed = mode === 'enabled' && approvedCloud.has(target.origin) ||
      mode === 'loopback-fixture' && target.protocol === 'http:' && target.hostname === '127.0.0.1';
    const secret = env.PILOT_RESEARCH_TRACE_SECRET;
    const projectId = env.PILOT_RESEARCH_TRACE_PROJECT;
    if (!allowed || target.pathname !== '/' || target.search || target.hash || target.username || target.password ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId ?? '') || !/^[a-zA-Z0-9_-]{1,256}$/.test(secret ?? '')) {
      return 'configuration-rejected';
    }
    const response = await fetch(new URL(route, target), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1_000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret,
        'langfuse-project-id': projectId, 'x-langfuse-ingestion-version': '4' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return 'failed';
    }
    const reader = response.body?.getReader();
    if (!reader) return 'sent';
    const decoder = new TextDecoder();
    let content = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      content += decoder.decode(value, { stream: true });
      if (content.length > 4_096) {
        await reader.cancel();
        return 'failed';
      }
    }
    content += decoder.decode();
    const reply = content ? JSON.parse(content) : {};
    return Number(reply.partialSuccess?.rejectedSpans ?? 0) > 0 ? 'failed' : 'sent';
  } catch {
    return 'failed';
  }
}
