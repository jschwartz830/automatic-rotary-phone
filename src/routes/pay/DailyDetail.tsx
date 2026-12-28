import { useState } from 'react'
import { format, parseISO } from 'date-fns'
import { StatusChip } from '../../components/StatusChip'
import { errorMessage } from '../../lib/errors'
import { buildTimesheetDailyBreakdown, type DailyBreakdown } from '../../lib/payExport'
import { loadScheduleContext } from '../../lib/payTotals'
import { supabase } from '../../lib/supabase'
import type { LeaveRequest, TimeEntry, Timesheet } from '../../lib/types'

// Presentational only -- entryTimeRanges already carries the exact strings
// buildDailyPayExportRows's CSV rows use ("HH:MM–HH:MM" for a manual entry,
// full ISO timestamps for a clocked one); this just makes either readable
// inline instead of duplicating any hour computation.
function formatEntryTimeRange(range: string): string {
  const [startRaw, endRaw] = range.split('–')
  const formatOne = (raw: string | undefined) => {
    if (!raw) return '?'
    if (raw.includes('T')) {
      const d = new Date(raw)
      return Number.isNaN(d.getTime()) ? raw : format(d, 'h:mm a')
    }
    const [h, m] = raw.split(':')
    const hour = Number(h)
    if (Number.isNaN(hour)) return raw
    const period = hour >= 12 ? 'PM' : 'AM'
    const hour12 = hour % 12 === 0 ? 12 : hour % 12
    return `${hour12}:${(m ?? '00').padStart(2, '0')} ${period}`
  }
  return `${formatOne(startRaw)}–${formatOne(endRaw)}`
}

// Spec 13.5's per-day timesheet breakdown (QUESTIONS_AND_CLARIFICATIONS.md
// item 36) -- one card per calendar day in the period, nested as a
// collapsible "Daily detail" disclosure below HoursBreakdown in the
// timesheet detail Modal. Card list instead of a literal 10-column table,
// same mobile-first pattern the rest of this codebase uses (no <table>
// anywhere in src) rather than a table that would need horizontal scroll.
function DailyDetailDay({ day }: { day: DailyBreakdown }) {
  const leaveItems = (
    [
      ['PTO', day.ptoHours],
      ['Sick', day.sickHours],
      ['Holiday', day.holidayHours],
      ['Unpaid', day.unpaidHours],
      ['Other paid', day.otherPaidHours],
    ] as const
  ).filter(([, hours]) => hours > 0)
  const notes = [...day.entryNotes, day.leaveNotes].filter(Boolean).join('; ')

  return (
    <div className="rounded-lg border border-gray-100 p-2.5 dark:border-gray-700">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-semibold text-gray-900 dark:text-gray-100">{format(parseISO(day.date), 'EEE, MMM d')}</p>
        <div className="flex flex-wrap justify-end gap-1">
          {day.entryStatuses.length > 0 ? (
            day.entryStatuses.map((s) => <StatusChip key={s} status={s} />)
          ) : (
            <span className="text-xs text-gray-500 dark:text-gray-400">No entry</span>
          )}
        </div>
      </div>
      <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11px] text-gray-600 dark:text-gray-300">
        <span>
          Scheduled{' '}
          <span className="font-medium text-gray-900 dark:text-gray-100">
            {day.scheduledHours != null ? day.scheduledHours.toFixed(2) : '—'}
          </span>
        </span>
        <span>
          Worked <span className="font-medium text-gray-900 dark:text-gray-100">{day.actualWorkedHours.toFixed(2)}</span>
        </span>
        {leaveItems.map(([label, hours]) => (
          <span key={label}>
            {label} <span className="font-medium text-gray-900 dark:text-gray-100">{hours.toFixed(2)}</span>
          </span>
        ))}
        {day.familyCancellationHours != null && day.familyCancellationHours > 0 && (
          <span>
            Family cancellation{' '}
            <span className="font-medium text-gray-900 dark:text-gray-100">{day.familyCancellationHours.toFixed(2)}</span>
          </span>
        )}
      </div>
      {day.entryTimeRanges.length > 0 && (
        <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
          {day.entryTimeRanges.map(formatEntryTimeRange).join(', ')}
        </p>
      )}
      {notes && <p className="mt-1 text-[11px] italic text-gray-500 dark:text-gray-400">{notes}</p>}
    </div>
  )
}

// Collapsed until opened, and only then loaded. Give it a key per timesheet so
// one timesheet's rows never show under another.
export function DailyDetail({
  timesheet,
  familyCancellationCounts,
}: {
  timesheet: Timesheet
  familyCancellationCounts: boolean
}) {
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<DailyBreakdown[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Spec 13.5 per-day breakdown (Q&A item 36) -- loads the same per-day
  // building blocks computePeriodTotals/loadScheduleContext already use for
  // the pay calculation itself, plus a fresh time_entries/leave_requests
  // fetch scoped to just this timesheet's own period (the "Timesheets" list
  // doesn't keep those in state), then hands them to
  // buildTimesheetDailyBreakdown (payExport.ts) -- the same per-day
  // computation the CSV "Daily Detail" export already uses.
  async function load() {
    setLoading(true)
    setError(null)
    try {
      const [entriesRes, leaveRes, schedule] = await Promise.all([
        supabase
          .from('time_entries')
          .select('*')
          .eq('caregiver_id', timesheet.caregiver_id)
          .is('deleted_at', null)
          .gte('date', timesheet.period_start)
          .lte('date', timesheet.period_end),
        supabase
          .from('leave_requests')
          .select('*')
          .eq('caregiver_id', timesheet.caregiver_id)
          .eq('status', 'approved')
          .is('archived_at', null)
          .lte('start_date', timesheet.period_end)
          .gte('end_date', timesheet.period_start),
        loadScheduleContext(timesheet.caregiver_id, timesheet.period_start, timesheet.period_end),
      ])
      if (entriesRes.error) throw entriesRes.error
      if (leaveRes.error) throw leaveRes.error
      setRows(
        buildTimesheetDailyBreakdown(
          timesheet,
          (entriesRes.data ?? []) as TimeEntry[],
          (leaveRes.data ?? []) as LeaveRequest[],
          { ...schedule, familyCancellationCountsTowardGuarantee: familyCancellationCounts }
        )
      )
    } catch (err) {
      setError(errorMessage(err, 'Could not load daily detail.'))
    } finally {
      setLoading(false)
    }
  }

  function toggle() {
    if (!open && !rows) load()
    setOpen(!open)
  }

  return (
    <div className="border-t border-gray-100 pt-3 dark:border-gray-700">
      <button
        type="button"
        className="flex min-h-11 w-full items-center justify-between text-xs font-semibold text-gray-700 dark:text-gray-300"
        aria-expanded={open}
        onClick={toggle}
      >
        <span>Daily detail</span>
        <span className="text-gray-500 dark:text-gray-400">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          {loading && <p className="text-xs text-gray-500 dark:text-gray-400">Loading…</p>}
          {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
          {!loading && !error && rows?.map((day) => <DailyDetailDay key={day.date} day={day} />)}
        </div>
      )}
    </div>
  )
}
