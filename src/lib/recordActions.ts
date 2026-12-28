import { logAuditEvent } from './audit'
import { hoursBetween, round2 } from './calc'
import type { GeneratedShiftOccurrence } from './schedule'
import { supabase } from './supabase'
import type { LeaveLedgerEntry, LeavePolicy, LeaveRequest, LeaveType, PaymentRecord, TimeEntry } from './types'
import { todayIso } from './dates'

// One-tap writes shared by Home and the detail screens. Each throws on
// failure, and those that can be taken back return a function that does so.
export interface Actor {
  householdId: string
  userId: string
}

export type Undo = () => Promise<void>

function audit(actor: Actor, entityType: string, entityId: string, action: string, change: { before?: Record<string, unknown>; after?: Record<string, unknown> } = {}) {
  return logAuditEvent({ householdId: actor.householdId, actorUserId: actor.userId, entityType, entityId, action, ...change })
}

// --- Time entries ---------------------------------------------------------

export async function approveTimeEntries(actor: Actor, entries: TimeEntry[]): Promise<Undo> {
  const ids = entries.map((e) => e.id)
  const { error } = await supabase
    .from('time_entries')
    .update({ status: 'approved', updated_by: actor.userId })
    .in('id', ids)
  if (error) throw error
  await Promise.all(
    entries.map((e) => audit(actor, 'time_entry', e.id, 'approve', { before: { status: e.status }, after: { status: 'approved' } }))
  )
  return async () => {
    // Only entries that are still approved: one may have been locked since.
    const { error: undoError } = await supabase
      .from('time_entries')
      .update({ status: 'submitted', updated_by: actor.userId })
      .in('id', ids)
      .eq('status', 'approved')
    if (undoError) throw undoError
    await Promise.all(
      ids.map((id) => audit(actor, 'time_entry', id, 'undo_approve', { before: { status: 'approved' }, after: { status: 'submitted' } }))
    )
  }
}

export async function setTimeEntriesArchived(actor: Actor, entries: TimeEntry[], archived: boolean): Promise<Undo> {
  const { error } = await supabase
    .from('time_entries')
    .update({ deleted_at: archived ? new Date().toISOString() : null, updated_by: actor.userId })
    .in('id', entries.map((e) => e.id))
  if (error) throw error
  await Promise.all(
    entries.map((e) =>
      audit(actor, 'time_entry', e.id, archived ? 'archive' : 'restore', {
        before: { date: e.date, status: e.status, paid_hours: e.paid_hours },
      })
    )
  )
  return async () => {
    await setTimeEntriesArchived(actor, entries, !archived)
  }
}

/** Logs shifts as worked exactly as scheduled. */
export async function logShiftsAsScheduled(actor: Actor, caregiverId: string, occurrences: GeneratedShiftOccurrence[]): Promise<Undo> {
  const { data, error } = await supabase
    .from('time_entries')
    .insert(
      occurrences.map(({ date, shift }) => {
        const start = shift.start_time.slice(0, 5)
        const end = shift.end_time.slice(0, 5)
        return {
          caregiver_id: caregiverId,
          date,
          schedule_shift_id: shift.id,
          manual_start_time: start,
          manual_end_time: end,
          break_minutes: shift.break_minutes,
          paid_hours: hoursBetween(start, end, shift.break_minutes),
          method: 'manual',
          status: 'submitted',
          created_by: actor.userId,
        }
      })
    )
    .select()
  if (error) throw error
  const entries = (data ?? []) as TimeEntry[]
  await Promise.all(
    entries.map((e) =>
      audit(actor, 'time_entry', e.id, 'create', {
        after: {
          date: e.date,
          startTime: e.manual_start_time,
          endTime: e.manual_end_time,
          paidHours: e.paid_hours,
          source: 'log_as_scheduled',
        },
      })
    )
  )
  return async () => {
    await setTimeEntriesArchived(actor, entries, true)
  }
}

export async function clockIn(actor: Actor, caregiverId: string, shiftId: string | null): Promise<void> {
  const { data, error } = await supabase
    .from('time_entries')
    .insert({
      caregiver_id: caregiverId,
      date: todayIso(),
      schedule_shift_id: shiftId,
      clock_in_at: new Date().toISOString(),
      method: 'clock',
      status: 'draft',
      created_by: actor.userId,
    })
    .select()
    .single()
  if (error) throw error
  await audit(actor, 'time_entry', data.id, 'clock_in', { after: { clock_in_at: data.clock_in_at } })
}

export function clockedHours(clockInAt: string, clockOutAt: string, breakMinutes: number): number {
  const minutes = (new Date(clockOutAt).getTime() - new Date(clockInAt).getTime()) / 60_000 - breakMinutes
  return Math.max(round2(minutes / 60), 0)
}

export async function clockOut(
  actor: Actor,
  entry: TimeEntry,
  details: { clockOutAt: string; breakMinutes: number; note: string }
): Promise<void> {
  const paidHours = clockedHours(entry.clock_in_at!, details.clockOutAt, details.breakMinutes)
  const { error } = await supabase
    .from('time_entries')
    .update({
      clock_out_at: details.clockOutAt,
      break_minutes: details.breakMinutes,
      paid_hours: paidHours,
      status: 'submitted',
      nanny_note: details.note || null,
      updated_by: actor.userId,
    })
    .eq('id', entry.id)
  if (error) throw error
  await audit(actor, 'time_entry', entry.id, 'clock_out', {
    before: { clock_in_at: entry.clock_in_at },
    after: { clock_out_at: details.clockOutAt, breakMinutes: details.breakMinutes, paidHours },
  })
}

// --- Leave ----------------------------------------------------------------

/** Current balance for one policy, read fresh so appended rows stack correctly. */
async function policyBalance(caregiverId: string, leavePolicyId: string): Promise<number> {
  const { data, error } = await supabase
    .from('leave_ledger')
    .select('hours_delta')
    .eq('caregiver_id', caregiverId)
    .eq('leave_policy_id', leavePolicyId)
  if (error) throw error
  return (data ?? []).reduce((sum: number, r: { hours_delta: number }) => sum + r.hours_delta, 0)
}

// Spec 13.7: every leave event that hits 'approved' must produce a
// leave_ledger row -- the balance display switches entirely to ledger-based
// math as soon as one exists for a policy, so a request approved without a
// matching ledger entry silently vanishes from the total.
export async function applyUsedLedger(
  actor: Actor,
  request: { caregiver_id: string; id: string },
  leave: { leave_type: LeaveType; start_date: string; hours_requested: number | null },
  eventType: 'used' | 'correction',
  notes: string | null = null
) {
  if (!leave.hours_requested) return
  const { data: policyRows, error: policyError } = await supabase
    .from('leave_policies')
    .select('*')
    .eq('caregiver_id', request.caregiver_id)
    .eq('leave_type', leave.leave_type)
  if (policyError) throw policyError
  const policy = ((policyRows ?? []) as LeavePolicy[])[0]
  if (!policy) return
  const currentBalance = await policyBalance(request.caregiver_id, policy.id)
  const { error } = await supabase.from('leave_ledger').insert({
    caregiver_id: request.caregiver_id,
    leave_policy_id: policy.id,
    event_date: leave.start_date,
    event_type: eventType,
    hours_delta: -leave.hours_requested,
    balance_after: currentBalance - leave.hours_requested,
    related_leave_request_id: request.id,
    created_by: actor.userId,
    notes,
  })
  if (error) throw error
}

// Ledger rows are append-only (see leave_ledger RLS), so undoing a request's
// effect on the balance -- because it was edited, archived, or restored --
// can't mutate the original 'used' row. Instead we net out everything the
// request has already contributed per policy and post a single balancing
// 'reversal'. Netting (rather than reversing each 'used' row) is what makes
// this safe to call repeatedly: a request edited twice, or edited and then
// archived, ends up at exactly zero either way.
export async function zeroOutLedgerForRequest(actor: Actor, request: LeaveRequest, notes: string) {
  const { data, error } = await supabase
    .from('leave_ledger')
    .select('*')
    .eq('related_leave_request_id', request.id)
  if (error) throw error

  const netByPolicy = new Map<string, number>()
  for (const row of (data ?? []) as LeaveLedgerEntry[]) {
    netByPolicy.set(row.leave_policy_id, (netByPolicy.get(row.leave_policy_id) ?? 0) + row.hours_delta)
  }

  for (const [leavePolicyId, net] of netByPolicy) {
    if (Math.abs(net) < 0.005) continue
    const currentBalance = await policyBalance(request.caregiver_id, leavePolicyId)
    const { error: insertError } = await supabase.from('leave_ledger').insert({
      caregiver_id: request.caregiver_id,
      leave_policy_id: leavePolicyId,
      event_date: todayIso(),
      event_type: 'reversal',
      hours_delta: -net,
      balance_after: currentBalance - net,
      related_leave_request_id: request.id,
      created_by: actor.userId,
      notes,
    })
    if (insertError) throw insertError
  }
}

/** Callers must check the request has hours before approving it. */
export async function reviewLeave(actor: Actor, request: LeaveRequest, status: 'approved' | 'rejected'): Promise<Undo> {
  const { error } = await supabase
    .from('leave_requests')
    .update({ status, reviewed_by: actor.userId, reviewed_at: new Date().toISOString() })
    .eq('id', request.id)
  if (error) throw error

  if (status === 'approved') {
    await applyUsedLedger(actor, request, request, 'used')
  } else {
    // A request that was approved and is now rejected must give its hours
    // back; a no-op for one that was never approved.
    await zeroOutLedgerForRequest(actor, request, 'Reversal for rejected leave')
  }
  await audit(actor, 'leave_request', request.id, status === 'approved' ? 'approve' : 'reject', {
    before: { status: request.status },
    after: { status },
  })

  return async () => {
    const { error: undoError } = await supabase
      .from('leave_requests')
      .update({ status: request.status, reviewed_by: request.reviewed_by ?? null, reviewed_at: request.reviewed_at ?? null })
      .eq('id', request.id)
    if (undoError) throw undoError
    if (status === 'approved') await zeroOutLedgerForRequest(actor, request, 'Reversal for undone approval')
    await audit(actor, 'leave_request', request.id, status === 'approved' ? 'undo_approve' : 'undo_reject', {
      before: { status },
      after: { status: request.status },
    })
  }
}

// Archiving is reversible and works from any status -- including 'approved',
// which is the whole point: a parent who recorded leave that never happened
// needs it gone. Archiving an approved request also hands its hours back
// (and unarchiving takes them again), so the balance always matches what's
// actually on the list.
export async function setLeaveArchived(actor: Actor, request: LeaveRequest, archived: boolean): Promise<Undo> {
  const { error } = await supabase
    .from('leave_requests')
    .update(
      archived
        ? { archived_at: new Date().toISOString(), archived_by: actor.userId }
        : { archived_at: null, archived_by: null }
    )
    .eq('id', request.id)
  if (error) throw error

  if (request.status === 'approved') {
    if (archived) await zeroOutLedgerForRequest(actor, request, 'Reversal for archived PTO entry')
    else await applyUsedLedger(actor, request, request, 'correction', 'Restored archived PTO entry')
  }
  await audit(actor, 'leave_request', request.id, archived ? 'archive' : 'unarchive', {
    before: { status: request.status, hours: request.hours_requested },
  })
  return async () => {
    await setLeaveArchived(actor, request, !archived)
  }
}

// --- Payments and timesheets ------------------------------------------------

/** Records money paid now, on top of anything already paid toward this payment. */
export async function recordPayment(actor: Actor, payment: PaymentRecord, amount: number): Promise<Undo> {
  const totalPaid = round2((payment.amount_paid ?? 0) + amount)
  const status = totalPaid < payment.gross_pay_due ? 'partially_paid' : 'paid'
  const { error } = await supabase
    .from('payment_records')
    .update({ status, amount_paid: totalPaid, paid_at: new Date().toISOString(), marked_paid_by: actor.userId })
    .eq('id', payment.id)
  if (error) throw error
  await audit(actor, 'payment_record', payment.id, status === 'partially_paid' ? 'mark_partially_paid' : 'mark_paid', {
    after: { amount_paid: totalPaid, gross_pay_due: payment.gross_pay_due },
  })
  return async () => {
    const { error: undoError } = await supabase
      .from('payment_records')
      .update({
        status: payment.status,
        amount_paid: payment.amount_paid,
        paid_at: payment.paid_at,
        marked_paid_by: payment.marked_paid_by,
      })
      .eq('id', payment.id)
    if (undoError) throw undoError
    await audit(actor, 'payment_record', payment.id, 'undo_mark_paid', {
      before: { status, amount_paid: totalPaid },
      after: { status: payment.status, amount_paid: payment.amount_paid },
    })
  }
}

// A payment record can be archived on its own -- previously it could only
// be soft-deleted as a side effect of archiving its timesheet, which left
// no way to clear a payment raised in error without also losing the
// timesheet behind it.
export async function setPaymentArchived(actor: Actor, payment: PaymentRecord, archived: boolean): Promise<Undo> {
  const { error } = await supabase
    .from('payment_records')
    .update({ deleted_at: archived ? new Date().toISOString() : null })
    .eq('id', payment.id)
  if (error) throw error
  await audit(actor, 'payment_record', payment.id, archived ? 'archive' : 'restore', {
    before: { status: payment.status, gross_pay_due: payment.gross_pay_due },
  })
  return async () => {
    await setPaymentArchived(actor, payment, !archived)
  }
}

/** Archives a timesheet together with the live payments raised from it. */
export async function archiveTimesheet(actor: Actor, timesheetId: string): Promise<Undo> {
  // One timestamp for the timesheet and its payments, so restoring can tell
  // them from a payment that was archived separately.
  const deletedAt = new Date().toISOString()
  const { error: paymentError } = await supabase
    .from('payment_records')
    .update({ deleted_at: deletedAt })
    .eq('timesheet_id', timesheetId)
    .is('deleted_at', null)
  if (paymentError) throw paymentError
  const { error } = await supabase.from('timesheets').update({ deleted_at: deletedAt }).eq('id', timesheetId)
  if (error) throw error
  await audit(actor, 'timesheet', timesheetId, 'archive')
  return async () => {
    await restoreTimesheet(actor, timesheetId, deletedAt)
  }
}

export async function restoreTimesheet(actor: Actor, timesheetId: string, deletedAt: string): Promise<Undo> {
  const { error: paymentError } = await supabase
    .from('payment_records')
    .update({ deleted_at: null })
    .eq('timesheet_id', timesheetId)
    .eq('deleted_at', deletedAt)
  if (paymentError) throw paymentError
  const { error } = await supabase.from('timesheets').update({ deleted_at: null }).eq('id', timesheetId)
  if (error) throw error
  await audit(actor, 'timesheet', timesheetId, 'restore')
  return async () => {
    await archiveTimesheet(actor, timesheetId)
  }
}
