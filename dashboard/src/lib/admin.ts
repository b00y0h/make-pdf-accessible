/**
 * The platform operators' user admin (workers/auth admin.ts), through the
 * /api/pipeline proxy. The auth Worker checks that the caller is an operator
 * with two-step sign-in on; the dashboard's own check only hides the screen.
 */
import { call } from '@/lib/inventory';

export interface AdminMembership {
  tenantId: string;
  name: string;
  slug: string;
  plan: string;
  role: string;
  since: string;
}

export interface AdminUser {
  id: string;
  email: string;
  name: string | null;
  createdAt: string;
  lastLoginAt: string | null;
  emailVerified: boolean;
  twoFactor: boolean;
  activeSessions: number;
  memberships: AdminMembership[];
  signInMethods?: string[];
}

export interface AdminOverview {
  days: number;
  since: string;
  users: number;
  new_users: number;
  tenants: number;
  documents: number;
  jobs: { status: string; jobs: number; pages: number }[];
  usage: {
    stage: string;
    meter: string;
    model: string;
    quantity: number;
  }[];
  recent_jobs: {
    id: string;
    status: string;
    page_count: number | null;
    created_at: string;
    tenant: string | null;
  }[];
}

export const adminApi = {
  overview: (days = 30) =>
    call<AdminOverview>(`/v1/admin/overview?days=${days}`),
  users: (params: { q?: string; offset?: number }) => {
    const search = new URLSearchParams();
    if (params.q) search.set('q', params.q);
    if (params.offset) search.set('offset', String(params.offset));
    const text = search.toString();
    return call<{ users: AdminUser[]; nextOffset: number | null }>(
      `/v1/admin/users${text ? `?${text}` : ''}`
    );
  },
  user: (id: string) =>
    call<{ user: AdminUser }>(`/v1/admin/users/${id}`).then((b) => b.user),
  signOut: (id: string) =>
    call<{ ended: number }>(`/v1/admin/users/${id}/sign-out`, {
      method: 'POST',
      body: '{}',
    }),
};

/** A crawl an operator ran for a prospect (workers/pipeline prospects.ts). */
export interface Prospect {
  id: string;
  email: string;
  site_url: string;
  host: string;
  created_by: string | null;
  created_at: string;
  expires_at: string;
  /** When the prospect first signed in with their e-mailed link. */
  signed_in_at: string | null;
  /** When the crawl finished. */
  finished_at: string | null;
  pdfs: number | null;
  need_work: number | null;
  need_work_pages: number | null;
  /** The link to send the prospect: sign-in by e-mailed link, back to the crawl. */
  sign_in_url: string;
}

export const prospectsApi = {
  list: () =>
    call<{ prospects: Prospect[] }>('/v1/prospects').then((b) => b.prospects),
  start: (body: { email: string; site_url: string; max_pages?: number }) =>
    call<{ prospect: Prospect; sign_in_url: string }>('/v1/prospects', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};
