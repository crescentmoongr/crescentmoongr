import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { requireAdminSession } from '../../../../lib/auth';
import { getAdminChapter,getAdminChapterPages,supabaseDelete,supabasePatch } from '../../../../lib/supabase';

export const prerender=false;

export const POST:APIRoute=async({request,cookies,redirect})=>{
  const session=await requireAdminSession(cookies);
  if(!session)return redirect('/login?next=/admin');
  const f=await request.formData();
  const sid=String(f.get('series_id')||'');
  const action=String(f.get('bulk_action')||'');
  const ids=f.getAll('chapter_ids').map(String).filter(Boolean).slice(0,100);
  if(!ids.length)return redirect(`/admin/series/${sid}?error=`+encodeURIComponent('Chưa chọn chapter.'));
  try{
    for(const id of ids){
      if(action==='publish'){
        const existing=await getAdminChapter(id,session.token);
        if(!existing||existing.series_id!==sid)throw new Error('Không tìm thấy chapter.');
        const oldPublishedMs=existing.published_at?Date.parse(existing.published_at):NaN;
        const wasLive=!!existing.is_published && (!existing.published_at || (Number.isFinite(oldPublishedMs) && oldPublishedMs<=Date.now()));
        const publishedAt=wasLive?(existing.published_at||existing.created_at):new Date().toISOString();
        await supabasePatch(`chapters?id=eq.${encodeURIComponent(id)}&series_id=eq.${encodeURIComponent(sid)}`,session.token,{is_published:true,published_at:publishedAt});
        console.info('[Chapter Notify] bulk.ts publish item queued for Cron',{chapterId:id,wasLive,publishedAt});
      }else if(action==='draft'){
        await supabasePatch(`chapters?id=eq.${encodeURIComponent(id)}&series_id=eq.${encodeURIComponent(sid)}`,session.token,{is_published:false});
      }else if(action==='delete'){
        const existing=await getAdminChapter(id,session.token);
        if(!existing||existing.series_id!==sid)throw Error("Không tìm thấy chapter.");
        const pages=await getAdminChapterPages(id,session.token);
        await supabaseDelete(`chapters?id=eq.${encodeURIComponent(id)}&series_id=eq.${encodeURIComponent(sid)}`,session.token);
        for(const pg of pages)try{await env.MANGA_STORAGE.delete(pg.object_key)}catch{}
      }else throw new Error('Thao tác không hợp lệ.');
    }
    return redirect(`/admin/series/${sid}?success=`+encodeURIComponent(`Đã áp dụng cho ${ids.length} chapter.`));
  }catch(e:any){
    return redirect(`/admin/series/${sid}?error=`+encodeURIComponent(e?.message||'Không thể sửa hàng loạt.'));
  }
};
