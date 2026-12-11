/**
 * C9: "Sign in to LinkedIn" in a secure browser Omnivyra runs (SALESNAV-PLAYWRIGHT-READINESS 6, option A1).
 *
 * The user signs in ONCE, themselves, on LinkedIn's own sign-in page, shown as a live picture (canvas). Their mouse,
 * Enter / Tab / arrow keys and typed text go to that browser; nothing else can (the worker's whitelist). Omnivyra never
 * receives the password as data of its own - it is typed into LinkedIn's page - and keeps only the resulting session,
 * encrypted, for Sales Navigator reading (never for likes, replies or messages).
 *
 * Shown only when NEXT_PUBLIC_SALESNAV_SERVER_LOGIN_ENABLED is exactly 'true' (default OFF), and the button only when
 * the server says the RPA gate is OPEN for this company (GET /api/salesnav/setup?transport=rpa). The token route and
 * the worker re-check everything; this only hides the screen. Disconnect closes the socket and CLEARS the canvas.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';

export function isServerSignInUiEnabled(value: string | undefined = process.env.NEXT_PUBLIC_SALESNAV_SERVER_LOGIN_ENABLED): boolean {
  return value === 'true';
}

const NAMED_KEYS = new Set(['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
const VIEW = { width: 1280, height: 800 };

type Gate = { state: 'loading' } | { state: 'open' } | { state: 'closed'; reason: string } | { state: 'unknown' };
type Phase = 'idle' | 'connecting' | 'live' | 'verifying' | 'succeeded' | 'failed' | 'revoked' | 'revoke_not_proven' | 'busy';

const STATUS_TEXT: Record<Phase, string> = {
  idle: '',
  connecting: 'Starting a secure browser…',
  live: 'Sign in to LinkedIn below. Complete any verification LinkedIn asks for.',
  verifying: 'Checking your Sales Navigator account…',
  succeeded: 'Connected. Omnivyra can now read the Sales Navigator lists you submit, within your daily allowance.',
  revoked: 'Disconnected. The sign-in was revoked and nothing was kept.',
  revoke_not_proven: 'The disconnect could not be confirmed: the stored LinkedIn session may still exist. Press "Disconnect LinkedIn sign-in" again.',
  failed: 'The sign-in did not complete. Nothing was saved.',
  // G-4: the worker had no free browser slot within its bound (REMOTE_LOGIN_BUSY): nothing was started
  busy: 'The sign-in service is busy. Nothing was started - try again shortly.',
};

export default function ServerSignInPanel({ companyId, isCompanyAdmin, webSocketImpl }: {
  companyId: string;
  /** Owner 2026-12-07: only a Company Admin may start a sign-in (display only; the token route re-checks the role). */
  isCompanyAdmin: boolean;
  /** Tests only. */
  webSocketImpl?: typeof WebSocket;
}) {
  const [gate, setGate] = useState<Gate>({ state: 'loading' });
  const [phase, setPhase] = useState<Phase>('idle');
  const [code, setCode] = useState<string | null>(null);
  const [frames, setFrames] = useState(0);
  const [disc, setDisc] = useState<{ state: 'idle' | 'working' | 'done' | 'failed'; text?: string }>({ state: 'idle' });
  const wsRef = useRef<WebSocket | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastMove = useRef(0);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const r = await apiFetch(`/api/salesnav/setup?companyId=${encodeURIComponent(companyId)}&transport=rpa`);
        const b = r.ok ? await r.json() : null;
        if (!live) return;
        if (!b || !b.gate) setGate({ state: 'unknown' });
        else setGate(b.gate.allowed === true ? { state: 'open' } : { state: 'closed', reason: String(b.gate.reason ?? 'closed') });
      } catch { if (live) setGate({ state: 'unknown' }); }
    })();
    return () => { live = false; };
  }, [companyId]);

  const clearCanvas = useCallback(() => {
    const c = canvasRef.current;
    try { c?.getContext('2d')?.clearRect(0, 0, c.width, c.height); } catch { /* no 2d context (tests) */ }
    setFrames(0);
  }, []);

  const disconnect = useCallback(() => {
    const ws = wsRef.current;
    wsRef.current = null;
    try { ws?.send(JSON.stringify({ t: 'close' })); } catch { /* closed */ }
    try { ws?.close(); } catch { /* closed */ }
    clearCanvas();
    setPhase((p) => (p === 'succeeded' || p === 'failed' || p === 'revoked' || p === 'revoke_not_proven' || p === 'busy' ? p : 'idle'));
  }, [clearCanvas]);

  useEffect(() => () => { try { wsRef.current?.close(); } catch { /* closed */ } }, []);

  const send = (m: unknown) => { const ws = wsRef.current; if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

  const start = async () => {
    setPhase('connecting'); setCode(null);
    let t: { token?: string; wsUrl?: string; protocol?: string } | null = null;
    try {
      const r = await apiFetch(`/api/salesnav/remote-login/token?companyId=${encodeURIComponent(companyId)}`, { method: 'POST' });
      t = r.ok ? await r.json() : null;
      if (!r.ok) setCode(String((await r.json().catch(() => ({})))?.error ?? r.status));
    } catch { t = null; }
    if (!t?.token || !t.wsUrl || !t.protocol) { setPhase('failed'); return; }
    const WS = webSocketImpl ?? WebSocket;
    const ws = new WS(t.wsUrl, [t.protocol, t.token]);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;
    ws.onopen = () => setPhase('live');
    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data === 'string') {
        let m: any = null;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m?.type === 'state') {
          if (m.state === 'verifying') setPhase('verifying');
          else if (m.state === 'succeeded') { setPhase('succeeded'); disconnect(); }
          else if ((m.state === 'failed' || m.state === 'closed') && m.code === 'revoked') { setCode(null); setPhase('revoked'); disconnect(); }
          else if ((m.state === 'failed' || m.state === 'closed') && m.code === 'revoke_not_proven') { setCode(null); setPhase('revoke_not_proven'); disconnect(); }
          else if (m.state === 'failed' && m.code === 'REMOTE_LOGIN_BUSY') { setCode(null); setPhase('busy'); disconnect(); }
          else if (m.state === 'failed' || m.state === 'closed') { setCode(typeof m.code === 'string' ? m.code : null); setPhase('failed'); disconnect(); }
        }
        return;
      }
      setFrames((n) => n + 1);
      const c = canvasRef.current;
      if (!c || typeof createImageBitmap !== 'function') return;
      createImageBitmap(new Blob([ev.data], { type: 'image/jpeg' }))
        .then((img) => { try { c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height); } catch { /* gone */ } })
        .catch(() => undefined);
    };
    ws.onclose = () => { if (wsRef.current === ws) { wsRef.current = null; clearCanvas(); setPhase((p) => (p === 'live' || p === 'connecting' || p === 'verifying' ? 'failed' : p)); } };
  };

  // The notice: "You can disconnect it at any time, and it is then deleted". Always offered (whatever the gate says):
  // the server revokes and deletes the stored Sales Navigator session and closes a live sign-in within ~15 s.
  const disconnectStored = async () => {
    disconnect();
    setDisc({ state: 'working' });
    try {
      const r = await apiFetch(`/api/salesnav/remote-login/disconnect?companyId=${encodeURIComponent(companyId)}`, { method: 'POST' });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) { setDisc({ state: 'failed', text: `Disconnect did not complete (${String(b?.error ?? r.status)}). Try again.` }); return; }
      setDisc({ state: 'done', text: b?.stored === 'revoked'
        ? 'Disconnected. The stored LinkedIn session was deleted.'
        : 'Disconnected. No stored LinkedIn session remained.' });
      setPhase('idle');
    } catch {
      setDisc({ state: 'failed', text: 'Disconnect did not complete. Try again.' });
    }
  };

  const pos = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * VIEW.width);
    const y = Math.round(((e.clientY - r.top) / Math.max(1, r.height)) * VIEW.height);
    return { x: Math.min(VIEW.width, Math.max(0, x)), y: Math.min(VIEW.height, Math.max(0, y)) };
  };

  if (!isServerSignInUiEnabled()) return null;
  const connected = phase === 'connecting' || phase === 'live' || phase === 'verifying';
  return (
    <div className="space-y-3 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm" data-testid="sn-server-signin">
      <h3 className="text-sm font-semibold text-gray-900">Sign in to LinkedIn (secure browser)</h3>
      <p className="text-xs text-gray-600">
        You sign in once, yourself, on LinkedIn&apos;s own page, shown here as a live picture of a browser Omnivyra runs.
        The resulting session is stored encrypted and used only to read the Sales Navigator lists you submit.
      </p>
      {gate.state === 'loading' && <p className="text-xs text-gray-500" data-testid="sn-server-signin-checking">Checking whether this is available…</p>}
      {gate.state === 'closed' && <p className="text-xs text-gray-600" data-testid="sn-server-signin-unavailable">Not available for this company yet ({gate.reason}).</p>}
      {gate.state === 'unknown' && <p className="text-xs text-gray-600" data-testid="sn-server-signin-unavailable">Availability could not be checked. Reload to try again.</p>}
      {gate.state === 'open' && !connected && !isCompanyAdmin && (
        <p className="text-xs text-gray-600" data-testid="sn-server-signin-admin-only">Only a Company Admin can connect a LinkedIn account here.</p>
      )}
      {gate.state === 'open' && !connected && isCompanyAdmin && (
        <button type="button" data-testid="sn-server-signin-start" onClick={() => { void start(); }}
          className="rounded-lg bg-purple-600 px-3 py-2 text-xs font-semibold text-white hover:bg-purple-700">
          Sign in to LinkedIn
        </button>
      )}
      {gate.state !== 'loading' && (
        <button type="button" data-testid="sn-server-signin-disconnect-stored" disabled={disc.state === 'working'} onClick={() => { void disconnectStored(); }}
          className="ml-2 rounded-lg border border-red-300 px-3 py-2 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">
          Disconnect LinkedIn sign-in
        </button>
      )}
      {disc.text && <p className="text-xs text-gray-700" data-testid="sn-server-signin-disconnect-result">{disc.text}</p>}
      {phase !== 'idle' && <p className="text-xs text-gray-700" data-testid="sn-server-signin-status">{STATUS_TEXT[phase]}{code ? ` (${code})` : ''}</p>}
      {connected && (
        <>
          <canvas ref={canvasRef} width={VIEW.width} height={VIEW.height} tabIndex={0} data-testid="sn-server-signin-canvas" data-frames={frames}
            className="w-full rounded-lg border border-gray-300 outline-none focus:ring-2 focus:ring-purple-500"
            onMouseDown={(e) => { e.currentTarget.focus(); send({ t: 'mouse', type: 'mousePressed', ...pos(e), button: 'left', clickCount: 1 }); }}
            onMouseUp={(e) => send({ t: 'mouse', type: 'mouseReleased', ...pos(e), button: 'left', clickCount: 1 })}
            onMouseMove={(e) => { const n = Date.now(); if (n - lastMove.current < 50) return; lastMove.current = n; send({ t: 'mouse', type: 'mouseMoved', ...pos(e), button: 'none', clickCount: 0 }); }}
            onWheel={(e) => send({ t: 'wheel', ...pos(e as unknown as React.MouseEvent<HTMLCanvasElement>), deltaX: Math.max(-2000, Math.min(2000, Math.round(e.deltaX))), deltaY: Math.max(-2000, Math.min(2000, Math.round(e.deltaY))) })}
            onKeyDown={(e) => {
              if (NAMED_KEYS.has(e.key)) { e.preventDefault(); send({ t: 'key', type: 'keyDown', key: e.key, modifiers: e.shiftKey ? 8 : 0 }); send({ t: 'key', type: 'keyUp', key: e.key, modifiers: e.shiftKey ? 8 : 0 }); return; }
              if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); send({ t: 'text', text: e.key }); }
            }}
            onPaste={(e) => { const s = e.clipboardData.getData('text').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 256); if (s) send({ t: 'text', text: s }); e.preventDefault(); }}
          />
          <button type="button" data-testid="sn-server-signin-disconnect" onClick={disconnect}
            className="rounded-lg border border-gray-300 px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50">
            Cancel and disconnect
          </button>
        </>
      )}
    </div>
  );
}
