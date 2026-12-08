/**
 * PL-203 follow-up - the super-admin cron panel (components/super-admin/RedisEfficiencyPanelTabs.tsx CRON_JOBS).
 *
 * The panel saves per-job overrides (enabled / intervalMultiplier) under the job KEY, and shouldRunCronJob(jobKey)
 * reads them by that key. A panel row whose key no cron caller passes to the gate configures nothing: the stale
 * 'connectorTokenRefresh' row did exactly that, while the real 'socialAccountTokenRefresh' job had no row.
 *
 * Sources are parsed (not imported) so the panel's React/icon imports stay out of a node test.
 */
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..', '..');
const panelSrc = readFileSync(join(ROOT, 'components', 'super-admin', 'RedisEfficiencyPanelTabs.tsx'), 'utf8');
const block = /export const CRON_JOBS[\s\S]*?\n\];/.exec(panelSrc)?.[0] ?? '';
const PANEL_KEYS = [...block.matchAll(/key:\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]);

const schedulerDir = join(ROOT, 'backend', 'scheduler');
const GATE_KEYS = new Set<string>();
for (const f of readdirSync(schedulerDir).filter((n) => n.endsWith('.ts'))) {
  const src = readFileSync(join(schedulerDir, f), 'utf8');
  for (const m of src.matchAll(/shouldRunCronJob\(\s*["'`]([A-Za-z0-9_]+)["'`]/g)) GATE_KEYS.add(m[1]);
  for (const m of src.matchAll(/\bshouldRun\(\s*([A-Z][A-Z0-9_]*)\s*,/g)) {
    const decl = new RegExp(`\\b${m[1]}\\s*=\\s*["'\`]([A-Za-z0-9_]+)["'\`]`).exec(src);
    if (decl) GATE_KEYS.add(decl[1]);
  }
}

describe('super-admin cron panel keys', () => {
  it('the scenario exists: the panel list and the gate keys were both read', () => {
    expect(PANEL_KEYS.length).toBeGreaterThanOrEqual(20);
    expect(GATE_KEYS.size).toBeGreaterThanOrEqual(40);
  });

  it('every panel row is a key some cron caller passes to shouldRunCronJob (an override on it takes effect)', () => {
    expect(PANEL_KEYS.filter((k) => !GATE_KEYS.has(k))).toEqual([]);
  });

  it('the social token refresh has a panel row', () => {
    expect(PANEL_KEYS).toContain('socialAccountTokenRefresh');
  });

  it('the cron-config API doc lists socialAccountTokenRefresh, not the removed connectorTokenRefresh', () => {
    const doc = readFileSync(join(ROOT, 'pages', 'api', 'admin', 'cron-config.ts'), 'utf8');
    expect(doc).toMatch(/socialAccountTokenRefresh/);
    expect(doc).not.toMatch(/connectorTokenRefresh/);
  });
});
