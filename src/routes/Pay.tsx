import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { useHousehold } from '../context/HouseholdContext'
import { useSelectedCaregiver } from '../context/SelectedCaregiverContext'
import { supabase } from '../lib/supabase'
import { logAuditEvent } from '../lib/audit'
import { errorMessage } from '../lib/errors'
import { formatDay, formatDayRange, formatHours, formatMoney } from '../lib/dates'
import { exportDailyDetail } from '../lib/payExportActions'
import { formatPaymentMethod, paymentDisplayStatus } from '../lib/payPeriod'
import { computeDueDate, computePeriodTotals, paymentFieldsFromTimesheet, timesheetHourFields } from '../lib/payTotals'
import { Card, Button } from '../components/Card'
import { CaregiverSelect } from '../components/CaregiverSelect'
import { StatusChip } from '../components/StatusChip'
import { SwipeRow } from '../components/SwipeRow'
import { Modal } from '../components/Modal'
import { DailyDetail } from './pay/DailyDetail'
import { EditHours } from './pay/EditHours'
import { GenerateTimesheet } from './pay/GenerateTimesheet'
import { HoursBreakdown } from './pay/HoursBreakdown'
import { CorrectPaymentForm, MarkPaidForm, VoidPaymentForm } from './pay/PaymentForms'
import { ReportsSection } from './pay/ReportsSection'
import { SubmitTimesheet } from './pay/SubmitTimesheet'
import type { PaymentRecord, TimeEntry, Timesheet } from '../lib/types'

const LOCKED_PAYMENT_STATUSES: readonly string[] = ['paid', 'partially_paid']

// Statuses where money is still owed, i.e. "mark paid"/"void" apply.
const PAYABLE_STATUSES: readonly string[] = ['due', 'overdue', 'upcoming', 'partially_paid']

export function Pay() {
  const { user } = useAuth()
  const { household, isNanny, isParentOrCoAdmin, coadminAllowed, caregiverProfile } = useHousehold()
  const canExport = isParentOrCoAdmin && coadminAllowed('export_records')
  const { caregivers, selectedCaregiverId: caregiverId } = useSelectedCaregiver()
  const [timesheets, setTimesheets] = useState<Timesheet[]>([])
  const [payments, setPayments] = useState<PaymentRecord[]>([])
  const [showForm, setShowForm] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showArchive, setShowArchive] = useState(false)
  const [editingTimesheet, setEditingTimesheet] = useState<Timesheet | null>(null)
  const [correctingPayment, setCorrectingPayment] = useState<PaymentRecord | null>(null)
  const [markingPaidPayment, setMarkingPaidPayment] = useState<PaymentRecord | null>(null)
  const [voidingPayment, setVoidingPayment] = useState<PaymentRecord | null>(null)
  const [showNannyForm, setShowNannyForm] = useState(false)
  const [detailExporting, setDetailExporting] = useState<'timesheets' | 'payments' | null>(null)

  // Tapping a timesheet/payment row opens its detail sheet.
  const [detailTimesheetId, setDetailTimesheetId] = useState<string | null>(null)
  const [detailPaymentId, setDetailPaymentId] = useState<string | null>(null)
  const [approvingTimesheetId, setApprovingTimesheetId] = useState<string | null>(null)
  const [archivingId, setArchivingId] = useState<string | null>(null)
  const [showPaymentArchive, setShowPaymentArchive] = useState(false)

  const activeCaregiver = isNanny ? caregiverProfile : caregivers.find((c) => c.id === caregiverId) ?? null
  // Spec 11/15.4: nanny_can_view_gross_pay/nanny_can_view_guaranteed_hours only
  // restrict the nanny's own view -- a parent/co-admin always sees both.
  const showGrossPay = !isNanny || activeCaregiver?.nanny_can_view_gross_pay !== false
  const showGuaranteedHours = !isNanny || activeCaregiver?.nanny_can_view_guaranteed_hours !== false
  const showPaymentMethod = !isNanny || activeCaregiver?.nanny_can_view_payment_method !== false
  const activeTimesheets = timesheets.filter((t) => !t.deleted_at)
  const trashedTimesheets = timesheets.filter((t) => t.deleted_at)
  const activePayments = payments.filter((p) => !p.deleted_at)
  const trashedPayments = payments.filter((p) => p.deleted_at)
  // Spec 14.6 lists the parent's payment view as four distinct sections
  // (Upcoming/Due/Overdue/Paid history) rather than one flat list; group by
  // the same paymentDisplayStatus() bucketing already used for each row's
  // status chip, ordered most-urgent-first per spec 22's "What do I owe?"
  // parent priority.
  const groupedPayments = useMemo(() => {
    const groups: { overdue: PaymentRecord[]; due: PaymentRecord[]; upcoming: PaymentRecord[]; paidHistory: PaymentRecord[] } = {
      overdue: [],
      due: [],
      upcoming: [],
      paidHistory: [],
    }
    for (const p of activePayments) {
      const displayStatus = paymentDisplayStatus(p.status, p.due_date)
      if (displayStatus === 'overdue') groups.overdue.push(p)
      else if (displayStatus === 'due') groups.due.push(p)
      else if (displayStatus === 'upcoming') groups.upcoming.push(p)
      else groups.paidHistory.push(p)
    }
    return groups
  }, [activePayments])
  const earliestDue = (list: PaymentRecord[]) => [...list].sort((x, y) => x.due_date.localeCompare(y.due_date))[0]
  const nextPayment =
    earliestDue(groupedPayments.overdue) ?? earliestDue(groupedPayments.due) ?? earliestDue(groupedPayments.upcoming) ?? null
  const nextPaymentStatus = nextPayment ? paymentDisplayStatus(nextPayment.status, nextPayment.due_date) : null
  // Includes archived timesheets too, so catch-up still suggests resuming
  // after the most recent period even if it was later archived (an archived
  // period's period_end no longer blocks regenerating that same period --
  // see 0017_timesheet_period_unique_excludes_archived.sql -- but it's still
  // the most recent period for suggesting the next one).
  const lastPeriodEnd = timesheets.reduce<string | null>(
    (latest, t) => (!latest || t.period_end > latest ? t.period_end : latest),
    null
  )


  async function loadData(forCaregiverId: string) {
    const [tsRes, payRes] = await Promise.all([
      supabase
        .from('timesheets')
        .select('*')
        .eq('caregiver_id', forCaregiverId)
        .order('period_start', { ascending: false }),
      supabase
        .from('payment_records')
        .select('*')
        .eq('caregiver_id', forCaregiverId)
        .order('due_date', { ascending: false }),
    ])
    setTimesheets((tsRes.data ?? []) as Timesheet[])
    setPayments((payRes.data ?? []) as PaymentRecord[])
  }

  async function reload() {
    if (caregiverId) await loadData(caregiverId)
  }

  useEffect(() => {
    if (caregiverId) loadData(caregiverId)
  }, [caregiverId])

  async function exportDaily(type: 'timesheets' | 'payments') {
    if (!caregiverId) return
    setDetailExporting(type)
    setError(null)
    try {
      await exportDailyDetail(caregiverId, type, type === 'timesheets' ? activeTimesheets : activePayments)
    } catch (err) {
      setError(errorMessage(err, `Could not export ${type}.`))
    } finally {
      setDetailExporting(null)
    }
  }

  // Spec 13.5 Parent Workflow steps 4-6: approving a timesheet creates the
  // payment record. A nanny-submitted row only carries raw worked hours
  // (hourly_rate is null), so payable hours/gross pay are calculated from the
  // period's records first. A parent-generated draft was already calculated
  // at generation and may have been hand-edited since, so it's approved
  // exactly as stored.
  async function approveTimesheet(timesheet: Timesheet) {
    if (!caregiverId || !household || !activeCaregiver) return
    setApprovingTimesheetId(timesheet.id)
    setError(null)
    try {
      let approved: Timesheet = timesheet
      if (timesheet.hourly_rate == null) {
        const { data: entries } = await supabase
          .from('time_entries')
          .select('*')
          .eq('caregiver_id', timesheet.caregiver_id)
          .is('deleted_at', null)
          .gte('date', timesheet.period_start)
          .lte('date', timesheet.period_end)
        const totals = await computePeriodTotals(
          timesheet.caregiver_id,
          activeCaregiver,
          timesheet.period_start,
          timesheet.period_end,
          (entries ?? []) as TimeEntry[],
          timesheet.reimbursements,
          timesheet.manual_adjustments
        )
        approved = {
          ...timesheet,
          ...timesheetHourFields(totals),
          hourly_rate: totals.caregiver.default_hourly_rate ?? 0,
        }
      }

      const { error: updateError } = await supabase
        .from('timesheets')
        .update({
          status: 'approved',
          approved_at: new Date().toISOString(),
          approved_by: user?.id ?? null,
          ...paymentFieldsFromTimesheet(approved),
          scheduled_hours: approved.scheduled_hours,
          unpaid_time_off_hours: approved.unpaid_time_off_hours,
        })
        .eq('id', timesheet.id)
      if (updateError) throw updateError

      await logAuditEvent({
        householdId: household.id,
        actorUserId: user?.id ?? '',
        entityType: 'timesheet',
        entityId: timesheet.id,
        action: 'approve',
        before: { status: timesheet.status },
        after: { status: 'approved', grossPayDue: approved.gross_pay_due },
      })

      // Re-approving a timesheet that already produced a payment record must
      // not create a second one.
      const alreadyHasPayment = payments.some((p) => p.timesheet_id === timesheet.id && !p.deleted_at)
      if (!alreadyHasPayment) {
        const { error: payError } = await supabase.from('payment_records').insert({
          caregiver_id: timesheet.caregiver_id,
          timesheet_id: timesheet.id,
          period_start: timesheet.period_start,
          period_end: timesheet.period_end,
          due_date: computeDueDate(timesheet.period_end, activeCaregiver),
          status: 'due',
          ...paymentFieldsFromTimesheet(approved),
          // Spec 13.8 "Payment method label" -- the caregiver's configured
          // default method, copied at creation.
          payment_method_label: activeCaregiver.payment_method_label,
        })
        if (payError) throw payError
      }

      setDetailTimesheetId(null)
      await loadData(caregiverId)
    } catch (err) {
      setError(errorMessage(err, 'Could not approve timesheet.'))
    } finally {
      setApprovingTimesheetId(null)
    }
  }

  // Hours can be corrected on a draft, a submitted timesheet, or an approved
  // one whose payment hasn't been paid yet. Once money has changed hands the
  // payment's Correct flow is the way to change the amount (spec 13.8: don't
  // rewrite a paid record). Approved rows also need the approve/payment
  // permission keys, matching the timesheets_update and
  // payment_records_update_manager RLS policies (migration 0014).
  function canEditHours(timesheet: Timesheet) {
    if (!isParentOrCoAdmin || timesheet.deleted_at || timesheet.status === 'paid' || timesheet.status === 'locked') {
      return false
    }
    const hasPaidPayment = payments.some(
      (p) => p.timesheet_id === timesheet.id && !p.deleted_at && LOCKED_PAYMENT_STATUSES.includes(p.status)
    )
    if (hasPaidPayment) return false
    if (timesheet.status === 'draft' || timesheet.status === 'submitted') return true
    return coadminAllowed('approve_timesheet') && coadminAllowed('mark_payment_made')
  }

  function openEditHours(timesheet: Timesheet) {
    setDetailTimesheetId(null)
    setError(null)
    setEditingTimesheet(timesheet)
  }

  // No confirm prompt: archiving is a soft delete that the Archived section
  // restores, and a modal on every swipe would defeat the gesture.
  async function archiveTimesheet(timesheet: Timesheet) {
    setError(null)
    setArchivingId(timesheet.id)
    try {
      const deletedAt = new Date().toISOString()
      const { error: payDeleteError } = await supabase
        .from('payment_records')
        .update({ deleted_at: deletedAt })
        .eq('timesheet_id', timesheet.id)
      if (payDeleteError) throw payDeleteError

      const { error: tsDeleteError } = await supabase
        .from('timesheets')
        .update({ deleted_at: deletedAt })
        .eq('id', timesheet.id)
      if (tsDeleteError) throw tsDeleteError

      if (household) {
        await logAuditEvent({
          householdId: household.id,
          actorUserId: user?.id ?? '',
          entityType: 'timesheet',
          entityId: timesheet.id,
          action: 'archive',
        })
      }

      setDetailTimesheetId(null)
      if (caregiverId) await loadData(caregiverId)
    } catch (err) {
      setError(errorMessage(err, 'Could not archive timesheet.'))
    } finally {
      setArchivingId(null)
    }
  }

  async function restoreTimesheet(timesheet: Timesheet) {
    setError(null)
    setArchivingId(timesheet.id)
    try {
      const { error: payRestoreError } = await supabase
        .from('payment_records')
        .update({ deleted_at: null })
        .eq('timesheet_id', timesheet.id)
      if (payRestoreError) throw payRestoreError

      const { error: tsRestoreError } = await supabase
        .from('timesheets')
        .update({ deleted_at: null })
        .eq('id', timesheet.id)
      if (tsRestoreError) throw tsRestoreError

      if (household) {
        await logAuditEvent({
          householdId: household.id,
          actorUserId: user?.id ?? '',
          entityType: 'timesheet',
          entityId: timesheet.id,
          action: 'restore',
        })
      }

      setDetailTimesheetId(null)
      if (caregiverId) await loadData(caregiverId)
    } catch (err) {
      setError(errorMessage(err, 'Could not restore timesheet.'))
    } finally {
      setArchivingId(null)
    }
  }

  // A payment record can be archived on its own -- previously it could only
  // be soft-deleted as a side effect of archiving its timesheet, which left
  // no way to clear a payment raised in error without also losing the
  // timesheet behind it. Restoring a timesheet still restores its payments.
  async function setPaymentArchived(payment: PaymentRecord, archived: boolean) {
    if (!household) return
    setError(null)
    setArchivingId(payment.id)
    try {
      const { error: updateError } = await supabase
        .from('payment_records')
        .update({ deleted_at: archived ? new Date().toISOString() : null })
        .eq('id', payment.id)
      if (updateError) throw updateError

      await logAuditEvent({
        householdId: household.id,
        actorUserId: user?.id ?? '',
        entityType: 'payment_record',
        entityId: payment.id,
        action: archived ? 'archive' : 'restore',
        before: { status: payment.status, gross_pay_due: payment.gross_pay_due },
      })

      setDetailPaymentId(null)
      if (caregiverId) await loadData(caregiverId)
    } catch (err) {
      setError(errorMessage(err, archived ? 'Could not archive payment.' : 'Could not restore payment.'))
    } finally {
      setArchivingId(null)
    }
  }

  // Spec 11's role matrix lists "Mark payment made" as Yes/Optional for a
  // co-admin, and migration 0014 already added the mark_payment_made RLS key
  // for exactly that -- but this check never consulted coadminAllowed, so a
  // restricted co-admin still saw a working-looking "Mark paid" button that
  // would fail against RLS on submit. Matches the coadminAllowed('export_records')
  // precedent already used elsewhere in this file.
  function canMarkPaid(payment: PaymentRecord) {
    return (
      isParentOrCoAdmin &&
      coadminAllowed('mark_payment_made') &&
      !payment.deleted_at &&
      PAYABLE_STATUSES.includes(payment.status)
    )
  }

  // Spec 13.8 Payment Corrections "Do not delete original record" -- a
  // payment record can be archived on its own via setPaymentArchived
  // (independent of its timesheet, see that function's comment), but that
  // action had no status guard at all, unlike canArchiveTimesheet below,
  // which already blocks archiving a timesheet once its payment has actually
  // been paid. Same guard, applied to the standalone payment-archive action
  // so a parent can't silently hide an already-paid record without going
  // through Correct or Void first.
  // Every payment_records update (archive/restore included, not just
  // mark-paid/void/correct) requires mark_payment_made per the
  // payment_records_update_manager RLS policy (migration 0014), which has no
  // status carve-out the way timesheets_update does -- so this needs the
  // same coadminAllowed check canMarkPaid above does.
  function canArchivePayment(payment: PaymentRecord) {
    return (
      isParentOrCoAdmin &&
      coadminAllowed('mark_payment_made') &&
      !payment.deleted_at &&
      payment.status !== 'paid' &&
      payment.status !== 'partially_paid'
    )
  }

  // Same as canMarkPaid above, for the sibling approve_timesheet key.
  function canApproveTimesheet(timesheet: Timesheet) {
    return (
      isParentOrCoAdmin &&
      coadminAllowed('approve_timesheet') &&
      !timesheet.deleted_at &&
      (timesheet.status === 'draft' || timesheet.status === 'submitted' || timesheet.status === 'needs_correction')
    )
  }

  // Spec 24 "Paid periods are locked unless corrected" -- timesheet.status
  // itself never actually reaches 'paid'/'locked' in normal use (only
  // payment_records.status does), so those two checks alone never fire.
  // archiveTimesheet soft-deletes every payment_records row for this
  // timesheet_id unconditionally, so once money has actually changed hands
  // (partially_paid/paid) that must be Corrected or Voided first -- silently
  // archiving would erase the paid record instead. 'voided'/'corrected' are
  // themselves the "unless corrected" exception (the void-then-archive path
  // documented in SPEC_CHANGE_LOG.md's 2026-08-06 entry relies on this), and
  // a correction leaves the original row 'corrected' alongside a fresh 'due'
  // row for the same timesheet_id, so this checks for any still-outstanding
  // paid amount rather than assuming one payment row per timesheet.
  function canArchiveTimesheet(timesheet: Timesheet) {
    if (!isParentOrCoAdmin || timesheet.deleted_at || timesheet.status === 'paid' || timesheet.status === 'locked') {
      return false
    }
    const hasUncorrectedPayment = payments.some(
      (p) => p.timesheet_id === timesheet.id && !p.deleted_at && (p.status === 'paid' || p.status === 'partially_paid')
    )
    return !hasUncorrectedPayment
  }

  // The mark-paid/void/correct forms are their own sheets, so opening one from
  // the payment detail sheet dismisses that sheet first.
  function openMarkPaid(payment: PaymentRecord) {
    setDetailPaymentId(null)
    setMarkingPaidPayment(payment)
  }

  function openVoid(payment: PaymentRecord) {
    setDetailPaymentId(null)
    setVoidingPayment(payment)
  }

  function openCorrect(payment: PaymentRecord) {
    setDetailPaymentId(null)
    setCorrectingPayment(payment)
  }

  function renderPaymentRow(p: PaymentRecord) {
    return (
      <SwipeRow
        key={p.id}
        className="border-b border-gray-100 last:border-0 dark:border-gray-700"
        contentClassName="bg-white px-4 py-2 dark:bg-gray-800"
        openLabel={`Open payment for ${p.period_start} to ${p.period_end}`}
        onOpen={() => setDetailPaymentId(p.id)}
        leadingAction={canMarkPaid(p) ? { label: 'Mark paid', tone: 'approve', onAction: () => openMarkPaid(p) } : null}
        trailingActions={
          canArchivePayment(p)
            ? [
                {
                  label: 'Archive',
                  tone: 'archive' as const,
                  onAction: () => setPaymentArchived(p, true),
                  disabled: archivingId === p.id,
                },
              ]
            : []
        }
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
              {formatDayRange(p.period_start, p.period_end)}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              Due {formatDay(p.due_date)}
              {showGrossPay
                ? ` · ${formatMoney(p.gross_pay_due)} due · ${formatMoney(p.amount_paid ?? 0)} paid`
                : ' · amount hidden'}
              {showPaymentMethod && formatPaymentMethod(p.payment_method_label) ? ` · ${formatPaymentMethod(p.payment_method_label)}` : ''}
            </p>
            {isNanny ? (
              p.nanny_visible_note && (
                <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">{p.nanny_visible_note}</p>
              )
            ) : (
              <>
                {p.parent_note && (
                  <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">{p.parent_note}</p>
                )}
                {p.nanny_visible_note && (
                  <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">
                    Nanny sees: {p.nanny_visible_note}
                  </p>
                )}
              </>
            )}
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <StatusChip status={paymentDisplayStatus(p.status, p.due_date)} />
            {canMarkPaid(p) && (
              <button
                className="text-xs text-green-600 underline dark:text-green-400"
                onClick={(e) => {
                  e.stopPropagation()
                  openMarkPaid(p)
                }}
              >
                Mark paid
              </button>
            )}
          </div>
        </div>
      </SwipeRow>
    )
  }

  const detailTimesheet = timesheets.find((t) => t.id === detailTimesheetId) ?? null
  const detailPayment = payments.find((p) => p.id === detailPaymentId) ?? null

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-bold text-gray-900 dark:text-gray-50">Pay</h1>
        {isParentOrCoAdmin && coadminAllowed('approve_timesheet') && (
          <Button variant="secondary" onClick={() => { setError(null); setShowForm(true) }}>
            + Timesheet
          </Button>
        )}
        {isNanny && (
          <Button variant="secondary" onClick={() => setShowNannyForm(true)}>
            Submit timesheet
          </Button>
        )}
      </div>

      {isParentOrCoAdmin && <CaregiverSelect />}

      {error && !showForm && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      {showForm && activeCaregiver && (
        <GenerateTimesheet
          key={`generate-${activeCaregiver.id}`}
          caregiver={activeCaregiver}
          lastPeriodEnd={lastPeriodEnd}
          onClose={() => setShowForm(false)}
          onGenerated={async (timesheetId) => {
            setShowForm(false)
            await loadData(activeCaregiver.id)
            // Land on the new draft so it can be reviewed, edited, and approved.
            setDetailTimesheetId(timesheetId)
          }}
          onOpenExisting={(timesheetId) => {
            setShowForm(false)
            setDetailTimesheetId(timesheetId)
          }}
        />
      )}

      {isNanny && showNannyForm && activeCaregiver && (
        <SubmitTimesheet
          caregiver={activeCaregiver}
          lastPeriodEnd={lastPeriodEnd}
          onClose={() => setShowNannyForm(false)}
          onSubmitted={async () => {
            setShowNannyForm(false)
            await reload()
          }}
        />
      )}

      {markingPaidPayment && (
        <MarkPaidForm payment={markingPaidPayment} onClose={() => setMarkingPaidPayment(null)} onSaved={reload} />
      )}
      {voidingPayment && (
        <VoidPaymentForm payment={voidingPayment} onClose={() => setVoidingPayment(null)} onSaved={reload} />
      )}
      {correctingPayment && (
        <CorrectPaymentForm payment={correctingPayment} onClose={() => setCorrectingPayment(null)} onSaved={reload} />
      )}

      {editingTimesheet && activeCaregiver && (
        <EditHours
          timesheet={editingTimesheet}
          caregiver={activeCaregiver}
          payments={payments}
          showGuaranteedHours={showGuaranteedHours}
          onClose={() => setEditingTimesheet(null)}
          onSaved={async (timesheetId) => {
            setEditingTimesheet(null)
            await reload()
            setDetailTimesheetId(timesheetId)
          }}
        />
      )}

      {nextPayment && (
        <div className="rounded-2xl bg-gray-900 p-4 text-white dark:bg-gray-100 dark:text-gray-900">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium opacity-70">
                {nextPaymentStatus === 'overdue' ? 'Overdue payment' : 'Next payment'}
              </p>
              <p className="mt-0.5 text-2xl font-bold">
                {showGrossPay ? formatMoney(nextPayment.gross_pay_due - (nextPayment.amount_paid ?? 0)) : 'Amount hidden'}
              </p>
              <p className="text-xs opacity-70">
                Due {formatDay(nextPayment.due_date)} · {formatDayRange(nextPayment.period_start, nextPayment.period_end)}
              </p>
            </div>
            {canMarkPaid(nextPayment) && (
              <button
                type="button"
                className="shrink-0 rounded-xl bg-white px-3 py-2 text-sm font-semibold text-gray-900 active:bg-gray-200 dark:bg-gray-900 dark:text-gray-100"
                onClick={() => openMarkPaid(nextPayment)}
              >
                Mark paid
              </button>
            )}
          </div>
        </div>
      )}

      <Card title="Payments" action={canExport && activePayments.length > 0 && (
        <button className="text-xs text-blue-600 underline dark:text-blue-400" onClick={() => exportDaily('payments')} disabled={detailExporting !== null}>
          {detailExporting === 'payments' ? 'Exporting…' : 'Export daily CSV'}
        </button>
      )}>
        {activePayments.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">No payment records yet.</p>
        ) : (
          <div className="-mx-4 space-y-4">
            {isParentOrCoAdmin && (
              <p className="px-4 text-[11px] text-gray-400 dark:text-gray-500">
                Tap for details. Swipe left to archive, swipe right to mark paid.
              </p>
            )}
            {(
              [
                ['Overdue', groupedPayments.overdue],
                ['Due', groupedPayments.due],
                ['Upcoming', groupedPayments.upcoming],
                ['Paid history', groupedPayments.paidHistory],
              ] as const
            ).map(
              ([label, group]) =>
                group.length > 0 && (
                  <div key={label}>
                    <p className="px-4 pb-1 text-xs font-semibold text-gray-500 dark:text-gray-400">
                      {label} ({group.length})
                    </p>
                    {group.map(renderPaymentRow)}
                  </div>
                )
            )}
          </div>
        )}
      </Card>

      <Card title="Timesheets" action={canExport && activeTimesheets.length > 0 && (
        <button className="text-xs text-blue-600 underline dark:text-blue-400" onClick={() => exportDaily('timesheets')} disabled={detailExporting !== null}>
          {detailExporting === 'timesheets' ? 'Exporting…' : 'Export daily CSV'}
        </button>
      )}>
        {activeTimesheets.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">No timesheets yet.</p>
        ) : (
          <div className="-mx-4">
            {isParentOrCoAdmin && (
              <p className="px-4 pb-2 text-[11px] text-gray-400 dark:text-gray-500">
                Tap for details. Swipe left to archive, swipe right to approve.
              </p>
            )}
            {activeTimesheets.map((t) => (
              <SwipeRow
                key={t.id}
                className="border-b border-gray-100 last:border-0 dark:border-gray-700"
                contentClassName="bg-white px-4 py-2 dark:bg-gray-800"
                openLabel={`Open timesheet for ${t.period_start} to ${t.period_end}`}
                onOpen={() => setDetailTimesheetId(t.id)}
                leadingAction={
                  canApproveTimesheet(t)
                    ? { label: 'Approve', tone: 'approve', onAction: () => approveTimesheet(t), disabled: approvingTimesheetId === t.id }
                    : null
                }
                trailingActions={
                  canArchiveTimesheet(t)
                    ? [
                        {
                          label: 'Archive',
                          tone: 'archive' as const,
                          onAction: () => archiveTimesheet(t),
                          disabled: archivingId === t.id,
                        },
                      ]
                    : []
                }
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                      {formatDayRange(t.period_start, t.period_end)}
                    </p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {formatHours(t.actual_worked_hours)} worked
                      {showGrossPay ? ` · ${formatMoney(t.gross_pay_due)}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <StatusChip status={t.status} />
                    {canApproveTimesheet(t) && (
                      <button
                        className="text-xs text-green-600 underline disabled:opacity-50 dark:text-green-400"
                        disabled={approvingTimesheetId === t.id}
                        onClick={(e) => {
                          e.stopPropagation()
                          approveTimesheet(t)
                        }}
                      >
                        {approvingTimesheetId === t.id ? 'Approving…' : 'Approve'}
                      </button>
                    )}
                  </div>
                </div>
              </SwipeRow>
            ))}
          </div>
        )}
      </Card>

      {isParentOrCoAdmin && trashedTimesheets.length > 0 && (
        <Card>
          <button
            type="button"
            className="flex w-full items-center justify-between text-sm font-medium text-gray-700 dark:text-gray-300"
            onClick={() => setShowArchive((s) => !s)}
          >
            <span>Archived timesheets ({trashedTimesheets.length})</span>
            <span className="text-gray-400 dark:text-gray-500">{showArchive ? '▲' : '▼'}</span>
          </button>
          {showArchive && (
            <div className="-mx-4 mt-3 border-t border-gray-100 pt-3 dark:border-gray-700">
              {trashedTimesheets.map((t) => (
                <SwipeRow
                  key={t.id}
                  className="border-b border-gray-100 last:border-0 dark:border-gray-700"
                  contentClassName="bg-white px-4 py-2 dark:bg-gray-800"
                  openLabel={`Open archived timesheet for ${t.period_start} to ${t.period_end}`}
                  onOpen={() => setDetailTimesheetId(t.id)}
                  leadingAction={{ label: 'Restore', tone: 'restore', onAction: () => restoreTimesheet(t) }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                        {formatDayRange(t.period_start, t.period_end)}
                      </p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        {formatHours(t.actual_worked_hours)} worked · {formatMoney(t.gross_pay_due)}
                      </p>
                    </div>
                    <button
                      className="shrink-0 text-xs text-blue-600 underline dark:text-blue-400"
                      onClick={(e) => {
                        e.stopPropagation()
                        restoreTimesheet(t)
                      }}
                    >
                      Restore
                    </button>
                  </div>
                </SwipeRow>
              ))}
            </div>
          )}
        </Card>
      )}

      {isParentOrCoAdmin && trashedPayments.length > 0 && (
        <Card>
          <button
            type="button"
            className="flex w-full items-center justify-between text-sm font-medium text-gray-700 dark:text-gray-300"
            onClick={() => setShowPaymentArchive((s) => !s)}
          >
            <span>Archived payments ({trashedPayments.length})</span>
            <span className="text-gray-400 dark:text-gray-500">{showPaymentArchive ? '▲' : '▼'}</span>
          </button>
          {showPaymentArchive && (
            <div className="-mx-4 mt-3 border-t border-gray-100 pt-3 dark:border-gray-700">
              {trashedPayments.map((p) => (
                <SwipeRow
                  key={p.id}
                  className="border-b border-gray-100 last:border-0 dark:border-gray-700"
                  contentClassName="bg-white px-4 py-2 dark:bg-gray-800"
                  openLabel={`Open archived payment for ${p.period_start} to ${p.period_end}`}
                  onOpen={() => setDetailPaymentId(p.id)}
                  leadingAction={
                    coadminAllowed('mark_payment_made')
                      ? { label: 'Restore', tone: 'restore', onAction: () => setPaymentArchived(p, false) }
                      : null
                  }
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                        {formatDayRange(p.period_start, p.period_end)}
                      </p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        Due {formatDay(p.due_date)} · {formatMoney(p.gross_pay_due)}
                      </p>
                    </div>
                    {coadminAllowed('mark_payment_made') && (
                      <button
                        className="shrink-0 text-xs text-blue-600 underline dark:text-blue-400"
                        onClick={(e) => {
                          e.stopPropagation()
                          setPaymentArchived(p, false)
                        }}
                      >
                        Restore
                      </button>
                    )}
                  </div>
                </SwipeRow>
              ))}
            </div>
          )}
        </Card>
      )}

      {activeCaregiver && isParentOrCoAdmin && (canExport || coadminAllowed('approve_timesheet')) && (
        <ReportsSection
          key={`reports-${activeCaregiver.id}`}
          caregiver={activeCaregiver}
          timesheets={timesheets}
          payments={payments}
          canExport={canExport}
          canImport={coadminAllowed('approve_timesheet')}
          onError={setError}
          onImported={reload}
        />
      )}

      {detailTimesheet && (
        <Modal title="Timesheet" onClose={() => setDetailTimesheetId(null)}>
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                  {formatDayRange(detailTimesheet.period_start, detailTimesheet.period_end)}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {formatHours(detailTimesheet.actual_worked_hours)} worked
                  {showGrossPay ? ` · ${formatMoney(detailTimesheet.gross_pay_due)}` : ''}
                </p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <StatusChip status={detailTimesheet.status} />
                {detailTimesheet.deleted_at && (
                  <span className="text-[11px] text-gray-400 dark:text-gray-500">
                    Archived {detailTimesheet.deleted_at.slice(0, 10)}
                  </span>
                )}
              </div>
            </div>
            <HoursBreakdown record={detailTimesheet} showGuaranteedHours={showGuaranteedHours} />
            <DailyDetail
              key={detailTimesheet.id}
              timesheet={detailTimesheet}
              familyCancellationCounts={activeCaregiver?.family_cancellation_counts_toward_guarantee ?? false}
            />
            {detailTimesheet.correction_note && (
              <p className="text-xs text-amber-700 dark:text-amber-300">{detailTimesheet.correction_note}</p>
            )}
            {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
            {isParentOrCoAdmin && (
              <div className="flex flex-wrap gap-2 border-t border-gray-100 pt-3 dark:border-gray-700">
                {canEditHours(detailTimesheet) && (
                  <Button variant="secondary" className="flex-1" onClick={() => openEditHours(detailTimesheet)}>
                    Edit hours
                  </Button>
                )}
                {canApproveTimesheet(detailTimesheet) && (
                  <Button
                    className="flex-1"
                    disabled={approvingTimesheetId === detailTimesheet.id}
                    onClick={() => approveTimesheet(detailTimesheet)}
                  >
                    {approvingTimesheetId === detailTimesheet.id ? 'Approving…' : 'Approve'}
                  </Button>
                )}
                {detailTimesheet.deleted_at ? (
                  <Button
                    variant="secondary"
                    className="flex-1"
                    disabled={archivingId === detailTimesheet.id}
                    onClick={() => restoreTimesheet(detailTimesheet)}
                  >
                    {archivingId === detailTimesheet.id ? 'Restoring…' : 'Restore'}
                  </Button>
                ) : (
                  canArchiveTimesheet(detailTimesheet) && (
                    <Button
                      variant="danger"
                      className="flex-1"
                      disabled={archivingId === detailTimesheet.id}
                      onClick={() => archiveTimesheet(detailTimesheet)}
                    >
                      {archivingId === detailTimesheet.id ? 'Archiving…' : 'Archive'}
                    </Button>
                  )
                )}
              </div>
            )}
          </div>
        </Modal>
      )}

      {detailPayment && (
        <Modal title="Payment" onClose={() => setDetailPaymentId(null)}>
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                  {formatDayRange(detailPayment.period_start, detailPayment.period_end)}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Due {formatDay(detailPayment.due_date)}
                  {showGrossPay ? ` · ${formatMoney(detailPayment.gross_pay_due)}` : ' · amount hidden'}
                  {showPaymentMethod && formatPaymentMethod(detailPayment.payment_method_label)
                    ? ` · ${formatPaymentMethod(detailPayment.payment_method_label)}`
                    : ''}
                </p>
                {showGrossPay && detailPayment.amount_paid != null && (
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Paid ${detailPayment.amount_paid.toFixed(2)}
                    {detailPayment.paid_at ? ` on ${detailPayment.paid_at.slice(0, 10)}` : ''}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <StatusChip status={paymentDisplayStatus(detailPayment.status, detailPayment.due_date)} />
                {detailPayment.deleted_at && (
                  <span className="text-[11px] text-gray-400 dark:text-gray-500">
                    Archived {detailPayment.deleted_at.slice(0, 10)}
                  </span>
                )}
              </div>
            </div>
            <HoursBreakdown record={detailPayment} showGuaranteedHours={showGuaranteedHours} />
            {isNanny ? (
              detailPayment.nanny_visible_note && (
                <p className="text-xs text-gray-500 dark:text-gray-400">{detailPayment.nanny_visible_note}</p>
              )
            ) : (
              <>
                {detailPayment.parent_note && (
                  <p className="text-xs text-gray-500 dark:text-gray-400">{detailPayment.parent_note}</p>
                )}
                {detailPayment.nanny_visible_note && (
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Nanny sees: {detailPayment.nanny_visible_note}
                  </p>
                )}
              </>
            )}
            {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
            {isParentOrCoAdmin && (
              <div className="flex flex-wrap gap-2 border-t border-gray-100 pt-3 dark:border-gray-700">
                {canMarkPaid(detailPayment) && (
                  <Button className="flex-1" onClick={() => openMarkPaid(detailPayment)}>
                    Mark paid
                  </Button>
                )}
                {detailPayment.status === 'paid' && coadminAllowed('mark_payment_made') && (
                  <Button variant="secondary" className="flex-1" onClick={() => openCorrect(detailPayment)}>
                    Correct
                  </Button>
                )}
                {canMarkPaid(detailPayment) && (
                  <Button variant="secondary" className="flex-1" onClick={() => openVoid(detailPayment)}>
                    Void
                  </Button>
                )}
                {detailPayment.deleted_at ? (
                  coadminAllowed('mark_payment_made') && (
                    <Button
                      variant="secondary"
                      className="flex-1"
                      disabled={archivingId === detailPayment.id}
                      onClick={() => setPaymentArchived(detailPayment, false)}
                    >
                      {archivingId === detailPayment.id ? 'Restoring…' : 'Restore'}
                    </Button>
                  )
                ) : (
                  canArchivePayment(detailPayment) && (
                    <Button
                      variant="danger"
                      className="flex-1"
                      disabled={archivingId === detailPayment.id}
                      onClick={() => setPaymentArchived(detailPayment, true)}
                    >
                      {archivingId === detailPayment.id ? 'Archiving…' : 'Archive'}
                    </Button>
                  )
                )}
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  )
}
