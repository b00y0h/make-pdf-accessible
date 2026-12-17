/**
 * The item drawer's remediation status (ADR-0005 U2): the status is text, a published
 * document links its page, and the open drawer has no axe violations. The pipeline Worker
 * is replaced by a fake fetch answering the decision history.
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { axe, toHaveNoViolations } from 'jest-axe';
import { ItemDrawer } from '../ItemDrawer';
import type { InventoryItem, Remediation } from '@/lib/inventory';

expect.extend(toHaveNoViolations);

const ITEM_ID = '0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const DOC_ID = '77777777-7777-4777-8777-777777777777';
const PAGE_URL = 'https://www.example.edu/catalog/';

const item = (remediation: Remediation | null): InventoryItem => ({
  id: ITEM_ID,
  url: 'https://www.example.edu/files/catalog.pdf',
  title: 'Course catalog',
  page_count: 12,
  byte_size: 1000,
  has_text_layer: true,
  is_tagged: false,
  is_form: false,
  document_class: 'born_digital',
  decision: 'convert_html',
  priority: 1,
  owner: null,
  views_90d: 40,
  inbound_page_count: 3,
  last_seen_at: '2026-12-01T00:00:00Z',
  remediation,
});

const published: Remediation = {
  status: 'published',
  document_id: DOC_ID,
  job_id: '99999999-9999-4999-8999-999999999999',
  publication_url: PAGE_URL,
  verified_at: '2026-12-09T10:00:00.000Z',
};
const remediated: Remediation = {
  status: 'remediated',
  document_id: DOC_ID,
  job_id: '88888888-8888-4888-8888-888888888888',
  publication_url: null,
  verified_at: null,
};

beforeEach(() => {
  global.fetch = jest.fn(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({ decisions: [] })),
    } as Response)
  ) as unknown as typeof fetch;
});

function renderDrawer(remediation: Remediation | null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ItemDrawer item={item(remediation)} onClose={() => {}} />
    </QueryClientProvider>
  );
}

/** The text of the <dd> a <dt> names, in the drawer's facts list. */
function fact(name: string): HTMLElement {
  const term = within(screen.getByRole('dialog')).getByText(name, {
    selector: 'dt',
  });
  const value = term.nextElementSibling as HTMLElement;
  expect(value.tagName).toBe('DD');
  return value;
}

async function settled() {
  await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  await waitFor(() =>
    expect(
      within(screen.getByRole('dialog')).queryByText('Loading…')
    ).toBeNull()
  );
}

describe('ItemDrawer remediation status', () => {
  it('says Published in text and links the published page', async () => {
    renderDrawer(published);
    await settled();
    expect(fact('Status')).toHaveTextContent(/^Published$/);
    const link = within(fact('Published page')).getByRole('link', {
      name: /www\.example\.edu\/catalog/,
    });
    expect(link).toHaveAttribute('href', PAGE_URL);
    // the visible text is the address, and the accessible name starts with it
    expect(link.textContent).toContain(PAGE_URL);
    expect(link).toHaveAccessibleName(`${PAGE_URL} (opens in a new tab)`);
    expect(link).toHaveAttribute('rel', expect.stringContaining('noreferrer'));
  });

  it.each([
    ['remediated', 'Remediated', remediated],
    [
      'in_progress',
      'In progress',
      { ...remediated, status: 'in_progress' } as Remediation,
    ],
    ['unmatched', 'Not remediated yet', null],
  ])(
    'a %s item says "%s" and links no page',
    async (_label, text, remediation) => {
      renderDrawer(remediation);
      await settled();
      expect(fact('Status')).toHaveTextContent(new RegExp(`^${text}$`));
      const dialog = within(screen.getByRole('dialog'));
      expect(dialog.queryByText('Published page')).toBeNull();
      // only the document's own address is a link
      expect(
        dialog.getAllByRole('link').map((a) => a.getAttribute('href'))
      ).toEqual(['https://www.example.edu/files/catalog.pdf']);
    }
  );

  it('shows a status it has no label for as the Worker sent it', async () => {
    renderDrawer({
      ...remediated,
      status: 'archived' as Remediation['status'],
    });
    await settled();
    expect(fact('Status')).toHaveTextContent(/^archived$/);
  });

  it.each([
    ['published', published],
    ['not remediated', null],
  ])('has no axe violations when %s', async (_label, remediation) => {
    const { baseElement } = renderDrawer(remediation);
    await settled();
    // The drawer is a dialog in a portal, outside the render container.
    expect(await axe(baseElement)).toHaveNoViolations();
  });
});
