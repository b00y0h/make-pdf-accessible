import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { sessionFromHeaders, signInPageUrl } from '@/lib/session';

// Routes that require authentication
const protectedRoutes = [
  '/dashboard',
  '/queue',
  '/documents',
  '/reports',
  '/settings',
  '/admin',
  '/upload',
  '/alt-text',
  '/review',
  '/inventory',
  '/triage',
  '/plan',
];

// Routes that require admin role
const adminRoutes = ['/admin'];

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Handle CORS for API routes
  if (pathname.startsWith('/api/')) {
    const response = NextResponse.next();

    // Allow requests from the marketing site
    const origin = request.headers.get('origin');
    if (
      origin === 'http://localhost:3000' ||
      origin === 'https://localhost:3000'
    ) {
      response.headers.set('Access-Control-Allow-Origin', origin);
      response.headers.set('Access-Control-Allow-Credentials', 'true');
      response.headers.set(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, DELETE, OPTIONS'
      );
      response.headers.set(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization'
      );
    }

    // Handle preflight requests
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 200, headers: response.headers });
    }

    return response;
  }

  // Skip middleware for Next.js internals
  if (pathname.startsWith('/_next/')) {
    return NextResponse.next();
  }

  // Check if the route needs protection
  const isProtectedRoute = protectedRoutes.some((route) =>
    pathname.startsWith(route)
  );
  const isAdminRoute = adminRoutes.some((route) => pathname.startsWith(route));

  if (!isProtectedRoute) {
    return NextResponse.next();
  }

  const back = pathname + request.nextUrl.search;
  let session;
  try {
    // The auth Worker says who this is (lib/session.ts).
    session = await sessionFromHeaders(request.headers);
  } catch (error) {
    console.error('Middleware session check failed:', error);
    return new NextResponse('Sign-in is unavailable. Try again shortly.', {
      status: 503,
      headers: { 'retry-after': '30' },
    });
  }

  if (!session) {
    return NextResponse.redirect(signInPageUrl(back));
  }

  // Platform admin screens are for the operators in DASHBOARD_ADMIN_EMAILS.
  if (isAdminRoute && session.user.role !== 'admin') {
    return NextResponse.redirect(new URL('/dashboard', request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    // Match all routes including API, but exclude static assets
    '/((?!_next/static|_next/image|favicon.ico|public).*)',
  ],
};
