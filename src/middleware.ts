import { defineMiddleware } from 'astro:middleware';
import { PRIMARY_ORIGIN, LEGACY_HOSTS, MIGRATION_END, MIGRATION_PATH, legacyTransfer, receiveTransfer } from './lib/domainMigration';

export const onRequest = defineMiddleware(async (context, next) => {
  const url = new URL(context.request.url);
  const host = url.hostname.toLowerCase();
  const method = context.request.method;
  const legacy = LEGACY_HOSTS.includes(host);
  const active = Date.now() < MIGRATION_END;
  if (host === new URL(PRIMARY_ORIGIN).hostname && url.pathname === MIGRATION_PATH && method === 'GET') return receiveTransfer();
  if (legacy || host === 'read.crescentmoonmanga.workers.dev') {
    const target = new URL(PRIMARY_ORIGIN);
    target.pathname = url.pathname;
    target.search = url.search;
    if (legacy && active) {
      const dest = context.request.headers.get('sec-fetch-dest');
      const accept = context.request.headers.get('accept') || '';
      const navigation = method === 'GET' && (dest === 'document' || (!dest && accept.includes('text/html')));
      if (navigation && !url.pathname.startsWith('/api/')) return legacyTransfer();
      // Keep existing tabs, images and API requests working during the transition.
      return next();
    }
    if (method !== 'GET' && method !== 'HEAD') return new Response('Please reopen the website at '+PRIMARY_ORIGIN, {status:409,headers:{'Cache-Control':'no-store'}});
    return Response.redirect(target.toString(), 301);
  }
  return next();
});
