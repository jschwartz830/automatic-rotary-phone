import { useState, type FormEvent } from 'react'
import { useAuth } from '../../context/AuthContext'
import { useHousehold } from '../../context/HouseholdContext'
import { Button, Field, inputClass } from '../../components/Card'
import { Modal } from '../../components/Modal'
import { logAuditEvent } from '../../lib/audit'
import { formatDayRange, formatMoney, todayIso } from '../../lib/dates'
import { errorMessage } from '../../lib/errors'
import { supabase } from '../../lib/supabase'
import type { PaymentRecord } from '../../lib/types'

interface PaymentFormProps {
  payment: PaymentRecord
  onClose: () => void
  onSaved: () => Promise<void>
}

export function MarkPaidForm({ payment, onClose, onSaved }: PaymentFormProps) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const [value, setValue] = useState(() => (payment.gross_pay_due - (payment.amount_paid ?? 0)).toFixed(2))
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!household) return
    const amount = Number(value)
    if (!(amount > 0)) {
      setError('Enter an amount paid greater than 0.')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const status = amount < payment.gross_pay_due ? 'partially_paid' : 'paid'
      const { error: updateError } = await supabase
        .from('payment_records')
        .update({
          status,
          amount_paid: amount,
          paid_at: new Date().toISOString(),
          marked_paid_by: user?.id ?? null,
        })
        .eq('id', payment.id)
      if (updateError) throw updateError
      await logAuditEvent({
        householdId: household.id,
        actorUserId: user?.id ?? '',
        entityType: 'payment_record',
        entityId: payment.id,
        action: status === 'partially_paid' ? 'mark_partially_paid' : 'mark_paid',
        after: { amount_paid: amount, gross_pay_due: payment.gross_pay_due },
      })
      onClose()
      await onSaved()
    } catch (err) {
      setError(errorMessage(err, 'Could not mark payment paid.'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal title="Mark payment paid" onClose={onClose}>
      <form onSubmit={handleSubmit} className="space-y-3">
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Due {formatMoney(payment.gross_pay_due)} for {formatDayRange(payment.period_start, payment.period_end)}. Enter less than the full amount to record a partial payment.
        </p>
        <Field label="Amount paid ($)">
          <input
            type="number"
            step="0.01"
            min="0.01"
            className={inputClass}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            required
          />
        </Field>
        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex gap-2">
          <Button
            type="button"
            variant="secondary"
            className="flex-1"
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button type="submit" className="flex-1" disabled={submitting}>
            {submitting ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function VoidPaymentForm({ payment, onClose, onSaved }: PaymentFormProps) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const [value, setValue] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!household) return
    if (!value.trim()) {
      setError('A note is required to void a payment.')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const { error: voidError } = await supabase
        .from('payment_records')
        .update({
          status: 'voided',
          // Spec 15.13 distinguishes parent_note (internal) from
          // nanny_visible_note (shown to the nanny) -- this note is
          // rendered unconditionally on the payment row/detail sheet today
          // (no role gate), so it belongs in the nanny-visible field, not
          // the internal one.
          nanny_visible_note: value,
        })
        .eq('id', payment.id)
      if (voidError) throw voidError
      await logAuditEvent({
        householdId: household.id,
        actorUserId: user?.id ?? '',
        entityType: 'payment_record',
        entityId: payment.id,
        action: 'void',
        before: { status: payment.status },
        after: { status: 'voided', note: value },
      })
      onClose()
      await onSaved()
    } catch (err) {
      setError(errorMessage(err, 'Could not void payment.'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal title="Void payment" onClose={onClose}>
      <form onSubmit={handleSubmit} className="space-y-3">
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {formatMoney(payment.gross_pay_due)} for {formatDayRange(payment.period_start, payment.period_end)}{' '}
          will be marked voided. It is kept for the record, not deleted.
        </p>
        <Field label="Reason for voiding (required)">
          <input
            className={inputClass}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            required
          />
        </Field>
        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex gap-2">
          <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" className="flex-1" disabled={submitting}>
            {submitting ? 'Saving…' : 'Void payment'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function CorrectPaymentForm({ payment, onClose, onSaved }: PaymentFormProps) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const [value, setValue] = useState(() => payment.gross_pay_due.toFixed(2))
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!household) return
    if (!note.trim()) {
      setError('A note is required for payment corrections.')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const correctedAmount = Number(value)
      const { error: markError } = await supabase
        .from('payment_records')
        .update({ status: 'corrected' })
        .eq('id', payment.id)
      if (markError) throw markError

      const { error: insertError } = await supabase.from('payment_records').insert({
        caregiver_id: payment.caregiver_id,
        timesheet_id: payment.timesheet_id,
        period_start: payment.period_start,
        period_end: payment.period_end,
        due_date: todayIso(),
        status: 'due',
        actual_worked_hours: payment.actual_worked_hours,
        regular_worked_hours: payment.regular_worked_hours,
        overtime_worked_hours: payment.overtime_worked_hours,
        guaranteed_hours: payment.guaranteed_hours,
        guarantee_adjustment_hours: payment.guarantee_adjustment_hours,
        payable_regular_hours: payment.payable_regular_hours,
        payable_overtime_hours: payment.payable_overtime_hours,
        paid_pto_hours: payment.paid_pto_hours,
        paid_sick_hours: payment.paid_sick_hours,
        paid_holiday_hours: payment.paid_holiday_hours,
        hourly_rate: payment.hourly_rate,
        overtime_rate: payment.overtime_rate,
        gross_pay_due: correctedAmount,
        reimbursements: payment.reimbursements,
        manual_adjustments: payment.manual_adjustments,
        payment_method_label: payment.payment_method_label,
        // See handleVoidPayment's comment -- this note is nanny-visible
        // today with no role gate, so it belongs in nanny_visible_note.
        nanny_visible_note: `Correction of payment from ${payment.paid_at?.slice(0, 10) ?? payment.period_end}. Original: $${payment.gross_pay_due.toFixed(2)}. ${note}`,
      })
      if (insertError) throw insertError

      await logAuditEvent({
        householdId: household.id,
        actorUserId: user?.id ?? '',
        entityType: 'payment_record',
        entityId: payment.id,
        action: 'correct',
        before: { gross_pay_due: payment.gross_pay_due, status: payment.status },
        after: { gross_pay_due: correctedAmount, note: note },
      })

      onClose()
      await onSaved()
    } catch (err) {
      setError(errorMessage(err, 'Could not save correction.'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal title="Correct payment" onClose={onClose}>
      <form onSubmit={handleSubmit} className="space-y-3">
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Original: {formatMoney(payment.gross_pay_due)} for {formatDayRange(payment.period_start, payment.period_end)}.
          The original record will be marked corrected and a new payment record will be created.
        </p>
        <Field label="Corrected amount ($)">
          <input
            type="number"
            step="0.01"
            min="0"
            className={inputClass}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            required
          />
        </Field>
        {value !== '' && !Number.isNaN(Number(value)) && (
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Difference: {Number(value) - payment.gross_pay_due >= 0 ? '+' : '-'}$
            {Math.abs(Number(value) - payment.gross_pay_due).toFixed(2)}
          </p>
        )}
        <Field label="Reason for correction (required)">
          <input
            className={inputClass}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            required
          />
        </Field>
        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex gap-2">
          <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="flex-1" disabled={submitting}>
            {submitting ? 'Saving…' : 'Save correction'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
