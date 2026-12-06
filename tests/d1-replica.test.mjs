import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,existsSync} from 'node:fs';
const sql=new DatabaseSync(':memory:');
const oldMigration=new URL('../migrations/0001_crescent_replica.sql',import.meta.url);
// Fixture only: v13.47 release ships no obsolete installation SQL.
const replicaSchema=existsSync(oldMigration)?readFileSync(oldMigration,'utf8'):"-- D1 ONLY. No Supabase data is modified.\nCREATE TABLE IF NOT EXISTS cm_replica_state (\n  group_name TEXT PRIMARY KEY,\n  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),\n  epoch INTEGER NOT NULL DEFAULT 0,\n  verified_at INTEGER\n);\nINSERT OR IGNORE INTO cm_replica_state(group_name) VALUES\n ('series'),('chapters'),('authors'),('genres'),('tags'),('pages');\nCREATE TABLE IF NOT EXISTS cm_replica_writers (\n  group_name TEXT NOT NULL, writer_id TEXT NOT NULL, created_at INTEGER NOT NULL,\n  PRIMARY KEY(group_name,writer_id)\n);\nCREATE TABLE IF NOT EXISTS cm_replica_manifest (\n  group_name TEXT NOT NULL, cache_key TEXT NOT NULL, epoch INTEGER NOT NULL,\n  row_count INTEGER NOT NULL, expires_at INTEGER NOT NULL, saved_at INTEGER NOT NULL,\n  PRIMARY KEY(group_name,cache_key)\n);\nCREATE TABLE IF NOT EXISTS cm_replica_rows (\n  group_name TEXT NOT NULL, cache_key TEXT NOT NULL, epoch INTEGER NOT NULL,\n  row_id TEXT NOT NULL, ordinal INTEGER NOT NULL, parent_id TEXT,\n  json TEXT NOT NULL CHECK(json_valid(json)),\n  PRIMARY KEY(group_name,cache_key,row_id)\n);\nCREATE INDEX IF NOT EXISTS cm_replica_rows_parent\n ON cm_replica_rows(group_name,cache_key,epoch,parent_id,ordinal);\nCREATE INDEX IF NOT EXISTS cm_replica_rows_order\n ON cm_replica_rows(group_name,cache_key,epoch,ordinal);\n";
sql.exec(replicaSchema);sql.exec(replicaSchema);
let fail=false;
class Statement{
  constructor(q,args=[]){this.q=q;this.args=args}
  bind(...args){return new Statement(this.q,args)}
  async first(){return sql.prepare(this.q).get(...this.args)??null}
  async all(){return {results:sql.prepare(this.q).all(...this.args),success:true}}
  async run(){return {success:true,meta:sql.prepare(this.q).run(...this.args)}}
}
const binding={
  prepare:q=>new Statement(q),
  async batch(stmts){
    sql.exec('BEGIN');
    try{const r=[];for(const s of stmts){if(fail&&s.q.includes('INSERT INTO cm_replica_manifest'))throw Error('injected failure');r.push(await s.run())}sql.exec('COMMIT');return r}
    catch(e){sql.exec('ROLLBACK');throw e}
  }
};
globalThis.mockCloudflareEnv={CRESCENT_DB:binding};
registerHooks({resolve(s,c,n){
  if(s==='cloudflare:workers')return {url:'data:text/javascript,export%20const%20env%3DglobalThis.mockCloudflareEnv',shortCircuit:true};
  return n(s,c)
}});
const d=await import('../src/lib/d1Replica.ts');
test('groups default off, verified import, reads, write fence and automatic rebuild',async()=>{
  let items=[{id:'a',title:'old'},{id:'b',title:'B'}],calls=0;
  const load=async()=>{calls++;return items};
  assert.equal((await d.d1Status()).schema,true);
  assert.equal((await d.d1Read('series',load)).length,2);
  assert.equal(calls,1);
  assert.deepEqual(await d.enableD1Group('series',load),{count:2,lazy:false});
  assert.equal(calls,2);
  assert.deepEqual(await d.d1Read('series',load),items);
  assert.equal(calls,2);
  await assert.rejects(d.enableD1Group('series',load));
  const lock=await d.beginD1Write('series?id=eq.a');
  items=[{id:'a',title:'new'}];
  assert.equal((await d.d1Read('series',load))[0].title,'new');
  assert.equal((await d.d1Status()).groups.find(x=>x.group_name==='series').busy,1);
  await d.finishD1Write(lock);
  assert.deepEqual(await d.d1Read('series',load),items);
  const before=calls;
  assert.deepEqual(await d.d1Read('series',load),items);
  assert.equal(calls,before);
  await d.disableD1Group('series');
  await d.d1Read('series',load);
  assert.equal(calls,before+1);
});
test('chapter subset and multi-row inserts, failed atomic import leaves group disabled',async()=>{
  const rows=Array.from({length:28},(_,i)=>({id:String(i),series_id:i%2?'a':'b'}));
  fail=true;
  await assert.rejects(d.enableD1Group('chapters',async()=>rows));
  assert.equal((await d.d1Status()).groups.find(x=>x.group_name==='chapters').enabled,0);
  fail=false;
  await d.enableD1Group('chapters',async()=>rows);
  assert.equal((await d.d1Read('chapters',async()=>{throw Error('not source')},{parent:'a'})).length,14);
  assert.equal((await d.d1Read('chapters',async()=>rows,{parent:'nonexistent'})).length,0);
});
test('pages lazy per chapter, never use stale hint after a mutation or disable',async()=>{
  assert.equal((await d.enableD1Group('pages',async()=>{throw Error('must not load all')})).lazy,true);
  const rows=[{id:1,chapter_id:'c',page_number:1,object_key:'r2/1'}];
  assert.equal(await d.findD1Page('c','1'),null);
  await d.d1Read('pages',async()=>rows,{key:'c'});
  assert.equal(await d.findD1Page('c','1'),'r2/1');
  assert.equal(await d.findD1Page('other','1'),null);
  const lock=await d.beginD1Write('chapter_pages?chapter_id=eq.c');
  assert.equal(await d.findD1Page('c','1'),null);
  await d.finishD1Write(lock);
  assert.equal(await d.findD1Page('c','1'),null);
  await d.disableD1Group('pages');
  assert.equal(await d.findD1Page('c','1'),null);
});
test('no binding: fallback and no writes; noncatalog writes do not fence',async()=>{
  assert.equal(await d.beginD1Write('rpc/toggle_series_favorite'),null);
  globalThis.mockCloudflareEnv.CRESCENT_DB=undefined;
  assert.equal(d.d1Bound(),false);
  assert.deepEqual(await d.d1Read('tags',async()=>[{id:'t'}]),[{id:'t'}]);
  assert.equal(await d.beginD1Write('series'),null);
  globalThis.mockCloudflareEnv.CRESCENT_DB=binding;
});
test('empty results verified; expired data reloaded, write failure falls back',async()=>{
  await d.enableD1Group('tags',async()=>[]);
  assert.deepEqual(await d.d1Read('tags',async()=>{throw Error('unexpected fetch')}),[]);
  sql.exec("UPDATE cm_replica_manifest SET expires_at=0 WHERE group_name='tags'");
  fail=true;
  assert.deepEqual(await d.d1Read('tags',async()=>[{id:'new'}]),[{id:'new'}]);
  fail=false;
  assert.deepEqual(await d.d1Read('tags',async()=>[{id:'new'}]),[{id:'new'}]);
});
