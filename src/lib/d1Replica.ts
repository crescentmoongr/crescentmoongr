import { env } from 'cloudflare:workers';

export const D1_GROUPS=['series','chapters','authors','genres','tags','pages'] as const;
export type D1Group=typeof D1_GROUPS[number];
type Statement={bind(...values:any[]):Statement;first<T=any>():Promise<T|null>;all<T=any>():Promise<{results:T[];success:boolean}>;run():Promise<{success:boolean;meta?:{changes?:number}}>};
type Database={prepare(sql:string):Statement;batch(stmts:Statement[]):Promise<any[]>};
const binding=():Database|undefined=>env.CRESCENT_DB;
export const d1Bound=()=>Boolean(binding());
// Bounded fallback freshness; pages never authorize access on their own.
export const TTL:Record<D1Group,number>={series:900,chapters:60,authors:1800,genres:1800,tags:1800,pages:1800};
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
  if(table==='chapter_pages')return ['pages'];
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
type Manifest={epoch:number;row_count:number;expires_at:number};
async function getManifest(db:Database,group:D1Group,key:string){
  return stmt(db,`SELECT m.epoch,m.row_count,m.expires_at FROM cm_replica_manifest m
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
// One D1 batch: replace complete dataset and publish manifest atomically.
// Guarded by epoch and absence of source writers. No partial snapshot becomes visible.
async function storeRows(db:Database,group:D1Group,key:string,epoch:number,rows:Item[],allowDisabled=false,ttl=TTL[group]){
  const data=encodeRows(rows);
  if(data.reduce((n,r)=>n+new TextEncoder().encode(r.json).byteLength,0)>16*1024*1024)throw Error("Dữ liệu quá lớn cho một lượt đồng bộ.");
  const guard=`EXISTS(SELECT 1 FROM cm_replica_state s WHERE s.group_name=? AND s.epoch=? ${allowDisabled?'':'AND s.enabled=1'} AND ${busySQL})`;
  const can=[group,epoch];
  const writes:Statement[]=[
    stmt(db,`DELETE FROM cm_replica_rows WHERE group_name=? AND cache_key=? AND ${guard}`,group,key,...can),
    stmt(db,`DELETE FROM cm_replica_manifest WHERE group_name=? AND cache_key=? AND ${guard}`,group,key,...can)
  ];
  // Group small INSERTs: 7 bound parameters per row; 12 rows < D1 limit of 100.
  for(let i=0;i<data.length;i+=12){
    const part=data.slice(i,i+12);
    const values=part.flatMap(r=>[group,key,epoch,r.id,r.ordinal,r.parent,r.json]);
    const select=part.map(()=>'(?,?,?,?,?,?,?)').join(',');
    writes.push(stmt(db,`INSERT INTO cm_replica_rows(group_name,cache_key,epoch,row_id,ordinal,parent_id,json) SELECT * FROM (VALUES ${select}) WHERE ${guard}`,...values,...can));
  }
  writes.push(stmt(db,`INSERT INTO cm_replica_manifest(group_name,cache_key,epoch,row_count,expires_at,saved_at)
    SELECT ?,?,?,?,?,? WHERE ${guard}`,group,key,epoch,data.length,Date.now()+ttl*1000,Date.now(),...can));
  // One batch is transactional. Cap extremely large dataset writes; fall back rather than exceed Worker limits.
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
  if(!after||after.epoch!==manifest.epoch||after.row_count!==manifest.row_count)return null;
  if(parent===undefined&&rows.results.length!==manifest.row_count)return null;
  return rows.results.map(r=>JSON.parse(r.json) as T);
}
// Only explicitly allowlisted callers pass public projections. Anonymous Supabase fetch
// fills on miss; a failure never persists a fake empty data set.
export async function d1Read<T extends Item>(group:D1Group,load:()=>Promise<T[]>,options:{key?:string;parent?:string;fallback?:()=>Promise<T[]>}={}):Promise<T[]>{
  const db=binding(),key=options.key??EMPTY_KEY;
  const fallback=options.fallback??load;
  if(!db)return fallback();
  let s:State|null;
  try{
    const hit=await readRows<T>(db,group,key,options.parent);
    if(hit!==null)return hit;
    s=await state(db,group);
    if(!s?.enabled||s.busy)return fallback();
  }catch{return fallback()}
  let data:T[];
  try{data=await load()}catch{return fallback()}
  try{await storeRows(db,group,key,s.epoch,data)}catch{/* Original data still works */}
  return options.parent===undefined?data:data.filter(r=>String(r.series_id??r.chapter_id??'')===options.parent);
}
// Read an existing page mapping only. Never fetch/serve a page from this without a live
// Supabase authorization and reference check in the image endpoint.
export async function findD1Page(chapterId:string,pageId:string):Promise<string|null>{
  const db=binding();if(!db)return null;
  try{
    const row=await stmt(db,`SELECT r.json FROM cm_replica_rows r
      JOIN cm_replica_manifest m ON m.group_name=r.group_name AND m.cache_key=r.cache_key AND m.epoch=r.epoch
      JOIN cm_replica_state s ON s.group_name=r.group_name AND s.epoch=r.epoch
      WHERE r.group_name='pages' AND r.cache_key=? AND r.row_id=? AND s.enabled=1 AND m.expires_at>? AND ${busySQL}`,chapterId,pageId,Date.now()).first<{json:string}>();
    const p=row&&JSON.parse(row.json);
    return p&&String(p.chapter_id)===chapterId&&String(p.id)===pageId&&typeof p.object_key==='string'?p.object_key:null;
  }catch{return null}
}
// Verify a whole dataset byte-for-byte before enabling its group. The source is never
// written. Concurrent edits bump the epoch; activation then fails safely.
export async function enableD1Group(group:D1Group,load:()=>Promise<Item[]>){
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
  const data=await load();
  if(!await storeRows(db,group,EMPTY_KEY,s.epoch,data,true))throw Error('Dữ liệu nguồn vừa thay đổi. Thử lại.');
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
