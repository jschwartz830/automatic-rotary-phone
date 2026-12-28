import { useEffect, useState } from 'react'
import { isValidCalendarDate } from './dates'
import { loadScheduleContext } from './payTotals'
import { scheduleExceptionHoursDelta, shiftHours } from './schedule'

/** Hours scheduled from start to end; null until known, or when not asked for. */
export function useScheduledHours(caregiverId: string | null, start: string, end: string): number | null {
  const key = caregiverId && isValidCalendarDate(start) && isValidCalendarDate(end) && start <= end
    ? `${caregiverId}|${start}|${end}`
    : null
  const [result, setResult] = useState<{ key: string; hours: number } | null>(null)

  useEffect(() => {
    if (!key || !caregiverId) return
    let canceled = false
    loadScheduleContext(caregiverId, start, end)
      .then(({ occurrences, exceptions, shiftsById }) => {
        if (canceled) return
        const base = occurrences.reduce((sum, o) => sum + shiftHours(o.shift), 0)
        const hours = Math.max(base + scheduleExceptionHoursDelta(exceptions, shiftsById), 0)
        setResult({ key, hours: Number(hours.toFixed(2)) })
      })
      // A failed lookup only means the hours have to be typed.
      .catch(() => {})
    return () => {
      canceled = true
    }
  }, [key, caregiverId, start, end])

  return result && result.key === key ? result.hours : null
}
