import { NextRequest, NextResponse } from 'next/server';
import { sessionFromHeaders } from '@/lib/session';

/** Who is signed in, for the dashboard's own pages (see lib/session.ts). */
export async function GET(request: NextRequest) {
  try {
    const session = await sessionFromHeaders(request.headers);
    if (!session) {
      return NextResponse.json(
        { error_code: 'UNAUTHENTICATED', message: 'not signed in' },
        { status: 401, headers: { 'cache-control': 'no-store' } }
      );
    }
    return NextResponse.json(session, {
      headers: { 'cache-control': 'no-store' },
    });
  } catch (error) {
    console.error('session check failed:', error);
    return NextResponse.json(
      { error_code: 'AUTH_UNAVAILABLE', message: 'sign-in is unavailable' },
      { status: 503 }
    );
  }
}
