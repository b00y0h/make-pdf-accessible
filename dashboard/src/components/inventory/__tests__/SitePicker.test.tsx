/**
 * The site picker's output preference: the per-site override of the HTML-first default
 * (ADR-0005). The pipeline Worker is replaced by a fake fetch, so the request the
 * dashboard sends through src/lib/inventory.ts is checked too.
 */
import React from 'react';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { axe, toHaveNoViolations } from 'jest-axe';
import { SitePicker } from '../SitePicker';
import type { Site } from '@/lib/inventory';

expect.extend(toHaveNoViolations);

const SITE_ID = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';

const site = (overrides: Partial<Site> = {}): Site => ({
  id: SITE_ID,
  name: 'Main site',
  base_url: 'https://www.example.edu',
  status: 'active',
  schedule: null,
  next_crawl_at: null,
  last_crawled_at: null,
  output_preference: 'rules',
  ...overrides,
});

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

let stored: Site;
let sent: Sent[];
let failPatch: boolean;

function reply(status: number, body: unknown) {
  return Promise.resolve({
    ok: status < 400,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response);
}

beforeEach(() => {
  stored = site();
  sent = [];
  failPatch = false;
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace('/api/pipeline', '');
    const method = init?.method ?? 'GET';
    sent.push({
      method,
      path,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (method === 'PATCH') {
      if (failPatch)
        return reply(500, {
          error_code: 'ERROR',
          message: 'The server could not save it.',
        });
      stored = { ...stored, ...(JSON.parse(String(init!.body)) as object) };
      return reply(200, { site: stored, triage: null });
    }
    return reply(200, { site: stored, last_crawl: null });
  }) as unknown as typeof fetch;
});

function renderPicker() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SitePicker
        sites={[stored]}
        siteId={SITE_ID}
        onChange={() => {}}
        showCrawl
      />
    </QueryClientProvider>
  );
}

async function loaded() {
  const select = screen.getByLabelText('Documents on this site');
  await waitFor(() => expect(select).toBeEnabled());
  return select as HTMLSelectElement;
}

const patches = () => sent.filter((s) => s.method === 'PATCH');

describe('SitePicker output preference', () => {
  it('has a visible label and the three choices, showing the stored one', async () => {
    stored = site({ output_preference: 'remediate_pdf' });
    renderPicker();
    const select = await loaded();
    expect(screen.getByText('Documents on this site').tagName).toBe('LABEL');
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => [(o as HTMLOptionElement).value, o.textContent])
    ).toEqual([
      ['rules', 'Use the triage rules'],
      ['convert_html', 'Prefer accessible web pages'],
      ['remediate_pdf', 'Keep as PDF'],
    ]);
    expect(select.value).toBe('remediate_pdf');
    expect(
      screen.getByRole('button', { name: 'Save document output' })
    ).toBeEnabled();
  });

  it('saves only when asked, and announces the saved choice', async () => {
    renderPicker();
    const select = await loaded();
    // Moving through the options (arrow keys fire change) saves nothing yet.
    fireEvent.change(select, { target: { value: 'remediate_pdf' } });
    fireEvent.change(select, { target: { value: 'convert_html' } });
    expect(patches()).toEqual([]);

    const button = screen.getByRole('button', {
      name: 'Save document output',
    });
    // A native submit would reload the page: the form must cancel it. The listener
    // keeps the submit event, and React's handler has run by the time click returns.
    const submits: Event[] = [];
    select.form!.addEventListener('submit', (event) => submits.push(event));
    await act(async () => {
      fireEvent.click(button);
    });
    expect(submits).toHaveLength(1);
    expect(submits[0]!.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'Documents on this site: Prefer accessible web pages.'
      )
    );
    expect(patches()).toEqual([
      {
        method: 'PATCH',
        path: `/v1/sites/${SITE_ID}`,
        body: { output_preference: 'convert_html' },
      },
    ]);
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
    expect(select.value).toBe('convert_html');
  });

  it('works from the keyboard: submitting the form saves and focus stays put', async () => {
    renderPicker();
    const select = await loaded();
    const button = screen.getByRole('button', {
      name: 'Save document output',
    });
    // Both are native controls in the tab order, inside one form.
    expect(select.tabIndex).toBe(0);
    expect(button.tabIndex).toBe(0);
    expect(button).toHaveAttribute('type', 'submit');
    expect(select.form).toBe(button.closest('form'));

    select.focus();
    fireEvent.change(select, { target: { value: 'remediate_pdf' } });
    // Enter or Space on the Save button submits the form (jsdom does not turn a key
    // press into a submit, so the submit is fired directly). The form cancels the native
    // submit, which would otherwise reload the page: fireEvent returns false.
    let notCancelled = true;
    await act(async () => {
      notCancelled = fireEvent.submit(select.form!);
    });
    expect(notCancelled).toBe(false);
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'Documents on this site: Keep as PDF.'
      )
    );
    expect(patches()).toHaveLength(1);
    expect(document.activeElement).toBe(select);
    expect(select).toBeEnabled();
    expect(button).toBeEnabled();
  });

  it('announces the value the server stored', async () => {
    renderPicker();
    const select = await loaded();
    fireEvent.change(select, { target: { value: 'convert_html' } });
    stored = { ...stored, output_preference: 'rules' };
    // The server answers with what it stored, not what was asked.
    (global.fetch as jest.Mock).mockImplementationOnce(() =>
      reply(200, { site: stored, triage: null })
    );
    await act(async () => {
      fireEvent.submit(select.form!);
    });
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'Documents on this site: Use the triage rules.'
      )
    );
  });

  it('ignores a second submit while a save is running', async () => {
    renderPicker();
    const select = await loaded();
    fireEvent.change(select, { target: { value: 'convert_html' } });
    let finish: () => void = () => {};
    const real = global.fetch as jest.Mock;
    const original = real.getMockImplementation()!;
    real.mockImplementation((input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'PATCH'
        ? new Promise((resolve) => {
            finish = () => resolve(original(input, init));
          })
        : original(input, init)
    );
    await act(async () => {
      fireEvent.submit(select.form!);
    });
    await act(async () => {
      fireEvent.submit(select.form!);
    });
    expect(patches()).toHaveLength(0); // the fake records a PATCH when it answers
    expect(
      real.mock.calls.filter(([, init]) => init?.method === 'PATCH')
    ).toHaveLength(1);
    await act(async () => finish());
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'Documents on this site: Prefer accessible web pages.'
      )
    );

    // Once that save is done, the next one goes through.
    real.mockImplementation(original);
    fireEvent.change(select, { target: { value: 'remediate_pdf' } });
    await act(async () => {
      fireEvent.submit(select.form!);
    });
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'Documents on this site: Keep as PDF.'
      )
    );
    expect(patches().map((p) => p.body)).toEqual([
      { output_preference: 'convert_html' },
      { output_preference: 'remediate_pdf' },
    ]);
  });

  it('says so when the save fails', async () => {
    failPatch = true;
    renderPicker();
    const select = await loaded();
    fireEvent.change(select, { target: { value: 'convert_html' } });
    await act(async () => {
      fireEvent.submit(select.form!);
    });
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'The server could not save it.'
      )
    );
  });

  it('wraps instead of scrolling sideways at narrow widths (SC 1.4.10)', async () => {
    renderPicker();
    const select = await loaded();
    const form = select.form!;
    // The crawl row and the output form wrap, and the select may shrink to the row's
    // width. Measured in Chromium at 320px: see build.md, Accessibility.
    expect(form.parentElement).toHaveClass(
      'flex-wrap',
      'min-w-0',
      'max-w-full'
    );
    expect(form).toHaveClass('flex-wrap', 'min-w-0', 'max-w-full');
    expect(select.parentElement).toHaveClass('min-w-0', 'max-w-full');
    expect(select).toHaveClass('max-w-full');
  });

  it('announces a repeated save again', async () => {
    renderPicker();
    const select = await loaded();
    const status = screen.getByRole('status');
    await act(async () => {
      fireEvent.submit(select.form!);
    });
    await waitFor(() =>
      expect(status).toHaveTextContent(
        'Documents on this site: Use the triage rules.'
      )
    );
    // The same text again would not be read out: the region is emptied first.
    const seen: string[] = [];
    const observer = new MutationObserver(() =>
      seen.push(status.textContent ?? '')
    );
    observer.observe(status, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    await act(async () => {
      fireEvent.submit(select.form!);
    });
    await waitFor(() => expect(patches()).toHaveLength(2));
    await waitFor(() =>
      expect(status).toHaveTextContent(
        'Documents on this site: Use the triage rules.'
      )
    );
    observer.disconnect();
    expect(seen).toContain('');
  });

  it('has no axe violations, before and after a save', async () => {
    const { container } = renderPicker();
    const select = await loaded();
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.change(select, { target: { value: 'convert_html' } });
    await act(async () => {
      fireEvent.submit(select.form!);
    });
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'Prefer accessible web pages'
      )
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
