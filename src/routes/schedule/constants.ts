import type { ExceptionType } from '../../lib/types'

export const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// Leave-type exceptions (pto/sick/unpaid_time_off) are handled entirely
// through leave_requests/leave_ledger (see PTO.tsx) so balances stay in one
// place. These are the exception types this screen manages directly.
export const EXCEPTION_TYPES: ExceptionType[] = [
  'added_shift',
  'removed_shift',
  'shortened_shift',
  'extended_shift',
  'family_cancellation',
  'holiday',
  'weather_emergency',
  'other',
]

export const EXCEPTION_LABELS: Record<ExceptionType, string> = {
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

export const LEAVE_LABELS: Record<string, string> = {
  pto: 'PTO',
  sick: 'Sick',
  unpaid_time_off: 'Unpaid time off',
  other_paid: 'Other paid leave',
}

// Exceptions that reference an existing occurrence (to shorten/extend/remove
// it) vs. ones that stand alone.
export const EXCEPTION_TYPES_WITH_ORIGINAL_SHIFT: ExceptionType[] = [
  'removed_shift',
  'shortened_shift',
  'extended_shift',
  'family_cancellation',
]
export const EXCEPTION_TYPES_WITH_TIME_RANGE: ExceptionType[] = ['added_shift', 'shortened_shift', 'extended_shift']
