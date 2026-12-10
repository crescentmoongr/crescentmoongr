import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import {viewState,recordChapterView} from '../../../lib/d1Views';
import {findD1ChapterSeries} from '../../../lib/d1Replica';
import {supabaseGet} from '../../../lib/supabase';

export const prerender=false;

export const POST:APIRoute=async({request})=>{
  let chapterId='';
  try{const body=await request.json() as any;chapterId=String(body?.chapter_id||'').trim()}catch{}
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(chapterId)) return new Response('Bad request',{status:400});

  try{
    const state=await viewState();
    if(state.phase==='copying'||state.phase==='aborting')return new Response('View migration in progress',{status:503});
    if(state.phase==='active'){
      let seriesId=await findD1ChapterSeries(chapterId);
      if(!seriesId){
        const now=encodeURIComponent(new Date().toISOString());
        const rows=await supabaseGet<{series_id:string}[]>(`chapters?select=series_id&id=eq.${encodeURIComponent(chapterId)}&is_published=eq.true&or=(published_at.is.null,published_at.lte.${now})&limit=1`);
        seriesId=rows[0]?.series_id||null;
      }
      if(!seriesId)return new Response('Not found',{status:404});
      await recordChapterView(chapterId,seriesId);
      return new Response(null,{status:204,headers:{'Cache-Control':'no-store'}});
    }
  }catch(err){console.error('[D1 Views]',err);return new Response('View not counted',{status:503})}
  const url=String(env.SUPABASE_URL||'').replace(/\/$/,'');
  const key=String(env.SUPABASE_SERVICE_ROLE_KEY||'').trim();
  if(!url||!key) return new Response('Server config error',{status:500});

  try{
    const r=await fetch(`${url}/rest/v1/rpc/increment_chapter_view`,{
      method:'POST',
      headers:{apikey:key,Authorization:`Bearer ${key}`,'Content-Type':'application/json',Accept:'application/json'},
      body:JSON.stringify({p_chapter_id:chapterId})
    });
    if(!r.ok){console.error('[Views] Supabase',r.status,await r.text());return new Response('View not counted',{status:503})}
    return new Response(null,{status:204,headers:{'Cache-Control':'no-store'}});
  }catch(err){console.error('[Views] failed',err);return new Response('View not counted',{status:503})}
};
