import { logAuditEvent } from './audit'
import { supabase } from './supabase'
import type { ScheduleShift, ScheduleTemplate } from './types'

export function earliestEditDate(shift: ScheduleShift, template: ScheduleTemplate, householdToday: string) {
  const start = shift.effective_start_date ?? template.effective_start_date
  return start > householdToday ? start : householdToday
}

/** Ends a recurring shift from `date` on, or swaps it for `replacement` from then on. */
export async function changeRecurringShift(
  ids: { householdId: string; userId: string },
  shift: ScheduleShift,
  date: string,
  replacement?: Record<string, unknown>
) {
  const { error: changeError } = await supabase.rpc('change_recurring_shift', {
    shift_id: shift.id,
    effective_date: date,
    replacement: replacement ?? null,
  })
  if (changeError) throw changeError

  await logAuditEvent({
    householdId: ids.householdId,
    actorUserId: ids.userId,
    entityType: 'schedule_shift',
    entityId: shift.id,
    action: replacement ? 'update' : 'delete',
    before: { ...shift },
    after: { ...replacement, effective_date: date },
  })
}
