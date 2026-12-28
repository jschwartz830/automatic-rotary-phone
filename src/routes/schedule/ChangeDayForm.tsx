import { useState, type FormEvent } from 'react'
import { useAuth } from '../../context/AuthContext'
import { useHousehold } from '../../context/HouseholdContext'
import { usePreferences } from '../../context/PreferencesContext'
import { Button, Field, inputClass, timeInputClass } from '../../components/Card'
import { logAuditEvent } from '../../lib/audit'
import { hoursBetween } from '../../lib/calc'
import { formatHours } from '../../lib/dates'
import { errorMessage } from '../../lib/errors'
import { shiftHours, type GeneratedShiftOccurrence } from '../../lib/schedule'
import { supabase } from '../../lib/supabase'
import { formatTimeOfDay } from '../../lib/time'
import type { CaregiverProfile, ExceptionType, ScheduleShift } from '../../lib/types'
import {
  EXCEPTION_LABELS,
  EXCEPTION_TYPES,
  EXCEPTION_TYPES_WITH_ORIGINAL_SHIFT,
  EXCEPTION_TYPES_WITH_TIME_RANGE,
} from './constants'

type Choice = 'cancel' | 'hours' | 'holiday' | 'other'

const CHOICES: { value: Choice; label: string; needsShift: boolean }[] = [
  { value: 'cancel', label: 'Cancel', needsShift: true },
  { value: 'hours', label: 'Different hours', needsShift: true },
  { value: 'holiday', label: 'Holiday', needsShift: false },
  { value: 'other', label: 'Something else', needsShift: false },
]

// Records a one-day change to the schedule for one caregiver. The common
// cases take a tap or two; everything else sits under "Something else" and
// "More options".
export function ChangeDayForm({
  caregiver,
  date,
  dayOccs,
  onClose,
  onSaved,
}: {
  caregiver: CaregiverProfile
  date: string
  dayOccs: GeneratedShiftOccurrence[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const { timeFormat } = usePreferences()
  const firstShift = dayOccs[0]?.shift ?? null
  const [choice, setChoice] = useState<Choice | null>(null)
  const [otherType, setOtherType] = useState<ExceptionType>('added_shift')
  const [shiftId, setShiftId] = useState(firstShift?.id ?? '')
  const [start, setStart] = useState(firstShift?.start_time.slice(0, 5) ?? '09:00')
  const [end, setEnd] = useState(firstShift?.end_time.slice(0, 5) ?? '17:00')
  const [hoursOverride, setHoursOverride] = useState('')
  const [affectsPay, setAffectsPay] = useState(true)
  const [countsTowardGuaranteed, setCountsTowardGuaranteed] = useState(false)
  const [parentNote, setParentNote] = useState('')
  const [nannyNote, setNannyNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const shift = dayOccs.find((occ) => occ.shift.id === shiftId)?.shift ?? null
  // Same unpaid break as the shift being changed, so 9–5 with a 30-minute
  // break moved to 9–4 loses one hour, not half an hour.
  const newHours = hoursBetween(start, end, shift && !shift.paid_break ? shift.break_minutes : 0)

  const type: ExceptionType =
    choice === 'cancel'
      ? 'family_cancellation'
      : choice === 'holiday'
        ? 'holiday'
        : choice === 'hours'
          ? shift && newHours > shiftHours(shift) ? 'extended_shift' : 'shortened_shift'
          : otherType
  const needsOriginal = EXCEPTION_TYPES_WITH_ORIGINAL_SHIFT.includes(type)
  const needsTimeRange = EXCEPTION_TYPES_WITH_TIME_RANGE.includes(type)

  // Family-cancellation pay defaults from the canceled shift's own setting
  // (spec 15.6), so a shift marked unpaid-if-canceled doesn't have to be
  // switched off by hand every time.
  function applyPayDefault(nextType: ExceptionType, nextShift: ScheduleShift | null) {
    setAffectsPay(nextType === 'family_cancellation' ? nextShift?.paid_if_family_canceled ?? true : true)
  }

  function pickChoice(next: Choice) {
    setChoice(next)
    applyPayDefault(next === 'cancel' ? 'family_cancellation' : next === 'other' ? otherType : 'holiday', shift)
  }

  function pickShift(id: string) {
    const next = dayOccs.find((occ) => occ.shift.id === id)?.shift ?? null
    setShiftId(id)
    if (next) {
      setStart(next.start_time.slice(0, 5))
      setEnd(next.end_time.slice(0, 5))
    }
    if (type === 'family_cancellation') applyPayDefault(type, next)
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!choice || !household || !user) return
    setSubmitting(true)
    setError(null)
    try {
      const { error: insertError, data: inserted } = await supabase
        .from('schedule_exceptions')
        .insert({
          caregiver_id: caregiver.id,
          date,
          exception_type: type,
          original_schedule_shift_id: needsOriginal && shift ? shift.id : null,
          start_time: needsTimeRange ? start : null,
          end_time: needsTimeRange ? end : null,
          paid_hours: hoursOverride !== '' ? Number(hoursOverride) : needsTimeRange && needsOriginal && shift ? newHours : null,
          affects_pay: affectsPay,
          counts_toward_guaranteed_hours: countsTowardGuaranteed,
          status: 'approved',
          parent_note: parentNote || null,
          nanny_visible_note: nannyNote || null,
          created_by: user.id,
          approved_by: user.id,
        })
        .select()
        .single()
      if (insertError) throw insertError

      await logAuditEvent({
        householdId: household.id,
        actorUserId: user.id,
        entityType: 'schedule_exception',
        entityId: inserted.id,
        action: 'create',
        after: { date, exception_type: type },
      })

      onClose()
      await onSaved()
    } catch (err) {
      setError(errorMessage(err, 'Could not save change.'))
    } finally {
      setSubmitting(false)
    }
  }

  function outcome(): string | null {
    if (choice === 'cancel') {
      const hours = hoursOverride !== '' ? Number(hoursOverride) : shift ? shiftHours(shift) : 0
      if (!affectsPay) return 'Not paid.'
      return caregiver.family_cancellation_counts_toward_guarantee
        ? `${caregiver.name} is still paid for ${formatHours(hours)}.`
        : `Not paid: ${caregiver.name}'s settings don't pay for family cancellations.`
    }
    if (choice === 'hours' && shift) {
      return `${formatHours(newHours)} instead of ${formatHours(shiftHours(shift))}.`
    }
    if (choice === 'holiday') return 'Marks the day on the calendar. To pay for it, record Holiday leave under PTO.'
    return null
  }

  const note = outcome()

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div role="group" aria-label="What's changing?" className="grid grid-cols-2 gap-2">
        {CHOICES.filter((c) => !c.needsShift || dayOccs.length > 0).map((c) => (
          <button
            key={c.value}
            type="button"
            aria-pressed={choice === c.value}
            onClick={() => pickChoice(c.value)}
            className={`min-h-11 rounded-xl px-3 text-sm font-medium ${
              choice === c.value
                ? 'bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900'
                : 'bg-white text-gray-800 ring-1 ring-gray-200 active:bg-gray-100 dark:bg-gray-800 dark:text-gray-100 dark:ring-gray-700'
            }`}
          >
            {c.label}
          </button>
        ))}
      </div>

      {choice === 'other' && (
        <Field label="Type">
          <select
            className={inputClass}
            value={otherType}
            onChange={(e) => {
              const next = e.target.value as ExceptionType
              setOtherType(next)
              applyPayDefault(next, shift)
            }}
          >
            {EXCEPTION_TYPES.map((t) => (
              <option key={t} value={t}>
                {EXCEPTION_LABELS[t]}
              </option>
            ))}
          </select>
        </Field>
      )}

      {choice && needsOriginal && dayOccs.length > 1 && (
        <Field label="Which shift?">
          <select className={inputClass} value={shiftId} onChange={(e) => pickShift(e.target.value)}>
            {dayOccs.map((occ) => (
              <option key={occ.shift.id} value={occ.shift.id}>
                {formatTimeOfDay(occ.shift.start_time, timeFormat)}–{formatTimeOfDay(occ.shift.end_time, timeFormat)}
              </option>
            ))}
          </select>
        </Field>
      )}

      {choice && needsTimeRange && (
        <div className="flex gap-3">
          <Field label="Start">
            <input type="time" className={timeInputClass} required value={start} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Field label="End">
            <input type="time" className={timeInputClass} required value={end} onChange={(e) => setEnd(e.target.value)} />
          </Field>
        </div>
      )}

      {note && <p className="text-sm text-gray-600 dark:text-gray-300">{note}</p>}

      {choice && (
        <details className="rounded-xl bg-white px-3 ring-1 ring-gray-200 dark:bg-gray-800 dark:ring-gray-700">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium text-gray-700 dark:text-gray-300">
            More options
          </summary>
          <div className="space-y-3 pb-3">
            <Field label="Hours (leave blank to work it out)">
              <input
                type="number"
                inputMode="decimal"
                step="0.25"
                min="0"
                className={inputClass}
                value={hoursOverride}
                onChange={(e) => setHoursOverride(e.target.value)}
              />
            </Field>
            <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
              <input type="checkbox" checked={affectsPay} onChange={(e) => setAffectsPay(e.target.checked)} />
              Affects pay
            </label>
            <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                checked={countsTowardGuaranteed}
                onChange={(e) => setCountsTowardGuaranteed(e.target.checked)}
              />
              Counts toward guaranteed hours
            </label>
            <Field label="Private note (parents only)">
              <input className={inputClass} value={parentNote} onChange={(e) => setParentNote(e.target.value)} />
            </Field>
            <Field label="Note for the nanny">
              <input className={inputClass} value={nannyNote} onChange={(e) => setNannyNote(e.target.value)} />
            </Field>
          </div>
        </details>
      )}

      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="flex gap-2 pt-1">
        <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
          Back
        </Button>
        <Button type="submit" className="flex-1" disabled={submitting || !choice}>
          {submitting ? 'Saving…' : 'Save change'}
        </Button>
      </div>
    </form>
  )
}
