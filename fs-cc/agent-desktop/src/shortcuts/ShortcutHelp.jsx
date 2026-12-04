import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { IconButton } from '../ui/primitives.jsx';
import { SHORTCUTS } from './shortcuts.js';

const Kbd = ({ children }) => (
  <kbd className="inline-flex items-center h-5 px-1.5 rounded border border-panel-border bg-panel-raised font-mono text-[0.6875rem] text-ink">{children}</kbd>
);

/** "?" help overlay listing the keyboard shortcuts. Esc or the close button closes it. */
export default function ShortcutHelp({ open, onClose }) {
  const closeRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    closeRef.current?.focus();
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={closeRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="shortcut-help-title"
        className="w-full max-w-sm rounded-lg focus:outline-none border border-panel-border bg-panel-surface">
        <div className="flex items-center justify-between px-4 h-11 border-b border-panel-border">
          <h2 id="shortcut-help-title" className="text-sm font-semibold text-ink">Keyboard shortcuts</h2>
          <IconButton label="Close shortcuts" className="h-8 w-8" onClick={onClose}><X size={15} /></IconButton>
        </div>
        <table className="w-full text-sm">
          <tbody>
            {SHORTCUTS.map((s) => (
              <tr key={s.action} className="border-t border-panel-border first:border-t-0">
                <td className="px-4 py-2 whitespace-nowrap">
                  {s.keys.map((k, i) => <React.Fragment key={k}>{i > 0 && <span className="mx-0.5 text-ink-faint">+</span>}<Kbd>{k}</Kbd></React.Fragment>)}
                </td>
                <td className="px-4 py-2 text-ink">{s.label}</td>
              </tr>
            ))}
            <tr className="border-t border-panel-border">
              <td className="px-4 py-2"><Kbd>?</Kbd></td>
              <td className="px-4 py-2 text-ink">Show this list</td>
            </tr>
          </tbody>
        </table>
        <p className="px-4 py-2 border-t border-panel-border text-[0.6875rem] text-ink-dim">
          Shortcuts do the same as the buttons, only when the button is available. On a Mac, use Option instead of Alt.
        </p>
      </div>
    </div>
  );
}
