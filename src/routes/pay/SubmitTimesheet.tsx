import { useState, type FormEvent } from 'react'
import { useAuth } from '../../context/AuthContext'
import { useHousehold } from '../../context/HouseholdContext'
import { Button, Field, dateInputClass } from '../../components/Card'
import { Modal } from '../../components/Modal'
import { logAuditEvent } from '../../lib/audit'
import { isValidCalendarDate } from '../../lib/dates'
import { catchUpPayPeriod, computeCurrentPayPeriod } from '../../lib/payPeriod'
import { timesheetErrorMessage } from '../../lib/payTotals'
import { supabase } from '../../lib/supabase'
import type { CaregiverProfile, TimeEntry } from '../../lib/types'

// The nanny's side: submit a period's approved hours for the parent to review.
export function SubmitTimesheet({
  caregiver,
  lastPeriodEnd,
  onClose,
  onSubmitted,
}: {
  caregiver: CaregiverProfile
  lastPeriodEnd: string | null
  onClose: () => void
  onSubmitted: () => Promise<void>
}) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const [initialPeriod] = useState(() => computeCurrentPayPeriod(caregiver))
  const [periodStart, setPeriodStart] = useState(initialPeriod.start)
  const [periodEnd, setPeriodEnd] = useState(initialPeriod.end)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function applyCatchUpPeriod() {
    const { start, end } = catchUpPayPeriod(caregiver, lastPeriodEnd)
    setPeriodStart(start)
    setPeriodEnd(end)
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!household) return
    if (!isValidCalendarDate(periodStart) || !isValidCalendarDate(periodEnd)) {
      setError('Please enter valid dates.')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const { data: entries } = await supabase
        .from('time_entries')
        .select('*')
        .eq('caregiver_id', caregiver.id)
        .is('deleted_at', null)
        .gte('date', periodStart)
        .lte('date', periodEnd)
        .eq('status', 'approved')
      const timeEntries = (entries ?? []) as TimeEntry[]
      const actualWorkedHours = timeEntries.reduce((sum, t) => sum + (t.paid_hours ?? 0), 0)

      const { data: timesheet, error: tsError } = await supabase
        .from('timesheets')
        .insert({
          caregiver_id: caregiver.id,
          period_start: periodStart,
          period_end: periodEnd,
          status: 'submitted',
          submitted_at: new Date().toISOString(),
          submitted_by: user?.id ?? null,
          actual_worked_hours: actualWorkedHours,
          scheduled_hours: 0,
          guaranteed_hours: 0,
          regular_worked_hours: actualWorkedHours,
          overtime_worked_hours: 0,
          paid_pto_hours: 0,
          paid_sick_hours: 0,
          paid_holiday_hours: 0,
          family_cancellation_hours: 0,
          unpaid_time_off_hours: 0,
          guarantee_adjustment_hours: 0,
          payable_regular_hours: actualWorkedHours,
          payable_overtime_hours: 0,
          gross_pay_due: 0,
        })
        .select()
        .single()
      if (tsError) throw tsError

      await logAuditEvent({
        householdId: household.id,
        actorUserId: user?.id ?? '',
        entityType: 'timesheet',
        entityId: timesheet.id,
        action: 'submit',
        after: { periodStart: periodStart, periodEnd: periodEnd, actualWorkedHours },
      })

      await onSubmitted()
    } catch (err) {
      setError(timesheetErrorMessage(err, 'Could not submit timesheet.'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal title="Submit timesheet for review" onClose={onClose}>
      <form onSubmit={handleSubmit} className="space-y-3">
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Submit your approved time entries for this period so your employer can review and calculate pay.
        </p>
        <div className="space-y-3">
          <Field label="Period start">
            <input
              type="date"
              className={dateInputClass}
              value={periodStart}
              onChange={(e) => setPeriodStart(e.target.value)}
              required
            />
          </Field>
          <Field label="Period end">
            <input
              type="date"
              className={dateInputClass}
              value={periodEnd}
              onChange={(e) => setPeriodEnd(e.target.value)}
              required
            />
          </Field>
        </div>
        <button
          type="button"
          className="text-xs text-blue-600 underline dark:text-blue-400"
          onClick={applyCatchUpPeriod}
        >
          Catch up since last period{lastPeriodEnd ? ` (${lastPeriodEnd})` : ''}
        </button>
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <Button type="submit" className="w-full" disabled={submitting}>
          {submitting ? 'Submitting…' : 'Submit for review'}
        </Button>
      </form>
    </Modal>
  )
}
