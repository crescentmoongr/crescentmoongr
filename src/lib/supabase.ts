import { env } from 'cloudflare:workers';
import {viewState,d1ChapterStats} from './d1Views';
import { reactionState, readD1Reactions, toggleD1Reaction, d1FavoriteList, d1FavoriteCounts } from './d1Reactions';
import { d1Read, beginD1Write, finishD1Write, TTL, type D1Group } from './d1Replica';
import { readReplica, writeReplica, forgetReplica, replicaPresent, type PublicKV } from './kvCache';

const cacheBinding=():PublicKV|undefined=>env.CRESCENT_CACHE;
const cached=<T>(key:string,ttl:number,load:()=>Promise<T>)=>readReplica(cacheBinding(),key,ttl,load);
const invalidate=(...keys:string[])=>forgetReplica(cacheBinding(),keys);
const SETTINGS_TTL=600;
// Public-read settings only. Do not include notifier state or any private settings.
export const PUBLIC_SETTING_KEYS=['sticker_manifest','donate_config','site_announcement_html','reader_ad_html','social_links'] as const;
const serviceSettings=new Set<string>(PUBLIC_SETTING_KEYS.slice(0,3));
const publicSettings=new Set<string>(PUBLIC_SETTING_KEYS.slice(3));
const settingCacheKey=(key:string)=>'setting:'+key;


export type Series = {
  id: string; title: string; slug: string; description: string | null; alternative_title?: string | null;
  author: string | null; artist: string | null; raw_url?: string | null; raw_cmoa_url?: string | null; raw_renta_url?: string | null; raw_links?: {platform:string;url:string}[]; related_series_ids?: string[]; cover_key: string | null;
  type: string | null; status: 'ongoing'|'completed'|'hiatus'|'dropped'|'upcoming';
  is_published: boolean; access_type: 'public'|'password'|'member'; genres?: string[]; tags?: string[]; favorite_count?: number; notify_discord?: boolean; notify_telegram?: boolean; created_at: string; updated_at: string;
};
export type Chapter = {
  id: string; series_id: string; chapter_number: number; title: string | null;
  access_type: 'public'|'password'|'member'; password_hash?: string | null;
  is_published: boolean; published_at: string | null; sort_order?: number | null; content_html?: string | null; created_at: string; updated_at: string;
};
export type ChapterPage = { id: number; chapter_id: string; page_number: number; object_key: string; created_at: string };

function config(){
  const url=env.SUPABASE_URL, key=env.SUPABASE_PUBLISHABLE_KEY;
  if(!url||!key) throw new Error('Thiếu SUPABASE_URL hoặc SUPABASE_PUBLISHABLE_KEY trên Cloudflare.');
  return {url:String(url).replace(/\/$/,''), key:String(key)};
}
async function req<T>(method:string,path:string, token?:string, body?:unknown,alreadyFenced=false):Promise<T>{
  const {url,key}=config();
  const lock=method==='GET'||alreadyFenced?null:await beginD1Write(path);
  try{
  const r=await fetch(`${url}/rest/v1/${path}`,{
    method,
    headers:{apikey:key,Authorization:`Bearer ${token||key}`,Accept:'application/json','Content-Type':'application/json',Prefer:'return=representation'},
    body: body===undefined?undefined:JSON.stringify(body),
  });
  if(!r.ok){const d=await r.text(); throw new Error(`Supabase ${r.status}: ${d}`)}
  const t=r.status===204?'':await r.text();
  const data=(t?JSON.parse(t):undefined) as T;
  if(method!=='GET'){
    const table=path.split('?')[0];
    if(table==='series'){
      const ids=Array.isArray(data)?data.map(row=>row?.id).filter((id):id is string=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)):[];
      await invalidate('series:list','series:newest','chapters:public',...ids.map(id=>'chapters:series:'+id));
    }
    if(table==='chapters'){
      const ids=Array.isArray(data)?data.map(row=>row?.series_id).filter((id):id is string=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)):[];
      await invalidate('chapters:public',...ids.map(id=>'chapters:series:'+id));
    }
    if(table==='authors'||table==='rpc/admin_save_author'||table==='rpc/admin_delete_author')await invalidate('authors');
    if(table==='genres'||table==='rpc/admin_save_genre'||table==='rpc/admin_delete_genre')await invalidate('genres','series:list','series:newest');
    if(table==='tags'||table==='rpc/admin_save_tag'||table==='rpc/admin_delete_tag')await invalidate('tags','series:list','series:newest');
  }
  return data;
  }finally{await finishD1Write(lock)}
}
export const supabaseGet=<T>(path:string,token?:string)=>req<T>('GET',path,token);
export const supabasePost=<T>(path:string,token:string,body:unknown)=>req<T>('POST',path,token,body);
// Keep a single writer fence over the multi-step page replacement, including restoration.
export async function withPageWrite<T>(run:(post:<R>(body:unknown)=>Promise<R>,remove:(chapterId:string)=>Promise<unknown>)=>Promise<T>,token:string){
  const lock=await beginD1Write('chapter_pages');
  try{return await run(<R>(body:unknown)=>req<R>('POST','chapter_pages',token,body,true),chapterId=>req('DELETE',`chapter_pages?chapter_id=eq.${encodeURIComponent(chapterId)}`,token,undefined,true))}
  finally{await finishD1Write(lock)}
}
export const supabasePatch=<T>(path:string,token:string,body:unknown)=>req<T>('PATCH',path,token,body);
export const supabaseDelete=<T>(path:string,token:string)=>req<T>('DELETE',path,token);
export const supabaseRpc=<T>(name:string,body:unknown,token?:string)=>req<T>('POST',`rpc/${name}`,token,body);
export async function hasAdminSeriesPassword(id:string,token:string){const r=await supabaseGet<any[]>(`series_passwords?select=series_id&series_id=eq.${encodeURIComponent(id)}&limit=1`,token);return !!r[0];}

// Public anonymous projections only; exact count prevents silently caching a truncated catalog.
const chapterColumns='id,series_id,chapter_number,title,access_type,is_published,published_at,sort_order,created_at,updated_at';
const seriesFields='id title slug description alternative_title author artist raw_url raw_cmoa_url raw_renta_url raw_links related_series_ids cover_key type status is_published access_type genres tags favorite_count created_at updated_at'.split(' ');
async function catalogRows<T>(path:string):Promise<T[]>{
  const {url,key}=config();
  const rows:T[]=[];let total:number|undefined;const chunk=200;
  for(let offset=0;offset<9000;offset+=chunk){
    const r=await fetch(`${url}/rest/v1/${path}&limit=${chunk}&offset=${offset}`,{headers:{apikey:key,Authorization:`Bearer ${key}`,Accept:'application/json',Prefer:'count=exact'}});
    if(!r.ok)throw Error('Không đọc được danh mục gốc: '+r.status);
    const m=r.headers.get('content-range')?.match(/\/(\d+)$/);
    if(!m)throw Error('Không xác minh được tổng số dòng nguồn.');
    const n=Number(m[1]);
    if(n>9000||total!==undefined&&n!==total)throw Error('Danh mục quá lớn hoặc đang thay đổi. Thử lại sau.');
    total=n;
    const part=await r.json() as T[];
    if(!Array.isArray(part)||part.length!==Math.min(chunk,total-offset))throw Error('Dữ liệu nguồn bị thiếu hoặc thay đổi.');
    rows.push(...part);
    if(rows.length===total)return rows;
  }
  throw Error('Danh mục vượt giới hạn đồng bộ.');
}
export async function loadD1Catalog(group:D1Group):Promise<any[]>{
  if(group==='series'){
    const rows=await catalogRows<Series>('series?select=*&is_published=eq.true&order=id.asc');
    return rows.map(row=>Object.fromEntries(seriesFields.filter(k=>Object.hasOwn(row,k)).map(k=>[k,(row as any)[k]])));
  }
  if(group==='chapters')return catalogRows<Chapter>(`chapters?select=${chapterColumns}&is_published=eq.true&or=(published_at.is.null,published_at.lte.${encodeURIComponent(new Date().toISOString())})&order=published_at.desc.nullslast,created_at.desc,id.asc`);
  if(group==='authors')return catalogRows<AuthorProfile>('authors?select=id,name,slug,x_url,created_at,updated_at&order=name.asc,id.asc');
  if(group==='genres'||group==='tags')return catalogRows<GenreProfile>(`${group}?select=id,name,slug,created_at,updated_at&order=name.asc,id.asc`);
  return [];
}
// Only the next publication timestamp is read with service credentials; never
// cache future chapter titles/content. If the check fails, revalidate in 60s.
export async function chapterReplicaExpiry():Promise<number>{
  const now=Date.now();
  const short=now+60_000;
  try{
    const key=String(env.SUPABASE_SERVICE_ROLE_KEY||'').trim();
    if(!key)return short;
    const url=String(env.SUPABASE_URL||'').replace(/\/$/,'');
    if(!url)return short;
    const after=encodeURIComponent(new Date(now).toISOString());
    const response=await fetch(`${url}/rest/v1/chapters?select=published_at&is_published=eq.true&published_at=gt.${after}&order=published_at.asc&limit=1`,{headers:{apikey:key,Authorization:`Bearer ${key}`,Accept:'application/json'}});
    if(!response.ok)return short;
    const rows=await response.json() as {published_at:string}[];
    if(!Array.isArray(rows)||rows.length>1)return short;
    const next=rows.length?Date.parse(rows[0].published_at):Infinity;
    if(Number.isNaN(next)||next<=now)return short;
    return Math.min(now+TTL.chapters*1000,next);
  }catch{return short}
}
const dateDesc=(a:string|null,b:string|null)=>(b?Date.parse(b):0)-(a?Date.parse(a):0);
const chapterSort=(a:Chapter,b:Chapter)=>(b.sort_order??-Infinity)-(a.sort_order??-Infinity)||b.chapter_number-a.chapter_number;
export async function getSeriesList(live=false){const load=()=>supabaseGet<Series[]>('series?select=*&is_published=eq.true&order=updated_at.desc');return live?load():(await d1Read<Series>('series',()=>loadD1Catalog('series'),{fallback:()=>cached('series:list',90,load)})).sort((a,b)=>dateDesc(a.updated_at,b.updated_at))}
export async function getNewestSeries(){return (await d1Read<Series>('series',()=>loadD1Catalog('series'),{fallback:()=>cached('series:newest',90,()=>supabaseGet<Series[]>('series?select=*&is_published=eq.true&order=created_at.desc'))})).sort((a,b)=>dateDesc(a.created_at,b.created_at))}
export async function getAdminSeriesList(token:string){return supabaseGet<Series[]>('series?select=*&order=updated_at.desc',token)}
export async function getSeriesBySlug(slug:string){const r=await supabaseGet<Series[]>(`series?select=*&slug=eq.${encodeURIComponent(slug)}&is_published=eq.true&limit=1`); return r[0]??null}
export type ReaderSeries=Pick<Series,'id'|'slug'|'title'|'cover_key'|'type'|'access_type'>;
export async function getReaderSeriesBySlug(slug:string){
  const r=await supabaseGet<ReaderSeries[]>(`series?select=id,slug,title,cover_key,type,access_type&slug=eq.${encodeURIComponent(slug)}&is_published=eq.true&limit=1`);
  return r[0]??null;
}
export async function getReaderSeriesById(id:string){
  const r=await supabaseGet<ReaderSeries[]>(`series?select=id,slug,title,cover_key,type,access_type&id=eq.${encodeURIComponent(id)}&is_published=eq.true&limit=1`);
  return r[0]??null;
}
export async function getReaderChapterById(id:string,seriesId:string){
  const now=encodeURIComponent(new Date().toISOString());
  const r=await supabaseGet<{id:string}[]>(`chapters?select=id&id=eq.${encodeURIComponent(id)}&series_id=eq.${encodeURIComponent(seriesId)}&is_published=eq.true&or=(published_at.is.null,published_at.lte.${now})&limit=1`);
  return r[0]??null;
}
export async function getSeriesById(id:string){const r=await supabaseGet<Series[]>(`series?select=*&id=eq.${encodeURIComponent(id)}&is_published=eq.true&limit=1`); return r[0]??null}
// These are deliberately NOT KV-cached: publication and ownership checks stay live.
export async function isPublishedSeries(id:string){const r=await supabaseGet<{id:string}[]>(`series?select=id&id=eq.${encodeURIComponent(id)}&is_published=eq.true&limit=1`);return !!r[0]}
export async function getPublicSeriesCover(id:string){const r=await supabaseGet<Pick<Series,'id'|'cover_key'>[]>(`series?select=id,cover_key&id=eq.${encodeURIComponent(id)}&is_published=eq.true&limit=1`);return r[0]??null}
export async function getAdminSeriesById(id:string,token:string){const r=await supabaseGet<Series[]>(`series?select=*&id=eq.${encodeURIComponent(id)}&limit=1`,token); return r[0]??null}
export async function getChapters(seriesId:string){const load=()=>supabaseGet<Chapter[]>(`chapters?select=id,series_id,chapter_number,title,access_type,is_published,published_at,sort_order,created_at,updated_at&series_id=eq.${encodeURIComponent(seriesId)}&is_published=eq.true&or=(published_at.is.null,published_at.lte.${encodeURIComponent(new Date().toISOString())})&order=sort_order.desc.nullslast,chapter_number.desc`);return /^[0-9a-f-]{36}$/i.test(seriesId)?(await d1Read<Chapter>('chapters',()=>loadD1Catalog('chapters'),{parent:seriesId,expiry:chapterReplicaExpiry,fallback:()=>cached('chapters:series:'+seriesId,60,load)})).sort(chapterSort):load()}
export async function getAllPublicChapters(){return d1Read<Chapter>('chapters',()=>loadD1Catalog('chapters'),{expiry:chapterReplicaExpiry,fallback:()=>cached('chapters:public',60,()=>{const now=encodeURIComponent(new Date().toISOString());return supabaseGet<Chapter[]>(`chapters?select=id,series_id,chapter_number,title,access_type,is_published,published_at,sort_order,created_at,updated_at&is_published=eq.true&or=(published_at.is.null,published_at.lte.${now})&order=published_at.desc.nullslast,created_at.desc`)})})}
export async function getAdminChapters(seriesId:string,token:string){return supabaseGet<Chapter[]>(`chapters?select=*&series_id=eq.${encodeURIComponent(seriesId)}&order=sort_order.desc.nullslast,chapter_number.desc`,token)}
export async function getAllAdminChapters(token:string){
  return supabaseGet<Chapter[]>('chapters?select=id,series_id,chapter_number,is_published,published_at,sort_order,created_at,updated_at',token);
}

export async function getChapter(seriesId:string,n:string,includeContent=true){const now=encodeURIComponent(new Date().toISOString()); const r=await supabaseGet<Chapter[]>(`chapters?select=id,series_id,chapter_number,title,access_type,is_published,published_at,sort_order,${includeContent?'content_html,':''}created_at,updated_at&series_id=eq.${encodeURIComponent(seriesId)}&chapter_number=eq.${encodeURIComponent(n)}&is_published=eq.true&or=(published_at.is.null,published_at.lte.${now})&limit=1`);return r[0]??null}
export async function getAdminChapter(id:string,token:string){const r=await supabaseGet<Chapter[]>(`chapters?select=*&id=eq.${encodeURIComponent(id)}&limit=1`,token);return r[0]??null}
export async function getPublicChapterById(id:string,token?:string){
  const now=encodeURIComponent(new Date().toISOString());
  const r=await supabaseGet<Chapter[]>(
    `chapters?select=id,series_id,chapter_number,title,access_type,is_published,published_at,sort_order,content_html,created_at,updated_at&id=eq.${encodeURIComponent(id)}&is_published=eq.true&or=(published_at.is.null,published_at.lte.${now})&limit=1`,
    token
  );
  return r[0]??null;
}
export async function getPublicChapterPages(chapterId:string){const path=`chapter_pages?select=id,chapter_id,page_number,object_key,created_at&chapter_id=eq.${encodeURIComponent(chapterId)}&order=page_number.asc,id.asc`;return d1Read<ChapterPage>('pages',()=>catalogRows<ChapterPage>(path),{key:chapterId,fallback:()=>supabaseGet<ChapterPage[]>(path)})}
// Exact paginated source snapshot, used only for cold cache/verification fallback.
export async function getLiveReaderPages(chapterId:string){
  return catalogRows<ChapterPage>(`chapter_pages?select=id,chapter_id,page_number,object_key,created_at&chapter_id=eq.${encodeURIComponent(chapterId)}&order=page_number.asc,id.asc`);
}
export async function getAdminChapterPages(chapterId:string,token:string){return supabaseGet<ChapterPage[]>(`chapter_pages?select=*&chapter_id=eq.${encodeURIComponent(chapterId)}&order=page_number.asc`,token)}
export const statusLabel=(s:Series['status'])=>({ongoing:'Đang tiến hành',completed:'Hoàn thành',hiatus:'Tạm ngưng',dropped:'Drop',upcoming:'Sắp ra mắt'} as any)[s]??s;
export const accessLabel=(a:Chapter['access_type'])=>({public:'Public',password:'🔒 Mật khẩu',member:'🔒 Thành viên'} as any)[a]??a;


export type Bookmark = { user_id:string; series_id:string; created_at:string };
export type ReadingHistory = { user_id:string; series_id:string; chapter_id:string; updated_at:string };
export type ChapterRead = { user_id:string; series_id:string; chapter_id:string; read_at:string };

export async function getBookmark(seriesId:string, userId:string, token:string){
  const r=await supabaseGet<Bookmark[]>(`bookmarks?select=*&user_id=eq.${encodeURIComponent(userId)}&series_id=eq.${encodeURIComponent(seriesId)}&limit=1`,token); return r[0]??null;
}

export type SeriesUserState = { bookmarked:boolean; favorited:boolean; favorite_count:number };
export async function getSeriesUserState(seriesId:string,token:string,userId:string){
  if((await reactionState('favorite')).phase==='active'){
    const [bookmark,state]=await Promise.all([getBookmark(seriesId,userId,token),readD1Reactions('favorite',seriesId,userId)]);
    return {bookmarked:!!bookmark,favorited:state.mine.includes('love'),favorite_count:state.counts.love||0};
  }
  const r=await supabaseRpc<SeriesUserState[]>('get_series_user_state',{p_series_id:seriesId},token);
  return r?.[0]??{bookmarked:false,favorited:false,favorite_count:0};
}
export async function toggleSeriesFavorite(seriesId:string,token:string,userId:string){
  const state=await reactionState('favorite');
  if(state.phase==='copying'||state.phase==='aborting')throw Error('Đang đồng bộ yêu thích, bạn thử lại sau ít phút nhé.');
  if(state.phase==='active'){
    if(!await isPublishedSeries(seriesId))throw Error('Không tìm thấy truyện.');
    const result=await toggleD1Reaction('favorite',seriesId,userId,'love');
    return {favorited:result.mine.includes('love'),favorite_count:result.counts.love||0};
  }
  const r=await supabaseRpc<{favorited:boolean;favorite_count:number}[]>('toggle_series_favorite',{p_series_id:seriesId},token);
  return r?.[0]??{favorited:false,favorite_count:0};
}
export async function getPublicFavoriteCount(seriesId:string,oldCount:number){
  if((await reactionState('favorite')).phase!=='active')return oldCount;
  return (await readD1Reactions('favorite',seriesId,null)).counts.love||0;
}
export async function overlayFavoriteRanking<T extends {id:string;favorite_count?:number}>(series:T[]):Promise<T[]>{
  if((await reactionState('favorite')).phase!=='active')return series;
  const counts=await d1FavoriteCounts();
  return series.map(s=>({...s,favorite_count:counts.get(s.id)||0}));
}
export async function getReadingHistory(seriesId:string,userId:string,token:string){
  const r=await supabaseGet<ReadingHistory[]>(`reading_history?select=*&user_id=eq.${encodeURIComponent(userId)}&series_id=eq.${encodeURIComponent(seriesId)}&limit=1`,token); return r[0]??null;
}
export async function getChapterReads(seriesId:string,userId:string,token:string){
  return supabaseGet<ChapterRead[]>(`chapter_reads?select=*&user_id=eq.${encodeURIComponent(userId)}&series_id=eq.${encodeURIComponent(seriesId)}`,token);
}
export type FavoriteSeriesRow = { series_id:string; created_at:string|null };
export async function getMyFavoriteSeries(token:string,userId:string){
  if((await reactionState('favorite')).phase==='active')return d1FavoriteList(userId);
  return supabaseRpc<FavoriteSeriesRow[]>('get_my_favorite_series',{},token);
}
export async function getMyBookmarks(userId:string,token:string){
  return supabaseGet<Bookmark[]>(`bookmarks?select=*&user_id=eq.${encodeURIComponent(userId)}&order=created_at.desc`,token);
}
export async function getMyHistory(userId:string,token:string){
  return supabaseGet<ReadingHistory[]>(`reading_history?select=*&user_id=eq.${encodeURIComponent(userId)}&order=updated_at.desc&limit=30`,token);
}


export type ChapterStat = { chapter_id:string; view_count:number; updated_at:string };
export async function getChapterStats(chapterIds:string[], token?:string){
  if(!chapterIds.length) return [] as ChapterStat[];
  if((await viewState()).phase==='active')return d1ChapterStats(chapterIds);
  const ids=chapterIds.map(encodeURIComponent).join(',');
  return supabaseGet<ChapterStat[]>(`chapter_stats?select=*&chapter_id=in.(${ids})`,token);
}
export async function getAllChapterStats(token?:string){
  if((await viewState()).phase==='active')return token?d1ChapterStats():cached('stats:d1:all',180,()=>d1ChapterStats());
  const load=()=>supabaseGet<ChapterStat[]>('chapter_stats?select=chapter_id,view_count,updated_at',token);return token?load():cached('stats:all',180,load);
}
export function chapterAdminStatus(ch:Chapter){
  if(!ch.is_published) return 'Draft';
  if(ch.published_at && new Date(ch.published_at).getTime()>Date.now()) return 'Đã lên lịch';
  return 'Published';
}


export type SiteSetting = { key:string; value:string | null; updated_at?:string };

export async function getSiteSetting(key:string, token?:string){
  const load=async()=>{const r=await supabaseGet<SiteSetting[]>(`site_settings?select=key,value,updated_at&key=eq.${encodeURIComponent(key)}&limit=1`,token);return r[0]??null;};
  return !token&&publicSettings.has(key)?cached(settingCacheKey(key),SETTINGS_TTL,load):load();
}

export async function getSiteSettings(keys:string[], token?:string){
  const clean=[...new Set(keys.map(k=>String(k||'').trim()).filter(Boolean))];
  if(!clean.length)return [] as SiteSetting[];
  if(cacheBinding()&&!token&&clean.every(k=>publicSettings.has(k))){
    const rows=await Promise.all(clean.map(k=>getSiteSetting(k)));
    return rows.filter((r):r is SiteSetting=>r!==null);
  }
  return supabaseGet<SiteSetting[]>(`site_settings?select=key,value,updated_at&key=in.(${clean.map(encodeURIComponent).join(',')})`,token);
}

// The original write paths keep Supabase in sync for rollback; KV receives the same committed row.
// If KV fails, expire/invalidate its copy and let the next request repopulate.
export async function syncPublicSetting(key:string,value:string){
  const kv=cacheBinding();
  if(!kv||(!publicSettings.has(key)&&!serviceSettings.has(key)))return;
  try{const row=publicSettings.has(key)?await readPublicSettingDirect(key):{key,value,updated_at:new Date().toISOString()};await writeReplica(kv,settingCacheKey(key),SETTINGS_TTL,row)}
  catch{await invalidate(settingCacheKey(key))}
}

export function hasPublicKV(){return Boolean(cacheBinding())}
export async function publicSettingStatus(){
  const kv=cacheBinding();
  if(!kv)return PUBLIC_SETTING_KEYS.map(key=>({key,ready:false}));
  return Promise.all(PUBLIC_SETTING_KEYS.map(async key=>({key,ready:await replicaPresent(kv,settingCacheKey(key))})));
}
export async function warmPublicSettings(){
  const kv=cacheBinding();
  if(!kv)throw Error('Chưa gắn KV binding CRESCENT_CACHE.');
  // Read all originals before writing, never seed defaults after an upstream error.
  const rows=await Promise.all(PUBLIC_SETTING_KEYS.map(key=>serviceSettings.has(key)?getServiceSiteSetting(key,true):readPublicSettingDirect(key)));
  const results=await Promise.allSettled(rows.map((row,i)=>writeReplica(kv,settingCacheKey(PUBLIC_SETTING_KEYS[i]),SETTINGS_TTL,row)));
  return results.map((result,i)=>({key:PUBLIC_SETTING_KEYS[i],ok:result.status==='fulfilled'}));
}
async function readPublicSettingDirect(key:string){
  const r=await supabaseGet<SiteSetting[]>(`site_settings?select=key,value,updated_at&key=eq.${encodeURIComponent(key)}&limit=1`);
  return r[0]??null;
}

// Server-only helper for protected site settings that should not depend on public/admin RLS.
export async function getServiceSiteSetting(key:string, live=false){
  const load=async()=>{
  const url=String(env.SUPABASE_URL||'').replace(/\/$/,'');
  const serviceKey=String(env.SUPABASE_SERVICE_ROLE_KEY||'').trim();
  if(!url||!serviceKey) throw new Error('Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY trên Cloudflare.');
  const r=await fetch(`${url}/rest/v1/site_settings?select=key,value,updated_at&key=eq.${encodeURIComponent(key)}&limit=1`,{
    headers:{apikey:serviceKey,Authorization:`Bearer ${serviceKey}`,Accept:'application/json'}
  });
  if(!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
  const rows=await r.json() as SiteSetting[];
  return rows[0]??null;
  };
  return !live&&serviceSettings.has(key)?cached(settingCacheKey(key),SETTINGS_TTL,load):load();
}



export type ServiceProfileIdentity = { id:string; username:string | null; display_name?:string | null };

function serviceConfig(){
  const url=String(env.SUPABASE_URL||'').replace(/\/$/,'');
  const serviceKey=String(env.SUPABASE_SERVICE_ROLE_KEY||'').trim();
  if(!url||!serviceKey) throw new Error('Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY trên Cloudflare.');
  return {url,serviceKey};
}

export async function findServiceProfileByUsername(username:string){
  const {url,serviceKey}=serviceConfig();
  const clean=String(username||'').trim().toLowerCase();
  if(!clean) return null;
  const r=await fetch(`${url}/rest/v1/profiles?select=id,username,display_name&username=ilike.${encodeURIComponent(clean)}&limit=1`,{
    headers:{apikey:serviceKey,Authorization:`Bearer ${serviceKey}`,Accept:'application/json'}
  });
  if(!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
  const rows=await r.json() as ServiceProfileIdentity[];
  return rows[0]??null;
}

export async function setServiceProfileUsername(userId:string,username:string){
  const {url,serviceKey}=serviceConfig();
  const cleanId=String(userId||'').trim();
  const cleanUsername=String(username||'').trim().toLowerCase();
  if(!cleanId||!cleanUsername) throw new Error('Thiếu user id hoặc username.');

  const headers={
    apikey:serviceKey,
    Authorization:`Bearer ${serviceKey}`,
    'Content-Type':'application/json',
    Accept:'application/json',
    Prefer:'return=representation'
  };

  // Profile được trigger tạo cùng lúc với auth user. PATCH đúng row đã có thay vì
  // upsert một row profile rút gọn; cách này tránh username bị trigger/default ghi đè.
  for(let attempt=0;attempt<4;attempt++){
    const now=new Date().toISOString();
    const r=await fetch(`${url}/rest/v1/profiles?id=eq.${encodeURIComponent(cleanId)}`,{
      method:'PATCH',headers,body:JSON.stringify({username:cleanUsername,updated_at:now})
    });
    if(!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
    const rows=await r.json() as ServiceProfileIdentity[];
    if(rows[0]?.username?.toLowerCase()===cleanUsername) return rows[0];
    if(attempt<3) await new Promise(resolve=>setTimeout(resolve,150*(attempt+1)));
  }

  throw new Error('Đã tạo tài khoản nhưng chưa lưu được Username. Vui lòng thử lại.');
}

export type AdminMember = {
  user_id:string;
  email:string | null;
  username:string | null;
  display_name:string | null;
  role:'admin'|'member';
  is_active:boolean;
  can_comment:boolean;
  created_at:string | null;
  updated_at:string | null;
  current_streak?:number; highest_streak?:number; rank_key?:string; achievements?:string[]; active_achievement?:string|null;
};

export async function getAdminMembers(token:string){
  const [members,rewards]=await Promise.all([supabaseRpc<AdminMember[]>('admin_list_members',{},token),supabaseRpc<any[]>('admin_list_member_rewards',{},token).catch(()=>[])]);
  const byId=new Map(rewards.map((r:any)=>[r.user_id,r]));
  return members.map(m=>({...m,...(byId.get(m.user_id)||{})}));
}

export type SeriesComment = {
  id:number;
  series_id:string;
  user_id:string;
  body:string;
  created_at:string;
  updated_at:string | null;
  display_name:string | null;
  username:string | null;
  role:'admin'|'member' | null;
  avatar_key:string | null;
  parent_id:number | null;
  depth:number;
};

export async function getSeriesComments(seriesId:string){
  return supabaseRpc<SeriesComment[]>('get_series_comments',{p_series_id:seriesId});
}

export type LatestSeriesComment = SeriesComment & {
  series_title:string | null;
  series_slug:string | null;
};

export async function getLatestSeriesComments(limit=6){
  return supabaseRpc<LatestSeriesComment[]>('get_latest_series_comments',{p_limit:limit});
}


export type AdminSeriesComment = SeriesComment & {
  series_title:string | null;
  series_slug:string | null;
  moderation_status:'pending'|'approved';
  moderated_at:string | null;
};

export async function getAdminSeriesComments(token:string){
  return supabaseRpc<AdminSeriesComment[]>('admin_list_comments',{p_limit:200},token);
}


export type AuthorProfile = {
  id:string;
  name:string;
  slug:string;
  x_url:string | null;
  created_at:string;
  updated_at:string;
};

export type GenreProfile = {
  id:string;
  name:string;
  slug:string;
  created_at:string;
  updated_at:string;
};

export async function getAuthors(live=false){
  const load=()=>supabaseGet<AuthorProfile[]>('authors?select=*&order=name.asc');return live?load():d1Read<AuthorProfile>('authors',()=>loadD1Catalog('authors'),{fallback:()=>cached('authors',300,load)});
}

export async function getAuthorBySlug(slug:string){
  const r=await supabaseGet<AuthorProfile[]>(`authors?select=*&slug=eq.${encodeURIComponent(slug)}&limit=1`);
  return r[0]??null;
}

export type TagProfile = {id:string;name:string;slug:string;created_at:string;updated_at:string};
export async function getTags(token?:string){
  const load=()=>supabaseGet<TagProfile[]>('tags?select=*&order=name.asc',token);return token?load():d1Read<TagProfile>('tags',()=>loadD1Catalog('tags'),{fallback:()=>cached('tags',300,load)});
}
export async function getTagBySlug(slug:string){const rows=await supabaseGet<TagProfile[]>(`tags?select=*&slug=eq.${encodeURIComponent(slug)}&limit=1`);return rows[0]??null;}
export async function getGenres(token?:string,live=false){
  const load=()=>supabaseGet<GenreProfile[]>('genres?select=*&order=name.asc',token);return token||live?load():d1Read<GenreProfile>('genres',()=>loadD1Catalog('genres'),{fallback:()=>cached('genres',300,load)});
}

export async function getGenreBySlug(slug:string){
  const r=await supabaseGet<GenreProfile[]>(`genres?select=*&slug=eq.${encodeURIComponent(slug)}&limit=1`);
  return r[0]??null;
}

export type MemberRewards = { current_streak:number; highest_streak:number; last_checkin_date:string|null; rank_key:string; solid_color_unlocked:boolean; premium_color_unlocked:boolean; name_style:string|null; active_achievement:string|null; achievements?:string[] };
export async function getMyMemberRewards(token:string){ const r=await supabaseRpc<MemberRewards[]>('get_my_member_rewards',{},token); return r?.[0]??null; }
export async function checkinVn(token:string){ const r=await supabaseRpc<MemberRewards[]>('checkin_vn',{},token); return r?.[0]??null; }
export async function getCommentMemberRewards(userIds:string[]){ if(!userIds.length)return []; return supabaseRpc<Array<{user_id:string;rank_key:string;name_style:string|null;active_achievement:string|null}>>('get_comment_member_rewards',{p_user_ids:[...new Set(userIds)]}); }
export async function getMyCheckinHistory(token:string,days=60){ return supabaseRpc<Array<{checkin_date:string}>>('get_my_checkin_history',{p_days:days},token); }
export async function setMyMemberIdentity(token:string,nameStyle:string|null,achievement:string|null){ return supabaseRpc('set_my_member_identity',{p_name_style:nameStyle,p_achievement:achievement},token); }

export async function adminResetUserPassword(userId:string,password:string){ const {url,serviceKey}=serviceConfig(); const r=await fetch(`${url}/auth/v1/admin/users/${encodeURIComponent(userId)}`,{method:'PUT',headers:{apikey:serviceKey,Authorization:`Bearer ${serviceKey}`,'Content-Type':'application/json'},body:JSON.stringify({password})}); if(!r.ok) throw new Error(`Supabase Auth ${r.status}: ${await r.text()}`); return r.json(); }
export type AchievementProgress = { read_count:number; night_count:number; fast_count:number; bookmark_count:number; comment_day_count:number };
export async function getMyAchievementProgress(token:string){ const r=await supabaseRpc<AchievementProgress[]>('get_my_achievement_progress',{},token); return r?.[0]??{read_count:0,night_count:0,fast_count:0,bookmark_count:0,comment_day_count:0}; }


/** Counts and current-user likes; service key never leaves the server. */
export async function getCommentLikeStates(ids:number[],userId?:string|null):Promise<Record<number,{count:number;liked:boolean}>>{
  const unique=[...new Set(ids.filter(x=>Number.isSafeInteger(x)&&x>0))];
  const result:Record<number,{count:number;liked:boolean}>={};
  if(!unique.length)return result;
  const {url,serviceKey}=serviceConfig();
  // Chunk to avoid excessively long PostgREST URLs.
  for(let offset=0;offset<unique.length;offset+=100){
    const chunk=unique.slice(offset,offset+100);
    const r=await fetch(`${url}/rest/v1/comment_likes?select=comment_id,user_id&comment_id=in.(${chunk.join(',')})`,{
      headers:{apikey:serviceKey,Authorization:`Bearer ${serviceKey}`,Accept:'application/json'},
      cache:'no-store'
    });
    if(!r.ok)throw new Error(`Comment likes ${r.status}: ${await r.text()}`);
    const rows=await r.json() as Array<{comment_id:number;user_id:string}>;
    for(const row of rows){
      const state=result[row.comment_id]??(result[row.comment_id]={count:0,liked:false});
      state.count++;
      if(userId&&row.user_id===userId)state.liked=true;
    }
  }
  return result;
}
