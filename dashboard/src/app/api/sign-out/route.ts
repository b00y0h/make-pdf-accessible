import { NextRequest, NextResponse } from 'next/server';
import { authServiceUrl, dashboardOrigin } from '@/lib/session';

/**
 * Signs out on the auth Worker and passes its cookie-clearing headers back,
 * so the session cookie (shared with the dashboard) goes away here too.
 */
export async function POST(request: NextRequest) {
  const cookie = request.headers.get('cookie');
  const response = NextResponse.json({ success: true });
  if (!cookie) return response;
  const answer = await fetch(`${authServiceUrl()}/api/auth/sign-out`, {
    method: 'POST',
    headers: {
      cookie,
      'content-type': 'application/json',
      // The auth Worker accepts sign-out only from its trusted origins, and
      // the dashboard's origin is one of them.
      origin: dashboardOrigin(),
    },
    body: '{}',
    cache: 'no-store',
  });
  if (!answer.ok) {
    return NextResponse.json(
      { error_code: 'SIGN_OUT_FAILED', message: 'could not sign out' },
      { status: 502 }
    );
  }
  for (const setCookie of answer.headers.getSetCookie()) {
    response.headers.append('set-cookie', setCookie);
  }
  return response;
}
