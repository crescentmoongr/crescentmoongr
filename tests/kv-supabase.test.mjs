import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const rows=new Map();
const calls=[];
globalThis.mockCloudflareEnv={
  SUPABASE_URL:'https://mock.invalid',
  SUPABASE_PUBLISHABLE_KEY:'anonymous-test-key',
  SUPABASE_SERVICE_ROLE_KEY:'service-test-key',
  CRESCENT_CACHE:{
    async get(k){return rows.get(k)??null},
    async put(k,v){rows.set(k,v)},
    async delete(k){rows.delete(k)}
  }
};
registerHooks({
  resolve(specifier, context, next){
    if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export%20const%20env%3DglobalThis.mockCloudflareEnv',shortCircuit:true};
    if(specifier==='./kvCache')return next('./kvCache.ts',context);
    if(specifier==='./d1Views')return next('./d1Views.ts',context);
    if(specifier==='./d1Replica')return next('./d1Replica.ts',context);
    if(specifier==='./d1Reactions')return next('./d1Reactions.ts',context);
    return next(specifier,context);
  }
});
const seriesId='11111111-1111-1111-1111-111111111111';
const settings=new Map([
 ['sticker_manifest','[{"id":"123"}]'],['donate_config','{"qr":"old"}'],
 ['site_announcement_html','Hello'],['reader_ad_html','ad'],['social_links','{}']
]);
globalThis.fetch=async(input,options)=>{
  const u=new URL(input);calls.push({u,options});
  const key=u.searchParams.get('key')?.slice(3);
  if(u.pathname.endsWith('/site_settings'))return Response.json(settings.has(key)?[{key,value:settings.get(key)}]:[]);
  if(u.pathname.endsWith('/series'))return Response.json([{id:seriesId,cover_key:'cover.webp'}]);
  if(u.pathname.endsWith('/chapters'))return Response.json([{id:'chapter',series_id:seriesId}]);
  throw Error('Unexpected mock request');
};
const db=await import('../src/lib/supabase.ts');

test('migration copies five existing rows without changing Supabase; normal reads hit KV',async()=>{
  assert.equal(db.hasPublicKV(),true);
  assert.ok((await db.warmPublicSettings()).every(x=>x.ok));
  assert.equal(calls.length,5);
  assert.ok((await db.publicSettingStatus()).every(x=>x.ready));
  assert.equal((await db.getServiceSiteSetting('donate_config')).value,'{"qr":"old"}');
  assert.equal((await db.getSiteSettings(['reader_ad_html','social_links'])).length,2);
  assert.equal(calls.length,5);
  assert.ok(calls.every(c=>c.options.method===undefined||c.options.method==='GET'));
});
test('admin live reads and explicitly non-public setting are not cached',async()=>{
  const n=calls.length;
  settings.set('donate_config','{"qr":"new"}');
  assert.equal((await db.getServiceSiteSetting('donate_config',true)).value,'{"qr":"new"}');
  await db.getServiceSiteSetting('private_secret');await db.getServiceSiteSetting('private_secret');
  assert.equal(calls.length,n+3);
  await db.syncPublicSetting('donate_config','{"qr":"new"}');
  assert.equal((await db.getServiceSiteSetting('donate_config')).value,'{"qr":"new"}');
  assert.ok(![...rows.keys()].some(k=>k.includes('private_secret')));
});
test('public catalog cached; chapter authorization and cover lookup stay live and lean',async()=>{
  let n=calls.length;
  await db.getSeriesList();await db.getSeriesList();
  assert.equal(calls.length,n+1);
  await db.getChapters(seriesId);await db.getChapters(seriesId);
  assert.equal(calls.length,n+2);
  await db.isPublishedSeries(seriesId);await db.isPublishedSeries(seriesId);
  assert.equal(calls.length,n+4);
  assert.equal(calls.at(-1).u.searchParams.get('select'),'id');
  await db.getPublicSeriesCover(seriesId);
  assert.equal(calls.at(-1).u.searchParams.get('select'),'id,cover_key');
  await db.getAdminSeriesList('admin-token');await db.getAdminSeriesList('admin-token');
  assert.equal(calls.length,n+7);
  assert.equal(calls.at(-1).options.headers.Authorization,'Bearer admin-token');
  await db.supabasePatch('chapters?id=eq.chapter','admin-token',{title:'updated'});
  n=calls.length;
  await db.getChapters(seriesId);
  assert.equal(calls.length,n+1);
});
test('no KV binding: normal Supabase route and combined settings query still work',async()=>{
  delete globalThis.mockCloudflareEnv.CRESCENT_CACHE;
  assert.equal(db.hasPublicKV(),false);
  const n=calls.length;
  await db.getSeriesList();await db.getSeriesList();
  assert.equal(calls.length,n+2);
  await db.getSiteSettings(['reader_ad_html','social_links']);
  assert.equal(calls.length,n+3);
  assert.equal(calls.at(-1).u.searchParams.get('key'),'in.(reader_ad_html,social_links)');
});
test('D1 migration reads anonymous public rows only and rejects truncated responses',async()=>{
  const original=globalThis.fetch;
  let malformed=false;
  globalThis.fetch=async(input,options)=>{
    const u=new URL(input);
    assert.equal(options.headers.Authorization,'Bearer anonymous-test-key');
    assert.equal(u.searchParams.get('is_published'),'eq.true');
    assert.equal(u.searchParams.get('limit'),'200');
    if(u.pathname.endsWith('/series')){
      return Response.json([{id:seriesId,title:'Public',password_hash:'NEVER COPY',unknown_private:'secret'}],{headers:{'content-range':malformed?'0-0/2':'0-0/1'}});
    }
    assert.ok(!u.searchParams.get('select').includes('content_html'));
    assert.ok(!u.searchParams.get('select').includes('password_hash'));
    return Response.json([],{headers:{'content-range':'*/0'}});
  };
  try{
    assert.deepEqual(await db.loadD1Catalog('series'),[{id:seriesId,title:'Public'}]);
    assert.deepEqual(await db.loadD1Catalog('chapters'),[]);
    malformed=true;
    await assert.rejects(db.loadD1Catalog('series'));
  }finally{globalThis.fetch=original}
});

test('next scheduled chapter caps TTL; no schedule uses 30m; missing key or failed source uses 60s',async()=>{
  const original=globalThis.fetch;
  let next=Date.now()+300000;
  try{
    globalThis.fetch=async(input,options)=>{
      const u=new URL(input);
      assert.equal(options.headers.Authorization,'Bearer service-test-key');
      assert.equal(u.searchParams.get('select'),'published_at');
      assert.equal(u.searchParams.get('order'),'published_at.asc');
      assert.equal(u.searchParams.get('limit'),'1');
      return Response.json(next?[{published_at:new Date(next).toISOString()}]:[]);
    };
    assert.equal(await db.chapterReplicaExpiry(),next);
    next=0;
    const t=Date.now();assert.ok(Math.abs(await db.chapterReplicaExpiry()-t-1800000)<1000);
    globalThis.fetch=async()=>new Response('error',{status:503});
    assert.ok(Math.abs(await db.chapterReplicaExpiry()-Date.now()-60000)<1000);
    delete globalThis.mockCloudflareEnv.SUPABASE_SERVICE_ROLE_KEY;
    assert.ok(Math.abs(await db.chapterReplicaExpiry()-Date.now()-60000)<1000);
  }finally{globalThis.fetch=original;globalThis.mockCloudflareEnv.SUPABASE_SERVICE_ROLE_KEY='service-test-key'}
});
