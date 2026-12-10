/**
 * NAV-ENGAGEMENT-001 (owner 2026-12-08): Engagement > Leads > Targets opens Lead
 * Intelligence. This two-way switch moves between the Lead Intelligence workspace
 * and the Targets list (people who fit the profile but have not shown interest yet).
 * Both views keep their existing routes.
 */
import React from 'react';
import Link from 'next/link';
import { BarChart3, Crosshair } from 'lucide-react';

export type LeadsView = 'intelligence' | 'targets';

export const LEADS_VIEW_HREF: Record<LeadsView, string> = {
  intelligence: '/lead-intelligence',
  targets: '/prospects',
};

const OPTIONS: ReadonlyArray<{ view: LeadsView; label: string; title: string; Icon: React.ElementType }> = [
  { view: 'intelligence', label: 'Lead Intelligence', title: 'Open Lead Intelligence', Icon: BarChart3 },
  { view: 'targets', label: 'Targets', title: 'Open the Targets list', Icon: Crosshair },
];

export default function LeadsViewToggle({ active }: { active: LeadsView }) {
  return (
    <nav aria-label="Leads view" className="inline-flex rounded-xl border border-gray-200 bg-gray-50 p-1" data-testid="leads-view-toggle">
      {OPTIONS.map(({ view, label, title, Icon }) => {
        const isActive = view === active;
        return (
          <Link
            key={view}
            href={LEADS_VIEW_HREF[view]}
            title={title}
            aria-current={isActive ? 'page' : undefined}
            data-testid={`leads-view-${view}`}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition ${
              isActive ? 'bg-white text-purple-700 shadow-sm' : 'text-gray-600 hover:bg-white hover:text-gray-900'
            }`}
          >
            <Icon className="h-4 w-4" aria-hidden="true" />
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
