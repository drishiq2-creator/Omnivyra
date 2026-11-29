/**
 * @jest-environment jsdom
 *
 * E2 (2026-11-29): the inbox disables X Reply with the registry's reason.
 *
 * StandardMessage reads resolveEngagementCapability(platform, 'reply') and
 * disables the button with `title = capability.reason` (the FIX-3 pattern).
 * The real capability map is used, not a mock. Control: a LinkedIn message
 * rendered by the same component has an enabled Reply and no refusal title;
 * X Like stays enabled.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/components/ui/PlatformIcon', () => ({
  __esModule: true,
  default: () => null,
}));

import { StandardMessage } from '../../../components/engagement/inbox/StandardMessage';

function message(platform: string): any {
  return {
    id: `m-${platform}`,
    thread_id: 't1',
    platform,
    content: 'hello there',
    author_name: 'Someone',
    author_self: false,
    author_id: 'a-1',
    like_count: 0,
    platform_created_at: '2026-11-01T00:00:00Z',
    created_at: '2026-11-01T00:00:00Z',
  };
}

describe('E2 StandardMessage reflects the X reply restriction', () => {
  it.each(['x', 'twitter'])('%s: Reply is disabled and titled with the summoned-account reason', (platform) => {
    render(<StandardMessage message={message(platform)} onReply={() => undefined} onLike={() => undefined} />);
    const reply = screen.getByRole('button', { name: /reply/i });
    expect(reply).toBeDisabled();
    expect(reply.getAttribute('title') ?? '').toMatch(/mentioned or quoted/i);
    // UPDATED (E2 D-E2-1): X like app approval is unverified, so Like is
    // disabled too, with the approval reason.
    const like = screen.getByRole('button', { name: /like/i });
    expect(like).toBeDisabled();
    expect(like.getAttribute('title') ?? '').toMatch(/App approval not verified/);
  });

  it('control: LinkedIn Reply in the same component is enabled with no refusal title', () => {
    render(<StandardMessage message={message('linkedin')} onReply={() => undefined} onLike={() => undefined} />);
    const reply = screen.getByRole('button', { name: /reply/i });
    expect(reply).not.toBeDisabled();
    expect(reply.getAttribute('title')).toBeNull();
    expect(screen.getByRole('button', { name: /like/i })).not.toBeDisabled(); // LinkedIn like verified
  });
});
