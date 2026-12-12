import { useState } from 'react';
import { UploadCloud } from 'lucide-react';
import Modal from '../Modal.jsx';
import { buttonPrimary, buttonSecondary } from '../form.jsx';
import { Queues as QueuesApi } from '../../api/client.js';

// "Apply to FreeSWITCH": shows the callcenter.conf.xml the portal will write, then
// writes it (backup kept, hand-written queues kept), reloads it and loads / reloads
// the portal's queues (POST /api/queues/export-xml). A queue with callers in it is not
// reloaded; the result says so and the next apply picks it up.

const ACTION_WORDS = {
  load: 'now running', reload: 'updated', unchanged: 'no change', unload: 'removed',
  'reload-skipped': 'not updated yet', 'unload-skipped': 'not removed yet', skipped: 'skipped', none: 'not checked',
};

export function resultLines(r) {
  if (!r) return [];
  if (!r.written) return [{ ok: false, text: r.reason || 'The file was not written.' }];
  const lines = [{ ok: true, text: `Saved ${r.file}${r.backupFile ? ` (old file kept as ${r.backupFile})` : ''}.` }];
  if (r.kept?.queues?.length) lines.push({ ok: true, text: `Kept queues not managed here: ${r.kept.queues.join(', ')}.` });
  if (r.reloadError) lines.push({ ok: false, text: r.reloadError });
  else if (r.reloaded) lines.push({ ok: true, text: 'FreeSWITCH reloaded the configuration.' });
  for (const l of r.live || []) {
    lines.push({ ok: l.ok, text: `${l.name}: ${ACTION_WORDS[l.action] || l.action}${l.message ? ` — ${l.message}` : ''}` });
  }
  return lines;
}

export default function ApplyToFreeswitch({ onApplied }) {
  const [open, setOpen] = useState(false);
  const [xml, setXml] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);

  async function show() {
    setOpen(true); setXml(null); setError(null); setResult(null);
    try { setXml(await QueuesApi.previewXml()); } catch (err) { setError(err.response?.data?.error || err.message); }
  }

  async function apply() {
    setBusy(true); setError(null);
    try {
      const r = await QueuesApi.applyXml();
      setResult(r);
      onApplied?.(r);
    } catch (err) {
      setError(err.response?.data?.error || err.message);
    } finally { setBusy(false); }
  }

  const lines = resultLines(result);
  return (
    <>
      <button type="button" onClick={show} className={buttonSecondary} title="Write the queue settings to FreeSWITCH and reload them">
        <UploadCloud size={15} /> Apply to FreeSWITCH
      </button>
      <Modal open={open} wide onClose={() => setOpen(false)} title="Apply queue settings to FreeSWITCH"
        footer={result
          ? <button className={buttonPrimary} onClick={() => setOpen(false)}>Done</button>
          : <>
              <button className={buttonSecondary} onClick={() => setOpen(false)}>Cancel</button>
              <button className={buttonPrimary} onClick={apply} disabled={busy || !xml}>{busy ? 'Applying…' : 'Apply now'}</button>
            </>}>
        {error && <p role="alert" className="text-sm text-lamp-alert mb-3">{error}</p>}
        {!result && (
          <>
            <p className="text-sm text-ink-dim mb-3">
              This writes callcenter.conf.xml with the settings below and reloads it. The old file is backed up,
              and queues written by hand in that file are kept. Callers already waiting are not cut off: a busy
              queue picks up its changes on the next apply.
            </p>
            {xml === null && !error && <p className="text-sm text-ink-dim">Loading preview…</p>}
            {xml !== null && (
              <pre aria-label="Configuration preview"
                className="text-[0.6875rem] font-mono leading-snug bg-surface-2 dark:bg-panel-raised rounded-lg p-3 overflow-auto max-h-[45vh] whitespace-pre">
                {xml}
              </pre>
            )}
          </>
        )}
        {result && (
          <ul aria-label="Apply result" className="space-y-1 text-sm">
            {lines.map((l, i) => (
              <li key={i} className={l.ok ? 'text-ink' : 'text-amber-700 dark:text-amber-300'}>{l.ok ? '✓' : '!'} {l.text}</li>
            ))}
          </ul>
        )}
      </Modal>
    </>
  );
}
