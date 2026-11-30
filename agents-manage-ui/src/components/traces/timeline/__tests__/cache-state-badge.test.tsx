// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { CacheStateBadge } from '@/components/traces/timeline/cache-state-badge';

describe('CacheStateBadge', () => {
  afterEach(cleanup);

  test('shows a hit whenever tokens were read from the cache', () => {
    render(<CacheStateBadge readTokens={15927} writeTokens={3324} />);

    const badge = screen.getByLabelText(/Cache hit.*15,927 read \/ 3,324 write/i);
    expect(badge).toHaveTextContent('HIT');
    expect(badge).toHaveAttribute('tabindex', '0');
    expect(badge.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  test('shows a cache write when only written tokens were reported', () => {
    render(<CacheStateBadge writeTokens={15927} />);

    const badge = screen.getByLabelText(/Cache written.*0 read \/ 15,927 write/i);
    expect(badge).toHaveTextContent('Cache written');
  });

  test.each([
    {},
    { readTokens: 0, writeTokens: 0 },
  ])('renders no badge without positive cache token counts (%o)', (counts) => {
    const { container } = render(<CacheStateBadge {...counts} />);

    expect(container).toBeEmptyDOMElement();
  });
});
