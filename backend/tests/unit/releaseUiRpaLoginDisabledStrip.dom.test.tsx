/**
 * @jest-environment jsdom
 *
 * Release UI acceptance (2026-11-29): RPA (browser-automation) sign-in is switched off IN CODE
 * (backend/services/rpaWorker/rpaLoginBlock.ts: RPA_LOGIN_DISABLED = true; the /api/rpa/auth start, complete and
 * save-session routes answer 410 RPA_DISABLED). The Engagement platform strip still offered "Connect RPA" for a
 * platform whose RPA cells read "no session", and a click ended in "Extension not loaded" - the wrong reason.
 *
 *   - with the block on: no "Connect RPA" button; the strip says RPA sign-in is turned off and why
 *     (fails on d71ab1ef6: the button is rendered and the notice is absent);
 *   - the notice is the code switch's own reason, not a guess (it names encrypted session storage, as RPA_DISABLED_BODY);
 *   - CONTROL: a platform with no RPA "no session" cell shows neither the button nor the notice;
 *   - the RPA column still reads "no session" - the block hides nothing.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PlatformHealthStrip } = require('../../../components/engagement/PlatformHealthStrip');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { RPA_LOGIN_DISABLED, RPA_DISABLED_BODY } = require('../../../backend/services/rpaWorker/rpaLoginBlock');

const cell = (rpa: string) => ({ api: 'ok', rpa, extension: 'unverified', publish_adapter: 'none' });
const platform = (rpa: string) => ({
  platform: 'linkedin', admin_configured: true, has_live_connection: true, connected_via: ['api'],
  egress: { reply: cell(rpa), like: cell(rpa), dm: cell(rpa), post: cell(rpa) },
  ingress: { polling: 'active', webhook: 'none', extension_events: 'none' },
});

const renderStrip = (rpa: string) =>
  render(<PlatformHealthStrip platforms={[platform(rpa)]} selectedPlatform="linkedin" organizationId="org-1" />);

describe('Engagement platform strip while RPA sign-in is blocked in code', () => {
  it('the block is on at this build (precondition: the scenario this suite defends exists)', () => {
    expect(RPA_LOGIN_DISABLED).toBe(true);
    expect(RPA_DISABLED_BODY.reason).toMatch(/encrypted session storage/);
  });

  it('offers no "Connect RPA" and says sign-in is turned off, with the reason', () => {
    renderStrip('no_session');
    expect(screen.queryByRole('button', { name: /connect rpa/i })).toBeNull();
    const note = screen.getByTestId('rpa-login-disabled');
    expect(note).toHaveTextContent('RPA sign-in is turned off until encrypted session storage ships.');
    expect(screen.getAllByText('no session').length).toBeGreaterThan(0);
  });

  it('CONTROL: no RPA "no session" cell -> neither the button nor the notice', () => {
    renderStrip('unsupported');
    expect(screen.queryByRole('button', { name: /connect rpa/i })).toBeNull();
    expect(screen.queryByTestId('rpa-login-disabled')).toBeNull();
  });
});

export {};
