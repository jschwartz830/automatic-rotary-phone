import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'

/** A settings menu: rows that each open their own page. */
export function MenuList({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y divide-gray-100 overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm shadow-gray-900/5 dark:divide-gray-700 dark:border-gray-800 dark:bg-gray-800 dark:shadow-none">
      {children}
    </div>
  )
}

export function MenuLink({ to, label, detail }: { to: string; label: string; detail?: string | null }) {
  return (
    <Link
      to={to}
      className="flex min-h-14 items-center justify-between gap-3 px-4 py-2.5 active:bg-gray-50 dark:active:bg-gray-900"
    >
      <span className="min-w-0">
        <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{label}</span>
        {detail && <span className="block truncate text-xs text-gray-500 dark:text-gray-400">{detail}</span>}
      </span>
      <span className="shrink-0 text-gray-400 dark:text-gray-500" aria-hidden>›</span>
    </Link>
  )
}

/** Title of a settings page, with the way back to the menu it came from. */
export function SubPageHeader({ backTo, backLabel, title }: { backTo: string; backLabel: string; title: string }) {
  return (
    <div>
      <Link to={backTo} className="-ml-1 inline-flex min-h-11 items-center px-1 text-sm text-blue-600 dark:text-blue-400">
        ‹ {backLabel}
      </Link>
      <h1 className="text-xl font-bold text-gray-900 dark:text-gray-50">{title}</h1>
    </div>
  )
}
