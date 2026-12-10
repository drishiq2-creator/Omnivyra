/**
 * C4 (SALESNAV-PLAYWRIGHT-READINESS 2 cross-cutting 1): the navigation purpose `linkedin_login` for the server-browser
 * sign-in (C5). Login, checkpoint and two-step pages are navigable; the challenge hosts are a named constant marked
 * UNVERIFIED (to be confirmed in the owner-run first sign-in). salesnav_read and rpa_linkedin_action are UNCHANGED
 * (controls): a challenge host never opens for them, and a login purpose never opens a Sales Navigator list.
 */
import {
  isAllowedNavigation, isAllowedSubresourceHost, LINKEDIN_LOGIN_CHALLENGE_HOSTS_UNVERIFIED, LINKEDIN_LOGIN_START_URL,
  SALESNAV_IDENTITY_PAGE,
} from '../../services/browserSecurity/navigationPolicy';
import { requestAllowed } from '../../services/browserSecurity/secureBrowserContext';

const LIST = 'https://www.linkedin.com/sales/lists/people/4242';

describe('C4: linkedin_login navigation', () => {
  it.each([
    LINKEDIN_LOGIN_START_URL,
    'https://www.linkedin.com/login?fromSignIn=true',
    'https://www.linkedin.com/checkpoint/lg/login-submit',
    'https://www.linkedin.com/checkpoint/challenge/AgFxyz123',
    'https://www.linkedin.com/checkpoint/challengesV2/AQabc',
    'https://www.linkedin.com/uas/login-submit',
    'https://www.linkedin.com/feed/',
    'https://www.linkedin.com/sales/login',
    SALESNAV_IDENTITY_PAGE,
  ])('allowed: %s', (u) => {
    expect(isAllowedNavigation('linkedin_login', u)).toBe(true);
  });
  it.each([
    LIST,                                                    // never a list during sign-in
    'https://www.linkedin.com/in/someone/',
    'https://www.linkedin.com/messaging/',
    'https://www.linkedin.com/feed/update/urn:li:activity:1/',
    'http://www.linkedin.com/login',                         // not https
    'https://www.linkedin.com:8443/login',                   // explicit port
    'https://evil.example/login',
    'https://127.0.0.1/login',
  ])('refused: %s', (u) => {
    expect(isAllowedNavigation('linkedin_login', u)).toBe(false);
  });
  it('the named challenge hosts (UNVERIFIED) are navigable FRAMES and sub-resources for linkedin_login only', () => {
    expect(LINKEDIN_LOGIN_CHALLENGE_HOSTS_UNVERIFIED.length).toBeGreaterThan(0);
    for (const h of LINKEDIN_LOGIN_CHALLENGE_HOSTS_UNVERIFIED) {
      expect(isAllowedSubresourceHost('linkedin_login', h)).toBe(true);
      expect(requestAllowed('linkedin_login', `https://${h}/fc/gc/`, true)).toBe(true);
      // CONTROL: the read and action purposes never reach them
      expect(isAllowedSubresourceHost('salesnav_read', h)).toBe(false);
      expect(isAllowedSubresourceHost('rpa_linkedin_action', h)).toBe(false);
      expect(requestAllowed('salesnav_read', `https://${h}/fc/gc/`, true)).toBe(false);
    }
    expect(isAllowedSubresourceHost('linkedin_login', 'evil.example')).toBe(false);
    // G-SEC F9: a challenge host as a FRAME only on the challenge paths (UNVERIFIED); CONTROL /fc/ above
    for (const h of LINKEDIN_LOGIN_CHALLENGE_HOSTS_UNVERIFIED) {
      expect(isAllowedNavigation('linkedin_login', `https://${h}/v2/abc/enforcement.html`)).toBe(true);
      expect(isAllowedNavigation('linkedin_login', `https://${h}/redirect?to=https://evil.example`)).toBe(false);
      expect(isAllowedNavigation('linkedin_login', `https://${h}/`)).toBe(false);
    }
  });
});

describe('C4 CONTROLS: the existing purposes are unchanged', () => {
  it('salesnav_read: a list and the identity page yes; /feed/ no', () => {
    expect(isAllowedNavigation('salesnav_read', LIST)).toBe(true);
    expect(isAllowedNavigation('salesnav_read', SALESNAV_IDENTITY_PAGE)).toBe(true);
    expect(isAllowedNavigation('salesnav_read', 'https://www.linkedin.com/feed/')).toBe(false);
  });
  it('rpa_linkedin_action: a post yes; a list no', () => {
    expect(isAllowedNavigation('rpa_linkedin_action', 'https://www.linkedin.com/feed/update/urn:li:activity:1/')).toBe(true);
    expect(isAllowedNavigation('rpa_linkedin_action', LIST)).toBe(false);
  });
});
