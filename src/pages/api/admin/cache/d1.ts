import type { APIRoute } from 'astro';
import { requireAdminSession } from '../../../../lib/auth';
import { loadD1Catalog, chapterReplicaExpiry } from '../../../../lib/supabase';
import { D1_GROUPS, type D1Group, enableD1Group, disableD1Group, resetD1Group } from '../../../../lib/d1Replica';
export const prerender=false;
export const POST:APIRoute=async({request,cookies,redirect})=>{
  const origin=request.headers.get('origin');
  if(origin!==new URL(request.url).origin)return new Response('Forbidden',{status:403});
  if(!await requireAdminSession(cookies))return new Response('Unauthorized',{status:401});
  const f=await request.formData(),group=String(f.get('group')||'') as D1Group,action=String(f.get('action')||'');
  if(!D1_GROUPS.includes(group)||!['enable','disable','reset'].includes(action))return new Response('Bad request',{status:400});
  try{
    let message='Đã tắt đọc D1 cho nhóm này. Supabase vẫn nguyên vẹn.';
    if(action==='enable'){
      const r=await enableD1Group(group,()=>loadD1Catalog(group),group==='chapters'?chapterReplicaExpiry:undefined);
      message=r.lazy?'Đã bật sao chép trang ảnh theo từng chapter.':'Đã đối chiếu và bật D1: '+r.count+' dòng.';
    }else if(action==='reset'){await resetD1Group(group);message='Đã tắt nhóm và xóa khóa cũ hơn 10 phút (nếu có).';}
    else await disableD1Group(group);
    return redirect('/admin/cache?success='+encodeURIComponent(message),303);
  }catch(e){
    console.error('[CM D1 admin]',e);
    return redirect('/admin/cache?error='+encodeURIComponent('Không thể hoàn tất D1. Dữ liệu gốc vẫn giữ nguyên. '+(e instanceof Error?e.message:'Kiểm tra binding/schema.')),303);
  }
};
