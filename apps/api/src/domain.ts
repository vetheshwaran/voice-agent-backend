const E164 = /^\+[1-9]\d{7,14}$/;

export function toE164(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("+")) {
    const compact = `+${trimmed.slice(1).replace(/\D/g, "")}`;
    if (!E164.test(compact)) throw new Error("Enter a valid phone number in international format");
    return compact;
  }
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  throw new Error("Enter a valid phone number");
}

export function namesMatch(stored: string, spoken: string): boolean {
  const norm = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const expected = norm(stored);
  const heard = norm(spoken);
  if (!expected || !heard) return false;
  if (expected === heard) return true;
  const heardParts = new Set(heard.split(" "));
  return expected.split(" ").every((part) => heardParts.has(part));
}

export const CALL_OUTCOMES = [
  "confirmed",
  "reminded",
  "reschedule_requested",
  "callback_requested",
  "feedback_collected",
  "receptionist_requested",
  "declined",
  "unknown",
  "medical_question",
] as const;

export type CallOutcome = (typeof CALL_OUTCOMES)[number];

export function isCallOutcome(value: string): value is CallOutcome {
  return (CALL_OUTCOMES as readonly string[]).includes(value);
}

export type SpokenBooking = {
  fullName: string;
  date: string;
  startTime: string;
  serviceType: string;
  doctorName: string | null;
};

export function spokenBooking(variables: Record<string, unknown> | null): SpokenBooking | null {
  if (!variables) return null;
  const intent = textField(variables.appointment_intent).toLowerCase();
  const outcome = textField(variables.call_outcome).toLowerCase();
  const booked = intent === "booked" || intent === "confirmed" || outcome === "confirmed";
  if (!booked) return null;
  const fullName = textField(variables.patient_name) || textField(variables.caller_name) || textField(variables.full_name);
  const date = textField(variables.appointment_date);
  const startTime = clockTime(textField(variables.appointment_time) || textField(variables.start_time));
  const doctorName = textField(variables.doctor_name) || textField(variables.dentist) || null;
  if (fullName.length < 2 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !startTime) return null;
  const service = textField(variables.service_requested) || textField(variables.service_type) || "General consultation";
  return { fullName, date, startTime, serviceType: serviceLabel(service), doctorName };
}

function textField(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function serviceLabel(value: string) {
  const head = value.split(/\s+for\s+/i)[0]?.trim() || value;
  if (head.length < 2) return "General consultation";
  return head.charAt(0).toUpperCase() + head.slice(1);
}

function clockTime(value: string) {
  const ampm = /^(\d{1,2}):(\d{2})\s*([ap]m)$/i.exec(value);
  if (ampm) {
    let hour = Number(ampm[1]);
    const minute = Number(ampm[2]);
    const meridiem = ampm[3].toLowerCase();
    if (hour > 12 || minute > 59) return "";
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
    return `${String(hour).padStart(2, "0")}:${ampm[2]}`;
  }
  const match = /^(\d{1,2}):(\d{2})/.exec(value);
  if (!match) return "";
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return "";
  return `${String(hour).padStart(2, "0")}:${match[2]}`;
}

const OUTCOME_LABEL: Record<string, string> = {
  confirmed: "Booked",
  reminded: "Reminded",
  reschedule_requested: "Rescheduled",
  callback_requested: "Asked for a callback",
  feedback_collected: "Feedback collected",
  receptionist_requested: "Asked for the receptionist",
  declined: "Declined",
  unknown: "No clear outcome",
  medical_question: "Asked a medical question",
};

const STATUS_LABEL: Record<string, string> = {
  connected: "Spoke, no outcome recorded",
  no_answer: "No answer",
  busy: "Line was busy",
  failed: "Call did not connect",
};

const FOLLOW_UP_LABEL: Record<string, string> = {
  scheduled: "Call again",
  dialing: "Calling",
  completed: "Done",
  failed: "Stopped after 3 tries",
  cancelled: "Cancelled",
};

export type ClientAppointment = {
  code: string;
  date: string;
  time: string;
  dentist: string;
  service: string;
};

const VISIT_STATUS: Record<string, string> = {
  pending: "Waiting to confirm",
  confirmed: "Booked",
  rescheduled: "Rescheduled",
  cancelled: "Cancelled",
  completed: "Completed",
  no_show: "Missed",
};

export type PatientAppointment = {
  id: string;
  code: string;
  date: string;
  time: string;
  dentist: string;
  service: string;
  status: string;
};

export function presentPatientAppointment(input: {
  id: string;
  code: string;
  date: string;
  time: string;
  dentist: string;
  service: string;
  status: string;
}): PatientAppointment {
  const [year, month, day] = input.date.slice(0, 10).split("-").map(Number);
  const date = Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)
    ? new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, day)))
    : input.date;
  return {
    id: input.id,
    code: input.code,
    date,
    time: input.time.slice(0, 5),
    dentist: input.dentist,
    service: input.service,
    status: VISIT_STATUS[input.status] ?? input.status,
  };
}

export type ClientCall = {
  id: string;
  patient_name: string;
  phone_number: string;
  called_at: string;
  direction: string;
  duration: string;
  outcome: string;
  appointment: ClientAppointment | null;
  desk: { status: string; summary: string; follow_up: string };
};

export function presentClientCall(input: {
  id: string;
  patientName?: string | null;
  phoneNumber: string;
  calledAt: Date | string;
  callType: string;
  callStatus: string;
  durationSeconds?: number | null;
  outcome?: string | null;
  summary?: string | null;
  followUpStatus?: string | null;
  appointment?: ClientAppointment | null;
}): ClientCall {
  const visitOutcomes = new Set(["confirmed", "reminded", "reschedule_requested"]);
  return {
    id: input.id,
    patient_name: input.patientName?.trim() || "Unknown caller",
    phone_number: input.phoneNumber,
    called_at: new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(input.calledAt)),
    direction: input.callType === "inbound" ? "They called the clinic" : "The clinic called them",
    duration: durationLabel(input.durationSeconds),
    outcome: outcomeLabel(input.outcome, input.callStatus),
    appointment: input.outcome && visitOutcomes.has(input.outcome) ? input.appointment ?? null : null,
    desk: {
      status: input.callStatus,
      summary: input.summary?.trim() || "",
      follow_up: input.followUpStatus ? FOLLOW_UP_LABEL[input.followUpStatus] ?? input.followUpStatus : "No follow-up",
    },
  };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function hoursLabel(windows: { weekday: number; start_time: string; end_time: string }[]): string {
  const rows = windows
    .map((window) => ({
      weekday: Number(window.weekday),
      start: String(window.start_time).slice(0, 5),
      end: String(window.end_time).slice(0, 5),
    }))
    .filter((window) => window.weekday >= 0 && window.weekday <= 6 && window.start && window.end)
    .sort((left, right) => left.weekday - right.weekday);
  if (rows.length === 0) return "No hours set";
  const sameTimes = rows.every((window) => window.start === rows[0].start && window.end === rows[0].end);
  const mondayToFriday = [1, 2, 3, 4, 5].every((weekday) => rows.some((window) => window.weekday === weekday));
  if (sameTimes && mondayToFriday && rows.length === 5) return `Mon–Fri ${rows[0].start}–${rows[0].end}`;
  return rows.map((window) => `${WEEKDAYS[window.weekday]} ${window.start}–${window.end}`).join(", ");
}

export function patientCallView(call: ClientCall): Omit<ClientCall, "desk"> {
  return {
    id: call.id,
    patient_name: call.patient_name,
    phone_number: call.phone_number,
    called_at: call.called_at,
    direction: call.direction,
    duration: call.duration,
    outcome: call.outcome,
    appointment: call.appointment,
  };
}

export function presentDoctor(row: Record<string, unknown>, role: string) {
  const doctor = {
    id: row.id,
    doctor_name: row.doctor_name,
    specialization: row.specialization,
    slot_minutes: row.slot_minutes,
    hours: String(row.hours ?? ""),
    availability_status: row.availability_status ?? "available",
  };
  if (role !== "reception") return doctor;
  return {
    ...doctor,
    email: row.email ?? null,
    availability_phone: row.availability_phone ?? null,
    upcoming_availability_blocks: row.upcoming_availability_blocks ?? [],
    google_calendar_id: row.google_calendar_id ?? null,
  };
}

function outcomeLabel(outcome: string | null | undefined, status: string) {
  if (outcome && OUTCOME_LABEL[outcome]) return OUTCOME_LABEL[outcome];
  return STATUS_LABEL[status] ?? "No clear outcome";
}

function durationLabel(seconds: number | null | undefined) {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes === 0) return `${rest} sec`;
  return rest ? `${minutes} min ${rest} sec` : `${minutes} min`;
}

export type ConnectionConfig = {
  connection_id: string;
  agent_phone_number: string;
};

export type InstantOutboundRequest = {
  app_config: {
    app_id: string;
    app_version: number;
    connection_config: ConnectionConfig;
    agent_variables?: Record<string, string> | null;
    app_type: "agent";
    app_overrides?: {
      initial_bot_message?: string | null;
      initial_state_name?: string | null;
      initial_language_name?: string | null;
    } | null;
  };
  user_config: { user_phone_number: string };
  webhook_config?: { url: string; metadata?: Record<string, unknown> | null } | null;
};

export function buildInstantOutboundRequest(input: {
  appId: string;
  appVersion: number;
  connectionId: string;
  agentPhoneNumber: string;
  userPhoneNumber: string;
  webhookUrl: string;
  metadata?: Record<string, unknown>;
  agentVariables?: Record<string, string>;
  initialBotMessage?: string | null;
  initialStateName?: string | null;
  initialLanguageName?: string | null;
}): InstantOutboundRequest {
  const overrides = {
    ...(input.initialBotMessage ? { initial_bot_message: input.initialBotMessage } : {}),
    ...(input.initialStateName ? { initial_state_name: input.initialStateName } : {}),
    ...(input.initialLanguageName ? { initial_language_name: input.initialLanguageName } : {}),
  };
  return {
    app_config: {
      app_id: input.appId,
      app_version: input.appVersion,
      app_type: "agent",
      connection_config: {
        connection_id: input.connectionId,
        agent_phone_number: input.agentPhoneNumber,
      },
      agent_variables: input.agentVariables ?? null,
      app_overrides: Object.keys(overrides).length ? overrides : null,
    },
    user_config: { user_phone_number: input.userPhoneNumber },
    webhook_config: {
      url: input.webhookUrl,
      metadata: input.metadata ?? null,
    },
  };
}

/** Asia/Kolkata has no DST; convert a clinic-local visit clock to a UTC Date. */
export function appointmentInstantUtc(date: string, time: string): Date {
  const day = date.slice(0, 10);
  const clock = time.length >= 8 ? time.slice(0, 8) : `${time.slice(0, 5)}:00`;
  const [year, month, dayNum] = day.split("-").map(Number);
  const [hour, minute, second] = clock.split(":").map(Number);
  return new Date(Date.UTC(year, month - 1, dayNum, hour, minute, second || 0) - (5 * 60 + 30) * 60 * 1000);
}

/** One hour before the visit in Asia/Kolkata. Null if the visit has already started. */
export function reminderScheduledAt(date: string, time: string, now = new Date()): string | null {
  const visit = appointmentInstantUtc(date, time);
  if (visit.getTime() <= now.getTime()) return null;
  const reminder = new Date(visit.getTime() - 60 * 60 * 1000);
  return (reminder.getTime() <= now.getTime() ? now : reminder).toISOString();
}

export function buildReminderAgentVariables(input: {
  clinicName: string;
  userName: string;
  doctorName: string;
  department: string;
  appointmentDate: string;
  appointmentTime: string;
  serviceType: string;
  appointmentId?: string;
  appointmentCode?: string;
}): Record<string, string> {
  const day = input.appointmentDate.slice(0, 10);
  const clock = input.appointmentTime.slice(0, 5);
  const dateLabel = new Date(`${day}T00:00:00.000Z`).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  const code = input.appointmentCode ? ` ${input.appointmentCode}` : "";
  return {
    ...(input.appointmentId ? { appointment_id: input.appointmentId } : {}),
    appointment_date: dateLabel,
    appointment_time: clock,
    call_summary: `Reminder for appointment${code} with ${input.doctorName} on ${dateLabel} at ${clock} for ${input.serviceType}.`,
    clinic_name: input.clinicName,
    department: input.department || "Dentistry",
    doctor_name: input.doctorName,
    request_reason: input.serviceType,
    request_type: "reminder",
    user_name: input.userName,
  };
}

export function reminderOpeningLine(input: {
  clinicName: string;
  userName: string;
  doctorName: string;
  appointmentDate: string;
  appointmentTime: string;
  serviceType: string;
}): string {
  return `Hello ${input.userName}, this is ${input.clinicName} calling with a reminder that you have an appointment with ${input.doctorName} on ${input.appointmentDate} at ${input.appointmentTime.slice(0, 5)} for ${input.serviceType}. Would you like to keep this appointment or reschedule it?`;
}

export type CampaignCreateRequest = {
  name: string;
  description?: string | null;
  app_config: {
    app_id: string;
    app_version: number;
    app_type: "agent";
    attempts_per_second: number;
    connection_configs: Array<{
      connection_id: string;
      agent_phone_number: string;
      phone_numbers: string[];
    }>;
    retry_config: {
      max_retries: number;
      retry_interval_minutes: number;
      retry_on: {
        busy: { enabled: boolean };
        no_answer: { enabled: boolean };
        failed: { enabled: boolean };
      };
    };
  };
  webhook_config: { url: string; metadata?: Record<string, unknown> | null };
  start_timestamp: string;
  end_timestamp: string;
  allowed_schedule: {
    allowed_start_time: string;
    allowed_end_time: string;
    allowed_days: string[];
    timezone: string;
  };
};

export function buildCampaignRequest(input: {
  name: string;
  appId: string;
  appVersion: number;
  connectionId: string;
  agentPhoneNumber: string;
  webhookUrl: string;
  start: string;
  end: string;
}): CampaignCreateRequest {
  return {
    name: input.name,
    description: "Dental clinic follow-up calls",
    app_config: {
      app_id: input.appId,
      app_version: input.appVersion,
      app_type: "agent",
      attempts_per_second: 0.2,
      connection_configs: [
        {
          connection_id: input.connectionId,
          agent_phone_number: input.agentPhoneNumber,
          phone_numbers: [input.agentPhoneNumber],
        },
      ],
      retry_config: {
        max_retries: 2,
        retry_interval_minutes: 30,
        retry_on: {
          busy: { enabled: true },
          no_answer: { enabled: true },
          failed: { enabled: true },
        },
      },
    },
    webhook_config: { url: input.webhookUrl, metadata: { source: "dental-clinic" } },
    start_timestamp: input.start,
    end_timestamp: input.end,
    allowed_schedule: {
      allowed_start_time: "10:00",
      allowed_end_time: "17:00",
      allowed_days: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],
      timezone: "Asia/Kolkata",
    },
  };
}

export function buildCohortRequest(input: {
  name: string;
  users: Array<{ phone: string; patientId: string; purpose: string }>;
}) {
  return {
    name: input.name,
    users: input.users.map((user) => ({
      user_phone_number: user.phone,
      user_identifier: user.patientId,
      app_variables: {
        call_purpose: user.purpose,
        verification_required: "true",
      },
    })),
  };
}

export type WebhookKind = "campaign" | "instant" | "inbound";

export function classifyWebhook(body: Record<string, unknown>): WebhookKind {
  if (body.type === "post_call_transcription" && body.data && typeof body.data === "object") return "instant";
  if (body.type === "call_initiation_failure" && body.data && typeof body.data === "object") return "instant";
  if (typeof body.campaign_id === "string" && typeof body.cohort_id === "string") return "campaign";
  if (typeof body.deployment_id === "string" && typeof body.user_phone_number === "string") return "inbound";
  if (typeof body.attempt_id === "string" && body.channel_info && typeof body.channel_info === "object") {
    return "instant";
  }
  throw new Error("Unrecognized voice webhook payload");
}

export function whatsAppRecipient(e164: string): string {
  return e164.replace(/\D/g, "");
}

export function kolkataDateTime(date: string, time: string): string {
  const hhmmss = time.length === 5 ? `${time}:00` : time.slice(0, 8);
  return `${date}T${hhmmss}`;
}
