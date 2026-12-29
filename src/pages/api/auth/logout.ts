import type { APIRoute } from 'astro';
import { clearAuthCookies, getSession, revokeSession } from '../../../lib/auth';
import { clearReaderSession } from '../../../lib/readerSecurity';
export const prerender = false;
export const POST: APIRoute = async ({ cookies, redirect }) => {
  const session = await getSession(cookies);
  if (session) await revokeSession(session.token);
  clearAuthCookies(cookies);
  clearReaderSession(cookies);
  return redirect('/login?success=' + encodeURIComponent('Đã đăng xuất.'));
};
