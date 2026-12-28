import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { addDays, format, startOfWeek } from 'date-fns'
import { useAuth } from '../context/AuthContext'
import { useHousehold } from '../context/HouseholdContext'
import { usePreferences } from '../context/PreferencesContext'
import { useSelectedCaregiver } from '../context/SelectedCaregiverContext'
import { supabase } from '../lib/supabase'
import { logAuditEvent } from '../lib/audit'
import { errorMessage } from '../lib/errors'
import { formatDay, formatDayRange, formatHours, toIsoDate } from '../lib/dates'
import { exceptionHours, generateShiftsForRange, scheduleExceptionHoursDelta, shiftHours } from '../lib/schedule'
import { formatEntryRangeCompact, formatEntryTimeRange, formatTimeCompact, formatTimeOfDay } from '../lib/time'
import { Icon } from '../components/Icon'
import { Card, Button } from '../components/Card'
import { CaregiverSelect } from '../components/CaregiverSelect'
import { StatusChip } from '../components/StatusChip'
import { changeRecurringShift } from '../lib/scheduleActions'
import { ChangeDayForm } from './schedule/ChangeDayForm'
import { DAYS, EXCEPTION_LABELS, EXCEPTION_TYPES, LEAVE_LABELS } from './schedule/constants'
import { ShiftForm, type ShiftFormTarget } from './schedule/ShiftForm'
import type {
  LeaveRequest,
  RecurrenceType,
  ScheduleException,
  ScheduleShift,
  ScheduleTemplate,
  TimeEntry,
} from '../lib/types'

function showAllKey(householdId: string): string {
  return `nannager:calendar-show-all:${householdId}`
}

// Keep an explicit calendar view choice. Otherwise, use the configured caregiver
// default when there is one, or open the combined view.
function readShowAll(householdId: string | undefined, hasCustomOrder: boolean): boolean {
  if (!householdId) return !hasCustomOrder
  try {
    const stored = localStorage.getItem(showAllKey(householdId))
    return stored === null ? !hasCustomOrder : stored === '1'
  } catch {
    return !hasCustomOrder
  }
}

export function Schedule() {
  const { user } = useAuth()
  const { household, isParentOrCoAdmin, isNanny, coadminAllowed } = useHousehold()
  const { caregivers, caregiversLoading, hasCustomOrder, selectedCaregiverId: caregiverId, selectedCaregiver, setSelectedCaregiverId, colorFor } = useSelectedCaregiver()
  const { timeFormat } = usePreferences()
  const navigate = useNavigate()
  const weekStartsOn: 0 | 1 = household?.week_start_day === 'monday' ? 1 : 0
  const [showAll, setShowAllState] = useState<boolean>(() => readShowAll(household?.id, hasCustomOrder))
  function setShowAll(value: boolean) {
    setShowAllState(value)
    if (!household?.id) return
    try {
      localStorage.setItem(showAllKey(household.id), value ? '1' : '0')
    } catch {
      // In-memory choice still works when browser storage is blocked.
    }
  }
  const canEditSchedule = isParentOrCoAdmin && coadminAllowed('edit_schedule')
  const householdToday = household
    ? new Intl.DateTimeFormat('sv-SE', { timeZone: household.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format()
    : toIsoDate(new Date())
  const [scheduleRevision, setScheduleRevision] = useState(0)
  const [templates, setTemplates] = useState<ScheduleTemplate[]>([])
  const [shifts, setShifts] = useState<Record<string, ScheduleShift[]>>({})
  const [leaveForWeek, setLeaveForWeek] = useState<LeaveRequest[]>([])
  const [actualEntriesForWeek, setActualEntriesForWeek] = useState<TimeEntry[]>([])
  const [exceptionsForWeek, setExceptionsForWeek] = useState<ScheduleException[]>([])
  const [weekStart, setWeekStart] = useState<Date>(() => startOfWeek(new Date(), { weekStartsOn }))
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const [shiftFormTarget, setShiftFormTarget] = useState<ShiftFormTarget | null>(null)
  const [removingShiftId, setRemovingShiftId] = useState<string | null>(null)
  const [recurringError, setRecurringError] = useState<string | null>(null)
  const [scheduleLoadError, setScheduleLoadError] = useState<string | null>(null)
  const [showRecurring, setShowRecurring] = useState(false)
  // Add-exception form state (parent/co-admin only)
  const [showExceptionForm, setShowExceptionForm] = useState(false)
  // Which caregivers the week grid is showing: just the selected one, or --
  // in the combined view -- every active caregiver at once so a parent can
  // see who's covering which day without clicking through each nanny.
  const activeCaregiverIds = caregivers.filter((c) => c.employment_status === 'active').map((c) => c.id)
  const canShowAll = isParentOrCoAdmin && activeCaregiverIds.length > 1
  const viewingAll = canShowAll && showAll
  const viewIds: string[] = viewingAll ? activeCaregiverIds : caregiverId ? [caregiverId] : []
  const viewKey = viewIds.join(',')
  const loadSeq = useRef(0)
  // What's on screen, so a day still loading isn't shown as "Off".
  const weekKey = `${viewKey}|${toIsoDate(weekStart)}`
  const wantedWeekKey = useRef(weekKey)
  const [loadedSchedule, setLoadedSchedule] = useState<string | null>(null)
  const [loadedWeek, setLoadedWeek] = useState<string | null>(null)
  const gridLoading =
    viewIds.length > 0
      ? (loadedSchedule !== viewKey && !scheduleLoadError) || loadedWeek !== weekKey
      : caregiversLoading

  async function loadSchedule(ids: string[]) {
    const seq = loadSeq.current
    setScheduleLoadError(null)
    const { data: templateRows, error: templateError } = await supabase
      .from('schedule_templates')
      .select('*')
      .in('caregiver_id', ids)
      .eq('active', true)
      .order('created_at')
    if (seq !== loadSeq.current) return
    if (templateError) {
      setScheduleLoadError(errorMessage(templateError, 'Could not load recurring schedules.'))
      return
    }
    const ts = (templateRows ?? []) as ScheduleTemplate[]
    const grouped: Record<string, ScheduleShift[]> = {}
    if (ts.length > 0) {
      const { data: shiftRows, error: shiftError } = await supabase
        .from('schedule_shifts')
        .select('*')
        .in('schedule_template_id', ts.map((t) => t.id))
      if (seq !== loadSeq.current) return
      if (shiftError) {
        setScheduleLoadError(errorMessage(shiftError, 'Could not load recurring shifts.'))
        return
      }
      for (const shift of (shiftRows ?? []) as ScheduleShift[]) {
        grouped[shift.schedule_template_id] ??= []
        grouped[shift.schedule_template_id].push(shift)
      }
    }
    setTemplates(ts)
    setShifts(grouped)
    setLoadedSchedule(ids.join(','))
  }

  async function loadWeek(ids: string[], ws: Date) {
    const seq = loadSeq.current
    const start = toIsoDate(ws)
    const end = toIsoDate(addDays(ws, 6))
    const [leaveRes, entriesRes, exceptionsRes] = await Promise.all([
      supabase
        .from('leave_requests')
        .select('*')
        .in('caregiver_id', ids)
        .lte('start_date', end)
        .gte('end_date', start)
        .in('status', ['approved', 'requested'])
        // An archived request no longer applies -- it shouldn't still show as
        // blocking the schedule for its day.
        .is('archived_at', null),
      supabase
        .from('time_entries')
        .select('*')
        .in('caregiver_id', ids)
        .is('deleted_at', null)
        .gte('date', start)
        .lte('date', end),
      supabase
        .from('schedule_exceptions')
        .select('*')
        .in('caregiver_id', ids)
        .gte('date', start)
        .lte('date', end)
        .in('exception_type', EXCEPTION_TYPES)
        .neq('status', 'canceled')
        .neq('status', 'rejected'),
    ])
    const key = `${ids.join(',')}|${start}`
    if (seq !== loadSeq.current || key !== wantedWeekKey.current) return
    setLoadedWeek(key)
    setLeaveForWeek((leaveRes.data ?? []) as LeaveRequest[])
    setActualEntriesForWeek((entriesRes.data ?? []) as TimeEntry[])
    setExceptionsForWeek((exceptionsRes.data ?? []) as ScheduleException[])
  }

  const reloadSchedule = () => loadSchedule(viewIds)
  const reloadWeek = () => loadWeek(viewIds, weekStart)

  useEffect(() => {
    loadSeq.current += 1
    if (viewIds.length === 0) return
    loadSchedule(viewIds)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey, scheduleRevision])

  useEffect(() => {
    if (viewIds.length === 0) return
    wantedWeekKey.current = weekKey
    loadWeek(viewIds, weekStart)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey, weekStart, scheduleRevision])

  async function handleDeleteShift(shift: ScheduleShift) {
    if (removingShiftId || !window.confirm('Remove this recurring shift from today onward? Earlier shifts will stay on the calendar.')) return
    setRemovingShiftId(shift.id)
    setRecurringError(null)
    try {
      if (!household || !user) throw new Error('Your household could not be loaded.')
      await changeRecurringShift({ householdId: household.id, userId: user.id }, shift, householdToday)
      setScheduleRevision((current) => current + 1)
    } catch (err) {
      setRecurringError(errorMessage(err, 'Could not remove recurring shift.'))
    } finally {
      setRemovingShiftId(null)
    }
  }

  // Soft-delete via the schema's own 'canceled' status rather than a hard
  // DELETE -- schedule_exceptions has no deleted_at/archived_at column, and
  // every read path already excludes 'canceled' rows (loadExceptions above,
  // and Home.tsx/schedule.ts's calc helpers, which only ever consider
  // status === 'approved'), so this is a pure wire-up of a status value the
  // rest of the app was already built to expect, matching the app's general
  // never-hard-delete posture (correction records over destructive edits,
  // spec 26) the same way time_entries/leave_requests/household_users do.
  async function handleDeleteException(exception: ScheduleException) {
    if (!caregiverId || !household || !user) return
    const { error: cancelError } = await supabase
      .from('schedule_exceptions')
      .update({ status: 'canceled' })
      .eq('id', exception.id)
    if (cancelError) {
      setRecurringError(errorMessage(cancelError, 'Could not remove change.'))
      return
    }
    await logAuditEvent({
      householdId: household.id,
      actorUserId: user.id,
      entityType: 'schedule_exception',
      entityId: exception.id,
      action: 'cancel',
      before: { date: exception.date, exception_type: exception.exception_type, status: exception.status },
    })
    await reloadWeek()
  }

  const weekEnd = addDays(weekStart, 6)
  const weekOccurrences = generateShiftsForRange(templates, shifts, toIsoDate(weekStart), toIsoDate(weekEnd))
  const weekDays = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i))
  const todayStr = toIsoDate(new Date())
  const isCurrentWeek = todayStr >= toIsoDate(weekStart) && todayStr <= toIsoDate(weekEnd)

  const allShifts = templates.flatMap((t) =>
    (shifts[t.id] ?? []).map((s) => ({
      ...s,
      template: t,
      recurrenceType: t.recurrence_type,
      caregiverId: t.caregiver_id,
    }))
  )
  const sortedShifts = allShifts.filter((shift) =>
    (!shift.effective_end_date || shift.effective_end_date >= householdToday)
    && (!shift.template.effective_end_date || shift.template.effective_end_date >= householdToday)
  ).sort((a, b) => (a.day_of_week ?? a.monthly_day ?? 0) - (b.day_of_week ?? b.monthly_day ?? 0))
  const shiftsById: Record<string, ScheduleShift> = Object.fromEntries(allShifts.map((s) => [s.id, s]))

  function caregiverName(id: string): string {
    return caregivers.find((c) => c.id === id)?.name ?? ''
  }

  // Everything one caregiver has going on for one day.
  function caregiverDay(cgId: string, dayStr: string) {
    const occs = weekOccurrences.filter((o) => o.date === dayStr && o.template.caregiver_id === cgId)
    const leave = leaveForWeek.filter(
      (l) => l.caregiver_id === cgId && l.start_date <= dayStr && (l.end_date ?? l.start_date) >= dayStr
    )
    const entries = actualEntriesForWeek.filter((e) => e.caregiver_id === cgId && e.date === dayStr)
    const exceptions = exceptionsForWeek.filter((ex) => ex.caregiver_id === cgId && ex.date === dayStr)
    const removedShiftIds = new Set(
      exceptions
        .filter((ex) => (ex.exception_type === 'removed_shift' || ex.exception_type === 'family_cancellation') && ex.original_schedule_shift_id)
        .map((ex) => ex.original_schedule_shift_id)
    )
    const baseHours = occs.reduce((sum, o) => sum + shiftHours(o.shift), 0)
    return {
      caregiverId: cgId,
      occs,
      leave,
      entries,
      exceptions,
      removedShiftIds,
      scheduledHours: Math.max(baseHours + scheduleExceptionHoursDelta(exceptions, shiftsById), 0),
      actualHours: entries.reduce((sum, e) => sum + (e.paid_hours ?? 0), 0),
      hasAnything: occs.length + leave.length + entries.length + exceptions.length > 0,
    }
  }

  const weekTotals = viewIds.map((id) => {
    const days = weekDays.map((d) => caregiverDay(id, toIsoDate(d)))
    return {
      caregiverId: id,
      scheduled: days.reduce((sum, d) => sum + d.scheduledHours, 0),
      actual: days.reduce((sum, d) => sum + d.actualHours, 0),
    }
  })

  function changeWeek(next: Date) {
    setWeekStart(startOfWeek(next, { weekStartsOn }))
    setSelectedDay(null)
    setShowExceptionForm(false)
  }

  function describeShiftRecurrence(shift: ScheduleShift & { recurrenceType: RecurrenceType }): string {
    switch (shift.recurrenceType) {
      case 'weekly':
        return DAYS[shift.day_of_week ?? 0]
      case 'biweekly':
        return `${DAYS[shift.day_of_week ?? 0]} · biweekly`
      case 'monthly_by_date':
        return `Day ${shift.monthly_day} of month`
      case 'monthly_by_weekday': {
        const ordinal = shift.monthly_week ?? 'first'
        return `${ordinal.charAt(0).toUpperCase()}${ordinal.slice(1)} ${DAYS[shift.day_of_week ?? 0]} of month`
      }
      case 'custom':
      default:
        return `${DAYS[shift.day_of_week ?? 0]} · custom`
    }
  }

  function exceptionLabel(ex: ScheduleException): string {
    const label = EXCEPTION_LABELS[ex.exception_type]
    return ex.start_time && ex.end_time
      ? `${label} ${formatTimeCompact(ex.start_time, timeFormat)}–${formatTimeCompact(ex.end_time, timeFormat)}`
      : label
  }

  const navButton =
    'flex h-11 w-11 items-center justify-center rounded-full text-lg text-gray-500 active:bg-gray-100 dark:text-gray-400 dark:active:bg-gray-800'
  const quickAction =
    'flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-white px-3 py-2.5 text-sm font-medium text-gray-800 ring-1 ring-gray-200 active:bg-gray-100 dark:bg-gray-800 dark:text-gray-100 dark:ring-gray-700 dark:active:bg-gray-700'

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-bold text-gray-900 dark:text-gray-50">Calendar</h1>
        {canEditSchedule && (
          <Button variant="secondary" onClick={() => setShiftFormTarget({ kind: 'new' })}>
            + Recurring shift
          </Button>
        )}
      </div>

      {scheduleLoadError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{scheduleLoadError}</p>}

      {canShowAll ? (
        <CaregiverSelect
          allOption
          allSelected={viewingAll}
          onSelectAll={() => { setShowAll(true); setSelectedDay(null) }}
          onSelect={() => { setShowAll(false); setSelectedDay(null) }}
        />
      ) : (
        isParentOrCoAdmin && <CaregiverSelect />
      )}

      {/* Week navigation */}
      <div className="flex items-center justify-between">
        <button className={navButton} aria-label="Previous week" onClick={() => changeWeek(addDays(weekStart, -7))}>
          ‹
        </button>
        <div className="flex items-center gap-2">
          <p className="text-sm font-semibold text-gray-800 dark:text-gray-200">
            {formatDayRange(toIsoDate(weekStart), toIsoDate(weekEnd))}
          </p>
          {!isCurrentWeek && (
            <button
              className="min-h-11 rounded-full bg-gray-100 px-3.5 text-sm font-medium text-gray-600 active:bg-gray-200 dark:bg-gray-800 dark:text-gray-300"
              onClick={() => changeWeek(new Date())}
            >
              Today
            </button>
          )}
        </div>
        <button className={navButton} aria-label="Next week" onClick={() => changeWeek(addDays(weekStart, 7))}>
          ›
        </button>
      </div>

      {/* Week totals: worked vs scheduled, per caregiver in view */}
      {weekTotals.some((t) => t.scheduled > 0 || t.actual > 0) && (
        <div className="space-y-2 rounded-2xl bg-white px-4 py-3 ring-1 ring-gray-100 dark:bg-gray-800 dark:ring-gray-800">
          {weekTotals.map((t) => (
            <div key={t.caregiverId} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="flex min-w-0 items-center gap-1.5 font-medium text-gray-700 dark:text-gray-300">
                  {viewingAll && <span className={`h-2 w-2 shrink-0 rounded-full ${colorFor(t.caregiverId).dot}`} />}
                  <span className="truncate">{viewingAll ? caregiverName(t.caregiverId) : 'This week'}</span>
                </span>
                <span className="shrink-0 text-gray-500 dark:text-gray-400">
                  <span className="font-semibold text-gray-900 dark:text-gray-100">{formatHours(t.actual)}</span> worked
                  {' of '}
                  {formatHours(t.scheduled)} scheduled
                </span>
              </div>
              {t.scheduled > 0 && (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700">
                  <div
                    className={`h-full rounded-full ${t.actual > t.scheduled ? 'bg-red-500' : colorFor(t.caregiverId).dot}`}
                    style={{ width: `${Math.min((t.actual / t.scheduled) * 100, 100)}%` }}
                  />
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Weekly grid */}
      <Card>
        <div className="-my-1 divide-y divide-gray-100 dark:divide-gray-700">
          {weekDays.map((day) => {
            const dayStr = toIsoDate(day)
            const dayByCaregiver = viewIds.map((id) => caregiverDay(id, dayStr))
            const busy = dayByCaregiver.filter((d) => d.hasAnything)
            const target = caregiverId ? caregiverDay(caregiverId, dayStr) : null
            const dayOccs = target?.occs ?? []
            const isSelected = selectedDay === dayStr
            const isToday = dayStr === todayStr
            const isPast = dayStr < todayStr

            return (
              <div key={dayStr}>
                <button
                  className="flex w-full items-start gap-3 py-3 text-left"
                  aria-expanded={isSelected}
                  onClick={() => {
                    setSelectedDay(isSelected ? null : dayStr)
                    setShowExceptionForm(false)
                    // In the combined view, aim the day's quick actions at the
                    // one caregiver working that day when there's only one.
                    if (!isSelected && viewingAll && busy.length === 1) {
                      setSelectedCaregiverId(busy[0].caregiverId)
                    }
                  }}
                >
                  <div
                    className={`flex w-10 shrink-0 flex-col items-center rounded-lg py-0.5 ${isToday ? 'bg-gray-900 dark:bg-gray-100' : ''}`}
                  >
                    <span className={`text-xs font-medium ${isToday ? 'text-gray-300 dark:text-gray-600' : 'text-gray-500 dark:text-gray-400'}`}>
                      {format(day, 'EEE')}
                    </span>
                    <span
                      className={`text-base font-bold leading-tight ${
                        isToday ? 'text-white dark:text-gray-900' : isPast ? 'text-gray-500 dark:text-gray-400' : 'text-gray-900 dark:text-gray-100'
                      }`}
                    >
                      {format(day, 'd')}
                    </span>
                  </div>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    {gridLoading ? (
                      <div
                        data-loading
                        className="mt-2 h-3.5 w-1/2 rounded bg-gray-100 motion-safe:animate-pulse dark:bg-gray-700"
                      />
                    ) : busy.length === 0 ? (
                      <p className="pt-2 text-sm text-gray-500 dark:text-gray-400">Off</p>
                    ) : (
                      busy.map((d) => (
                        <div key={d.caregiverId} className="flex items-start gap-2">
                          {viewingAll && (
                            <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${colorFor(d.caregiverId).dot}`} aria-hidden />
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="text-sm text-gray-900 dark:text-gray-100">
                              {viewingAll && (
                                <span className="mr-1 font-semibold">{caregiverName(d.caregiverId).split(' ')[0]}</span>
                              )}
                              {d.occs.map((occ, i) => (
                                <span
                                  key={occ.shift.id}
                                  className={d.removedShiftIds.has(occ.shift.id) ? 'text-gray-400 line-through dark:text-gray-600' : ''}
                                >
                                  {i > 0 ? ', ' : ''}
                                  {formatTimeCompact(occ.shift.start_time, timeFormat)}–{formatTimeCompact(occ.shift.end_time, timeFormat)}
                                </span>
                              ))}
                            </p>
                            {(d.leave.length > 0 || d.exceptions.length > 0) && (
                              <div className="mt-1 flex flex-wrap gap-1">
                                {d.leave.map((l) => (
                                  <span
                                    key={l.id}
                                    className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-500/15 dark:text-blue-300"
                                  >
                                    {LEAVE_LABELS[l.leave_type] ?? l.leave_type.replace(/_/g, ' ')}
                                    {l.status === 'requested' ? ' (pending)' : ''}
                                  </span>
                                ))}
                                {d.exceptions.map((ex) => (
                                  <span
                                    key={ex.id}
                                    className="rounded-full bg-purple-50 px-2 py-0.5 text-xs font-medium text-purple-700 dark:bg-purple-500/15 dark:text-purple-300"
                                  >
                                    {exceptionLabel(ex)}
                                  </span>
                                ))}
                              </div>
                            )}
                            {d.actualHours > 0 && (
                              <p className="mt-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                                ✓ Worked
                                {d.entries.length === 1 && (
                                  <span className="ml-1 font-normal">{formatEntryRangeCompact(d.entries[0], timeFormat)}</span>
                                )}
                              </p>
                            )}
                          </div>
                          {(d.scheduledHours > 0 || d.actualHours > 0) && (
                            <span className="shrink-0 text-sm font-semibold text-gray-700 dark:text-gray-300">
                              {d.actualHours > 0 ? (
                                <>
                                  <span
                                    className={
                                      d.actualHours > d.scheduledHours
                                        ? 'text-red-600 dark:text-red-400'
                                        : 'text-emerald-600 dark:text-emerald-400'
                                    }
                                  >
                                    {formatHours(d.actualHours)}
                                  </span>
                                  {d.scheduledHours > 0 && (
                                    <span className="font-normal text-gray-500 dark:text-gray-400"> / {formatHours(d.scheduledHours)}</span>
                                  )}
                                </>
                              ) : (
                                formatHours(d.scheduledHours)
                              )}
                            </span>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                  <span className={`shrink-0 pt-1 text-xs text-gray-300 transition-transform dark:text-gray-600 ${isSelected ? 'rotate-90' : ''}`}>
                    ›
                  </span>
                </button>

                {isSelected && !gridLoading && (busy.length > 0 || isParentOrCoAdmin) && (
                  <div className="mb-3 space-y-3 rounded-xl bg-gray-50 p-3 dark:bg-gray-900">
                    {busy.map((d) => (
                      <div key={d.caregiverId} className="space-y-2">
                        {viewingAll && (
                          <p className="flex items-center gap-1.5 text-xs font-semibold text-gray-700 dark:text-gray-300">
                            <span className={`h-2 w-2 rounded-full ${colorFor(d.caregiverId).dot}`} />
                            {caregiverName(d.caregiverId)}
                          </p>
                        )}
                        {d.occs.map((occ) => (
                          <div key={occ.shift.id} className="flex items-start justify-between gap-2">
                            <div>
                              <p
                                className={
                                  d.removedShiftIds.has(occ.shift.id)
                                    ? 'text-sm font-medium text-gray-400 line-through dark:text-gray-600'
                                    : 'text-sm font-medium text-gray-900 dark:text-gray-100'
                                }
                              >
                                {formatTimeOfDay(occ.shift.start_time, timeFormat)} – {formatTimeOfDay(occ.shift.end_time, timeFormat)}
                              </p>
                              <p className="text-xs text-gray-500 dark:text-gray-400">
                                Recurring · {formatHours(shiftHours(occ.shift))}
                                {occ.shift.break_minutes > 0 ? ` · ${occ.shift.break_minutes}m break` : ''}
                                {d.removedShiftIds.has(occ.shift.id) ? ' · canceled this day' : ''}
                              </p>
                            </div>
                          </div>
                        ))}
                        {d.leave.map((l) => (
                          <div key={l.id} className="flex items-center justify-between gap-2">
                            <div>
                              <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                                {LEAVE_LABELS[l.leave_type] ?? l.leave_type.replace(/_/g, ' ')}
                              </p>
                              {l.hours_requested != null && (
                                <p className="text-xs text-gray-500 dark:text-gray-400">{formatHours(l.hours_requested)}</p>
                              )}
                            </div>
                            <StatusChip status={l.status} />
                          </div>
                        ))}
                        {d.exceptions.map((ex) => (
                          <div key={ex.id} className="flex items-start justify-between gap-2">
                            <div>
                              <p className="text-sm font-medium text-purple-700 dark:text-purple-400">{exceptionLabel(ex)}</p>
                              <p className="text-xs text-gray-500 dark:text-gray-400">
                                {formatHours(exceptionHours(ex, shiftsById))}
                                {ex.affects_pay ? '' : ' · unpaid'}
                                {ex.counts_toward_guaranteed_hours ? ' · counts toward guarantee' : ''}
                              </p>
                              {isNanny ? (
                                ex.nanny_visible_note && (
                                  <p className="text-xs text-gray-500 dark:text-gray-400">{ex.nanny_visible_note}</p>
                                )
                              ) : (
                                <>
                                  {ex.parent_note && <p className="text-xs text-gray-500 dark:text-gray-400">{ex.parent_note}</p>}
                                  {ex.nanny_visible_note && (
                                    <p className="text-xs text-gray-500 dark:text-gray-400">Nanny sees: {ex.nanny_visible_note}</p>
                                  )}
                                </>
                              )}
                            </div>
                            {isParentOrCoAdmin && (
                              <button
                                className="shrink-0 inline-flex min-h-11 items-center px-1 text-sm font-medium text-red-600 dark:text-red-400"
                                onClick={() => handleDeleteException(ex)}
                              >
                                Undo
                              </button>
                            )}
                          </div>
                        ))}
                        {d.entries.map((entry) => {
                          const { start, end } = formatEntryTimeRange(entry, timeFormat)
                          return (
                            <div key={entry.id} className="flex items-center justify-between gap-2">
                              <div>
                                <p className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
                                  Worked {start} – {end}
                                </p>
                                <p className="text-xs text-gray-500 dark:text-gray-400">{formatHours(entry.paid_hours)}</p>
                              </div>
                              <StatusChip status={entry.status} />
                            </div>
                          )
                        })}
                      </div>
                    ))}

                    {isParentOrCoAdmin && (
                      <div className="space-y-2 border-t border-gray-200 pt-3 dark:border-gray-700">
                        {viewingAll && (
                          <div className="flex items-center gap-2">
                            <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400">For</span>
                            <CaregiverSelect compact />
                          </div>
                        )}
                        {showExceptionForm && selectedCaregiver ? (
                          <ChangeDayForm
                            key={`${selectedCaregiver.id}-${dayOccs.map((o) => o.shift.id).join()}`}
                            caregiver={selectedCaregiver}
                            date={dayStr}
                            dayOccs={dayOccs}
                            onClose={() => setShowExceptionForm(false)}
                            onSaved={reloadWeek}
                          />
                        ) : (
                          <div className="grid grid-cols-2 gap-2">
                            <button className={quickAction} onClick={() => navigate(`/time?date=${dayStr}`)}>
                              <Icon name="clock" className="h-4 w-4" /> Log time
                            </button>
                            <button className={quickAction} onClick={() => navigate(`/pto?date=${dayStr}`)}>
                              <Icon name="leave" className="h-4 w-4" /> PTO / leave
                            </button>
                            <button className={quickAction} onClick={() => setShiftFormTarget({ kind: 'day', date: dayStr })}>
                              <Icon name="plus" className="h-4 w-4" /> Add shift
                            </button>
                            <button
                              className={quickAction}
                              onClick={() => setShowExceptionForm(true)}
                            >
                              <Icon name="edit" className="h-4 w-4" /> Change day
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </Card>

      {sortedShifts.length > 0 && (
        <div>
          <button
            className="flex min-h-11 w-full items-center justify-between px-1 py-2 text-sm font-semibold text-gray-700 dark:text-gray-300"
            onClick={() => setShowRecurring((v) => !v)}
            aria-expanded={showRecurring}
          >
            <span>Recurring schedule ({sortedShifts.length})</span>
            <span className={`text-xs text-gray-400 transition-transform ${showRecurring ? 'rotate-90' : ''}`}>›</span>
          </button>
          {showRecurring && (
            <Card>
              <div className="space-y-2">
                {sortedShifts.map((shift) => (
                  <div key={shift.id} className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2">
                      {viewingAll && <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${colorFor(shift.caregiverId).dot}`} />}
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                          {viewingAll ? `${caregiverName(shift.caregiverId).split(' ')[0]} · ` : ''}
                          {describeShiftRecurrence(shift)} · {formatTimeOfDay(shift.start_time, timeFormat)}–{formatTimeOfDay(shift.end_time, timeFormat)}
                        </p>
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {formatHours(shiftHours(shift))} per shift
                          {shift.notes ? ` · ${shift.notes}` : ''}
                        </p>
                        {shift.effective_end_date ? (
                          <p className="text-xs text-gray-500 dark:text-gray-400">Through {formatDay(shift.effective_end_date)}</p>
                        ) : shift.effective_start_date && shift.effective_start_date > householdToday && (
                          <p className="text-xs text-gray-500 dark:text-gray-400">Starts {formatDay(shift.effective_start_date)}</p>
                        )}
                      </div>
                    </div>
                    {canEditSchedule && (
                      <div className="flex shrink-0 items-center gap-3">
                        {!shift.effective_end_date && (
                          <button
                            type="button"
                            className="inline-flex min-h-11 items-center px-1 text-sm font-medium text-gray-700 dark:text-gray-200"
                            disabled={removingShiftId !== null}
                            onClick={() => { setRecurringError(null); setShiftFormTarget({ kind: 'edit', shift, template: shift.template }) }}
                          >
                            Edit
                          </button>
                        )}
                        <button
                          type="button"
                          className="inline-flex min-h-11 items-center px-1 text-sm font-medium text-red-600 dark:text-red-400"
                          disabled={removingShiftId !== null}
                          onClick={() => handleDeleteShift(shift)}
                        >
                          {removingShiftId === shift.id ? 'Removing…' : 'Remove'}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      )}

      {recurringError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{recurringError}</p>}
      {shiftFormTarget && (
        <ShiftForm
          target={shiftFormTarget}
          templates={templates}
          householdToday={householdToday}
          onClose={() => setShiftFormTarget(null)}
          onTemplateCreated={(template) => setTemplates((prev) => [...prev, template])}
          onSaved={async () => {
            await Promise.all([reloadSchedule(), reloadWeek()])
          }}
        />
      )}
    </div>
  )
}
