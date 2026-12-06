import type { APIRoute } from 'astro';
import { getSession } from '../../../lib/auth';
import { isUuid } from '../../../lib/d1Reactions';
import { toggleSeriesFavorite } from '../../../lib/supabase';

export const prerender=false;

export const POST:APIRoute=async({request,cookies,redirect})=>{
  if(request.headers.get('origin')!==new URL(request.url).origin)return new Response('Forbidden',{status:403});
  const session=await getSession(cookies);
  const form=await request.formData();
  const seriesId=String(form.get('series_id')||'').trim();
  const raw=String(form.get('return_to')||'/').trim();
  const returnTo=raw.startsWith('/')&&!raw.startsWith('//')&&!raw.includes('\\')?raw:'/';

  if(!session) return redirect('/login?next='+encodeURIComponent(returnTo));
  if(!isUuid(seriesId)) return redirect(returnTo);

  try{
    await toggleSeriesFavorite(seriesId.toLowerCase(),session.token,session.user.id);
  }catch(err){
    console.error('[Favorite] toggle failed',seriesId,err);
    const url=new URL(returnTo,request.url);
    url.searchParams.set('favorite_error','Chưa lưu được yêu thích. Nếu đang đồng bộ, bạn thử lại sau nhé.');
    return redirect(url.pathname+url.search+url.hash,303);
  }
  return redirect(returnTo);
};
