import { useState } from 'react'
import { Button } from './Card'

// Wherever this copy of the app is served from, without the in-app page.
function appLink(): string {
  return `${window.location.origin}${window.location.pathname}`
}

export function JoinCode({
  code,
  invitee,
  busy,
  onRegenerate,
  onRevoke,
}: {
  code: string
  /** Who it's for, as it reads in the shared message, e.g. "nanny". */
  invitee: string
  busy: boolean
  onRegenerate: () => void
  onRevoke: () => void
}) {
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const canShare = typeof navigator.share === 'function'

  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopyFailed(false)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopyFailed(true)
    }
  }

  async function share() {
    try {
      await navigator.share({
        text: `Join our household on Nannager as a ${invitee}. Create an account at ${appLink()}, choose “Join a household”, and enter ${code}.`,
      })
    } catch {
      // Closing the share sheet lands here too; there's nothing to fix.
    }
  }

  return (
    <div className="space-y-3">
      <p className="rounded-xl bg-gray-50 px-4 py-3 text-center font-mono text-2xl font-bold tracking-widest text-gray-900 select-all dark:bg-gray-900 dark:text-gray-50">
        {code}
      </p>
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1" onClick={copy}>
          {copied ? '✓ Copied' : 'Copy code'}
        </Button>
        {canShare && (
          <Button className="flex-1" onClick={share}>
            Share invite
          </Button>
        )}
      </div>
      {copyFailed && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">Couldn't copy. Press and hold the code instead.</p>
      )}
      <div className="flex justify-between">
        <button
          type="button"
          className="min-h-11 text-sm text-blue-600 disabled:opacity-50 dark:text-blue-400"
          disabled={busy}
          onClick={onRegenerate}
        >
          Get a new code
        </button>
        <button
          type="button"
          className="min-h-11 text-sm text-red-600 disabled:opacity-50 dark:text-red-400"
          disabled={busy}
          onClick={onRevoke}
        >
          Turn off code
        </button>
      </div>
    </div>
  )
}
