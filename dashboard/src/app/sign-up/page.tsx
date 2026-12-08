import { redirect } from 'next/navigation';
import { signInPageUrl } from '@/lib/session';

export const dynamic = 'force-dynamic';

/** New accounts are made on the auth Worker's page too (see ../sign-in). */
export default function SignUpPage() {
  redirect(signInPageUrl('/dashboard', { signUp: true }));
}
