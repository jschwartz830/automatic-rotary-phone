import { useRef, useState, type ChangeEvent } from 'react'
import { useAuth } from '../../context/AuthContext'
import { useHousehold } from '../../context/HouseholdContext'
import { Button, Card, Field, inputClass } from '../../components/Card'
import { logAuditEvent } from '../../lib/audit'
import { round2 } from '../../lib/calc'
import { downloadCsv, downloadJson } from '../../lib/csv'
import { errorMessage } from '../../lib/errors'
import { exportDailyDetail } from '../../lib/payExportActions'
import { supabase } from '../../lib/supabase'
import { parseTimesheetImport } from '../../lib/timesheetImport'
import type {
  CaregiverProfile,
  LeaveLedgerEntry,
  LeavePolicy,
  PaymentRecord,
  ScheduleShift,
  ScheduleTemplate,
  Timesheet,
} from '../../lib/types'

export function ReportsSection({
  caregiver,
  timesheets,
  payments,
  canExport,
  canImport,
  onError,
  onImported,
}: {
  caregiver: CaregiverProfile
  // Including archived ones, which still count as duplicates on import.
  timesheets: Timesheet[]
  payments: PaymentRecord[]
  canExport: boolean
  canImport: boolean
  onError: (message: string | null) => void
  onImported: () => Promise<void>
}) {
  const { user } = useAuth()
  const { household } = useHousehold()
  const activeTimesheets = timesheets.filter((t) => !t.deleted_at)
  const activePayments = payments.filter((p) => !p.deleted_at)
  const [open, setOpen] = useState(false)
  const [annualSummaryYear, setAnnualSummaryYear] = useState(() => String(new Date().getFullYear()))
  const [annualSummaryExporting, setAnnualSummaryExporting] = useState(false)
  const [dailyExporting, setDailyExporting] = useState(false)
  const [fullExporting, setFullExporting] = useState<'json' | 'csv' | null>(null)
  const [importing, setImporting] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const importInput = useRef<HTMLInputElement>(null)

  async function exportDaily(records: PaymentRecord[], filename: string) {
    setDailyExporting(true)
    onError(null)
    try {
      await exportDailyDetail(caregiver.id, 'payments', records, filename)
    } catch (err) {
      onError(errorMessage(err, 'Could not export payments.'))
    } finally {
      setDailyExporting(false)
    }
  }

  async function importTimesheets(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !household) return
    setImporting(true)
    onError(null)
    setMessage(null)
    try {
      const imported = parseTimesheetImport(await file.text())
      const existingPeriods = new Set(timesheets.map((timesheet) => `${timesheet.period_start}|${timesheet.period_end}`))
      const duplicate = imported.find((timesheet) => existingPeriods.has(`${timesheet.period_start}|${timesheet.period_end}`))
      if (duplicate) {
        throw new Error(`A timesheet already exists for ${duplicate.period_start}–${duplicate.period_end}. No timesheets were imported.`)
      }
      const approvedStatuses = ['approved', 'payment_due', 'paid', 'locked']
      const submittedStatuses = ['submitted', 'needs_correction']
      const rows = imported.map((timesheet) => ({
        ...timesheet,
        caregiver_id: caregiver.id,
        submitted_at: submittedStatuses.includes(timesheet.status) ? new Date().toISOString() : null,
        submitted_by: submittedStatuses.includes(timesheet.status) ? user?.id ?? null : null,
        approved_at: approvedStatuses.includes(timesheet.status) ? new Date().toISOString() : null,
        approved_by: approvedStatuses.includes(timesheet.status) ? user?.id ?? null : null,
      }))
      const { data: insertedTimesheets, error: insertError } = await supabase.from('timesheets').insert(rows).select('id')
      if (insertError) throw insertError
      if (insertedTimesheets?.[0]) {
        await logAuditEvent({
          householdId: household.id,
          actorUserId: user?.id ?? '',
          entityType: 'timesheet',
          entityId: insertedTimesheets[0].id,
          action: 'import',
          after: { count: rows.length, periods: rows.map((row) => `${row.period_start}–${row.period_end}`) },
        })
      }
      setMessage(`Imported ${rows.length} timesheet${rows.length === 1 ? '' : 's'}. Payment records are not created by an import.`)
      await onImported()
    } catch (err) {
      onError(errorMessage(err, 'Could not import timesheets.'))
    } finally {
      setImporting(false)
    }
  }

  // Spec 13.11 "Annual Summary" export. Scopes timesheets/payments by the
  // calendar year of their period_start (a period spanning a year boundary
  // lands in the year it started, same as everywhere else the app buckets by
  // period). PTO/sick balance at year-end comes straight from the leave
  // ledger as of Dec 31 of the selected year, not the live "today" balance.
  async function exportAnnualSummary() {
    setAnnualSummaryExporting(true)
    onError(null)
    try {
      const year = annualSummaryYear
      const yearTimesheets = activeTimesheets.filter((t) => t.period_start.slice(0, 4) === year)
      const yearPayments = activePayments.filter((p) => p.period_start.slice(0, 4) === year)
      const sum = (values: number[]) => round2(values.reduce((a, b) => a + b, 0))

      const paymentDates = yearPayments
        .filter((p) => p.paid_at)
        .map((p) => (p.paid_at as string).slice(0, 10))
        .sort()
        .join('; ')

      const [{ data: policyRows }, { data: ledgerRows }] = await Promise.all([
        supabase.from('leave_policies').select('*').eq('caregiver_id', caregiver.id).in('leave_type', ['pto', 'sick']),
        supabase.from('leave_ledger').select('*').eq('caregiver_id', caregiver.id).lte('event_date', `${year}-12-31`),
      ])
      const policies = (policyRows ?? []) as LeavePolicy[]
      const ledger = (ledgerRows ?? []) as LeaveLedgerEntry[]
      const balanceAtYearEnd = (leaveType: 'pto' | 'sick'): number | null => {
        const policy = policies.find((p) => p.leave_type === leaveType)
        if (!policy) return null
        return sum(ledger.filter((e) => e.leave_policy_id === policy.id).map((e) => e.hours_delta))
      }

      downloadCsv(`annual-summary-${year}-${caregiver.name}.csv`, [
        {
          year,
          caregiver: caregiver.name,
          total_actual_hours_worked: sum(yearTimesheets.map((t) => t.actual_worked_hours)),
          regular_worked_hours: sum(yearTimesheets.map((t) => t.regular_worked_hours)),
          overtime_worked_hours: sum(yearTimesheets.map((t) => t.overtime_worked_hours)),
          pto_hours_paid: sum(yearTimesheets.map((t) => t.paid_pto_hours)),
          sick_hours_paid: sum(yearTimesheets.map((t) => t.paid_sick_hours)),
          holiday_hours_paid: sum(yearTimesheets.map((t) => t.paid_holiday_hours)),
          family_cancellation_hours: sum(yearTimesheets.map((t) => t.family_cancellation_hours)),
          guaranteed_hours: sum(yearTimesheets.map((t) => t.guaranteed_hours)),
          guarantee_adjustment_hours: sum(yearTimesheets.map((t) => t.guarantee_adjustment_hours)),
          gross_pay_due: sum(yearPayments.map((p) => p.gross_pay_due)),
          gross_amount_paid: sum(yearPayments.filter((p) => p.amount_paid != null).map((p) => p.amount_paid as number)),
          reimbursements: sum(yearPayments.map((p) => p.reimbursements)),
          manual_adjustments: sum(yearPayments.map((p) => p.manual_adjustments)),
          payment_dates: paymentDates,
          pto_balance_year_end: balanceAtYearEnd('pto') ?? '',
          sick_balance_year_end: balanceAtYearEnd('sick') ?? '',
        },
      ])
    } catch (err) {
      onError(errorMessage(err, 'Could not export annual summary.'))
    } finally {
      setAnnualSummaryExporting(false)
    }
  }

  // Spec 13.11 "Full records export CSV/JSON" — bundles every record type for
  // the selected caregiver (full history, not scoped to a period) into one
  // download instead of exporting timesheets/payments/PTO ledger separately.
  // JSON keeps records nested by type; CSV flattens the same records into one
  // sheet (record_type + id + a date-ish column + the full record as JSON)
  // since the record shapes don't share a common column set.
  async function exportFullRecords(fmt: 'json' | 'csv') {
    setFullExporting(fmt)
    onError(null)
    try {
      const [entriesRes, leaveRes, ledgerRes, exceptionsRes, templatesRes] = await Promise.all([
        supabase.from('time_entries').select('*').eq('caregiver_id', caregiver.id),
        supabase.from('leave_requests').select('*').eq('caregiver_id', caregiver.id),
        supabase.from('leave_ledger').select('*').eq('caregiver_id', caregiver.id),
        supabase.from('schedule_exceptions').select('*').eq('caregiver_id', caregiver.id),
        supabase.from('schedule_templates').select('*').eq('caregiver_id', caregiver.id),
      ])
      for (const res of [entriesRes, leaveRes, ledgerRes, exceptionsRes, templatesRes]) {
        if (res.error) throw res.error
      }
      const scheduleTemplates = (templatesRes.data ?? []) as ScheduleTemplate[]
      const shiftsRes = scheduleTemplates.length
        ? await supabase.from('schedule_shifts').select('*').in('schedule_template_id', scheduleTemplates.map((t) => t.id))
        : { data: [] as ScheduleShift[], error: null }
      if (shiftsRes.error) throw shiftsRes.error

      const bundle: Record<string, unknown> = {
        exported_at: new Date().toISOString(),
        caregiver: caregiver,
        schedule_templates: scheduleTemplates,
        schedule_shifts: shiftsRes.data ?? [],
        schedule_exceptions: exceptionsRes.data ?? [],
        time_entries: entriesRes.data ?? [],
        timesheets: activeTimesheets,
        payments: activePayments,
        leave_requests: leaveRes.data ?? [],
        leave_ledger: ledgerRes.data ?? [],
      }

      if (fmt === 'json') {
        downloadJson(`full-records-${caregiver.name}.json`, bundle)
      } else {
        const rows: Record<string, unknown>[] = []
        for (const [recordType, records] of Object.entries(bundle)) {
          if (!Array.isArray(records)) continue
          for (const record of records as Record<string, unknown>[]) {
            rows.push({
              record_type: recordType,
              id: record.id ?? '',
              date: record.date ?? record.event_date ?? record.period_start ?? record.effective_start_date ?? '',
              record_json: JSON.stringify(record),
            })
          }
        }
        downloadCsv(`full-records-${caregiver.name}.csv`, rows)
      }
    } catch (err) {
      onError(errorMessage(err, 'Could not export full records.'))
    } finally {
      setFullExporting(null)
    }
  }

  return (
    <div>
      <button
        className="flex min-h-11 w-full items-center justify-between px-1 py-2 text-sm font-semibold text-gray-700 dark:text-gray-300"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span>Reports, import & export</span>
        <span className={`text-xs text-gray-400 transition-transform ${open ? 'rotate-90' : ''}`}>›</span>
      </button>
      {open && (
        <div className="space-y-4">
          {canImport && (
            <Card title="Import timesheets">
              <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">Add past timesheets from a CSV file.</p>
              <Button variant="secondary" onClick={() => importInput.current?.click()} disabled={importing}>
                {importing ? 'Importing…' : 'Choose CSV…'}
              </Button>
              <input ref={importInput} type="file" accept=".csv,text/csv" className="hidden" onChange={importTimesheets} />
              {message && <p className="mt-2 text-sm text-emerald-700 dark:text-emerald-300">{message}</p>}
            </Card>
          )}
          {canExport && (
            <Card title="Annual summary">
              <div className="flex flex-wrap items-end gap-2">
                <div className="w-24">
                  <Field label="Year">
                    <input
                      type="number"
                      inputMode="numeric"
                      className={inputClass}
                      value={annualSummaryYear}
                      onChange={(e) => setAnnualSummaryYear(e.target.value)}
                    />
                  </Field>
                </div>
                <Button
                  variant="secondary"
                  onClick={exportAnnualSummary}
                  disabled={annualSummaryExporting || dailyExporting}
                >
                  {annualSummaryExporting ? 'Exporting…' : 'Export totals CSV'}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => exportDaily(activePayments.filter((payment) => payment.period_start.slice(0, 4) === annualSummaryYear),
                    `annual-${annualSummaryYear}-daily-detail.csv`
                  )}
                  disabled={annualSummaryExporting || dailyExporting}
                >
                  {dailyExporting ? 'Exporting…' : 'Export daily detail'}
                </Button>
              </div>
            </Card>
          )}

          {canExport && (
            <Card title="Full records export">
              <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">
                Every record for {caregiver.name} — schedule, time entries, timesheets,
                payments, and PTO — bundled into one download.
              </p>
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  onClick={() => exportFullRecords('json')}
                  disabled={fullExporting !== null}
                >
                  {fullExporting === 'json' ? 'Exporting…' : 'Export JSON'}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => exportFullRecords('csv')}
                  disabled={fullExporting !== null}
                >
                  {fullExporting === 'csv' ? 'Exporting…' : 'Export CSV'}
                </Button>
              </div>
            </Card>
          )}
        </div>
      )}
    </div>
  )
}
