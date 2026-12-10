/**
 * @jest-environment jsdom
 *
 * NAV-ENGAGEMENT-001 (owner 2026-12-08) — the header navigation contract.
 * Supersedes PROSPECT-IA-001's top-level "Prospect" menu.
 *
 *   Engagement
 *     Engage                         -> /command-center/engagement   (formerly "Engagement Center")
 *     Leads: Market Pulse, Active Leads, Targets (-> /lead-intelligence)
 *     Promotion  [In planning]       -> shown, never a link, not counted
 *
 * "Targets" (formerly Prospects) opens Lead Intelligence; Lead Intelligence and the
 * Targets list (/prospects) switch between each other with LeadsViewToggle.
 *
 * Kept from PROSPECT-IA-001: no route activates two groups, the website & lead
 * capture routes stay out of the header, Account Intelligence is absent, and no
 * destination disappears (it is in the header, the page toggle, or the Command
 * Center section).
 */

import { HEADER_NAV_ITEMS, isPathMatch, navChildCount } from '../../../components/layout/GlobalHeaderNav';
import { WEBSITE_LEAD_CAPTURE_LINKS } from '../../../lib/nav/websiteLeadCapture';
import { LEADS_VIEW_HREF } from '../../../components/lead-intelligence/LeadsViewToggle';

const byId = (id: string) => HEADER_NAV_ITEMS.find((i) => i.id === id);
const byLabel = (label: string) => HEADER_NAV_ITEMS.find((i) => i.label === label);
const engagement = () => byId('engagement')!;
const child = (label: string) => engagement().children.find((c) => c.label === label);

/** Every top-level group whose matchers claim this path. */
const activeGroups = (pathname: string) =>
  HEADER_NAV_ITEMS.filter((i) => i.matchers.some((m) => isPathMatch(pathname, m))).map((i) => i.label);

describe('1 — one Engagement menu; Prospect is gone from the top level', () => {
  it('the top level is Reports, Content, Campaigns, Engagement', () => {
    expect(HEADER_NAV_ITEMS.map((i) => i.label)).toEqual(['Reports', 'Content', 'Campaigns', 'Engagement']);
  });

  it('CONTROL: no Prospect, Suspect or Lead Intelligence top-level item', () => {
    expect(byLabel('Prospect')).toBeUndefined();
    expect(byId('prospect')).toBeUndefined();
    expect(byLabel('Suspect')).toBeUndefined();
    expect(byLabel('Lead Intelligence')).toBeUndefined();
  });
});

describe('2 — Engagement children, in order', () => {
  it('Engage, Market Pulse, Active Leads, Targets, Promotion', () => {
    expect(engagement().children.map((c) => c.label)).toEqual(['Engage', 'Market Pulse', 'Active Leads', 'Targets', 'Promotion']);
  });

  it('Engage is the former Engagement Center and keeps its route', () => {
    expect(child('Engage')?.href).toBe('/command-center/engagement');
    expect(child('Engage')?.group).toBeUndefined();
    expect(JSON.stringify(engagement().children)).not.toMatch(/Engagement Center/);
  });

  it('Market Pulse, Active Leads and Targets are the Leads group', () => {
    expect(engagement().children.filter((c) => c.group === 'Leads').map((c) => c.label))
      .toEqual(['Market Pulse', 'Active Leads', 'Targets']);
  });

  it('Targets opens Lead Intelligence', () => {
    expect(child('Targets')?.href).toBe('/lead-intelligence');
  });

  it('no "Prospect" wording remains in the header', () => {
    const everything = JSON.stringify(HEADER_NAV_ITEMS.map((i) => ({ l: i.label, d: i.description, c: i.children })));
    expect(everything).not.toMatch(/prospect/i);
  });
});

describe('3 — Promotion is shown as "In planning", never a link, not counted', () => {
  it('is disabled with the In planning badge', () => {
    expect(child('Promotion')).toMatchObject({ disabled: true, badge: 'In planning' });
    expect(child('Promotion')?.group).toBeUndefined();
  });

  it('the menu count excludes it (4 openable items, 5 shown)', () => {
    expect(engagement().children).toHaveLength(5);
    expect(navChildCount(engagement())).toBe(4);
  });

  it('CONTROL: a menu without disabled items counts every child', () => {
    const campaigns = byLabel('Campaigns')!;
    expect(navChildCount(campaigns)).toBe(campaigns.children.length);
  });
});

describe('4 — Lead Intelligence <-> Targets toggle keeps both destinations', () => {
  it('the toggle links Lead Intelligence and the Targets list', () => {
    expect(LEADS_VIEW_HREF).toEqual({ intelligence: '/lead-intelligence', targets: '/prospects' });
  });
});

// UPDATED (owner 2026-11-20, via b3): "Web & Capture" left the header. Its five destinations moved, routes UNCHANGED,
// to the admin-only "Website & lead capture" section at the bottom of the Command Center (lib/nav/websiteLeadCapture.ts).
describe('5/6 — website & lead capture stay out of the header, routes unchanged', () => {
  it('Web & Capture is not a header group, and its items are not in Engagement either', () => {
    expect(byId('website-capture')).toBeUndefined();
    expect(byLabel('Web & Capture')).toBeUndefined();
    expect(engagement().children.map((c) => c.label)).not.toContain('Website Setup');
  });

  it('retains all five existing routes unchanged, in WEBSITE_LEAD_CAPTURE_LINKS', () => {
    expect(WEBSITE_LEAD_CAPTURE_LINKS.map((c) => c.href)).toEqual([
      '/website-setup',
      '/website-health',
      '/integrations?focus=website',
      '/leads?tab=forms',
      '/lead-capture',
    ]);
  });
});

describe('7 — Account Intelligence is absent', () => {
  it('CRITICAL: appears nowhere in the navigation', () => {
    const everything = JSON.stringify(
      HEADER_NAV_ITEMS.map((i) => ({ l: i.label, c: i.children.map((c) => ({ l: c.label, h: c.href })) })),
    );
    expect(everything).not.toMatch(/Account Intelligence/i);
  });
});

describe('8 — matcher behaviour: no unintended double activation', () => {
  it.each([
    ['/command-center/engagement', 'Engagement'],
    ['/prospects', 'Engagement'],
    ['/prospects/abc-123', 'Engagement'],
    ['/prospects/import', 'Engagement'],
    ['/lead-intelligence', 'Engagement'],
    ['/lead-intelligence?tab=leads', 'Engagement'],
    ['/command-center/active-leads', 'Engagement'],
  ])('%s activates exactly one group: %s', (pathname, expected) => {
    expect(activeGroups(pathname as string)).toEqual([expected]);
  });

  it.each(['/website-setup', '/website-health', '/integrations', '/leads', '/lead-capture'])(
    '%s activates no header group (it lives in the Command Center section)', (pathname) => {
      expect(activeGroups(pathname)).toEqual([]);
    });

  it('CRITICAL: /integrations and /leads are not claimed by Engagement', () => {
    expect(engagement().matchers).not.toContain('/integrations');
    expect(engagement().matchers).not.toContain('/leads');
  });

  it('query strings do not change activation (normalizePath strips them)', () => {
    expect(activeGroups('/leads?tab=forms')).toEqual([]);
    expect(activeGroups('/integrations?focus=website')).toEqual([]);
  });
});

describe('9 — no destination disappeared', () => {
  it('every route previously in the Engagement or Prospect menus is reachable (header, page toggle/tabs, or Command Center)', () => {
    const reachable = [
      ...HEADER_NAV_ITEMS.flatMap((i) => i.children.filter((c) => !c.disabled).map((c) => c.href)),
      ...Object.values(LEADS_VIEW_HREF),
      // The Lead Intelligence page's own "All Leads" tab (pages/lead-intelligence/index.tsx).
      '/lead-intelligence?tab=leads',
      ...WEBSITE_LEAD_CAPTURE_LINKS.map((l) => l.href),
    ];
    for (const href of [
      '/command-center/engagement',
      '/dashboard/intelligence?intelTab=market-pulse',
      '/command-center/active-leads',
      '/prospects',
      '/lead-intelligence',
      '/lead-intelligence?tab=leads',
      '/website-setup',
      '/website-health',
      '/integrations?focus=website',
      '/leads?tab=forms',
      '/lead-capture',
    ]) {
      expect(reachable).toContain(href);
    }
  });

  it('the Lead Intelligence page still has its All Leads tab (the reason it is listed above)', () => {
    const page = require('fs').readFileSync(
      require('path').join(__dirname, '..', '..', '..', 'pages', 'lead-intelligence', 'index.tsx'), 'utf8',
    ) as string;
    expect(page).toContain("query: t === 'leads' ? { tab: 'leads' } : {}");
    expect(page).toContain('<LeadsViewToggle active="intelligence" />');
  });

  it('the Targets list page carries the toggle back to Lead Intelligence', () => {
    const page = require('fs').readFileSync(
      require('path').join(__dirname, '..', '..', '..', 'pages', 'prospects', 'index.tsx'), 'utf8',
    ) as string;
    expect(page).toContain('<LeadsViewToggle active="targets" />');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Home is rendered by GlobalHeaderMain, NOT by HEADER_NAV_ITEMS.
//
// That component pulls in Supabase, the session client, the credits hook and the
// tour context, so mounting it would mean mocking half the app to assert two
// strings. The repository already uses source-level assertions for exactly this
// case, so the contract is verified by reading the file — cheaper, and it fails
// for the right reason when someone deletes the accessible name.
// ─────────────────────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { readFileSync } = require('fs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { join } = require('path');

const HEADER_MAIN = readFileSync(
  join(__dirname, '..', '..', '..', 'components', 'layout', 'GlobalHeaderMain.tsx'),
  'utf8',
) as string;

/** The two `href="/dashboard"` Link blocks: [0] desktop nav, [1] mobile drawer. */
const homeLinks = (): string[] => {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = HEADER_MAIN.indexOf('href="/dashboard"', from);
    if (at < 0) break;
    const open = HEADER_MAIN.lastIndexOf('<Link', at);
    const close = HEADER_MAIN.indexOf('</Link>', at);
    out.push(HEADER_MAIN.slice(open, close));
    from = close;
  }
  return out;
};

describe('10 — Home stays outside the nav config and keeps its destination', () => {
  it('Home is not a HEADER_NAV_ITEMS entry', () => {
    expect(HEADER_NAV_ITEMS.map((i) => i.label)).not.toContain('Home');
    expect(HEADER_NAV_ITEMS.flatMap((i) => i.children.map((c) => c.href))).not.toContain('/dashboard');
  });

  it('there are exactly two Home links — desktop and mobile', () => {
    expect(homeLinks()).toHaveLength(2);
  });

  it('both still point at /dashboard', () => {
    for (const link of homeLinks()) expect(link).toContain('href="/dashboard"');
  });

  it('active state is still computed from the path, not a label', () => {
    for (const link of homeLinks()) expect(link).toContain("isPathMatch(router.pathname, '/dashboard')");
  });
});

describe('11 — desktop Home is icon-only but not nameless', () => {
  it('CRITICAL: carries an accessible name', () => {
    const [desktop] = homeLinks();
    expect(desktop).toContain('title="Home"');
    expect(desktop).toContain('aria-label="Home"');
  });

  it('renders the icon', () => {
    expect(homeLinks()[0]).toMatch(/<Home\s+className=/);
  });

  it('CRITICAL: no visible "Home" text node remains', () => {
    const [desktop] = homeLinks();
    // Strip attribute values so title=/aria-label= do not count as visible text.
    const withoutAttrs = desktop.replace(/(title|aria-label)="Home"/g, '');
    expect(withoutAttrs).not.toMatch(/>\s*Home\s*</);
    expect(withoutAttrs.includes('\n              Home\n')).toBe(false);
  });
});

describe('12 — mobile Home is unchanged', () => {
  it('CRITICAL: keeps its visible label', () => {
    const mobile = homeLinks()[1];
    expect(mobile).toMatch(/<Home\s+className=[^>]*\/>\s*\n\s*Home/);
  });

  it('still closes the drawer on click', () => {
    expect(homeLinks()[1]).toContain('setMobileOpen(false)');
  });
});


// SUPERSEDED: the owner 2026-11-20 "Prospect" menu (section 10 of PROSPECT-IA-001). Owner 2026-12-08 merged it into
// Engagement > Leads. What still holds is carried over: Active Leads appears once, every link points at a route
// that exists, and ICP stays unlinked until its 403-safe page lands.
describe('10 — owner 2026-12-08: leads live under Engagement > Leads', () => {
  it('Active Leads appears exactly once in the header, under Leads, route unchanged', () => {
    const all = HEADER_NAV_ITEMS.flatMap((i) => i.children);
    expect(all.filter((c) => c.href === '/command-center/active-leads')).toHaveLength(1);
    expect(child('Active Leads')).toMatchObject({ href: '/command-center/active-leads', group: 'Leads' });
  });

  it('every clickable Engagement item points at a route that exists on main (no link to an unbuilt feature)', () => {
    expect(engagement().children.filter((c) => !c.disabled).map((c) => c.href)).toEqual([
      '/command-center/engagement', '/dashboard/intelligence?intelTab=market-pulse', '/command-center/active-leads', '/lead-intelligence',
    ]);
  });

  it('ICP is NOT linked yet (main mis-renders its 403; it is added when c6\'s 403-safe page lands)', () => {
    expect(HEADER_NAV_ITEMS.flatMap((i) => i.children.map((c) => c.href))).not.toContain('/prospects/icp');
  });
});
