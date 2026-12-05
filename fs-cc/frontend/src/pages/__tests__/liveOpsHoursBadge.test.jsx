/** M4a — Live Operations queue table: Open / Closed / Closed · holiday badge, only for queues with a schedule. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueuePerformance } from '../liveops/Panels.jsx';

let host; let root;
beforeEach(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = true; host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const row = (name, display) => ({ name, display, waiting: 0, longest: null, breached: 0, sl: null, slaSeconds: 20, offered: 0, abandoned: 0, available: 0, loggedIn: 0, health: 'idle' });
const show = (hours) => act(async () => root.render(createElement(QueuePerformance, {
  rows: [row('billing', 'Billing'), row('support', 'Support'), row('sales', 'Sales')], selected: 'All', onSelect: vi.fn(), hours,
})));
const cell = (name) => [...host.querySelectorAll('tbody tr')].find((r) => r.textContent.includes(name));

describe('Live Operations — hours badge', () => {
  it('shows Open, Closed and Closed · holiday, and nothing for a queue without a schedule', async () => {
    await show({
      billing: { queue: 'billing@default', open: true, reason: 'open', closure_name: null },
      support: { queue: 'support@default', open: false, reason: 'holiday', closure_name: 'National Day' },
    });
    expect(cell('Billing').querySelector('[data-testid="queue-hours-badge"]').textContent).toBe('Open');
    expect(cell('Support').querySelector('[data-testid="queue-hours-badge"]').textContent).toBe('Closed · National Day');
    expect(cell('Sales').querySelector('[data-testid="queue-hours-badge"]')).toBeNull();
  });

  it('shows plain Closed outside the hours', async () => {
    await show({ sales: { queue: 'sales@default', open: false, reason: 'closed', closure_name: null } });
    expect(cell('Sales').querySelector('[data-testid="queue-hours-badge"]').textContent).toBe('Closed');
    expect(cell('Billing').querySelector('[data-testid="queue-hours-badge"]')).toBeNull();
  });
});
