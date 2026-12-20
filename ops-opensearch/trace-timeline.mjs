import { pathToFileURL } from 'node:url';
import { connectSearch } from './client.mjs';

const indexName = /^snapflow-reminder-trace-v1-[a-z0-9][a-z0-9-]{0,60}$/;
const traceId = /^[a-f0-9]{32}$/;
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const checkpoints = {
  relay: new Set(['queued', 'published', 'publish_retry']),
  worker: new Set(['consumed', 'received', 'receive_retry']),
};
const maxEvents = 200;

function checkIndex(index) {
  if (!indexName.test(index)) throw new Error('Expected a concrete versioned reminder trace index');
}

function validUtc(value) {
  if (!utc.test(value) || !Number.isFinite(Date.parse(value))) return false;
  return new Date(value).toISOString() === value;
}

export function timelineMapping(shards, { replicas = 1, refreshInterval = '1s' } = {}) {
  return {
    settings: { number_of_shards: shards, number_of_replicas: replicas, refresh_interval: refreshInterval },
    mappings: {
      dynamic: 'strict', _routing: { required: true },
      properties: {
        trace_id: { type: 'keyword' }, event_key: { type: 'keyword' }, service_name: { type: 'keyword' },
        event: { type: 'keyword' }, '@timestamp': { type: 'date' },
      },
    },
  };
}

export function timelineBulk(index, events) {
  checkIndex(index);
  if (!events.length) throw new Error('Expected a nonempty batch of trace events');
  const lines = [];
  for (const row of events) {
    const { trace_id, event_key, service_name, event } = row;
    const timestamp = row['@timestamp'];
    const sequence = typeof event_key === 'string' && event_key.startsWith(trace_id + '-')
      ? event_key.slice(33) : '';
    if (!traceId.test(trace_id) || !/^\d{1,16}$/.test(sequence) || !validUtc(timestamp)
      || !Object.hasOwn(checkpoints, service_name) || !checkpoints[service_name].has(event)) {
      throw new Error('Invalid reminder trace checkpoint');
    }
    lines.push(JSON.stringify({ index: { _index: index, _id: event_key, routing: trace_id } }));
    lines.push(JSON.stringify({ trace_id, event_key, service_name, event, '@timestamp': timestamp }));
  }
  return lines.join('\n') + '\n';
}

export async function traceTimeline(search, index, id, { from, to, limit = maxEvents }) {
  checkIndex(index);
  if (!traceId.test(id) || !validUtc(from) || !validUtc(to) || from >= to) {
    throw new Error('Expected an exact trace ID and a nonempty UTC window');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maxEvents) throw new Error('Invalid timeline size limit');
  const params = new URLSearchParams({ routing: id, allow_partial_search_results: 'false', request_cache: 'false' });
  const result = await search('POST', '/' + index + '/_search?' + params, {
    size: limit + 1,
    track_total_hits: false,
    sort: [{ '@timestamp': 'asc' }, { event_key: 'asc' }],
    query: { bool: { filter: [{ term: { trace_id: id } }, { range: { '@timestamp': { gte: from, lt: to } } }] } },
  });
  const shards = result._shards;
  if (result.timed_out !== false || shards?.total !== 1 || shards.successful !== 1 || shards.failed !== 0) {
    throw new Error('OpenSearch returned an incomplete timeline');
  }
  if (result.hits.hits.length > limit) throw new Error('The timeline exceeds the result cap. Narrow the window.');
  return { events: result.hits.hits.map(hit => hit._source), shards: shards.total, tookMs: result.took };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [index, id, from, to, ...extra] = process.argv.slice(2);
    if (!to || extra.length) throw new Error('Usage: node ops-opensearch/trace-timeline.mjs INDEX TRACE_ID FROM_UTC TO_UTC');
    const search = connectSearch(process.env.OPENSEARCH_URL ?? 'http://127.0.0.1:9200');
    console.log(JSON.stringify(await traceTimeline(search, index, id, { from, to }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
