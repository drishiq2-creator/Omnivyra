/**
 * G N5 (2026-12-09, defence in depth): an auto-rule never executes a DIRECT MESSAGE without a human. Engagement never
 * establishes outreach consent (owner rule). Unreachable today (the community_ai_auto_rules CHECK does not allow 'dm';
 * prod has 0 active rules), and must stay blocked if either changes. Pure function, no I/O.
 */
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: jest.fn() }));

import { isAutoRuleHardBlocked } from '../../services/communityAiAutoRuleService';

const plain = { suggested_text: 'Thanks for the comment!' };

describe('auto-rule hard block', () => {
  it("CRITICAL: a 'dm' action is hard-blocked even at low risk with plain text", () => {
    expect(isAutoRuleHardBlocked(plain, 'dm', 'low')).toBe(true);
  });
  it('the existing hard blocks still hold (follow, influencer, high risk, URL)', () => {
    expect(isAutoRuleHardBlocked(plain, 'follow', 'low')).toBe(true);
    expect(isAutoRuleHardBlocked({ ...plain, influencer: true }, 'reply', 'low')).toBe(true);
    expect(isAutoRuleHardBlocked(plain, 'reply', 'high')).toBe(true);
    expect(isAutoRuleHardBlocked({ suggested_text: 'see https://x.example' }, 'reply', 'low')).toBe(true);
  });
  it('CONTROL: a low-risk plain reply / like is not hard-blocked', () => {
    expect(isAutoRuleHardBlocked(plain, 'reply', 'low')).toBe(false);
    expect(isAutoRuleHardBlocked(plain, 'like', 'medium')).toBe(false);
  });
});
