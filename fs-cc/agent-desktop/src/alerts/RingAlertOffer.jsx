import React, { useState } from 'react';
import { BellRing } from 'lucide-react';
import { Button } from '../ui/primitives.jsx';
import { shouldOfferPermission, askPermission, rememberAsked } from './ringAlert.js';

/**
 * One-time note offering a browser notification for calls that ring while the tab is
 * in the background. The browser permission prompt opens only from "Turn on".
 */
export default function RingAlertOffer() {
  const [show, setShow] = useState(() => shouldOfferPermission());
  if (!show) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-panel-border bg-panel-surface px-3 py-2 text-xs text-ink">
      <BellRing size={14} className="text-ink-dim shrink-0" aria-hidden="true" />
      <span className="flex-1 min-w-[12rem]">Get an alert when a call rings while this tab is in the background.</span>
      <Button size="sm" variant="primary" className="h-7" onClick={async () => { setShow(false); await askPermission(); }}>Turn on</Button>
      <Button size="sm" variant="ghost" className="h-7" onClick={() => { rememberAsked(); setShow(false); }}>Not now</Button>
    </div>
  );
}
