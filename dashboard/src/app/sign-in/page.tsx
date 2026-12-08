import { redirect } from 'next/navigation';
import { signInPageUrl } from '@/lib/session';

/**
 * People sign in on the auth Worker's page (single sign-on, passwords and
 * two-step codes all live there), then come back here.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { callbackUrl } = await searchParams;
  redirect(signInPageUrl(backTo(callbackUrl)));
}

/** Only paths on the dashboard itself are accepted as the way back. */
function backTo(value: string | string[] | undefined): string {
  const path = Array.isArray(value) ? value[0] : value;
  return path && path.startsWith('/') && !/^\/[\/\\]|\\/.test(path)
    ? path
    : '/dashboard';
}
