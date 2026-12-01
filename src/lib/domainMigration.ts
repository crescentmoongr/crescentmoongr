export const PRIMARY_ORIGIN = 'https://crescentmoongr.top';
export const LEGACY_HOSTS = ['crescentmoonmanga.com', 'www.crescentmoonmanga.com'];
// Midnight 31 December in Vietnam: 30 calendar days from 1 December.
export const MIGRATION_END = Date.parse('2026-12-31T00:00:00+07:00');
export const MIGRATION_PATH = '/__domain-transfer';

const commonHeaders = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
};
function html(script: string, fallback: string) {
  return new Response(`<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chuyển nhà cùng Trăng</title><style>body{font:16px system-ui;background:#fff4fa;color:#744c79;padding:32px;text-align:center}a{color:#944c92}</style><h2>🌙 Nhà Trăng chuyển nhà</h2><p id="status">Đang chuyển dữ liệu trình duyệt…</p><p><a href="${fallback}">Tiếp tục đến crescentmoongr.top</a></p><script>${script}</script></html>`, {headers: commonHeaders});
}
export function legacyTransfer() {
  return html(`(()=>{const origin=${JSON.stringify(PRIMARY_ORIGIN)};const path=location.pathname+location.search+location.hash;let seen=[];let ok=true;try{const raw=JSON.parse(localStorage.getItem('crescent_seen_chapters_v2')||'[]');if(Array.isArray(raw))seen=raw.filter(x=>typeof x==='string'&&x.length<=200).slice(0,300)}catch{ok=false}const payload={v:1,path,seen,ok};location.replace(origin+${JSON.stringify(MIGRATION_PATH)}+'#'+encodeURIComponent(JSON.stringify(payload)));})();`, PRIMARY_ORIGIN);
}
export function receiveTransfer() {
  return html(`(()=>{let target='/';let ok=false;try{const p=JSON.parse(decodeURIComponent(location.hash.slice(1)));if(p.v!==1)throw Error('version');if(typeof p.path==='string'&&p.path.startsWith('/')&&!p.path.startsWith('//')&&!p.path.includes('\\\\')){const u=new URL(p.path,location.origin);if(u.origin===location.origin&&u.pathname!==${JSON.stringify(MIGRATION_PATH)})target=u.pathname+u.search+u.hash}history.replaceState(null,'',location.pathname);const key='crescent_seen_chapters_v2';const existing=JSON.parse(localStorage.getItem(key)||'[]');const clean=x=>Array.isArray(x)?x.filter(v=>typeof v==='string'&&v.length<=200):[];localStorage.setItem(key,JSON.stringify([...new Set([...clean(existing),...clean(p.seen)])].slice(0,300)));ok=p.ok===true;}catch{}if(ok){location.replace(target)}else{document.getElementById('status').textContent='Không thể xác nhận chuyển dữ liệu trình duyệt. Bạn vẫn có thể tiếp tục đọc và đăng nhập lại.';document.querySelector('a').href=target}})();`, PRIMARY_ORIGIN);
}
