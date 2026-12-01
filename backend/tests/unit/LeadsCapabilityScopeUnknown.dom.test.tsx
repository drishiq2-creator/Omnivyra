/**
 * @jest-environment jsdom
 *
 * WP F3 (SH-8): the Active Leads capability panel shows an UNKNOWN grant as a human, still-blocking item -
 * never the raw `scope_unknown:<scopes>` blocker string. `scope_insufficient:` keeps its existing label.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('../../../components/recommendations/tabs/ListeningConfigurationDialog', () => ({
  __esModule: true,
  default: () => null,
}));

import LeadsCapabilityStatusPanel from '../../../components/recommendations/tabs/LeadsCapabilityStatusPanel';

const CO_A = 'company-A';
const CO_B = 'company-B';

function bucket(platform: string, blockers: string[]) {
  return {
    platform,
    state: 'listening_active',
    capabilities: [{ capability: 'listen', enabled: true, status: 'active', granted_at: '2026-11-01T00:00:00Z', consent_record_age_days: 1 }],
    monitoring_ready: false,
    monitoring_blockers: blockers,
    health: null,
  };
}

/** fetchWithAuth answering per company id (tenant pairing). */
function fetchFor(byCompany: Record<string, ReturnType<typeof bucket>[]>) {
  return jest.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://x.test');
    const companyId = url.searchParams.get('companyId') ?? '';
    const all = byCompany[companyId] ?? [];
    const body = { companyId, all_platforms: all, buckets: { connected: [], available_for_listening: [], listening_enabled: all } };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response;
  });
}

describe('LeadsCapabilityStatusPanel: scope blocker labels', () => {
  it('scope_unknown:<scopes> renders a human blocking label, never the raw code', async () => {
    render(<LeadsCapabilityStatusPanel companyId={CO_A} fetchWithAuth={fetchFor({ [CO_A]: [bucket('twitter', ['scope_unknown:tweet.read'])] })} />);
    const chip = await screen.findByText('Scope not confirmed by provider; reconnect to verify');
    expect(chip).toBeInTheDocument();
    expect(chip).toHaveAttribute('title', 'scope_unknown:tweet.read'); // still the blocker chip (code kept as tooltip)
    expect(screen.queryByText('scope_unknown:tweet.read')).not.toBeInTheDocument();
    expect(screen.queryByText('Ready')).not.toBeInTheDocument(); // still blocking
  });

  it('control: scope_insufficient:<scopes> keeps its existing "Scope insufficient" label', async () => {
    render(<LeadsCapabilityStatusPanel companyId={CO_A} fetchWithAuth={fetchFor({ [CO_A]: [bucket('twitter', ['scope_insufficient:tweet.read'])] })} />);
    expect(await screen.findByText('Scope insufficient')).toHaveAttribute('title', 'scope_insufficient:tweet.read');
    expect(screen.queryByText('Scope not confirmed by provider; reconnect to verify')).not.toBeInTheDocument();
  });

  it("tenant: company A's panel shows only A's blockers (B's unknown grant never appears)", async () => {
    const fetchWithAuth = fetchFor({
      [CO_A]: [bucket('twitter', ['scope_insufficient:tweet.read'])],
      [CO_B]: [bucket('twitter', ['scope_unknown:tweet.read'])],
    });
    render(<LeadsCapabilityStatusPanel companyId={CO_A} fetchWithAuth={fetchWithAuth} />);
    expect(await screen.findByText('Scope insufficient')).toBeInTheDocument();
    expect(screen.queryByText('Scope not confirmed by provider; reconnect to verify')).not.toBeInTheDocument();
    expect(String(fetchWithAuth.mock.calls[0][0])).toContain(`companyId=${CO_A}`);
  });
});

describe('LeadsCapabilityStatusPanel: scope_sufficiency badge', () => {
  const withSufficiency = (scope_sufficiency: string) => ({
    ...bucket('twitter', []),
    readiness_snapshot: { consent_freshness_score: 100, scope_sufficiency, source_ready: true, orchestration_eligible: false },
  });
  const renderWith = async (sufficiency: string) => {
    render(<LeadsCapabilityStatusPanel companyId={CO_A} fetchWithAuth={fetchFor({ [CO_A]: [withSufficiency(sufficiency) as any] })} />);
    await screen.findByText('X'); // scenario exists: the platform row rendered
  };
  it("'unknown' shows the distinct \"Scope unconfirmed\" badge, not \"Scope review\"", async () => {
    await renderWith('unknown');
    expect(screen.getByText('Scope unconfirmed')).toBeInTheDocument();
    expect(screen.queryByText('Scope review')).not.toBeInTheDocument();
  });
  it("control: 'insufficient' keeps the original \"Scope review\" badge", async () => {
    await renderWith('insufficient');
    expect(screen.getByText('Scope review')).toBeInTheDocument();
    expect(screen.queryByText('Scope unconfirmed')).not.toBeInTheDocument();
  });
  it("control: 'sufficient' shows no scope badge", async () => {
    await renderWith('sufficient');
    expect(screen.queryByText('Scope review')).not.toBeInTheDocument();
    expect(screen.queryByText('Scope unconfirmed')).not.toBeInTheDocument();
  });
});
