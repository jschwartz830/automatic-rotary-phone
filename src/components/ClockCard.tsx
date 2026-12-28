import { useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { useHousehold } from '../context/HouseholdContext'
import { usePreferences } from '../context/PreferencesContext'
import { useToast } from '../context/ToastContext'
import { formatHours } from '../lib/dates'
import { errorMessage } from '../lib/errors'
import { clockedHours, clockIn, clockOut } from '../lib/recordActions'
import { formatDateTime } from '../lib/time'
import type { ScheduleShift, TimeEntry } from '../lib/types'
import { Button, Card, Field, inputClass } from './Card'
import { Modal } from './Modal'
import { StatusChip } from './StatusChip'

const BREAK_CHOICES = [0, 15, 30, 45, 60]

// The nanny's clock in/out, shown on both Home and Time.
export function ClockCard({
  caregiverId,
  activeEntry,
  todaysShift,
  overdue,
  onChanged,
}: {
  caregiverId: string
  activeEntry: TimeEntry | null
  todaysShift: ScheduleShift | null
  overdue: boolean
  onChanged: () => Promise<void>
}) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const { timeFormat } = usePreferences()
  const { showToast } = useToast()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Set when Clock out is tapped, so answering the break question doesn't add time.
  const [clockOutAt, setClockOutAt] = useState<string | null>(null)

  async function handleClockIn() {
    if (!household || !user) return
    setBusy(true)
    setError(null)
    try {
      await clockIn({ householdId: household.id, userId: user.id }, caregiverId, todaysShift?.id ?? null)
      await onChanged()
    } catch (err) {
      setError(errorMessage(err, 'Could not clock in.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      {activeEntry?.clock_in_at ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              Clocked in since {formatDateTime(activeEntry.clock_in_at, timeFormat)}
            </p>
            {overdue && <StatusChip status="missing_clock_out" label="Overdue" />}
          </div>
          <Button className="w-full" variant="danger" onClick={() => setClockOutAt(new Date().toISOString())}>
            Clock out
          </Button>
        </div>
      ) : (
        <Button className="w-full" onClick={handleClockIn} disabled={busy}>
          {busy ? 'Clocking in…' : 'Clock in'}
        </Button>
      )}
      {error && <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>}
      {activeEntry && clockOutAt && (
        <ClockOutSheet
          entry={activeEntry}
          clockOutAt={clockOutAt}
          defaultBreak={todaysShift && !todaysShift.paid_break ? todaysShift.break_minutes : 0}
          onClose={() => setClockOutAt(null)}
          onDone={async (hours) => {
            setClockOutAt(null)
            showToast(`Clocked out · ${formatHours(hours)} sent for approval`)
            await onChanged()
          }}
        />
      )}
    </Card>
  )
}

function ClockOutSheet({
  entry,
  clockOutAt,
  defaultBreak,
  onClose,
  onDone,
}: {
  entry: TimeEntry
  clockOutAt: string
  defaultBreak: number
  onClose: () => void
  onDone: (hours: number) => Promise<void>
}) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const { timeFormat } = usePreferences()
  const [breakMinutes, setBreakMinutes] = useState(String(defaultBreak))
  const [customBreak, setCustomBreak] = useState(!BREAK_CHOICES.includes(defaultBreak))
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const minutes = Math.max(Math.round(Number(breakMinutes) || 0), 0)
  const hours = clockedHours(entry.clock_in_at!, clockOutAt, minutes)
  const longerThanShift = minutes > 0 && minutes >= clockedHours(entry.clock_in_at!, clockOutAt, 0) * 60

  async function handleClockOut() {
    if (!household || !user) return
    setSubmitting(true)
    setError(null)
    try {
      await clockOut({ householdId: household.id, userId: user.id }, entry, { clockOutAt, breakMinutes: minutes, note })
      await onDone(hours)
    } catch (err) {
      setError(errorMessage(err, 'Could not clock out.'))
      setSubmitting(false)
    }
  }

  const chip = (selected: boolean) =>
    `min-h-11 rounded-xl px-4 text-sm font-medium ${
      selected
        ? 'bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900'
        : 'bg-gray-100 text-gray-800 active:bg-gray-200 dark:bg-gray-700 dark:text-gray-100'
    }`

  return (
    <Modal title="Clock out" onClose={() => { if (!submitting) onClose() }}>
      <div className="space-y-4">
        <div>
          <p id="break-question" className="mb-2 text-sm font-medium text-gray-900 dark:text-gray-100">
            Any unpaid break?
          </p>
          <div className="flex flex-wrap gap-2" role="group" aria-labelledby="break-question">
            {BREAK_CHOICES.map((choice) => (
              <button
                key={choice}
                type="button"
                aria-pressed={!customBreak && minutes === choice}
                className={chip(!customBreak && minutes === choice)}
                onClick={() => { setCustomBreak(false); setBreakMinutes(String(choice)) }}
              >
                {choice === 0 ? 'No break' : `${choice} min`}
              </button>
            ))}
            <button type="button" aria-pressed={customBreak} className={chip(customBreak)} onClick={() => setCustomBreak(true)}>
              Other
            </button>
          </div>
        </div>
        {customBreak && (
          <Field label="Break (minutes)">
            <input
              type="number"
              inputMode="numeric"
              min="0"
              className={inputClass}
              value={breakMinutes}
              onChange={(e) => setBreakMinutes(e.target.value)}
            />
          </Field>
        )}
        <Field label="Note (optional)">
          <input className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <p className="text-sm text-gray-600 dark:text-gray-300">
          {formatDateTime(entry.clock_in_at!, timeFormat)}–{formatDateTime(clockOutAt, timeFormat)} ·{' '}
          <span className="font-semibold">{formatHours(hours)} paid</span>
        </p>
        {longerThanShift && (
          <p className="text-sm text-red-600 dark:text-red-400">That break is longer than the shift.</p>
        )}
        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <Button className="w-full" variant="danger" onClick={handleClockOut} disabled={submitting || longerThanShift}>
          {submitting ? 'Clocking out…' : 'Clock out'}
        </Button>
      </div>
    </Modal>
  )
}
