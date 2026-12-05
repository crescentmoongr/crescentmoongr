import type { APIRoute } from 'astro';
import { requireAdminSession } from '../../../../lib/auth';
import { warmPublicSettings } from '../../../../lib/supabase';

export const prerender=false;
export const POST:APIRoute=async({request,cookies,redirect})=>{
  const origin=request.headers.get('origin');
  if(origin&&origin!==new URL(request.url).origin)return new Response('Forbidden',{status:403});
  if(!await requireAdminSession(cookies))return new Response('Unauthorized',{status:401});
  try{
    const result=await warmPublicSettings();
    const failed=result.filter(x=>!x.ok);
    if(failed.length)throw Error('Chưa thể đồng bộ: '+failed.map(x=>x.key).join(', ')+'. Dữ liệu Supabase vẫn nguyên vẹn; thử lại sau ít phút.');
    return redirect('/admin/cache?success='+encodeURIComponent('Đã sao chép 5 mục cấu hình vào KV. Dữ liệu gốc vẫn còn nguyên.'),303);
  }catch(e){
    return redirect('/admin/cache?error='+encodeURIComponent(e instanceof Error?e.message:'Không thể đồng bộ KV.'),303);
  }
};
