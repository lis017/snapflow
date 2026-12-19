import { SearchResponseError, filteredAlias, readDocuments } from './client.mjs';

function safeIndex(value) {
  if (!/^[a-z0-9][a-z0-9-]{0,119}$/.test(value)) throw new Error('Invalid index or alias');
  return value;
}

function document(row) {
  if (!/^[\w-]{1,80}$/.test(row.id) || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
      typeof row.status !== 'string' || typeof row.title !== 'string' || typeof row.deleted !== 'boolean') {
    throw new Error('Invalid activity revision');
  }
  return { revision: row.revision, status: row.status, title: row.title, deleted: row.deleted };
}

function sameDocument(left, right) {
  return left.revision === right.revision && left.status === right.status && left.title === right.title
    && left.deleted === right.deleted;
}

export async function applyVersion(search, index, row) {
  const payload = document(row);
  const path = '/' + safeIndex(index) + '/_doc/' + row.id;
  try {
    await search('PUT', path + '?version_type=external&version=' + row.revision, payload);
    return 'applied';
  } catch (error) {
    if (!(error instanceof SearchResponseError) || error.status !== 409) throw error;
    const existing = await search('GET', path);
    if (existing._version > row.revision) return 'stale';
    if (existing._version === row.revision && sameDocument(existing._source, payload)) return 'duplicate';
    throw new Error('Conflicting contents for the same activity revision');
  }
}

export async function activeIndex(search, alias) {
  const indexes = Object.keys(await search('GET', '/_alias/' + safeIndex(alias)));
  if (indexes.length !== 1) throw new Error('Expected one active alias target');
  return indexes[0];
}

export async function switchAlias(search, alias, from, to, manifest) {
  safeIndex(alias);
  safeIndex(from);
  safeIndex(to);
  if (from === to || manifest.length > 5000) throw new Error('Invalid bounded migration');
  const expected = new Map(manifest.map(row => [row.id, document(row)]));
  if (expected.size !== manifest.length) throw new Error('Repeated ID in migration manifest');

  await search('POST', '/' + to + '/_refresh');
  const snapshot = await readDocuments(search, to, expected.size + 1);
  if (snapshot.length !== expected.size) throw new Error('Candidate does not match the manifest');
  for (const row of snapshot) {
    const desired = expected.get(row.id);
    if (!desired || row.version !== desired.revision || !sameDocument(row, desired)) {
      throw new Error('Candidate does not match the manifest');
    }
  }

  if (await activeIndex(search, alias) !== from) throw new Error('Active index changed before cutover');
  await search('POST', '/_aliases', { actions: [
    { remove: { index: from, alias, must_exist: true } }, filteredAlias(to, alias),
  ] });
}
