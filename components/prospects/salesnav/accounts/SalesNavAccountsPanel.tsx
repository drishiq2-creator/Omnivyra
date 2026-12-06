/**
 * PLACEHOLDER (Agent A, 2026-12-06): Agent B owns this file and writes the real "Accounts, seats & allowance" panel in
 * another worktree. This stub exists only so /settings/integrations/sales-navigator compiles; at integration it is
 * REPLACED by Agent B's file (same path, same default export, same props).
 */
import React from 'react';

export interface SalesNavAccountsPanelProps {
  companyId: string;
  isCompanyAdmin: boolean;
  currentUserId: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export default function SalesNavAccountsPanel(_props: SalesNavAccountsPanelProps) {
  return <section data-testid="salesnav-accounts-panel" />;
}
