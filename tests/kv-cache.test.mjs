import test from 'node:test';
import assert from 'node:assert/strict';
import { readReplica, writeReplica, forgetReplica, replicaPresent } from '../src/lib/kvCache.ts';

class FakeKV {
  rows = new Map();
  reads=0; writes=0; deletes=0;
  fail=false;
  async get(key){this.reads++;if(this.fail)throw Error('KV unavailable');return this.rows.get(key)??null}
  async put(key,value,options){this.writes++;if(this.fail)throw Error('KV unavailable');assert.ok(options.expirationTtl>=60);this.rows.set(key,value)}
  async delete(key){this.deletes++;if(this.fail)throw Error('KV unavailable');this.rows.delete(key)}
}
test('existing data is copied and reused without querying origin',async()=>{
  const kv=new FakeKV();let loads=0;
  const load=async()=>{loads++;return {id:'old-sticker',enabled:true}};
  assert.deepEqual(await readReplica(kv,'setting:sticker_manifest',600,load),{id:'old-sticker',enabled:true});
  assert.deepEqual(await readReplica(kv,'setting:sticker_manifest',600,load),{id:'old-sticker',enabled:true});
  assert.equal(loads,1);assert.equal(kv.writes,1);
  assert.ok(await replicaPresent(kv,'setting:sticker_manifest'));
});
test('missing binding and KV outage fall back to authoritative source',async()=>{
  const kv=new FakeKV();kv.fail=true;
  assert.equal(await readReplica(undefined,'public',60,async()=>21),21);
  assert.equal(await readReplica(kv,'public',60,async()=>22),22);
});
test('expired or malformed value is refreshed, including intentional null',async()=>{
  const kv=new FakeKV();
  await writeReplica(kv,'a',60,'old',Date.now()-61_000);
  assert.equal(await readReplica(kv,'a',60,async()=>null),null);
  assert.equal(await readReplica(kv,'a',60,async()=>{throw Error('should not load')}),null);
  kv.rows.set('cm:public:v1:a','not json');
  assert.equal(await readReplica(kv,'a',60,async()=>5),5);
});
test('failed Supabase read never writes misleading empty value',async()=>{
  const kv=new FakeKV();
  await assert.rejects(readReplica(kv,'a',60,async()=>{throw Error('upstream failed')}));
  assert.equal(kv.writes,0);
});
test('admin write and invalidation refresh cached value',async()=>{
  const kv=new FakeKV();
  await readReplica(kv,'a',60,async()=>1);
  await writeReplica(kv,'a',60,2);
  assert.equal(await readReplica(kv,'a',60,async()=>3),2);
  await forgetReplica(kv,['a','a']);
  assert.equal(kv.deletes,1);
  assert.equal(await readReplica(kv,'a',60,async()=>3),3);
});
