/**
 * `/settings/integrations/[platform]` - Engagement settings for one social platform (owner 2026-12-07 redesign):
 * connection, the LinkedIn extension (pairing / revoke), the official-API comment check, readiness and blockers,
 * browser assist and diagnostics. /engagement keeps only the inbox.
 *
 * Shell pattern of /settings/integrations/sales-navigator (PR #506): the tenant from CompanyContext (every route
 * re-validates it against live membership), the body keyed by the selected company, the revoke carry-over OUTSIDE the
 * key so a revoke that finishes after a company switch is still reported. In Next.js a static route wins over this
 * dynamic one, so `sales-navigator` never reaches here; it is also refused below.
 */
import React from 'react';
import Head from 'next/head';
import Link from 'next/link';
import type { GetServerSideProps } from 'next';
import { useCompanyContext } from '@/components/CompanyContext';
import EngagementPlatformSettings from '@/components/engagement/settings/EngagementPlatformSettings';
import { RevokeResultCarryOver } from '@/components/prospects/salesnav/ExtensionSessionRevokeControls';
import { engagementSettingsPlatform, type EngagementSettingsPlatform } from '@/lib/engagement/engagementPlatformSettings';
import { getPlatformLabel } from '@/utils/platformIcons';

type Props = { platform: EngagementSettingsPlatform };

export const getServerSideProps: GetServerSideProps<Props> = async (ctx) => {
  const platform = engagementSettingsPlatform(ctx.params?.platform);
  return platform ? { props: { platform } } : { notFound: true };
};

export default function EngagementPlatformSettingsPage({ platform }: Props) {
  const { selectedCompanyId, companies } = useCompanyContext();
  const list = Array.isArray(companies) ? companies : [];
  const label = getPlatformLabel(platform) || platform;
  return (
    <>
      <Head><title>{`${label} engagement settings | Omnivyra`}</title></Head>
      <main className="min-h-screen bg-gray-50 px-4 py-8 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-3xl space-y-6">
          <header className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-blue-700">Settings · Integrations</p>
            <h1 className="mt-2 text-2xl font-bold text-gray-900">{label}</h1>
            <Link href="/engagement" className="mt-3 inline-block text-xs font-medium text-blue-700 hover:underline">Go to Engagement →</Link>
          </header>
          {platform === 'linkedin' ? <RevokeResultCarryOver companies={list} /> : null}
          {!selectedCompanyId ? (
            <div className="rounded-2xl border border-gray-200 bg-white p-10 text-center text-sm text-gray-500">
              Select a company first.
            </div>
          ) : (
            <EngagementPlatformSettings key={selectedCompanyId} companyId={selectedCompanyId} platform={platform} />
          )}
        </div>
      </main>
    </>
  );
}
