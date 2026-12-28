import { useState, type FormEvent } from 'react'
import { addDays, format } from 'date-fns'
import { useAuth } from '../../context/AuthContext'
import { useHousehold } from '../../context/HouseholdContext'
import { useSelectedCaregiver } from '../../context/SelectedCaregiverContext'
import { Button, Field, dateInputClass, inputClass, timeInputClass } from '../../components/Card'
import { CaregiverSelect } from '../../components/CaregiverSelect'
import { Modal } from '../../components/Modal'
import { logAuditEvent } from '../../lib/audit'
import { isValidCalendarDate, toIsoDate } from '../../lib/dates'
import { errorMessage } from '../../lib/errors'
import { generateShiftsForRange } from '../../lib/schedule'
import { changeRecurringShift, earliestEditDate } from '../../lib/scheduleActions'
import { supabase } from '../../lib/supabase'
import type { RecurrenceType, ScheduleShift, ScheduleTemplate, ShiftCategory } from '../../lib/types'
import { DAYS } from './constants'

const SHIFT_CATEGORIES: ShiftCategory[] = ['regular', 'holiday', 'special', 'occasional']

type RecurrenceChoice = 'weekly' | 'biweekly' | 'monthly' | 'once' | 'other'

// What opened the form: "+ Recurring shift", a tapped day (starts as a
// one-time shift on that date), or Edit on an existing recurring shift.
export type ShiftFormTarget =
  | { kind: 'new' }
  | { kind: 'day'; date: string }
  | { kind: 'edit'; shift: ScheduleShift; template: ScheduleTemplate }

function initialValues(target: ShiftFormTarget): {
  recurrenceChoice: RecurrenceChoice
  selectedDays: string[]
  weekday: string
  date: string
} {
  const today = toIsoDate(new Date())
  if (target.kind === 'day') {
    // The weekday is pre-picked in case it's switched to recurring.
    const weekday = String(new Date(`${target.date}T00:00:00`).getDay())
    return { recurrenceChoice: 'once', selectedDays: [weekday], weekday, date: target.date }
  }
  if (target.kind === 'edit') {
    const { shift, template } = target
    const type = template.recurrence_type
    return {
      recurrenceChoice: type === 'custom' ? 'other' : type === 'weekly' || type === 'biweekly' ? type : 'monthly',
      selectedDays: shift.day_of_week == null ? [] : [String(shift.day_of_week)],
      weekday: String(shift.day_of_week ?? 1),
      date: today,
    }
  }
  return { recurrenceChoice: 'weekly', selectedDays: ['1'], weekday: '1', date: today }
}

export function ShiftForm({
  target,
  templates,
  householdToday,
  onClose,
  onTemplateCreated,
  onSaved,
}: {
  target: ShiftFormTarget
  templates: ScheduleTemplate[]
  householdToday: string
  onClose: () => void
  onTemplateCreated: (template: ScheduleTemplate) => void
  onSaved: () => Promise<void>
}) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const { caregivers, selectedCaregiverId: caregiverId } = useSelectedCaregiver()
  const editingShift = target.kind === 'edit' ? target : null
  const shift = editingShift?.shift
  const [initial] = useState(() => initialValues(target))
  const [effectiveDate, setEffectiveDate] = useState(() =>
    editingShift ? earliestEditDate(editingShift.shift, editingShift.template, householdToday) : ''
  )
  const [recurrenceChoice, setRecurrenceChoice] = useState<RecurrenceChoice>(initial.recurrenceChoice)
  const [selectedDays, setSelectedDays] = useState<string[]>(initial.selectedDays)
  const [biweeklyAnchorDate, setBiweeklyAnchorDate] = useState(initial.date)
  const [monthlyMode, setMonthlyMode] = useState<'date' | 'weekday'>(editingShift?.template.recurrence_type === 'monthly_by_weekday' ? 'weekday' : 'date')
  const [monthlyDate, setMonthlyDate] = useState(String(shift?.monthly_day ?? 1))
  const [monthlyWeekday, setMonthlyWeekday] = useState(String(shift?.day_of_week ?? 1))
  const [monthlyWeekOrdinal, setMonthlyWeekOrdinal] = useState<
    'first' | 'second' | 'third' | 'fourth' | 'last'
  >(shift?.monthly_week ?? 'first')
  const [onceDate, setOnceDate] = useState(initial.date)
  const [otherDayOfWeek, setOtherDayOfWeek] = useState(initial.weekday)
  const [otherNote, setOtherNote] = useState(shift?.notes ?? '')
  const [startTime, setStartTime] = useState(shift?.start_time.slice(0, 5) ?? '09:00')
  const [endTime, setEndTime] = useState(shift?.end_time.slice(0, 5) ?? '17:00')
  const [breakMinutes, setBreakMinutes] = useState(String(shift?.break_minutes ?? 0))
  const [paidBreak, setPaidBreak] = useState(shift?.paid_break ?? false)
  const [countsTowardGuaranteedHours, setCountsTowardGuaranteedHours] = useState(shift?.counts_toward_guaranteed_hours ?? true)
  const [paidIfFamilyCanceled, setPaidIfFamilyCanceled] = useState(shift?.paid_if_family_canceled ?? true)
  const [shiftCategory, setShiftCategory] = useState<ShiftCategory>(shift?.default_category ?? 'regular')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Live preview of the dates this in-progress add-shift form would generate,
  // shown before saving so a parent can sanity-check the recurrence pattern.
  // Builds throwaway template/shift objects (never persisted) and runs them
  // through the same generateShiftsForRange the rest of the app uses.
  const PREVIEW_WINDOW_DAYS = 90
  const PREVIEW_MAX_SHOWN = 6
  const previewOccurrences = (() => {
    if (recurrenceChoice === 'once') return []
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
    onTemplateCreated(template)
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
        await onSaved()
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
        await onSaved()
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
        await onSaved()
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
        await onSaved()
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
        await onSaved()
      }

      onClose()
    } catch (err) {
      setError(errorMessage(err, 'Could not add shift.'))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleEditShift(e: FormEvent) {
    e.preventDefault()
    if (!editingShift || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      if (!isValidCalendarDate(effectiveDate) || effectiveDate < earliestEditDate(editingShift.shift, editingShift.template, householdToday)) {
        throw new Error('Choose a valid effective date on or after the shift starts.')
      }
      const type = editingShift.template.recurrence_type
      if ((type === 'weekly' || type === 'biweekly') && selectedDays.length === 0) {
        throw new Error('Choose a day of the week.')
      }
      if (!household || !user) throw new Error('Your household could not be loaded.')
      await changeRecurringShift({ householdId: household.id, userId: user.id }, editingShift.shift, effectiveDate, {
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
      await onSaved()
      onClose()
    } catch (err) {
      setError(errorMessage(err, 'Could not update recurring shift.'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal title={editingShift ? 'Edit recurring shift' : 'Add shift'} onClose={() => { if (!submitting) onClose() }}>
      <form onSubmit={editingShift ? handleEditShift : handleAddShift} className="space-y-3">
        {editingShift && (
          <Field label="Apply changes from">
            <input
              type="date"
              className={dateInputClass}
              min={earliestEditDate(editingShift.shift, editingShift.template, householdToday)}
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
                  inputMode="numeric"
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
            inputMode="numeric"
            min="0"
            className={inputClass}
            value={breakMinutes}
            onChange={(e) => setBreakMinutes(e.target.value)}
          />
        </Field>
        {recurrenceChoice !== 'once' && (
          <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
            <input type="checkbox" checked={paidBreak} onChange={(e) => setPaidBreak(e.target.checked)} />
            Break is paid
          </label>
        )}
        {recurrenceChoice !== 'once' && (
          <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
            <input
              type="checkbox"
              checked={countsTowardGuaranteedHours}
              onChange={(e) => setCountsTowardGuaranteedHours(e.target.checked)}
            />
            Counts toward guaranteed hours
          </label>
        )}
        {recurrenceChoice !== 'once' && (
          <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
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
            <p className="font-medium text-gray-600 dark:text-gray-300">Upcoming dates:</p>
            <p className="mt-0.5">
              {previewDates.map((d) => format(new Date(`${d}T00:00:00`), 'MMM d')).join(', ')}
              {previewHasMore ? '…' : ''}
            </p>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex gap-2 pt-1">
          <Button type="button" variant="secondary" className="flex-1" disabled={submitting} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="flex-1" disabled={submitting}>
            {submitting ? 'Saving…' : 'Save shift'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
