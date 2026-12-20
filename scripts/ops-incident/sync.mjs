import { DatabaseSync } from 'node:sqlite';
import { AtlassianResponse, link, marker } from './client.mjs';

function validate(event) {
  const { id, project, issueType, pageId, code } = event;
  if ([id, project, issueType, pageId].some(value => typeof value !== 'string') ||
      !/^[a-z0-9][a-z0-9-]{1,39}$/.test(id) || !/^[A-Z][A-Z0-9]{1,9}$/.test(project) ||
      !/^\d{1,18}$/.test(issueType ?? '') || !/^\d{1,18}$/.test(pageId ?? '') ||
      !['SEARCH_LAG','DELIVERY_STALL','DEPLOY_FAILED'].includes(code)) throw new Error('Invalid incident');
  return {id, project, issueType, pageId, code};
}

function issueKey(key, project) {
  if (typeof key !== 'string' || !key.startsWith(project+'-') || !/^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/.test(key)) {
    throw new Error('Unexpected Jira issue key');
  }
  return key;
}

export function openIncidentSync(path, api) {
  const db = new DatabaseSync(path, { timeout: 2000 });
  db.exec("CREATE TABLE IF NOT EXISTS incident (id TEXT PRIMARY KEY, definition TEXT NOT NULL, "
    + "requested INTEGER NOT NULL DEFAULT 0, jira_key TEXT);");
  const record = db.prepare('INSERT OR IGNORE INTO incident(id,definition) VALUES(?,?)');
  const read = db.prepare('SELECT definition,jira_key FROM incident WHERE id=?');
  const claim = db.prepare('UPDATE incident SET requested=1 WHERE id=? AND requested=0');
  const remember = db.prepare('UPDATE incident SET jira_key=? WHERE id=? AND (jira_key IS NULL OR jira_key=?)');

  async function deliver(input) {
    const event = validate(input);
    const definition = JSON.stringify(event);
    record.run(event.id,definition);
    const previous = read.get(event.id);
    if (previous.definition !== definition) throw new Error('Conflicting incident definition');
    let key = previous.jira_key;
    if (!key && claim.run(event.id).changes === 1) {
      try {
        key = issueKey((await api.create(event)).key,event.project);
      } catch (error) {
        if (error instanceof AtlassianResponse && error.status < 500 && error.status !== 429) throw error;
        return { status:'awaiting-jira' };
      }
    } else if (!key) {
      const page = await api.search(event);
      if (page.issues.length > 1 || page.isLast !== true) throw new Error('Ambiguous Jira reconciliation');
      if (page.issues.length === 0) return { status:'awaiting-jira' };
      key = issueKey(page.issues[0].key,event.project);
    }
    if (remember.run(key,event.id,key).changes !== 1) throw new Error('Conflicting Jira reconciliation');

    const line = link(event.id,key);
    for (let attempt=0;attempt<3;attempt++) {
      const page = await api.page(event.pageId);
      const value = page.body?.storage?.value;
      if (page.id !== event.pageId || page.status !== 'current' || typeof value !== 'string' ||
          !Number.isInteger(page.version?.number)) throw new Error('Unexpected Confluence page');
      if (value.includes(line)) return { status:'linked', key };
      if (value.includes(marker(event.id)+': ')) throw new Error('Conflicting Confluence link');
      try {
        await api.update(page,value+line);
        return { status:'linked', key };
      } catch (error) {
        if (!(error instanceof AtlassianResponse) || error.status !== 409) throw error;
      }
    }
    return { status:'awaiting-confluence', key };
  }

  return { deliver, close:()=>db.close() };
}
