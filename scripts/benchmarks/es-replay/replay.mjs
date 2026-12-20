import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

function chunks(index,rows) {
  const batches=[];
  const ids=new Set();
  let group=[], size=0;
  for(const row of rows) {
    if(typeof row.id!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(row.id)||ids.has(row.id)
      ||!row.source||typeof row.source!=='object'||Array.isArray(row.source))throw new Error('Invalid or repeated replay row');
    ids.add(row.id);
    const body=JSON.stringify({create:{_index:index,_id:row.id}})+'\n'+JSON.stringify(row.source)+'\n';
    const bytes=Buffer.byteLength(body);
    if(bytes>16384)throw new Error('Replay row exceeds byte budget');
    if(group.length>=40||size+bytes>16384){batches.push(group);group=[];size=0;}
    group.push({...row,body});
    size+=bytes;
  }
  if(group.length)batches.push(group);
  return batches;
}

const retryable=new Set([429,502,503,504]);
const invalidDocument=new Set(['mapper_parsing_exception','document_parsing_exception']);

export async function replay({index,rows,send,recordRejections}) {
  if(typeof index!=='string'||!/^[a-z][a-z0-9-]{0,100}$/.test(index))throw new Error('Invalid target index');
  const quarantined=[], unresolved=[];
  for(const group of chunks(index,rows)) {
    let pending=group;
    for(let attempt=0;attempt<3&&pending.length;attempt++) {
      if(attempt)await delay(25 * 2**(attempt-1));
      let reply;
      try { reply=await send('POST','/_bulk',pending.map(row=>row.body).join(''),'application/x-ndjson'); }
      catch { break; }
      if(retryable.has(reply.status))continue;
      const items=reply.result?.items;
      if(reply.status!==200||!Array.isArray(items)||items.length!==pending.length||
        items.some((item,i)=>item?.create?._id!==pending[i].id||!Number.isInteger(item.create.status)))break;
      const retry=[], conflicts=[];
      for(const [i,item] of items.entries()) {
        const row=pending[i];
        const { status,error }=item.create;
        if(status===201)continue;
        if(retryable.has(status))retry.push(row);
        else if(status===409)conflicts.push(row);
        else if(status===400&&invalidDocument.has(error?.type))quarantined.push({id:row.id,reason:error.type});
        else unresolved.push(row.id);
      }
      if(conflicts.length) {
        try {
          const seen=await send('POST','/'+index+'/_mget',{ids:conflicts.map(row=>row.id)});
          const docs=seen.result?.docs;
          for(const [i,row] of conflicts.entries()) {
            const found=docs?.[i];
            if(seen.status!==200||found?._id!==row.id||!found.found||!isDeepStrictEqual(found._source,row.source))
              unresolved.push(row.id);
          }
        } catch { unresolved.push(...conflicts.map(row=>row.id)); }
      }
      pending=retry;
    }
    unresolved.push(...pending.map(row=>row.id));
  }
  if(quarantined.length) {
    try { await recordRejections(quarantined); }
    catch { unresolved.push(...quarantined.map(row=>row.id)); }
  }
  return {ready:unresolved.length===0,quarantined:quarantined.map(row=>row.id),unresolved};
}
