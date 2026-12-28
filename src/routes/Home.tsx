import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { addDays, format, startOfWeek, subDays } from 'date-fns'
import { useAuth } from '../context/AuthContext'
import { useHousehold } from '../context/HouseholdContext'
import { usePreferences, type TimeFormat } from '../context/PreferencesContext'
import { formatDateTime, formatTimeOfDay } from '../lib/time'
import { useToast } from '../context/ToastContext'
import { useSelectedCaregiver } from '../context/SelectedCaregiverContext'
import { deviceTimezone, formatDay, formatDayRange, formatHours, formatMoney, sameClock, toIsoDate } from '../lib/dates'
import { supabase } from '../lib/supabase'
import { buildWeeklySummaryCards, computeReminders, type LeaveBalanceSummary, type ReminderCard } from '../lib/reminders'
import { computeLeaveBalance, computeLeaveBalanceFromLedger, formatLeaveType } from '../lib/leave'
import { computeGuaranteedHoursBase, generateShiftsForRange, shiftHours, scheduleExceptionHoursDelta } from '../lib/schedule'
import { errorMessage } from '../lib/errors'
import { approveTimeEntries, reviewLeave, type Actor, type Undo } from '../lib/recordActions'
import { ActionCard, type ActionCardButton } from '../components/ActionCard'
import { Card } from '../components/Card'
import { ClockCard } from '../components/ClockCard'
import { MarkPaidForm } from './pay/PaymentForms'
import { StatusChip } from '../components/StatusChip'
import type {
  CaregiverProfile,
  LeaveLedgerEntry,
  LeavePolicy,
  LeaveRequest,
  PaymentRecord,
  ReminderSetting,
  ScheduleException,
  ScheduleShift,
  ScheduleTemplate,
  TimeEntry,
  Timesheet,
} from '../lib/types'

const BALANCE_LEAVE_TYPES = ['pto', 'sick']

// Spec 14.1/14.2 "Today" card: current clock status + scheduled shift, per
// caregiver. Spec 22's UX priorities call this out as the single thing a
// parent should see immediately ("Is nanny clocked in?").
interface TodayStatus {
  caregiverId: string
  caregiverName: string
  chip: 'clocked_in' | 'scheduled' | 'missing_clock_out' | 'none'
  detail: string
}

// Spec 14.1 "Current Week" card fields: scheduled hours, actual hours,
// guaranteed hours, timesheet status. "Estimated payable hours" is
// deliberately left off this card -- like the weekly_summary digest
// (see SPEC_CHANGE_LOG.md), a full payable-hours number depends on PTO/sick/
// holiday/family-cancellation hours and overtime, which is only authoritative
// once run through the real pay-period calc in Pay.tsx; a second
// approximation here risked quietly disagreeing with it.
interface WeekSummary {
  caregiverId: string
  caregiverName: string
  scheduledHours: number
  actualHours: number
  guaranteedHours: number | null
  timesheetStatus: string | null
}

function buildTodayStatuses(input: {
  caregivers: CaregiverProfile[]
  todayStr: string
  occurrencesByCaregiver: Map<string, ReturnType<typeof generateShiftsForRange>>
  timeEntries: TimeEntry[]
  // Entry IDs the reminders engine (reminders.ts) has already flagged as
  // missing a clock-out (schedule-aware grace period, spec 21) -- reused here
  // rather than re-deriving the same grace-period logic a second time.
  missingClockOutEntryIds: Set<string>
  timeFormat: TimeFormat
}): TodayStatus[] {
  const { caregivers, todayStr, occurrencesByCaregiver, timeEntries, missingClockOutEntryIds, timeFormat } = input
  return caregivers.map((cg) => {
    const todayEntry = timeEntries.find((e) => e.caregiver_id === cg.id && e.date === todayStr && !e.deleted_at && e.clock_in_at)
    const todaysShifts = (occurrencesByCaregiver.get(cg.id) ?? []).filter((o) => o.date === todayStr)

    if (todayEntry && todayEntry.clock_in_at && !todayEntry.clock_out_at) {
      return {
        caregiverId: cg.id,
        caregiverName: cg.name,
        chip: missingClockOutEntryIds.has(todayEntry.id) ? 'missing_clock_out' : 'clocked_in',
        detail: `Clocked in since ${formatDateTime(todayEntry.clock_in_at, timeFormat)}`,
      }
    }
    if (todaysShifts.length > 0) {
      const times = todaysShifts
        .map((o) => `${formatTimeOfDay(o.shift.start_time, timeFormat)}–${formatTimeOfDay(o.shift.end_time, timeFormat)}`)
        .join(', ')
      return { caregiverId: cg.id, caregiverName: cg.name, chip: 'scheduled', detail: `Scheduled ${times}` }
    }
    return { caregiverId: cg.id, caregiverName: cg.name, chip: 'none', detail: 'No shift scheduled today' }
  })
}

function buildWeekSummaries(input: {
  caregivers: CaregiverProfile[]
  weekStartStr: string
  weekEndStr: string
  todayStr: string
  occurrencesByCaregiver: Map<string, ReturnType<typeof generateShiftsForRange>>
  exceptionsByCaregiver: Map<string, ScheduleException[]>
  shiftsById: Record<string, ScheduleShift>
  timeEntries: TimeEntry[]
  timesheets: Timesheet[]
  // Gates the guaranteed-hours line by nanny_can_view_guaranteed_hours (spec
  // 11/15.4), same as the timesheet/payment breakdown in Pay.tsx.
  viewerIsNanny: boolean
}): WeekSummary[] {
  const {
    caregivers,
    weekStartStr,
    weekEndStr,
    todayStr,
    occurrencesByCaregiver,
    exceptionsByCaregiver,
    shiftsById,
    timeEntries,
    timesheets,
    viewerIsNanny,
  } = input
  return caregivers.map((cg) => {
    const occurrences = occurrencesByCaregiver.get(cg.id) ?? []
    const exceptions = exceptionsByCaregiver.get(cg.id) ?? []
    const scheduledHours = Math.max(
      occurrences.reduce((sum, o) => sum + shiftHours(o.shift), 0) +
        scheduleExceptionHoursDelta(exceptions, shiftsById),
      0
    )
    const actualHours = timeEntries
      .filter((e) => e.caregiver_id === cg.id && !e.deleted_at && e.date >= weekStartStr && e.date <= weekEndStr)
      .reduce((sum, e) => sum + (e.paid_hours ?? 0), 0)
    // Only surface guaranteed hours when the basis naturally maps to a single
    // calendar week -- `fixed_pay_period` may span more than a week (e.g.
    // biweekly), and showing that total as "this week's guarantee" would
    // overstate it. Also respects the nanny visibility flag.
    const canViewGuarantee = !viewerIsNanny || cg.nanny_can_view_guaranteed_hours
    const guaranteedHours =
      cg.guaranteed_hours_enabled && cg.guaranteed_hours_basis !== 'fixed_pay_period' && canViewGuarantee
        ? computeGuaranteedHoursBase(cg, occurrences, exceptions, shiftsById)
        : null
    const currentTimesheet = timesheets.find(
      (t) => t.caregiver_id === cg.id && !t.deleted_at && t.period_start <= todayStr && t.period_end >= todayStr
    )
    return {
      caregiverId: cg.id,
      caregiverName: cg.name,
      scheduledHours,
      actualHours,
      guaranteedHours,
      timesheetStatus: currentTimesheet?.status ?? null,
    }
  })
}

interface DashboardCard {
  id: string
  title: string
  stat: string
  detail: string
  route: string
}

// Spec 13.1's 11-step guided parent setup (Q&A item 28, option B) --
// everything it asks for already has a real, working screen elsewhere in the
// app (More.tsx, Schedule.tsx, CaregiverDetail.tsx); this just surfaces
// what's still at its default so a new household knows where to go, rather
// than rebuilding those screens as an inline wizard. Gated behind
// isParentOrCoAdmin -- a nanny has no reason to see a household-setup
// checklist for settings only a parent/co-admin can change.
interface SetupChecklistItem {
  id: string
  label: string
  done: boolean
  route: string
}

function setupDismissedKey(householdId: string): string {
  return `nanny-ledger:setup-checklist-dismissed:${householdId}`
}

function isSetupChecklistDismissed(householdId: string): boolean {
  try {
    return localStorage.getItem(setupDismissedKey(householdId)) === '1'
  } catch {
    return false
  }
}

function dismissSetupChecklist(householdId: string): void {
  try {
    localStorage.setItem(setupDismissedKey(householdId), '1')
  } catch {
    // localStorage unavailable (private browsing, blocked site data) -- the
    // card just keeps showing until every item is actually done instead;
    // not worth surfacing an error for a purely cosmetic dismiss.
  }
}

function buildSetupChecklist(input: {
  caregivers: CaregiverProfile[]
  templates: ScheduleTemplate[]
  leavePolicies: LeavePolicy[]
  reminderSettings: ReminderSetting[]
  household: { timezone: string } | null
}): SetupChecklistItem[] {
  const { caregivers, templates, leavePolicies, reminderSettings, household } = input
  const hasCaregiver = caregivers.length > 0
  const soleCaregiverRoute = caregivers.length === 1 ? `/caregiver/${caregivers[0].id}` : '/more'
  return [
    {
      id: 'caregiver',
      label: 'Add a caregiver profile',
      done: hasCaregiver,
      route: '/more',
    },
    {
      id: 'schedule',
      label: 'Set up a recurring schedule',
      done: hasCaregiver && caregivers.every((c) => templates.some((t) => t.caregiver_id === c.id)),
      route: '/calendar',
    },
    {
      id: 'leave_policy',
      label: 'Configure a PTO/sick policy',
      done: hasCaregiver && caregivers.every((c) => leavePolicies.some((p) => p.caregiver_id === c.id)),
      route: soleCaregiverRoute,
    },
    {
      id: 'timezone',
      label: `Check your timezone (set to ${household?.timezone.replace(/_/g, ' ')})`,
      done: household == null || sameClock(household.timezone, deviceTimezone()),
      route: '/more',
    },
    {
      id: 'reminders',
      label: 'Customize reminder settings',
      done: reminderSettings.length > 0,
      route: '/more',
    },
  ]
}

const SEVERITY_ORDER: Record<ReminderCard['severity'], number> = { urgent: 0, warning: 1, info: 2 }

// Summaries and heads-ups: worth knowing, nothing to do.
const FYI_REMINDER_TYPES = new Set(['weekly_summary', 'upcoming_pto', 'schedule_change', 'pto_balance_low'])

const REMINDER_ROUTES: Record<string, string> = {
  missing_clock_out: '/time',
  unsubmitted_timesheet: '/pay',
  pending_timesheet_approval: '/pay',
  pending_pto_request: '/pto',
  upcoming_pto: '/pto',
  payment_overdue: '/pay',
  payment_due: '/pay',
  pto_balance_low: '/pto',
  schedule_change: '/calendar',
  weekly_summary: '/pay',
}

function buildDashboardCards(input: {
  timeEntries: TimeEntry[]
  timesheets: Timesheet[]
  leaveRequests: LeaveRequest[]
  paymentRecords: PaymentRecord[]
  showGrossPay: boolean
}): DashboardCard[] {
  const { timesheets, leaveRequests, paymentRecords, showGrossPay } = input

  const pendingLeaveCount = leaveRequests.filter((l) => l.status === 'requested' && !l.archived_at).length

  const upcomingPayment = paymentRecords
    .filter((p) => p.status !== 'paid' && p.status !== 'voided' && p.status !== 'corrected')
    .sort((a, b) => a.due_date.localeCompare(b.due_date))[0]

  const pendingTimesheetCount = timesheets.filter((t) => t.status === 'draft' || t.status === 'submitted').length

  return [
    {
      id: 'pto',
      title: 'PTO & Leave',
      stat: pendingLeaveCount > 0 ? `${pendingLeaveCount}` : '—',
      detail: pendingLeaveCount > 0 ? 'requests pending' : 'no pending requests',
      route: '/pto',
    },
    {
      id: 'pay',
      title: 'Pay',
      stat: upcomingPayment ? (showGrossPay ? formatMoney(upcomingPayment.gross_pay_due) : 'Payment') : pendingTimesheetCount > 0 ? `${pendingTimesheetCount}` : '—',
      detail: upcomingPayment ? `due ${formatDay(upcomingPayment.due_date, { weekday: false })}` : pendingTimesheetCount > 0 ? 'timesheets to review' : 'all caught up',
      route: '/pay',
    },
  ]
}

export function Home() {
  const { user } = useAuth()
  const { household, isNanny, isParentOrCoAdmin, coadminAllowed, caregiverProfile } = useHousehold()
  const { showToast, dataVersion } = useToast()
  const { caregivers, setSelectedCaregiverId, colorFor } = useSelectedCaregiver()
  const { timeFormat } = usePreferences()
  const [reminders, setReminders] = useState<ReminderCard[]>([])
  const [dashboardCards, setDashboardCards] = useState<DashboardCard[]>([])
  const [todayStatuses, setTodayStatuses] = useState<TodayStatus[]>([])
  const [weekSummaries, setWeekSummaries] = useState<WeekSummary[]>([])
  const [entriesToApprove, setEntriesToApprove] = useState<{ caregiverId: string; name: string; entries: TimeEntry[] }[]>([])
  // Records behind the reminder cards, so they can be acted on right here.
  const [leaveById, setLeaveById] = useState<Map<string, LeaveRequest>>(new Map())
  const [paymentById, setPaymentById] = useState<Map<string, PaymentRecord>>(new Map())
  const [clock, setClock] = useState<{ activeEntry: TimeEntry | null; todaysShift: ScheduleShift | null; overdue: boolean } | null>(null)
  const [reloadCount, setReloadCount] = useState(0)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [payingPayment, setPayingPayment] = useState<PaymentRecord | null>(null)
  const [setupChecklist, setSetupChecklist] = useState<SetupChecklistItem[]>([])
  const [setupDismissed, setSetupDismissed] = useState(false)
  const [loading, setLoading] = useState(true)
  const navigate = useNavigate()
  const loadedOnce = useRef(false)

  useEffect(() => {
    if (household?.id) setSetupDismissed(isSetupChecklistDismissed(household.id))
  }, [household?.id])

  useEffect(() => {
    const caregiverIds = isNanny
      ? caregiverProfile
        ? [caregiverProfile.id]
        : []
      : caregivers.map((c) => c.id)

    if (caregiverIds.length === 0) {
      setReminders([])
      setDashboardCards([])
      setTodayStatuses([])
      setWeekSummaries([])
      setEntriesToApprove([])
      setSetupChecklist(
        isParentOrCoAdmin
          ? buildSetupChecklist({ caregivers: [], templates: [], leavePolicies: [], reminderSettings: [], household: household ?? null })
          : []
      )
      setLoading(false)
      return
    }

    let cancelled = false
    async function load() {
      // Keep the page in place while refreshing after an action.
      if (!loadedOnce.current) setLoading(true)
      const today = new Date()
      const todayStr = toIsoDate(today)
      const weekStartsOn = household?.week_start_day === 'monday' ? 1 : 0
      const weekStart = startOfWeek(today, { weekStartsOn })
      const weekEnd = addDays(weekStart, 6)
      const weekStartStr = format(weekStart, 'yyyy-MM-dd')
      const weekEndStr = format(weekEnd, 'yyyy-MM-dd')
      // Schedule/exception range covers the whole current week (for the
      // "This Week" card's scheduled hours) plus the 2 days before it in case
      // the week just started (to still catch missed clock-outs from the
      // tail end of last week).
      const rangeStart = weekStartStr < toIsoDate(subDays(today, 2))
        ? weekStartStr
        : toIsoDate(subDays(today, 2))
      const rangeEnd = weekEndStr

      const [
        timeEntries,
        timesheets,
        leaveRequests,
        paymentRecords,
        templateRows,
        leavePolicyRows,
        leaveLedgerRows,
        scheduleExceptionRows,
        reminderSettingRows,
      ] = await Promise.all([
        supabase.from('time_entries').select('*').in('caregiver_id', caregiverIds),
        supabase.from('timesheets').select('*').in('caregiver_id', caregiverIds),
        supabase.from('leave_requests').select('*').in('caregiver_id', caregiverIds),
        supabase.from('payment_records').select('*').in('caregiver_id', caregiverIds),
        supabase.from('schedule_templates').select('*').in('caregiver_id', caregiverIds).eq('active', true),
        supabase.from('leave_policies').select('*').in('caregiver_id', caregiverIds).in('leave_type', BALANCE_LEAVE_TYPES),
        supabase.from('leave_ledger').select('*').in('caregiver_id', caregiverIds),
        supabase
          .from('schedule_exceptions')
          .select('*')
          .in('caregiver_id', caregiverIds)
          .eq('status', 'approved')
          .gte('date', rangeStart)
          .lte('date', rangeEnd),
        user
          ? supabase.from('reminders').select('*').eq('household_id', household?.id ?? '').eq('recipient_user_id', user.id)
          : Promise.resolve({ data: [] as ReminderSetting[] }),
      ])
      if (cancelled) return
      const allTimesheets = (timesheets.data ?? []) as Timesheet[]
      const allPayments = (paymentRecords.data ?? []) as PaymentRecord[]
      const activeTimesheets = allTimesheets.filter((t) => !t.deleted_at)
      const activePayments = allPayments.filter((p) => !p.deleted_at)
      const allTimeEntries = (timeEntries.data ?? []) as TimeEntry[]
      const allLeaveRequests = (leaveRequests.data ?? []) as LeaveRequest[]
      const templates = (templateRows.data ?? []) as ScheduleTemplate[]
      const leavePolicies = (leavePolicyRows.data ?? []) as LeavePolicy[]
      const leaveLedger = (leaveLedgerRows.data ?? []) as LeaveLedgerEntry[]
      const scheduleExceptions = (scheduleExceptionRows.data ?? []) as ScheduleException[]
      const reminderSettings = (reminderSettingRows.data ?? []) as ReminderSetting[]
      const disabledTypes = new Set(reminderSettings.filter((s) => !s.enabled).map((s) => s.type))
      const scopedCaregivers = caregivers.filter((c) => caregiverIds.includes(c.id))

      const leaveBalances: LeaveBalanceSummary[] = leavePolicies
        .filter((p) => p.annual_allowance_hours != null)
        .map((policy) => {
          const policyLedger = leaveLedger.filter((e) => e.leave_policy_id === policy.id)
          const balance =
            policyLedger.length > 0
              ? computeLeaveBalanceFromLedger(policy, policyLedger)
              : computeLeaveBalance(
                  policy,
                  allLeaveRequests.filter((r) => r.caregiver_id === policy.caregiver_id)
                )
          return { caregiverId: policy.caregiver_id, leaveType: policy.leave_type, remainingHours: balance.remainingHours }
        })

      // Load shifts for those templates to build schedule occurrences
      let scheduleOccurrences: ReturnType<typeof generateShiftsForRange> = []
      const shiftsById: Record<string, ScheduleShift> = {}
      const occurrencesByCaregiver = new Map<string, ReturnType<typeof generateShiftsForRange>>()
      if (templates.length > 0) {
        const { data: shiftRows } = await supabase
          .from('schedule_shifts')
          .select('*')
          .in('schedule_template_id', templates.map((t) => t.id))
        const shiftsByTemplate: Record<string, ScheduleShift[]> = {}
        for (const shift of (shiftRows ?? []) as ScheduleShift[]) {
          shiftsByTemplate[shift.schedule_template_id] ??= []
          shiftsByTemplate[shift.schedule_template_id].push(shift)
          shiftsById[shift.id] = shift
        }
        scheduleOccurrences = generateShiftsForRange(templates, shiftsByTemplate, rangeStart, rangeEnd)
        const templateCaregiverById = new Map(templates.map((t) => [t.id, t.caregiver_id]))
        for (const occ of scheduleOccurrences) {
          const cgId = templateCaregiverById.get(occ.template.id)
          if (!cgId) continue
          const list = occurrencesByCaregiver.get(cgId) ?? []
          list.push(occ)
          occurrencesByCaregiver.set(cgId, list)
        }
      }
      const exceptionsByCaregiver = new Map<string, ScheduleException[]>()
      for (const ex of scheduleExceptions) {
        const list = exceptionsByCaregiver.get(ex.caregiver_id) ?? []
        list.push(ex)
        exceptionsByCaregiver.set(ex.caregiver_id, list)
      }

      const cards = computeReminders({
        today,
        timeEntries: allTimeEntries,
        timesheets: activeTimesheets,
        leaveRequests: allLeaveRequests,
        paymentRecords: activePayments,
        caregivers,
        scheduleOccurrences,
        leaveBalances,
        scheduleExceptions,
        disabledTypes,
        viewerIsNanny: isNanny,
      })
      if (!disabledTypes.has('weekly_summary')) {
        cards.push(
          ...buildWeeklySummaryCards({
            today,
            weekStartsOn: household?.week_start_day === 'monday' ? 1 : 0,
            caregivers: scopedCaregivers,
            timeEntries: allTimeEntries,
            timesheets: activeTimesheets,
            paymentRecords: activePayments,
            leaveBalances,
            viewerIsNanny: isNanny,
          })
        )
      }
      cards.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
      setReminders(cards)
      // Submitted time waiting on a parent -- the most common thing a parent
      // opens the app to do, and not covered by any reminder type.
      setEntriesToApprove(
        isParentOrCoAdmin
          ? scopedCaregivers
              .map((c) => ({
                caregiverId: c.id,
                name: c.name,
                entries: allTimeEntries
                  .filter((e) => e.caregiver_id === c.id && !e.deleted_at && e.status === 'submitted')
                  .sort((a, b) => a.date.localeCompare(b.date)),
              }))
              .filter((c) => c.entries.length > 0)
          : []
      )
      setDashboardCards(buildDashboardCards({ timeEntries: allTimeEntries, timesheets: activeTimesheets, leaveRequests: allLeaveRequests, paymentRecords: activePayments, showGrossPay: !isNanny || caregiverProfile?.nanny_can_view_gross_pay !== false }))
      const missingClockOutEntryIds = new Set(
        cards.filter((c) => c.type === 'missing_clock_out').map((c) => c.id.replace('missing-clock-out-', ''))
      )
      setLeaveById(new Map(allLeaveRequests.map((l) => [l.id, l])))
      setPaymentById(new Map(activePayments.map((p) => [p.id, p])))
      if (isNanny && caregiverProfile) {
        const activeEntry =
          allTimeEntries.find((e) => e.method === 'clock' && e.clock_in_at && !e.clock_out_at && !e.deleted_at) ?? null
        setClock({
          activeEntry,
          todaysShift: (occurrencesByCaregiver.get(caregiverProfile.id) ?? []).find((o) => o.date === todayStr)?.shift ?? null,
          overdue: activeEntry != null && missingClockOutEntryIds.has(activeEntry.id),
        })
      }
      setTodayStatuses(
        buildTodayStatuses({
          caregivers: scopedCaregivers,
          todayStr,
          occurrencesByCaregiver,
          timeEntries: allTimeEntries,
          missingClockOutEntryIds,
          timeFormat,
        })
      )
      setWeekSummaries(
        buildWeekSummaries({
          caregivers: scopedCaregivers,
          weekStartStr,
          weekEndStr,
          todayStr,
          occurrencesByCaregiver,
          exceptionsByCaregiver,
          shiftsById,
          timeEntries: allTimeEntries,
          timesheets: activeTimesheets,
          viewerIsNanny: isNanny,
        })
      )
      setSetupChecklist(
        isParentOrCoAdmin
          ? buildSetupChecklist({ caregivers: scopedCaregivers, templates, leavePolicies, reminderSettings, household: household ?? null })
          : []
      )
      loadedOnce.current = true
      setLoading(false)
    }
    load()
    return () => {
      cancelled = true
    }
  }, [caregivers, isNanny, isParentOrCoAdmin, caregiverProfile, household, user, timeFormat, dataVersion, reloadCount])

  const weekByCaregiver = new Map(weekSummaries.map((w) => [w.caregiverId, w]))
  const needsYou = reminders.filter((r) => !FYI_REMINDER_TYPES.has(r.type))
  const fyiReminders = reminders.filter((r) => FYI_REMINDER_TYPES.has(r.type))
  const caughtUp = entriesToApprove.length === 0 && needsYou.length === 0
  const openFor = (caregiverId: string, route: string) => {
    setSelectedCaregiverId(caregiverId)
    navigate(route)
  }

  /** Runs a one-tap action from a card, then confirms it with an Undo. */
  async function act(id: string, message: string, action: (actor: Actor) => Promise<Undo>) {
    if (!household || !user) return
    setBusyId(id)
    setActionError(null)
    try {
      const undo = await action({ householdId: household.id, userId: user.id })
      showToast(message, undo)
      setReloadCount((n) => n + 1)
    } catch (err) {
      setActionError(errorMessage(err, 'Could not save that change.'))
    } finally {
      setBusyId(null)
    }
  }

  function reminderActions(r: ReminderCard): ActionCardButton[] {
    if (r.type === 'pending_pto_request' && coadminAllowed('approve_pto')) {
      const request = leaveById.get(r.recordId ?? '')
      // Without hours it can't be approved here: opening it asks for them.
      if (!request?.hours_requested) return []
      const label = `${formatLeaveType(request.leave_type)}, ${formatDayRange(request.start_date, request.end_date)}`
      return [
        { label: 'Approve', primary: true, onClick: () => act(r.id, `Approved ${label}`, (a) => reviewLeave(a, request, 'approved')) },
        { label: 'Decline', onClick: () => act(r.id, `Declined ${label}`, (a) => reviewLeave(a, request, 'rejected')) },
      ]
    }
    if ((r.type === 'payment_due' || r.type === 'payment_overdue') && isParentOrCoAdmin && coadminAllowed('mark_payment_made')) {
      const payment = paymentById.get(r.recordId ?? '')
      return payment ? [{ label: 'Mark paid', primary: true, onClick: () => setPayingPayment(payment) }] : []
    }
    return []
  }

  function reminderDetail(r: ReminderCard): string | undefined {
    const request = r.type === 'pending_pto_request' ? leaveById.get(r.recordId ?? '') : undefined
    if (request) {
      return [
        formatDayRange(request.start_date, request.end_date),
        request.hours_requested ? formatHours(request.hours_requested) : 'hours not entered',
        request.nanny_note,
      ].filter(Boolean).join(' · ')
    }
    const payment = r.type.startsWith('payment_') ? paymentById.get(r.recordId ?? '') : undefined
    return payment ? formatMoney(payment.gross_pay_due - (payment.amount_paid ?? 0)) : undefined
  }

  function openReminder(r: ReminderCard) {
    const route = REMINDER_ROUTES[r.type]
    if (!route) return
    const param = r.type === 'pending_timesheet_approval' ? 'timesheet' : r.type === 'pending_pto_request' ? 'request' : null
    openFor(r.caregiverId, param && r.recordId ? `${route}?${param}=${r.recordId}` : route)
  }

  return (
    <div className="space-y-4 p-4">
      <div>
        <p className="text-xs font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">
          {format(new Date(), 'EEEE, MMM d')}
        </p>
        <h1 className="text-xl font-bold text-gray-900 dark:text-gray-50">{household?.name}</h1>
      </div>

      {loading && <p className="text-sm text-gray-400 dark:text-gray-500">Loading…</p>}

      {actionError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{actionError}</p>}

      {!loading && isNanny && caregiverProfile && clock && (
        <ClockCard
          caregiverId={caregiverProfile.id}
          activeEntry={clock.activeEntry}
          todaysShift={clock.todaysShift}
          overdue={clock.overdue}
          onChanged={async () => setReloadCount((n) => n + 1)}
        />
      )}

      {/* What needs doing comes first, for every caregiver at once. */}
      {!loading && !caughtUp && (
        <section className="space-y-2" aria-labelledby="needs-you">
          <h2 id="needs-you" className="px-1 text-sm font-semibold text-gray-900 dark:text-gray-100">Needs you</h2>
          {entriesToApprove.map((c) => (
            <ActionCard
              key={c.caregiverId}
              tone="warning"
              title={`${caregivers.length > 1 ? `${c.name}: ` : ''}${c.entries.length} time ${c.entries.length === 1 ? 'entry' : 'entries'} to approve`}
              detail={c.entries.map((e) => `${formatDay(e.date)} ${formatHours(e.paid_hours)}`).join(' · ')}
              onOpen={() => openFor(c.caregiverId, '/time')}
              busy={busyId === c.caregiverId}
              actions={[
                {
                  label: c.entries.length === 1 ? 'Approve' : `Approve all ${c.entries.length}`,
                  primary: true,
                  onClick: () =>
                    act(
                      c.caregiverId,
                      `Approved ${c.entries.length} time ${c.entries.length === 1 ? 'entry' : 'entries'}`,
                      (a) => approveTimeEntries(a, c.entries)
                    ),
                },
              ]}
            />
          ))}
          {needsYou.map((r) => (
            <ActionCard
              key={r.id}
              tone={r.severity}
              title={r.message}
              detail={reminderDetail(r)}
              onOpen={() => openReminder(r)}
              busy={busyId === r.id}
              actions={reminderActions(r)}
            />
          ))}
        </section>
      )}

      {!loading && !setupDismissed && setupChecklist.some((i) => !i.done) && (
        <Card
          title="Finish setup"
          action={
            <button
              type="button"
              className="text-xs text-gray-400 underline dark:text-gray-500"
              onClick={() => {
                if (household?.id) dismissSetupChecklist(household.id)
                setSetupDismissed(true)
              }}
            >
              Dismiss
            </button>
          }
        >
          <div className="space-y-2">
            {setupChecklist
              .filter((item) => !item.done)
              .map((item) => (
                <button
                  key={item.id}
                  onClick={() => navigate(item.route)}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border border-gray-100 p-3 text-left active:bg-gray-50 dark:border-gray-700 dark:active:bg-gray-900"
                >
                  <span className="text-sm text-gray-700 dark:text-gray-300">{item.label}</span>
                  <span className="text-gray-300 dark:text-gray-600">›</span>
                </button>
              ))}
          </div>
        </Card>
      )}

      {/* One row per caregiver: today's status + this week's hours. */}
      {!loading && todayStatuses.length > 0 && (
        <Card title={isNanny ? 'Today' : 'Today & this week'}>
          <div className="-mx-4 -mb-2 divide-y divide-gray-100 dark:divide-gray-700">
            {todayStatuses.map((t) => {
              const w = weekByCaregiver.get(t.caregiverId)
              const pct = w && w.scheduledHours > 0 ? Math.min((w.actualHours / w.scheduledHours) * 100, 100) : 0
              return (
                <button
                  key={t.caregiverId}
                  type="button"
                  onClick={() => openFor(t.caregiverId, '/time')}
                  className="flex w-full items-start gap-3 px-4 py-3 text-left active:bg-gray-50 dark:active:bg-gray-900"
                >
                  {todayStatuses.length > 1 && (
                    <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${colorFor(t.caregiverId).dot}`} aria-hidden />
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                        {todayStatuses.length > 1 ? t.caregiverName : t.detail}
                      </p>
                      {t.chip !== 'none' && <StatusChip status={t.chip} />}
                    </div>
                    {todayStatuses.length > 1 && (
                      <p className="truncate text-xs text-gray-500 dark:text-gray-400">{t.detail}</p>
                    )}
                    {w && (w.scheduledHours > 0 || w.actualHours > 0) && (
                      <div className="space-y-1 pt-0.5">
                        <div className="flex items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
                          <span>
                            <span className="font-semibold text-gray-800 dark:text-gray-200">{formatHours(w.actualHours)}</span>
                            {' of '}
                            {formatHours(w.scheduledHours)} this week
                            {w.guaranteedHours != null ? ` · ${formatHours(w.guaranteedHours)} guaranteed` : ''}
                          </span>
                          {w.timesheetStatus && <StatusChip status={w.timesheetStatus} />}
                        </div>
                        {w.scheduledHours > 0 && (
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700">
                            <div
                              className={`h-full rounded-full ${w.actualHours > w.scheduledHours ? 'bg-red-500' : colorFor(t.caregiverId).dot}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        </Card>
      )}

      {!loading && dashboardCards.length > 0 && (
        <div className="grid grid-cols-2 gap-3">
          {dashboardCards.map((c) => (
            <button
              key={c.id}
              onClick={() => navigate(c.route)}
              className="rounded-2xl border border-gray-100 bg-white p-4 text-left shadow-sm shadow-gray-900/5 transition active:scale-[0.98] active:bg-gray-50 dark:border-gray-800 dark:bg-gray-800 dark:shadow-none dark:active:bg-gray-700"
            >
              <p className="text-xs font-medium text-gray-500 dark:text-gray-400">{c.title}</p>
              <p className="mt-1 text-lg font-bold text-gray-900 dark:text-gray-50">{c.stat}</p>
              <p className="text-xs text-gray-400 dark:text-gray-500">{c.detail}</p>
            </button>
          ))}
        </div>
      )}

      {!loading && fyiReminders.length > 0 && (
        <section className="space-y-2" aria-label="Good to know">
          {fyiReminders.map((r) => (
            <ActionCard key={r.id} tone={r.severity} title={r.message} onOpen={() => openReminder(r)} />
          ))}
        </section>
      )}

      {!loading && caughtUp && caregivers.length > 0 && (
        <p className="px-1 text-center text-sm text-gray-400 dark:text-gray-500">✓ You're all caught up.</p>
      )}

      {payingPayment && (
        <MarkPaidForm
          payment={payingPayment}
          onClose={() => setPayingPayment(null)}
          onSaved={async () => setReloadCount((n) => n + 1)}
        />
      )}
    </div>
  )
}
