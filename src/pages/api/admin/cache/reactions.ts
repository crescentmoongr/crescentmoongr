import type {APIRoute} from 'astro';
import {requireAdminSession} from '../../../../lib/auth';
import {advanceReactionMigration,cancelReactionMigration} from '../../../../lib/d1Reactions';
export const prerender=false;
export const POST:APIRoute=async({request,cookies,redirect})=>{
  if(request.headers.get('origin')!==new URL(request.url).origin)return new Response('Forbidden',{status:403});
  if(!await requireAdminSession(cookies))return new Response('Unauthorized',{status:401});
  const form=await request.formData(),kind=String(form.get('kind')||'');
  if(kind!=='chapter'&&kind!=='favorite')return new Response('Bad request',{status:400});
  try{
    if(form.get('action')==='cancel'){await cancelReactionMigration(kind);return redirect('/admin/cache?success='+encodeURIComponent('Đã hủy chuyển, nhóm tiếp tục dùng Supabase.'),303);}
    const s=await advanceReactionMigration(kind);
    return redirect('/admin/cache?success='+encodeURIComponent(s.phase==='active'?'Đã đối chiếu '+s.copied+' lượt và kích hoạt D1.': 'Đã sao chép '+s.copied+'/'+s.expected+' lượt. Bấm tiếp tục cho đến khi hoàn tất.'),303);
  }catch(e){
    console.error('[D1 reactions migration]',e);
    return redirect('/admin/cache?error='+encodeURIComponent('Chuyển cảm xúc chưa hoàn tất: '+(e instanceof Error?e.message:'Kiểm tra SQL/binding.')),303);
  }
};
