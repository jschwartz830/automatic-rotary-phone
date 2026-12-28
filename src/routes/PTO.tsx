import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { addDays, format } from 'date-fns'
import { useAuth } from '../context/AuthContext'
import { useHousehold } from '../context/HouseholdContext'
import { useToast } from '../context/ToastContext'
import { useSelectedCaregiver } from '../context/SelectedCaregiverContext'
import { supabase } from '../lib/supabase'
import { logAuditEvent } from '../lib/audit'
import { errorMessage } from '../lib/errors'
import { formatDay, formatDayRange, formatHours, isValidCalendarDate, todayIso } from '../lib/dates'
import { useScheduledHours } from '../lib/useScheduledHours'
import { useLeavePolicies } from '../lib/useLeavePolicies'
import { computeLeaveBalance, computeLeaveBalanceFromLedger, formatLeaveType, type LeaveBalancePolicy } from '../lib/leave'
import { downloadCsv } from '../lib/csv'
import { Skeleton } from '../components/Skeleton'
import { Card, Button, Field, inputClass, dateInputClass } from '../components/Card'
import { applyUsedLedger, reviewLeave, setLeaveArchived, zeroOutLedgerForRequest } from '../lib/recordActions'
import { CaregiverSelect } from '../components/CaregiverSelect'
import { StatusChip } from '../components/StatusChip'
import { SwipeRow } from '../components/SwipeRow'
import { Modal } from '../components/Modal'
import type { LeaveLedgerEntry, LeaveRequest, LeaveType } from '../lib/types'

const LEAVE_TYPES: LeaveType[] = ['pto', 'sick', 'unpaid', 'holiday', 'other_paid']
const BALANCE_TYPES: LeaveType[] = ['pto', 'sick']

export function PTO() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { user } = useAuth()
  const { showToast, dataVersion } = useToast()
  const { household, isNanny, isParentOrCoAdmin, coadminAllowed, caregiverProfile } = useHousehold()
  const canExport = isParentOrCoAdmin && coadminAllowed('export_records')
  const { caregivers, caregiversLoading, selectedCaregiverId: caregiverId } = useSelectedCaregiver()
  const actor = household && user ? { householdId: household.id, userId: user.id } : null
  const [requests, setRequests] = useState<LeaveRequest[]>([])
  const [ledgerEntries, setLedgerEntries] = useState<LeaveLedgerEntry[]>([])
  const [showForm, setShowForm] = useState(false)
  const [leaveType, setLeaveType] = useState<LeaveType>('pto')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [hours, setHours] = useState('')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  const [multiDay, setMultiDay] = useState(false)
  // Hours follow the schedule until someone types their own.
  const [hoursEdited, setHoursEdited] = useState(false)
  const [isRetroactive, setIsRetroactive] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const [showLedger, setShowLedger] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [archivingId, setArchivingId] = useState<string | null>(null)
  const { policies } = useLeavePolicies(caregiverId)

  const activeCaregiver = isNanny ? caregiverProfile : caregivers.find((c) => c.id === caregiverId) ?? null
  // Spec 11/15.4: nanny_can_view_pto_balance only restricts the nanny's own
  // view -- a parent/co-admin always sees it regardless of the flag.
  const showPtoBalance = !isNanny || activeCaregiver?.nanny_can_view_pto_balance !== false
  // Archiving an approved request reverses its ledger hours (see
  // setLeaveArchived), so the request-based balance fallback has to drop
  // archived rows too or the two ways of computing a balance disagree.
  const unarchivedRequests = requests.filter((r) => !r.archived_at)


  function openNewForm(date: string) {
    setDetailId(null)
    setLeaveType('pto')
    setStartDate(date)
    setEndDate(date)
    setMultiDay(false)
    setHours('')
    setHoursEdited(false)
    setNote('')
    setIsRetroactive(false)
    setError(null)
    setShowForm(true)
  }

  const scheduled = useScheduledHours(showForm ? caregiverId : null, startDate, multiDay ? endDate : startDate)
  const formHours = hoursEdited ? hours : scheduled ? String(scheduled) : ''

  // Calendar's "PTO / leave" quick action links here with ?date=YYYY-MM-DD.
  useEffect(() => {
    const linkedDate = searchParams.get('date')
    if (!linkedDate || !isValidCalendarDate(linkedDate)) return
    openNewForm(linkedDate)
    setSearchParams({}, { replace: true })
  }, [searchParams, setSearchParams])

  // Home's leave cards link here with ?request=<id>.
  useEffect(() => {
    const linked = requests.find((r) => r.id === searchParams.get('request'))
    if (!linked) return
    openDetail(linked)
    setSearchParams({}, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, setSearchParams, requests])

  const wantedCaregiverId = useRef(caregiverId)
  const listsLoading = caregiverId ? loadedFor !== caregiverId : caregiversLoading
  async function loadRequests(forCaregiverId: string) {
    const [requestsRes, ledgerRes] = await Promise.all([
      supabase
        .from('leave_requests')
        .select('*')
        .eq('caregiver_id', forCaregiverId)
        .order('start_date', { ascending: false }),
      supabase
        .from('leave_ledger')
        .select('*')
        .eq('caregiver_id', forCaregiverId)
        .order('event_date', { ascending: true }),
    ])
    // Someone switched caregivers before this finished.
    if (forCaregiverId !== wantedCaregiverId.current) return
    setRequests((requestsRes.data ?? []) as LeaveRequest[])
    setLoadedFor(forCaregiverId)
    setLedgerEntries((ledgerRes.data ?? []) as LeaveLedgerEntry[])
  }

  async function reload() {
    if (caregiverId) await loadRequests(caregiverId)
  }

  // Close any open form/detail when switching caregivers -- but not on first
  // load, so a Calendar deep link (?date=) can open the form.
  const previousCaregiverId = useRef(caregiverId)
  useEffect(() => {
    wantedCaregiverId.current = caregiverId
    if (caregiverId) loadRequests(caregiverId)
    if (previousCaregiverId.current && previousCaregiverId.current !== caregiverId) {
      setShowForm(false)
      closeDetail()
    }
    previousCaregiverId.current = caregiverId
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caregiverId, dataVersion])

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!caregiverId || !household || !actor) return
    if (!isValidCalendarDate(startDate) || (multiDay && !isValidCalendarDate(endDate))) {
      setError('That date does not exist. Please pick a valid date.')
      return
    }

    const lastDate = multiDay ? endDate : startDate
    if (lastDate < startDate) {
      setError('The last day is before the first day.')
      return
    }

    const policy = policies.find((p) => p.leave_type === leaveType)
    // A retroactive entry is logging leave that was already taken, not
    // requesting new leave -- eligibility and available-balance are
    // forward-looking guards that shouldn't block correcting the record to
    // match reality (the balance is still allowed to go negative from it).
    if (!isRetroactive && policy?.waiting_period_days && activeCaregiver?.start_date) {
      const eligibleFrom = addDays(new Date(activeCaregiver.start_date), policy.waiting_period_days)
      if (new Date(startDate) < eligibleFrom) {
        setError(`Not eligible for ${formatLeaveType(leaveType)} until ${format(eligibleFrom, 'yyyy-MM-dd')} (waiting period).`)
        return
      }
    }
    if (!isRetroactive && policy && !policy.negative_balance_allowed && formHours) {
      const policyLedger = ledgerEntries.filter((e) => e.leave_policy_id === policy.id)
      const balancePolicy: LeaveBalancePolicy = {
        leave_type: leaveType,
        reset_month: policy.reset_month,
        reset_day: policy.reset_day,
        annual_allowance_hours: policy.annual_allowance_hours,
      }
      const balance =
        policyLedger.length > 0
          ? computeLeaveBalanceFromLedger(balancePolicy, policyLedger)
          : computeLeaveBalance(balancePolicy, unarchivedRequests)
      const available = balance.allowanceHours != null ? balance.allowanceHours - balance.usedHours : Infinity
      if (Number(formHours) > available) {
        setError(
          `Only ${Math.max(available, 0).toFixed(2)} hrs of ${formatLeaveType(leaveType)} available; negative balances aren't allowed for this leave type. Check "already taken" to record it anyway.`
        )
        return
      }
    }

    setSubmitting(true)
    setError(null)
    try {
      const { data: request, error: insertError } = await supabase
        .from('leave_requests')
        .insert({
          caregiver_id: caregiverId,
          leave_policy_id: policy?.id ?? null,
          leave_type: leaveType,
          start_date: startDate,
          end_date: lastDate,
          hours_requested: Number(formHours),
          status: isParentOrCoAdmin ? 'approved' : 'requested',
          nanny_note: isNanny ? note || null : null,
          parent_note: !isNanny ? note || null : null,
          requested_by: user?.id ?? null,
          reviewed_by: isParentOrCoAdmin ? user?.id ?? null : null,
          reviewed_at: isParentOrCoAdmin ? new Date().toISOString() : null,
        })
        .select()
        .single()
      if (insertError) throw insertError

      if (request.status === 'approved') {
        await applyUsedLedger(actor, request, request, 'used')
      }

      await logAuditEvent({
        householdId: household.id,
        actorUserId: user?.id ?? '',
        entityType: 'leave_request',
        entityId: request.id,
        action: 'create',
        after: { leaveType, startDate, endDate: lastDate, hours: formHours, retroactive: isRetroactive },
      })

      setShowForm(false)
      await loadRequests(caregiverId)
    } catch (err) {
      setError(errorMessage(err, 'Could not submit request.'))
    } finally {
      setSubmitting(false)
    }
  }

  async function reviewRequest(request: LeaveRequest, status: 'approved' | 'rejected'): Promise<boolean> {
    // Without hours nothing would come off the balance, so ask for them first.
    if (status === 'approved' && !request.hours_requested) {
      openDetail(request)
      setError('Enter the hours for this leave, then approve it.')
      return false
    }
    if (!actor) return false
    setError(null)
    try {
      const undo = await reviewLeave(actor, request, status)
      showToast(`${status === 'approved' ? 'Approved' : 'Declined'} ${formatLeaveType(request.leave_type)}, ${formatDayRange(request.start_date, request.end_date)}`, undo)
      await reload()
      return true
    } catch (err) {
      setError(errorMessage(err, 'Could not update request.'))
      return false
    }
  }

  function detailIsDirty(request: LeaveRequest) {
    return (
      leaveType !== request.leave_type ||
      startDate !== request.start_date ||
      endDate !== request.end_date ||
      hours !== (request.hours_requested != null ? String(request.hours_requested) : '') ||
      note !== ((isNanny ? request.nanny_note : request.parent_note) ?? '')
    )
  }

  // Approving from the sheet approves what's on screen, so edits are saved
  // first rather than dropped.
  async function approveFromSheet(request: LeaveRequest) {
    if (!Number(hours)) {
      setError('Enter the hours for this leave, then approve it.')
      return
    }
    const current = detailIsDirty(request) ? await saveDetail(request) : request
    if (current && (await reviewRequest(current, 'approved'))) closeDetail()
  }

  function openDetail(request: LeaveRequest) {
    setShowForm(false)
    setDetailId(request.id)
    setLeaveType(request.leave_type)
    setStartDate(request.start_date)
    setEndDate(request.end_date)
    setHours(request.hours_requested != null ? String(request.hours_requested) : '')
    setNote((isNanny ? request.nanny_note : request.parent_note) ?? '')
    setError(null)
  }

  function closeDetail() {
    setDetailId(null)
    setLeaveType('pto')
    setStartDate('')
    setEndDate('')
    setHours('')
    setNote('')
    setError(null)
  }

  async function handleEditSubmit(e: FormEvent) {
    e.preventDefault()
    const original = requests.find((r) => r.id === detailId)
    if (original && (await saveDetail(original))) closeDetail()
  }

  /** Saves the open sheet's fields; returns the updated request, or null if it failed. */
  async function saveDetail(original: LeaveRequest): Promise<LeaveRequest | null> {
    if (!caregiverId || !household || !actor) return null
    const detailId = original.id
    if (!isValidCalendarDate(startDate) || (endDate && !isValidCalendarDate(endDate))) {
      setError('That date does not exist. Please pick a valid date.')
      return null
    }
    if (endDate && endDate < startDate) {
      setError('The last day is before the first day.')
      return null
    }

    setSubmitting(true)
    setError(null)
    try {
      const newHours = hours ? Number(hours) : null
      // Spec 15.11: leave_policy_id has to move with leave_type on edit, the
      // same way it's set from the matching policy on insert (2026-08-03) --
      // otherwise editing an entry from e.g. 'pto' to 'sick' leaves the FK
      // pointing at the original policy even though the type it now names
      // is different.
      const policy = policies.find((p) => p.leave_type === leaveType)
      const changes = {
        leave_type: leaveType,
        leave_policy_id: policy?.id ?? null,
        start_date: startDate,
        end_date: endDate || startDate,
        hours_requested: newHours,
        ...(isNanny ? { nanny_note: note || null } : { parent_note: note || null }),
      }
      const { error: updateError } = await supabase
        .from('leave_requests')
        .update(changes)
        .eq('id', detailId)
      if (updateError) throw updateError

      // An archived request contributes nothing to the balance, so editing one
      // must not re-apply its hours -- only a live approved request gets its
      // ledger effect rewritten.
      if (original.status === 'approved' && !original.archived_at) {
        await zeroOutLedgerForRequest(actor, original, 'Reversal for edited PTO entry')
        await applyUsedLedger(
          actor,
          original,
          { leave_type: leaveType, start_date: startDate, hours_requested: newHours },
          'correction',
          'Corrected PTO entry'
        )
      }

      await logAuditEvent({
        householdId: household.id,
        actorUserId: user?.id ?? '',
        entityType: 'leave_request',
        entityId: detailId,
        action: 'update',
        before: {
          leaveType: original.leave_type,
          startDate: original.start_date,
          endDate: original.end_date,
          hours: original.hours_requested,
        },
        after: { leaveType, startDate, endDate, hours: newHours },
      })

      await loadRequests(caregiverId)
      return { ...original, ...changes }
    } catch (err) {
      setError(errorMessage(err, 'Could not save changes.'))
      return null
    } finally {
      setSubmitting(false)
    }
  }

  async function setArchived(request: LeaveRequest, archived: boolean) {
    if (!actor) return
    setArchivingId(request.id)
    setError(null)
    try {
      const undo = await setLeaveArchived(actor, request, archived)
      showToast(`${archived ? 'Archived' : 'Restored'} ${formatLeaveType(request.leave_type)}, ${formatDayRange(request.start_date, request.end_date)}`, undo)
      if (detailId === request.id) closeDetail()
      await reload()
    } catch (err) {
      setError(errorMessage(err, archived ? 'Could not archive entry.' : 'Could not restore entry.'))
    } finally {
      setArchivingId(null)
    }
  }

  // Spec 13.11: PTO ledger CSV export, Parent Admin / Co-Admin only.
  function exportLedger() {
    const policyById = Object.fromEntries(policies.map((p) => [p.id, p]))
    downloadCsv(
      `pto-ledger-${activeCaregiver?.name ?? caregiverId}.csv`,
      ledgerEntries.map((e) => ({
        event_date: e.event_date,
        leave_type: policyById[e.leave_policy_id]?.leave_type ?? '',
        event_type: e.event_type,
        hours_delta: e.hours_delta,
        balance_after: e.balance_after,
        notes: e.notes ?? '',
      }))
    )
  }

  function canEdit(request: LeaveRequest) {
    return isParentOrCoAdmin || (isNanny && request.status === 'requested' && !request.archived_at)
  }

  const detailRequest = requests.find((r) => r.id === detailId) ?? null

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-bold text-gray-900 dark:text-gray-50">PTO &amp; Leave</h1>
        <Button
          variant="secondary"
          onClick={() => openNewForm(todayIso())}
        >
          {isParentOrCoAdmin ? '+ Record leave' : '+ Request'}
        </Button>
      </div>

      {isParentOrCoAdmin && (
        <div className="flex gap-1 rounded-xl bg-gray-100 p-1 dark:bg-gray-900">
          <button
            type="button"
            onClick={() => navigate('/time')}
            className="min-h-11 flex-1 rounded-lg px-3 py-2 text-sm font-medium text-gray-500 dark:text-gray-400"
          >
            Time
          </button>
          <button
            type="button"
            className="min-h-11 flex-1 rounded-lg bg-white px-3 py-2 text-sm font-medium text-gray-900 shadow-sm dark:bg-gray-700 dark:text-gray-100"
          >
            PTO
          </button>
        </div>
      )}

      {isParentOrCoAdmin && <CaregiverSelect />}

      {caregiverId && !listsLoading && (
        <Card
          title="Balances"
          action={
            canExport &&
            ledgerEntries.length > 0 && (
              <button className="inline-flex min-h-11 items-center px-1 text-sm font-medium text-blue-600 dark:text-blue-400" onClick={exportLedger}>
                Export history
              </button>
            )
          }
        >
          {!showPtoBalance ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">Balance hidden by household settings.</p>
          ) : (
          <div className="space-y-3">
            {BALANCE_TYPES.map((type) => {
              const policy: LeaveBalancePolicy = policies.find((p) => p.leave_type === type) ?? {
                leave_type: type,
                reset_month: null,
                reset_day: null,
                annual_allowance_hours: null,
              }
              const policyLedger = ledgerEntries.filter((e) => e.leave_policy_id === (policies.find((p) => p.leave_type === type)?.id))
              const balance = policyLedger.length > 0
                ? computeLeaveBalanceFromLedger(policy, policyLedger)
                : computeLeaveBalance(policy, unarchivedRequests)
              return (
                <div key={type}>
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{formatLeaveType(type)}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {balance.allowanceHours != null
                        ? `${formatHours(balance.usedHours)} of ${formatHours(balance.allowanceHours)} used · ${formatHours(Math.max(balance.allowanceHours - balance.usedHours, 0))} left`
                        : `${formatHours(balance.usedHours)} used this year`}
                    </p>
                  </div>
                  {balance.allowanceHours != null && (
                    <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700">
                      <div
                        className="h-full rounded-full bg-gray-900 dark:bg-gray-100"
                        style={{
                          width: `${Math.min((balance.usedHours / balance.allowanceHours) * 100, 100)}%`,
                        }}
                      />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
          )}
        </Card>
      )}

      {isParentOrCoAdmin && caregiverId && (
        <Card title="PTO history" action={<button className="inline-flex min-h-11 items-center px-1 text-sm font-medium text-blue-600 dark:text-blue-400" onClick={() => setShowLedger((s) => !s)}>{showLedger ? 'Hide' : 'Show'}</button>}>
          {showLedger &&
            (ledgerEntries.length === 0 ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">Nothing here yet.</p>
            ) : (
              <div className="space-y-2">
                {[...ledgerEntries].reverse().map((entry) => {
                  const policy = policies.find((p) => p.id === entry.leave_policy_id)
                  return (
                    <div key={entry.id} className="flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <p className="font-medium text-gray-900 dark:text-gray-100">
                          {formatDay(entry.event_date, { weekday: false })} · {policy ? formatLeaveType(policy.leave_type) : '—'} · {entry.event_type.replace(/_/g, ' ')}
                        </p>
                        {entry.notes && <p className="text-gray-500 dark:text-gray-400">{entry.notes}</p>}
                      </div>
                      <div className="shrink-0 text-right text-gray-500 dark:text-gray-400">
                        <p className={entry.hours_delta < 0 ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}>
                          {entry.hours_delta > 0 ? '+' : ''}
                          {entry.hours_delta.toFixed(2)}
                        </p>
                        <p>bal {entry.balance_after.toFixed(2)}</p>
                      </div>
                    </div>
                  )
                })}
              </div>
            ))}
        </Card>
      )}

      {showForm && (
        <Modal title={isParentOrCoAdmin ? 'Record leave' : 'Request leave'} onClose={() => setShowForm(false)}>
          <form onSubmit={handleSubmit} className="space-y-3">
            <Field label="Type">
              <select className={inputClass} value={leaveType} onChange={(e) => setLeaveType(e.target.value as LeaveType)}>
                {LEAVE_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {formatLeaveType(t)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={multiDay ? 'First day' : 'Day'}>
              <input
                type="date"
                className={dateInputClass}
                value={startDate}
                onChange={(e) => {
                  setStartDate(e.target.value)
                  if (!multiDay || endDate < e.target.value) setEndDate(e.target.value)
                }}
                required
              />
            </Field>
            {multiDay ? (
              <Field label="Last day">
                <input
                  type="date"
                  className={dateInputClass}
                  min={startDate}
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  required
                />
              </Field>
            ) : (
              <button
                type="button"
                className="min-h-11 text-sm text-blue-600 dark:text-blue-400"
                onClick={() => setMultiDay(true)}
              >
                + More than one day
              </button>
            )}
            <Field label="Hours">
              <input
                type="number"
                inputMode="decimal"
                step="0.25"
                min="0.25"
                required
                className={inputClass}
                value={formHours}
                onChange={(e) => {
                  setHoursEdited(true)
                  setHours(e.target.value)
                }}
              />
            </Field>
            {scheduled != null && (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {scheduled > 0
                  ? `${formatHours(scheduled)} scheduled ${multiDay ? 'on those days' : 'that day'}.`
                  : `Nothing scheduled ${multiDay ? 'on those days' : 'that day'}, so enter the hours.`}
              </p>
            )}
            <Field label="Note (optional)">
              <input className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
            {isParentOrCoAdmin && (
              <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={isRetroactive}
                  onChange={(e) => setIsRetroactive(e.target.checked)}
                />
                This was already taken (retroactive entry)
              </label>
            )}
            {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting ? 'Saving…' : 'Submit'}
            </Button>
          </form>
        </Modal>
      )}

      {error && !showForm && !detailId && <p className="px-1 text-sm text-red-600 dark:text-red-400">{error}</p>}

      {requests.some((r) => r.archived_at) && (
        <label className="flex min-h-11 items-center justify-end gap-2 text-xs text-gray-500 dark:text-gray-400">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
          Show archived
        </label>
      )}

      {(() => {
        if (listsLoading) return <Skeleton />
        const visibleRequests = requests.filter((r) => showArchived || !r.archived_at)
        if (visibleRequests.length === 0) {
          return (
            <Card>
              <p className="text-sm text-gray-500 dark:text-gray-400">No leave requests yet.</p>
            </Card>
          )
        }
        return (
          <div className="space-y-2">
            <p className="px-1 text-xs text-gray-500 dark:text-gray-400">
              Tap an entry for details. Swipe left to archive
              {isParentOrCoAdmin ? ', swipe right to approve' : ''}.
            </p>
            {visibleRequests.map((r) => (
              <SwipeRow
                key={r.id}
                className="rounded-2xl"
                contentClassName=""
                openLabel={`Open ${formatLeaveType(r.leave_type)} leave for ${r.start_date}`}
                onOpen={() => openDetail(r)}
                leadingAction={
                  isParentOrCoAdmin && r.status === 'requested' && !r.archived_at
                    ? { label: 'Approve', tone: 'approve', onAction: () => reviewRequest(r, 'approved') }
                    : null
                }
                trailingActions={
                  isParentOrCoAdmin
                    ? [
                        r.archived_at
                          ? {
                              label: 'Restore',
                              tone: 'restore' as const,
                              onAction: () => setArchived(r, false),
                              disabled: archivingId === r.id,
                            }
                          : {
                              label: 'Archive',
                              tone: 'archive' as const,
                              onAction: () => setArchived(r, true),
                              disabled: archivingId === r.id,
                            },
                      ]
                    : []
                }
              >
                <Card>
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{formatLeaveType(r.leave_type)}</p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        {formatDayRange(r.start_date, r.end_date)} · {r.hours_requested != null ? `${r.hours_requested}h` : '—'}
                      </p>
                      {r.nanny_note && (
                        <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                          {isNanny ? '' : 'Nanny: '}
                          {r.nanny_note}
                        </p>
                      )}
                      {r.parent_note && (
                        <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                          {isNanny ? 'Parent: ' : ''}
                          {r.parent_note}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {r.archived_at && <span className="text-xs text-gray-500 dark:text-gray-400">Archived</span>}
                      <StatusChip status={r.status} />
                      {isParentOrCoAdmin && r.status === 'requested' && !r.archived_at && (
                        <button
                          className="min-h-11 rounded-xl bg-green-50 px-3 text-sm font-semibold text-green-700 active:bg-green-100 disabled:opacity-50 dark:bg-green-500/15 dark:text-green-300"
                          onClick={(e) => {
                            e.stopPropagation()
                            reviewRequest(r, 'approved')
                          }}
                        >
                          Approve
                        </button>
                      )}
                    </div>
                  </div>
                </Card>
              </SwipeRow>
            ))}
          </div>
        )
      })()}

      {detailRequest && (
        <Modal title="Leave details" onClose={closeDetail}>
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <StatusChip status={detailRequest.status} />
              {detailRequest.archived_at && (
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  Archived {detailRequest.archived_at.slice(0, 10)}
                </span>
              )}
            </div>

            {detailRequest.nanny_note && (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {isNanny ? '' : 'Nanny note: '}
                {detailRequest.nanny_note}
              </p>
            )}
            {detailRequest.parent_note && (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {isNanny ? 'Parent note: ' : ''}
                {detailRequest.parent_note}
              </p>
            )}

            {canEdit(detailRequest) ? (
              <form onSubmit={handleEditSubmit} className="space-y-3">
                <Field label="Type">
                  <select className={inputClass} value={leaveType} onChange={(e) => setLeaveType(e.target.value as LeaveType)}>
                    {LEAVE_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {formatLeaveType(t)}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Start date">
                  <input
                    type="date"
                    className={dateInputClass}
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    required
                  />
                </Field>
                <Field label="End date">
                  <input type="date" className={dateInputClass} value={endDate} onChange={(e) => setEndDate(e.target.value)} />
                </Field>
                <Field label="Hours">
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.25"
                    min="0.25"
                    required
                    className={inputClass}
                    value={hours}
                    onChange={(e) => setHours(e.target.value)}
                  />
                </Field>
                <Field label={isNanny ? 'Note (optional)' : 'Comment (optional)'}>
                  <input className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />
                </Field>
                {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
                <Button type="submit" className="w-full" disabled={submitting}>
                  {submitting ? 'Saving…' : 'Save changes'}
                </Button>
              </form>
            ) : (
              <div className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
                <p>{formatLeaveType(detailRequest.leave_type)}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {formatDayRange(detailRequest.start_date, detailRequest.end_date)} ·{' '}
                  {detailRequest.hours_requested ?? '—'} hrs
                </p>
                {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
              </div>
            )}

            {isParentOrCoAdmin && (
              <div className="flex flex-wrap gap-2 border-t border-gray-100 pt-3 dark:border-gray-700">
                {detailRequest.status === 'requested' && !detailRequest.archived_at && (
                  <>
                    <Button className="flex-1" disabled={submitting} onClick={() => approveFromSheet(detailRequest)}>
                      {detailIsDirty(detailRequest) ? 'Save & approve' : 'Approve'}
                    </Button>
                    <Button variant="secondary" className="flex-1" onClick={async () => { if (await reviewRequest(detailRequest, 'rejected')) closeDetail() }}>
                      Decline
                    </Button>
                  </>
                )}
                {detailRequest.archived_at ? (
                  <Button
                    variant="secondary"
                    className="flex-1"
                    disabled={archivingId === detailRequest.id}
                    onClick={() => setArchived(detailRequest, false)}
                  >
                    {archivingId === detailRequest.id ? 'Restoring…' : 'Restore'}
                  </Button>
                ) : (
                  <Button
                    variant="danger"
                    className="flex-1"
                    disabled={archivingId === detailRequest.id}
                    onClick={() => setArchived(detailRequest, true)}
                  >
                    {archivingId === detailRequest.id ? 'Archiving…' : 'Archive'}
                  </Button>
                )}
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  )
}
