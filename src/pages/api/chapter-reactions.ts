import type {APIRoute} from 'astro';
import {getSession} from '../../lib/auth';
import {supabaseGet,supabaseRpc} from '../../lib/supabase';
import {isSeriesUnlocked} from '../../lib/readerSecurity';
import {chapterKeys,isUuid,reactionState,readD1Reactions,toggleD1Reaction} from '../../lib/d1Reactions';
export const prerender=false;
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}});
// Live publication and access check; never download content_html just to check an ID.
async function allowed(id:string,cookies:any,session:Awaited<ReturnType<typeof getSession>>){
  const now=encodeURIComponent(new Date().toISOString());
  const rows=await supabaseGet<{series_id:string;series:{id:string;access_type:string;is_published:boolean}}[]>(`chapters?select=series_id,series!inner(id,access_type,is_published)&id=eq.${id}&is_published=eq.true&or=(published_at.is.null,published_at.lte.${now})&series.is_published=eq.true&limit=1`);
  const series=rows[0]?.series;
  if(!series||!series.is_published)return false;
  if(series.access_type==='member')return !!session;
  if(series.access_type==='password')return await isSeriesUnlocked(cookies,series.id);
  return series.access_type==='public';
}
export const GET:APIRoute=async({url,cookies})=>{
  const id=(url.searchParams.get('chapter_id')||'').toLowerCase();
  if(!isUuid(id))return json({error:'Chapter không hợp lệ.'},400);
  try{
    const session=await getSession(cookies);
    if(!await allowed(id,cookies,session))return json({error:'Không tìm thấy chapter hoặc chưa mở khóa.'},404);
    const state=await reactionState('chapter');
    const result=state.phase==='active'?await readD1Reactions('chapter',id,session?.user.id??null):
      await supabaseRpc<any>('get_chapter_reactions',{p_chapter_id:id},session?.token);
    return json(result);
  }catch(e){console.error('[chapter-reactions GET]',e instanceof Error?e.message:'unknown');return json({error:'Chưa tải được cảm xúc. Thử lại sau nhé.'},503)}
};
export const POST:APIRoute=async({request,cookies})=>{
  if(request.headers.get('origin')!==new URL(request.url).origin)return json({error:'Yêu cầu không hợp lệ.'},403);
  const session=await getSession(cookies).catch(()=>null);
  if(!session)return json({error:'Vui lòng đăng nhập.'},401);
  let data:any;try{data=await request.json()}catch{return json({error:'Dữ liệu không hợp lệ.'},400)}
  const id=String(data?.chapter_id||'').toLowerCase(),reaction=String(data?.reaction||'');
  if(!isUuid(id)||!(chapterKeys as readonly string[]).includes(reaction))return json({error:'Cảm xúc không hợp lệ.'},400);
  try{
    if(!await allowed(id,cookies,session))return json({error:'Không tìm thấy chapter hoặc chưa mở khóa.'},404);
    const state=await reactionState('chapter');
    if(state.phase==='copying'||state.phase==='aborting')return json({error:'Đang đồng bộ cảm xúc, bạn thử lại sau ít phút nhé.'},503);
    const result=state.phase==='active'?await toggleD1Reaction('chapter',id,session.user.id,reaction):
      await supabaseRpc<any>('toggle_chapter_reaction',{p_chapter_id:id,p_reaction:reaction},session.token);
    return json(result);
  }catch(e){console.error('[chapter-reactions POST]',e instanceof Error?e.message:'unknown');return json({error:'Không thể lưu cảm xúc. Thử lại sau nhé.'},503)}
};
