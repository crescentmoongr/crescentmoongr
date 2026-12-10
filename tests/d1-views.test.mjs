import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
const sql=new DatabaseSync(':memory:');
const migration=readFileSync(new URL('../migrations/0003_crescent_views.sql',import.meta.url),'utf8');
sql.exec(migration);sql.exec(migration);
let fail=false;let frozen=null;let canceled=new Set();let calls=0;
class Statement{
  constructor(q,args=[]){this.q=q;this.args=args}
  bind(...args){return new Statement(this.q,args)}
  async first(){return sql.prepare(this.q).get(...this.args)??null}
  async all(){return {results:sql.prepare(this.q).all(...this.args),success:true}}
  async run(){return {success:true,meta:sql.prepare(this.q).run(...this.args)}}
}
const binding={prepare:q=>new Statement(q),async batch(stmts){
  sql.exec('BEGIN');
  try{
    const out=[];
    for(const s of stmts){
      if(fail&&s.q.startsWith('INSERT INTO cm_view_counts'))throw Error('injected failure');
      out.push(/^SELECT/.test(s.q)?await s.all():await s.run());
    }
    sql.exec('COMMIT');return out;
  }catch(e){sql.exec('ROLLBACK');throw e}
}};
const row=(kind,k1,k2,n)=>({kind,k1,k2,n,updated_at:''});
const rows=[
  ...Array.from({length:101},(_,i)=>row('chapter','chapter'+i,'',i+10)),
  row('monthly','2026-11-01','series1',85),
  row('monthly','2026-12-01','series1',23),
  row('site','d:2026-12-10','',50),row('site','m:2026-12','',500),row('site','total','',9500)
];
globalThis.mockCloudflareEnv={CRESCENT_DB:binding,SUPABASE_URL:'https://mock.invalid',SUPABASE_SERVICE_ROLE_KEY:'secret'};
registerHooks({resolve(s,c,n){if(s==='cloudflare:workers')return {url:'data:text/javascript,export%20const%20env%3DglobalThis.mockCloudflareEnv',shortCircuit:true};return n(s,c)}});
globalThis.fetch=async(url,options)=>{
  calls++;
  assert.equal(options.headers.Authorization,'Bearer secret');
  const p=JSON.parse(options.body);
  if(url.endsWith('/cm_view_freeze_v1349')){
    assert.ok(!canceled.has(p.p_id));if(frozen)assert.equal(frozen,p.p_id);else frozen=p.p_id;
    return Response.json({expected:rows.length});
  }
  if(url.endsWith('/cm_view_export_v1349')){
    assert.equal(p.p_id,frozen);return Response.json({expected:rows.length,rows:rows.slice(p.p_offset,p.p_offset+100)});
  }
  if(url.endsWith('/cm_view_cancel_v1349')){
    assert.equal(p.p_id,frozen);canceled.add(p.p_id);frozen=null;return new Response(null,{status:204});
  }
  throw Error('Unexpected RPC');
};
const v=await import('../src/lib/d1Views.ts');
test('default off; migration can resume after failed batch and can cancel before activation',async()=>{
  assert.equal((await v.viewState()).phase,'off');
  fail=true;
  await assert.rejects(v.advanceViewMigration(),/injected failure/);
  fail=false;
  assert.equal((await v.viewState()).phase,'copying');
  assert.equal((await v.viewState()).copied,0);
  assert.equal((await v.advanceViewMigration()).copied,100);
  await v.cancelViewMigration();
  assert.equal((await v.viewState()).phase,'off');
  assert.equal(sql.prepare('SELECT count(*) n FROM cm_view_counts').get().n,0);
});
test('copy all rows, verify values, activate atomically, retain historical monthly counts',async()=>{
  assert.equal((await v.advanceViewMigration()).phase,'copying');
  const state=await v.advanceViewMigration();
  assert.equal(state.phase,'active');assert.equal(state.copied,rows.length);
  assert.equal((await v.d1ChapterStats()).length,101);
  assert.equal((await v.d1ChapterStats(['chapter0']))[0].view_count,10);
  assert.equal((await v.d1MonthlyStats('2026-11-01'))[0].view_count,85);
  await assert.rejects(v.cancelViewMigration(),/Chỉ hủy/);
});
test('live view counts only use D1; preserve baseline, atomic chapter + month updates and site rollover',async()=>{
  const prev=calls;const t=new Date('2026-12-10T12:00:00Z');
  await v.recordChapterView('chapter0','series1',t);
  await v.recordChapterView('newChapter','series1',t);
  assert.equal((await v.d1ChapterStats(['chapter0']))[0].view_count,11);
  assert.equal((await v.d1ChapterStats(['newChapter']))[0].view_count,1);
  assert.equal((await v.d1MonthlyStats('2026-12-01'))[0].view_count,25);
  assert.deepEqual(await v.siteViews(false,t),{today:50,month:500,total:9500});
  assert.deepEqual(await v.siteViews(true,t),{today:51,month:501,total:9501});
  const next=new Date('2026-12-10T17:00:00Z');
  assert.deepEqual(await v.siteViews(false,next),{today:0,month:501,total:9501});
  assert.deepEqual(await v.siteViews(true,next),{today:1,month:502,total:9502});
  const jan=new Date('2026-12-31T17:00:00Z');
  assert.deepEqual(await v.siteViews(true,jan),{today:1,month:1,total:9503});
  assert.equal(calls,prev);
  sql.exec(migration);assert.equal((await v.viewState()).phase,'active');
  assert.deepEqual(await v.siteViews(false,jan),{today:1,month:1,total:9503});
});
