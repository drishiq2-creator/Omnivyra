/**
 * /super-admin/salesnav-seat-evidence
 *
 * G-4 (owner decision 2026-12-04): the minimal Super Admin panel for Sales Navigator SEAT EVIDENCE - the only way an
 * account becomes eligible. Per company: every linked LinkedIn member (opaque id), its eligibility state, expiry and
 * evidence reference; record / renew (a reference + an expiry) and revoke. Owner 2026-12-04: also the COMPANY
 * entitlement (set / update / revoke) - without one the company reads nothing. The server resolves the Super Admin role
 * from the session; this page sends no role. Seat evidence is NOT provider authorisation: legal stops still apply.
 */

import React, { useCallback, useState } from 'react';
import Head from 'next/head';
import { apiFetch } from '../../lib/apiFetch';

type Member = {
  memberId: string; state: 'verified' | 'unverified' | 'expired' | 'unreadable'; mechanism: string | null; verifiedAt: string | null;
  expiresAt: string | null; evidenceRef: string | null; dailyAllocation: number | null; suspended: boolean;
};
const STATE_COLOR: Record<Member['state'], string> = { verified: '#16794a', unverified: '#666', expired: '#9a6b00', unreadable: '#9a1f1f' };
/** 060: WHICH mechanism made the record - Super Admin evidence, or a Company Admin attestation (owner D-3 changed). */
const mechanismLabel = (m: string | null) =>
  m === 'company_admin_seat_attestation' ? 'Company Admin attestation' : m === 'super_admin_seat_evidence' ? 'Super Admin evidence' : '-';
const API = '/api/super-admin/salesnav-seat-evidence';
type Entitlement = { state: 'entitled' | 'not_entitled' | 'unreadable'; entitlementDaily: number | null; suspended: boolean };
/** The GLOBAL central policy for eligible Sales Navigator accounts (integration 2026-12-04). */
type Policy = { state: 'set' | 'default'; defaultDaily: number; maxDaily: number; effectiveFrom: string | null };

export default function SalesNavSeatEvidencePage() {
  const [companyId, setCompanyId] = useState('');
  const [members, setMembers] = useState<Member[] | null>(null);
  const [entitlement, setEntitlement] = useState<Entitlement | null>(null);
  const [entDraft, setEntDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [ref, setRef] = useState<Record<string, string>>({});
  const [days, setDays] = useState<Record<string, string>>({});
  const [policy, setPolicy] = useState<Policy | null>(null);
  // owner 2026-12-04: eligible accounts default 150 per day, absolute ceiling 200 (prefilled; the Super Admin saves it)
  const [policyDefault, setPolicyDefault] = useState('150');
  const [policyMax, setPolicyMax] = useState('200');

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await apiFetch(`${API}?companyId=${encodeURIComponent(companyId.trim())}`);
      const json = await res.json();
      if (!res.ok) { setMembers(null); setEntitlement(null); setError(json.error ?? `HTTP ${res.status}`); return; }   // never "no members" on a failure
      setMembers(json.members ?? []);
      setEntitlement(json.entitlement ?? null);
      setPolicy(json.policy ?? null);
    } catch (e) { setMembers(null); setError((e as Error)?.message ?? 'load failed'); }
  }, [companyId]);

  const act = async (memberId: string, action: 'record' | 'renew' | 'revoke') => {
    setBusy(memberId); setError(null);
    try {
      const d = Number(days[memberId] ?? '30');
      const expiresAt = new Date(Date.now() + (Number.isFinite(d) ? d : 30) * 86400_000).toISOString();
      const res = await apiFetch(API, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: companyId.trim(), memberId, action, evidenceRef: ref[memberId] ?? '', expiresAt }),
      });
      const json = await res.json();
      if (!res.ok) setError(json.error === 'NEW_EVIDENCE_REQUIRED'
        ? `${memberId}: that reference was already used for this account - enter a NEW evidence reference`
        : json.error === 'EVIDENCE_HISTORY_FULL'
        ? `${memberId}: this account has used 100 evidence references - it needs a DBA to archive its history`
        : `${memberId}: ${json.error ?? `HTTP ${res.status}`}`);
      await load();
    } catch (e) { setError((e as Error)?.message ?? 'action failed'); }
    finally { setBusy(null); }
  };

  const entitlementAct = async (action: 'set_entitlement' | 'revoke_entitlement') => {
    setBusy('company'); setError(null);
    try {
      const res = await apiFetch(API, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: companyId.trim(), action, ...(action === 'set_entitlement' ? { entitlementDaily: Number(entDraft) } : {}) }),
      });
      const json = await res.json();
      if (!res.ok) setError(`company: ${json.error ?? `HTTP ${res.status}`}`);
      await load();
    } catch (e) { setError((e as Error)?.message ?? 'action failed'); }
    finally { setBusy(null); }
  };

  const policyAct = async () => {
    setBusy('policy'); setError(null);
    try {
      const res = await apiFetch(API, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: companyId.trim(), action: 'set_policy', defaultDaily: Number(policyDefault), maxDaily: Number(policyMax) }),
      });
      const json = await res.json();
      if (!res.ok) setError(`policy: ${json.error === 'OUT_OF_BOUNDS' ? 'values must be whole numbers with 0 <= default <= max <= 200' : json.error ?? `HTTP ${res.status}`}`);
      await load();
    } catch (e) { setError((e as Error)?.message ?? 'action failed'); }
    finally { setBusy(null); }
  };

  return (
    <div style={{ maxWidth: 1000, margin: '0 auto', padding: 24, fontFamily: 'system-ui, sans-serif' }}>
      <Head><title>Sales Navigator Seat Evidence</title></Head>
      <h1 style={{ fontSize: 22 }}>Sales Navigator seat evidence</h1>
      <p style={{ color: '#666', marginTop: 4 }}>
        Record the evidence that a linked LinkedIn account holds a Sales Navigator seat. Enter a reference to the evidence
        (a ticket or document id) - never the evidence itself or personal data. Eligibility ends at the expiry or on revoke.
        A revoked record can only be restored with NEW evidence: a previously used reference can never be reused for that
        account (the server answers NEW_EVIDENCE_REQUIRED otherwise). An account keeps at most 100 references; one at that
        cap needs a DBA to archive its history before it can take a new reference (EVIDENCE_HISTORY_FULL). This is not LinkedIn provider authorisation.
      </p>
      <div style={{ display: 'flex', gap: 8, margin: '12px 0' }}>
        <input placeholder="Company id (uuid)" value={companyId} onChange={(e) => setCompanyId(e.target.value)}
          style={{ flex: 1, padding: '6px 8px', borderRadius: 6, border: '1px solid #ccc' }} />
        <button onClick={load} disabled={!companyId.trim()} style={{ padding: '6px 12px', borderRadius: 6 }}>Load members</button>
      </div>
      {error && <p style={{ color: '#9a1f1f' }}>Error: {error}</p>}
      {policy && (
        <div style={{ border: '1px solid #e3e3e8', borderRadius: 8, padding: 12, margin: '12px 0' }} data-testid="policy-panel">
          <strong>Global allowance policy (every company)</strong>{' '}
          <span style={{ fontWeight: 600 }}>
            {policy.state === 'set'
              ? `default ${policy.defaultDaily} / max ${policy.maxDaily} contacts READ per eligible account per day (since ${policy.effectiveFrom ? new Date(policy.effectiveFrom).toLocaleString() : '-'})`
              : 'No policy row is set: the database applies 200 per account per day (default 200 / max 200).'}
          </span>
          <p style={{ color: '#666', margin: '6px 0' }}>
            Owner policy: eligible accounts 150 per day by default, absolute ceiling 200; free LinkedIn accounts 0. Saving adds a
            new effective-dated row (history is kept and audited). A company still needs its own entitlement, and each account
            a current seat record; a Company Admin can allocate within the max. This is not LinkedIn provider authorisation.
          </p>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <label>Default <input type="number" min={0} max={200} value={policyDefault} onChange={(e) => setPolicyDefault(e.target.value)} style={{ width: 80, padding: '4px 8px' }} /></label>
            <label>Max <input type="number" min={0} max={200} value={policyMax} onChange={(e) => setPolicyMax(e.target.value)} style={{ width: 80, padding: '4px 8px' }} /></label>
            <button disabled={busy === 'policy' || policyDefault.trim() === '' || policyMax.trim() === ''} onClick={policyAct}>Save policy</button>
          </div>
        </div>
      )}
      {entitlement && (
        <div style={{ border: '1px solid #e3e3e8', borderRadius: 8, padding: 12, margin: '12px 0' }}>
          <strong>Company entitlement</strong>{' '}
          <span style={{ color: entitlement.state === 'entitled' ? '#16794a' : '#9a1f1f', fontWeight: 600 }}>
            {entitlement.state === 'entitled' ? `${entitlement.entitlementDaily} contacts READ per day${entitlement.suspended ? ' (suspended)' : ''}` : 'not entitled - this company reads nothing'}
          </span>
          <div style={{ marginTop: 8, display: 'flex', gap: 6 }}>
            <input type="number" min={0} max={100000} placeholder="contacts READ per day" value={entDraft} onChange={(e) => setEntDraft(e.target.value)}
              style={{ width: 160, padding: '4px 8px' }} />
            <button disabled={busy === 'company' || entDraft.trim() === ''} onClick={() => entitlementAct('set_entitlement')}>
              {entitlement.state === 'entitled' ? 'Update' : 'Set'} entitlement
            </button>
            <button disabled={busy === 'company' || entitlement.state !== 'entitled'} onClick={() => entitlementAct('revoke_entitlement')}>Revoke entitlement</button>
          </div>
        </div>
      )}
      {members && members.length === 0 && <p>This company has no linked Sales Navigator accounts.</p>}
      {members && members.length > 0 && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead><tr style={{ textAlign: 'left', borderBottom: '1px solid #ddd' }}>
            <th>Member (LinkedIn id)</th><th>State</th><th>Mechanism</th><th>Expires</th><th>Reference</th><th>Allocation</th><th>Evidence ref / days</th><th />
          </tr></thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.memberId} style={{ borderBottom: '1px solid #f0f0f0' }}>
                <td style={{ fontFamily: 'monospace' }}>{m.memberId}</td>
                <td style={{ color: STATE_COLOR[m.state], fontWeight: 600 }}>{m.state}{m.suspended ? ' (suspended)' : ''}</td>
                <td>{mechanismLabel(m.mechanism)}</td>
                <td>{m.expiresAt ? new Date(m.expiresAt).toLocaleString() : '-'}</td>
                <td>{m.evidenceRef ?? '-'}</td>
                <td>{m.dailyAllocation ?? 'default'}</td>
                <td>
                  <input placeholder="TICKET-123" value={ref[m.memberId] ?? ''} onChange={(e) => setRef((r) => ({ ...r, [m.memberId]: e.target.value }))}
                    style={{ width: 120, padding: '3px 6px' }} />
                  <input type="number" min={1} max={400} value={days[m.memberId] ?? '30'} onChange={(e) => setDays((d) => ({ ...d, [m.memberId]: e.target.value }))}
                    style={{ width: 60, padding: '3px 6px', marginLeft: 4 }} />
                </td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <button disabled={busy === m.memberId} onClick={() => act(m.memberId, m.state === 'unverified' ? 'record' : 'renew')}>
                    {m.state === 'unverified' ? 'Record' : 'Renew'}
                  </button>{' '}
                  <button disabled={busy === m.memberId || m.state === 'unverified'} onClick={() => act(m.memberId, 'revoke')}>Revoke</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
