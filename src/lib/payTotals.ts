import { addDays, format } from 'date-fns'
import { calculateTimesheet } from './calc'
import { errorMessage } from './errors'
import {
  computeGuaranteedHoursBase,
  generateShiftsForRange,
  scheduleExceptionHoursDelta,
  shiftHours,
  sumExceptionHoursByType,
} from './schedule'
import { supabase } from './supabase'
import type {
  CaregiverProfile,
  LeaveRequest,
  ScheduleException,
  ScheduleShift,
  ScheduleTemplate,
  TimeEntry,
  Timesheet,
} from './types'

export function computeDueDate(periodEnd: string, caregiver: CaregiverProfile): string {
  if (caregiver.payday_rule === 'days_after_period_end' && caregiver.payday_days_after_period_end != null) {
    return format(addDays(new Date(periodEnd), caregiver.payday_days_after_period_end), 'yyyy-MM-dd')
  }
  if (caregiver.payday_rule === 'same_day_each_week' && caregiver.payday_day_of_week != null) {
    const end = new Date(periodEnd)
    const daysUntil = (caregiver.payday_day_of_week - end.getDay() + 7) % 7 || 7
    return format(addDays(end, daysUntil), 'yyyy-MM-dd')
  }
  return periodEnd
}

// Loads schedule templates/shifts/exceptions for a period once so guaranteed
// hours, scheduled hours, and family cancellation hours can all be derived
// from the same schedule-exceptions snapshot (spec 13.3, 16.2, 16.3).
export async function loadScheduleContext(caregiverId: string, start: string, end: string) {
  const { data: templateRows } = await supabase
    .from('schedule_templates')
    .select('*')
    .eq('caregiver_id', caregiverId)
    .eq('active', true)
  const templates = (templateRows ?? []) as ScheduleTemplate[]
  const shiftsByTemplate: Record<string, ScheduleShift[]> = {}
  if (templates.length > 0) {
    const { data: shiftRows } = await supabase
      .from('schedule_shifts')
      .select('*')
      .in('schedule_template_id', templates.map((t) => t.id))
    for (const shift of (shiftRows ?? []) as ScheduleShift[]) {
      shiftsByTemplate[shift.schedule_template_id] ??= []
      shiftsByTemplate[shift.schedule_template_id].push(shift)
    }
  }
  const shiftsById: Record<string, ScheduleShift> = Object.fromEntries(
    Object.values(shiftsByTemplate).flat().map((s) => [s.id, s])
  )
  const occurrences = generateShiftsForRange(templates, shiftsByTemplate, start, end)

  const { data: exceptionRows } = await supabase
    .from('schedule_exceptions')
    .select('*')
    .eq('caregiver_id', caregiverId)
    .eq('status', 'approved')
    .gte('date', start)
    .lte('date', end)
  const exceptions = (exceptionRows ?? []) as ScheduleException[]

  return { occurrences, exceptions, shiftsById }
}

// Worked/leave/guarantee math for one period. Shared by "generate a
// timesheet from time entries" and "approve a nanny-submitted timesheet"
// (spec 13.5: on approval the app calculates payable hours and gross pay,
// then creates the payment record) -- identical arithmetic, the only
// difference being whether the numbers land on a new row or an existing one.
export async function computePeriodTotals(
  forCaregiverId: string,
  caregiver: CaregiverProfile,
  start: string,
  end: string,
  timeEntries: TimeEntry[],
  reimbursementsAmount: number,
  manualAdjustmentsAmount: number
) {
  const actualWorkedHours = timeEntries
    .filter((t) => t.status === 'approved')
    .reduce((sum, t) => sum + (t.paid_hours ?? 0), 0)

  const { data: leaveRows } = await supabase
    .from('leave_requests')
    .select('*')
    .eq('caregiver_id', forCaregiverId)
    .eq('status', 'approved')
    // An archived leave request has had its ledger hours handed back (see
    // PTO.tsx archiveRequest), so it must not be paid out here either.
    .is('archived_at', null)
    .gte('start_date', start)
    .lte('end_date', end)
  const leaveRequests = (leaveRows ?? []) as LeaveRequest[]
  const sumLeave = (type: LeaveRequest['leave_type']) =>
    leaveRequests.filter((l) => l.leave_type === type).reduce((sum, l) => sum + (l.hours_requested ?? 0), 0)

  const { occurrences, exceptions, shiftsById } = await loadScheduleContext(forCaregiverId, start, end)
  const scheduledHours = Math.max(
    occurrences.reduce((sum, o) => sum + shiftHours(o.shift), 0) +
      scheduleExceptionHoursDelta(exceptions, shiftsById),
    0
  )
  const guaranteedHoursBase = computeGuaranteedHoursBase(caregiver, occurrences, exceptions, shiftsById)
  // Family cancellation hours (spec 13.3, 13.6) now come from approved
  // schedule exceptions instead of manual entry -- see SPEC_CHANGE_LOG.md.
  // weather_emergency exceptions are folded into the same bucket: both
  // represent "caregiver didn't work, but is paid because of the
  // guarantee" -- there's no separate payable-hours column for weather
  // days, and inventing one for a single exception type wasn't worth a
  // migration. `other` exceptions are intentionally excluded -- too broad
  // a catch-all to assume it should always be guarantee-protected pay.
  const cancellationHours = caregiver.family_cancellation_counts_toward_guarantee
    ? sumExceptionHoursByType(exceptions, shiftsById, 'family_cancellation', { requireAffectsPay: true }) +
      sumExceptionHoursByType(exceptions, shiftsById, 'weather_emergency', { requireAffectsPay: true })
    : 0

  const result = calculateTimesheet({
    actualWorkedHours,
    paidPtoHours: sumLeave('pto'),
    paidSickHours: sumLeave('sick'),
    paidHolidayHours: sumLeave('holiday'),
    familyCancellationHours: cancellationHours,
    unpaidTimeOffHours: sumLeave('unpaid'),
    guaranteedHoursBase,
    unpaidTimeOffReducesGuarantee: caregiver.unpaid_time_off_reduces_guarantee,
    ptoCountsTowardGuarantee: caregiver.pto_counts_toward_guarantee,
    sickCountsTowardGuarantee: caregiver.sick_counts_toward_guarantee,
    holidayCountsTowardGuarantee: caregiver.holiday_counts_toward_guarantee,
    overtimeThresholdHours: caregiver.overtime_threshold_hours,
    overtimeMultiplier: caregiver.overtime_multiplier,
    hourlyRate: caregiver.default_hourly_rate ?? 0,
    reimbursements: reimbursementsAmount,
    manualAdjustments: manualAdjustmentsAmount,
  })

  return {
    caregiver,
    actualWorkedHours,
    scheduledHours,
    cancellationHours,
    ptoHours: sumLeave('pto'),
    sickHours: sumLeave('sick'),
    holidayHours: sumLeave('holiday'),
    unpaidHours: sumLeave('unpaid'),
    reimbursements: reimbursementsAmount,
    manualAdjustments: manualAdjustmentsAmount,
    result,
  }
}

export type PeriodTotals = Awaited<ReturnType<typeof computePeriodTotals>>

export function timesheetHourFields(totals: PeriodTotals) {
  return {
    scheduled_hours: totals.scheduledHours,
    guaranteed_hours: totals.result.guaranteedHours,
    actual_worked_hours: totals.actualWorkedHours,
    regular_worked_hours: totals.result.regularWorkedHours,
    overtime_worked_hours: totals.result.overtimeWorkedHours,
    paid_pto_hours: totals.ptoHours,
    paid_sick_hours: totals.sickHours,
    paid_holiday_hours: totals.holidayHours,
    family_cancellation_hours: totals.cancellationHours,
    unpaid_time_off_hours: totals.unpaidHours,
    guarantee_adjustment_hours: totals.result.guaranteeAdjustmentHours,
    payable_regular_hours: totals.result.payableRegularHours,
    payable_overtime_hours: totals.result.payableOvertimeHours,
    hourly_rate: totals.caregiver.default_hourly_rate,
    overtime_rate: totals.result.overtimeRate,
    reimbursements: totals.reimbursements,
    manual_adjustments: totals.manualAdjustments,
    gross_pay_due: totals.result.grossPayDue,
  }
}

// Payment-record fields copied off a timesheet row as it's stored -- used
// wherever the timesheet (possibly hand-edited) is the source of truth,
// i.e. approving a parent-generated draft and saving edited hours.
export function paymentFieldsFromTimesheet(t: Timesheet) {
  return {
    actual_worked_hours: t.actual_worked_hours,
    regular_worked_hours: t.regular_worked_hours,
    overtime_worked_hours: t.overtime_worked_hours,
    guaranteed_hours: t.guaranteed_hours,
    guarantee_adjustment_hours: t.guarantee_adjustment_hours,
    payable_regular_hours: t.payable_regular_hours,
    payable_overtime_hours: t.payable_overtime_hours,
    paid_pto_hours: t.paid_pto_hours,
    paid_sick_hours: t.paid_sick_hours,
    paid_holiday_hours: t.paid_holiday_hours,
    family_cancellation_hours: t.family_cancellation_hours,
    hourly_rate: t.hourly_rate,
    overtime_rate: t.overtime_rate,
    reimbursements: t.reimbursements,
    manual_adjustments: t.manual_adjustments,
    gross_pay_due: t.gross_pay_due,
  }
}

// handleGenerateTimesheet checks for an *active* timesheet with the same
// range before inserting, so a 23505 that still reaches here means only an
// archived one matches -- i.e. the database is still enforcing the old
// unique constraint that 0017_timesheet_period_unique_excludes_archived.sql
// replaces. Say so rather than telling the user to archive something they
// already archived.
export function timesheetErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
    return (
      'An archived timesheet for this exact date range is still blocking a new one. ' +
      'Apply supabase/migrations/0017_timesheet_period_unique_excludes_archived.sql to the database, then try again.'
    )
  }
  return errorMessage(err, fallback)
}
