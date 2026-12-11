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
