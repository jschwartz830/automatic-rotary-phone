import { useEffect, useState, type FormEvent } from 'react'
import { useAuth } from '../../context/AuthContext'
import { useHousehold } from '../../context/HouseholdContext'
import { Button, Field, inputClass } from '../../components/Card'
import { Modal } from '../../components/Modal'
import { StatusChip } from '../../components/StatusChip'
import { logAuditEvent } from '../../lib/audit'
import { calculateTimesheet, round2 } from '../../lib/calc'
import { formatDayRange } from '../../lib/dates'
import { errorMessage } from '../../lib/errors'
import { computeDueDate, computePeriodTotals, paymentFieldsFromTimesheet } from '../../lib/payTotals'
import { supabase } from '../../lib/supabase'
import type { CaregiverProfile, PaymentRecord, TimeEntry, Timesheet } from '../../lib/types'

// The calculation *inputs* a parent can correct by hand after generating
// (or approving) a timesheet. Everything derived from them -- overtime,
// guarantee adjustment, payable hours, gross pay -- is recomputed with
// calculateTimesheet on save, so the stored row never disagrees with itself.
type EditHoursField =
  | 'actual_worked_hours'
  | 'paid_pto_hours'
  | 'paid_sick_hours'
  | 'paid_holiday_hours'
  | 'family_cancellation_hours'
  | 'unpaid_time_off_hours'
  | 'guaranteed_hours'
  | 'hourly_rate'
  | 'reimbursements'
  | 'manual_adjustments'

const EDIT_HOURS_FIELDS: { key: EditHoursField; label: string; step: string; guaranteeOnly?: boolean }[] = [
  { key: 'actual_worked_hours', label: 'Worked hours', step: '0.01' },
  { key: 'paid_pto_hours', label: 'PTO hours', step: '0.01' },
  { key: 'paid_sick_hours', label: 'Sick hours', step: '0.01' },
  { key: 'paid_holiday_hours', label: 'Holiday hours', step: '0.01' },
  { key: 'family_cancellation_hours', label: 'Family cancellation hours', step: '0.01' },
  { key: 'unpaid_time_off_hours', label: 'Unpaid time off hours', step: '0.01' },
  { key: 'guaranteed_hours', label: 'Guaranteed hours', step: '0.01', guaranteeOnly: true },
  { key: 'hourly_rate', label: 'Hourly rate ($)', step: '0.01' },
  { key: 'reimbursements', label: 'Reimbursements ($)', step: '0.01' },
  { key: 'manual_adjustments', label: 'Manual adjustment ($)', step: '0.01' },
]

function editHoursFromRecord(t: Pick<Timesheet, EditHoursField>): Record<EditHoursField, string> {
  return Object.fromEntries(EDIT_HOURS_FIELDS.map((f) => [f.key, String(t[f.key] ?? 0)])) as Record<
    EditHoursField,
    string
  >
}

export function EditHours({
  timesheet,
  caregiver,
  payments,
  showGuaranteedHours,
  onClose,
  onSaved,
}: {
  timesheet: Timesheet
  caregiver: CaregiverProfile
  payments: PaymentRecord[]
  showGuaranteedHours: boolean
  onClose: () => void
  onSaved: (timesheetId: string) => Promise<void>
}) {
  const { user } = useAuth()
  const { household } = useHousehold()
  // String values so inputs can be cleared while typing.
  const [hours, setHours] = useState<Record<EditHoursField, string>>(() => ({
    ...editHoursFromRecord(timesheet),
    hourly_rate: String(timesheet.hourly_rate ?? caregiver.default_hourly_rate ?? 0),
  }))
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [recalculating, setRecalculating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // A nanny submission hasn't been calculated yet (only raw worked hours),
  // so start the form from the period's records instead of zeros.
  useEffect(() => {
    if (timesheet.hourly_rate == null) recalculateFromRecords()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timesheet.id])

  // Refills the form from the period's approved time entries, leave and
  // schedule -- the same numbers generating would produce -- keeping the
  // dollar adjustments already in the form.
  async function recalculateFromRecords() {
    setRecalculating(true)
    setError(null)
    try {
      const { data: entries, error: entriesError } = await supabase
        .from('time_entries')
        .select('*')
        .eq('caregiver_id', timesheet.caregiver_id)
        .is('deleted_at', null)
        .gte('date', timesheet.period_start)
        .lte('date', timesheet.period_end)
      if (entriesError) throw entriesError
      const totals = await computePeriodTotals(
        timesheet.caregiver_id,
        caregiver,
        timesheet.period_start,
        timesheet.period_end,
        (entries ?? []) as TimeEntry[],
        0,
        0
      )
      setHours((prev) => ({
        ...prev,
        actual_worked_hours: String(round2(totals.actualWorkedHours)),
        paid_pto_hours: String(totals.ptoHours),
        paid_sick_hours: String(totals.sickHours),
        paid_holiday_hours: String(totals.holidayHours),
        family_cancellation_hours: String(round2(totals.cancellationHours)),
        unpaid_time_off_hours: String(totals.unpaidHours),
        guaranteed_hours: String(totals.result.guaranteedHours),
        hourly_rate: String(caregiver.default_hourly_rate ?? 0),
      }))
    } catch (err) {
      setError(errorMessage(err, 'Could not recalculate from records.'))
    } finally {
      setRecalculating(false)
    }
  }

  async function handleSaveHours(e: FormEvent) {
    e.preventDefault()
    if (!household) return
    const values = {} as Record<EditHoursField, number>
    for (const f of EDIT_HOURS_FIELDS) {
      const n = Number(hours[f.key])
      if (hours[f.key].trim() === '' || !Number.isFinite(n)) {
        setError(`Enter a number for ${f.label.toLowerCase()}.`)
        return
      }
      // Manual adjustment is the one field that may legitimately be negative.
      if (n < 0 && f.key !== 'manual_adjustments') {
        setError(`${f.label} can't be negative.`)
        return
      }
      values[f.key] = round2(n)
    }

    setSubmitting(true)
    setError(null)
    try {
      const result = calculateTimesheet({
        actualWorkedHours: values.actual_worked_hours,
        paidPtoHours: values.paid_pto_hours,
        paidSickHours: values.paid_sick_hours,
        paidHolidayHours: values.paid_holiday_hours,
        familyCancellationHours: values.family_cancellation_hours,
        unpaidTimeOffHours: values.unpaid_time_off_hours,
        guaranteedHoursBase: values.guaranteed_hours,
        unpaidTimeOffReducesGuarantee: caregiver.unpaid_time_off_reduces_guarantee,
        ptoCountsTowardGuarantee: caregiver.pto_counts_toward_guarantee,
        sickCountsTowardGuarantee: caregiver.sick_counts_toward_guarantee,
        holidayCountsTowardGuarantee: caregiver.holiday_counts_toward_guarantee,
        overtimeThresholdHours: caregiver.overtime_threshold_hours,
        overtimeMultiplier: caregiver.overtime_multiplier,
        hourlyRate: values.hourly_rate,
        reimbursements: values.reimbursements,
        manualAdjustments: values.manual_adjustments,
      })
      const updated: Timesheet = {
        ...timesheet,
        ...values,
        regular_worked_hours: result.regularWorkedHours,
        overtime_worked_hours: result.overtimeWorkedHours,
        guarantee_adjustment_hours: result.guaranteeAdjustmentHours,
        payable_regular_hours: result.payableRegularHours,
        payable_overtime_hours: result.payableOvertimeHours,
        overtime_rate: result.overtimeRate,
        gross_pay_due: result.grossPayDue,
      }

      const { error: tsError } = await supabase
        .from('timesheets')
        .update({
          ...paymentFieldsFromTimesheet(updated),
          unpaid_time_off_hours: updated.unpaid_time_off_hours,
        })
        .eq('id', timesheet.id)
      if (tsError) throw tsError

      // An approved timesheet's unpaid payment follows the edit. If its only
      // payment was voided (or there's none), approving already happened, so
      // raise a fresh one rather than leaving the corrected hours unpaid.
      if (timesheet.status === 'approved' || timesheet.status === 'payment_due') {
        const livePayments = payments.filter((p) => p.timesheet_id === timesheet.id && !p.deleted_at)
        const openPayments = livePayments.filter((p) => ['due', 'overdue', 'upcoming'].includes(p.status))
        for (const p of openPayments) {
          const { error: payError } = await supabase
            .from('payment_records')
            .update(paymentFieldsFromTimesheet(updated))
            .eq('id', p.id)
          if (payError) throw payError
        }
        if (openPayments.length === 0) {
          const { error: payError } = await supabase.from('payment_records').insert({
            caregiver_id: timesheet.caregiver_id,
            timesheet_id: timesheet.id,
            period_start: timesheet.period_start,
            period_end: timesheet.period_end,
            due_date: computeDueDate(timesheet.period_end, caregiver),
            status: 'due',
            ...paymentFieldsFromTimesheet(updated),
            payment_method_label: caregiver.payment_method_label,
          })
          if (payError) throw payError
        }
      }

      await logAuditEvent({
        householdId: household.id,
        actorUserId: user?.id ?? '',
        entityType: 'timesheet',
        entityId: timesheet.id,
        action: 'edit_hours',
        before: { ...editHoursFromRecord(timesheet), gross_pay_due: timesheet.gross_pay_due },
        after: { ...values, gross_pay_due: result.grossPayDue, note: note.trim() || undefined },
      })

      await onSaved(timesheet.id)
    } catch (err) {
      setError(errorMessage(err, 'Could not save hours.'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal title="Edit hours" onClose={onClose}>
      <form onSubmit={handleSaveHours} className="space-y-3">
        <div className="flex items-start justify-between gap-2">
          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            {formatDayRange(timesheet.period_start, timesheet.period_end)}
          </p>
          <StatusChip status={timesheet.status} />
        </div>
        <button
          type="button"
          className="inline-flex min-h-11 items-center px-1 text-sm font-medium text-blue-600 disabled:opacity-50 dark:text-blue-400"
          disabled={recalculating}
          onClick={() => recalculateFromRecords()}
        >
          {recalculating ? 'Recalculating…' : 'Reset hours from time entries & leave'}
        </button>
        <div className="grid grid-cols-2 gap-3">
          {EDIT_HOURS_FIELDS.filter((f) => !f.guaranteeOnly || showGuaranteedHours).map((f) => (
            <div key={f.key} className="min-w-0">
              <Field label={f.label}>
                <input
                  type="number"
                  // Phone number pads have no minus sign, and adjustments can be negative.
                  inputMode={f.key === 'manual_adjustments' ? undefined : 'decimal'}
                  step={f.step}
                  className={inputClass}
                  value={hours[f.key]}
                  onChange={(e) => setHours((prev) => ({ ...prev, [f.key]: e.target.value }))}
                />
              </Field>
            </div>
          ))}
        </div>
        <Field label="Note (optional, kept in the audit log)">
          <input className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Overtime, guarantee top-up and gross pay are recalculated from these on save.
          {(timesheet.status === 'approved' || timesheet.status === 'payment_due') &&
            ' The unpaid payment for this period is updated to match.'}
        </p>
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <Button type="submit" className="w-full" disabled={submitting || recalculating}>
          {submitting ? 'Saving…' : 'Save hours'}
        </Button>
      </form>
    </Modal>
  )
}
