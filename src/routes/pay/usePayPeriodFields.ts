import { useEffect, useRef, useState } from 'react'
import { catchUpPayPeriod, computeCurrentPayPeriod, nextUnpaidPayPeriod, type PayPeriodRange } from '../../lib/payPeriod'
import { todayIso } from '../../lib/dates'
import { supabase } from '../../lib/supabase'
import type { CaregiverProfile } from '../../lib/types'

/** Period start/end for a new timesheet, starting on the oldest period without one. */
export function usePayPeriodFields(caregiver: CaregiverProfile, lastPeriodEnd: string | null) {
  const [period, setPeriod] = useState<PayPeriodRange>(() => nextUnpaidPayPeriod(caregiver, lastPeriodEnd, null))
  const touched = useRef(false)

  // With no timesheets yet, the first logged day says where to start.
  useEffect(() => {
    if (lastPeriodEnd) return
    let canceled = false
    supabase
      .from('time_entries')
      .select('date')
      .eq('caregiver_id', caregiver.id)
      .is('deleted_at', null)
      .order('date', { ascending: true })
      .limit(1)
      .then(({ data }) => {
        const first = (data?.[0] as { date: string } | undefined)?.date
        if (!canceled && !touched.current && first) setPeriod(nextUnpaidPayPeriod(caregiver, null, first))
      })
    return () => {
      canceled = true
    }
  }, [caregiver, lastPeriodEnd])

  function change(next: Partial<PayPeriodRange>) {
    touched.current = true
    setPeriod((current) => ({ ...current, ...next }))
  }

  // Offered only when more than one period is waiting.
  const current = computeCurrentPayPeriod(caregiver)
  const catchUp =
    period.start < current.start && period.end < current.end
      ? { ...catchUpPayPeriod(caregiver, lastPeriodEnd), start: period.start }
      : null

  return { period, change, catchUp, endsLater: period.end > todayIso() }
}
