import {env} from 'cloudflare:workers';

type Phase='off'|'copying'|'active'|'aborting';
type State={phase:Phase;migration_id:string|null;copied:number;expected:number|null};
type Row={kind:string;k1:string;k2:string;n:number;updated_at:string};
const db=()=>env.CRESCENT_DB;
const stmt=(q:string,...a:any[])=>db().prepare(q).bind(...a);
const off:State={phase:'off',migration_id:null,copied:0,expected:null};
export async function viewState():Promise<State>{
  if(!db())return off;
  const s=await stmt('SELECT phase,migration_id,copied,expected FROM cm_view_state WHERE id=1').first() as State|null;
  if(!s)throw Error('D1 view schema missing');
  return s;
}
export async function viewStatus(){try{return db()?await viewState():null}catch{return null}}
async function rpc(name:string,body:unknown){
  const url=String(env.SUPABASE_URL||'').replace(/\/$/,'');
  const key=String(env.SUPABASE_SERVICE_ROLE_KEY||'');
  if(!url||!key)throw Error('Thiếu Supabase service role.');
  const r=await fetch(url+'/rest/v1/rpc/'+name,{method:'POST',headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!r.ok)throw Error('Supabase '+r.status+': '+(await r.text()).slice(0,300));
  return r.status===204?null:await r.json();
}
const changed=(r:any)=>r.meta?.changes===1;
export async function advanceViewMigration(){
  if(!db())throw Error('Thiếu D1.');
  let s=await viewState();
  if(s.phase==='active')return s;
  if(s.phase==='aborting')throw Error('Đang hủy chuyển.');
  if(s.phase==='off'){
    const id=crypto.randomUUID();
    const r=await stmt("UPDATE cm_view_state SET phase='copying',migration_id=?,copied=0,expected=NULL WHERE id=1 AND phase='off'",id).run();
    if(!changed(r))throw Error('Đang có lần chuyển khác.');
    s=await viewState();
  }
  const id=s.migration_id;
  const frozen=await rpc('cm_view_freeze_v1349',{p_id:id});
  const expected=Number(frozen.expected);
  if(!Number.isSafeInteger(expected)||expected<3)throw Error('Số dòng nguồn không hợp lệ.');
  if(s.expected!==null&&s.expected!==expected)throw Error('Số dòng nguồn đã thay đổi.');
  const page=await rpc('cm_view_export_v1349',{p_id:id,p_offset:s.copied});
  const rows:Row[]=page.rows;
  if(Number(page.expected)!==expected||!Array.isArray(rows)||rows.length!==Math.min(100,expected-s.copied))throw Error('Bản sao thiếu dòng.');
  for(const r of rows)if(!['chapter','monthly','site'].includes(r.kind)||!r.k1||typeof r.k2!=='string'||!Number.isSafeInteger(r.n)||r.n<0||typeof r.updated_at!=='string')throw Error('Dòng nguồn không hợp lệ.');
  const guard="EXISTS(SELECT 1 FROM cm_view_state WHERE id=1 AND phase='copying' AND migration_id=? AND copied=?)";
  const batch=rows.map(r=>stmt(`INSERT INTO cm_view_counts(kind,k1,k2,n,updated_at) SELECT ?,?,?,?,? WHERE ${guard}
    ON CONFLICT(kind,k1,k2) DO UPDATE SET n=excluded.n,updated_at=excluded.updated_at`,r.kind,r.k1,r.k2,r.n,r.updated_at,id,s.copied));
  if(batch.length)await db().batch(batch);
  // Verify every imported row, including value/timestamp, before advancing.
  const checks=rows.length?await db().batch(rows.map(r=>stmt('SELECT n,updated_at FROM cm_view_counts WHERE kind=? AND k1=? AND k2=?',r.kind,r.k1,r.k2))):[];
  if(rows.some((r,i)=>checks[i]?.results?.length!==1||checks[i].results[0].n!==r.n||checks[i].results[0].updated_at!==r.updated_at))throw Error('Đối chiếu không khớp.');
  const next=s.copied+rows.length;
  if(next===expected){
    const count=await stmt('SELECT COUNT(*) AS n FROM cm_view_counts').first();
    if(Number(count?.n)!==expected)throw Error('Tổng dòng D1 không khớp nguồn.');
  }
  const update=stmt(`UPDATE cm_view_state SET copied=?,expected=?,phase=? WHERE id=1 AND phase='copying' AND migration_id=? AND copied=?`,next,expected,next===expected?'active':'copying',id,s.copied);
  if(next===expected){
    // Activate the one-row footer counter in the same transaction as cutover.
    const seed=stmt(`INSERT INTO cm_site_counter(id,day,month,today,month_count,total)
      SELECT 1,substr(d.k1,3),substr(m.k1,3),d.n,m.n,t.n
      FROM cm_view_counts d,cm_view_counts m,cm_view_counts t
      WHERE d.kind='site' AND d.k1 LIKE 'd:%' AND m.kind='site' AND m.k1 LIKE 'm:%'
      AND t.kind='site' AND t.k1='total' AND substr(d.k1,3,7)=substr(m.k1,3)
      AND ${guard}`,id,s.copied);
    const activate=stmt(`UPDATE cm_view_state SET copied=?,expected=?,phase='active' WHERE id=1 AND phase='copying' AND migration_id=? AND copied=? AND EXISTS(SELECT 1 FROM cm_site_counter WHERE id=1)`,next,expected,id,s.copied);
    const [a,b]=await db().batch([seed,activate]);
    if(!changed(a)||!changed(b))throw Error('Chưa thể kích hoạt bộ đếm website; tải lại Admin.');
  }else if(!changed(await update.run()))throw Error('Trạng thái vừa thay đổi; tải lại Admin.');
  return viewState();
}
export async function cancelViewMigration(){
  const s=await viewState();
  if(s.phase!=='copying'&&s.phase!=='aborting')throw Error('Chỉ hủy trước khi kích hoạt.');
  if(s.phase==='copying'){
    const r=await stmt("UPDATE cm_view_state SET phase='aborting' WHERE id=1 AND phase='copying' AND migration_id=?",s.migration_id).run();
    if(!changed(r))throw Error('Trạng thái đã thay đổi.');
  }
  await rpc('cm_view_cancel_v1349',{p_id:s.migration_id});
  await db().batch([
    stmt("DELETE FROM cm_view_counts WHERE EXISTS(SELECT 1 FROM cm_view_state WHERE id=1 AND phase='aborting' AND migration_id=?)",s.migration_id),
    stmt("UPDATE cm_view_state SET phase='off',copied=0,expected=NULL,migration_id=NULL WHERE id=1 AND phase='aborting' AND migration_id=?",s.migration_id)
  ]);
}
export function vnDate(now=new Date()){
  const p=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
  return ['year','month','day'].map(k=>p.find(x=>x.type===k)?.value).join('-');
}
const increment=(kind:string,k1:string,k2:string,at:string)=>stmt(`INSERT INTO cm_view_counts(kind,k1,k2,n,updated_at)
  SELECT ?,?,?,1,? WHERE EXISTS(SELECT 1 FROM cm_view_state WHERE id=1 AND phase='active')
  ON CONFLICT(kind,k1,k2) DO UPDATE SET n=n+1,updated_at=excluded.updated_at`,kind,k1,k2,at);
export async function recordChapterView(chapterId:string,seriesId:string,now=new Date()){
  const at=now.toISOString();
  const r=await db().batch([increment('chapter',chapterId,'',at),increment('monthly',vnDate(now).slice(0,7)+'-01',seriesId,at)]);
  if(r.some((x:any)=>!changed(x)))throw Error('D1 views not active');
}
export async function siteViews(write:boolean,now=new Date()){
  const date=vnDate(now),month=date.slice(0,7);
  const read=stmt('SELECT day,month,today,month_count,total FROM cm_site_counter WHERE id=1');
  let row:any;
  if(write){
    const update=stmt(`UPDATE cm_site_counter SET
      today=CASE WHEN day<? THEN 1 WHEN day=? THEN today+1 ELSE today END,
      month_count=CASE WHEN month<? THEN 1 WHEN month=? THEN month_count+1 ELSE month_count END,
      day=max(day,?),month=max(month,?),total=total+1
      WHERE id=1 AND EXISTS(SELECT 1 FROM cm_view_state WHERE id=1 AND phase='active')`,date,date,month,month,date,month);
    const [a,b]=await db().batch([update,read]);
    if(!changed(a))throw Error('D1 views not active');
    row=b.results[0];
  }else row=await read.first();
  if(!row)throw Error('Site counter missing');
  return {today:row.day===date?row.today:0,month:row.month===month?row.month_count:0,total:row.total};

}
export async function d1ChapterStats(ids?:string[]){
  const out:{chapter_id:string;view_count:number;updated_at:string}[]=[];
  const select="SELECT k1 AS chapter_id,n AS view_count,updated_at FROM cm_view_counts WHERE kind='chapter'";
  if(!ids){return (await stmt(select).all()).results as typeof out}
  for(let i=0;i<ids.length;i+=80){const chunk=ids.slice(i,i+80);
    out.push(...(await stmt(select+' AND k1 IN ('+chunk.map(()=>'?').join(',')+')',...chunk).all()).results);
  }
  return out;
}
export async function d1MonthlyStats(month:string){
  return (await stmt("SELECT k2 AS series_id,n AS view_count FROM cm_view_counts WHERE kind='monthly' AND k1=?",month).all()).results as {series_id:string;view_count:number}[];
}
