import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const [mode] = process.argv.slice(2);
assert.ok(['probabilistic','tail'].includes(mode));
const name = 'snapflow-otel-' + randomUUID();
const image = 'otel/opentelemetry-collector-contrib:0.136.0';
const roundSize = 60;
const hex = (value,len) => createHash('sha256').update(value).digest('hex').slice(0,len);

function docker(...args) {
  const r = spawnSync('docker',args,{encoding:'utf8',timeout:30000});
  if (r.status !== 0) throw new Error(String(r.stderr || r.error || r.status));
  return { out:r.stdout.trim(), log:r.stdout+'\n'+r.stderr };
}
function fixture(round) {
  return Array.from({length:roundSize},(_,index)=>({
    id:hex('snapflow-'+round+'-'+index,32),
    type:index<12?'error':index<24?'slow':'healthy',
  }));
}
function spans(rows, now, child) {
  const result = rows.map(({id,type})=>{
    const start = now + BigInt(child ? 10 : 0)*1000000n;
    const duration = child ? 30 : type==='slow'?800:100;
    return {traceId:id,spanId:hex(id+(child?'c':'r'),16),
      ...(child?{parentSpanId:hex(id+'r',16)}:{}),
      name:child?'provider':'reminder',
      kind:1,startTimeUnixNano:start.toString(),endTimeUnixNano:(start+BigInt(duration)*1000000n).toString(),
      status:{code:child && type==='error'?2:1}};
  });
  return { resourceSpans:[{resource:{attributes:[{key:'service.name',value:{stringValue:'snapflow-fixture'}}]},
    scopeSpans:[{scope:{name:'synthetic-reminder'},spans:result}]}] };
}

async function send(base,payload) {
  const res=await fetch(base+'/v1/traces',{method:'POST',headers:{'content-type':'application/json'},
    signal:AbortSignal.timeout(3000),body:JSON.stringify(payload)});
  assert.equal(res.status,200,await res.text());
}
function exported() {
  const found=new Map();
  const log=docker('logs',name).log;
  for(const match of log.matchAll(/Trace ID\s*:\s*([0-9a-f]{32})/gi)){
    const id=match[1].toLowerCase();
    found.set(id,(found.get(id)??0)+1);
  }
  return found;
}

let started=false;
try {
  const config=fileURLToPath(new URL('./'+mode+'.yaml',import.meta.url));
  docker('run','--rm','-d','--name',name,'--cpus','1','--memory','512m','--publish','127.0.0.1::4318',
    '--mount','type=bind,source='+config+',target=/lab.yaml,readonly',image,'--config=/lab.yaml');
  started=true;
  const base='http://127.0.0.1:'+docker('port',name,'4318/tcp').out.split(':').at(-1);
  for(let attempts=0;;attempts++){
    try { await send(base,{});break; }
    catch(error){if(attempts>=40)throw error; await delay(150);}
  }
  for(let round=1;round<=3;round++){
    const rows=fixture(round);
    const now=BigInt(Date.now()-1000)*1000000n;
    await send(base,spans(rows,now,false));
    await delay(140);
    await send(base,spans(rows,now,true));
    await delay(2600);
    const counts=exported();
    const kept=rows.filter(r=>counts.has(r.id));
    assert.ok(kept.length>0);
    assert.ok(kept.every(row=>counts.get(row.id)===2),'Every kept trace must have both spans');
    if (mode==='tail') assert.deepEqual(kept.map(row=>row.id),rows.filter(row=>row.type!=='healthy').map(row=>row.id));
    console.log(JSON.stringify({mode,round,offered:rows.length,kept:kept.length,
      error:kept.filter(x=>x.type==='error').length,slow:kept.filter(x=>x.type==='slow').length,
      healthy:kept.filter(x=>x.type==='healthy').length,complete:kept.length}));
  }
  if (mode==='tail') {
    const late=[{ id:hex('snapflow-beyond-decision-window',32),type:'error' }];
    const now=BigInt(Date.now()-1000)*1000000n;
    await send(base,spans(late,now,false));
    await delay(2600);
    await send(base,spans(late,now,true));
    await delay(2600);
    assert.equal(exported().has(late[0].id),false);
    console.log(JSON.stringify({mode,case:'late_error_after_decision',offeredSpans:2,exportedSpans:0,lateDelayMs:2600}));
  }
} finally {
  if(started)docker('stop','--time','2',name);
}
