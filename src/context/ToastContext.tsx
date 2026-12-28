import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { errorMessage } from '../lib/errors'
import type { Undo } from '../lib/recordActions'

interface Toast {
  id: number
  message: string
  undo?: Undo
}

interface ToastContextValue {
  /** Confirms an action, with an Undo button when `undo` is given. */
  showToast: (message: string, undo?: Undo) => void
  /** Goes up after an undo, so whichever screen is open knows to reload. */
  dataVersion: number
}

const ToastContext = createContext<ToastContextValue | undefined>(undefined)

const VISIBLE_MS = 7000

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<Toast | null>(null)
  const [undoing, setUndoing] = useState(false)
  const [dataVersion, setDataVersion] = useState(0)
  const nextId = useRef(0)
  const timer = useRef<number | undefined>(undefined)

  const showToast = useCallback((message: string, undo?: Undo) => {
    window.clearTimeout(timer.current)
    const id = ++nextId.current
    setToast({ id, message, undo })
    timer.current = window.setTimeout(() => setToast((current) => (current?.id === id ? null : current)), VISIBLE_MS)
  }, [])

  async function handleUndo(undo: Undo) {
    window.clearTimeout(timer.current)
    setUndoing(true)
    try {
      await undo()
      showToast('Undone')
    } catch (err) {
      showToast(errorMessage(err, 'Could not undo that.'))
    } finally {
      setUndoing(false)
      setDataVersion((v) => v + 1)
    }
  }

  const value = useMemo(() => ({ showToast, dataVersion }), [showToast, dataVersion])

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div role="status" className="pointer-events-none fixed inset-x-0 bottom-16 z-60 mx-auto flex max-w-md justify-center px-4">
        {toast && (
          <div
            key={toast.id}
            className="pointer-events-auto flex w-full items-center justify-between gap-3 rounded-xl bg-gray-900 pl-4 text-sm text-white shadow-lg dark:bg-gray-100 dark:text-gray-900"
          >
            <span className="py-3">{toast.message}</span>
            {toast.undo ? (
              <button
                type="button"
                className="min-h-11 shrink-0 px-4 font-semibold underline disabled:opacity-50"
                disabled={undoing}
                onClick={() => handleUndo(toast.undo!)}
              >
                {undoing ? 'Undoing…' : 'Undo'}
              </button>
            ) : (
              <span className="pr-4" />
            )}
          </div>
        )}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used within ToastProvider')
  return ctx
}
