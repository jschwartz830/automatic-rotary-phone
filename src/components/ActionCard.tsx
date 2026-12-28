const TONES = {
  urgent: 'border-red-200 bg-red-50 text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300',
  warning: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300',
  info: 'border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300',
}

export interface ActionCardButton {
  label: string
  primary?: boolean
  onClick: () => void
}

// One thing on Home: tap it to open the record, or use a button to settle it
// without leaving the page.
export function ActionCard({
  tone,
  title,
  detail,
  onOpen,
  actions = [],
  busy = false,
}: {
  tone: keyof typeof TONES
  title: string
  detail?: string
  onOpen: () => void
  actions?: ActionCardButton[]
  busy?: boolean
}) {
  return (
    <div className={`rounded-xl border text-sm ${TONES[tone]}`}>
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2.5 text-left active:opacity-80"
      >
        <span className="min-w-0">
          <span className="block font-medium">{title}</span>
          {detail && <span className="block text-xs">{detail}</span>}
        </span>
        <span className="shrink-0 opacity-50" aria-hidden>›</span>
      </button>
      {actions.length > 0 && (
        <div className="flex gap-2 px-3 pb-3">
          {actions.map((a) => (
            <button
              key={a.label}
              type="button"
              disabled={busy}
              onClick={a.onClick}
              className={`min-h-11 flex-1 rounded-xl px-3 font-semibold disabled:opacity-50 ${
                a.primary
                  ? 'bg-gray-900 text-white active:bg-gray-700 dark:bg-gray-100 dark:text-gray-900'
                  : 'bg-white text-gray-900 ring-1 ring-gray-200 active:bg-gray-100 dark:bg-gray-800 dark:text-gray-100 dark:ring-gray-700'
              }`}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
