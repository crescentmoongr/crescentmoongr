import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
const sql=new DatabaseSync(':memory:');
const migration=readFileSync(new URL('../migrations/0002_crescent_reactions.sql',import.meta.url),'utf8');
sql.exec(migration);sql.exec(migration);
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
    try{
      const r=[];
      for(const s of stmts){
        if(fail&&s.q.startsWith('INSERT'))throw Error('injected D1 write failure');
        r.push(/^SELECT/.test(s.q)?await s.all():await s.run());
      }
      sql.exec('COMMIT');return r;
    }catch(e){sql.exec('ROLLBACK');throw e}
  }
};
const uuid=n=>'11111111-1111-1111-1111-'+String(n).padStart(12,'0');
const a=uuid(1001),b=uuid(1002),u=uuid(2001),u2=uuid(2002);
const mk=(target_id,user_id,reaction)=>({target_id,user_id,reaction,created_at:'2026-11-01T00:00:00Z'});
const rows={
  chapter:[...Array.from({length:301},(_,i)=>mk(a,uuid(i+1),'support')),mk(a,u,'love'),mk(b,u,'happy')],
  favorite:[mk(a,u,'love'),mk(a,u2,'love'),mk(b,u,'love')]
};
let frozen={},complete={},calls=0;
globalThis.mockCloudflareEnv={CRESCENT_DB:binding,SUPABASE_URL:'https://mock.invalid',SUPABASE_SERVICE_ROLE_KEY:'test-secret'};
registerHooks({resolve(s,c,n){
  if(s==='cloudflare:workers')return {url:'data:text/javascript,export%20const%20env%3DglobalThis.mockCloudflareEnv',shortCircuit:true};
  return n(s,c)
}});
globalThis.fetch=async(url,options)=>{
  calls++;
  assert.equal(options.headers.Authorization,'Bearer test-secret');
  const p=JSON.parse(options.body),kind=p.p_kind,id=p.p_migration_id;
  if(url.endsWith('/cm_reaction_check_v1347'))return Response.json({phase:frozen[kind]?'frozen':'off'});
  if(url.endsWith('/cm_reaction_freeze_v1347')){
    if(frozen[kind]&&frozen[kind]!==id)throw Error('different migration');
    frozen[kind]=id;
    return Response.json({expected:rows[kind].length});
  }
  assert.equal(frozen[kind],id);
  if(url.endsWith('/cm_reaction_export_v1347'))return Response.json({expected:rows[kind].length,rows:rows[kind].slice(p.p_offset,p.p_offset+300)});
  if(url.endsWith('/cm_reaction_cancel_v1347')){delete frozen[kind];return new Response(null,{status:204})}
  if(url.endsWith('/cm_reaction_complete_v1347')){complete[kind]=true;return new Response(null,{status:204})}
  throw Error('unexpected RPC');
};
const d=await import('../src/lib/d1Reactions.ts');
test('migration defaults off, resumes after failed batch and verifies all pages before activating',async()=>{
  assert.equal((await d.reactionState('chapter')).phase,'off');
  assert.equal((await d.reactionState('favorite')).phase,'off');
  await assert.rejects(d.toggleD1Reaction('chapter',a,u,'support'));
  fail=true;
  await assert.rejects(d.advanceReactionMigration('chapter'));
  assert.equal((await d.reactionState('chapter')).copied,0);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM cm_reactions").get().n,0);
  fail=false;
  let st=await d.advanceReactionMigration('chapter');
  assert.equal(st.phase,'copying');assert.equal(st.copied,300);
  st=await d.advanceReactionMigration('chapter');
  assert.equal(st.phase,'active');assert.equal(st.copied,303);assert.equal(complete.chapter,true);
  assert.equal((await d.reactionState('favorite')).phase,'off');
  assert.deepEqual(await d.readD1Reactions('chapter',a,u),{counts:{love:1,support:301},mine:['love']});
  assert.deepEqual(await d.readD1Reactions('chapter',a,null),{counts:{love:1,support:301},mine:[]});
  assert.deepEqual(await d.readD1Reactions('chapter',b,u),{counts:{happy:1},mine:['happy']});
});
test('toggle independently, cancel and reselect, no Supabase call after activation',async()=>{
  const n=calls;
  assert.deepEqual(await d.toggleD1Reaction('chapter',a,u,'support'),{counts:{love:1,support:302},mine:['love','support']});
  assert.deepEqual(await d.toggleD1Reaction('chapter',a,u,'love'),{counts:{support:302},mine:['support']});
  assert.deepEqual(await d.toggleD1Reaction('chapter',a,u,'support'),{counts:{support:301},mine:[]});
  assert.deepEqual(await d.toggleD1Reaction('chapter',a,u,'love'),{counts:{love:1,support:301},mine:['love']});
  assert.equal(calls,n);
  await assert.rejects(d.toggleD1Reaction('chapter',a,u,'bad'));
});
test('favorite counts, my list, ranking, removal to zero and repeat activation safe',async()=>{
  fail=true;
  await assert.rejects(d.advanceReactionMigration('favorite'));
  fail=false;
  assert.equal((await d.cancelReactionMigration('favorite')).phase,'off');
  await d.advanceReactionMigration('favorite');
  await assert.rejects(d.cancelReactionMigration('favorite'));
  assert.deepEqual(await d.d1FavoriteCounts(),new Map([[a,2],[b,1]]));
  assert.equal((await d.d1FavoriteList(u)).length,2);
  await d.toggleD1Reaction('favorite',b,u,'love');
  assert.deepEqual(await d.d1FavoriteCounts(),new Map([[a,2]]));
  assert.equal((await d.d1FavoriteList(u)).length,1);
  await d.advanceReactionMigration('favorite');
  assert.deepEqual(await d.d1FavoriteCounts(),new Map([[a,2]]));
  sql.exec(migration);
  assert.equal((await d.reactionState('favorite')).phase,'active');
});
