/**
 * UAT-001 C-3: Next.js inlines only LITERAL `process.env.NEXT_PUBLIC_*` references into the browser bundle. The flag
 * used a dynamic `process.env[name]` lookup, which is always undefined in the browser, so it could never turn on
 * client-side. Pin the literal reference, and prove the evaluation still defaults OFF and honours the value.
 */
import fs from 'fs';
import path from 'path';

const SRC = fs.readFileSync(path.join(__dirname, '../../../lib/featureFlags.ts'), 'utf8');

describe('isBrowserAssistRuntimeEnabled', () => {
  test('reads NEXT_PUBLIC_FEATURE_BROWSER_ASSIST through a literal process.env reference', () => {
    expect(SRC).toMatch(/process\.env\.NEXT_PUBLIC_FEATURE_BROWSER_ASSIST\b/);
    expect(SRC).not.toMatch(/process\.env\[/);
  });

  test('CONTROL: the pin rejects the old dynamic form', () => {
    const old = "const envRaw = (name) => process.env[name];\nexport const f = () => toBool(envRaw('NEXT_PUBLIC_FEATURE_BROWSER_ASSIST'), false);";
    expect(old).not.toMatch(/process\.env\.NEXT_PUBLIC_FEATURE_BROWSER_ASSIST\b/);
    expect(old).toMatch(/process\.env\[/);
  });

  test.each([
    [undefined, false],
    ['', false],
    ['false', false],
    ['true', true],
    ['1', true],
  ])('value %p -> %p (default OFF)', (value, expected) => {
    const saved = process.env.NEXT_PUBLIC_FEATURE_BROWSER_ASSIST;
    if (value === undefined) delete process.env.NEXT_PUBLIC_FEATURE_BROWSER_ASSIST;
    else process.env.NEXT_PUBLIC_FEATURE_BROWSER_ASSIST = value;
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { isBrowserAssistRuntimeEnabled } = require('../../../lib/featureFlags');
        expect(isBrowserAssistRuntimeEnabled()).toBe(expected);
      });
    } finally {
      if (saved === undefined) delete process.env.NEXT_PUBLIC_FEATURE_BROWSER_ASSIST;
      else process.env.NEXT_PUBLIC_FEATURE_BROWSER_ASSIST = saved;
    }
  });
});
