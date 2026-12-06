/**
 * Whether the import entry points should be SHOWN for this company: the build
 * switch is on AND the server says this company may import. Anything short of
 * an explicit `allowed` (checking, blocked, unavailable) hides them - a link
 * that leads to "not available" is worse than no link. The page itself
 * re-checks and explains, so hiding a link never hides a reason.
 */

import { useEffect, useState } from 'react';
import { isProspectImportUiEnabled } from '@/lib/prospects/import/prospectImportUi';
import { getImportAvailability } from './importClient';

export function useImportLinksVisible(companyId: string | null | undefined): boolean {
  const switchOn = isProspectImportUiEnabled();
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    setAllowed(false);
    if (!switchOn || !companyId) return undefined;
    const controller = new AbortController();
    getImportAvailability(companyId, controller.signal)
      .then((a) => {
        if (!controller.signal.aborted) setAllowed(a.state === 'allowed');
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [switchOn, companyId]);

  return switchOn && allowed;
}
