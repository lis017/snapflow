import { readFile } from 'node:fs/promises';
import { atlassian } from './client.mjs';
import { openIncidentSync } from './sync.mjs';

const [state, signal] = process.argv.slice(2);
const { ATLASSIAN_SITE, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN } = process.env;
if (!state || !signal || !ATLASSIAN_SITE || !ATLASSIAN_EMAIL || !ATLASSIAN_API_TOKEN) {
  throw new Error('Provide a SQLite path, incident JSON path and the Atlassian Cloud credentials in the environment');
}
const base = new URL(ATLASSIAN_SITE);
if (base.protocol !== 'https:' || !base.hostname.endsWith('.atlassian.net') || base.username || base.password ||
    base.pathname !== '/' || base.search || base.hash) throw new Error('Expected an Atlassian Cloud site origin');

const auth = Buffer.from(ATLASSIAN_EMAIL+':'+ATLASSIAN_API_TOKEN).toString('base64');
const incident = JSON.parse(await readFile(signal,'utf8'));
const worker = openIncidentSync(state,atlassian(base,{authorization:'Basic '+auth}));
try {
  console.log(JSON.stringify(await worker.deliver(incident)));
} finally {
  worker.close();
}
