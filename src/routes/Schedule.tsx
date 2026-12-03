import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { addDays, format, startOfWeek } from 'date-fns'
import { useAuth } from '../context/AuthContext'
import { useHousehold } from '../context/HouseholdContext'
import { usePreferences } from '../context/PreferencesContext'
import { useSelectedCaregiver } from '../context/SelectedCaregiverContext'
import { supabase } from '../lib/supabase'
import { logAuditEvent } from '../lib/audit'
import { errorMessage } from '../lib/errors'
import { formatDay, formatDayRange, formatHours, isValidCalendarDate, toIsoDate } from '../lib/dates'
import { exceptionHours, generateShiftsForRange, scheduleExceptionHoursDelta, shiftHours } from '../lib/schedule'
import { formatEntryRangeCompact, formatEntryTimeRange, formatTimeCompact, formatTimeOfDay } from '../lib/time'
import { Card, Button, Field, inputClass, dateInputClass, timeInputClass } from '../components/Card'
import { CaregiverSelect } from '../components/CaregiverSelect'
import { Modal } from '../components/Modal'
import { StatusChip } from '../components/StatusChip'
import type {
  ExceptionType,
  LeaveRequest,
  RecurrenceType,
  ScheduleException,
  ScheduleShift,
  ScheduleTemplate,
  ShiftCategory,
  TimeEntry,
} from '../lib/types'

const SHIFT_CATEGORIES: ShiftCategory[] = ['regular', 'holiday', 'special', 'occasional']

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// Leave-type exceptions (pto/sick/unpaid_time_off) are handled entirely
// through leave_requests/leave_ledger (see PTO.tsx) so balances stay in one
// place. These are the exception types this screen manages directly.
const EXCEPTION_TYPES: ExceptionType[] = [
  'added_shift',
  'removed_shift',
  'shortened_shift',
  'extended_shift',
  'family_cancellation',
  'holiday',
  'weather_emergency',
  'other',
]

const EXCEPTION_LABELS: Record<ExceptionType, string> = {
  added_shift: 'Added shift',
  removed_shift: 'Removed shift',
  shortened_shift: 'Shortened shift',
  extended_shift: 'Extended shift',
  family_cancellation: 'Family cancellation',
  pto: 'PTO',
  sick: 'Sick',
  unpaid_time_off: 'Unpaid time off',
  holiday: 'Holiday',
  weather_emergency: 'Weather/emergency',
  other: 'Other',
}

const LEAVE_LABELS: Record<string, string> = {
  pto: 'PTO',
  sick: 'Sick',
  unpaid_time_off: 'Unpaid time off',
  other_paid: 'Other paid leave',
}

// Exceptions that reference an existing occurrence (to shorten/extend/remove
// it) vs. ones that stand alone.
const EXCEPTION_TYPES_WITH_ORIGINAL_SHIFT: ExceptionType[] = [
  'removed_shift',
  'shortened_shift',
  'extended_shift',
  'family_cancellation',
]
const EXCEPTION_TYPES_WITH_TIME_RANGE: ExceptionType[] = ['added_shift', 'shortened_shift', 'extended_shift']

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
  const { caregivers, hasCustomOrder, selectedCaregiverId: caregiverId, setSelectedCaregiverId, colorFor } = useSelectedCaregiver()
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
  const [showAddShiftModal, setShowAddShiftModal] = useState(false)
  const [editingShift, setEditingShift] = useState<{ shift: ScheduleShift; template: ScheduleTemplate } | null>(null)
  const [effectiveDate, setEffectiveDate] = useState('')
  const [removingShiftId, setRemovingShiftId] = useState<string | null>(null)
  const [recurringError, setRecurringError] = useState<string | null>(null)
  const [scheduleLoadError, setScheduleLoadError] = useState<string | null>(null)
  const [showRecurring, setShowRecurring] = useState(false)
  const [recurrenceChoice, setRecurrenceChoice] = useState<'weekly' | 'biweekly' | 'monthly' | 'once' | 'other'>('weekly')
  const [selectedDays, setSelectedDays] = useState<string[]>(['1'])
  const [biweeklyAnchorDate, setBiweeklyAnchorDate] = useState(() => toIsoDate(new Date()))
  const [monthlyMode, setMonthlyMode] = useState<'date' | 'weekday'>('date')
  const [monthlyDate, setMonthlyDate] = useState('1')
  const [monthlyWeekday, setMonthlyWeekday] = useState('1')
  const [monthlyWeekOrdinal, setMonthlyWeekOrdinal] = useState<
    'first' | 'second' | 'third' | 'fourth' | 'last'
  >('first')
  const [onceDate, setOnceDate] = useState(() => toIsoDate(new Date()))
  const [otherDayOfWeek, setOtherDayOfWeek] = useState('1')
  const [otherNote, setOtherNote] = useState('')
  const [startTime, setStartTime] = useState('09:00')
  const [endTime, setEndTime] = useState('17:00')
  const [breakMinutes, setBreakMinutes] = useState('0')
  const [paidBreak, setPaidBreak] = useState(false)
  const [countsTowardGuaranteedHours, setCountsTowardGuaranteedHours] = useState(true)
  const [paidIfFamilyCanceled, setPaidIfFamilyCanceled] = useState(true)
  const [shiftCategory, setShiftCategory] = useState<ShiftCategory>('regular')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Add-exception form state (parent/co-admin only)
  const [showExceptionForm, setShowExceptionForm] = useState(false)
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


  // Which caregivers the week grid is showing: just the selected one, or --
  // in the combined view -- every active caregiver at once so a parent can
  // see who's covering which day without clicking through each nanny.
  const activeCaregiverIds = caregivers.filter((c) => c.employment_status === 'active').map((c) => c.id)
  const canShowAll = isParentOrCoAdmin && activeCaregiverIds.length > 1
  const viewingAll = canShowAll && showAll
  const viewIds: string[] = viewingAll ? activeCaregiverIds : caregiverId ? [caregiverId] : []
  const viewKey = viewIds.join(',')
  const loadSeq = useRef(0)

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
    if (seq !== loadSeq.current) return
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
    loadWeek(viewIds, weekStart)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey, weekStart, scheduleRevision])

  // Live preview of the dates this in-progress add-shift form would generate,
  // shown before saving so a parent can sanity-check the recurrence pattern.
  // Builds throwaway template/shift objects (never persisted) and runs them
  // through the same generateShiftsForRange the rest of the app uses.
  const PREVIEW_WINDOW_DAYS = 90
  const PREVIEW_MAX_SHOWN = 6
  const previewOccurrences = (() => {
    if (!showAddShiftModal || recurrenceChoice === 'once') return []
    const todayIso = editingShift ? effectiveDate : toIsoDate(new Date())
    const recurrenceType: RecurrenceType =
      recurrenceChoice === 'monthly'
        ? monthlyMode === 'date'
          ? 'monthly_by_date'
          : 'monthly_by_weekday'
        : recurrenceChoice === 'other'
          ? 'custom'
          : recurrenceChoice
    const effectiveStartDate = editingShift?.template.effective_start_date
      ?? (recurrenceChoice === 'biweekly' ? biweeklyAnchorDate : todayIso)
    if (!isValidCalendarDate(effectiveStartDate) || !isValidCalendarDate(todayIso)) return []
    const draftTemplate: ScheduleTemplate = {
      id: 'preview-template',
      caregiver_id: caregiverId ?? '',
      name: 'Preview',
      recurrence_type: recurrenceType,
      recurrence_rule: {},
      effective_start_date: effectiveStartDate,
      effective_end_date: editingShift?.template.effective_end_date ?? null,
      active: true,
      notes: null,
      created_by: null,
      created_at: '',
      updated_at: '',
    }
    const days = recurrenceChoice === 'weekly' || recurrenceChoice === 'biweekly' ? selectedDays : [otherDayOfWeek]
    const draftShifts: ScheduleShift[] = (recurrenceChoice === 'monthly' ? [null] : days).map((day, i) => ({
      id: `preview-shift-${i}`,
      schedule_template_id: 'preview-template',
      day_of_week: recurrenceChoice === 'monthly' ? (monthlyMode === 'weekday' ? Number(monthlyWeekday) : null) : Number(day),
      monthly_day: recurrenceChoice === 'monthly' && monthlyMode === 'date' ? Number(monthlyDate) : null,
      monthly_week: recurrenceChoice === 'monthly' && monthlyMode === 'weekday' ? monthlyWeekOrdinal : null,
      start_time: startTime,
      end_time: endTime,
      break_minutes: Number(breakMinutes) || 0,
      paid_break: paidBreak,
      counts_toward_guaranteed_hours: countsTowardGuaranteedHours,
      paid_if_family_canceled: paidIfFamilyCanceled,
      default_category: shiftCategory,
      notes: null,
      created_at: '',
      updated_at: '',
    }))
    const rangeStart = effectiveStartDate > todayIso ? effectiveStartDate : todayIso
    const rangeEnd = toIsoDate(addDays(new Date(`${rangeStart}T00:00:00`), PREVIEW_WINDOW_DAYS))
    return generateShiftsForRange([draftTemplate], { 'preview-template': draftShifts }, rangeStart, rangeEnd)
  })()
  const previewDates = Array.from(new Set(previewOccurrences.map((o) => o.date))).slice(0, PREVIEW_MAX_SHOWN)
  const previewHasMore = new Set(previewOccurrences.map((o) => o.date)).size > PREVIEW_MAX_SHOWN

  function resetShiftForm() {
    setEditingShift(null)
    setRecurrenceChoice('weekly')
    setSelectedDays(['1'])
    setBiweeklyAnchorDate(toIsoDate(new Date()))
    setMonthlyMode('date')
    setMonthlyDate('1')
    setMonthlyWeekday('1')
    setMonthlyWeekOrdinal('first')
    setOnceDate(toIsoDate(new Date()))
    setOtherDayOfWeek('1')
    setOtherNote('')
    setStartTime('09:00')
    setEndTime('17:00')
    setBreakMinutes('0')
    setPaidBreak(false)
    setCountsTowardGuaranteedHours(true)
    setPaidIfFamilyCanceled(true)
    setShiftCategory('regular')
    setError(null)
  }

  async function findOrCreateTemplate(
    recurrenceType: RecurrenceType,
    name: string,
    effectiveStartDate?: string
  ): Promise<ScheduleTemplate> {
    const existing = templates.find((t) => t.caregiver_id === caregiverId && t.recurrence_type === recurrenceType)
    if (existing) return existing
    const { data: newTemplate, error: templateError } = await supabase
      .from('schedule_templates')
      .insert({
        caregiver_id: caregiverId,
        name,
        recurrence_type: recurrenceType,
        recurrence_rule: {},
        effective_start_date: effectiveStartDate ?? toIsoDate(new Date()),
        created_by: user?.id ?? null,
      })
      .select()
      .single()
    if (templateError) throw templateError
    const template = newTemplate as ScheduleTemplate
    setTemplates((prev) => [...prev, template])
    return template
  }

  async function handleAddShift(e: FormEvent) {
    e.preventDefault()
    if (!caregiverId || !household) return
    setSubmitting(true)
    setError(null)
    try {
      if (recurrenceChoice === 'once') {
        if (!user) throw new Error('Not signed in.')
        const { error: insertError, data: inserted } = await supabase
          .from('schedule_exceptions')
          .insert({
            caregiver_id: caregiverId,
            date: onceDate,
            exception_type: 'added_shift',
            start_time: startTime,
            end_time: endTime,
            status: 'approved',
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
          after: { date: onceDate, exception_type: 'added_shift', startTime, endTime },
        })
        await reloadWeek()
      } else if (recurrenceChoice === 'weekly') {
        if (selectedDays.length === 0) throw new Error('Choose at least one day of the week.')
        const template = await findOrCreateTemplate('weekly', 'Weekly schedule')
        for (const day of selectedDays) {
          const { error: shiftError } = await supabase.from('schedule_shifts').insert({
            schedule_template_id: template.id,
            day_of_week: Number(day),
            start_time: startTime,
            end_time: endTime,
            break_minutes: Number(breakMinutes) || 0,
            paid_break: paidBreak,
            counts_toward_guaranteed_hours: countsTowardGuaranteedHours,
            paid_if_family_canceled: paidIfFamilyCanceled,
            default_category: shiftCategory,
            notes: otherNote || null,
          })
          if (shiftError) throw shiftError
        }
        await logAuditEvent({
          householdId: household.id,
          actorUserId: user?.id ?? '',
          entityType: 'schedule_shift',
          entityId: template.id,
          action: 'create',
          after: { days: selectedDays, startTime, endTime },
        })
        await reloadSchedule()
      } else if (recurrenceChoice === 'biweekly') {
        if (selectedDays.length === 0) throw new Error('Choose at least one day of the week.')
        const template = await findOrCreateTemplate('biweekly', 'Biweekly schedule', biweeklyAnchorDate)
        for (const day of selectedDays) {
          const { error: shiftError } = await supabase.from('schedule_shifts').insert({
            schedule_template_id: template.id,
            day_of_week: Number(day),
            start_time: startTime,
            end_time: endTime,
            break_minutes: Number(breakMinutes) || 0,
            paid_break: paidBreak,
            counts_toward_guaranteed_hours: countsTowardGuaranteedHours,
            paid_if_family_canceled: paidIfFamilyCanceled,
            default_category: shiftCategory,
            notes: otherNote || null,
          })
          if (shiftError) throw shiftError
        }
        await logAuditEvent({
          householdId: household.id,
          actorUserId: user?.id ?? '',
          entityType: 'schedule_shift',
          entityId: template.id,
          action: 'create',
          after: { days: selectedDays, startTime, endTime, biweeklyAnchorDate },
        })
        await reloadSchedule()
      } else if (recurrenceChoice === 'monthly') {
        const recurrenceType: RecurrenceType = monthlyMode === 'date' ? 'monthly_by_date' : 'monthly_by_weekday'
        const template = await findOrCreateTemplate(recurrenceType, 'Monthly schedule')
        const { error: shiftError } = await supabase.from('schedule_shifts').insert({
          schedule_template_id: template.id,
          day_of_week: monthlyMode === 'weekday' ? Number(monthlyWeekday) : null,
          monthly_day: monthlyMode === 'date' ? Number(monthlyDate) : null,
          monthly_week: monthlyMode === 'weekday' ? monthlyWeekOrdinal : null,
          start_time: startTime,
          end_time: endTime,
          break_minutes: Number(breakMinutes) || 0,
          paid_break: paidBreak,
          counts_toward_guaranteed_hours: countsTowardGuaranteedHours,
          paid_if_family_canceled: paidIfFamilyCanceled,
          default_category: shiftCategory,
          notes: otherNote || null,
        })
        if (shiftError) throw shiftError
        await logAuditEvent({
          householdId: household.id,
          actorUserId: user?.id ?? '',
          entityType: 'schedule_shift',
          entityId: template.id,
          action: 'create',
          after: { recurrenceType, monthlyDate, monthlyWeekday, monthlyWeekOrdinal, startTime, endTime },
        })
        await reloadSchedule()
      } else {
        const template = await findOrCreateTemplate('custom', 'Custom schedule')
        const { error: shiftError } = await supabase.from('schedule_shifts').insert({
          schedule_template_id: template.id,
          day_of_week: Number(otherDayOfWeek),
          start_time: startTime,
          end_time: endTime,
          break_minutes: Number(breakMinutes) || 0,
          paid_break: paidBreak,
          counts_toward_guaranteed_hours: countsTowardGuaranteedHours,
          notes: otherNote || null,
          paid_if_family_canceled: paidIfFamilyCanceled,
          default_category: shiftCategory,
        })
        if (shiftError) throw shiftError
        await logAuditEvent({
          householdId: household.id,
          actorUserId: user?.id ?? '',
          entityType: 'schedule_shift',
          entityId: template.id,
          action: 'create',
          after: { day_of_week: otherDayOfWeek, startTime, endTime, notes: otherNote },
        })
        await reloadSchedule()
      }

      setShowAddShiftModal(false)
      resetShiftForm()
    } catch (err) {
      setError(errorMessage(err, 'Could not add shift.'))
    } finally {
      setSubmitting(false)
    }
  }

  function openShiftEditor(shift: ScheduleShift, template: ScheduleTemplate) {
    resetShiftForm()
    setRecurringError(null)
    setEditingShift({ shift, template })
    const type = template.recurrence_type
    setRecurrenceChoice(type === 'custom' ? 'other' : type === 'weekly' || type === 'biweekly' ? type : 'monthly')
    setSelectedDays(shift.day_of_week == null ? [] : [String(shift.day_of_week)])
    setMonthlyMode(type === 'monthly_by_weekday' ? 'weekday' : 'date')
    setMonthlyDate(String(shift.monthly_day ?? 1))
    setMonthlyWeekday(String(shift.day_of_week ?? 1))
    setMonthlyWeekOrdinal(shift.monthly_week ?? 'first')
    setOtherDayOfWeek(String(shift.day_of_week ?? 1))
    setOtherNote(shift.notes ?? '')
    setStartTime(shift.start_time.slice(0, 5))
    setEndTime(shift.end_time.slice(0, 5))
    setBreakMinutes(String(shift.break_minutes))
    setPaidBreak(shift.paid_break)
    setCountsTowardGuaranteedHours(shift.counts_toward_guaranteed_hours)
    setPaidIfFamilyCanceled(shift.paid_if_family_canceled)
    setShiftCategory(shift.default_category)
    setEffectiveDate(earliestEditDate(shift, template))
    setShowAddShiftModal(true)
  }

  function earliestEditDate(shift: ScheduleShift, template: ScheduleTemplate) {
    const start = shift.effective_start_date ?? template.effective_start_date
    return start > householdToday ? start : householdToday
  }

  async function changeRecurringShift(shift: ScheduleShift, date: string, replacement?: Record<string, unknown>) {
    if (!household || !user) throw new Error('Your household could not be loaded.')
    const { error: changeError } = await supabase.rpc('change_recurring_shift', {
      shift_id: shift.id,
      effective_date: date,
      replacement: replacement ?? null,
    })
    if (changeError) throw changeError

    setScheduleRevision((current) => current + 1)
    await logAuditEvent({
      householdId: household.id,
      actorUserId: user.id,
      entityType: 'schedule_shift',
      entityId: shift.id,
      action: replacement ? 'update' : 'delete',
      before: { ...shift },
      after: { ...replacement, effective_date: date },
    })
  }

  async function handleEditShift(e: FormEvent) {
    e.preventDefault()
    if (!editingShift || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      if (!isValidCalendarDate(effectiveDate) || effectiveDate < earliestEditDate(editingShift.shift, editingShift.template)) {
        throw new Error('Choose a valid effective date on or after the shift starts.')
      }
      const type = editingShift.template.recurrence_type
      if ((type === 'weekly' || type === 'biweekly') && selectedDays.length === 0) {
        throw new Error('Choose a day of the week.')
      }
      await changeRecurringShift(editingShift.shift, effectiveDate, {
        day_of_week: type === 'monthly_by_date' ? null : Number(type === 'monthly_by_weekday'
          ? monthlyWeekday : type === 'custom' ? otherDayOfWeek : selectedDays[0]),
        monthly_day: type === 'monthly_by_date' ? Number(monthlyDate) : null,
        monthly_week: type === 'monthly_by_weekday' ? monthlyWeekOrdinal : null,
        start_time: startTime,
        end_time: endTime,
        break_minutes: Number(breakMinutes) || 0,
        paid_break: paidBreak,
        counts_toward_guaranteed_hours: countsTowardGuaranteedHours,
        paid_if_family_canceled: paidIfFamilyCanceled,
        default_category: shiftCategory,
        notes: otherNote || null,
      })
      setShowAddShiftModal(false)
      resetShiftForm()
    } catch (err) {
      setError(errorMessage(err, 'Could not update recurring shift.'))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleDeleteShift(shift: ScheduleShift) {
    if (removingShiftId || !window.confirm('Remove this recurring shift from today onward? Earlier shifts will stay on the calendar.')) return
    setRemovingShiftId(shift.id)
    setRecurringError(null)
    try {
      await changeRecurringShift(shift, householdToday)
    } catch (err) {
      setRecurringError(errorMessage(err, 'Could not remove recurring shift.'))
    } finally {
      setRemovingShiftId(null)
    }
  }

  function resetExceptionForm() {
    setExceptionType('added_shift')
    setExceptionOriginalShiftId('')
    setExceptionStart('09:00')
    setExceptionEnd('17:00')
    setExceptionHoursOverride('')
    setExceptionAffectsPay(true)
    setExceptionCountsTowardGuaranteed(false)
    setExceptionParentNote('')
    setExceptionNannyNote('')
    setExceptionError(null)
  }

  async function handleAddException(e: FormEvent, forDay: string) {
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
          date: forDay,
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
        after: { date: forDay, exception_type: exceptionType },
      })

      setShowExceptionForm(false)
      resetExceptionForm()
      await reloadWeek()
    } catch (err) {
      setExceptionError(errorMessage(err, 'Could not save exception.'))
    } finally {
      setExceptionSubmitting(false)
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
      setError(errorMessage(cancelError, 'Could not remove exception.'))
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
        .filter((ex) => ex.exception_type === 'removed_shift' && ex.original_schedule_shift_id)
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

  // "Add shift" from a tapped day: defaults to a one-time shift on that date,
  // with the weekday pre-picked if the parent switches it to recurring.
  function openAddShiftFor(dayStr: string) {
    resetShiftForm()
    const weekday = String(new Date(`${dayStr}T00:00:00`).getDay())
    setRecurrenceChoice('once')
    setOnceDate(dayStr)
    setSelectedDays([weekday])
    setOtherDayOfWeek(weekday)
    setBiweeklyAnchorDate(dayStr)
    setShowAddShiftModal(true)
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
    'flex h-9 w-9 items-center justify-center rounded-full text-lg text-gray-500 active:bg-gray-100 dark:text-gray-400 dark:active:bg-gray-800'
  const quickAction =
    'flex items-center justify-center gap-1.5 rounded-xl bg-white px-3 py-2.5 text-sm font-medium text-gray-800 ring-1 ring-gray-200 active:bg-gray-100 dark:bg-gray-800 dark:text-gray-100 dark:ring-gray-700 dark:active:bg-gray-700'

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-bold text-gray-900 dark:text-gray-50">Calendar</h1>
        {canEditSchedule && (
          <Button variant="secondary" onClick={() => { resetShiftForm(); setShowAddShiftModal(true) }}>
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
              className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-600 active:bg-gray-200 dark:bg-gray-800 dark:text-gray-300"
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
                    resetExceptionForm()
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
                        isToday ? 'text-white dark:text-gray-900' : isPast ? 'text-gray-400 dark:text-gray-500' : 'text-gray-900 dark:text-gray-100'
                      }`}
                    >
                      {format(day, 'd')}
                    </span>
                  </div>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    {busy.length === 0 ? (
                      <p className="pt-2 text-sm text-gray-400 dark:text-gray-500">Off</p>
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
                                    <span className="font-normal text-gray-400 dark:text-gray-500"> / {formatHours(d.scheduledHours)}</span>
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

                {isSelected && (busy.length > 0 || isParentOrCoAdmin) && (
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
                                {d.removedShiftIds.has(occ.shift.id) ? ' · removed this day' : ''}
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
                                  <p className="text-xs text-gray-400 dark:text-gray-500">{ex.nanny_visible_note}</p>
                                )
                              ) : (
                                <>
                                  {ex.parent_note && <p className="text-xs text-gray-400 dark:text-gray-500">{ex.parent_note}</p>}
                                  {ex.nanny_visible_note && (
                                    <p className="text-xs text-gray-400 dark:text-gray-500">Nanny sees: {ex.nanny_visible_note}</p>
                                  )}
                                </>
                              )}
                            </div>
                            {isParentOrCoAdmin && (
                              <button
                                className="shrink-0 text-xs text-red-600 underline dark:text-red-400"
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
                        {showExceptionForm ? (
                          <form onSubmit={(e) => handleAddException(e, dayStr)} className="space-y-2">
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
                              setExceptionAffectsPay(shiftId ? shiftsById[shiftId].paid_if_family_canceled : true)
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
                        onClick={() => { setShowExceptionForm(false); resetExceptionForm() }}
                      >
                        Cancel
                      </Button>
                      <Button type="submit" className="flex-1" disabled={exceptionSubmitting}>
                        {exceptionSubmitting ? 'Saving…' : 'Save exception'}
                      </Button>
                    </div>
                  </form>
                        ) : (
                          <div className="grid grid-cols-2 gap-2">
                            <button className={quickAction} onClick={() => navigate(`/time?date=${dayStr}`)}>
                              <span aria-hidden>⏱️</span> Log time
                            </button>
                            <button className={quickAction} onClick={() => navigate(`/pto?date=${dayStr}`)}>
                              <span aria-hidden>🌴</span> PTO / leave
                            </button>
                            <button className={quickAction} onClick={() => openAddShiftFor(dayStr)}>
                              <span aria-hidden>＋</span> Add shift
                            </button>
                            <button
                              className={quickAction}
                              onClick={() => { resetExceptionForm(); setShowExceptionForm(true) }}
                            >
                              <span aria-hidden>✎</span> Change day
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
            className="flex w-full items-center justify-between px-1 py-2 text-sm font-semibold text-gray-700 dark:text-gray-300"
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
                            className="text-xs text-gray-700 underline dark:text-gray-200"
                            disabled={removingShiftId !== null}
                            onClick={() => openShiftEditor(shift, shift.template)}
                          >
                            Edit
                          </button>
                        )}
                        <button
                          type="button"
                          className="text-xs text-red-600 underline dark:text-red-400"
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

      {showAddShiftModal && (
        <Modal title={editingShift ? 'Edit recurring shift' : 'Add shift'} onClose={() => {
          if (!submitting) setShowAddShiftModal(false)
        }}>
          <form onSubmit={editingShift ? handleEditShift : handleAddShift} className="space-y-3">
            {editingShift && (
              <Field label="Apply changes from">
                <input
                  type="date"
                  className={dateInputClass}
                  min={earliestEditDate(editingShift.shift, editingShift.template)}
                  max={editingShift.template.effective_end_date ?? undefined}
                  value={effectiveDate}
                  onChange={(e) => setEffectiveDate(e.target.value)}
                  required
                />
              </Field>
            )}
            {!editingShift && caregivers.length > 1 && (
              <Field label="For">
                <CaregiverSelect compact />
              </Field>
            )}
            <Field label="Repeats">
              <select
                className={inputClass}
                value={recurrenceChoice}
                disabled={editingShift !== null}
                onChange={(e) => setRecurrenceChoice(e.target.value as typeof recurrenceChoice)}
              >
                <option value="weekly">Weekly (choose day or days)</option>
                <option value="biweekly">Every other week (choose day or days)</option>
                <option value="monthly">Monthly</option>
                <option value="once">One time (doesn't repeat)</option>
                <option value="other">Other / custom</option>
              </select>
            </Field>

            {(recurrenceChoice === 'weekly' || recurrenceChoice === 'biweekly') && (
              <Field label="Days of week">
                <div className="flex flex-wrap gap-2">
                  {DAYS.map((d, i) => {
                    const val = String(i)
                    const checked = selectedDays.includes(val)
                    return (
                      <button
                        key={d}
                        type="button"
                        aria-label={d}
                        aria-pressed={checked}
                        onClick={() =>
                          setSelectedDays((prev) => {
                            if (editingShift) return [val]
                            return checked ? prev.filter((x) => x !== val) : [...prev, val].sort()
                          })
                        }
                        className={`flex h-10 w-10 items-center justify-center rounded-full text-xs font-semibold transition-colors ${
                          checked
                            ? 'bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900'
                            : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
                        }`}
                      >
                        {d[0]}
                      </button>
                    )
                  })}
                </div>
              </Field>
            )}

            {!editingShift && recurrenceChoice === 'biweekly' && (
              <Field label="First on-week starts">
                <input
                  type="date"
                  className={dateInputClass}
                  value={biweeklyAnchorDate}
                  onChange={(e) => setBiweeklyAnchorDate(e.target.value)}
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  The week containing this date is a scheduled week; the following week is off, alternating from there.
                </p>
              </Field>
            )}

            {recurrenceChoice === 'monthly' && (
              <>
                <Field label="Monthly pattern">
                  <select
                    className={inputClass}
                    value={monthlyMode}
                    disabled={editingShift !== null}
                    onChange={(e) => setMonthlyMode(e.target.value as 'date' | 'weekday')}
                  >
                    <option value="date">On a specific day of the month</option>
                    <option value="weekday">On a specific weekday (e.g. 2nd Tuesday)</option>
                  </select>
                </Field>
                {monthlyMode === 'date' ? (
                  <Field label="Day of month">
                    <input
                      type="number"
                      min="1"
                      max="31"
                      className={inputClass}
                      value={monthlyDate}
                      onChange={(e) => setMonthlyDate(e.target.value)}
                    />
                  </Field>
                ) : (
                  <div className="space-y-3">
                    <Field label="Week">
                      <select
                        className={inputClass}
                        value={monthlyWeekOrdinal}
                        onChange={(e) => setMonthlyWeekOrdinal(e.target.value as typeof monthlyWeekOrdinal)}
                      >
                        <option value="first">First</option>
                        <option value="second">Second</option>
                        <option value="third">Third</option>
                        <option value="fourth">Fourth</option>
                        <option value="last">Last</option>
                      </select>
                    </Field>
                    <Field label="Day">
                      <select className={inputClass} value={monthlyWeekday} onChange={(e) => setMonthlyWeekday(e.target.value)}>
                        {DAYS.map((d, i) => (
                          <option key={d} value={i}>
                            {d}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </div>
                )}
              </>
            )}

            {recurrenceChoice === 'once' && (
              <Field label="Date">
                <input type="date" className={dateInputClass} value={onceDate} onChange={(e) => setOnceDate(e.target.value)} />
              </Field>
            )}

            {recurrenceChoice === 'other' && (
              <>
                <Field label="Day of week">
                  <select className={inputClass} value={otherDayOfWeek} onChange={(e) => setOtherDayOfWeek(e.target.value)}>
                    {DAYS.map((d, i) => (
                      <option key={d} value={i}>
                        {d}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Note (optional)">
                  <input
                    className={inputClass}
                    value={otherNote}
                    onChange={(e) => setOtherNote(e.target.value)}
                    placeholder="e.g. every other Friday"
                  />
                </Field>
              </>
            )}

            <Field label="Start time">
              <input type="time" className={timeInputClass} required value={startTime} onChange={(e) => setStartTime(e.target.value)} />
            </Field>
            <Field label="End time">
              <input type="time" className={timeInputClass} required value={endTime} onChange={(e) => setEndTime(e.target.value)} />
            </Field>
            <Field label="Break (minutes)">
              <input
                type="number"
                min="0"
                className={inputClass}
                value={breakMinutes}
                onChange={(e) => setBreakMinutes(e.target.value)}
              />
            </Field>
            {recurrenceChoice !== 'once' && (
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input type="checkbox" checked={paidBreak} onChange={(e) => setPaidBreak(e.target.checked)} />
                Break is paid
              </label>
            )}
            {recurrenceChoice !== 'once' && (
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={countsTowardGuaranteedHours}
                  onChange={(e) => setCountsTowardGuaranteedHours(e.target.checked)}
                />
                Counts toward guaranteed hours
              </label>
            )}
            {recurrenceChoice !== 'once' && (
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={paidIfFamilyCanceled}
                  onChange={(e) => setPaidIfFamilyCanceled(e.target.checked)}
                />
                Paid if family cancels this shift
              </label>
            )}
            {recurrenceChoice !== 'once' && (
              <Field label="Category">
                <select className={inputClass} value={shiftCategory} onChange={(e) => setShiftCategory(e.target.value as ShiftCategory)}>
                  {SHIFT_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c.charAt(0).toUpperCase() + c.slice(1)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {recurrenceChoice !== 'once' && recurrenceChoice !== 'other' && (
              <Field label="Note (optional)">
                <input className={inputClass} value={otherNote} onChange={(e) => setOtherNote(e.target.value)} />
              </Field>
            )}
            {previewDates.length > 0 && (
              <div className="rounded-lg bg-gray-50 p-2 text-xs text-gray-500 dark:bg-gray-900 dark:text-gray-400">
                <p className="font-medium text-gray-600 dark:text-gray-300">Upcoming dates this will generate:</p>
                <p className="mt-0.5">
                  {previewDates.map((d) => format(new Date(`${d}T00:00:00`), 'MMM d')).join(', ')}
                  {previewHasMore ? '…' : ''}
                </p>
              </div>
            )}
            {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
            <div className="flex gap-2 pt-1">
              <Button type="button" variant="secondary" className="flex-1" disabled={submitting} onClick={() => setShowAddShiftModal(false)}>
                Cancel
              </Button>
              <Button type="submit" className="flex-1" disabled={submitting}>
                {submitting ? 'Saving…' : 'Save shift'}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}
