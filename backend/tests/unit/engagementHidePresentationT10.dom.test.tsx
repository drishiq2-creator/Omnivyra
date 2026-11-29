/**
 * @jest-environment jsdom
 *
 * T-10 (E2-B4, owner-approved 2026-11-29): the inbox message row presents the
 * comment-hide action from the capability registry — always DISABLED, titled
 * with the declaration's reason. Presentation only: there is no hide handler
 * and the button can never fire. Control: Reply on the same LinkedIn row is
 * enabled (so "disabled" is not the component disabling everything).
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/components/ui/PlatformIcon', () => ({ __esModule: true, default: () => null }));

import { StandardMessage } from '../../../components/engagement/inbox/StandardMessage';

function message(platform: string): any {
  return {
    id: `m-${platform}`, thread_id: 't1', platform, content: 'hello there', author_name: 'Someone',
    author_self: false, author_id: 'a-1', like_count: 0,
    platform_created_at: '2026-11-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z',
  };
}

describe('T-10 hide-action presentation', () => {
  it.each([
    ['linkedin', /no hide method/i],
    ['facebook', /not implemented in Omnivyra/i],
    ['instagram', /not implemented in Omnivyra/i],
    ['x', /tweet\.moderate\.write/],
  ])('%s: Hide is shown disabled with the registry reason', (platform, reason) => {
    render(<StandardMessage message={message(platform)} onReply={() => undefined} onLike={() => undefined} />);
    const hide = screen.getByRole('button', { name: /^hide$/i });
    expect(hide).toBeDisabled();
    expect(hide.getAttribute('title') ?? '').toMatch(reason);
  });

  it('control: on the same LinkedIn row Reply is enabled while Hide stays disabled and inert', () => {
    const onReply = jest.fn();
    render(<StandardMessage message={message('linkedin')} onReply={onReply} onLike={() => undefined} />);
    const reply = screen.getByRole('button', { name: /reply/i });
    expect(reply).not.toBeDisabled();
    fireEvent.click(reply);
    expect(onReply).toHaveBeenCalledTimes(1);
    const hide = screen.getByRole('button', { name: /^hide$/i });
    fireEvent.click(hide);
    expect(hide).toBeDisabled();
  });

  it('an unknown platform still renders Hide disabled (fail closed)', () => {
    render(<StandardMessage message={message('myspace')} onReply={() => undefined} onLike={() => undefined} />);
    expect(screen.getByRole('button', { name: /^hide$/i })).toBeDisabled();
  });
});
