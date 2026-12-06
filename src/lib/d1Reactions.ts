import {env} from 'cloudflare:workers';
export type ReactionKind='chapter'|'favorite';
export const chapterKeys=['support','happy','love','surprised','angry','sad'] as const;
export const isUuid=(v:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
type State={kind:ReactionKind;phase:'off'|'copying'|'aborting'|'active';copied:number;expected:number|null;migration_id:string|null};
type Entry={target_id:string;user_id:string;reaction:string;created_at:string};
const db=()=>env.CRESCENT_DB;
const q=(sql:string,...args:any[])=>db().prepare(sql).bind(...args);
export async function reactionState(kind:ReactionKind):Promise<State>{
  if(!db())return {kind,phase:'off',copied:0,expected:null,migration_id:null};
  // Missing migration/schema is a configuration error, never silently fall back
  // after a cutover. Apply 0002 before deployment.
  const s=await q('SELECT * FROM cm_reaction_state WHERE kind=?',kind).first();
  if(!s)throw Error('Chưa chạy SQL D1 v13.47.');
  return s as State;
}
export async function reactionStatuses(){
  if(!db())return null;
  try{return await Promise.all([reactionState('chapter'),reactionState('favorite')]);}catch{return null}
}
async function serviceRpc(name:string,body:unknown){
  const url=String(env.SUPABASE_URL||'').replace(/\/$/,'');
  const key=String(env.SUPABASE_SERVICE_ROLE_KEY||'');
  if(!url||!key)throw Error('Thiếu cấu hình service role Supabase.');
  const res=await fetch(url+'/rest/v1/rpc/'+name,{method:'POST',headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!res.ok)throw Error('Supabase RPC '+name+' lỗi '+res.status+': '+(await res.text()).slice(0,400));
  const text=await res.text();return text?JSON.parse(text):null;
}
const PAGE=300;
function normalize(row:any,kind:ReactionKind):Entry{
  if(!isUuid(row?.target_id||'')||!isUuid(row?.user_id||'')||
    !(kind==='chapter'?(chapterKeys as readonly string[]).includes(row.reaction):row.reaction==='love'))throw Error('Dòng cảm xúc nguồn không hợp lệ.');
  const date=row.created_at==null?'':new Date(row.created_at).toISOString();
  return {target_id:row.target_id.toLowerCase(),user_id:row.user_id.toLowerCase(),reaction:row.reaction,created_at:date};
}
const entryKey=(r:Entry)=>r.target_id+'|'+r.user_id+'|'+r.reaction;
const same=(a:Entry,b:Entry)=>entryKey(a)===entryKey(b)&&a.created_at===b.created_at;
const changes=(r:any)=>Number(r?.meta?.changes||0);
export async function advanceReactionMigration(kind:ReactionKind){
  if(!db())throw Error('Chưa gắn CRESCENT_DB.');
  let s=await reactionState(kind);
  if(s.phase==='aborting')throw Error('Đang hủy chuyển; hãy bấm hủy lần nữa để hoàn tất.');
  if(s.phase==='off'){
    const source=await serviceRpc('cm_reaction_check_v1347',{p_kind:kind});
    if(source?.phase!=='off')throw Error('Nguồn Supabase không ở trạng thái ban đầu; kiểm tra đúng binding D1.');
    const id=crypto.randomUUID();
    await q("UPDATE cm_reaction_state SET phase='copying',migration_id=?,copied=0,expected=NULL WHERE kind=? AND phase='off'",id,kind).run();
    s=await reactionState(kind);
  }
  if(s.phase==='aborting'||!s.migration_id)throw Error('Đang hủy chuyển hoặc trạng thái không hợp lệ.');
  const args={p_kind:kind,p_migration_id:s.migration_id};
  if(s.phase==='active'){
    await serviceRpc('cm_reaction_complete_v1347',args);
    return s;
  }
  const frozen=await serviceRpc('cm_reaction_freeze_v1347',args);
  const expected=Number(frozen?.expected);
  if(frozen?.expected==null||!Number.isSafeInteger(expected)||expected<0||(s.expected!==null&&s.expected!==expected))throw Error('Tổng dòng nguồn không hợp lệ hoặc thay đổi.');
  await q("UPDATE cm_reaction_state SET expected=? WHERE kind=? AND phase='copying' AND migration_id=? AND expected IS NULL",expected,kind,s.migration_id).run();
  // Re-read after freeze: another admin may have advanced the cursor.
  s=await reactionState(kind);
  if(s.phase!=='copying')return s;
  const offset=s.copied;
  const data=await serviceRpc('cm_reaction_export_v1347',{...args,p_offset:offset});
  if(Number(data?.expected)!==expected||!Array.isArray(data?.rows)||data.rows.length!==Math.min(PAGE,expected-offset))throw Error('Số dòng nguồn không khớp; chưa kích hoạt D1.');
  const rows:Entry[]=data.rows.map((r:any)=>normalize(r,kind));
  if(new Set(rows.map(entryKey)).size!==rows.length)throw Error('Dữ liệu nguồn có khóa trùng.');
  const guard="EXISTS(SELECT 1 FROM cm_reaction_state WHERE kind=? AND phase='copying' AND migration_id=? AND copied=?)";
  const tail=[kind,s.migration_id,offset];
  const stmts=[];
  for(let i=0;i<rows.length;i+=12){
    const group=rows.slice(i,i+12);
    stmts.push(q('INSERT OR IGNORE INTO cm_reactions(kind,target_id,user_id,reaction,created_at) SELECT * FROM (VALUES '+group.map(()=>'(?,?,?,?,?)').join(',')+') WHERE '+guard,
      ...group.flatMap(r=>[kind,r.target_id,r.user_id,r.reaction,r.created_at]),...tail));
  }
  if(stmts.length)await db().batch(stmts);
  const now=await reactionState(kind);
  if(now.phase!=='copying'||now.copied!==offset)return now;
  // Compare every imported key and its timestamp with the source page, not only counts.
  const result=await q('SELECT target_id,user_id,reaction,created_at FROM cm_reactions WHERE kind=? AND selected=1 ORDER BY target_id,user_id,reaction LIMIT ? OFFSET ?',kind,PAGE,offset).all();
  const actual=(result.results||[]) as Entry[];
  if(actual.length!==rows.length||actual.some((row,i)=>!same(row,rows[i])))throw Error('Đối chiếu dòng không khớp. D1 chưa kích hoạt.');
  const next=offset+rows.length;
  if(next===expected){
    const r=await q('SELECT COUNT(*) AS n FROM cm_reactions WHERE kind=? AND selected=1',kind).first();
    const total=await q('SELECT COALESCE(SUM(n),0) AS n FROM cm_reaction_totals WHERE kind=?',kind).first();
    if(Number(r?.n)!==expected||Number(total?.n)!==expected)throw Error('Tổng dòng hoặc tổng lượt D1 không khớp.');
    const active=await q("UPDATE cm_reaction_state SET phase='active',copied=? WHERE kind=? AND phase='copying' AND migration_id=? AND copied=? AND expected=?",next,kind,s.migration_id,offset,expected).run();
    if(changes(active))await serviceRpc('cm_reaction_complete_v1347',args);
  }else{
    await q("UPDATE cm_reaction_state SET copied=? WHERE kind=? AND phase='copying' AND migration_id=? AND copied=?",next,kind,s.migration_id,offset).run();
  }
  return reactionState(kind);
}
export async function cancelReactionMigration(kind:ReactionKind){
  if(!db())throw Error('Chưa gắn D1.');
  await q("UPDATE cm_reaction_state SET phase='aborting' WHERE kind=? AND phase='copying'",kind).run();
  const s=await reactionState(kind);
  if(s.phase==='off')return s;
  if(s.phase!=='aborting'||!s.migration_id)throw Error('Không thể hủy nhóm đã kích hoạt; dữ liệu mới đang ở D1.');
  await serviceRpc('cm_reaction_cancel_v1347',{p_kind:kind,p_migration_id:s.migration_id});
  const guard="EXISTS(SELECT 1 FROM cm_reaction_state WHERE kind=? AND phase='aborting' AND migration_id=?)";
  await db().batch([
    q('DELETE FROM cm_reactions WHERE kind=? AND '+guard,kind,kind,s.migration_id),
    q('DELETE FROM cm_reaction_totals WHERE kind=? AND '+guard,kind,kind,s.migration_id),
    q("UPDATE cm_reaction_state SET phase='off',copied=0,expected=NULL,migration_id=NULL WHERE kind=? AND phase='aborting' AND migration_id=?",kind,s.migration_id)
  ]);
  return reactionState(kind);
}
function countsFrom(rows:any[],mine:any[]){
  return {counts:Object.fromEntries(rows.filter(r=>r.n>0).map(r=>[r.reaction,Number(r.n)])),mine:mine.map(r=>r.reaction)};
}
const countsQuery=(kind:ReactionKind,id:string)=>q('SELECT reaction,n FROM cm_reaction_totals WHERE kind=? AND target_id=?',kind,id);
const mineQuery=(kind:ReactionKind,id:string,userId:string|null)=>q('SELECT reaction FROM cm_reactions WHERE kind=? AND target_id=? AND user_id=? AND selected=1',kind,id,userId||'');
export async function readD1Reactions(kind:ReactionKind,id:string,userId:string|null){
  if(!userId)return countsFrom((await countsQuery(kind,id).all()).results,[]);
  const [counts,mine]=await db().batch([countsQuery(kind,id),mineQuery(kind,id,userId)]);
  return countsFrom(counts.results,mine.results);
}
export async function toggleD1Reaction(kind:ReactionKind,id:string,userId:string,reaction:string){
  if(!isUuid(id)||!isUuid(userId)||!(kind==='chapter'?(chapterKeys as readonly string[]).includes(reaction):reaction==='love'))throw Error('Cảm xúc không hợp lệ.');
  id=id.toLowerCase();userId=userId.toLowerCase();
  const guard="EXISTS(SELECT 1 FROM cm_reaction_state WHERE kind=? AND phase='active')";
  // The toggle, cleanup and result are one D1 transaction. No retry/fallback to
  // Supabase on write failure, which would create conflicting sources.
  const [write,,counts,mine]=await db().batch([
    q('INSERT INTO cm_reactions(kind,target_id,user_id,reaction,created_at,selected) SELECT ?,?,?,?,?,1 WHERE '+guard+' ON CONFLICT(kind,target_id,user_id,reaction) DO UPDATE SET selected=1-cm_reactions.selected,created_at=excluded.created_at',kind,id,userId,reaction,new Date().toISOString(),kind),
    q('DELETE FROM cm_reactions WHERE kind=? AND target_id=? AND user_id=? AND reaction=? AND selected=0',kind,id,userId,reaction),
    countsQuery(kind,id),mineQuery(kind,id,userId)
  ]);
  if(!changes(write))throw Error('D1 chưa được bật.');
  return countsFrom(counts.results,mine.results);
}
export async function d1FavoriteList(userId:string){
  const r=await q("SELECT target_id AS series_id,NULLIF(created_at,'') AS created_at FROM cm_reactions WHERE kind='favorite' AND user_id=? AND selected=1 ORDER BY created_at DESC,target_id",userId).all();
  return r.results as {series_id:string;created_at:string|null}[];
}
export async function d1FavoriteCounts(){
  const r=await q("SELECT target_id,n FROM cm_reaction_totals WHERE kind='favorite' AND reaction='love' AND n>0").all();
  return new Map<string,number>(r.results.map((row:any)=>[row.target_id,Number(row.n)]));
}

// Normal Admin deletions: remove D1 interactions for deleted targets. Supabase
// remains the publication authority, so orphaned rows are never publicly read.
export async function removeD1ReactionTargets(kind:ReactionKind,ids:string[]){
  if(!ids.length||!db())return;
  if((await reactionState(kind)).phase!=='active')return;
  for(let i=0;i<ids.length;i+=40){
    const group=ids.slice(i,i+40);
    await db().batch(group.flatMap(id=>[
      q('DELETE FROM cm_reactions WHERE kind=? AND target_id=?',kind,id),
      q('DELETE FROM cm_reaction_totals WHERE kind=? AND target_id=?',kind,id)
    ]));
  }
}
