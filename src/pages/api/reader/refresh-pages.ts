import type { APIRoute } from 'astro';
import { getChapter, getReaderSeriesBySlug } from '../../../lib/supabase';
import { ensureReaderSession, getReaderSession, isSeriesUnlocked, signPageUrl } from '../../../lib/readerSecurity';
import { getReaderPageEpoch } from '../../../lib/d1Replica';
import { loadReaderPageSet } from '../../../lib/readerPages';
import { getSessionUser } from '../../../lib/auth';
export const prerender=false;
export const POST:APIRoute=async({request,cookies})=>{
  const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store'};
  const origin=request.headers.get('Origin');
  if(origin && origin!==new URL(request.url).origin)return new Response(JSON.stringify({error:'Forbidden'}),{status:403,headers});
  // Missing session may be recreated only AFTER verifying chapter access below.
  let data:any;
  try{data=await request.json()}catch{return new Response(JSON.stringify({error:'Yêu cầu không hợp lệ.'}),{status:400,headers})}
  const slug=String(data?.slug||'');const chapterNumber=String(data?.chapter||'');
  if(!slug||!chapterNumber||slug.length>200||chapterNumber.length>100)return new Response(JSON.stringify({error:'Yêu cầu không hợp lệ.'}),{status:400,headers});
  try{
    const imageEpoch=await getReaderPageEpoch();
    const series=await getReaderSeriesBySlug(slug);
    const chapter=series?await getChapter(series.id,chapterNumber,false):null;
    if(!series||!chapter||String(series.type||'').toLowerCase()==='novel')return new Response(JSON.stringify({error:'Không tìm thấy chapter.'}),{status:404,headers});
    let allowed=series.access_type==='public';
    if(series.access_type==='password')allowed=await isSeriesUnlocked(cookies,series.id);
    if(series.access_type==='member')allowed=!!await getSessionUser(cookies);
    if(!allowed)return new Response(JSON.stringify({error:'Quyền đọc đã hết hạn. Hãy mở khóa hoặc đăng nhập lại.',code:'ACCESS'}),{status:403,headers});
    const session=getReaderSession(cookies)||ensureReaderSession(cookies);
    const pageSet=await loadReaderPageSet(series.id,chapter.id,series.access_type,imageEpoch);
    const signed=await Promise.all(pageSet.pages.map(async p=>({id:String(p.id),url:await signPageUrl(p.id,series.id,chapter.id,session,pageSet.grant)})));
    return new Response(JSON.stringify({pages:signed}),{headers});
  }catch{return new Response(JSON.stringify({error:'Không thể cấp lại liên kết ảnh. Hãy thử lại.'}),{status:500,headers})}
};
