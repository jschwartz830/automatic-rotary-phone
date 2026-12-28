import { useState, type FormEvent } from 'react'
import { useAuth } from '../../context/AuthContext'
import { useHousehold } from '../../context/HouseholdContext'
import { usePreferences } from '../../context/PreferencesContext'
import { Button, Field, inputClass, timeInputClass } from '../../components/Card'
import { logAuditEvent } from '../../lib/audit'
import { errorMessage } from '../../lib/errors'
import type { GeneratedShiftOccurrence } from '../../lib/schedule'
import { supabase } from '../../lib/supabase'
import { formatTimeOfDay } from '../../lib/time'
import type { ExceptionType } from '../../lib/types'
import {
  EXCEPTION_LABELS,
  EXCEPTION_TYPES,
  EXCEPTION_TYPES_WITH_ORIGINAL_SHIFT,
  EXCEPTION_TYPES_WITH_TIME_RANGE,
} from './constants'

// Records a one-day change to the schedule for one caregiver.
export function ChangeDayForm({
  caregiverId,
  date,
  dayOccs,
  onClose,
  onSaved,
}: {
  caregiverId: string | null
  date: string
  dayOccs: GeneratedShiftOccurrence[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const { timeFormat } = usePreferences()
  const [exceptionType, setExceptionType] = useState<ExceptionType>('added_shift')
  const [exceptionOriginalShiftId, setExceptionOriginalShiftId] = useState('')
  const [exceptionStart, setExceptionStart] = useState('09:00')
  const [exceptionEnd, setExceptionEnd] = useState('17:00')
  const [exceptionHoursOverride, setExceptionHoursOverride] = useState('')
  const [exceptionAffectsPay, setExceptionAffectsPay] = useState(true)
  const [exceptionCountsTowardGuaranteed, setExceptionCountsTowardGuaranteed] = useState(false)
  const [exceptionParentNote, setExceptionParentNote] = useState('')
  const [exceptionNannyNote, setExceptionNannyNote] = useState('')
  const [exceptionSubmitting, setExceptionSubmitting] = useState(false)
  const [exceptionError, setExceptionError] = useState<string | null>(null)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!caregiverId || !household || !user) return
    setExceptionSubmitting(true)
    setExceptionError(null)
    try {
      const needsOriginal = EXCEPTION_TYPES_WITH_ORIGINAL_SHIFT.includes(exceptionType)
      const needsTimeRange = EXCEPTION_TYPES_WITH_TIME_RANGE.includes(exceptionType)
      const { error: insertError, data: inserted } = await supabase
        .from('schedule_exceptions')
        .insert({
          caregiver_id: caregiverId,
          date,
          exception_type: exceptionType,
          original_schedule_shift_id: needsOriginal && exceptionOriginalShiftId ? exceptionOriginalShiftId : null,
          start_time: needsTimeRange ? exceptionStart : null,
          end_time: needsTimeRange ? exceptionEnd : null,
          paid_hours: exceptionHoursOverride !== '' ? Number(exceptionHoursOverride) : null,
          affects_pay: exceptionAffectsPay,
          counts_toward_guaranteed_hours: exceptionCountsTowardGuaranteed,
          status: 'approved',
          parent_note: exceptionParentNote || null,
          nanny_visible_note: exceptionNannyNote || null,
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
        after: { date, exception_type: exceptionType },
      })

      onClose()
      await onSaved()
    } catch (err) {
      setExceptionError(errorMessage(err, 'Could not save exception.'))
    } finally {
      setExceptionSubmitting(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-2">
      <Field label="Type">
        <select
          className={inputClass}
          value={exceptionType}
          onChange={(e) => {
            const nextType = e.target.value as ExceptionType
            setExceptionType(nextType)
            // Family-cancellation pay defaults from the canceled shift's own
            // template setting (spec 15.6) rather than always defaulting true,
            // so a household that marks a shift unpaid-if-canceled doesn't have
            // to remember to uncheck "affects pay" by hand every time.
            if (nextType === 'family_cancellation' && dayOccs.length === 1) {
              setExceptionOriginalShiftId(dayOccs[0].shift.id)
              setExceptionAffectsPay(dayOccs[0].shift.paid_if_family_canceled)
            }
          }}
        >
          {EXCEPTION_TYPES.map((t) => (
            <option key={t} value={t}>
              {EXCEPTION_LABELS[t]}
            </option>
          ))}
        </select>
      </Field>
      {EXCEPTION_TYPES_WITH_ORIGINAL_SHIFT.includes(exceptionType) && dayOccs.length > 0 && (
        <Field label="Original shift">
          <select
            className={inputClass}
            value={exceptionOriginalShiftId}
            onChange={(e) => {
              const shiftId = e.target.value
              setExceptionOriginalShiftId(shiftId)
              if (exceptionType === 'family_cancellation') {
                setExceptionAffectsPay(dayOccs.find((occ) => occ.shift.id === shiftId)?.shift.paid_if_family_canceled ?? true)
              }
            }}
          >
            <option value="">None</option>
            {dayOccs.map((occ) => (
              <option key={occ.shift.id} value={occ.shift.id}>
                {formatTimeOfDay(occ.shift.start_time, timeFormat)}–{formatTimeOfDay(occ.shift.end_time, timeFormat)}
              </option>
            ))}
          </select>
        </Field>
      )}
      {EXCEPTION_TYPES_WITH_TIME_RANGE.includes(exceptionType) && (
        <div className="space-y-2">
          <Field label="New start">
            <input type="time" className={timeInputClass} value={exceptionStart} onChange={(e) => setExceptionStart(e.target.value)} />
          </Field>
          <Field label="New end">
            <input type="time" className={timeInputClass} value={exceptionEnd} onChange={(e) => setExceptionEnd(e.target.value)} />
          </Field>
        </div>
      )}
      <Field label="Hours (leave blank to auto-calculate)">
        <input
          type="number"
          step="0.25"
          min="0"
          className={inputClass}
          value={exceptionHoursOverride}
          onChange={(e) => setExceptionHoursOverride(e.target.value)}
          placeholder="auto"
        />
      </Field>
      <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
        <input type="checkbox" checked={exceptionAffectsPay} onChange={(e) => setExceptionAffectsPay(e.target.checked)} />
        Affects pay
      </label>
      <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
        <input
          type="checkbox"
          checked={exceptionCountsTowardGuaranteed}
          onChange={(e) => setExceptionCountsTowardGuaranteed(e.target.checked)}
        />
        Counts toward guaranteed hours
      </label>
      <Field label="Private note (parent only)">
        <input className={inputClass} value={exceptionParentNote} onChange={(e) => setExceptionParentNote(e.target.value)} />
      </Field>
      <Field label="Note visible to nanny">
        <input className={inputClass} value={exceptionNannyNote} onChange={(e) => setExceptionNannyNote(e.target.value)} />
      </Field>
      {exceptionError && <p className="text-sm text-red-600 dark:text-red-400">{exceptionError}</p>}
      <div className="flex gap-2 pt-1">
        <Button
          type="button"
          variant="secondary"
          className="flex-1"
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button type="submit" className="flex-1" disabled={exceptionSubmitting}>
          {exceptionSubmitting ? 'Saving…' : 'Save exception'}
        </Button>
      </div>
    </form>
  )
}
