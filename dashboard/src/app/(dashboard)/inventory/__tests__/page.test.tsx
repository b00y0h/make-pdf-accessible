/**
 * The Inventory table's remediation status (ADR-0005 U2): a Status column in text and a
 * labelled filter that asks the pipeline Worker for ?remediation=. The Worker is replaced
 * by a fake fetch, so the request the page sends through src/lib/inventory.ts is checked.
 */
import React from 'react';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { axe, toHaveNoViolations } from 'jest-axe';
import InventoryPage from '../page';
import type { InventoryItem, Remediation, Site } from '@/lib/inventory';

expect.extend(toHaveNoViolations);

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  usePathname: () => '/inventory',
  useSearchParams: () => new URLSearchParams(),
}));

const SITE_ID = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';
const DOC_ID = '77777777-7777-4777-8777-777777777777';

const site: Site = {
  id: SITE_ID,
  name: 'Main site',
  base_url: 'https://www.example.edu',
  status: 'active',
  schedule: null,
  next_crawl_at: null,
  last_crawled_at: null,
  output_preference: 'rules',
};

const remediation = (status: Remediation['status']): Remediation => ({
  status,
  document_id: DOC_ID,
  job_id: null,
  publication_url:
    status === 'published' ? 'https://www.example.edu/catalog/' : null,
  verified_at: status === 'published' ? '2026-12-09T10:00:00.000Z' : null,
});

const item = (
  n: number,
  title: string,
  r: Remediation | null
): InventoryItem => ({
  id: `0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4${n}`,
  url: `https://www.example.edu/files/${n}.pdf`,
  title,
  page_count: n,
  byte_size: 1000,
  has_text_layer: true,
  is_tagged: false,
  is_form: false,
  document_class: 'born_digital',
  decision: 'convert_html',
  priority: 1,
  owner: null,
  views_90d: null,
  inbound_page_count: 1,
  last_seen_at: '2026-12-01T00:00:00Z',
  remediation: r,
});

const ITEMS = [
  item(1, 'Catalog', remediation('published')),
  item(2, 'Handbook', remediation('remediated')),
  item(3, 'Minutes', remediation('in_progress')),
  item(4, 'Flyer', null),
];

let inventoryRequests: URLSearchParams[];

function reply(body: unknown) {
  return Promise.resolve({
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response);
}

beforeEach(() => {
  inventoryRequests = [];
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = new URL(
      String(input).replace('/api/pipeline', ''),
      'https://x.test'
    );
    if (url.pathname === '/v1/sites') return reply({ sites: [site] });
    if (url.pathname === `/v1/sites/${SITE_ID}`)
      return reply({ site, last_crawl: null });
    if (url.pathname === `/v1/sites/${SITE_ID}/inventory`) {
      inventoryRequests.push(url.searchParams);
      const filter = url.searchParams.get('remediation');
      return reply({
        items: filter
          ? ITEMS.filter((i) => (i.remediation?.status ?? 'none') === filter)
          : ITEMS,
        next_cursor: null,
      });
    }
    return reply({});
  }) as unknown as typeof fetch;
});

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <InventoryPage />
    </QueryClientProvider>
  );
}

/** Each body row's title and Status cell text, located by the Status header's column. */
async function statuses(): Promise<string[][]> {
  const table = await screen.findByRole('table');
  const headers = within(table).getAllByRole('columnheader');
  const column = headers.findIndex((h) => h.textContent === 'Status');
  expect(column).toBeGreaterThan(-1);
  const rows = within(table).getAllByRole('row').slice(1);
  return rows.map((row) => {
    const cells = within(row).getAllByRole('cell');
    return [
      within(cells[0]!).getByRole('button').textContent ?? '',
      cells[column]!.textContent ?? '',
    ];
  });
}

describe('Inventory remediation status', () => {
  it('shows each item’s status as text in a Status column', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Catalog')).toBeVisible());
    const rows = await statuses();
    expect(
      rows.map(([title, status]) => [title!.split('https')[0], status])
    ).toEqual([
      ['Catalog', 'Published'],
      ['Handbook', 'Remediated'],
      ['Minutes', 'In progress'],
      ['Flyer', 'Not remediated yet'],
    ]);
  });

  it('filters by status with a labelled select, asking the Worker', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Catalog')).toBeVisible());
    const select = screen.getByLabelText(
      'Remediation status'
    ) as HTMLSelectElement;
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => [(o as HTMLOptionElement).value, o.textContent])
    ).toEqual([
      ['', 'All'],
      ['published', 'Published'],
      ['remediated', 'Remediated'],
      ['in_progress', 'In progress'],
      ['none', 'Not remediated yet'],
    ]);
    expect(inventoryRequests.at(-1)?.has('remediation')).toBe(false);

    fireEvent.change(select, { target: { value: 'published' } });
    await waitFor(() =>
      expect(inventoryRequests.at(-1)?.get('remediation')).toBe('published')
    );
    await waitFor(() => expect(screen.queryByText('Handbook')).toBeNull());
    expect(await statuses()).toHaveLength(1);

    fireEvent.change(select, { target: { value: 'none' } });
    await waitFor(() =>
      expect(inventoryRequests.at(-1)?.get('remediation')).toBe('none')
    );
    await waitFor(() => expect(screen.getByText('Flyer')).toBeVisible());
  });

  it('has no axe violations in the filters and the table', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Catalog')).toBeVisible());
    const select = screen.getByLabelText('Remediation status');
    expect(
      await axe(select.closest('div')!.parentElement!)
    ).toHaveNoViolations();
    expect(await axe(screen.getByRole('table'))).toHaveNoViolations();
  });
});
