-- Keep the shift row for historical occurrences and foreign-key references.
alter table public.schedule_shifts
  add column effective_start_date date,
  add column effective_end_date date;

-- End the old version and optionally create its replacement in one transaction.
-- Invoker permissions keep the existing edit_schedule RLS in force.
create function public.change_recurring_shift(
  shift_id uuid,
  effective_date date,
  replacement jsonb default null
) returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  original public.schedule_shifts;
  next_shift public.schedule_shifts;
  template public.schedule_templates;
  next_id uuid;
  household_today date;
begin
  if effective_date is null then
    raise exception 'Choose an effective date.';
  end if;

  select * into original
  from public.schedule_shifts
  where id = shift_id
  for update;

  if not found or (original.effective_end_date is not null
      and (replacement is not null or original.effective_end_date < effective_date)) then
    raise exception 'This shift is no longer editable or you do not have permission.';
  end if;

  select * into strict template
  from public.schedule_templates
  where id = original.schedule_template_id;

  select (now() at time zone timezone)::date into strict household_today
  from public.households
  where id = public.household_id_for_caregiver(template.caregiver_id);

  if effective_date < household_today then
    raise exception 'Choose today or a future effective date.';
  end if;

  if not template.active or (template.effective_end_date is not null and effective_date > template.effective_end_date) then
    raise exception 'This recurring schedule has already ended.';
  end if;

  update public.schedule_shifts
  set effective_end_date = effective_date - 1
  where id = original.id;

  if not found then
    raise exception 'You do not have permission to change this recurring shift.';
  end if;

  if replacement is not null then
    if effective_date < greatest(template.effective_start_date, original.effective_start_date) then
      raise exception 'Choose an effective date on or after the shift starts.';
    end if;

    next_shift := jsonb_populate_record(original, replacement);
    insert into public.schedule_shifts (
      schedule_template_id, day_of_week, monthly_day, monthly_week, start_time, end_time,
      break_minutes, paid_break, counts_toward_guaranteed_hours, paid_if_family_canceled,
      default_category, notes, effective_start_date
    ) values (
      original.schedule_template_id, next_shift.day_of_week, next_shift.monthly_day,
      next_shift.monthly_week, next_shift.start_time, next_shift.end_time, next_shift.break_minutes,
      next_shift.paid_break, next_shift.counts_toward_guaranteed_hours, next_shift.paid_if_family_canceled,
      next_shift.default_category, next_shift.notes, effective_date
    ) returning id into next_id;

    -- A date-specific exception still refers to the replacement if the
    -- recurrence pattern did not move. Keep historical exceptions on the old row.
    if row(original.day_of_week, original.monthly_day, original.monthly_week)
        is not distinct from row(next_shift.day_of_week, next_shift.monthly_day, next_shift.monthly_week) then
      update public.schedule_exceptions
      set original_schedule_shift_id = next_id
      where caregiver_id = template.caregiver_id
        and original_schedule_shift_id = original.id
        and date >= effective_date;
    end if;
  end if;

  return coalesce(next_id, original.id);
end;
$$;

revoke execute on function public.change_recurring_shift(uuid, date, jsonb) from public;
grant execute on function public.change_recurring_shift(uuid, date, jsonb) to authenticated;
