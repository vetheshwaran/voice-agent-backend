import { sql, HttpError } from "./db.js";
import { toE164 } from "./domain.js";

type Source = "voice" | "whatsapp" | "desk";
type ParsedCommand =
  | { scope: "global"; available: boolean }
  | { scope: "date"; available: boolean; from: string; through: string; startTime: string | null; endTime: string | null; periodLabel: string | null };

// Half-day leave windows. Blocks hide any slot that overlaps them, so these work
// whatever the dentist's published hours are.
export const HALF_DAY = {
  MORNING: { start: "00:00", end: "13:00", label: "morning (before 1 PM)" },
  AFTERNOON: { start: "13:00", end: "23:59", label: "afternoon (from 1 PM)" },
} as const;
type Row = Record<string, unknown>;

export async function identifyDoctorCaller(phoneInput: string) {
  const candidate = phoneInput.trim();
  if (!candidate) return { is_doctor_caller: false, doctor_name: "" };
  let phone: string;
  try {
    phone = toE164(candidate);
  } catch {
    return { is_doctor_caller: false, doctor_name: "" };
  }
  const rows = await sql<Row[]>`
    select doctor_name from doctors where availability_phone = ${phone} limit 1
  `;
  return rows[0]
    ? { is_doctor_caller: true, doctor_name: String(rows[0].doctor_name) }
    : { is_doctor_caller: false, doctor_name: "" };
}

export const AVAILABILITY_COMMAND_HELP =
  "Send OFF or LEAVE with a date to take leave, e.g. OFF TOMORROW, OFF 2026-11-25, OFF 25-11-2026 MORNING, OFF TODAY AFTERNOON, OFF 2026-11-25 14:00-17:00, or OFF 2026-11-25 TO 2026-11-28. Send ON with the same date and period to cancel that leave. ON or OFF alone changes overall availability.";

const DATE_TOKEN = String.raw`(TODAY|TOMORROW|\d{4}-\d{2}-\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})`;
const COMMAND_PATTERN = new RegExp(
  String.raw`^(OFF|LEAVE|CLOSED|UNAVAILABLE|ON|OPEN|AVAILABLE|BACK)` +
  String.raw`(?:\s+${DATE_TOKEN}(?:\s+TO\s+${DATE_TOKEN})?` +
  String.raw`(?:\s+(?:(MORNING|AFTERNOON|FIRST\s+HALF|SECOND\s+HALF)|(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})))?)?$`,
  "i",
);

function addDays(date: string, days: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function resolveDate(token: string, today: string): string | null {
  const upper = token.toUpperCase();
  if (upper === "TODAY") return today;
  if (upper === "TOMORROW") return addDays(today, 1);
  if (/^\d{4}-\d{2}-\d{2}$/.test(token)) return token;
  const parts = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(token);
  if (!parts) return null;
  // Indian order: day, month, year.
  return `${parts[3]}-${parts[2].padStart(2, "0")}-${parts[1].padStart(2, "0")}`;
}

function padTime(value: string) {
  const [hour, minute] = value.split(":");
  return `${hour.padStart(2, "0")}:${minute}`;
}

export function parseCommand(value: string, today: string): ParsedCommand | null {
  const match = COMMAND_PATTERN.exec(value.trim().replace(/\s+/g, " "));
  if (!match) return null;
  const verb = match[1].toUpperCase();
  const available = verb === "ON" || verb === "OPEN" || verb === "AVAILABLE" || verb === "BACK";
  if (!match[2]) return { scope: "global", available };
  const from = resolveDate(match[2], today);
  const through = match[3] ? resolveDate(match[3], today) : from;
  if (!from || !through) return null;
  let startTime: string | null = null;
  let endTime: string | null = null;
  let periodLabel: string | null = null;
  const half = match[4]?.toUpperCase().replace(/\s+/g, " ");
  if (half) {
    const window = half === "MORNING" || half === "FIRST HALF" ? HALF_DAY.MORNING : HALF_DAY.AFTERNOON;
    startTime = window.start;
    endTime = window.end;
    periodLabel = window.label;
  } else if (match[5] && match[6]) {
    startTime = padTime(match[5]);
    endTime = padTime(match[6]);
    if (!validTime(startTime) || !validTime(endTime) || startTime >= endTime) return null;
    periodLabel = `from ${startTime} to ${endTime}`;
  }
  if (!validDate(from) || !validDate(through) || through < from) return null;
  const dayCount = (Date.parse(`${through}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (dayCount > 366) return null;
  return { scope: "date", available, from, through, startTime, endTime, periodLabel };
}

function validDate(value: string) {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validTime(value: string) {
  const [hour, minute] = value.split(":").map(Number);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

function localToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

function dateList(from: string, through: string) {
  const dates: string[] = [];
  for (let day = Date.parse(`${from}T00:00:00Z`); day <= Date.parse(`${through}T00:00:00Z`); day += 86_400_000) {
    dates.push(new Date(day).toISOString().slice(0, 10));
  }
  return dates;
}

function dateLabel(from: string, through: string) {
  const label = (date: string) => new Date(`${date}T00:00:00.000Z`).toLocaleDateString("en-IN", {
    timeZone: "UTC", day: "numeric", month: "short", year: "numeric",
  });
  return from === through ? label(from) : `${label(from)} to ${label(through)}`;
}

function json(value: unknown) {
  return sql.json(JSON.parse(JSON.stringify(value ?? null)) as never);
}

export async function applyDoctorAvailabilityCommand(input: {
  phone: string;
  command: string;
  source: Source;
  eventKey: string;
}) {
  const phone = toE164(input.phone);
  return applyCommand({ lookup: { phone }, actorId: phone, command: input.command, source: input.source, eventKey: input.eventKey });
}

// Reception records leave on a dentist's behalf (dentists have no desk login).
export async function applyDeskAvailabilityCommand(input: { doctorId: string; staffId: string; command: string; eventKey: string }) {
  const result = await applyCommand({
    lookup: { doctorId: input.doctorId },
    actorId: `desk:${input.staffId}`,
    command: input.command,
    source: "desk",
    eventKey: input.eventKey,
  });
  if (!result.authorized) throw new HttpError(404, "Dentist not found");
  return result;
}

async function applyCommand(input: {
  lookup: { phone: string } | { doctorId: string };
  actorId: string;
  command: string;
  source: Source;
  eventKey: string;
}) {
  const phone = input.actorId;
  const normalizedCommand = input.command.trim().replace(/\s+/g, " ");
  const today = localToday();
  const parsed = parseCommand(normalizedCommand, today);

  return sql.begin(async (tx) => {
    const doctors = "phone" in input.lookup
      ? await tx<Row[]>`select * from doctors where availability_phone = ${input.lookup.phone} for update`
      : await tx<Row[]>`select * from doctors where id = ${input.lookup.doctorId}::uuid for update`;
    const doctor = doctors[0];
    if (!doctor) return { authorized: false as const, response: null };

    const previous = await tx<Row[]>`
      select response_text from doctor_availability_commands
      where source = ${input.source} and event_key = ${input.eventKey}
    `;
    if (previous[0]) return { authorized: true as const, duplicate: true, response: String(previous[0].response_text) };

    if (!parsed) {
      return { authorized: true as const, duplicate: false, response: AVAILABILITY_COMMAND_HELP };
    }
    if (parsed.scope === "date" && parsed.from < today) {
      return { authorized: true as const, duplicate: false, response: "Availability commands must use today or a future date. " + AVAILABILITY_COMMAND_HELP };
    }

    const doctorId = String(doctor.id);
    const doctorName = String(doctor.doctor_name);
    let response: string;
    let affectedAppointments = 0;

    if (parsed.scope === "global") {
      const before = doctor;
      const after = (await tx<Row[]>`
        update doctors set availability_status = ${parsed.available ? "available" : "unavailable"}
        where id = ${doctorId}::uuid returning *
      `)[0];
      await tx`
        select public.audit_change(
          ${`doctor_${input.source}`}, ${phone}, 'doctors', ${doctorId}, 'availability_command',
          ${json(before)}, ${json(after)}
        )
      `;
      if (!parsed.available) {
        const rows = await tx<{ count: string }[]>`
          select count(*)::text as count from appointments
          where doctor_id = ${doctorId}::uuid
            and appointment_date >= ${today}::date
            and appointment_status not in ('cancelled', 'completed', 'no_show')
        `;
        affectedAppointments = Number(rows[0]?.count ?? 0);
      }
      response = parsed.available
        ? `${doctorName} is marked available for normal working hours. Date-specific blocks remain in place.`
        : `${doctorName} is marked unavailable. ${affectedAppointments} existing upcoming appointment(s) remain booked; reception should contact those patients.`;
    } else {
      if (parsed.available) {
        const removed = await tx<Row[]>`
          delete from doctor_availability_blocks
          where doctor_id = ${doctorId}::uuid
            and exception_date between ${parsed.from}::date and ${parsed.through}::date
            and (${parsed.startTime}::time is null or (start_time = ${parsed.startTime}::time and end_time = ${parsed.endTime}::time))
          returning *
        `;
        for (const block of removed) {
          await tx`
            select public.audit_change(
              ${`doctor_${input.source}`}, ${phone}, 'doctor_availability_blocks', ${String(block.id)}, 'remove_block',
              ${json(block)}, null
            )
          `;
        }
        response = removed.length
          ? `Leave was cancelled for ${doctorName} on ${dateLabel(parsed.from, parsed.through)}${parsed.periodLabel ? ` ${parsed.periodLabel}` : ""}. Normal hours and existing appointments still apply.`
          : `There was no matching leave to cancel for ${dateLabel(parsed.from, parsed.through)}${parsed.periodLabel ? ` ${parsed.periodLabel}` : ""}.`;
      } else {
        const inserted: Row[] = [];
        for (const date of dateList(parsed.from, parsed.through)) {
          const rows = await tx<Row[]>`
            insert into doctor_availability_blocks (
              doctor_id, exception_date, start_time, end_time, source, source_event_key, created_by_phone
            ) values (
              ${doctorId}::uuid, ${date}::date, ${parsed.startTime}::time, ${parsed.endTime}::time,
              ${input.source}, ${input.eventKey}, ${phone}
            ) on conflict do nothing returning *
          `;
          inserted.push(...rows);
        }
        for (const block of inserted) {
          await tx`
            select public.audit_change(
              ${`doctor_${input.source}`}, ${phone}, 'doctor_availability_blocks', ${String(block.id)}, 'add_block',
              null, ${json(block)}
            )
          `;
        }
        const appointmentRows = await tx<{ count: string }[]>`
          select count(*)::text as count from appointments
          where doctor_id = ${doctorId}::uuid
            and appointment_date between ${parsed.from}::date and ${parsed.through}::date
            and appointment_status not in ('cancelled', 'completed', 'no_show')
            and (${parsed.startTime}::time is null or (start_time < ${parsed.endTime}::time and end_time > ${parsed.startTime}::time))
        `;
        affectedAppointments = Number(appointmentRows[0]?.count ?? 0);
        const period = parsed.periodLabel
          ? `${dateLabel(parsed.from, parsed.through)} ${parsed.periodLabel}`
          : dateLabel(parsed.from, parsed.through);
        response = `${doctorName} is on leave ${period}. ${affectedAppointments} existing appointment(s) fall in that time and remain booked; reception should contact those patients.`;
      }
    }

    await tx`
      insert into doctor_availability_commands (doctor_id, source, event_key, command_text, response_text)
      values (${doctorId}::uuid, ${input.source}, ${input.eventKey}, ${normalizedCommand}, ${response})
      on conflict (source, event_key) do nothing
    `;
    return { authorized: true as const, duplicate: false, response, affectedAppointments };
  });
}
