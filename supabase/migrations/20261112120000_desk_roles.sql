-- Desk roles for dentist and patient logins.
-- Passwords are not stored here. The API inserts those accounts at runtime.
-- Row level security stays on. anon and authenticated receive no grants.

do $role$
declare
  v_name text;
begin
  for v_name in
    select conname
    from pg_constraint
    where conrelid = 'public.staff_users'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%role%'
  loop
    execute format('alter table public.staff_users drop constraint %I', v_name);
  end loop;
end
$role$;

alter table public.staff_users
  add constraint staff_users_role_check
  check (role in ('admin', 'receptionist', 'dentist', 'patient'));

alter table public.doctors
  add column if not exists user_id uuid references public.staff_users (id);

alter table public.patients
  add column if not exists user_id uuid references public.staff_users (id);

create unique index if not exists doctors_user_id_unique
  on public.doctors (user_id) where user_id is not null;

create unique index if not exists patients_user_id_unique
  on public.patients (user_id) where user_id is not null;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
