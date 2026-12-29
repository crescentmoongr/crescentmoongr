import { env } from 'cloudflare:workers';
import type { ReaderPageGrant } from './d1Replica';

const COOKIE = 'cm_reader_session';
const UNLOCK_COOKIE_PREFIX = 'cm_unlock_';
const UNLOCK_TTL = 48 * 60 * 60;
const READER_SESSION_MAX_AGE = 400 * 24 * 60 * 60; // browser persistent-cookie cap
let cachedKey: CryptoKey | null = null;
let cachedUnlockKey: CryptoKey | null = null;

function b64url(bytes: Uint8Array) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function decodeB64url(value: string) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  const bin = atob(padded);
  return Uint8Array.from(bin, ch => ch.charCodeAt(0));
}
function randomToken(bytes = 24) {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a); return b64url(a);
}
function secretSeed() {
  const seed = String(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_PUBLISHABLE_KEY || '');
  if (!seed) throw new Error('Thiếu khóa ký trang đọc.');
  return seed;
}
async function signingKey() {
  if (cachedKey) return cachedKey;
  // A publishable Supabase key is public and must never sign D1 access grants.
  const seed=String(env.READER_SIGNING_SECRET||env.SUPABASE_SERVICE_ROLE_KEY||'').trim();
  if(!seed)throw Error('Thiếu secret ký URL ảnh (SUPABASE_SERVICE_ROLE_KEY).');
  const raw = `crescent-reader-page-v3:${seed}`;
  cachedKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign','verify']);
  return cachedKey;
}
async function unlockSigningKey() {
  if (cachedUnlockKey) return cachedUnlockKey;
  const raw = `crescent-series-unlock-v1:${secretSeed()}`;
  cachedUnlockKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign','verify']);
  return cachedUnlockKey;
}
async function shortSeriesKey(seriesId: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seriesId)));
  return b64url(digest.slice(0, 12));
}
async function unlockCookieName(seriesId: string) {
  return `${UNLOCK_COOKIE_PREFIX}${await shortSeriesKey(seriesId)}`;
}
export function ensureReaderSession(cookies: any) {
  let id = cookies.get(COOKIE)?.value || '';
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(id)) {
    id = randomToken(24);
  }
  // Renew even existing 48-hour cookies on the next chapter visit.
  cookies.set(COOKIE, id, { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: READER_SESSION_MAX_AGE });
  return id;
}
export function getReaderSession(cookies: any) {
  const id = cookies.get(COOKIE)?.value || '';
  return /^[A-Za-z0-9_-]{20,80}$/.test(id) ? id : '';
}

// v12.07: password unlock state is a signed, HttpOnly 48-hour cookie.
// Normal chapter reads therefore do not perform Workers KV reads.
export async function markSeriesUnlocked(cookies: any, seriesId: string) {
  const exp = Math.floor(Date.now() / 1000) + UNLOCK_TTL;
  const payload = `${seriesId}.${exp}`;
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await unlockSigningKey(), new TextEncoder().encode(payload)));
  cookies.set(await unlockCookieName(seriesId), `${exp}.${b64url(sig)}`, {
    httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: UNLOCK_TTL
  });
}
export async function isSeriesUnlocked(cookies: any, seriesId: string) {
  const raw = cookies.get(await unlockCookieName(seriesId))?.value || '';
  const [ts, sig] = raw.split('.');
  const exp = Number(ts || '0');
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(exp) || !sig || exp <= now || exp > now + UNLOCK_TTL + 60) return false;
  try {
    return await crypto.subtle.verify(
      'HMAC', await unlockSigningKey(), decodeB64url(sig), new TextEncoder().encode(`${seriesId}.${exp}`)
    );
  } catch { return false; }
}
export const PAGE_URL_TTL=300;
export function encodeReaderGrant(grant:ReaderPageGrant|null){
  return grant?`d1:${grant.epoch}:${grant.savedAt}`:'live';
}
export function parseReaderGrant(value:string):ReaderPageGrant|null|undefined{
  if(value==='live')return null;
  const match=/^d1:(0|[1-9]\d*):([1-9]\d*)$/.exec(value);
  if(!match)return undefined;
  const epoch=Number(match[1]),savedAt=Number(match[2]);
  return Number.isSafeInteger(epoch)&&Number.isSafeInteger(savedAt)?{epoch,savedAt}:undefined;
}
const pagePayload=(pageId:string,seriesId:string,chapterId:string,sessionId:string,exp:number,grant:string)=>
  JSON.stringify([pageId,seriesId,chapterId,sessionId,exp,grant]);
export async function signPageUrl(pageId:number,seriesId:string,chapterId:string,sessionId:string,grant:ReaderPageGrant|null=null){
  const exp=Math.floor(Date.now()/1000)+PAGE_URL_TTL;
  const g=encodeReaderGrant(grant);
  const sig=new Uint8Array(await crypto.subtle.sign('HMAC',await signingKey(),
    new TextEncoder().encode(pagePayload(String(pageId),seriesId,chapterId,sessionId,exp,g))));
  return `/api/page/${pageId}?e=${exp}&s=${b64url(sig)}&c=${encodeURIComponent(chapterId)}&m=${encodeURIComponent(seriesId)}&g=${encodeURIComponent(g)}`;
}
export async function verifyPageSignature(pageId:string,seriesId:string,chapterId:string,sessionId:string,exp:number,signature:string,grant:string){
  const now=Math.floor(Date.now()/1000);
  if(!sessionId||!signature||!/^([1-9]\d*)$/.test(pageId)||!Number.isSafeInteger(Number(pageId))||
    !Number.isSafeInteger(exp)||exp<=now||exp>now+PAGE_URL_TTL||parseReaderGrant(grant)===undefined)return false;
  try{
    return await crypto.subtle.verify('HMAC',await signingKey(),decodeB64url(signature),
      new TextEncoder().encode(pagePayload(pageId,seriesId,chapterId,sessionId,exp,grant)));
  }catch{return false}
}
export function clearReaderSession(cookies:any){
  cookies.delete(COOKIE,{path:'/'});
}
