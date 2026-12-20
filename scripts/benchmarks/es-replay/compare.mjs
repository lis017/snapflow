import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const [mode, useFixture] = process.argv.slice(2);
assert.ok(['baseline','bulk'].includes(mode));
const bulk=mode==='bulk'?await import('./replay.mjs'):undefined;
const image='docker.elastic.co/elasticsearch/elasticsearch:8.19.0';
const name='snapflow-es-replay-'+randomUUID();
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',timeout:40000}).trim();
let owned=false;
const fixture=Array.from({length:240},(_,index)=>({id:String(index+1),source:{
  kind:'VISIT',attempt:[60,120,180].includes(index+1)?'invalid-integer':index%4,
}}));
const invalid=['60','120','180'];
const temporary=id=>Number(id)%40===1;
async function es(base,method,path,body,contentType='application/json') {
  const res=await fetch(base+path,{
    method,signal:AbortSignal.timeout(8000),headers:body?{'content-type':contentType}:{},
    body:body?(typeof body==='string'?body:JSON.stringify(body)):undefined,
  });
  return {status:res.status, result:await res.json()};
}

async function faultProxy(upstream,index) {
  const attempts=new Map();
  let requests=0;
  const server=createServer(async (req,res)=>{
    const send=(status,data)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(data));
    try{
      const parts=[];
      for await(const chunk of req)parts.push(chunk);
      const body=Buffer.concat(parts).toString();
      const single=new RegExp('^/'+index+'/_create/(\\d+)$').exec(req.url);
      if(single){
        requests++;
        const id=single[1];
        attempts.set(id,(attempts.get(id)??0)+1);
        if((temporary(id)&&attempts.get(id)===1)||id==='999')return send(429,{error:{type:'synthetic_overload'}});
        const upstreamReply=await es(upstream,'PUT',req.url,body);
        return send(upstreamReply.status,upstreamReply.result);
      }
      if(req.url==='/_bulk'){
        requests++;
        const lines=body.trimEnd().split('\n');
        const operations=[];
        for(let i=0;i<lines.length;i+=2){
          const action=JSON.parse(lines[i]);
          const id=action.create._id;
          assert.equal(action.create._index,index);
          attempts.set(id,(attempts.get(id)??0)+1);
          operations.push({id,rejected:(temporary(id)&&attempts.get(id)===1)||id==='999',body:lines[i]+'\n'+lines[i+1]+'\n'});
        }
        const forwarded=operations.filter(x=>!x.rejected);
        const upstreamReply=forwarded.length?await es(upstream,'POST','/_bulk',forwarded.map(x=>x.body).join(''),'application/x-ndjson'):
          {status:200,result:{items:[]}};
        if(upstreamReply.status!==200)return send(upstreamReply.status,upstreamReply.result);
        let accepted=0;
        const items=operations.map(op=>op.rejected?{create:{_id:op.id,status:429,error:{type:'synthetic_overload'}}}
          :upstreamReply.result.items[accepted++]);
        return send(200,{errors:items.some(item=>item.create.status>=300),items});
      }
      if(req.url==='/'+index+'/_mget') {
        const reply=await es(upstream,'POST',req.url,body);
        return send(reply.status,reply.result);
      }
      send(404,{});
    }catch(error){send(500,{message:String(error)});}
  });
  for(let attempt=0;;attempt++){
    try {
      await new Promise((done,reject)=>{
        server.once('error',reject).listen(0,'127.0.0.1',()=>{
          server.off('error',reject);
          done();
        });
      });
      break;
    } catch(error) {
      if(error.code!=='EFAULT'||attempt>=3)throw error;
      await delay(100*(attempt+1));
    }
  }
  return {base:'http://127.0.0.1:'+server.address().port, attempts, requestCount:()=>requests,
    close:()=>new Promise(done=>server.close(done))};
}

async function naive(base,index) {
  const result=new Map();
  let pending=true;
  for(let pass=0;pass<2&&pending;pass++){
    pending=false;
    for(const row of fixture){
      const reply=await es(base,'PUT','/'+index+'/_create/'+row.id,row.source);
      if(reply.status===429){pending=true;continue;}
      result.set(row.id,reply.status);
    }
  }
  return {ready:!pending, quarantined:[...result].filter(([,status])=>status===400).map(([id])=>id)};
}

if (!useFixture) {
  const network=name+'-net';
  docker('network','create','--internal',network);
  try {
    docker('create','--name',name,'--cpus','2','--memory','1200m','--network',network,'--network-alias','es',
      '-e','discovery.type=single-node','-e','xpack.security.enabled=false','-e','ES_JAVA_OPTS=-Xms512m -Xmx512m',image);
    owned=true;
    docker('start',name);
    const directory=dirname(fileURLToPath(import.meta.url));
    const child=spawnSync('docker',['run','--rm','--network',network,
      '--mount','type=bind,source='+directory+',target=/fixture,readonly',
      'node:24','node','/fixture/compare.mjs',mode,'--fixture'],{stdio:'inherit',timeout:180000});
    if(child.error)throw child.error;
    process.exitCode=child.status??1;
    if(process.exitCode!==0)console.error(docker('logs','--tail','12',name));
  } finally {
    if(owned)docker('rm','--force',name);
    docker('network','rm',network);
  }
} else {
  assert.equal(useFixture,'--fixture');
  const upstream='http://es:9200';
  for(let i=0;;i++){
    try{if((await es(upstream,'GET','/_cluster/health')).result.status==='green')break;}catch{}
    if(i>=90)throw new Error('ES startup timed out');
    await delay(600);
  }
  for(let round=1;round<=3;round++){
    const index='archive-replay-'+round;
    assert.equal((await es(upstream,'PUT','/'+index,{
      settings:{number_of_shards:1,number_of_replicas:0,refresh_interval:'-1'},
      mappings:{dynamic:'strict',properties:{kind:{type:'keyword'},attempt:{type:'integer'}}},
    })).status,200);
    const proxy=await faultProxy(upstream,index);
    try{
      const start=performance.now();
      const send=(method,path,body,mime)=>es(proxy.base,method,path,body,mime);
      let confirmedRejections=[];
      const result=bulk?await bulk.replay({index,rows:fixture,send,
        recordRejections: async rejected => { confirmedRejections=rejected.map(row=>row.id); },
      }):await naive(proxy.base,index);
      const millis=performance.now()-start;
      assert.equal(result.ready,true);
      assert.deepEqual(result.quarantined,invalid);
      await es(upstream,'POST','/'+index+'/_refresh');
      const {hits}= (await es(upstream,'POST','/'+index+'/_search',{size:250,track_total_hits:true})).result;
      const expected=fixture.filter(row=>!invalid.includes(row.id)).map(row=>[row.id,row.source.kind,row.source.attempt]).sort();
      assert.deepEqual(hits.hits.map(row=>[row._id,row._source.kind,row._source.attempt]).sort(),expected);
      const retried=[...proxy.attempts.values()].filter(n=>n>1).length;
      assert.equal(proxy.requestCount(),bulk?12:480);
      assert.equal(retried,bulk?6:240);
      if(bulk)assert.deepEqual(confirmedRejections,invalid);
      console.log(JSON.stringify({mode,round,offered:fixture.length,verifiedDocuments:hits.total.value,quarantined:invalid.length,
        requestCount:proxy.requestCount(),retriedItems:retried,clientMs:Number(millis.toFixed(2))}));
      if(bulk) {
        const persist=async()=>{};
        const ok=await bulk.replay({index,rows:[fixture[0]],send,recordRejections:persist});
        assert.equal(ok.ready,true);
        const transient=await bulk.replay({index,rows:[{id:'999',source:{kind:'VISIT',attempt:0}}],
          send,recordRejections:persist});
        assert.equal(transient.ready,false);
        assert.deepEqual(transient.unresolved,['999']);
        assert.equal(proxy.attempts.get('999'),3);
        const malformed=await bulk.replay({index,rows:[fixture[0]],recordRejections:persist,
          send:async()=>({status:200,result:{items:[]}})});
        assert.equal(malformed.ready,false);
        const differing=await bulk.replay({index,rows:[{...fixture[0],source:{kind:'VISIT',attempt:4}}],
          send,recordRejections:persist});
        assert.deepEqual(differing.unresolved,['1']);
        console.log(JSON.stringify({mode,round,case:'checkpoint-boundary',replayedImmutableId:true,
          persistent429Attempts:3,persistent429Blocked:true,malformedBlocked:true,conflictingSourceBlocked:true}));
      }
    }finally{await proxy.close();}
  }
}
