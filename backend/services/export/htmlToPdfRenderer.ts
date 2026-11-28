import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { config } from '@/config';
import { ensureRenderFonts } from '../creatorRenderFonts';

const execFileAsync = promisify(execFile);

function resolveChromePath(): string | null {
  const candidates = [
    config.CHROME_PATH,
    config.CHROMIUM_PATH,
    config.GOOGLE_CHROME_BIN,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

// DELIBERATELY NOT routed through backend/services/browserRuntime/browserLauncher.ts.
// This renderer is served by the WEB app (pages/api/reports/[reportId].ts via
// backend/apiHandlers/reports/reportIdShared.ts), not by the worker: on Vercel it
// uses renderPdfWithServerlessChromium (@sparticuz/chromium), and in local dev this Playwright path
// is what works. The launcher's runtime gate refuses everything except the worker
// image, so routing this through it would break PDF export in local dev and the
// non-serverless fallback. It keeps its own args and close-in-finally.
async function renderPdfWithPlaywright(html: string): Promise<Buffer> {
  const { chromium } = await import('playwright');
  const launchArgs = [
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-gpu-sandbox',
    '--disable-software-rasterizer',
    '--no-sandbox',
  ];
  const chromePath = resolveChromePath();
  let browser;
  try {
    // signal-ownership-exempt: web-only. This renderer's only callers are
    // pages/api/reports/[reportId].ts and backend/apiHandlers/reports/reportIdShared.ts (via
    // canonicalReportPipeline); the worker never imports it, so there is no worker drain for
    // Playwright's default SIGTERM/SIGINT/SIGHUP handling to cut short (GI-NEW-1, register T-4).
    browser = await chromium.launch({
      headless: true,
      args: launchArgs,
    });
  } catch (error) {
    if (!chromePath) throw error;
    // signal-ownership-exempt: web-only (see the note on the launch above).
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: launchArgs,
    });
  }

  try {
    const page = await browser.newPage({
      viewport: { width: 1240, height: 1754 },
    });
    await page.setContent(html, { waitUntil: 'networkidle', timeout: 60000 });
    await page.emulateMedia({ media: 'print' });
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '0', right: '0', bottom: '0', left: '0' },
    });
    return Buffer.from(pdf);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function renderPdfWithChromeCli(html: string): Promise<Buffer> {
  const chromePath = resolveChromePath();
  if (!chromePath) {
    throw new Error('Chrome executable not found for HTML-to-PDF rendering');
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'virality-html-pdf-'));
  const htmlPath = path.join(tempDir, 'report.html');
  const pdfPath = path.join(tempDir, 'report.pdf');

  fs.writeFileSync(htmlPath, html, 'utf8');

  try {
    await execFileAsync(chromePath, [
      '--headless',
      '--disable-gpu',
      '--disable-gpu-sandbox',
      '--disable-software-rasterizer',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--no-first-run',
      '--disable-extensions',
      '--disable-background-networking',
      '--allow-file-access-from-files',
      `--print-to-pdf=${pdfPath}`,
      '--no-pdf-header-footer',
      '--print-to-pdf-no-header',
      '--run-all-compositor-stages-before-draw',
      `file:///${htmlPath.replace(/\\/g, '/')}`,
    ], {
      windowsHide: true,
      timeout: 120000,
    });

    return fs.readFileSync(pdfPath);
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

function isServerlessRuntime(): boolean {
  return Boolean(
    process.env.VERCEL ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.AWS_EXECUTION_ENV,
  );
}

// Serverless (Vercel/Lambda) has no bundled Playwright browser and no system Chrome,
// so the previous renderer always failed there ("Failed to generate PDF export").
// @sparticuz/chromium ships a Lambda-packaged Chromium (extracted to /tmp at runtime)
// driven by puppeteer-core — this is the path that makes report PDF export work on Vercel.
async function renderPdfWithServerlessChromium(html: string): Promise<Buffer> {
  const chromium = (await import('@sparticuz/chromium')).default;
  const puppeteer = (await import('puppeteer-core')).default;

  // PDF rendering needs no GPU/WebGL. Disabling graphics mode skips loading the
  // GL/graphics libs and materially cuts the Lambda's memory footprint — the usual
  // cause of Chromium failing to launch under Vercel's default function memory.
  chromium.setGraphicsMode = false;

  // FONTS. The Vercel Node Lambda ships no system fonts. @sparticuz/chromium
  // provides Open Sans only, while the canonical export asks for Inter,
  // Source Serif 4, Segoe UI and Times New Roman -- so Chromium painted the
  // backgrounds and none of the glyphs (19 pages, zero extractable text).
  // ensureRenderFonts() writes the fontconfig that makes the vendored
  // assets/fonts/ discoverable; it is the same mechanism already proven for
  // the creator render path, and assets/fonts is traced into this function by
  // next.config.js.
  //
  // The config is handed to the Chromium CHILD explicitly instead of being left
  // to mutate process.env. process.env is global, now genuinely writable (the
  // enforcer set-trap fix), and shared across warm invocations -- so a creator
  // render and a PDF export landing on the same container would otherwise make
  // font resolution order-dependent between two routes. An explicit child env
  // makes this render deterministic regardless of what else ran first.
  //
  // FONTCONFIG_FILE names the config outright and takes precedence over
  // FONTCONFIG_PATH, so this wins over whatever @sparticuz set at import time.
  // If the vendored dir is absent (local dev, or an untraced function) nothing
  // is overridden and the previous behaviour stands.
  const fonts = ensureRenderFonts();
  const childEnv: Record<string, string | undefined> = { ...process.env };
  if (fonts.resolvedFontDir) {
    childEnv.FONTCONFIG_FILE = fonts.configPath;
    childEnv.FONTCONFIG_PATH = path.dirname(fonts.configPath);
  }

  // signal-ownership-exempt: serverless only (isServerlessRuntime: VERCEL / AWS Lambda env), never the
  // Railway worker, so no drain exists for Puppeteer's default SIGTERM handler to cut short.
  const browser = await puppeteer.launch({
    args: [...chromium.args, '--no-sandbox', '--disable-dev-shm-usage'],
    executablePath: await chromium.executablePath(),
    headless: true,
    env: childEnv,
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1240, height: 1754 });
    // setContent (unlike goto) only supports load/domcontentloaded in puppeteer-core.
    await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
    await page.emulateMediaType('print');
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '0', right: '0', bottom: '0', left: '0' },
    });
    return Buffer.from(pdf);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

export async function renderPdfFromHtml(html: string): Promise<Buffer> {
  const failures: string[] = [];
  const serverless = isServerlessRuntime();

  // On serverless, the bundled Chromium is the only browser available — try it first.
  if (serverless) {
    try {
      return await renderPdfWithServerlessChromium(html);
    } catch (error) {
      // Log the full error (stack included) so the actual Chromium failure is
      // visible in Vercel function logs — otherwise the client only ever sees a
      // generic "Failed to generate PDF export" and the real cause is invisible.
      console.error(
        '[htmlToPdfRenderer] serverless-chromium render failed:',
        error instanceof Error ? error.stack || error.message : String(error),
      );
      failures.push(
        `serverless-chromium: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  try {
    return await renderPdfWithPlaywright(html);
  } catch (error) {
    failures.push(
      `playwright: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    return await renderPdfWithChromeCli(html);
  } catch (error) {
    failures.push(
      `chrome-cli: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Last resort for local/dev with no Playwright browser or system Chrome installed.
  if (!serverless) {
    try {
      return await renderPdfWithServerlessChromium(html);
    } catch (error) {
      failures.push(
        `serverless-chromium: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const message = `Unable to render PDF from HTML. ${failures.join(' | ')}`;
  console.error('[htmlToPdfRenderer]', message);
  throw new Error(message);
}
