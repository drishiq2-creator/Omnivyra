import { launchBrowser, releaseBrowserResources } from '../browserRuntime/browserLauncher';

type RedditRpaTask = {
  tenant_id: string;
  organization_id: string;
  action_type: 'reply' | 'like';
  target_url: string;
  text?: string | null;
  action_id: string;
};

type RedditRpaResult = {
  success: boolean;
  screenshot_path?: string;
  error?: string;
  /**
   * PL-262: the side-effecting click (reply submit / upvote) was dispatched and then something threw. Reddit may have
   * posted / voted: the outcome is UNKNOWN. success is false but this is NOT a definite failure - a caller must never
   * retry it (a duplicate post / reply) and must keep the action's key.
   */
  outcome_unknown?: true;
};

async function loadPlaywright(): Promise<any | null> {
  try {
    const importer = new Function('specifier', 'return import(specifier);') as (specifier: string) => Promise<any>;
    return await importer('playwright');
  } catch {
    return null;
  }
}

const ensureSession = async (_page: any) => {
  // Placeholder for session cookie injection.
};

const takeScreenshot = async (page: any, filename: string) => {
  await page.screenshot({ path: filename, fullPage: true });
  return filename;
};

/** The handler's I/O, injectable for tests (the dynamic `import('playwright')` cannot be mocked under jest). */
export type RedditRpaDeps = {
  loadPlaywright: () => Promise<any | null>;
  launchBrowser: typeof launchBrowser;
};
const defaultDeps: RedditRpaDeps = { loadPlaywright, launchBrowser };

export const executeRedditRpaTask = async (task: RedditRpaTask, deps: RedditRpaDeps = defaultDeps): Promise<RedditRpaResult> => {
  let browser: any = null;
  // PL-262: set immediately BEFORE the first step that can change Reddit (the submit click for a reply, the upvote
  // click for a like). The composer-open click and fill() only type: nothing is sent before the submit click.
  let sideEffectStarted = false;
  try {
    const pw = await deps.loadPlaywright();
    if (!pw?.chromium?.launch) {
      return { success: false, error: 'PLAYWRIGHT_NOT_INSTALLED' };
    }

    browser = await deps.launchBrowser({ purpose: 'reddit-rpa', playwright: pw });
    const context = await browser.newContext();
    const page = await context.newPage();

    await ensureSession(page);
    await page.goto(task.target_url, { waitUntil: 'networkidle' });

    if (task.action_type === 'reply') {
      if (!task.text) {
        return { success: false, error: 'TEXT_REQUIRED' };
      }
      await page.click('[data-test-id="comment-button"]');
      await page.fill('textarea', task.text);
      sideEffectStarted = true;
      await page.click('[data-test-id="comment-submit-button"]');
    } else if (task.action_type === 'like') {
      sideEffectStarted = true;
      await page.click('[aria-label="upvote"]');
    } else {
      return { success: false, error: 'ACTION_TYPE_NOT_SUPPORTED' };
    }

    const screenshot_path = await takeScreenshot(page, `/logs/rpa/${task.action_id}.png`);
    return { success: true, screenshot_path };
  } catch (error: any) {
    if (sideEffectStarted) {
      // Lost-response class: claims nothing (no screenshot), no retry advice; only the error's name is kept.
      const name = typeof error?.name === 'string' ? String(error.name).slice(0, 40) : 'Error';
      return { success: false, outcome_unknown: true, error: `REDDIT_RPA_OUTCOME_UNKNOWN: ${name}` };
    }
    return { success: false, error: error?.message || 'REDDIT_RPA_FAILED' };
  } finally {
    await releaseBrowserResources({ browser });
  }
};
