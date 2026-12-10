/**
 * `/settings/integrations/sales-navigator` - Sales Navigator integration management (owner UAT-23, 2026-12-06): setup,
 * customer agreement, extension sign-in / revocation, accounts and readiness, SEPARATE from the operational
 * extraction page (/prospects/salesnav). A route shell around SalesNavIntegrationSettings, gated and threaded exactly
 * like pages/prospects/salesnav.tsx: default OFF, the tenant from CompanyContext (every route re-validates it against
 * live membership - requireTenantAccess), keyed by the selected company, the revoke carry-over outside the key.
 */
import React from 'react';
import Head from 'next/head';
import Link from 'next/link';
import type { GetServerSideProps } from 'next';
import { useCompanyContext } from '@/components/CompanyContext';
import SalesNavIntegrationSettings from '@/components/prospects/salesnav/settings/SalesNavIntegrationSettings';
import { RevokeResultCarryOver } from '@/components/prospects/salesnav/ExtensionSessionRevokeControls';
import { canSeeRevokeAdminControls } from '@/components/prospects/salesnav/extensionSessionRevokeClient';
import { isSalesNavUiEnabled } from '@/lib/prospects/salesnav/salesNavUi';

/** Default OFF: the page does not exist until NEXT_PUBLIC_SALESNAV_UI_ENABLED=true (same switch as /prospects/salesnav). */
export const getServerSideProps: GetServerSideProps = async () =>
  (isSalesNavUiEnabled() ? { props: {} } : { notFound: true });

export default function SalesNavIntegrationSettingsPage() {
  // G F-5 / delta-1: the revoke route's role set, minus the synthetic legacy super-admin role (display only; the server
  // re-checks the membership role)
  const { selectedCompanyId, selectedCompanyName, userName, userRole, companies, user } = useCompanyContext();
  const list = Array.isArray(companies) ? companies : [];
  const companyName = selectedCompanyName || list.find((c) => c.company_id === selectedCompanyId)?.name || null;
  return (
    <>
      <Head><title>Sales Navigator integration | Omnivyra</title></Head>
      <main className="min-h-screen bg-gray-50 px-4 py-8 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-3xl space-y-6">
          <header className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-purple-600">Settings · Integrations</p>
            <h1 className="mt-2 text-2xl font-bold text-gray-900">Sales Navigator integration</h1>
            <p className="mt-1 text-sm text-gray-600">Set up and manage the Sales Navigator integration for your company. Lead lists are submitted on the Sales Navigator page.</p>
            <Link href="/prospects/salesnav" className="mt-3 inline-block text-xs font-medium text-purple-600 hover:underline">Go to Sales Navigator →</Link>
          </header>
          {/* G F-4: OUTSIDE the per-company key, so a revoke that finishes after a company switch is still reported,
              labelled with the company it was for */}
          <RevokeResultCarryOver companies={list} />
          {!selectedCompanyId ? (
            <div className="rounded-2xl border border-gray-200 bg-white p-10 text-center text-sm text-gray-500">
              Select a company first.
            </div>
          ) : (
            <SalesNavIntegrationSettings key={selectedCompanyId} companyId={selectedCompanyId} companyName={companyName} userName={userName || null}
              isCompanyAdmin={canSeeRevokeAdminControls({ userRole, userId: user?.userId })}
              canAcceptCompanyAgreements={userRole === 'COMPANY_ADMIN'}
              currentUserId={user?.userIdSource === 'server' ? user.userId ?? null : null} />
          )}
        </div>
      </main>
    </>
  );
}
