import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { useHousehold } from '../../context/HouseholdContext'
import { Button, Field, dateInputClass, inputClass } from '../../components/Card'
import { Modal } from '../../components/Modal'
import { logAuditEvent } from '../../lib/audit'
import { round2 } from '../../lib/calc'
import { formatDay, formatDayRange, formatHours, isValidCalendarDate } from '../../lib/dates'
import { catchUpPayPeriod, computeCurrentPayPeriod } from '../../lib/payPeriod'
import { computePeriodTotals, timesheetErrorMessage, timesheetHourFields } from '../../lib/payTotals'
import { supabase } from '../../lib/supabase'
import type { CaregiverProfile, TimeEntry, Timesheet } from '../../lib/types'

export function GenerateTimesheet({
  caregiver,
  lastPeriodEnd,
  onClose,
  onGenerated,
  onOpenExisting,
}: {
  caregiver: CaregiverProfile
  lastPeriodEnd: string | null
  onClose: () => void
  onGenerated: (timesheetId: string) => Promise<void>
  onOpenExisting: (timesheetId: string) => void
}) {
  const navigate = useNavigate()
  const { user } = useAuth()
  const { household } = useHousehold()
  const [initialPeriod] = useState(() => computeCurrentPayPeriod(caregiver))
  const [periodStart, setPeriodStart] = useState(initialPeriod.start)
  const [periodEnd, setPeriodEnd] = useState(initialPeriod.end)
  const [reimbursements, setReimbursements] = useState('0')
  const [manualAdjustments, setManualAdjustments] = useState('0')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingUnapproved, setPendingUnapproved] = useState<TimeEntry[]>([])
  // An active timesheet already covering the exact range being generated --
  // shown with a link to open (and edit) it instead.
  const [duplicateTimesheet, setDuplicateTimesheet] = useState<Timesheet | null>(null)

  function applyCatchUpPeriod() {
    const { start, end } = catchUpPayPeriod(caregiver, lastPeriodEnd)
    setPeriodStart(start)
    setPeriodEnd(end)
  }

  // Generating only creates a draft with the calculated numbers -- no payment
  // record. The parent reviews it (and can edit hours) and then approves it
  // separately, which is what raises the payment. Previously generate and
  // approve were one step, so a wrong number meant void + archive + redo.
  async function doGenerate(timeEntries: TimeEntry[]) {
    if (!household) return
    const totals = await computePeriodTotals(
      caregiver.id,
      caregiver,
      periodStart,
      periodEnd,
      timeEntries,
      round2(Number(reimbursements) || 0),
      round2(Number(manualAdjustments) || 0)
    )

    const { data: timesheet, error: tsError } = await supabase
      .from('timesheets')
      .insert({
        caregiver_id: caregiver.id,
        period_start: periodStart,
        period_end: periodEnd,
        status: 'draft',
        ...timesheetHourFields(totals),
        // approveTimesheet treats a null rate as "not calculated yet" (a
        // nanny submission) and recomputes; a parent-generated draft has been
        // calculated even when the caregiver has no rate set.
        hourly_rate: totals.caregiver.default_hourly_rate ?? 0,
      })
      .select()
      .single()
    if (tsError) throw tsError

    await logAuditEvent({
      householdId: household.id,
      actorUserId: user?.id ?? '',
      entityType: 'timesheet',
      entityId: timesheet.id,
      action: 'create',
      after: { periodStart, periodEnd, status: 'draft', grossPayDue: totals.result.grossPayDue },
    })

    await onGenerated(timesheet.id)
  }

  async function handleGenerateTimesheet(e: FormEvent) {
    e.preventDefault()
    if (!household) return
    if (!isValidCalendarDate(periodStart) || !isValidCalendarDate(periodEnd)) {
      setError('That date does not exist. Please pick a valid date.')
      return
    }
    setSubmitting(true)
    setError(null)
    setDuplicateTimesheet(null)
    try {
      // Only an *active* timesheet blocks the range -- an archived one is
      // ignored by the partial unique index from migration 0017.
      const { data: existing, error: existingError } = await supabase
        .from('timesheets')
        .select('*')
        .eq('caregiver_id', caregiver.id)
        .eq('period_start', periodStart)
        .eq('period_end', periodEnd)
        .is('deleted_at', null)
        .limit(1)
      if (existingError) throw existingError
      if (existing && existing.length > 0) {
        setDuplicateTimesheet(existing[0] as Timesheet)
        return
      }

      const { data: entries } = await supabase
        .from('time_entries')
        .select('*')
        .eq('caregiver_id', caregiver.id)
        .is('deleted_at', null)
        .gte('date', periodStart)
        .lte('date', periodEnd)
      const timeEntries = (entries ?? []) as TimeEntry[]
      const unapproved = timeEntries.filter((t) => t.status !== 'approved')
      if (unapproved.length > 0) {
        setPendingUnapproved(unapproved)
        return
      }
      await doGenerate(timeEntries)
    } catch (err) {
      setError(timesheetErrorMessage(err, 'Could not generate timesheet.'))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleGenerateAnyway() {
    if (!household) return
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
      await doGenerate((entries ?? []) as TimeEntry[])
    } catch (err) {
      setError(timesheetErrorMessage(err, 'Could not generate timesheet.'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal title="Generate timesheet" onClose={onClose}>
      {!caregiver.default_hourly_rate && (
        // QUESTIONS_AND_CLARIFICATIONS.md item 33: Finish Setup treats a
        // caregiver profile as complete once the row exists, even with no
        // hourly rate set (rate is optional on both Onboarding.tsx and
        // CaregiverDetail.tsx). doGenerate falls back to `?? 0`, which
        // would otherwise silently produce a $0 timesheet with no
        // explanation anywhere in the UI.
        <p className="mb-3 rounded-md bg-amber-50 p-2 text-xs text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
          ⚠ {caregiver.name} has no hourly rate set, so this timesheet
          will calculate as $0.{' '}
          <button
            type="button"
            className="underline"
            onClick={() => navigate(`/caregiver/${caregiver.id}`)}
          >
            Set a rate on their profile
          </button>{' '}
          before generating.
        </p>
      )}
      {caregiver.pay_frequency !== 'weekly' && (
        // Known limitation (QUESTIONS_AND_CLARIFICATIONS.md item 31):
        // overtime and fixed_weekly guaranteed hours are calculated
        // once across the whole period rather than per calendar week,
        // which is only correct when pay_frequency is weekly. Flagging
        // it here rather than silently computing a wrong number for a
        // household that picked biweekly/semi-monthly/monthly pay.
        <p className="mb-3 rounded-md bg-amber-50 p-2 text-xs text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
          ⚠ Overtime and fixed-weekly guaranteed-hours totals below are
          calculated across the whole period, not per calendar week —
          they may be inaccurate for {caregiver.pay_frequency.replace('_', ' ')} pay.
          Double-check hours worked in any week over 40 before approving.
        </p>
      )}
      <form onSubmit={handleGenerateTimesheet} className="space-y-3">
        <div className="space-y-3">
          <Field label="Period start">
            <input
              type="date"
              className={dateInputClass}
              value={periodStart}
              onChange={(e) => { setPeriodStart(e.target.value); setDuplicateTimesheet(null) }}
              required
            />
          </Field>
          <Field label="Period end">
            <input
              type="date"
              className={dateInputClass}
              value={periodEnd}
              onChange={(e) => { setPeriodEnd(e.target.value); setDuplicateTimesheet(null) }}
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
        <div className="flex gap-3">
          <div className="min-w-0 flex-1">
            <Field label="Reimbursements ($, optional)">
              <input
                type="number"
                step="0.01"
                className={inputClass}
                value={reimbursements}
                onChange={(e) => setReimbursements(e.target.value)}
              />
            </Field>
          </div>
          <div className="min-w-0 flex-1">
            <Field label="Manual adjustment ($, optional)">
              <input
                type="number"
                step="0.01"
                className={inputClass}
                value={manualAdjustments}
                onChange={(e) => setManualAdjustments(e.target.value)}
              />
            </Field>
          </div>
        </div>
        {caregiver.family_cancellation_counts_toward_guarantee && (
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Family cancellation and weather/emergency hours are pulled automatically from approved schedule
            exceptions for this period. Add them from the{' '}
            <button type="button" className="text-blue-600 underline dark:text-blue-400" onClick={() => navigate('/calendar')}>
              Calendar
            </button>{' '}
            before generating if any happened.
          </p>
        )}
        {pendingUnapproved.length > 0 && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2 dark:border-amber-500/30 dark:bg-amber-500/10">
            <p className="text-sm font-medium text-amber-800 dark:text-amber-300">
              {pendingUnapproved.length} unapproved {pendingUnapproved.length === 1 ? 'entry' : 'entries'} in this period
            </p>
            <ul className="space-y-0.5">
              {pendingUnapproved.map((e) => (
                <li key={e.id} className="text-xs text-amber-700 dark:text-amber-400">
                  {formatDay(e.date)} · {formatHours(e.paid_hours)} · {e.status}
                </li>
              ))}
            </ul>
            <p className="text-xs text-amber-700 dark:text-amber-400">These won't be included in the pay calculation.</p>
            <div className="flex gap-2 pt-1">
              <Button type="button" variant="secondary" className="flex-1" onClick={() => navigate('/time')}>
                Review entries
              </Button>
              <Button type="button" className="flex-1" onClick={handleGenerateAnyway} disabled={submitting}>
                {submitting ? 'Generating…' : 'Generate anyway'}
              </Button>
            </div>
          </div>
        )}
        {duplicateTimesheet && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2 dark:border-amber-500/30 dark:bg-amber-500/10">
            <p className="text-sm text-amber-800 dark:text-amber-300">
              There's already an active timesheet for{' '}
              {formatDayRange(duplicateTimesheet.period_start, duplicateTimesheet.period_end)} (
              {duplicateTimesheet.status.replace('_', ' ')}). Voiding or archiving its payment doesn't remove
              the timesheet itself.
            </p>
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              onClick={() => onOpenExisting(duplicateTimesheet.id)}
            >
              Open it to edit or archive
            </Button>
          </div>
        )}
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <Button type="submit" className="w-full" disabled={submitting}>
          {submitting ? 'Calculating…' : 'Generate draft'}
        </Button>
        <p className="text-center text-[11px] text-gray-400 dark:text-gray-500">
          You can review and edit hours before approving. Approving creates the payment.
        </p>
      </form>
    </Modal>
  )
}
