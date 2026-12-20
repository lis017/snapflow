import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atlassian, link } from './client.mjs';

const [mode] = process.argv.slice(2);
assert.ok(['baseline','guarded'].includes(mode));
const guarded = mode === 'guarded' ? await import('./sync.mjs') : undefined;

async function lab() {
  const tickets = [];
  const pages = new Map(['1','2','3','4'].map(id => [id,{ id,title:'Runbook',status:'current',
    version:{number:1},body:{storage:{value:'<p>existing content</p>'}} }]));
  let unacknowledged = false;
  let concurrentEdit = false;
  let searchHidden = false;
  let lostPageAck = false;
  const server = createServer(async (req,res) => {
    const url = new URL(req.url,'http://127.0.0.1');
    const fragments = [];
    for await (const chunk of req) fragments.push(chunk);
    const data = fragments.length ? JSON.parse(Buffer.concat(fragments).toString()) : {};
    const send = (status,value) => res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));
    if (req.method === 'POST' && url.pathname === '/rest/api/3/issue') {
      assert.equal(data.fields.project.key,'OPS');
      assert.equal(data.fields.issuetype.id,'10001');
      const label = data.fields.labels[0];
      const key = 'OPS-' + (tickets.length+1);
      tickets.push({label,key});
      if (label.endsWith('unknown') && !unacknowledged) {
        unacknowledged = true;
        searchHidden = true;
        return send(503,{message:'synthetic lost acknowledgement'});
      }
      return send(201,{key});
    }
    if (req.method === 'POST' && url.pathname === '/rest/api/3/search/jql') {
      const label = /labels = "([^"]+)"/.exec(data.jql)?.[1];
      if (label.endsWith('unknown') && searchHidden) {
        searchHidden = false;
        return send(200,{issues:[],isLast:true});
      }
      return send(200,{issues:tickets.filter(ticket => ticket.label===label).map(({key})=>({key})),isLast:true});
    }
    const page = pages.get(url.pathname.split('/').at(-1));
    if (page && req.method === 'GET') return send(200,page);
    if (page && req.method === 'PUT') {
      assert.equal(data.body.representation,'storage');
      if (page.id==='3' && !concurrentEdit) {
        concurrentEdit = true;
        page.version.number++;
        page.body.storage.value += '<p>manual edit preserved</p>';
      }
      if (data.version.number !== page.version.number+1) return send(409,{message:'version conflict'});
      page.version = data.version;
      page.body.storage.value = data.body.value;
      if (page.id==='4' && !lostPageAck) {
        lostPageAck = true;
        return send(503,{message:'synthetic lost page acknowledgement'});
      }
      return send(200,page);
    }
    return send(404,{});
  });
  await new Promise((done,reject)=>server.once('error',reject).listen(0,'127.0.0.1',done));
  return { api:atlassian('http://127.0.0.1:'+server.address().port), tickets, pages, close:() =>
    new Promise(resolve => server.close(resolve)) };
}

async function naive(api, incident) {
  const result = await api.create(incident);
  const page = await api.page(incident.pageId);
  await api.update(page, page.body.storage.value + link(incident.id,result.key));
}
const event = (id,pageId) => ({id,pageId,project:'OPS',issueType:'10001',code:'SEARCH_LAG'});
for (let round=1;round<=3;round++) {
  const { api,tickets,pages,close } = await lab();
  try {
    const replay = event('replay','1');
    const unknown = event('unknown','2');
    const conflict = event('conflict','3');
    if (guarded) {
      const temporary = await mkdtemp(join(tmpdir(),'snapflow-incident-'));
      const file = join(temporary,'incident.sqlite');
      let worker = guarded.openIncidentSync(file,api);
      try {
        await Promise.all([worker.deliver(replay),worker.deliver(replay)]);
        assert.equal((await worker.deliver(replay)).status,'linked');
        assert.equal((await worker.deliver(unknown)).status,'awaiting-jira');
        worker.close();
        worker = guarded.openIncidentSync(file,api);
        assert.equal((await worker.deliver(unknown)).status,'awaiting-jira');
        assert.equal((await worker.deliver(unknown)).status,'linked');
        assert.equal((await worker.deliver(conflict)).status,'linked');
        await assert.rejects(worker.deliver({...replay,pageId:'9'}),/Conflicting incident/);
      } finally {
        worker.close();
        await unlink(file);
        await rmdir(temporary);
      }
    } else {
      await Promise.allSettled([naive(api,replay),naive(api,replay)]);
      await assert.rejects(naive(api,unknown),/HTTP 503/);
      await naive(api,unknown);
      await assert.rejects(naive(api,conflict),/HTTP 409/);
    }
    const duplicates = tickets.length-new Set(tickets.map(ticket=>ticket.label)).size;
    const linked = [...pages.values()].filter(page=>page.body.storage.value.includes('/browse/OPS-')).length;
    assert.deepEqual({duplicates,linked},guarded?{duplicates:0,linked:3}:{duplicates:2,linked:2});
    assert.ok(pages.get('3').body.storage.value.includes('manual edit preserved'));
    console.log(JSON.stringify({mode,round,tickets:tickets.length,expectedIncidents:3,duplicates,linked,
      concurrentConfluenceEditPreserved:true}));
    if (guarded) {
      const extra = guarded.openIncidentSync(':memory:',api);
      try {
        const retry = event('page-ack','4');
        await assert.rejects(extra.deliver(retry),/HTTP 503/);
        assert.equal((await extra.deliver(retry)).status,'linked');
        assert.equal(tickets.filter(ticket=>ticket.label==='snapflow-incident-page-ack').length,1);
        assert.equal(pages.get('4').body.storage.value.split('snapflow-incident-page-ack: ').length,2);
        console.log(JSON.stringify({mode,round,case:'confluence_response_lost',jiraIssues:1,confluenceLinks:1}));
      } finally { extra.close(); }
    }
  } finally { await close(); }
}
