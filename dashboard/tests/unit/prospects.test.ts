/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { prospectStatus } from '@/components/admin/Prospects';
import { sprintMailto } from '@/components/overview/UpgradePrompt';
import type { Prospect } from '@/lib/admin';

const prospect = (over: Partial<Prospect> = {}): Prospect => ({
  id: 'f1',
  email: 'dean@college.edu',
  site_url: 'https://college.edu',
  host: 'college.edu',
  created_by: 'ops@example.com',
  created_at: '2026-12-17T00:00:00Z',
  expires_at: '2027-03-17T00:00:00Z',
  signed_in_at: null,
  finished_at: null,
  pdfs: null,
  need_work: null,
  need_work_pages: null,
  sign_in_url: 'https://app.test/sign-in?link=1',
  ...over,
});

describe('prospect crawls', () => {
  it('says where the crawl is', () => {
    expect(prospectStatus(prospect())).toBe('Crawling');
    expect(
      prospectStatus(
        prospect({
          finished_at: 'x',
          pdfs: 1,
          need_work: 0,
          need_work_pages: 0,
        })
      )
    ).toBe('Finished: 1 PDF, none need work');
    expect(
      prospectStatus(
        prospect({
          finished_at: 'x',
          pdfs: 1200,
          need_work: 900,
          need_work_pages: 15000,
        })
      )
    ).toBe('Finished: 1,200 PDFs, 900 PDFs (15,000 pages) need work');
  });
});

describe('the Backlog Sprint request', () => {
  it('is an e-mail to us naming the sites and the documents', () => {
    const url = sprintMailto(['college.edu'], 1234);
    expect(url.startsWith('mailto:hello@makepdfaccessible.com?')).toBe(true);
    const params = new URLSearchParams(url.split('?')[1]);
    expect(params.get('subject')).toBe('Backlog Sprint for college.edu');
    expect(params.get('body')).toContain('the 1,234 documents your crawl');
  });
});
