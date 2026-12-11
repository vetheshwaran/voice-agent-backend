-- Dental clinic operational schema.
-- The API role is created outside this file so its password is not committed.
-- Row level security is on and anon/authenticated have no grants. The backend connects as clinic_api.

create extension if not exists pgcrypto;
create extension if not exists btree_gist;
create extension if not exists citext;

create sequence if not exists patient_code_seq;
create sequence if not exists appointment_code_seq;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table public.staff_users (
  id uuid primary key default gen_random_uuid(),
  email citext not null unique,
  password_hash text not null,
  full_name text not null,
  role text not null check (role in ('admin', 'receptionist')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.patients (
  id uuid primary key default gen_random_uuid(),
  patient_code text not null unique,
  full_name text not null,
  phone_number text not null unique,
  email text,
  consent_calls boolean not null default false,
  consent_calls_at timestamptz,
  consent_whatsapp boolean not null default false,
  consent_whatsapp_at timestamptz,
  consent_recording boolean not null default false,
  consent_recording_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint patients_phone_e164 check (phone_number ~ '^\+[1-9][0-9]{7,14}$')
);

create table public.doctors (
  id uuid primary key default gen_random_uuid(),
  doctor_name text not null,
  specialization text not null,
  email text,
  google_calendar_id text not null default 'primary',
  availability_status text not null default 'available' check (availability_status in ('available', 'unavailable')),
  slot_minutes integer not null default 30 check (slot_minutes in (15, 20, 30, 45, 60)),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.doctor_weekly_hours (
  id uuid primary key default gen_random_uuid(),
  doctor_id uuid not null references public.doctors (id) on delete cascade,
  weekday smallint not null check (weekday between 0 and 6),
  start_time time not null,
  end_time time not null,
  constraint doctor_weekly_hours_order check (start_time < end_time),
  constraint doctor_weekly_hours_one_window unique (doctor_id, weekday)
);

create table public.doctor_credentials (
  doctor_id uuid primary key references public.doctors (id) on delete cascade,
  refresh_token_ciphertext text not null,
  access_token_ciphertext text,
  token_expiry timestamptz,
  updated_at timestamptz not null default now()
);

create table public.appointments (
  id uuid primary key default gen_random_uuid(),
  appointment_code text not null unique,
  patient_id uuid not null references public.patients (id),
  doctor_id uuid not null references public.doctors (id),
  appointment_date date not null,
  start_time time not null,
  end_time time not null,
  service_type text not null,
  appointment_status text not null check (appointment_status in (
    'pending', 'confirmed', 'rescheduled', 'cancelled', 'completed', 'no_show'
  )),
  google_calendar_event_id text,
  calendar_sync_status text not null default 'pending' check (calendar_sync_status in (
    'pending', 'synced', 'failed', 'not_required'
  )),
  calendar_sync_error text,
  booking_source text not null check (booking_source in (
    'inbound_voice', 'outbound_voice', 'dashboard', 'api'
  )),
  call_session_id text,
  idempotency_key text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint appointments_time_order check (start_time < end_time),
  constraint appointments_no_double_book exclude using gist (
    doctor_id with =,
    tstzrange(
      (appointment_date::timestamp + start_time) at time zone 'Asia/Kolkata',
      (appointment_date::timestamp + end_time) at time zone 'Asia/Kolkata',
      '[)'
    ) with &&
  ) where (appointment_status <> 'cancelled')
);

create table public.call_logs (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid references public.patients (id),
  call_session_id text not null,
  interaction_id text,
  phone_number text not null,
  call_type text not null check (call_type in ('inbound', 'outbound')),
  call_status text not null,
  call_duration numeric(10, 2),
  conversation_summary text,
  call_outcome text,
  purpose text,
  transcript jsonb,
  final_variables jsonb,
  created_at timestamptz not null default now(),
  constraint call_logs_session_unique unique (call_session_id, call_type)
);

create table public.follow_ups (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patients (id),
  appointment_id uuid references public.appointments (id),
  follow_up_type text not null check (follow_up_type in (
    'reminder', 'post_visit', 'callback', 'receptionist', 'feedback'
  )),
  scheduled_at timestamptz not null,
  status text not null default 'scheduled' check (status in (
    'scheduled', 'dialing', 'completed', 'cancelled', 'failed'
  )),
  notes text,
  completed_at timestamptz,
  attempt_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patients (id),
  appointment_id uuid references public.appointments (id),
  notification_channel text not null check (notification_channel in ('whatsapp')),
  template_kind text not null,
  message_status text not null check (message_status in (
    'queued', 'sent', 'delivered', 'read', 'failed'
  )),
  provider_message_id text,
  error_detail text,
  sent_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.agent_sessions (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid references public.patients (id),
  call_session_id text not null,
  agent_type text not null check (agent_type in ('inbound', 'outbound')),
  session_status text not null,
  extracted_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint agent_sessions_unique unique (call_session_id, agent_type)
);

create table public.identity_verifications (
  token text primary key,
  patient_id uuid not null references public.patients (id) on delete cascade,
  call_session_id text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_type text not null,
  actor_id text,
  entity_type text not null,
  entity_id text not null,
  action text not null,
  before_data jsonb,
  after_data jsonb,
  created_at timestamptz not null default now()
);

create table public.integration_jobs (
  id uuid primary key default gen_random_uuid(),
  job_type text not null check (job_type in (
    'google_calendar_upsert', 'google_calendar_cancel', 'whatsapp_send'
  )),
  payload jsonb not null,
  status text not null default 'pending' check (status in (
    'pending', 'processing', 'succeeded', 'failed'
  )),
  attempts integer not null default 0,
  max_attempts integer not null default 8,
  run_after timestamptz not null default now(),
  last_error text,
  locked_at timestamptz,
  locked_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.dnd_entries (
  phone_number text primary key,
  reason text,
  created_at timestamptz not null default now(),
  constraint dnd_phone_e164 check (phone_number ~ '^\+[1-9][0-9]{7,14}$')
);

create table public.webhook_receipts (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  event_key text not null,
  created_at timestamptz not null default now(),
  constraint webhook_receipts_unique unique (provider, event_key)
);

create table public.outbound_campaigns (
  id uuid primary key default gen_random_uuid(),
  sarvam_campaign_id text not null unique,
  name text not null,
  status text not null,
  created_at timestamptz not null default now()
);

create table public.operation_keys (
  idempotency_key text primary key,
  result jsonb not null,
  created_at timestamptz not null default now()
);

create index doctor_weekly_hours_doctor_id_idx on public.doctor_weekly_hours (doctor_id);
create index appointments_patient_id_idx on public.appointments (patient_id);
create index appointments_doctor_date_idx on public.appointments (doctor_id, appointment_date);
create index appointments_status_date_idx on public.appointments (appointment_status, appointment_date);
create index call_logs_patient_id_idx on public.call_logs (patient_id);
create index call_logs_phone_idx on public.call_logs (phone_number);
create index call_logs_created_at_idx on public.call_logs (created_at desc);
create index follow_ups_patient_id_idx on public.follow_ups (patient_id);
create index follow_ups_appointment_id_idx on public.follow_ups (appointment_id);
create index follow_ups_due_idx on public.follow_ups (scheduled_at) where status = 'scheduled';
create index notifications_patient_id_idx on public.notifications (patient_id);
create index notifications_appointment_id_idx on public.notifications (appointment_id);
create index notifications_provider_message_idx on public.notifications (provider_message_id);
create index agent_sessions_patient_id_idx on public.agent_sessions (patient_id);
create index audit_logs_entity_idx on public.audit_logs (entity_type, entity_id, created_at desc);
create index integration_jobs_pending_idx on public.integration_jobs (run_after, created_at) where status = 'pending';
create index identity_verifications_expiry_idx on public.identity_verifications (expires_at);

create trigger staff_users_touch before update on public.staff_users
  for each row execute function public.touch_updated_at();
create trigger patients_touch before update on public.patients
  for each row execute function public.touch_updated_at();
create trigger doctors_touch before update on public.doctors
  for each row execute function public.touch_updated_at();
create trigger appointments_touch before update on public.appointments
  for each row execute function public.touch_updated_at();
create trigger follow_ups_touch before update on public.follow_ups
  for each row execute function public.touch_updated_at();
create trigger agent_sessions_touch before update on public.agent_sessions
  for each row execute function public.touch_updated_at();
create trigger integration_jobs_touch before update on public.integration_jobs
  for each row execute function public.touch_updated_at();
create trigger doctor_credentials_touch before update on public.doctor_credentials
  for each row execute function public.touch_updated_at();

create or replace function public.audit_change(
  p_actor_type text,
  p_actor_id text,
  p_entity_type text,
  p_entity_id text,
  p_action text,
  p_before jsonb,
  p_after jsonb
) returns void
language sql
as $$
  insert into public.audit_logs (actor_type, actor_id, entity_type, entity_id, action, before_data, after_data)
  values (p_actor_type, p_actor_id, p_entity_type, p_entity_id, p_action, p_before, p_after);
$$;

create or replace function public.upsert_patient(
  p_full_name text,
  p_phone text,
  p_email text,
  p_consent_calls boolean,
  p_consent_whatsapp boolean,
  p_consent_recording boolean,
  p_actor_type text,
  p_actor_id text
) returns jsonb
language plpgsql
as $$
declare
  v_existing public.patients;
  v_row public.patients;
  v_code text;
  v_patient_number bigint;
begin
  if p_full_name is null or length(trim(p_full_name)) < 2 then
    raise exception 'Patient name is required';
  end if;

  select * into v_existing from public.patients where phone_number = p_phone;
  if found then
    update public.patients
    set
      email = coalesce(email, nullif(trim(coalesce(p_email, '')), '')),
      consent_calls = consent_calls or coalesce(p_consent_calls, false),
      consent_calls_at = case
        when coalesce(p_consent_calls, false) and consent_calls_at is null then now()
        else consent_calls_at
      end,
      consent_whatsapp = consent_whatsapp or coalesce(p_consent_whatsapp, false),
      consent_whatsapp_at = case
        when coalesce(p_consent_whatsapp, false) and consent_whatsapp_at is null then now()
        else consent_whatsapp_at
      end,
      consent_recording = consent_recording or coalesce(p_consent_recording, false),
      consent_recording_at = case
        when coalesce(p_consent_recording, false) and consent_recording_at is null then now()
        else consent_recording_at
      end
    where id = v_existing.id
    returning * into v_row;

    perform public.audit_change(p_actor_type, p_actor_id, 'patients', v_row.id::text, 'update', to_jsonb(v_existing), to_jsonb(v_row));
    return jsonb_build_object('ok', true, 'created', false, 'patient', to_jsonb(v_row));
  end if;

  v_patient_number := nextval('patient_code_seq');
  v_code := 'SH' || case
    when v_patient_number <= 9999 then lpad(v_patient_number::text, 4, '0')
    else (v_patient_number + 1)::text
  end;
  insert into public.patients (
    patient_code, full_name, phone_number, email,
    consent_calls, consent_calls_at,
    consent_whatsapp, consent_whatsapp_at,
    consent_recording, consent_recording_at
  ) values (
    v_code,
    trim(p_full_name),
    p_phone,
    nullif(trim(coalesce(p_email, '')), ''),
    coalesce(p_consent_calls, false),
    case when coalesce(p_consent_calls, false) then now() else null end,
    coalesce(p_consent_whatsapp, false),
    case when coalesce(p_consent_whatsapp, false) then now() else null end,
    coalesce(p_consent_recording, false),
    case when coalesce(p_consent_recording, false) then now() else null end
  ) returning * into v_row;

  perform public.audit_change(p_actor_type, p_actor_id, 'patients', v_row.id::text, 'insert', null, to_jsonb(v_row));
  return jsonb_build_object('ok', true, 'created', true, 'patient', to_jsonb(v_row));
end;
$$;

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
  );

  return v_result;
end;
$$;

create or replace function public.enqueue_appointment_jobs(
  p_appointment_id uuid,
  p_template_kind text,
  p_calendar_job text
) returns void
language plpgsql
as $$
declare
  v_consent boolean;
begin
  insert into public.integration_jobs (job_type, payload)
  values (p_calendar_job, jsonb_build_object('appointment_id', p_appointment_id));

  select p.consent_whatsapp into v_consent
  from public.appointments a
  join public.patients p on p.id = a.patient_id
  where a.id = p_appointment_id;

  if coalesce(v_consent, false) then
    insert into public.integration_jobs (job_type, payload)
    values (
      'whatsapp_send',
      jsonb_build_object('appointment_id', p_appointment_id, 'template_kind', p_template_kind)
    );
  end if;
end;
$$;

create or replace function public.book_appointment(
  p_patient_id uuid,
  p_doctor_id uuid,
  p_appointment_date date,
  p_start_time time,
  p_service_type text,
  p_booking_source text,
  p_call_session_id text,
  p_idempotency_key text,
  p_actor_type text,
  p_actor_id text
) returns jsonb
language plpgsql
as $$
declare
  v_existing public.appointments;
  v_doctor public.doctors;
  v_open time;
  v_close time;
  v_end time;
  v_offset integer;
  v_row public.appointments;
  v_code text;
  v_patient_name text;
  v_doctor_name text;
begin
  if p_idempotency_key is not null then
    select * into v_existing from public.appointments where idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object('ok', true, 'duplicate', true, 'appointment', to_jsonb(v_existing));
    end if;
  end if;

  if p_service_type is null or length(trim(p_service_type)) < 2 then
    raise exception 'Dental service is required';
  end if;

  if p_appointment_date < (now() at time zone 'Asia/Kolkata')::date then
    raise exception 'Appointment date is in the past';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_doctor_id::text || '|' || p_appointment_date::text, 0));

  select * into v_doctor from public.doctors where id = p_doctor_id for update;
  if not found then
    raise exception 'Dentist not found';
  end if;
  if v_doctor.availability_status <> 'available' then
    raise exception 'This dentist is not accepting appointments';
  end if;

  select start_time, end_time into v_open, v_close
  from public.doctor_weekly_hours
  where doctor_id = p_doctor_id and weekday = extract(dow from p_appointment_date)::int;

  if not found then
    raise exception 'This dentist does not work on that day';
  end if;

  v_end := (p_start_time + make_interval(mins => v_doctor.slot_minutes))::time;
  v_offset := (extract(epoch from (p_start_time - v_open)) / 60)::int;
  if v_offset < 0 or v_offset % v_doctor.slot_minutes <> 0 or v_end > v_close then
    raise exception 'That time is outside the published slots';
  end if;

  v_code := 'APT-' || lpad(nextval('appointment_code_seq')::text, 6, '0');
  insert into public.appointments (
    appointment_code, patient_id, doctor_id, appointment_date, start_time, end_time,
    service_type, appointment_status, booking_source, call_session_id, idempotency_key
  ) values (
    v_code, p_patient_id, p_doctor_id, p_appointment_date, p_start_time, v_end,
    trim(p_service_type), 'confirmed', p_booking_source, p_call_session_id, p_idempotency_key
  ) returning * into v_row;

  perform public.enqueue_appointment_jobs(v_row.id, 'confirmation', 'google_calendar_upsert');
  perform public.audit_change(p_actor_type, p_actor_id, 'appointments', v_row.id::text, 'insert', null, to_jsonb(v_row));

  select full_name into v_patient_name from public.patients where id = p_patient_id;
  v_doctor_name := v_doctor.doctor_name;

  return jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'appointment', to_jsonb(v_row),
    'spoken', format(
      'Your appointment %s is confirmed with %s on %s at %s for %s.',
      v_row.appointment_code,
      v_doctor_name,
      to_char(v_row.appointment_date, 'DD Mon YYYY'),
      to_char(v_row.start_time, 'HH12:MI AM'),
      v_row.service_type
    )
  );
exception
  when exclusion_violation then
    raise exception 'That dentist already has an appointment at this time';
end;
$$;

create or replace function public.reschedule_appointment(
  p_appointment_id uuid,
  p_appointment_date date,
  p_start_time time,
  p_idempotency_key text,
  p_actor_type text,
  p_actor_id text
) returns jsonb
language plpgsql
as $$
declare
  v_saved jsonb;
  v_row public.appointments;
  v_before public.appointments;
  v_doctor public.doctors;
  v_open time;
  v_close time;
  v_end time;
  v_offset integer;
  v_result jsonb;
begin
  if p_idempotency_key is not null then
    select result into v_saved from public.operation_keys where idempotency_key = p_idempotency_key;
    if found then
      return v_saved;
    end if;
  end if;

  select * into v_before from public.appointments where id = p_appointment_id for update;
  if not found then
    raise exception 'Appointment not found';
  end if;
  if v_before.appointment_status in ('cancelled', 'completed') then
    raise exception 'This appointment can no longer be rescheduled';
  end if;
  if p_appointment_date < (now() at time zone 'Asia/Kolkata')::date then
    raise exception 'Appointment date is in the past';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_before.doctor_id::text || '|' || p_appointment_date::text, 0));

  select * into v_doctor from public.doctors where id = v_before.doctor_id;
  if v_doctor.availability_status <> 'available' then
    raise exception 'This dentist is not accepting appointments';
  end if;

  select start_time, end_time into v_open, v_close
  from public.doctor_weekly_hours
  where doctor_id = v_before.doctor_id and weekday = extract(dow from p_appointment_date)::int;
  if not found then
    raise exception 'This dentist does not work on that day';
  end if;

  v_end := (p_start_time + make_interval(mins => v_doctor.slot_minutes))::time;
  v_offset := (extract(epoch from (p_start_time - v_open)) / 60)::int;
  if v_offset < 0 or v_offset % v_doctor.slot_minutes <> 0 or v_end > v_close then
    raise exception 'That time is outside the published slots';
  end if;

  update public.appointments
  set
    appointment_date = p_appointment_date,
    start_time = p_start_time,
    end_time = v_end,
    appointment_status = 'rescheduled',
    calendar_sync_status = 'pending',
    calendar_sync_error = null
  where id = p_appointment_id
  returning * into v_row;

  perform public.enqueue_appointment_jobs(v_row.id, 'reschedule', 'google_calendar_upsert');
  perform public.audit_change(p_actor_type, p_actor_id, 'appointments', v_row.id::text, 'reschedule', to_jsonb(v_before), to_jsonb(v_row));

  v_result := jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'appointment', to_jsonb(v_row),
    'spoken', format(
      'Appointment %s is now on %s at %s.',
      v_row.appointment_code,
      to_char(v_row.appointment_date, 'DD Mon YYYY'),
      to_char(v_row.start_time, 'HH12:MI AM')
    )
  );
  if p_idempotency_key is not null then
    insert into public.operation_keys (idempotency_key, result) values (p_idempotency_key, v_result);
  end if;
  return v_result;
exception
  when exclusion_violation then
    raise exception 'That dentist already has an appointment at this time';
end;
$$;

create or replace function public.cancel_appointment(
  p_appointment_id uuid,
  p_actor_type text,
  p_actor_id text
) returns jsonb
language plpgsql
as $$
declare
  v_before public.appointments;
  v_row public.appointments;
begin
  select * into v_before from public.appointments where id = p_appointment_id for update;
  if not found then
    raise exception 'Appointment not found';
  end if;
  if v_before.appointment_status = 'cancelled' then
    return jsonb_build_object('ok', true, 'duplicate', true, 'appointment', to_jsonb(v_before), 'spoken', 'This appointment is already cancelled.');
  end if;
  if v_before.appointment_status = 'completed' then
    raise exception 'A completed visit cannot be cancelled';
  end if;

  update public.appointments
  set appointment_status = 'cancelled', calendar_sync_status = 'pending', calendar_sync_error = null
  where id = p_appointment_id
  returning * into v_row;

  perform public.enqueue_appointment_jobs(v_row.id, 'cancellation', 'google_calendar_cancel');
  perform public.audit_change(p_actor_type, p_actor_id, 'appointments', v_row.id::text, 'cancel', to_jsonb(v_before), to_jsonb(v_row));

  return jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'appointment', to_jsonb(v_row),
    'spoken', format('Appointment %s has been cancelled.', v_row.appointment_code)
  );
end;
$$;

create or replace function public.claim_integration_job(p_worker text)
returns jsonb
language plpgsql
as $$
declare
  v_job public.integration_jobs;
begin
  update public.integration_jobs
  set status = 'pending', locked_at = null, locked_by = null
  where status = 'processing' and locked_at < now() - interval '5 minutes';

  select * into v_job
  from public.integration_jobs
  where status = 'pending' and run_after <= now()
  order by run_after, created_at
  for update skip locked
  limit 1;

  if not found then
    return null;
  end if;

  update public.integration_jobs
  set status = 'processing', locked_at = now(), locked_by = p_worker, attempts = attempts + 1
  where id = v_job.id
  returning * into v_job;

  return to_jsonb(v_job);
end;
$$;

create or replace function public.finish_integration_job(
  p_job_id uuid,
  p_ok boolean,
  p_error text
) returns void
language plpgsql
as $$
declare
  v_job public.integration_jobs;
begin
  select * into v_job from public.integration_jobs where id = p_job_id for update;
  if not found then
    return;
  end if;

  if p_ok then
    update public.integration_jobs
    set status = 'succeeded', last_error = null, locked_at = null, locked_by = null
    where id = p_job_id;
    return;
  end if;

  if v_job.attempts >= v_job.max_attempts then
    update public.integration_jobs
    set status = 'failed', last_error = p_error, locked_at = null, locked_by = null
    where id = p_job_id;
  else
    update public.integration_jobs
    set
      status = 'pending',
      last_error = p_error,
      locked_at = null,
      locked_by = null,
      run_after = now() + (power(2, least(v_job.attempts, 6))::text || ' minutes')::interval
    where id = p_job_id;
  end if;
end;
$$;

create or replace function public.accept_webhook(p_provider text, p_event_key text)
returns boolean
language plpgsql
as $$
declare
  v_inserted integer;
begin
  insert into public.webhook_receipts (provider, event_key)
  values (p_provider, p_event_key)
  on conflict (provider, event_key) do nothing;
  get diagnostics v_inserted = row_count;
  return v_inserted = 1;
end;
$$;

alter table public.staff_users enable row level security;
alter table public.patients enable row level security;
alter table public.doctors enable row level security;
alter table public.doctor_weekly_hours enable row level security;
alter table public.doctor_credentials enable row level security;
alter table public.appointments enable row level security;
alter table public.call_logs enable row level security;
alter table public.follow_ups enable row level security;
alter table public.notifications enable row level security;
alter table public.agent_sessions enable row level security;
alter table public.identity_verifications enable row level security;
alter table public.audit_logs enable row level security;
alter table public.integration_jobs enable row level security;
alter table public.dnd_entries enable row level security;
alter table public.webhook_receipts enable row level security;
alter table public.outbound_campaigns enable row level security;
alter table public.operation_keys enable row level security;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;

alter function public.touch_updated_at() set search_path = public;
alter function public.audit_change(text, text, text, text, text, jsonb, jsonb) set search_path = public;
alter function public.upsert_patient(text, text, text, boolean, boolean, boolean, text, text) set search_path = public;
alter function public.list_doctor_slots(uuid, date) set search_path = public;
alter function public.enqueue_appointment_jobs(uuid, text, text) set search_path = public;
alter function public.book_appointment(uuid, uuid, date, time, text, text, text, text, text, text) set search_path = public;
alter function public.reschedule_appointment(uuid, date, time, text, text, text) set search_path = public;
alter function public.cancel_appointment(uuid, text, text) set search_path = public;
alter function public.claim_integration_job(text) set search_path = public;
alter function public.finish_integration_job(uuid, boolean, text) set search_path = public;
alter function public.accept_webhook(text, text) set search_path = public;
