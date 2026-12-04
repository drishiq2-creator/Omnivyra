/** RED stub (060 Company Admin seat attestation): implemented in the GREEN commit. */
import type { NextApiRequest, NextApiResponse } from 'next';
export type SeatAttestationDeps = Record<string, unknown>;
export async function seatAttestationHandler(_req: NextApiRequest, res: NextApiResponse, _deps: SeatAttestationDeps = {}) {
  return res.status(501).json({ error: 'NOT_IMPLEMENTED' });
}
