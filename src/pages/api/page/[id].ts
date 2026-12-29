import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { supabaseGet, supabaseRpc, getReaderSeriesById, getReaderChapterById, type ChapterPage } from '../../../lib/supabase';
import { findD1GrantedPage } from '../../../lib/d1Replica';
import { getReaderSession, verifyPageSignature, parseReaderGrant, isSeriesUnlocked } from '../../../lib/readerSecurity';
import { getSessionUser } from '../../../lib/auth';
export const prerender=false;

const diagnosticHeaders=(code:string)=>({
  'Cache-Control':'private, no-store',
  'X-CM-Image-Error':code,
  'X-Content-Type-Options':'nosniff'
});
const denied=(status:number,code:string)=>new Response(status===403?'Forbidden':'Not found',{
  status,headers:diagnosticHeaders(code)
});
export const GET:APIRoute=async({params,url,cookies,request})=>{
  const id=params.id||'';
  const chapterId=url.searchParams.get('c')||'';
  const seriesId=url.searchParams.get('m')||'';
  const exp=Number(url.searchParams.get('e')||'0');
  const sig=url.searchParams.get('s')||'';
  const g=url.searchParams.get('g')||'';
  const session=getReaderSession(cookies);
  const site=request.headers.get('Sec-Fetch-Site');
  if(site&&!['same-origin','same-site','none'].includes(site))return denied(403,'FETCH_SITE');
  const ref=request.headers.get('referer');
  if(ref){
    try{if(new URL(ref).host!==url.host)return denied(403,'REFERER')}
    catch{return denied(403,'REFERER')}
  }
  if(!session)return denied(403,'SESSION');
  if(!await verifyPageSignature(id,seriesId,chapterId,session,exp,sig,g))return denied(403,'SIGNATURE');
  const grant=parseReaderGrant(g);
  if(grant===undefined)return denied(403,'SIGNATURE');
  try{
    let objectKey:string|null=null;
    if(grant){
      // Do not fall through using a revoked/stale authorization. A 403
      // triggers a full reauthorization + new page URLs from the reader.
      objectKey=await findD1GrantedPage(chapterId,id,grant);
      if(!objectKey)return denied(403,'GRANT_STALE');
    }else{
      // Live mode (D1 disabled/unavailable/mismatch). Verify publication,
      // ownership and access mode in one compact source query if SQL is installed.
      let live:{object_key:string;access_type:string}|null|undefined;
      try{
        live=await supabaseRpc<typeof live>('cm_reader_image_live_v1352',{
          p_page_id:id,p_chapter_id:chapterId,p_series_id:seriesId
        });
      }catch{/* Before optional SQL is installed, use the old tables directly. */}
      if(live===null)return denied(404,'CHAPTER');
      let accessType:string;
      if(live){
        objectKey=live.object_key;
        accessType=live.access_type;
      }else{
        const [series,chapter]=await Promise.all([
          getReaderSeriesById(seriesId),getReaderChapterById(chapterId,seriesId)
        ]);
        if(!series||!chapter||String(series.type||'').toLowerCase()==='novel')return denied(404,'CHAPTER');
        accessType=series.access_type;
        const rows=await supabaseGet<Pick<ChapterPage,'object_key'>[]>(`chapter_pages?select=object_key&id=eq.${encodeURIComponent(id)}&chapter_id=eq.${encodeURIComponent(chapterId)}&limit=1`);
        objectKey=rows[0]?.object_key??null;
      }
      let allowed=accessType==='public';
      if(accessType==='password')allowed=await isSeriesUnlocked(cookies,seriesId);
      if(accessType==='member')allowed=!!await getSessionUser(cookies);
      if(!allowed)return denied(403,'ACCESS');
    }
    if(!objectKey)return denied(404,'PAGE');
    const o=await env.MANGA_STORAGE.get(objectKey);
    if(!o)return denied(404,'R2_OBJECT');
    const h=new Headers();o.writeHttpMetadata(h);
    h.set('etag',o.httpEtag);h.set('cache-control','private, no-store');
    h.set('x-content-type-options','nosniff');h.set('content-disposition','inline');
    h.set('x-cm-image-result','OK');
    h.set('x-cm-image-source',grant?'D1':'SUPABASE');
    return new Response(o.body,{headers:h});
  }catch(error){
    console.error('[CM image worker] INTERNAL',error instanceof Error?error.name:'unknown');
    return new Response('Image service unavailable',{status:500,headers:diagnosticHeaders('INTERNAL')});
  }
};
