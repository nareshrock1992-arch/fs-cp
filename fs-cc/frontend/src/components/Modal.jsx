import { X } from 'lucide-react';

export default function Modal({ open, title, onClose, children, footer, wide = false }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className={`relative w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} rounded-xl border dark:border-panel-border border-border dark:bg-panel-surface bg-white shadow-card-hover`}>
        <div className="flex items-center justify-between px-5 py-4 border-b dark:border-panel-border border-border">
          <h3 className="font-display font-semibold text-sm text-ink">
            {title}
          </h3>
          <button
            onClick={onClose}
            className="text-ink-faint hover:text-ink dark:hover:text-ink transition-colors"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        <div className="p-5 max-h-[70vh] overflow-y-auto">{children}</div>
        {footer && (
          <div className="px-5 py-4 border-t dark:border-panel-border border-border flex justify-end gap-2">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
