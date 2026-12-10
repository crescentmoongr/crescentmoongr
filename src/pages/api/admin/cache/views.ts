import type {APIRoute} from 'astro';
import {requireAdminSession} from '../../../../lib/auth';
import {advanceViewMigration,cancelViewMigration} from '../../../../lib/d1Views';
export const prerender=false;
export const POST:APIRoute=async({request,cookies,redirect})=>{
  if(request.headers.get('origin')!==new URL(request.url).origin)return new Response('Forbidden',{status:403});
  if(!await requireAdminSession(cookies))return new Response('Unauthorized',{status:401});
  const form=await request.formData();
  const action=form.get('action');
  try{
    if(action==='cancel'){await cancelViewMigration();return redirect('/admin/cache?success='+encodeURIComponent('Đã hủy chuyển lượt xem.'),303);}
    if(action!=='advance')return new Response('Bad request',{status:400});
    const s=await advanceViewMigration();
    return redirect('/admin/cache?success='+encodeURIComponent(s.phase==='active'?'Đã đối chiếu toàn bộ '+s.copied+' dòng và kích hoạt D1.':'Đã đối chiếu '+s.copied+'/'+s.expected+' dòng. Bấm tiếp tục.'),303);
  }catch(e){
    console.error('[D1 view migration]',e);
    return redirect('/admin/cache?error='+encodeURIComponent('Chuyển lượt xem chưa hoàn tất: '+(e instanceof Error?e.message:'Kiểm tra SQL/binding.')),303);
  }
};
