// Only allowlisted public data is passed here. Never cache account/session/authorization data.
// Supabase is the authoritative copy; KV is a disposable read replica with bounded age.
export interface PublicKV {
  get(key:string, options:{type:'text';cacheTtl:number}):Promise<string|null>;
  put(key:string, value:string, options:{expirationTtl:number}):Promise<void>;
  delete(key:string):Promise<void>;
}
const prefix='cm:public:v1:';
const keyOf=(key:string)=>prefix+key;
const cacheOptions={type:'text' as const,cacheTtl:30};
export async function readReplica<T>(kv:PublicKV|undefined,key:string,ttl:number,load:()=>Promise<T>):Promise<T>{
  if(!kv)return load();
  try{
    const raw=await kv.get(keyOf(key),cacheOptions);
    if(raw!==null){
      const entry=JSON.parse(raw);
      if(entry?.v===1&&Number.isFinite(entry.until)&&entry.until>Date.now()&&Object.hasOwn(entry,'data'))return entry.data as T;
    }
  }catch{/* unavailable or corrupted: use Supabase */}
  const started=Date.now();
  const data=await load(); // Never cache failed requests.
  try{await writeReplica(kv,key,ttl,data,started)}catch{/* still serve authoritative data */}
  return data;
}
export async function writeReplica<T>(kv:PublicKV,key:string,ttl:number,data:T,started=Date.now()){
  const value=JSON.stringify({v:1,until:started+ttl*1000,data});
  if(new TextEncoder().encode(value).byteLength>20*1024*1024)throw Error('Dữ liệu vượt giới hạn cache an toàn.');
  await kv.put(keyOf(key),value,{expirationTtl:Math.max(60,ttl)});
}
export async function forgetReplica(kv:PublicKV|undefined,keys:string[]){
  if(!kv)return;
  await Promise.all([...new Set(keys)].map(async key=>{try{await kv.delete(keyOf(key))}catch{/* expiry is the backstop */}}));
}
export async function replicaPresent(kv:PublicKV,key:string){
  try{const raw=await kv.get(keyOf(key),cacheOptions);if(raw===null)return false;const e=JSON.parse(raw);return e?.v===1&&e.until>Date.now()&&Object.hasOwn(e,'data')}catch{return false}
}
