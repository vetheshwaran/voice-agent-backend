-- Paste this whole file into Supabase Dashboard > SQL Editor and click Run (runs as the postgres owner).
-- It applies the three migrations that are missing from the live database.

-- ===== supabase/migrations/20261119120000_patient_ids.sql =====
-- Give patients short spoken IDs and keep the patient list limited to non-identifying fields.
begin;

update public.patients
set patient_code = 'legacy-' || id::text;

with numbered as (
  select id, row_number() over (order by created_at, id) as patient_number
  from public.patients
)
update public.patients p
set patient_code = 'SH' || case
  when n.patient_number <= 9999 then lpad(n.patient_number::text, 4, '0')
  else (n.patient_number + 1)::text
end
from numbered n
where n.id = p.id;

select setval(
  'public.patient_code_seq',
  greatest((select count(*) from public.patients), 1),
  (select count(*) > 0 from public.patients)
);

create or replace function public.normalize_patient_code()
returns trigger
language plpgsql
as $$
declare
  v_patient_number bigint;
begin
  -- Existing installations still have the original upsert_patient function,
  -- which passes PT- plus the sequence value. Convert that value to the new ID.
  if new.patient_code ~ '^PT-[0-9]+$' then
    v_patient_number := substring(new.patient_code from 4)::bigint;
    new.patient_code := 'SH' || case
      when v_patient_number <= 9999 then lpad(v_patient_number::text, 4, '0')
      else (v_patient_number + 1)::text
    end;
  end if;
  return new;
end;
$$;

create trigger patients_normalize_patient_code
before insert on public.patients
for each row execute function public.normalize_patient_code();

commit;

-- ===== supabase/migrations/20261119121500_doctor_availability_commands.sql =====
alter table public.doctors
  add column if not exists availability_phone text;

alter table public.doctors
  add constraint doctors_availability_phone_e164
  check (availability_phone is null or availability_phone ~ '^\+[1-9][0-9]{7,14}$');

create unique index if not exists doctors_availability_phone_unique
  on public.doctors (availability_phone)
  where availability_phone is not null;

create table public.doctor_availability_blocks (
  id uuid primary key default gen_random_uuid(),
  doctor_id uuid not null references public.doctors (id) on delete cascade,
  exception_date date not null,
  start_time time,
  end_time time,
  source text not null check (source in ('voice', 'whatsapp')),
  source_event_key text not null,
  created_by_phone text not null,
  created_at timestamptz not null default now(),
  constraint doctor_availability_block_time check (
    (start_time is null and end_time is null) or
    (start_time is not null and end_time is not null and start_time < end_time)
  )
);

create index doctor_availability_blocks_doctor_date_idx
  on public.doctor_availability_blocks (doctor_id, exception_date);

create unique index doctor_availability_blocks_unique
  on public.doctor_availability_blocks (
    doctor_id,
    exception_date,
    coalesce(start_time, time '00:00'),
    coalesce(end_time, time '24:00')
  );

create table public.doctor_availability_commands (
  id uuid primary key default gen_random_uuid(),
  doctor_id uuid not null references public.doctors (id) on delete cascade,
  source text not null check (source in ('voice', 'whatsapp')),
  event_key text not null,
  command_text text not null,
  response_text text not null,
  created_at timestamptz not null default now(),
  unique (source, event_key)
);

create or replace function public.list_doctor_slots(
  p_doctor_id uuid,
  p_date date
) returns jsonb
language plpgsql
stable
as $$
declare
  v_doctor public.doctors;
  v_open time;
  v_close time;
  v_result jsonb;
begin
  select * into v_doctor from public.doctors where id = p_doctor_id;
  if not found then
    raise exception 'Dentist not found';
  end if;

  if v_doctor.availability_status <> 'available' then
    return '[]'::jsonb;
  end if;

  select start_time, end_time into v_open, v_close
  from public.doctor_weekly_hours
  where doctor_id = p_doctor_id and weekday = extract(dow from p_date)::int;

  if not found then
    return '[]'::jsonb;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'start_time', to_char(slot.start_time, 'HH24:MI'),
    'end_time', to_char(slot.end_time, 'HH24:MI')
  ) order by slot.start_time), '[]'::jsonb)
  into v_result
  from (
    select
      (v_open + make_interval(mins => v_doctor.slot_minutes * g))::time as start_time,
      (v_open + make_interval(mins => v_doctor.slot_minutes * (g + 1)))::time as end_time
    from generate_series(
      0,
      (extract(epoch from (v_close - v_open)) / 60 / v_doctor.slot_minutes)::int - 1
    ) as g
  ) as slot
  where not exists (
    select 1
    from public.appointments a
    where a.doctor_id = p_doctor_id
      and a.appointment_date = p_date
      and a.appointment_status <> 'cancelled'
      and a.start_time < slot.end_time
      and a.end_time > slot.start_time
  )
  and not exists (
    select 1
    from public.doctor_availability_blocks b
    where b.doctor_id = p_doctor_id
      and b.exception_date = p_date
      and slot.start_time < coalesce(b.end_time, time '24:00')
      and slot.end_time > coalesce(b.start_time, time '00:00')
  );

  return v_result;
end;
$$;

create or replace function public.guard_doctor_availability_block()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' and
     (new.doctor_id, new.appointment_date, new.start_time, new.end_time)
       is not distinct from
     (old.doctor_id, old.appointment_date, old.start_time, old.end_time) then
    return new;
  end if;

  if new.appointment_status <> 'cancelled' and exists (
    select 1
    from public.doctor_availability_blocks b
    where b.doctor_id = new.doctor_id
      and b.exception_date = new.appointment_date
      and new.start_time < coalesce(b.end_time, time '24:00')
      and new.end_time > coalesce(b.start_time, time '00:00')
  ) then
    raise exception 'This dentist is unavailable during that time';
  end if;

  return new;
end;
$$;

create trigger appointments_respect_doctor_availability_blocks
  before insert or update of doctor_id, appointment_date, start_time, end_time
  on public.appointments
  for each row execute function public.guard_doctor_availability_block();

alter function public.list_doctor_slots(uuid, date) set search_path = public;

revoke all on public.doctor_availability_blocks from anon, authenticated;
revoke all on public.doctor_availability_commands from anon, authenticated;
grant select, insert, update, delete on public.doctor_availability_blocks to clinic_api;
grant select, insert on public.doctor_availability_commands to clinic_api;

-- ===== supabase/migrations/20261120120000_single_desk_login_and_desk_leave.sql =====
-- Dentists no longer have their own desk login. The clinic admin/reception
-- account manages everything; dentists report leave by WhatsApp or voice call,
-- or reception records it from the Dentists page ("desk" source).

begin;

-- Allow leave recorded by reception from the desk.
alter table public.doctor_availability_blocks
  drop constraint if exists doctor_availability_blocks_source_check;
alter table public.doctor_availability_blocks
  add constraint doctor_availability_blocks_source_check
  check (source in ('voice', 'whatsapp', 'desk'));

alter table public.doctor_availability_commands
  drop constraint if exists doctor_availability_commands_source_check;
alter table public.doctor_availability_commands
  add constraint doctor_availability_commands_source_check
  check (source in ('voice', 'whatsapp', 'desk'));

-- Remove separate dentist logins. Doctor records, appointments and history stay.
update public.doctors
set user_id = null
where user_id in (select id from public.staff_users where role = 'dentist');

delete from public.staff_users where role = 'dentist';

commit;

