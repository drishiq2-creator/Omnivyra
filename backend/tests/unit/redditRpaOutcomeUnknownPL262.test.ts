/**
 * PL-262 (SOCIAL-3E, CT GO 2026-12-12) - redditRpaHandler.executeRedditRpaTask: a throw AFTER the side-effecting step
 * began must never read as a definite failure. Lost-response class: once the submit click (reply) or the upvote click
 * (like) was dispatched, Reddit may have posted / voted, so the result is outcome_unknown - success false, claims
 * nothing (no screenshot), no retry advice, the action key untouched - and never { success: false } alone, which a
 * caller may retry (a duplicate post / reply).
 *
 * The side-effect boundary: the FIRST reply click only opens the composer and fill() only types; nothing is sent
 * before the submit click. A throw before it is still a definite failure (nothing was sent).
 *
 * MOCKED: Playwright and the browser launcher are injected fakes (executeRedditRpaTask's deps); every page step can be
 * told to throw. Real: executeRedditRpaTask. releaseBrowserResources is the real one (never throws).
 */
import { executeRedditRpaTask, type RedditRpaDeps } from '../../services/rpaWorker/redditRpaHandler';
import { filesMatching, isTestPath } from '../helpers/sourcePopulation';

type Step = 'goto' | 'click:[data-test-id="comment-button"]' | 'fill' | 'click:[data-test-id="comment-submit-button"]' | 'click:[aria-label="upvote"]' | 'screenshot';

function fakeDeps(throwAt: Step | null) {
  const steps: string[] = [];
  const step = async (name: string) => {
    steps.push(name);
    if (name === throwAt) throw new Error(`boom at ${name}`);
  };
  const page = {
    goto: async () => step('goto'),
    click: async (sel: string) => step(`click:${sel}`),
    fill: async () => step('fill'),
    screenshot: async () => step('screenshot'),
    close: async () => undefined,
  };
  const browser = { newContext: async () => ({ newPage: async () => page, close: async () => undefined }), close: async () => undefined };
  const deps: RedditRpaDeps = {
    loadPlaywright: async () => ({ chromium: { launch: async () => browser } }),
    launchBrowser: (async () => browser) as unknown as RedditRpaDeps['launchBrowser'],
  };
  return { deps, steps };
}

type Task = Parameters<typeof executeRedditRpaTask>[0];
const reply: Task = { tenant_id: 't', organization_id: 'o', action_type: 'reply', target_url: 'https://www.reddit.com/r/x/comments/1/', text: 'hi', action_id: 'act-1' };
const like: Task = { ...reply, action_type: 'like', text: null };

describe('PL-262 a throw after the side effect began => outcome_unknown, never a definite failure', () => {
  it('CONTROL scenario exists: a reply with no throw succeeds, after the submit click', async () => {
    const { deps, steps } = fakeDeps(null);
    const r = await executeRedditRpaTask(reply, deps);
    expect(r).toEqual({ success: true, screenshot_path: '/logs/rpa/act-1.png' });
    expect(steps).toContain('click:[data-test-id="comment-submit-button"]');
  });

  it.each<[string, Task, Step]>([
    ['reply: a throw AT the submit click', reply, 'click:[data-test-id="comment-submit-button"]'],
    ['reply: a throw right AFTER the submit click (screenshot)', reply, 'screenshot'],
    ['like: a throw AT the upvote click', like, 'click:[aria-label="upvote"]'],
    ['like: a throw right AFTER the upvote click (screenshot)', like, 'screenshot'],
  ])('CRITICAL %s => outcome_unknown: success false, claims nothing, no retry advice', async (_l, task, at) => {
    const { deps } = fakeDeps(at);
    const r = await executeRedditRpaTask(task, deps);
    expect(r.success).toBe(false);
    expect((r as { outcome_unknown?: boolean }).outcome_unknown).toBe(true);
    expect(r.error).toMatch(/^REDDIT_RPA_OUTCOME_UNKNOWN/);
    expect(r.screenshot_path).toBeUndefined(); // claims nothing
    expect(Object.keys(r).sort()).toEqual(['error', 'outcome_unknown', 'success']); // no retry advice, no other claim
  });

  it.each<[string, Task, Step]>([
    ['reply: goto', reply, 'goto'],
    ['reply: the composer-open click', reply, 'click:[data-test-id="comment-button"]'],
    ['reply: fill (typing only)', reply, 'fill'],
    ['like: goto', like, 'goto'],
  ])('CONTROL a throw BEFORE the side effect (%s) is a definite failure, not outcome_unknown', async (_l, task, at) => {
    const { deps, steps } = fakeDeps(at);
    const r = await executeRedditRpaTask(task, deps);
    expect(r.success).toBe(false);
    expect((r as { outcome_unknown?: boolean }).outcome_unknown).toBeUndefined();
    expect(steps.some((s) => s === 'click:[data-test-id="comment-submit-button"]' || s === 'click:[aria-label="upvote"]')).toBe(false);
  });

  it('CONTROL refusals before any browser step stay definite (TEXT_REQUIRED, PLAYWRIGHT_NOT_INSTALLED)', async () => {
    const { deps } = fakeDeps(null);
    expect(await executeRedditRpaTask({ ...reply, text: '' }, deps)).toEqual({ success: false, error: 'TEXT_REQUIRED' });
    expect(await executeRedditRpaTask(reply, { ...deps, loadPlaywright: async () => null })).toEqual({ success: false, error: 'PLAYWRIGHT_NOT_INSTALLED' });
  });
});

describe('PL-262 callers: none in production today (CT: check every caller\'s outcome_unknown handling)', () => {
  it('REPO SCAN: executeRedditRpaTask has NO production caller; a new caller must handle outcome_unknown (never retry it)', () => {
    const all = filesMatching('executeRedditRpaTask', { includeTests: true });
    expect(all).toContain('backend/tests/unit/redditRpaOutcomeUnknownPL262.test.ts'); // CONTROL: the scan sees this file
    expect(all.filter((rel) => !isTestPath(rel))).toEqual(['backend/services/rpaWorker/redditRpaHandler.ts']);
  });
});
