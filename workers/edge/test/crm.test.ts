import { describe, expect, it, vi } from 'vitest';
import { companyDomain, noteFor, sendToCrm, splitName } from '../src/crm.ts';

const lead = {
  name: 'Jane Q Doe',
  email: 'jane@state.edu',
  institution: 'State University',
  role: 'Accessibility coordinator',
  website: 'https://www.state.edu/about',
  message: 'Pilot please.',
  source: 'pilot',
  consent: true,
};

const ok = (recordId: string) =>
  new Response(JSON.stringify({ data: { id: { record_id: recordId } } }), { status: 200 });

describe('companyDomain', () => {
  it('prefers the website, then a non-freemail email domain', () => {
    expect(companyDomain(lead)).toBe('state.edu');
    expect(companyDomain({ site_url: 'https://WWW.College.edu/' })).toBe('college.edu');
    expect(companyDomain({ email: 'a@college.edu' })).toBe('college.edu');
    expect(companyDomain({ email: 'a@gmail.com' })).toBeUndefined();
  });
});

describe('splitName', () => {
  it('splits off the last word as the last name', () => {
    expect(splitName('Jane Q Doe')).toEqual({
      first_name: 'Jane Q',
      last_name: 'Doe',
      full_name: 'Jane Q Doe',
    });
    expect(splitName('Cher')).toEqual({ first_name: 'Cher', last_name: '', full_name: 'Cher' });
  });
});

describe('noteFor', () => {
  it('titles the note by form and lists what the visitor sent', () => {
    const note = noteFor({ kind: 'lead', recordId: 'r1', body: lead });
    expect(note.title).toBe('Pilot request (website)');
    expect(note.content).toContain('Message: Pilot please.');
    expect(note.content).toContain('record r1');
  });
});

describe('sendToCrm', () => {
  it('upserts the company, then the person linked to it, then adds a note', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(ok('company-1'))
      .mockResolvedValueOnce(ok('person-1'))
      .mockResolvedValueOnce(ok('note-1'));
    await sendToCrm({ ATTIO_API_KEY: 'tok' }, { kind: 'lead', recordId: 'r1', body: lead }, fetcher);

    expect(fetcher).toHaveBeenCalledTimes(3);
    const calls = fetcher.mock.calls.map(([url, init]) => ({
      url,
      method: init.method,
      auth: init.headers.authorization,
      data: JSON.parse(init.body).data,
    }));
    expect(calls[0]).toMatchObject({
      url: 'https://api.attio.com/v2/objects/companies/records?matching_attribute=domains',
      method: 'PUT',
      auth: 'Bearer tok',
      data: { values: { domains: ['state.edu'], name: 'State University' } },
    });
    expect(calls[1]?.url).toContain('/objects/people/records?matching_attribute=email_addresses');
    expect(calls[1]?.data.values).toMatchObject({
      email_addresses: ['jane@state.edu'],
      job_title: 'Accessibility coordinator',
      company: [{ target_object: 'companies', target_record_id: 'company-1' }],
    });
    expect(calls[2]).toMatchObject({
      url: 'https://api.attio.com/v2/notes',
      method: 'POST',
      data: { parent_object: 'people', parent_record_id: 'person-1', format: 'plaintext' },
    });
  });

  it('skips the company for a freemail visitor with no website', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(ok('person-1')).mockResolvedValueOnce(ok('n'));
    await sendToCrm(
      { ATTIO_API_KEY: 'tok' },
      { kind: 'lead', recordId: 'r', body: { email: 'a@gmail.com', name: 'A', source: 'contact' } },
      fetcher
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetcher.mock.calls[0]![1].body).data.values.company).toBeUndefined();
  });

  it('does nothing without a token and logs failures without visitor data', async () => {
    const fetcher = vi.fn();
    await sendToCrm({}, { kind: 'lead', recordId: 'r', body: lead }, fetcher);
    expect(fetcher).not.toHaveBeenCalled();

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ code: 'invalid_token' }), { status: 401 }));
    await sendToCrm({ ATTIO_API_KEY: 'bad' }, { kind: 'lead', recordId: 'r', body: lead }, failing);
    expect(log).toHaveBeenCalledWith(
      'crm: lead not sent',
      'PUT /objects/companies/records 401 invalid_token'
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('jane@state.edu');
  });
});
