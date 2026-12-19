export class SearchResponseError extends Error {
  constructor(status, operation) {
    super('OpenSearch ' + operation + ' returned ' + status);
    this.status = status;
  }
}

export function connectSearch(base, request = fetch) {
  return async (method, path, data) => {
    const response = await request(new URL(path, base), {
      method,
      headers: data === undefined ? {} : { 'content-type':'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new SearchResponseError(response.status, method + ' ' + path);
    return response.json();
  };
}

export function filteredAlias(index, alias) {
  return { add: { index, alias, filter: { term: { deleted: false } } } };
}

export async function readDocuments(search, index, size) {
  const { hits } = await search('POST', '/' + index + '/_search', {
    size, track_total_hits: true, version: true, query: { match_all: {} },
  });
  if (hits.total.value !== hits.hits.length) throw new Error('The manifest exceeds the bounded verification window');
  return hits.hits.map(row => ({ id: row._id, version: row._version, ...row._source }))
    .sort((left, right) => left.id.localeCompare(right.id));
}
