// Spec 13.6 "Timesheet Display for Guaranteed Hours" / 13.8 "Payment Record
// Fields" -- shows the full worked/leave/guarantee hour breakdown that both a
// timesheet and its payment record already store but previously rendered
// nowhere in the UI. `showGuaranteedHours` hides just the guaranteed-hours
// and guarantee-adjustment rows for a nanny whose caregiver has
// nanny_can_view_guaranteed_hours = false (spec 11/15.4); every other row is
// always shown, since only those two fields are gated by that flag.
function HourRow({ label, hours }: { label: string; hours: number }) {
  return (
    <div className="flex justify-between">
      <span className="text-gray-500 dark:text-gray-400">{label}</span>
      <span className="font-medium text-gray-900 dark:text-gray-100">{hours.toFixed(2)}</span>
    </div>
  )
}

export function HoursBreakdown({
  record,
  showGuaranteedHours,
}: {
  record: {
    actual_worked_hours: number
    regular_worked_hours: number
    overtime_worked_hours: number
    paid_pto_hours: number
    paid_sick_hours: number
    paid_holiday_hours: number
    family_cancellation_hours: number
    guaranteed_hours: number
    guarantee_adjustment_hours: number
    payable_regular_hours: number
    payable_overtime_hours: number
  }
  showGuaranteedHours: boolean
}) {
  return (
    <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg bg-gray-50 p-3 text-xs dark:bg-gray-800/60">
      <HourRow label="Actual worked" hours={record.actual_worked_hours} />
      <HourRow label="Regular" hours={record.regular_worked_hours} />
      <HourRow label="Overtime" hours={record.overtime_worked_hours} />
      <HourRow label="Paid PTO" hours={record.paid_pto_hours} />
      <HourRow label="Paid sick" hours={record.paid_sick_hours} />
      <HourRow label="Paid holiday" hours={record.paid_holiday_hours} />
      <HourRow label="Family cancellation" hours={record.family_cancellation_hours} />
      {showGuaranteedHours && (
        <>
          <HourRow label="Guaranteed hours" hours={record.guaranteed_hours} />
          <HourRow label="Guarantee adjustment" hours={record.guarantee_adjustment_hours} />
        </>
      )}
      <HourRow label="Payable regular" hours={record.payable_regular_hours} />
      <HourRow label="Payable overtime" hours={record.payable_overtime_hours} />
    </div>
  )
}
