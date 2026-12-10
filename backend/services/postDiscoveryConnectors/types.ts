/** Shared types for lead-engine post discovery connectors. */
export type RawPost = {
  platform: string;
  raw_text: string;
  snippet: string;
  source_url: string;
  author_handle?: string;
  region?: string;
  language?: string;
  /** ISO date string; used for freshness scoring (<48h bonus, >30d penalty). */
  posted_at?: string;
};

export type SearchPostsParams = {
  region: string;
  keywords: string[];
};


/**
 * PL-212 (2026-12-09): NO lead-listening connector has a real source. Every one of them used to return a FIXED
 * fabricated post (e.g. source_url facebook.com/mock-<region>-1, author u/mock_<region>) for every search, and the
 * lead job then ran AI qualification (qualifyLead) on it and stored it as a listening signal. A connector without a
 * real, authorised source now REFUSES with this typed error instead: no fabricated row is returned, so nothing is
 * qualified (no AI spend) and nothing is stored. The lead job records it as a platform failure with this message.
 */
export const LISTENING_CONNECTOR_NOT_IMPLEMENTED = 'LISTENING_CONNECTOR_NOT_IMPLEMENTED' as const;

export class ListeningConnectorNotImplementedError extends Error {
  readonly code = LISTENING_CONNECTOR_NOT_IMPLEMENTED;
  constructor(readonly platform: string) {
    super(`${LISTENING_CONNECTOR_NOT_IMPLEMENTED}: lead listening on ${platform} has no implemented, authorised data source`);
    this.name = 'ListeningConnectorNotImplementedError';
  }
}

/** The ONE refusing connector shape every unimplemented platform uses (no per-platform copies). */
export function notImplementedListeningConnector(platform: string): (params: SearchPostsParams) => Promise<RawPost[]> {
  return async () => {
    throw new ListeningConnectorNotImplementedError(platform);
  };
}
