import { downloadCsv } from './csv'
import { buildDailyPayExportRows } from './payExport'
import { supabase } from './supabase'
import type { LeaveRequest, PaymentRecord, TimeEntry, Timesheet } from './types'

export async function exportDailyDetail(
  caregiverId: string,
  type: 'timesheets' | 'payments',
  records: Timesheet[] | PaymentRecord[],
  filename = `${type}-daily-detail.csv`
) {
  if (records.length === 0) return
  const periodStart = records.reduce((earliest, record) => record.period_start < earliest ? record.period_start : earliest, records[0].period_start)
  const periodEnd = records.reduce((latest, record) => record.period_end > latest ? record.period_end : latest, records[0].period_end)
  const [entriesResult, leaveResult] = await Promise.all([
    supabase.from('time_entries').select('*').eq('caregiver_id', caregiverId).is('deleted_at', null).gte('date', periodStart).lte('date', periodEnd),
    // Archived leave was handed back and isn't part of what was paid --
    // exclude it here too so the daily breakdown matches the period totals.
    supabase.from('leave_requests').select('*').eq('caregiver_id', caregiverId).eq('status', 'approved').is('archived_at', null).lte('start_date', periodEnd).gte('end_date', periodStart),
  ])
  if (entriesResult.error) throw entriesResult.error
  if (leaveResult.error) throw leaveResult.error
  const rows = buildDailyPayExportRows(
    records,
    (entriesResult.data ?? []) as TimeEntry[],
    (leaveResult.data ?? []) as LeaveRequest[],
    type === 'timesheets' ? 'timesheet' : 'payment'
  )
  downloadCsv(filename, rows)
}
