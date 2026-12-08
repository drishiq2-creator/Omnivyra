/**
 * @jest-environment jsdom
 *
 * CSV GA (CT 12-08): governance flags became Super-Admin-only (featureFlagWritePolicy). The Enterprise scale panel's
 * flag toggle used to ignore the answer and reload, so a refused change looked like nothing - or like success.
 * A refused or unconfirmed change must be SHOWN on its row.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const EnterpriseScalePanel = require('../../../components/recommendations/tabs/EnterpriseScalePanel').default;

const COMPANY = '00000000-0000-4000-8000-0000000000aa';
const FLAG = { id: 'flag-1', flag_key: 'prospect_import', enabled: false, rollout_percent: null, rollout_cohort: null };
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

function setup(postAnswer: () => Promise<Response>) {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchWithAuth = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    if (init?.method === 'POST') return postAnswer();
    if (url.includes('/feature-flags')) return json(200, { items: [FLAG] });
    return json(200, { items: [], tiles: [], verdicts: [], per_category: [] });
  });
  render(<EnterpriseScalePanel companyId={COMPANY} fetchWithAuth={fetchWithAuth} />);
  return { calls };
}

async function openFlagsAndActivate() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'flags' })); });
  expect(await screen.findByText('prospect_import')).toBeInTheDocument(); // the scenario exists: the flag is listed
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Activate' })); });
}

describe('Enterprise scale panel: a refused flag change is shown, never silent', () => {
  it('RED-FIRST: 403 SUPER_ADMIN_ONLY_FLAG -> "Only a platform admin can change this"', async () => {
    const { calls } = setup(async () => json(403, { error: 'FORBIDDEN_FLAG_KEY', code: 'SUPER_ADMIN_ONLY_FLAG' }));
    await openFlagsAndActivate();
    expect(calls.some((c) => c.method === 'POST')).toBe(true);
    expect(screen.getByTestId('flag-notice-flag-1')).toHaveTextContent('Only a platform admin can change this. Nothing was changed.');
  });

  it('RED-FIRST: a 500 says the change was not saved', async () => {
    setup(async () => json(500, { error: 'Feature flag action failed' }));
    await openFlagsAndActivate();
    expect(screen.getByTestId('flag-notice-flag-1')).toHaveTextContent('The change was not saved (error 500).');
  });

  it('RED-FIRST: no answer says the outcome could not be confirmed (not "failed", not success)', async () => {
    setup(async () => { throw new TypeError('Failed to fetch'); });
    await openFlagsAndActivate();
    expect(screen.getByTestId('flag-notice-flag-1')).toHaveTextContent('could not be confirmed');
  });

  it('RED-FIRST (G N-3): 409 FLAG_NOT_CHANGED says the flag changed or was removed and nothing was changed', async () => {
    setup(async () => json(409, { error: 'FLAG_NOT_CHANGED', code: 'FLAG_NOT_CHANGED' }));
    await openFlagsAndActivate();
    expect(screen.getByTestId('flag-notice-flag-1')).toHaveTextContent('This flag was changed or removed before your change was saved. Nothing was changed.');
  });

  it('CONTROL: a successful change shows no notice', async () => {
    setup(async () => json(200, { ok: true }));
    await openFlagsAndActivate();
    expect(screen.queryByTestId('flag-notice-flag-1')).not.toBeInTheDocument();
  });
});
