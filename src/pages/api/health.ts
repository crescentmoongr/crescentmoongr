import type { APIRoute } from 'astro';
import { d1Bound } from '../../lib/d1Replica';
import { env } from 'cloudflare:workers';
import { getSeriesList, hasPublicKV } from '../../lib/supabase';

export const prerender = false;
export const GET: APIRoute = async () => {
  try {
    const series = await getSeriesList(true);
    return new Response(JSON.stringify({ ok: true, supabase: true, kv_binding: hasPublicKV(), d1_binding: d1Bound(), r2_binding: Boolean(env.MANGA_STORAGE), series_count: series.length }), {
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  } catch (error) {
    return new Response(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'Unknown error' }), {
      status: 500,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
};
