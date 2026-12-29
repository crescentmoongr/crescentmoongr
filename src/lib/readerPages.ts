// The authorization decision stays in the reader/refresh routes. This module
// only selects a verified page snapshot for a short-lived signed grant.
import { getD1ReaderSnapshot, revokeReaderSnapshot, type ReaderPageGrant } from './d1Replica';
import { getPublicChapterPages, getLiveReaderPages, supabaseRpc, type ChapterPage } from './supabase';

export function imageManifestInput(pages: Pick<ChapterPage,'id'|'page_number'|'object_key'>[]): string {
  const ids=new Set<number>();
  const sorted=[...pages].sort((a,b)=>Number(a.id)-Number(b.id));
  const encoder=new TextEncoder();
  return sorted.map(p=>{
    const id=Number(p.id);
    if(!Number.isSafeInteger(id)||id<=0||ids.has(id)||!Number.isSafeInteger(Number(p.page_number))||Number(p.page_number)<1||typeof p.object_key!=='string'||!p.object_key)
      throw Error('Danh sách ảnh không hợp lệ.');
    ids.add(id);
    const key=Array.from(encoder.encode(p.object_key),b=>b.toString(16).padStart(2,'0')).join('');
    return id+':'+Number(p.page_number)+':'+key;
  }).join('\n');
}
export async function imageManifestDigest(pages: Pick<ChapterPage,'id'|'page_number'|'object_key'>[]) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(imageManifestInput(pages)));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}

type ReaderPageSet={pages:ChapterPage[];grant:ReaderPageGrant|null};

// epoch must be captured BEFORE the caller checks published series/chapter
// and member/password access. A writer started during any of these steps
// invalidates the entire grant, not just the page mapping.
export async function loadReaderPageSet(seriesId:string,chapterId:string,accessType:string,epoch:number|null):Promise<ReaderPageSet>{
  if(epoch!==null){
    let snapshot=await getD1ReaderSnapshot<ChapterPage>(chapterId,epoch);
    if(!snapshot){
      // Existing lazy copy + diff/lease machinery, only on cold/expired cache.
      await getPublicChapterPages(chapterId);
      snapshot=await getD1ReaderSnapshot<ChapterPage>(chapterId,epoch);
    }
    if(snapshot){
      let digest:string|null|undefined;
      try{
        digest=await supabaseRpc<string|null>('cm_reader_chapter_manifest',{
          p_series_id:seriesId,p_chapter_id:chapterId,p_access_type:accessType
        });
      }catch{/* Optional SQL absent/unavailable: verify the batch from source instead. */}
      if(digest===null){
        await revokeReaderSnapshot(chapterId,snapshot.grant);
        throw Error('Chapter không còn được phép đọc.');
      }
      let candidate:string;
      try{candidate=await imageManifestDigest(snapshot.pages)}
      catch{
        await revokeReaderSnapshot(chapterId,snapshot.grant);
        return {pages:await getLiveReaderPages(chapterId),grant:null};
      }
      if(typeof digest==='string'&&digest===candidate)
        return {pages:snapshot.pages,grant:snapshot.grant};
      // Even without the optional digest RPC, one live list verifies the
      // complete batch (not one RPC per image). Do not accept mismatched keys.
      const live=await getLiveReaderPages(chapterId);
      if(typeof digest!=='string'&&await imageManifestDigest(live)===candidate)
        return {pages:snapshot.pages,grant:snapshot.grant};
      await revokeReaderSnapshot(chapterId,snapshot.grant);
      return {pages:live,grant:null};
    }
  }
  // Disabled, unavailable, concurrent write or mismatched source: no D1 grant.
  // The image endpoint verifies live authorization and relation for this mode.
  return {pages:await getLiveReaderPages(chapterId),grant:null};
}
