import {getServiceSiteSetting,syncPublicSetting} from './supabase';
export type Sticker={id:string;mime:string;enabled:boolean;order:number};
export async function getStickers(live=false):Promise<Sticker[]>{
  try {
    const raw=(await getServiceSiteSetting('sticker_manifest',live))?.value||'[]';
    const list=JSON.parse(raw);
    if(!Array.isArray(list))throw Error('Danh sách sticker không hợp lệ.');
    return list.filter((x:any)=>x&&/^[a-f0-9-]{36}$/.test(x.id)).slice(0,500);
  }catch(e){if(live)throw e;return []}
}
export async function saveStickers(items:Sticker[]){const {env}=await import('cloudflare:workers');const url=String(env.SUPABASE_URL||'').replace(/\/$/,'');const key=String(env.SUPABASE_SERVICE_ROLE_KEY||'');if(!url||!key)throw Error('Thiếu SUPABASE_SERVICE_ROLE_KEY');const r=await fetch(`${url}/rest/v1/site_settings?on_conflict=key`,{method:'POST',headers:{apikey:key,Authorization:`Bearer ${key}`,'Content-Type':'application/json',Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify({key:'sticker_manifest',value:JSON.stringify(items),updated_at:new Date().toISOString()})});if(!r.ok)throw Error(await r.text());await syncPublicSetting('sticker_manifest',JSON.stringify(items))}
export function renderStickers(html:string){return html.replace(/\[\[sticker:([a-f0-9-]{36})\]\]/gi,(_all,id)=>`<img class="cm-sticker" src="/api/stickers/${id}" width="72" height="72" loading="lazy" decoding="async" alt="Sticker" />`)}
