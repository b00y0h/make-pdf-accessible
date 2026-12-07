import { describe, expect, it, vi } from 'vitest';
import { ALERT_ROUTES, buildAlert, sendAlert } from '../src/alerts.ts';

const lead = {
  name: 'Jane Doe',
  email: 'jane@state.edu',
  institution: 'Example University',
  role: 'Accessibility coordinator',
  website: 'https://www.example.edu',
  message: 'We would like a pilot.\nThis spring.',
  source: 'pilot',
  consent: true,
};

describe('buildAlert', () => {
  it('summarises a pilot lead with reply-to set to the visitor', () => {
    const alert = buildAlert('lead', lead, 'id-1', 'prod');
    expect(alert?.subject).toBe('Pilot request: Example University');
    expect(alert?.replyTo).toBe('jane@state.edu');
    expect(alert?.text).toContain('Message: We would like a pilot.\nThis spring.');
    expect(alert?.text).toContain('Record id-1');
    expect(alert?.text).not.toContain('consent');
  });

  it('marks non-prod alerts and names site report requests', () => {
    const alert = buildAlert(
      'site_report',
      { site_url: 'https://www.example.edu', email: 'a@college.edu', institution_type: 'College' },
      'id-2',
      'dev'
    );
    expect(alert?.subject).toBe('[dev] Site report request: https://www.example.edu');
  });

  it('escapes HTML and keeps the subject on one line', () => {
    const alert = buildAlert(
      'lead',
      { ...lead, institution: 'Evil <b>U</b>\r\nBcc: x@y.z', source: 'contact' },
      'id-3',
      'prod'
    );
    expect(alert?.subject).not.toMatch(/[\r\n]/);
    expect(alert?.subject.startsWith('Contact request: ')).toBe(true);
    expect(alert?.html).toContain('Evil &#60;b&#62;U&#60;/b&#62;');
    expect(alert?.html).not.toContain('<b>U');
  });

  it('drops a reply-to that is not a plain address', () => {
    expect(buildAlert('lead', { ...lead, email: 'a@b.edu>, c@d.e' }, 'x', 'prod')?.replyTo).toBe(
      undefined
    );
  });

  it('raises no alert for the smoke test and other example.* addresses', () => {
    expect(buildAlert('lead', { ...lead, email: 'smoke-test@example.com' }, 'x', 'prod')).toBeNull();
    expect(buildAlert('lead', { ...lead, email: 'a@mail.example.edu' }, 'x', 'prod')).toBeNull();
  });

  it('ignores bodies that are not objects', () => {
    expect(buildAlert('lead', 'nope', 'x', 'prod')).toBeNull();
  });

  it('covers the two intake routes', () => {
    expect(Object.keys(ALERT_ROUTES).sort()).toEqual([
      '/v1/public/leads',
      '/v1/public/site-report',
    ]);
  });
});

describe('sendAlert', () => {
  const alert = buildAlert('lead', lead, 'id-1', 'prod')!;

  it('sends to every configured recipient', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'm' });
    await sendAlert(
      {
        LEAD_ALERTS: { send } as unknown as SendEmail,
        LEAD_ALERT_FROM: 'leads@mail.example.com',
        LEAD_ALERT_TO: 'a@example.com, b@example.com',
      },
      alert
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        from: { name: 'Make PDF Accessible', email: 'leads@mail.example.com' },
        to: ['a@example.com', 'b@example.com'],
        replyTo: 'jane@state.edu',
      })
    );
  });

  it('does nothing without a binding and swallows send errors', async () => {
    await expect(sendAlert({}, alert)).resolves.toBeUndefined();
    const send = vi.fn().mockRejectedValue(new Error('domain not verified'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await sendAlert(
      { LEAD_ALERTS: { send } as unknown as SendEmail, LEAD_ALERT_FROM: 'f@x.y', LEAD_ALERT_TO: 't@x.y' },
      alert
    );
    expect(log).toHaveBeenCalledWith('lead alert not sent', 'domain not verified');
  });
});
