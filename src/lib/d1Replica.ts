import { env } from 'cloudflare:workers';

export const D1_GROUPS=['series','chapters','authors','genres','tags','pages'] as const;
export type D1Group=typeof D1_GROUPS[number];
type Statement={bind(...values:any[]):Statement;first<T=any>():Promise<T|null>;all<T=any>():Promise<{results:T[];success:boolean}>;run():Promise<{success:boolean;meta?:{changes?:number}}>};
type Database={prepare(sql:string):Statement;batch(stmts:Statement[]):Promise<any[]>};
const binding=():Database|undefined=>env.CRESCENT_DB;
export const d1Bound=()=>Boolean(binding());
// Bounded fallback freshness; pages never authorize access on their own.
export const TTL:Record<D1Group,number>={series:3600,chapters:1800,authors:21600,genres:21600,tags:21600,pages:86400};
const EMPTY_KEY='all';
const busySQL='NOT EXISTS (SELECT 1 FROM cm_replica_writers w WHERE w.group_name=s.group_name)';
const stmt=(db:Database,sql:string,...params:any[])=>db.prepare(sql).bind(...params);
type State={group_name:D1Group;enabled:number;epoch:number;verified_at:number|null;busy:number};
async function state(db:Database,group:D1Group):Promise<State|null>{
  return stmt(db,'SELECT s.*, CASE WHEN '+busySQL+' THEN 0 ELSE 1 END AS busy FROM cm_replica_state s WHERE s.group_name=?',group).first<State>();
}
export async function d1Status(){
  const db=binding();
  if(!db)return {bound:false,schema:false,groups:[] as any[]};
  try{
    const r=await db.prepare(`SELECT s.*, CASE WHEN ${busySQL} THEN 0 ELSE 1 END AS busy,
      (SELECT COUNT(*) FROM cm_replica_manifest m WHERE m.group_name=s.group_name AND m.epoch=s.epoch AND m.expires_at>?) AS datasets,
      (SELECT COALESCE(SUM(row_count),0) FROM cm_replica_manifest m WHERE m.group_name=s.group_name AND m.epoch=s.epoch AND m.expires_at>?) AS rows_count
      FROM cm_replica_state s ORDER BY s.group_name`).bind(Date.now(),Date.now()).all();
    return {bound:true,schema:r.results.length===D1_GROUPS.length,groups:r.results};
  }catch{return {bound:true,schema:false,groups:[] as any[]}}
}
// Identify only catalog-affecting writes. All private/account mutations stay untouched.
export function affectedD1Groups(path:string):D1Group[]{
  const table=path.split('?')[0];
  if(table==='series')return ['series','chapters','pages'];
  if(table==='chapters')return ['chapters','pages'];
  if(table==='chapter_pages'||table==='series_passwords'||/^rpc\/admin_(set|clear)_series_password$/.test(table))return ['pages'];
  if(table==='authors'||/^rpc\/admin_(save|delete)_author$/.test(table))return ['authors','series'];
  if(table==='genres'||/^rpc\/admin_(save|delete)_genre$/.test(table))return ['genres','series'];
  if(table==='tags'||/^rpc\/admin_(save|delete)_tag$/.test(table))return ['tags','series'];
  return [];
}
// Fence every relevant source mutation BEFORE calling Supabase. If D1 is configured but
// unavailable, fail before the write rather than leave a possibly stale enabled replica.
export async function beginD1Write(path:string){
  const db=binding();const groups=affectedD1Groups(path);
  if(!db||!groups.length)return null;
  const id=crypto.randomUUID();
  try{
    const statements:Statement[]=[];
    for(const group of groups){
      statements.push(stmt(db,'INSERT INTO cm_replica_writers(group_name,writer_id,created_at) VALUES(?,?,?)',group,id,Date.now()));
      statements.push(stmt(db,'UPDATE cm_replica_state SET epoch=epoch+1 WHERE group_name=?',group));
    }
    await db.batch(statements);
    return {id,groups};
  }catch{throw Error('D1 chưa sẵn sàng để đồng bộ thay đổi. Kiểm tra schema/binding D1 trước khi chỉnh dữ liệu truyện.')}
}
export async function finishD1Write(lock:{id:string;groups:D1Group[]}|null){
  const db=binding();if(!db||!lock)return;
  try{await db.batch(lock.groups.flatMap(group=>[
    stmt(db,'UPDATE cm_replica_state SET epoch=epoch+1 WHERE group_name=?',group),
    stmt(db,'DELETE FROM cm_replica_writers WHERE group_name=? AND writer_id=?',group,lock.id)
  ]))}catch{/* Writer remains: affected group stays on Supabase until operator recovery. */}
}
type Manifest={epoch:number;row_count:number;expires_at:number;saved_at:number};
async function getManifest(db:Database,group:D1Group,key:string){
  return stmt(db,`SELECT m.epoch,m.row_count,m.expires_at,m.saved_at FROM cm_replica_manifest m
    JOIN cm_replica_state s ON s.group_name=m.group_name AND s.epoch=m.epoch
    WHERE m.group_name=? AND m.cache_key=? AND s.enabled=1 AND m.expires_at>? AND ${busySQL}`,
    group,key,Date.now()).first<Manifest>();
}
type Item={id:string|number;series_id?:string;chapter_id?:string;[k:string]:any};
function encodeRows(rows:Item[]){
  const seen=new Set<string>();
  return rows.map((row,i)=>{
    const id=String(row.id??'');
    if(!id||seen.has(id))throw Error('ID trống hoặc trùng khi đồng bộ.');
    seen.add(id);
    const json=JSON.stringify(row);
    if(new TextEncoder().encode(json).byteLength>1_900_000)throw Error('Một dòng vượt giới hạn D1.');
    return {id,ordinal:i,parent:row.series_id??row.chapter_id??null,json};
  });
}
// Refresh lease uses the existing writer table under a separate namespace. It is
// never an admin/source write fence. A crashed refresher expires automatically.
const LEASE_MS=120_000;
type Lease={name:string;token:number};
const leaseClock=()=>Date.now()*1024;
async function claimRefresh(db:Database,group:D1Group,key:string):Promise<Lease|null>{
  const name='@refresh:'+group+':'+key;
  const token=leaseClock()+crypto.getRandomValues(new Uint16Array(1))[0]%1024;
  const r=await stmt(db,`INSERT INTO cm_replica_writers(group_name,writer_id,created_at)
    VALUES(?,'lease',?) ON CONFLICT(group_name,writer_id) DO UPDATE SET created_at=excluded.created_at
    WHERE cm_replica_writers.created_at<?`,name,token,leaseClock()-LEASE_MS*1024).run();
  return r.meta?.changes===1?{name,token}:null;
}
async function releaseRefresh(db:Database,lease:Lease){
  try{await stmt(db,"DELETE FROM cm_replica_writers WHERE group_name=? AND writer_id='lease' AND created_at=?",lease.name,lease.token).run()}catch{/* expires automatically */}
}
// Compute a diff, then publish the manifest and all changed/deleted rows in one
// atomic batch. Existing epochs stay indexed; an actual admin edit fences the
// old epoch, so its surviving rows need to be retagged on the next refresh.
async function storeRows(db:Database,group:D1Group,key:string,epoch:number,rows:Item[],allowDisabled=false,expiresAt=Date.now()+TTL[group]*1000,lease?:Lease){
  const data=encodeRows(rows);
  if(data.reduce((n,r)=>n+new TextEncoder().encode(r.json).byteLength,0)>16*1024*1024)throw Error("Dữ liệu quá lớn cho một lượt đồng bộ.");
  const existing=await stmt(db,'SELECT row_id,epoch,ordinal,parent_id,json FROM cm_replica_rows WHERE group_name=? AND cache_key=?',group,key).all<{row_id:string;epoch:number;ordinal:number;parent_id:string|null;json:string}>();
  const old=new Map(existing.results.map(r=>[r.row_id,r]));
  const changed=data.filter(r=>{
    const prev=old.get(r.id);
    old.delete(r.id);
    return !prev||prev.epoch!==epoch||prev.ordinal!==r.ordinal||prev.parent_id!==r.parent||prev.json!==r.json;
  });
  const removed=[...old.keys()];
  const guard=`EXISTS(SELECT 1 FROM cm_replica_state s WHERE s.group_name=? AND s.epoch=? ${allowDisabled?'':'AND s.enabled=1'} AND ${busySQL})${lease?" AND EXISTS(SELECT 1 FROM cm_replica_writers WHERE group_name=? AND writer_id='lease' AND created_at=? AND created_at>?)":''}`;
  const can=[group,epoch,...(lease?[lease.name,lease.token,leaseClock()-LEASE_MS*1024]:[])];
  const writes:Statement[]=[];
  for(let i=0;i<removed.length;i+=80){
    const part=removed.slice(i,i+80);
    writes.push(stmt(db,`DELETE FROM cm_replica_rows WHERE group_name=? AND cache_key=? AND row_id IN (${part.map(()=>'?').join(',')}) AND ${guard}`,group,key,...part,...can));
  }
  for(let i=0;i<changed.length;i+=12){
    const part=changed.slice(i,i+12);
    const values=part.flatMap(r=>[group,key,epoch,r.id,r.ordinal,r.parent,r.json]);
    const select=part.map(()=>'(?,?,?,?,?,?,?)').join(',');
    writes.push(stmt(db,`INSERT INTO cm_replica_rows(group_name,cache_key,epoch,row_id,ordinal,parent_id,json) SELECT * FROM (VALUES ${select}) WHERE ${guard}
      ON CONFLICT(group_name,cache_key,row_id) DO UPDATE SET epoch=excluded.epoch,ordinal=excluded.ordinal,parent_id=excluded.parent_id,json=excluded.json`,...values,...can));
  }
  writes.push(stmt(db,`INSERT INTO cm_replica_manifest(group_name,cache_key,epoch,row_count,expires_at,saved_at)
    SELECT ?,?,?,?,?,? WHERE ${guard}
    ON CONFLICT(group_name,cache_key) DO UPDATE SET epoch=excluded.epoch,row_count=excluded.row_count,expires_at=excluded.expires_at,saved_at=excluded.saved_at`,group,key,epoch,data.length,expiresAt,Date.now(),...can));
  if(writes.length>800)throw Error('Danh mục quá lớn cho một lượt đồng bộ; vẫn dùng Supabase.');
  const result=await db.batch(writes);
  return result.at(-1)?.meta?.changes===1;
}
async function readRows<T>(db:Database,group:D1Group,key:string,parent?:string):Promise<T[]|null>{
  const manifest=await getManifest(db,group,key);
  if(!manifest)return null;
  const rows=await stmt(db,`SELECT r.json FROM cm_replica_rows r
    JOIN cm_replica_manifest m ON m.group_name=r.group_name AND m.cache_key=r.cache_key AND m.epoch=r.epoch
    JOIN cm_replica_state s ON s.group_name=r.group_name AND s.epoch=r.epoch
    WHERE r.group_name=? AND r.cache_key=? AND r.epoch=? AND s.enabled=1 AND m.expires_at>? AND ${busySQL}
    ${parent===undefined?'':'AND r.parent_id=?'} ORDER BY r.ordinal`,group,key,manifest.epoch,Date.now(),...(parent===undefined?[]:[parent])).all<{json:string}>();
  // Verify state after read for empty subsets / concurrent invalidation.
  const after=await getManifest(db,group,key);
  if(!after||after.epoch!==manifest.epoch||after.row_count!==manifest.row_count||after.saved_at!==manifest.saved_at)return null;
  if(parent===undefined&&rows.results.length!==manifest.row_count)return null;
  return rows.results.map(r=>JSON.parse(r.json) as T);
}
// Only explicitly allowlisted callers pass public projections. Anonymous Supabase fetch
// fills on miss; a failure never persists a fake empty data set.
export async function d1Read<T extends Item>(group:D1Group,load:()=>Promise<T[]>,options:{key?:string;parent?:string;fallback?:()=>Promise<T[]>;expiry?:()=>Promise<number>}={}):Promise<T[]>{
  const db=binding(),key=options.key??EMPTY_KEY;
  const fallback=options.fallback??load;
  if(!db)return fallback();
  let lease:Lease|null=null;
  try{
    const hit=await readRows<T>(db,group,key,options.parent);
    if(hit!==null)return hit;
    const s=await state(db,group);
    if(!s?.enabled||s.busy)return fallback();
    lease=await claimRefresh(db,group,key);
    if(!lease){
      // Another request is refreshing; never duplicate its write or wait on
      // a cross-request I/O promise. The existing source fallback stays live.
      const ready=await readRows<T>(db,group,key,options.parent);
      return ready!==null?ready:fallback();
    }
    const ready=await readRows<T>(db,group,key,options.parent);
    if(ready!==null)return ready;
    const current=await state(db,group);
    if(!current?.enabled||current.busy)return fallback();
    // Without a trustworthy schedule, preserve the original 60-second chapter TTL.
    const expiresAt=options.expiry?await options.expiry():Date.now()+(group==='chapters'?60:TTL[group])*1000;
    const data=await load();
    try{if(!await storeRows(db,group,key,current.epoch,data,false,expiresAt,lease))return fallback()}catch{/* Original data still works */}
    return options.parent===undefined?data:data.filter(r=>String(r.series_id??r.chapter_id??'')===options.parent);
  }catch{return fallback()}
  finally{if(lease)await releaseRefresh(db,lease)}
}
// A grant is only minted after live chapter authorization and source mapping
// verification. Both the state epoch and exact manifest revision are signed.
export type ReaderPageGrant={epoch:number;savedAt:number};
export async function getReaderPageEpoch():Promise<number|null>{
  const db=binding();if(!db)return null;
  try{
    const s=await state(db,'pages');
    return s?.enabled&&!s.busy&&Number.isSafeInteger(s.epoch)&&s.epoch>=0?s.epoch:null;
  }catch{return null}
}
export async function getD1ReaderSnapshot<T extends Item>(chapterId:string,epoch:number):Promise<{pages:T[];grant:ReaderPageGrant}|null>{
  const db=binding();if(!db)return null;
  try{
    // One consistent SELECT, including a manifest with zero pages.
    const result=await stmt(db,`SELECT m.epoch,m.saved_at,m.row_count,r.json
      FROM cm_replica_manifest m
      JOIN cm_replica_state s ON s.group_name=m.group_name AND s.epoch=m.epoch
      LEFT JOIN cm_replica_rows r ON r.group_name=m.group_name AND r.cache_key=m.cache_key AND r.epoch=m.epoch
      WHERE m.group_name='pages' AND m.cache_key=? AND m.epoch=?
      AND s.enabled=1 AND m.expires_at>? AND ${busySQL} ORDER BY r.ordinal`,
      chapterId,epoch,Date.now()).all<{epoch:number;saved_at:number;row_count:number;json:string|null}>();
    const manifest=result.results[0];
    if(!manifest||!result.success||!Number.isSafeInteger(manifest.saved_at))return null;
    const pages=result.results.filter(r=>r.json!==null).map(r=>JSON.parse(r.json!) as T);
    if(pages.length!==manifest.row_count||pages.some(p=>String(p.chapter_id)!==chapterId))return null;
    return {pages,grant:{epoch,savedAt:manifest.saved_at}};
  }catch{return null}
}
// Revoke only the mismatching snapshot. Never overwrite newer data or another
// chapter. The normal lazy refresh will refill the expired manifest on next read.
export async function revokeReaderSnapshot(chapterId:string,grant:ReaderPageGrant){
  const db=binding();if(!db)return;
  try{
    await stmt(db,`UPDATE cm_replica_manifest SET expires_at=0
      WHERE group_name='pages' AND cache_key=? AND epoch=? AND saved_at=? AND expires_at>0`,
      chapterId,grant.epoch,grant.savedAt).run();
  }catch{/* Route does not mint a grant for this snapshot. */}
}
// One indexed query per image, no writes. Always check current enabled state,
// writer fence, expiry and the signed manifest revision in the SAME query.
export async function findD1GrantedPage(chapterId:string,pageId:string,grant:ReaderPageGrant):Promise<string|null>{
  const db=binding();if(!db)return null;
  try{
    const row=await stmt(db,`SELECT r.json FROM cm_replica_rows r
      JOIN cm_replica_manifest m ON m.group_name=r.group_name AND m.cache_key=r.cache_key AND m.epoch=r.epoch
      JOIN cm_replica_state s ON s.group_name=r.group_name AND s.epoch=r.epoch
      WHERE r.group_name='pages' AND r.cache_key=? AND r.row_id=? AND r.epoch=?
      AND m.saved_at=? AND s.enabled=1 AND m.expires_at>? AND ${busySQL}`,
      chapterId,pageId,grant.epoch,grant.savedAt,Date.now()).first<{json:string}>();
    const p=row&&JSON.parse(row.json);
    return p&&String(p.chapter_id)===chapterId&&String(p.id)===pageId&&typeof p.object_key==='string'&&p.object_key?p.object_key:null;
  }catch{return null}
}
// Old helper retained for tests and non-authorizing mapping lookups.
export async function findD1Page(chapterId:string,pageId:string):Promise<string|null>{
  const db=binding();if(!db)return null;
  try{
    const manifest=await getManifest(db,'pages',chapterId);
    return manifest?findD1GrantedPage(chapterId,pageId,{epoch:manifest.epoch,savedAt:manifest.saved_at}):null;
  }catch{return null}
}
// Positive lookup only: public catalog metadata, never an access grant.
export async function findD1ChapterSeries(chapterId:string):Promise<string|null>{
  const db=binding();if(!db)return null;
  try{
    const row=await stmt(db,`SELECT r.parent_id AS series_id FROM cm_replica_rows r
      JOIN cm_replica_manifest m ON m.group_name=r.group_name AND m.cache_key=r.cache_key AND m.epoch=r.epoch
      JOIN cm_replica_state s ON s.group_name=r.group_name AND s.epoch=r.epoch
      WHERE r.group_name='chapters' AND r.cache_key='all' AND r.row_id=? AND s.enabled=1 AND m.expires_at>? AND ${busySQL}`,chapterId,Date.now()).first<{series_id:string}>();
    return row?.series_id||null;
  }catch{return null}
}
// Verify a whole dataset byte-for-byte before enabling its group. The source is never
// written. Concurrent edits bump the epoch; activation then fails safely.
export async function enableD1Group(group:D1Group,load:()=>Promise<Item[]>,expiry?:()=>Promise<number>){
  const db=binding();if(!db)throw Error('Thiếu binding CRESCENT_DB.');
  let s=await state(db,group);
  if(!s||s.busy)throw Error('Chưa có schema hoặc đang có thay đổi nguồn. Thử lại sau.');
  if(s.enabled)throw Error('Nhóm đang bật. Hãy tắt trước khi đồng bộ lại.');
  const claim=await stmt(db,`UPDATE cm_replica_state AS s SET epoch=epoch+1 WHERE group_name=? AND epoch=? AND enabled=0 AND ${busySQL}`,group,s.epoch).run();
  if(claim.meta?.changes!==1)throw Error('Đang có lần đồng bộ khác. Thử lại.');
  s={...s,epoch:s.epoch+1};
  if(group==='pages'){
    // Per-chapter migration avoids a huge all-pages transfer; actual rows are copied
    // on first authorized chapter access. No global source-page scan required.
    const r=await stmt(db,`UPDATE cm_replica_state AS s SET enabled=1,verified_at=? WHERE group_name=? AND epoch=? AND ${busySQL}`,Date.now(),group,s.epoch).run();
    if(r.meta?.changes!==1)throw Error('Dữ liệu nguồn vừa thay đổi. Thử lại.');
    return {count:0,lazy:true};
  }
  const expiresAt=expiry?await expiry():Date.now()+(group==='chapters'?60:TTL[group])*1000;
  const data=await load();
  if(!await storeRows(db,group,EMPTY_KEY,s.epoch,data,true,expiresAt))throw Error('Dữ liệu nguồn vừa thay đổi. Thử lại.');
  const rows=await stmt(db,'SELECT json FROM cm_replica_rows WHERE group_name=? AND cache_key=? AND epoch=? ORDER BY ordinal',group,EMPTY_KEY,s.epoch).all<{json:string}>();
  if(rows.results.length!==data.length||rows.results.some((r,i)=>r.json!==JSON.stringify(data[i])))throw Error('Đối chiếu D1 chưa khớp; chưa bật đọc.');
  const r=await stmt(db,`UPDATE cm_replica_state AS s SET enabled=1,verified_at=? WHERE group_name=? AND epoch=? AND ${busySQL}`,Date.now(),group,s.epoch).run();
  if(r.meta?.changes!==1)throw Error('Dữ liệu nguồn vừa thay đổi. Thử lại.');
  return {count:data.length,lazy:false};
}
export async function disableD1Group(group:D1Group){
  const db=binding();if(!db)throw Error('Thiếu binding CRESCENT_DB.');
  await stmt(db,'UPDATE cm_replica_state SET enabled=0,epoch=epoch+1 WHERE group_name=?',group).run();
}
// Stale writer is intentionally not auto-cleared (may mean a source write had an uncertain outcome).
// Operator must stop other edits; reset only disables and clears old fences, never source data.
export async function resetD1Group(group:D1Group){
  const db=binding();if(!db)throw Error('Thiếu binding CRESCENT_DB.');
  await db.batch([
    stmt(db,'UPDATE cm_replica_state SET enabled=0,epoch=epoch+1 WHERE group_name=?',group),
    stmt(db,'DELETE FROM cm_replica_writers WHERE group_name=? AND created_at<?',group,Date.now()-10*60_000)
  ]);
}
