import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { config } from "./config.js";
import { asDate, asTime, dbError, HttpError, sql } from "./db.js";
import { hoursLabel, namesMatch, presentClientCall, reminderScheduledAt, toE164 } from "./domain.js";

type Row = Record<string, unknown>;

function asJson(value: unknown) {
  return sql.json(JSON.parse(JSON.stringify(value ?? null)) as never);
}

function first<T>(rows: T[], message = "Record not found"): T {
  const row = rows[0];
  if (!row) throw new HttpError(404, message);
  return row;
}

export async function bootstrapStaff() {
  const rows = await sql<{ count: string }[]>`select count(*)::text as count from staff_users`;
  if (rows[0]?.count !== "0") return;
  if (!config.STAFF_BOOTSTRAP_EMAIL || !config.STAFF_BOOTSTRAP_PASSWORD) return;
  const passwordHash = await bcrypt.hash(config.STAFF_BOOTSTRAP_PASSWORD, 12);
  await sql`
    insert into staff_users (email, password_hash, full_name, role)
    values (${config.STAFF_BOOTSTRAP_EMAIL}, ${passwordHash}, ${config.STAFF_BOOTSTRAP_NAME}, 'admin')
  `;
}

export function deskRole(role: string): "reception" | "dentist" | "patient" {
  // Dentists do not have their own desk login. The clinic admin/reception login
  // manages them, and dentists send leave by WhatsApp or voice call.
  if (role === "dentist") throw new HttpError(403, "Dentists do not sign in to the desk. Use the clinic admin login.");
  if (role === "patient") return role;
  if (role === "admin" || role === "receptionist" || role === "reception") return "reception";
  throw new HttpError(403, "This account cannot sign in to the desk");
}

export async function login(email: string, password: string) {
  const rows = await sql<Row[]>`
    select s.id, s.email, s.password_hash, s.full_name, s.role, d.id as doctor_id, p.id as patient_id
    from staff_users s
    left join doctors d on d.user_id = s.id
    left join patients p on p.user_id = s.id
    where s.email = ${email}
  `;
  const staff = rows[0];
  if (!staff) throw new HttpError(401, "Email or password is incorrect");
  const ok = await bcrypt.compare(password, String(staff.password_hash));
  if (!ok) throw new HttpError(401, "Email or password is incorrect");
  return {
    id: String(staff.id),
    email: String(staff.email),
    role: deskRole(String(staff.role)),
    full_name: String(staff.full_name),
    doctor_id: staff.doctor_id ? String(staff.doctor_id) : null,
    patient_id: staff.patient_id ? String(staff.patient_id) : null,
  };
}

export async function upsertPatient(input: {
  fullName: string;
  phone: string;
  email?: string | null;
  consentCalls?: boolean;
  consentWhatsapp?: boolean;
  consentRecording?: boolean;
  actorType: string;
  actorId: string;
}) {
  const phone = toE164(input.phone);
  const rows = await sql<{ result: Row }[]>`
    select public.upsert_patient(
      ${input.fullName}, ${phone}, ${input.email ?? null},
      ${input.consentCalls ?? false}, ${input.consentWhatsapp ?? false}, ${input.consentRecording ?? false},
      ${input.actorType}, ${input.actorId}
    ) as result
  `;
  return first(rows).result;
}

export async function updatePatient(
  id: string,
  patch: { fullName?: string; email?: string | null; consentCalls?: boolean; consentWhatsapp?: boolean; consentRecording?: boolean },
  actor: { type: string; id: string },
) {
  const before = first(await sql<Row[]>`select * from patients where id = ${id}::uuid`, "Patient not found");
  const email = (patch.email === undefined ? before.email : patch.email) as string | null;
  const rows = await sql<Row[]>`
    update patients set
      full_name = coalesce(${patch.fullName ?? null}, full_name),
      email = ${email},
      consent_calls = coalesce(${patch.consentCalls ?? null}, consent_calls),
      consent_calls_at = case when ${patch.consentCalls ?? false} and consent_calls_at is null then now() else consent_calls_at end,
      consent_whatsapp = coalesce(${patch.consentWhatsapp ?? null}, consent_whatsapp),
      consent_whatsapp_at = case when ${patch.consentWhatsapp ?? false} and consent_whatsapp_at is null then now() else consent_whatsapp_at end,
      consent_recording = coalesce(${patch.consentRecording ?? null}, consent_recording),
      consent_recording_at = case when ${patch.consentRecording ?? false} and consent_recording_at is null then now() else consent_recording_at end
    where id = ${id}::uuid
    returning *
  `;
  const after = first(rows);
  await sql`select public.audit_change(${actor.type}, ${actor.id}, 'patients', ${id}, 'update', ${asJson(before)}, ${asJson(after)})`;
  return after;
}

export async function getPatient(id: string) {
  return first(await sql<Row[]>`select * from patients where id = ${id}::uuid`, "Patient not found");
}

export async function getPatientHistory(id: string) {
  const patient = await getPatient(id);
  const appointments = await sql<Row[]>`
    select a.id, a.appointment_code, a.appointment_date, a.start_time, a.service_type,
      a.appointment_status, d.doctor_name
    from appointments a join doctors d on d.id = a.doctor_id
    where a.patient_id = ${id}::uuid
    order by a.appointment_date desc, a.start_time desc
  `;
  return { patient, appointments };
}

export async function findPatientByPhone(phone: string) {
  const rows = await sql<Row[]>`select * from patients where phone_number = ${toE164(phone)}`;
  return rows[0] ?? null;
}

export async function findPatientByCode(patientCode: string) {
  const normalized = patientCode.trim().toUpperCase();
  const rows = await sql<Row[]>`select * from patients where patient_code = ${normalized}`;
  return rows[0] ?? null;
}

export async function searchPatients(query: string) {
  const like = `%${query.trim()}%`;
  return sql<Row[]>`
    select p.id, p.patient_code,
      (select f.status
       from follow_ups f
       where f.patient_id = p.id
       order by f.created_at desc, f.scheduled_at desc
       limit 1) as follow_up_status
    from patients p
    where p.full_name ilike ${like} or p.phone_number ilike ${like} or p.patient_code ilike ${like}
    order by p.created_at desc
    limit 100
  `;
}

function hourWindows(value: unknown) {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as { weekday?: unknown; start_time?: unknown; end_time?: unknown };
    return [{ weekday: Number(row.weekday), start_time: String(row.start_time ?? ""), end_time: String(row.end_time ?? "") }];
  });
}

export async function listDoctors(includeUnavailable = false) {
  const rows = await sql<Row[]>`
    select distinct on (regexp_replace(lower(trim(d.doctor_name)), '^dr\\.?\\s*', ''))
      d.id, d.doctor_name, d.specialization, d.email, d.availability_phone, d.google_calendar_id,
      d.availability_status, d.slot_minutes, d.created_at,
      coalesce(
        jsonb_agg(
          jsonb_build_object(
            'weekday', h.weekday,
            'start_time', to_char(h.start_time, 'HH24:MI'),
            'end_time', to_char(h.end_time, 'HH24:MI')
          )
          order by h.weekday
        ) filter (where h.id is not null),
        '[]'::jsonb
      ) as weekly_hours,
      coalesce((
        select jsonb_agg(jsonb_build_object(
          'date', b.exception_date,
          'start_time', b.start_time,
          'end_time', b.end_time
        ) order by b.exception_date, b.start_time)
        from doctor_availability_blocks b
        where b.doctor_id = d.id and b.exception_date >= (now() at time zone 'Asia/Kolkata')::date
      ), '[]'::jsonb) as upcoming_availability_blocks
    from doctors d
    left join doctor_weekly_hours h on h.doctor_id = d.id
    where (${includeUnavailable}::boolean or d.availability_status = 'available')
    group by d.id
    order by regexp_replace(lower(trim(d.doctor_name)), '^dr\\.?\\s*', ''),
      (d.availability_status = 'available') desc, d.created_at
  `;
  return rows.map((row) => {
    const { weekly_hours, ...doctor } = row;
    const saved: Row = { ...doctor, hours: hoursLabel(hourWindows(weekly_hours)) };
    return saved;
  });
}

export async function setDoctorAvailability(id: string, availability: "available" | "unavailable", actor: { type: string; id: string }) {
  return sql.begin(async (tx) => {
    const beforeRows = await tx<Row[]>`select * from doctors where id = ${id}::uuid`;
    const before = first(beforeRows, "Dentist not found");
    const after = first(await tx<Row[]>`
      update doctors set availability_status = ${availability}
      where id = ${id}::uuid returning *
    `);
    if (before.availability_status !== availability) {
      await tx`select public.audit_change(${actor.type}, ${actor.id}, 'doctors', ${id}, 'availability', ${asJson(before)}, ${asJson(after)})`;
    }
    return after;
  });
}

export async function setDoctorAvailabilityPhone(id: string, phone: string | null, actor: { type: string; id: string }) {
  let normalized: string | null = null;
  if (phone?.trim()) {
    try {
      normalized = toE164(phone);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Enter a valid doctor phone number");
    }
  }
  return sql.begin(async (tx) => {
    const before = first(await tx<Row[]>`select * from doctors where id = ${id}::uuid`, "Dentist not found");
    const after = first(await tx<Row[]>`
      update doctors set availability_phone = ${normalized}
      where id = ${id}::uuid returning *
    `);
    if (before.availability_phone !== normalized) {
      await tx`select public.audit_change(${actor.type}, ${actor.id}, 'doctors', ${id}, 'availability_phone', ${asJson(before)}, ${asJson(after)})`;
    }
    return after;
  });
}

export async function saveDentist(input: {
  doctorName: string;
  specialization: string;
  email?: string | null;
  googleCalendarId?: string;
  slotMinutes?: number;
  startTime?: string;
  endTime?: string;
}) {
  const name = input.doctorName.trim();
  const start = input.startTime ?? "10:00";
  const end = input.endTime ?? "17:00";
  if (start >= end) throw new HttpError(400, "End time must be after start time");
  return sql.begin(async (tx) => {
    const existing = await tx<Row[]>`
      select * from doctors
      where regexp_replace(lower(trim(doctor_name)), '^dr\\.?\\s*', '') = regexp_replace(lower(trim(${name})), '^dr\\.?\\s*', '')
      order by created_at
      limit 1
    `;
    const current = existing[0];
    const saved = current
      ? first(await tx<Row[]>`
          update doctors set
            specialization = ${input.specialization},
            email = ${input.email ?? null},
            slot_minutes = ${input.slotMinutes ?? 30},
            availability_status = 'available'
          where id = ${String(current.id)}::uuid
          returning *
        `)
      : first(await tx<Row[]>`
          insert into doctors (doctor_name, specialization, email, google_calendar_id, slot_minutes)
          values (
            ${name}, ${input.specialization}, ${input.email ?? null},
            ${input.googleCalendarId || "primary"}, ${input.slotMinutes ?? 30}
          )
          returning *
        `);
    const doctorId = String(saved.id);
    await tx`delete from doctor_weekly_hours where doctor_id = ${doctorId}::uuid and weekday in (0, 6)`;
    for (const weekday of [1, 2, 3, 4, 5]) {
      await tx`
        insert into doctor_weekly_hours (doctor_id, weekday, start_time, end_time)
        values (${doctorId}::uuid, ${weekday}, ${start}::time, ${end}::time)
        on conflict (doctor_id, weekday) do update
          set start_time = excluded.start_time, end_time = excluded.end_time
      `;
    }
    return { ...saved, hours: `Mon–Fri ${start.slice(0, 5)}–${end.slice(0, 5)}` };
  });
}

export async function removeDoctor(id: string, actor: { type: string; id: string }) {
  return sql.begin(async (tx) => {
    const before = (await tx<Row[]>`
      select * from doctors where id = ${id}::uuid and availability_status = 'available' for update
    `)[0];
    if (!before) throw new HttpError(404, "Dentist not found");
    const blocking = await tx<{ count: string }[]>`
      select count(*)::text as count
      from appointments
      where doctor_id = ${id}::uuid
        and appointment_status <> 'cancelled'
        and (appointment_date::timestamp + end_time) > (timezone('Asia/Kolkata', now()))
    `;
    if (Number(blocking[0]?.count ?? "0") > 0) {
      throw new HttpError(409, "This dentist has an upcoming appointment. Cancel it before removing them.");
    }
    const after = first(await tx<Row[]>`
      update doctors set availability_status = 'unavailable' where id = ${id}::uuid returning *
    `);
    await tx`select public.audit_change(${actor.type}, ${actor.id}, 'doctors', ${id}, 'remove', ${asJson(before)}, ${asJson(after)})`;
    return { ok: true };
  });
}

export async function setDoctorHours(doctorId: string, weekday: number, startTime: string, endTime: string) {
  const rows = await sql<Row[]>`
    insert into doctor_weekly_hours (doctor_id, weekday, start_time, end_time)
    values (${doctorId}::uuid, ${weekday}, ${startTime}::time, ${endTime}::time)
    on conflict (doctor_id, weekday) do update set start_time = excluded.start_time, end_time = excluded.end_time
    returning *
  `;
  return first(rows);
}

export async function listHours(doctorId: string) {
  return sql<Row[]>`select * from doctor_weekly_hours where doctor_id = ${doctorId}::uuid order by weekday`;
}

export async function slots(doctorId: string, date: string) {
  const rows = await sql<{ result: unknown }[]>`select public.list_doctor_slots(${doctorId}::uuid, ${date}::date) as result`;
  return first(rows).result;
}

export async function confirmSpokenBooking(input: {
  phone: string;
  callSessionId: string;
  fullName: string;
  date: string;
  startTime: string;
  serviceType: string;
  doctorName?: string | null;
  consentWhatsapp?: boolean;
  source: "inbound_voice" | "outbound_voice";
}) {
  const existing = await sql<Row[]>`
    select * from appointments
    where call_session_id = ${input.callSessionId}
      and appointment_status <> 'cancelled'
    limit 1
  `;
  if (existing[0]) {
    return { ok: true, duplicate: true, appointment: existing[0], patientId: String(existing[0].patient_id) };
  }
  const known = await findPatientByPhone(input.phone);
  if (known && !namesMatch(String(known.full_name), input.fullName)) {
    throw new HttpError(403, "Please confirm the full name on this number before booking");
  }
  const doctorId = await doctorForSlot(input.date, input.startTime, input.doctorName);
  const saved = await upsertPatient({
    fullName: input.fullName,
    phone: input.phone,
    consentCalls: true,
    consentWhatsapp: input.consentWhatsapp ?? false,
    consentRecording: false,
    actorType: "voice",
    actorId: input.callSessionId,
  });
  const patientId = String((saved.patient as { id: string }).id);
  try {
    const result = await book({
      patientId,
      doctorId,
      date: input.date,
      startTime: input.startTime,
      serviceType: input.serviceType,
      source: input.source,
      callSessionId: input.callSessionId,
      idempotencyKey: `voice-book:${input.callSessionId}`,
      actorType: "voice",
      actorId: input.callSessionId,
    });
    return { ...result, patientId };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw dbError(error);
  }
}

async function doctorForSlot(date: string, startTime: string, doctorName?: string | null) {
  const doctors = doctorName ? await findDoctorByName(doctorName) : await listDoctors();
  if (doctorName && doctors.length === 0) throw new HttpError(404, "No dentist matches that name");
  const open: Row[] = [];
  for (const doctor of doctors) {
    if (String(doctor.availability_status) !== "available") continue;
    const listed = await slots(String(doctor.id), date);
    if (slotOpens(listed, startTime)) open.push(doctor);
  }
  if (open.length === 0) {
    throw new HttpError(400, doctorName ? "That time is not open for that dentist" : "No dentist has that time open");
  }
  open.sort((left, right) => {
    const byName = String(left.doctor_name).localeCompare(String(right.doctor_name));
    if (byName !== 0) return byName;
    return createdStamp(left).localeCompare(createdStamp(right));
  });
  return String(open[0].id);
}

function slotOpens(value: unknown, startTime: string) {
  if (!Array.isArray(value)) return false;
  return value.some((slot) => slot && typeof slot === "object" && String((slot as { start_time?: string }).start_time) === startTime);
}

function createdStamp(row: Row) {
  const value = row.created_at;
  if (value instanceof Date) return value.toISOString();
  return String(value ?? "");
}

export async function book(input: {
  patientId: string;
  doctorId: string;
  date: string;
  startTime: string;
  serviceType: string;
  source: string;
  callSessionId?: string | null;
  idempotencyKey?: string | null;
  actorType: string;
  actorId: string;
}) {
  const rows = await sql<{ result: Row }[]>`
    select public.book_appointment(
      ${input.patientId}::uuid, ${input.doctorId}::uuid, ${input.date}::date, ${input.startTime}::time,
      ${input.serviceType}, ${input.source}, ${input.callSessionId ?? null}, ${input.idempotencyKey ?? null},
      ${input.actorType}, ${input.actorId}
    ) as result
  `;
  const result = first(rows).result;
  const appointment = result.appointment as { id?: string } | undefined;
  if (appointment?.id && result.duplicate !== true) {
    await syncAppointmentReminder(String(appointment.id));
    if (input.source === "inbound_voice") {
      await queueBookingConfirmation(String(appointment.id), input.patientId);
    }
  }
  return result;
}

async function queueBookingConfirmation(appointmentId: string, patientId: string) {
  const rows = await sql<{ consent_whatsapp: boolean }[]>`
    select consent_whatsapp from patients where id = ${patientId}::uuid
  `;
  if (!rows[0]?.consent_whatsapp) return false;
  await sql`
    insert into integration_jobs (job_type, payload)
    values ('whatsapp_send', ${sql.json({ appointment_id: appointmentId, template_kind: "confirmation" })})
  `;
  return true;
}

export async function reschedule(input: {
  appointmentId: string;
  date: string;
  startTime: string;
  idempotencyKey?: string | null;
  actorType: string;
  actorId: string;
}) {
  const rows = await sql<{ result: Row }[]>`
    select public.reschedule_appointment(
      ${input.appointmentId}::uuid, ${input.date}::date, ${input.startTime}::time,
      ${input.idempotencyKey ?? null}, ${input.actorType}, ${input.actorId}
    ) as result
  `;
  const result = first(rows).result;
  if (result.duplicate !== true) {
    await syncAppointmentReminder(input.appointmentId);
  }
  return result;
}

export async function cancelAppointment(id: string, actorType: string, actorId: string) {
  const rows = await sql<{ result: Row }[]>`select public.cancel_appointment(${id}::uuid, ${actorType}, ${actorId}) as result`;
  const result = first(rows).result;
  await cancelAppointmentReminders(id);
  return result;
}

export async function syncAppointmentReminder(appointmentId: string) {
  const appointment = await getAppointment(appointmentId);
  const status = String(appointment.appointment_status);
  if (["cancelled", "completed", "no_show"].includes(status)) {
    await cancelAppointmentReminders(appointmentId);
    return null;
  }
  if (!appointment.consent_calls) {
    await cancelAppointmentReminders(appointmentId);
    return null;
  }
  const when = reminderScheduledAt(asDate(appointment.appointment_date), asTime(appointment.start_time));
  if (!when) {
    await cancelAppointmentReminders(appointmentId);
    return null;
  }
  const notes = `One hour before ${String(appointment.appointment_code)}`;
  const existing = await sql<Row[]>`
    select id from follow_ups
    where appointment_id = ${appointmentId}::uuid
      and follow_up_type = 'reminder'
      and status in ('scheduled', 'dialing')
    order by created_at desc
    limit 1
  `;
  if (existing[0]) {
    const rows = await sql<Row[]>`
      update follow_ups
      set scheduled_at = ${when}::timestamptz, notes = ${notes}, status = 'scheduled'
      where id = ${String(existing[0].id)}::uuid
      returning *
    `;
    return rows[0] ?? null;
  }
  return createFollowUp({
    patientId: String(appointment.patient_id),
    appointmentId,
    type: "reminder",
    scheduledAt: when,
    notes,
  });
}

export async function cancelAppointmentReminders(appointmentId: string) {
  await sql`
    update follow_ups
    set status = 'cancelled'
    where appointment_id = ${appointmentId}::uuid
      and follow_up_type = 'reminder'
      and status in ('scheduled', 'dialing')
  `;
}

export async function setAppointmentStatus(id: string, status: string, actor: { type: string; id: string }) {
  if (!["completed", "no_show", "pending", "confirmed"].includes(status)) {
    throw new HttpError(400, "Choose a supported appointment status");
  }
  const before = first(await sql<Row[]>`select * from appointments where id = ${id}::uuid`, "Appointment not found");
  if (before.appointment_status === "cancelled") throw new HttpError(400, "A cancelled appointment cannot change status this way");
  const rows = await sql<Row[]>`
    update appointments set appointment_status = ${status} where id = ${id}::uuid returning *
  `;
  const after = first(rows);
  await sql`select public.audit_change(${actor.type}, ${actor.id}, 'appointments', ${id}, 'status', ${asJson(before)}, ${asJson(after)})`;
  await syncAppointmentReminder(id);
  return after;
}

export async function listAppointments(filters: { status?: string; doctorId?: string; date?: string; dateFrom?: string; dateTo?: string; query?: string; patientId?: string }) {
  const status = filters.status || null;
  const doctorId = filters.doctorId || null;
  const date = filters.date || null;
  const dateFrom = filters.dateFrom || null;
  const dateTo = filters.dateTo || null;
  const patientId = filters.patientId || null;
  const query = filters.query?.trim() ? `%${filters.query.trim()}%` : null;
  const rows = await sql<Row[]>`
    select a.*, p.full_name as patient_name, p.phone_number, p.patient_code, d.doctor_name
    from appointments a
    join patients p on p.id = a.patient_id
    join doctors d on d.id = a.doctor_id
    where (${status}::text is null or a.appointment_status = ${status})
      and (${doctorId}::uuid is null or regexp_replace(lower(trim(d.doctor_name)), '^dr\\.?\\s*', '') = (
        select regexp_replace(lower(trim(requested.doctor_name)), '^dr\\.?\\s*', '')
        from doctors requested where requested.id = ${doctorId}::uuid
      ))
      and (${date}::date is null or a.appointment_date = ${date}::date)
      and (${dateFrom}::date is null or a.appointment_date >= ${dateFrom}::date)
      and (${dateTo}::date is null or a.appointment_date < ${dateTo}::date)
      and (${patientId}::uuid is null or a.patient_id = ${patientId}::uuid)
      and (${query}::text is null or p.full_name ilike ${query} or p.phone_number ilike ${query} or a.appointment_code ilike ${query})
    order by a.appointment_date desc, a.start_time desc
    limit 200
  `;
  return rows.map(presentAppointment);
}

export async function getAppointment(id: string) {
  return first(
    await sql<Row[]>`
      select a.*, p.full_name as patient_name, p.phone_number, p.consent_calls,
             d.doctor_name, d.specialization, d.google_calendar_id
      from appointments a
      join patients p on p.id = a.patient_id
      join doctors d on d.id = a.doctor_id
      where a.id = ${id}::uuid
    `,
    "Appointment not found",
  );
}

export async function issueVerification(input: { phone?: string; patientCode?: string; spokenName: string; callSessionId: string }) {
  const patient = input.patientCode
    ? await findPatientByCode(input.patientCode)
    : input.phone
      ? await findPatientByPhone(input.phone)
      : null;
  if (!patient) return { verified: false, spoken: "I could not find a patient with that ID or phone number." };
  if (!namesMatch(String(patient.full_name), input.spokenName)) {
    return { verified: false, spoken: "That name does not match the patient record." };
  }
  const token = randomBytes(24).toString("hex");
  await sql`
    insert into identity_verifications (token, patient_id, call_session_id, expires_at)
    values (${token}, ${String(patient.id)}::uuid, ${input.callSessionId}, now() + interval '20 minutes')
  `;
  return { verified: true, verification_token: token, patient_id: String(patient.id) };
}

export async function patientFromToken(token: string) {
  const rows = await sql<Row[]>`
    select p.* from identity_verifications v
    join patients p on p.id = v.patient_id
    where v.token = ${token} and v.expires_at > now()
  `;
  return rows[0] ?? null;
}

export async function patientContext(patientId: string) {
  const patient = await getPatient(patientId);
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const upcoming = await sql<Row[]>`
    select a.id as appointment_id, a.appointment_code, a.appointment_date, a.start_time, a.end_time, a.service_type, a.appointment_status, d.doctor_name
    from appointments a join doctors d on d.id = a.doctor_id
    where a.patient_id = ${patientId}::uuid and a.appointment_status not in ('cancelled', 'completed', 'no_show')
      and a.appointment_date >= ${today}::date
    order by a.appointment_date, a.start_time
    limit 5
  `;
  const previous = await sql<Row[]>`
    select a.appointment_code, a.appointment_date, a.service_type, a.appointment_status, d.doctor_name
    from appointments a join doctors d on d.id = a.doctor_id
    where a.patient_id = ${patientId}::uuid and (a.appointment_date < ${today}::date or a.appointment_status in ('completed', 'no_show', 'cancelled'))
    order by a.appointment_date desc
    limit 5
  `;
  const followUps = await sql<Row[]>`
    select id, follow_up_type, scheduled_at, status from follow_ups
    where patient_id = ${patientId}::uuid and status = 'scheduled' order by scheduled_at limit 5
  `;
  const calls = await sql<Row[]>`
    select call_outcome, conversation_summary, created_at from call_logs
    where patient_id = ${patientId}::uuid and conversation_summary is not null
    order by created_at desc limit 3
  `;
  return {
    patient_id: patient.id,
    patient_code: patient.patient_code,
    full_name: patient.full_name,
    phone_number: patient.phone_number,
    upcoming: upcoming.map(presentAppointment),
    previous: previous.map(presentAppointment),
    follow_ups: followUps,
    recent_call_summaries: calls.map((call) => ({
      outcome: call.call_outcome,
      summary: call.conversation_summary,
    })),
  };
}

function presentAppointment(row: Row): Row {
  return {
    ...row,
    appointment_date: asDate(row.appointment_date),
    start_time: row.start_time ? asTime(row.start_time) : undefined,
  };
}

export async function saveCall(input: {
  patientId?: string | null;
  callSessionId: string;
  interactionId?: string | null;
  phone: string;
  callType: "inbound" | "outbound";
  status: string;
  duration?: number | null;
  summary?: string | null;
  outcome?: string | null;
  purpose?: string | null;
  transcript?: unknown;
  variables?: unknown;
}) {
  const rows = await sql<Row[]>`
    insert into call_logs (
      patient_id, call_session_id, interaction_id, phone_number, call_type, call_status,
      call_duration, conversation_summary, call_outcome, purpose, transcript, final_variables
    ) values (
      ${input.patientId ?? null}::uuid, ${input.callSessionId}, ${input.interactionId ?? null}, ${input.phone},
      ${input.callType}, ${input.status}, ${input.duration ?? null}, ${input.summary ?? null}, ${input.outcome ?? null},
      ${input.purpose ?? null}, ${input.transcript ? sql.json(input.transcript as never) : null},
      ${input.variables ? sql.json(input.variables as never) : null}
    )
    on conflict (call_session_id, call_type) do update set
      patient_id = coalesce(excluded.patient_id, call_logs.patient_id),
      interaction_id = coalesce(excluded.interaction_id, call_logs.interaction_id),
      call_status = excluded.call_status,
      call_duration = coalesce(excluded.call_duration, call_logs.call_duration),
      conversation_summary = coalesce(excluded.conversation_summary, call_logs.conversation_summary),
      call_outcome = coalesce(excluded.call_outcome, call_logs.call_outcome),
      transcript = coalesce(excluded.transcript, call_logs.transcript),
      final_variables = coalesce(excluded.final_variables, call_logs.final_variables)
    returning *
  `;
  return first(rows);
}

export async function listCalls(callType?: string, phone?: string, patientId?: string) {
  const scopedPhone = phone ?? null;
  const scopedPatientId = patientId ?? null;
  const rows = await sql<Row[]>`
    select
      c.id, c.created_at, c.phone_number, c.call_type, c.call_status, c.call_duration,
      c.conversation_summary, c.call_outcome, p.full_name as patient_name,
      f.status as follow_up_status,
      a.appointment_code, a.appointment_date, a.start_time, a.service_type, d.doctor_name
    from call_logs c
    left join patients p on p.id = c.patient_id
    left join lateral (
      select status from follow_ups
      where patient_id = c.patient_id
      order by updated_at desc
      limit 1
    ) f on true
    left join lateral (
      select appointment_code, appointment_date, start_time, service_type, doctor_id
      from appointments
      where appointment_status <> 'cancelled'
        and (call_session_id = c.call_session_id or patient_id = c.patient_id)
      order by case when call_session_id = c.call_session_id then 0 else 1 end, updated_at desc
      limit 1
    ) a on true
    left join doctors d on d.id = a.doctor_id
    where (${callType ?? null}::text is null or c.call_type = ${callType ?? null})
      and (${scopedPhone}::text is null or c.phone_number = ${scopedPhone})
      and (${scopedPatientId}::uuid is null or c.patient_id = ${scopedPatientId}::uuid)
    order by c.created_at desc
    limit 200
  `;
  return rows.map((row) =>
    presentClientCall({
      id: String(row.id),
      patientName: row.patient_name ? String(row.patient_name) : null,
      phoneNumber: String(row.phone_number),
      calledAt: row.created_at instanceof Date ? row.created_at : String(row.created_at),
      callType: String(row.call_type),
      callStatus: String(row.call_status),
      durationSeconds: row.call_duration == null ? null : Number(row.call_duration),
      outcome: row.call_outcome ? String(row.call_outcome) : null,
      summary: row.conversation_summary ? String(row.conversation_summary) : null,
      followUpStatus: row.follow_up_status ? String(row.follow_up_status) : null,
      appointment: row.appointment_code
        ? {
            code: String(row.appointment_code),
            date: asDate(row.appointment_date),
            time: asTime(row.start_time),
            dentist: row.doctor_name ? String(row.doctor_name) : "",
            service: row.service_type ? String(row.service_type) : "",
          }
        : null,
    }),
  );
}

export async function touchSession(input: {
  patientId?: string | null;
  callSessionId: string;
  agentType: "inbound" | "outbound";
  status: string;
  extracted: Record<string, unknown>;
}) {
  await sql`
    insert into agent_sessions (patient_id, call_session_id, agent_type, session_status, extracted_data)
    values (${input.patientId ?? null}::uuid, ${input.callSessionId}, ${input.agentType}, ${input.status}, ${asJson(input.extracted)})
    on conflict (call_session_id, agent_type) do update set
      patient_id = coalesce(excluded.patient_id, agent_sessions.patient_id),
      session_status = excluded.session_status,
      extracted_data = agent_sessions.extracted_data || excluded.extracted_data
  `;
}

export async function listSessions() {
  return sql<Row[]>`
    select s.*, p.full_name as patient_name
    from agent_sessions s
    left join patients p on p.id = s.patient_id
    order by s.created_at desc
    limit 200
  `;
}

export async function createFollowUp(input: {
  patientId: string;
  appointmentId?: string | null;
  type: string;
  scheduledAt: string;
  notes?: string | null;
}) {
  const rows = await sql<Row[]>`
    insert into follow_ups (patient_id, appointment_id, follow_up_type, scheduled_at, notes)
    values (${input.patientId}::uuid, ${input.appointmentId ?? null}::uuid, ${input.type}, ${input.scheduledAt}::timestamptz, ${input.notes ?? null})
    returning *
  `;
  return first(rows);
}

export async function listFollowUps(status?: string) {
  return sql<Row[]>`
    select f.*, p.patient_code, a.appointment_code
    from follow_ups f
    join patients p on p.id = f.patient_id
    left join appointments a on a.id = f.appointment_id
    where (${status ?? null}::text is null or f.status = ${status ?? null})
    order by f.scheduled_at
    limit 200
  `;
}

export async function updateFollowUp(id: string, status: string) {
  const rows = await sql<Row[]>`
    update follow_ups set
      status = ${status},
      completed_at = case when ${status} = 'completed' then now() else completed_at end
    where id = ${id}::uuid
    returning *
  `;
  return first(rows, "Follow-up not found");
}

export async function acceptWebhook(provider: string, eventKey: string) {
  const rows = await sql<{ result: boolean }[]>`select public.accept_webhook(${provider}, ${eventKey}) as result`;
  return Boolean(rows[0]?.result);
}

export async function isDnd(phone: string) {
  const rows = await sql<Row[]>`select 1 as hit from dnd_entries where phone_number = ${toE164(phone)}`;
  return rows.length > 0;
}

export async function addDnd(phone: string, reason: string) {
  const normalized = toE164(phone);
  await sql`
    insert into dnd_entries (phone_number, reason) values (${normalized}, ${reason})
    on conflict (phone_number) do update set reason = excluded.reason
  `;
}

export async function listDnd() {
  return sql<Row[]>`select * from dnd_entries order by created_at desc`;
}

export async function removeDnd(phone: string) {
  await sql`delete from dnd_entries where phone_number = ${toE164(phone)}`;
}

export async function overview() {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const rows = await sql<Row[]>`
    select
      (select count(*) from patients) as patients,
      (select count(*) from appointments where appointment_date = ${today}::date and appointment_status <> 'cancelled') as today_appointments,
      (select count(*) from appointments where appointment_date > ${today}::date and appointment_status not in ('cancelled', 'completed', 'no_show')) as upcoming_appointments,
      (select count(*) from appointments where appointment_status = 'completed') as completed_appointments,
      (select count(*) from appointments where appointment_status = 'cancelled') as cancelled_appointments,
      (select count(*) from call_logs where call_type = 'inbound') as inbound_calls,
      (select count(*) from call_logs where call_type = 'outbound') as outbound_calls
  `;
  const chart = await sql<Row[]>`
    select to_char(created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, call_type, count(*)::int as total
    from call_logs
    where created_at > now() - interval '14 days'
    group by 1, 2
    order by 1
  `;
  const status = await sql<Row[]>`
    select appointment_status as status, count(*)::int as total from appointments group by 1
  `;
  return { counts: rows[0], calls_by_day: chart, appointments_by_status: status };
}

export async function listNotifications() {
  return sql<Row[]>`
    select n.*, p.full_name as patient_name, a.appointment_code
    from notifications n
    join patients p on p.id = n.patient_id
    left join appointments a on a.id = n.appointment_id
    order by n.created_at desc
    limit 200
  `;
}

export async function listJobs() {
  return sql<Row[]>`select * from integration_jobs order by created_at desc limit 200`;
}

export async function requeueFailedJobs() {
  const rows = await sql<Row[]>`
    update integration_jobs set status = 'pending', run_after = now(), locked_at = null, locked_by = null
    where status = 'failed'
    returning id
  `;
  return rows.length;
}

export async function findDoctorByName(name: string) {
  const rows = await sql<Row[]>`
    select * from doctors
    where availability_status = 'available'
      and (doctor_name ilike ${name.trim()} or doctor_name ilike ${"%" + name.trim() + "%"})
    order by doctor_name limit 5
  `;
  return rows;
}

export async function saveDoctorToken(doctorId: string, refreshToken: string) {
  await sql`
    insert into doctor_credentials (doctor_id, refresh_token_ciphertext)
    values (${doctorId}::uuid, ${refreshToken})
    on conflict (doctor_id) do update set refresh_token_ciphertext = excluded.refresh_token_ciphertext
  `;
}

export async function doctorCredential(doctorId: string) {
  const rows = await sql<Row[]>`select * from doctor_credentials where doctor_id = ${doctorId}::uuid`;
  return rows[0] ?? null;
}

export async function markCalendar(appointmentId: string, status: string, eventId?: string | null, error?: string | null) {
  await sql`
    update appointments set
      calendar_sync_status = ${status},
      google_calendar_event_id = coalesce(${eventId ?? null}, google_calendar_event_id),
      calendar_sync_error = ${error ?? null}
    where id = ${appointmentId}::uuid
  `;
}

export async function recordNotification(input: {
  patientId: string;
  appointmentId?: string | null;
  kind: string;
  status: string;
  providerMessageId?: string | null;
  error?: string | null;
}) {
  const rows = await sql<Row[]>`
    insert into notifications (patient_id, appointment_id, notification_channel, template_kind, message_status, provider_message_id, error_detail, sent_at)
    values (
      ${input.patientId}::uuid, ${input.appointmentId ?? null}::uuid, 'whatsapp', ${input.kind}, ${input.status},
      ${input.providerMessageId ?? null}, ${input.error ?? null}, case when ${input.status} = 'sent' then now() else null end
    )
    returning *
  `;
  return first(rows);
}

export async function updateNotificationStatus(providerMessageId: string, status: string) {
  await sql`
    update notifications set message_status = ${status}
    where provider_message_id = ${providerMessageId}
  `;
}

export async function recordCampaign(id: string, name: string, status: string) {
  await sql`
    insert into outbound_campaigns (sarvam_campaign_id, name, status)
    values (${id}, ${name}, ${status})
    on conflict (sarvam_campaign_id) do update set status = excluded.status
  `;
}

export async function dueFollowUps(limit = 50) {
  return sql<Row[]>`
    select f.*, p.phone_number, p.full_name, p.consent_calls
    from follow_ups f
    join patients p on p.id = f.patient_id
    where f.status = 'scheduled' and f.scheduled_at <= now()
    order by f.scheduled_at
    limit ${limit}
  `;
}
