import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { SignJWT, jwtVerify } from "jose";
import { existsSync } from "node:fs";
import path from "node:path";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { config } from "./config.js";
import { applyDeskAvailabilityCommand, applyDoctorAvailabilityCommand, identifyDoctorCaller } from "./availability.js";
import { presentPatientAppointment } from "./domain.js";
import { safeEqual, whatsAppSignature, encryptSecret } from "./crypto.js";
import {
  acceptWebhook,
  addDnd,
  book,
  bootstrapStaff,
  cancelAppointment,
  createFollowUp,
  deskRole,
  findDoctorByName,
  findPatientByCode,
  findPatientByPhone,
  isDnd,
  getAppointment,
  getPatient,
  issueVerification,
  listAppointments,
  listCalls,
  listDnd,
  listDoctors,
  setDoctorAvailability,
  setDoctorAvailabilityPhone,
  listFollowUps,
  listHours,
  listJobs,
  listNotifications,
  listSessions,
  login,
  overview,
  patientContext,
  patientFromToken,
  getPatientHistory,
  recordCampaign,
  removeDnd,
  removeDoctor,
  requeueFailedJobs,
  reschedule,
  saveCall,
  saveDentist,
  saveDoctorToken,
  searchPatients,
  setAppointmentStatus,
  setDoctorHours,
  slots,
  touchSession,
  updateFollowUp,
  updateNotificationStatus,
  updatePatient,
  upsertPatient,
} from "./clinic.js";
import { dialFollowUp } from "./dial.js";
import { sendWhatsAppText } from "./providers.js";
import { classifyWebhook, isCallOutcome, namesMatch, patientCallView, presentDoctor, spokenBooking, toE164 } from "./domain.js";
import { dbError, HttpError, sql } from "./db.js";
import {
  createReminderCampaign,
  exchangeGoogleCode,
  googleConnectUrl,
  googleDoctorFromState,
  listAttempts,
  listInteractions,
  pointDeploymentWebhook,
  setCampaignAction,
} from "./providers.js";

const secret = new TextEncoder().encode(config.JWT_SECRET);

type DeskRole = "reception" | "dentist" | "patient";
type Staff = {
  id: string;
  role: DeskRole;
  email: string;
  full_name: string;
  doctor_id: string | null;
  patient_id: string | null;
};

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
    staff?: Staff;
  }
}

async function readStaff(request: FastifyRequest): Promise<Staff> {
  const token = request.cookies.clinic_session;
  if (!token) throw new HttpError(401, "Sign in required");
  try {
    const { payload } = await jwtVerify(token, secret);
    if (typeof payload.id !== "string" || typeof payload.role !== "string") throw new Error("bad token");
    return {
      id: payload.id,
      role: deskRole(payload.role),
      email: String(payload.email ?? ""),
      full_name: String(payload.full_name ?? ""),
      doctor_id: typeof payload.doctor_id === "string" ? payload.doctor_id : null,
      patient_id: typeof payload.patient_id === "string" ? payload.patient_id : null,
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(401, "Sign in required");
  }
}

async function requireStaff(request: FastifyRequest) {
  request.staff = await readStaff(request);
  return request.staff;
}

async function requireRoles(request: FastifyRequest, roles: DeskRole[]) {
  const staff = await requireStaff(request);
  if (!roles.includes(staff.role)) throw new HttpError(403, "You do not have access to that");
  return staff;
}

function requireTool(request: FastifyRequest) {
  // Accept both header names so existing voice tools and local tooling keep working.
  const header = request.headers["x-tool-key"] ?? request.headers["x-api-key"];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value || !safeEqual(value, config.VOICE_TOOL_SECRET)) throw new HttpError(401, "Voice tool key was rejected");
}

function actor(request: FastifyRequest) {
  return { type: request.staff?.role ?? "staff", id: request.staff?.id ?? "staff" };
}

async function requireVerified(token: string) {
  const patient = await patientFromToken(token);
  if (!patient) throw new HttpError(403, "Verify the patient's identity before continuing");
  return patient;
}

export async function buildApp() {
  const app = Fastify({ logger: { level: "info" }, trustProxy: true });
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    try {
      const raw = typeof body === "string" ? body : "";
      request.rawBody = raw;
      done(null, raw ? JSON.parse(raw) : {});
    } catch (error) {
      done(error as Error, undefined);
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) {
      reply.code(400).send({ message: error.issues[0]?.message ?? "Check the request fields" });
      return;
    }
    const mapped = error instanceof HttpError ? error : dbError(error);
    if (mapped.statusCode === 500) app.log.error(error);
    reply.code(mapped.statusCode).send({ message: mapped.message });
  });
  await app.register(cors, { origin: [config.WEB_ORIGIN], credentials: true });
  await app.register(cookie);
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });

  app.get("/api/health", async () => {
    await sql`select 1 as ok`;
    return { ok: true };
  });

  app.post("/api/auth/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const body = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(request.body);
    await bootstrapStaff();
    const staff = await login(body.email, body.password);
    const token = await new SignJWT(staff).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("12h").sign(secret);
    reply.setCookie("clinic_session", token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: config.SECURE_COOKIES === "true" || request.protocol === "https",
      maxAge: 60 * 60 * 12,
    });
    return { staff };
  });

  app.post("/api/auth/logout", async (_request, reply) => {
    reply.clearCookie("clinic_session", { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/me", async (request) => {
    const staff = await readStaff(request);
    return { staff };
  });

  app.get("/api/reports/overview", async (request) => {
    await requireRoles(request, ["reception", "dentist"]);
    return overview();
  });

  app.post("/api/patients", async (request) => {
    await requireRoles(request, ["reception"]);
    const body = z.object({
      full_name: z.string().min(2),
      phone_number: z.string().min(8),
      email: z.string().email().optional().nullable(),
      consent_calls: z.boolean().optional(),
      consent_whatsapp: z.boolean().optional(),
      consent_recording: z.boolean().optional(),
    }).parse(request.body);
    return upsertPatient({
      fullName: body.full_name,
      phone: body.phone_number,
      email: body.email,
      consentCalls: body.consent_calls,
      consentWhatsapp: body.consent_whatsapp,
      consentRecording: body.consent_recording,
      ...splitActor(actor(request)),
    });
  });

  app.get("/api/patients/search", async (request) => {
    await requireRoles(request, ["reception"]);
    const query = z.object({ phone: z.string().optional(), patient_code: z.string().optional(), q: z.string().optional() }).parse(request.query);
    if (query.patient_code) {
      const patient = await findPatientByCode(query.patient_code);
      return { patients: patient ? [patient] : [] };
    }
    if (query.phone) {
      const patient = await findPatientByPhone(query.phone);
      return { patients: patient ? [patient] : [] };
    }
    return { patients: await searchPatients(query.q ?? "") };
  });

  app.get("/api/patients/:id", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return getPatient(id);
  });

  app.get("/api/patients/:id/history", async (request) => {
    await requireRoles(request, ["reception", "dentist"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return getPatientHistory(id);
  });

  app.patch("/api/patients/:id", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({
      full_name: z.string().min(2).optional(),
      email: z.string().email().nullable().optional(),
      consent_calls: z.boolean().optional(),
      consent_whatsapp: z.boolean().optional(),
      consent_recording: z.boolean().optional(),
    }).parse(request.body);
    return updatePatient(id, {
      fullName: body.full_name,
      email: body.email,
      consentCalls: body.consent_calls,
      consentWhatsapp: body.consent_whatsapp,
      consentRecording: body.consent_recording,
    }, actor(request));
  });

  app.get("/api/doctors", async (request) => {
    const staff = await requireStaff(request);
    const doctors = await listDoctors(staff.role === "reception");
    return { doctors: doctors.map((doctor) => presentDoctor(doctor, staff.role)) };
  });

  app.post("/api/doctors", async (request) => {
    await requireRoles(request, ["reception"]);
    const body = z.object({
      doctor_name: z.string().min(2),
      specialization: z.string().min(2),
      email: z.preprocess((value) => (value === "" ? null : value), z.string().email().optional().nullable()),
      google_calendar_id: z.string().optional(),
      slot_minutes: z.union([z.literal(15), z.literal(20), z.literal(30), z.literal(45), z.literal(60)]).optional(),
      start_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("10:00"),
      end_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("17:00"),
    }).parse(request.body);
    return saveDentist({
      doctorName: body.doctor_name,
      specialization: body.specialization,
      email: body.email,
      googleCalendarId: body.google_calendar_id,
      slotMinutes: body.slot_minutes,
      startTime: body.start_time,
      endTime: body.end_time,
    });
  });

  app.delete("/api/doctors/:id", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return removeDoctor(id, actor(request));
  });

  app.patch("/api/doctors/:id/availability", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ availability_status: z.enum(["available", "unavailable"]) }).parse(request.body);
    return setDoctorAvailability(id, body.availability_status, actor(request));
  });

  app.patch("/api/doctors/:id/availability-phone", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ availability_phone: z.string().nullable() }).parse(request.body);
    return setDoctorAvailabilityPhone(id, body.availability_phone, actor(request));
  });

  // Reception records leave / half-day for a dentist using the same command
  // grammar the dentist would use on WhatsApp or a voice call.
  app.post("/api/doctors/:id/availability-command", async (request) => {
    const staff = await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ command: z.string().min(1).max(200) }).parse(request.body);
    const result = await applyDeskAvailabilityCommand({ doctorId: id, staffId: staff.id, command: body.command, eventKey: randomUUID() });
    return { ok: true, response: result.response };
  });

  app.put("/api/doctors/:id/hours", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({
      weekday: z.number().int().min(0).max(6),
      start_time: z.string(),
      end_time: z.string(),
    }).parse(request.body);
    return setDoctorHours(id, body.weekday, body.start_time, body.end_time);
  });

  app.get("/api/doctors/:id/hours", async (request) => {
    await requireStaff(request);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return { hours: await listHours(id) };
  });

  app.get("/api/doctors/:id/availability", async (request) => {
    await requireStaff(request);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const query = z.object({ date: z.string() }).parse(request.query);
    return { slots: await slots(id, query.date) };
  });

  app.get("/api/appointments", async (request) => {
    const staff = await requireStaff(request);
    const query = z.object({
      status: z.string().optional(),
      doctor_id: z.string().uuid().optional(),
      date: z.string().optional(),
      date_from: z.string().optional(),
      date_to: z.string().optional(),
      patient_id: z.string().uuid().optional(),
      q: z.string().optional(),
    }).parse(request.query);
    if (staff.role === "patient") {
      if (!staff.patient_id) return { appointments: [] };
      const rows = await listAppointments({ patientId: staff.patient_id });
      return {
        appointments: rows.map((row) => presentPatientAppointment({
          id: String(row.id),
          code: String(row.appointment_code ?? ""),
          date: String(row.appointment_date ?? ""),
          time: String(row.start_time ?? ""),
          dentist: String(row.doctor_name ?? ""),
          service: String(row.service_type ?? ""),
          status: String(row.appointment_status ?? ""),
        })),
      };
    }
    const appointments = await listAppointments({ status: query.status, doctorId: query.doctor_id, date: query.date, dateFrom: query.date_from, dateTo: query.date_to, query: query.q, patientId: query.patient_id });
    return {
      appointments: appointments.map(({ patient_name: _patientName, phone_number: _phoneNumber, doctor_name, ...appointment }) => ({
        ...appointment,
        ...(query.patient_id ? { doctor_name } : {}),
      })),
    };
  });

  app.get("/api/appointments/:id", async (request) => {
    const staff = await requireStaff(request);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const appointment = await getAppointment(id);
    if (staff.role === "patient" && String(appointment.patient_id) !== staff.patient_id) {
      throw new HttpError(403, "You do not have access to that");
    }
    return appointment;
  });

  app.post("/api/appointments", async (request) => {
    await requireRoles(request, ["reception"]);
    const body = z.object({
      patient_id: z.string().uuid(),
      doctor_id: z.string().uuid(),
      appointment_date: z.string(),
      start_time: z.string(),
      service_type: z.string().min(2),
    }).parse(request.body);
    const key = headerValue(request, "idempotency-key");
    return book({
      patientId: body.patient_id,
      doctorId: body.doctor_id,
      date: body.appointment_date,
      startTime: body.start_time,
      serviceType: body.service_type,
      source: "dashboard",
      idempotencyKey: key,
      ...splitActor(actor(request)),
    });
  });

  app.patch("/api/appointments/:id", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({
      appointment_status: z.string().optional(),
      appointment_date: z.string().optional(),
      start_time: z.string().optional(),
    }).parse(request.body);
    if (body.appointment_date && body.start_time) {
      return reschedule({
        appointmentId: id,
        date: body.appointment_date,
        startTime: body.start_time,
        idempotencyKey: headerValue(request, "idempotency-key"),
        ...splitActor(actor(request)),
      });
    }
    if (!body.appointment_status) throw new HttpError(400, "Send a status or a new date and time");
    return setAppointmentStatus(id, body.appointment_status, actor(request));
  });

  app.post("/api/appointments/:id/cancel", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return cancelAppointment(id, actor(request).type, actor(request).id);
  });

  app.get("/api/follow-ups", async (request) => {
    await requireRoles(request, ["reception"]);
    const query = z.object({ status: z.string().optional() }).parse(request.query);
    return { follow_ups: await listFollowUps(query.status) };
  });

  app.post("/api/follow-ups", async (request) => {
    await requireRoles(request, ["reception"]);
    const body = z.object({
      patient_id: z.string().uuid(),
      appointment_id: z.string().uuid().optional().nullable(),
      follow_up_type: z.enum(["reminder", "post_visit", "callback", "receptionist", "feedback"]),
      scheduled_at: z.string(),
      notes: z.string().optional(),
    }).parse(request.body);
    return createFollowUp({
      patientId: body.patient_id,
      appointmentId: body.appointment_id,
      type: body.follow_up_type,
      scheduledAt: body.scheduled_at,
      notes: body.notes,
    });
  });

  app.patch("/api/follow-ups/:id", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ status: z.enum(["scheduled", "dialing", "completed", "cancelled", "failed"]) }).parse(request.body);
    return updateFollowUp(id, body.status);
  });

  app.post("/api/follow-ups/:id/call", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const rows = await sql<Record<string, unknown>[]>`
      select f.*, p.phone_number, p.consent_calls from follow_ups f
      join patients p on p.id = f.patient_id where f.id = ${id}::uuid
    `;
    const row = rows[0];
    if (!row) throw new HttpError(404, "Follow-up not found");
    return dialFollowUp(row);
  });

  app.get("/api/calls", async (request) => {
    const staff = await requireStaff(request);
    const query = z.object({ call_type: z.enum(["inbound", "outbound"]).optional(), patient_code: z.string().optional() }).parse(request.query);
    if (query.patient_code) {
      await requireRoles(request, ["reception"]);
      const patient = await findPatientByCode(query.patient_code);
      if (!patient) return { calls: [] };
      return { calls: await listCalls(query.call_type, undefined, String(patient.id)) };
    }
    if (staff.role === "patient") {
      if (!staff.patient_id) return { calls: [] };
      const patient = await getPatient(staff.patient_id);
      const phone = typeof patient.phone_number === "string" ? patient.phone_number : "";
      if (!phone) return { calls: [] };
      const calls = await listCalls(query.call_type, phone);
      return { calls: calls.map(patientCallView) };
    }
    return { calls: await listCalls(query.call_type) };
  });

  app.get("/api/voice/sessions", async (request) => {
    await requireRoles(request, ["reception"]);
    return { sessions: await listSessions() };
  });

  app.get("/api/notifications", async (request) => {
    await requireRoles(request, ["reception"]);
    return { notifications: await listNotifications() };
  });

  app.get("/api/integrations/jobs", async (request) => {
    await requireRoles(request, ["reception"]);
    return { jobs: await listJobs() };
  });

  app.post("/api/integrations/google-calendar/sync", async (request) => {
    await requireRoles(request, ["reception"]);
    return { requeued: await requeueFailedJobs() };
  });

  app.get("/api/integrations/google-calendar/connect", async (request, reply) => {
    await requireRoles(request, ["reception"]);
    const query = z.object({ doctor_id: z.string().uuid() }).parse(request.query);
    reply.redirect(await googleConnectUrl(query.doctor_id));
  });

  app.get("/api/integrations/google-calendar/callback", async (request, reply) => {
    const query = z.object({ code: z.string(), state: z.string() }).parse(request.query);
    const doctorId = await googleDoctorFromState(query.state);
    const refresh = await exchangeGoogleCode(query.code);
    await saveDoctorToken(doctorId, encryptSecret(refresh));
    reply.redirect(`${config.WEB_ORIGIN}/doctors?google=connected`);
  });

  app.post("/api/integrations/whatsapp/send", async (request) => {
    await requireRoles(request, ["reception"]);
    const body = z.object({
      patient_id: z.string().uuid(),
      appointment_id: z.string().uuid().optional(),
      template_kind: z.enum(["confirmation", "reminder", "reschedule", "cancellation", "follow_up", "feedback"]),
    }).parse(request.body);
    if (!body.appointment_id) throw new HttpError(400, "Choose an appointment for this message");
    await sql`
      insert into integration_jobs (job_type, payload)
      values ('whatsapp_send', ${sql.json({ appointment_id: body.appointment_id, template_kind: body.template_kind })})
    `;
    return { queued: true };
  });

  app.get("/api/integrations/whatsapp/webhook", async (request, reply) => {
    const query = request.query as Record<string, string>;
    if (query["hub.mode"] === "subscribe" && query["hub.verify_token"] === config.WHATSAPP_VERIFY_TOKEN) {
      return reply.send(query["hub.challenge"]);
    }
    throw new HttpError(403, "WhatsApp verification failed");
  });

  app.post("/api/integrations/whatsapp/webhook", async (request) => {
    if (!config.WHATSAPP_APP_SECRET) throw new HttpError(503, "WhatsApp app secret is not configured");
    const signature = headerValue(request, "x-hub-signature-256") ?? "";
    if (!safeEqual(signature, whatsAppSignature(request.rawBody ?? ""))) throw new HttpError(401, "WhatsApp signature was rejected");
    const body = request.body as {
      entry?: Array<{ changes?: Array<{ value?: {
        metadata?: { phone_number_id?: string };
        messages?: Array<{ id: string; from: string; type: string; text?: { body?: string } }>;
        statuses?: Array<{ id: string; status: string }>;
      } }> }>;
    };
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (value?.metadata?.phone_number_id && value.metadata.phone_number_id !== config.WHATSAPP_PHONE_NUMBER_ID) continue;
        for (const message of value?.messages ?? []) {
          if (message.type !== "text" || !message.text?.body) continue;
          const result = await applyDoctorAvailabilityCommand({
            phone: message.from,
            command: message.text.body,
            source: "whatsapp",
            eventKey: message.id,
          });
          if (result.authorized && result.response) {
            await sendWhatsAppText(message.from, result.response);
          }
        }
        for (const status of value?.statuses ?? []) {
          const mapped = status.status === "read" || status.status === "delivered" || status.status === "failed" || status.status === "sent"
            ? status.status
            : "sent";
          await updateNotificationStatus(status.id, mapped);
        }
      }
    }
    return { ok: true };
  });

  app.get("/api/dnd", async (request) => {
    await requireRoles(request, ["reception"]);
    return { numbers: await listDnd() };
  });

  app.post("/api/dnd", async (request) => {
    await requireRoles(request, ["reception"]);
    const body = z.object({ phone_number: z.string(), reason: z.string().default("Patient opt-out") }).parse(request.body);
    await addDnd(body.phone_number, body.reason);
    return { ok: true };
  });

  app.delete("/api/dnd", async (request) => {
    await requireRoles(request, ["reception"]);
    const query = z.object({ phone_number: z.string() }).parse(request.query);
    await removeDnd(query.phone_number);
    return { ok: true };
  });

  app.post("/api/voice/outbound", async (request) => {
    await requireRoles(request, ["reception"]);
    const body = z.object({ follow_up_id: z.string().uuid() }).parse(request.body);
    const rows = await sql<Record<string, unknown>[]>`
      select f.*, p.phone_number, p.consent_calls from follow_ups f
      join patients p on p.id = f.patient_id where f.id = ${body.follow_up_id}::uuid
    `;
    if (!rows[0]) throw new HttpError(404, "Follow-up not found");
    return dialFollowUp(rows[0]);
  });

  app.post("/api/voice/campaigns", async (request) => {
    await requireRoles(request, ["reception"]);
    const body = z.object({
      name: z.string().min(3).max(50),
      follow_up_ids: z.array(z.string().uuid()).min(1).max(1000),
      start: z.string(),
      end: z.string(),
    }).parse(request.body);
    const rows = await sql<Record<string, unknown>[]>`
      select f.id, f.follow_up_type, p.id as patient_id, p.phone_number, p.consent_calls
      from follow_ups f join patients p on p.id = f.patient_id
      where f.id = any(${body.follow_up_ids}::uuid[])
    `;
    const users = [];
    for (const row of rows) {
      const phone = toE164(String(row.phone_number));
      if (!row.consent_calls || (await isDnd(phone))) continue;
      users.push({ phone, patientId: String(row.patient_id), purpose: String(row.follow_up_type) });
    }
    if (!users.length) throw new HttpError(400, "No consented patients remain after the do-not-call check");
    const created = await createReminderCampaign({ name: body.name, users, start: body.start, end: body.end });
    await recordCampaign(created.campaignId, body.name, created.status);
    return created;
  });

  app.post("/api/voice/campaigns/:id/status", async (request) => {
    await requireRoles(request, ["reception"]);
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const body = z.object({ action: z.enum(["pause", "resume", "cancel"]) }).parse(request.body);
    return setCampaignAction(id, body.action);
  });

  app.post("/api/voice/deployment/webhook", async (request) => {
    await requireRoles(request, ["reception"]);
    return pointDeploymentWebhook();
  });

  app.get("/api/voice/analytics", async (request) => {
    await requireRoles(request, ["reception"]);
    const query = z.object({
      start: z.string(),
      end: z.string(),
      app_id: z.string().optional(),
    }).parse(request.query);
    const appId = query.app_id || config.ELEVENLABS_AGENT_ID;
    const [attempts, interactions] = await Promise.all([
      listAttempts(appId, query.start, query.end),
      listInteractions(appId, query.start, query.end),
    ]);
    return { attempts, interactions };
  });

  app.post("/api/voice/webhook/elevenlabs/:token", async (request) => {
    const { token } = z.object({ token: z.string() }).parse(request.params);
    if (!safeEqual(token, config.VOICE_WEBHOOK_TOKEN)) throw new HttpError(401, "Voice webhook token was rejected");
    const event = request.body as Record<string, unknown>;
    if (event.type !== "post_call_transcription" && event.type !== "call_initiation_failure") return { ok: true, ignored: true };
    const data = event.data as Record<string, unknown>;
    const clientData = data.conversation_initiation_client_data as Record<string, unknown> | undefined;
    const variables = clientData?.dynamic_variables as Record<string, unknown> | undefined;
    const metadata = data.metadata as Record<string, unknown> | undefined;
    const phoneCall = metadata?.phone_call as Record<string, unknown> | undefined;
    const body: Record<string, unknown> = {
      conversation_id: data.conversation_id,
      interaction_id: data.conversation_id,
      conversation_initiation_client_data: clientData,
      final_agent_variables: variables,
      interaction_transcript: data.transcript,
      duration: metadata?.call_duration_secs,
      status: event.type === "call_initiation_failure" ? "failed" : data.status,
      call_successful: (data.analysis as Record<string, unknown> | undefined)?.call_successful,
      transcript_summary: (data.analysis as Record<string, unknown> | undefined)?.transcript_summary,
      user_phone_number: phoneCall?.external_number ?? phoneCall?.caller_id ?? phoneCall?.caller_number ?? variables?.system__caller_id ?? variables?.caller_phone_number,
      caller_phone_number: phoneCall?.external_number ?? phoneCall?.caller_id ?? phoneCall?.caller_number ?? variables?.system__caller_id ?? variables?.caller_phone_number,
      direction: phoneCall?.direction ?? variables?.system__call_direction ?? variables?.agent_type,
      webhook_config: { metadata: { purpose: variables?.purpose ?? variables?.call_purpose } },
    };
    body.attempt_id = data.conversation_id;
    const kind = variables?.agent_type === "inbound" || body.direction === "inbound" ? "inbound" : "instant";
    const eventKey = `${String(data.conversation_id ?? "")}:${String(event.type)}`;
    if (!eventKey) throw new HttpError(400, "ElevenLabs webhook did not include a conversation id");
    if (!(await acceptWebhook(kind, eventKey))) return { ok: true, duplicate: true };
    await applyVoiceResult(kind, body);
    return { ok: true };
  });

  app.post("/api/voice/inbound", async (request, reply) => handleVoiceWebhook(request, reply));
  app.post("/api/voice/webhook", async (request, reply) => handleVoiceWebhook(request, reply));

  app.post("/api/voice/patient-context", async (request) => {
    requireTool(request);
    const body = z.object({
      phone_number: z.string().optional(),
      patient_code: z.string().optional(),
      call_session_id: z.string(),
      agent_type: z.enum(["inbound", "outbound"]),
      verification_token: z.string().optional(),
    }).parse(request.body);
    if (body.verification_token) {
      const patient = await requireVerified(body.verification_token);
      const context = await patientContext(String(patient.id));
      await touchSession({
        patientId: String(patient.id),
        callSessionId: body.call_session_id,
        agentType: body.agent_type,
        status: "verified",
        extracted: { verified: true },
      });
      return context;
    }
    if (!body.phone_number && !body.patient_code) throw new HttpError(400, "Provide a phone number or patient ID");
    const patient = body.patient_code
      ? await findPatientByCode(body.patient_code)
      : await findPatientByPhone(body.phone_number!);
    await touchSession({
      patientId: patient ? String(patient.id) : null,
      callSessionId: body.call_session_id,
      agentType: body.agent_type,
      status: "unverified",
      extracted: { known_patient: Boolean(patient) },
    });
    return { known_patient: Boolean(patient), verification_required: true };
  });

  app.post("/api/voice/tools/identify-doctor-caller", async (request) => {
    requireTool(request);
    const body = z.object({ caller_phone_number: z.string().optional().default("") }).parse(request.body);
    return identifyDoctorCaller(body.caller_phone_number);
  });

  app.post("/api/voice/tools/doctor-availability", async (request) => {
    requireTool(request);
    const body = z.object({
      caller_phone_number: z.string().min(8),
      command: z.string().min(1).max(500),
      call_session_id: z.string().min(1).max(256),
    }).parse(request.body);
    const commandHash = createHash("sha256").update(body.command.trim().replace(/\s+/g, " ").toUpperCase()).digest("hex");
    const result = await applyDoctorAvailabilityCommand({
      phone: body.caller_phone_number,
      command: body.command,
      source: "voice",
      eventKey: `${body.call_session_id}:${commandHash}`,
    });
    if (!result.authorized) throw new HttpError(403, "This caller is not registered for dentist availability commands");
    return { ok: true, spoken_response: result.response, duplicate: result.duplicate ?? false };
  });

  app.post("/api/voice/tools/verify", async (request) => {
    requireTool(request);
    const body = z.object({
      phone_number: z.string().optional(),
      patient_code: z.string().optional(),
      spoken_name: z.string().min(2),
      call_session_id: z.string(),
      agent_type: z.enum(["inbound", "outbound"]).default("inbound"),
    }).parse(request.body);
    if (!body.phone_number && !body.patient_code) throw new HttpError(400, "Provide a phone number or patient ID");
    const result = await issueVerification({
      phone: body.phone_number,
      patientCode: body.patient_code,
      spokenName: body.spoken_name,
      callSessionId: body.call_session_id,
    });
    if (result.verified && result.patient_id) {
      await touchSession({
        patientId: result.patient_id,
        callSessionId: body.call_session_id,
        agentType: body.agent_type,
        status: "verified",
        extracted: { verified: true },
      });
    }
    return result;
  });

  app.post("/api/voice/tools/patient-appointments", async (request) => {
    requireTool(request);
    const body = z.object({ verification_token: z.string().min(1) }).parse(request.body);
    const patient = await requireVerified(body.verification_token);
    const context = await patientContext(String(patient.id));
    return {
      appointments: context.upcoming.map((appointment) => ({
        appointment_id: appointment.appointment_id,
        appointment_code: appointment.appointment_code,
        appointment_date: appointment.appointment_date,
        start_time: appointment.start_time,
        service_type: appointment.service_type,
        doctor_name: appointment.doctor_name,
        appointment_status: appointment.appointment_status,
      })),
    };
  });

  app.post("/api/voice/tools/availability", async (request) => {
    requireTool(request);
    const body = z.object({
      doctor_id: z.string().uuid().optional(),
      doctor_name: z.string().optional().default(""),
      date: z.string(),
    }).parse(request.body);
    let doctorId = body.doctor_id;
    if (!doctorId && body.doctor_name.trim()) {
      const matches = await findDoctorByName(body.doctor_name);
      if (!matches[0]) throw new HttpError(404, "No dentist matches that name");
      doctorId = String(matches[0].id);
    }
    if (doctorId) {
      const availableSlots = await slots(doctorId, body.date);
      const available = Array.isArray(availableSlots) && availableSlots.length > 0;
      return {
        doctor_id: doctorId,
        doctor_name: body.doctor_name || null,
        requested_date: body.date,
        available,
        availability_status: available ? "available" : "unavailable",
        slots: availableSlots,
      };
    }
    for (const doctor of await listDoctors(false)) {
      const availableSlots = await slots(String(doctor.id), body.date);
      if (Array.isArray(availableSlots) && availableSlots.length) {
        return {
          doctor_id: String(doctor.id),
          doctor_name: String(doctor.doctor_name),
          requested_date: body.date,
          available: true,
          availability_status: "available",
          slots: availableSlots,
        };
      }
    }
    return {
      doctor_id: null,
      doctor_name: null,
      requested_date: body.date,
      available: false,
      availability_status: "unavailable",
      slots: [],
    };
  });

  app.post("/api/voice/tools/book", async (request) => {
    requireTool(request);
    const body = z.object({
      verification_token: z.string().optional(),
      full_name: z.string().optional(),
      phone_number: z.string().optional(),
      email: z.string().email().optional().nullable(),
      doctor_id: z.string().uuid(),
      date: z.string(),
      start_time: z.string(),
      service_type: z.string().min(2),
      call_session_id: z.string(),
      agent_type: z.enum(["inbound", "outbound"]).default("inbound"),
      consent_calls: z.boolean(),
      consent_whatsapp: z.boolean(),
      consent_recording: z.boolean(),
      idempotency_key: z.string().min(8),
    }).parse(request.body);
    if (!body.consent_calls) throw new HttpError(400, "The patient needs to agree to this call record before booking");
    let patientId: string;
    if (body.verification_token) {
      const patient = await requireVerified(body.verification_token);
      const phoneNumber = body.phone_number ?? String(patient.phone_number);
      if (toE164(String(patient.phone_number)) !== toE164(phoneNumber)) {
        throw new HttpError(403, "The verified patient does not match this phone number");
      }
      patientId = String(patient.id);
      await upsertPatient({
        fullName: String(patient.full_name),
        phone: phoneNumber,
        email: body.email,
        consentCalls: body.consent_calls,
        consentWhatsapp: body.consent_whatsapp,
        consentRecording: body.consent_recording,
        actorType: "voice",
        actorId: body.call_session_id,
      });
    } else {
      if (!body.phone_number) throw new HttpError(400, "Ask for the patient's phone number");
      if (!body.full_name) throw new HttpError(400, "Ask for the patient's full name");
      const existing = await findPatientByPhone(body.phone_number);
      if (existing && !namesMatch(String(existing.full_name), body.full_name)) {
        throw new HttpError(403, "Please confirm the full name on this number before booking");
      }
      const saved = await upsertPatient({
        fullName: body.full_name,
        phone: body.phone_number,
        email: body.email,
        consentCalls: true,
        consentWhatsapp: body.consent_whatsapp,
        consentRecording: body.consent_recording,
        actorType: "voice",
        actorId: body.call_session_id,
      });
      patientId = String((saved.patient as { id: string }).id);
    }
    const result = await book({
      patientId,
      doctorId: body.doctor_id,
      date: body.date,
      startTime: body.start_time,
      serviceType: body.service_type,
      source: body.agent_type === "outbound" ? "outbound_voice" : "inbound_voice",
      callSessionId: body.call_session_id,
      idempotencyKey: body.idempotency_key,
      actorType: "voice",
      actorId: body.call_session_id,
    });
    await touchSession({
      patientId,
      callSessionId: body.call_session_id,
      agentType: body.agent_type,
      status: "booked",
      extracted: { appointment_code: (result.appointment as { appointment_code?: string })?.appointment_code },
    });
    return result;
  });

  app.post("/api/voice/tools/reschedule", async (request) => toolChange(request, "reschedule"));
  app.post("/api/voice/tools/cancel", async (request) => toolChange(request, "cancel"));

  app.post("/api/voice/tools/receptionist", async (request) => {
    requireTool(request);
    const body = z.object({
      phone_number: z.string(),
      full_name: z.string().optional(),
      verification_token: z.string().optional(),
      call_session_id: z.string(),
      note: z.string().default("Patient asked for the receptionist"),
    }).parse(request.body);
    const patient = body.verification_token
      ? await requireVerified(body.verification_token)
      : await ensureCaller(body.phone_number, body.full_name, body.call_session_id);
    const followUp = await createFollowUp({
      patientId: String(patient.id),
      type: "receptionist",
      scheduledAt: new Date().toISOString(),
      notes: body.note,
    });
    return {
      ok: true,
      follow_up_id: followUp.id,
      receptionist_phone: config.RECEPTIONIST_PHONE || null,
      spoken: "I will ask the receptionist to call you back. I cannot give dental or medical advice.",
    };
  });

  app.post("/api/voice/tools/outcome", async (request) => {
    requireTool(request);
    const body = z.object({
      call_session_id: z.string(),
      phone_number: z.string(),
      agent_type: z.enum(["inbound", "outbound"]).default("outbound"),
      outcome: z.string(),
      summary: z.string().max(2000).optional(),
      verification_token: z.string().optional(),
    }).parse(request.body);
    if (!isCallOutcome(body.outcome)) throw new HttpError(400, "That call outcome is not supported");
    const patient = body.verification_token ? await patientFromToken(body.verification_token) : await findPatientByPhone(body.phone_number);
    if (body.outcome === "medical_question") {
      if (patient) {
        await createFollowUp({
          patientId: String(patient.id),
          type: "receptionist",
          scheduledAt: new Date().toISOString(),
          notes: body.summary ?? "Patient asked a clinical question",
        });
      }
      return {
        ok: true,
        spoken: "I cannot diagnose a dental problem or suggest treatment. I will ask the clinic team to call you.",
      };
    }
    await saveCall({
      patientId: patient ? String(patient.id) : null,
      callSessionId: body.call_session_id,
      phone: toE164(body.phone_number),
      callType: body.agent_type,
      status: "in_progress",
      summary: body.summary,
      outcome: body.outcome,
    });
    return { ok: true };
  });

  async function toolChange(request: FastifyRequest, action: "reschedule" | "cancel") {
    requireTool(request);
    const body = z.object({
      verification_token: z.string(),
      appointment_id: z.string().uuid(),
      date: z.string().optional(),
      start_time: z.string().optional(),
      idempotency_key: z.string().optional(),
      patient_confirmed: z.boolean().optional(),
    }).parse(request.body);
    const patient = await requireVerified(body.verification_token);
    const appointment = await getAppointment(body.appointment_id);
    if (String(appointment.patient_id) !== String(patient.id)) {
      throw new HttpError(403, "That appointment belongs to a different patient");
    }
    if (action === "cancel") return cancelAppointment(body.appointment_id, "voice", body.verification_token);
    if (body.patient_confirmed !== true) throw new HttpError(400, "The patient must confirm the new appointment date and time");
    if (!body.date || !body.start_time) throw new HttpError(400, "A new date and time are required");
    return reschedule({
      appointmentId: body.appointment_id,
      date: body.date,
      startTime: body.start_time,
      idempotencyKey: body.idempotency_key,
      actorType: "voice",
      actorId: body.verification_token,
    });
  }

  async function handleVoiceWebhook(request: FastifyRequest, _reply: FastifyReply) {
    const header = headerValue(request, "x-voice-token");
    if (!header || !safeEqual(header, config.VOICE_WEBHOOK_TOKEN)) throw new HttpError(401, "Voice webhook token was rejected");
    const body = request.body as Record<string, unknown>;
    const kind = classifyWebhook(body);
    const eventKey = kind === "inbound" ? String(body.interaction_id) : String(body.attempt_id);
    if (!(await acceptWebhook(`header-${kind}`, eventKey))) return { ok: true, duplicate: true };
    await applyVoiceResult(kind, body);
    return { ok: true };
  }

  const webDist = [path.resolve(process.cwd(), "apps/web/dist"), path.resolve(process.cwd(), "../web/dist")].find((candidate) =>
    existsSync(candidate),
  );
  if (webDist) {
    await app.register(fastifyStatic, { root: webDist });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith("/api")) return reply.code(404).send({ message: "Not found" });
      return reply.sendFile("index.html");
    });
  }

  return app;
}

// Vercel's Fastify runtime uses this file as the function entrypoint. Export
// the app instance so requests are dispatched through Fastify's route table.
const app = await buildApp();
export default app;

function headerValue(request: FastifyRequest, name: string) {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function splitActor(value: { type: string; id: string }) {
  return { actorType: value.type, actorId: value.id };
}

async function ensureCaller(phone: string, fullName: string | undefined, callSessionId: string) {
  const existing = await findPatientByPhone(phone);
  if (existing) return existing;
  if (!fullName) throw new HttpError(400, "Ask for the caller's name before transferring to the receptionist");
  const saved = await upsertPatient({
    fullName,
    phone,
    consentCalls: true,
    consentWhatsapp: false,
    consentRecording: false,
    actorType: "voice",
    actorId: callSessionId,
  });
  return saved.patient as Record<string, unknown>;
}

async function applyVoiceResult(kind: "campaign" | "instant" | "inbound", body: Record<string, unknown>) {
  const sessionId = kind === "inbound" ? String(body.interaction_id) : String(body.attempt_id);
  let phone = typeof body.user_phone_number === "string" ? body.user_phone_number : "";
  if (!phone) {
    const existing = await sql<{ phone_number: string }[]>`
      select phone_number from call_logs where call_session_id = ${sessionId} limit 1
    `;
    phone = existing[0]?.phone_number ?? "";
  }
  if (!phone) throw new HttpError(400, "The voice webhook did not include a phone number");
  let patient = await findPatientByPhone(phone).catch(() => null);
  const variables = (body.final_agent_variables ?? body.output_agent_variables) as Record<string, unknown> | null;
  const spoken = spokenBooking(variables);
  let outcome = variables && typeof variables.call_outcome === "string" && isCallOutcome(variables.call_outcome) ? variables.call_outcome : null;
  let summary = transcriptText(body.interaction_transcript);
  if (spoken) {
    try {
      const saved = await upsertPatient({
        fullName: spoken.fullName,
        phone,
        consentCalls: variables?.consent_calls === true,
        consentWhatsapp: variables?.consent_whatsapp === true,
        consentRecording: variables?.consent_recording === true,
        actorType: "voice",
        actorId: sessionId,
      });
      const savedPatient = saved.patient as Record<string, unknown> | undefined;
      if (savedPatient?.id) patient = { id: String(savedPatient.id) };

      const bookings = await sql<{ id: string }[]>`
        select id from appointments
        where call_session_id = ${sessionId}
          and appointment_status <> 'cancelled'
        limit 1
      `;
      if (!bookings[0]) {
        outcome = null;
        summary = [summary, "Patient details were saved, but no appointment was confirmed by the booking API."]
          .filter(Boolean)
          .join(" ");
      } else {
        outcome = "confirmed";
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "The appointment could not be saved";
      summary = [summary, `Patient details were not saved: ${message}`].filter(Boolean).join(" ");
    }
  }
  const connected = kind === "inbound" || body.status === "connected" || body.status === "done" || body.connectivity_status === "connected";
  await saveCall({
    patientId: patient ? String(patient.id) : null,
    callSessionId: sessionId,
    interactionId: typeof body.interaction_id === "string" ? body.interaction_id : null,
    phone,
    callType: kind === "inbound" ? "inbound" : "outbound",
    status: connected ? "connected" : String(body.status ?? body.connectivity_status ?? "failed"),
    duration: typeof body.duration === "number" ? body.duration : null,
    summary,
    outcome,
    purpose: metadataPurpose(body),
    transcript: body.interaction_transcript,
    variables,
  });
  if (patient && kind !== "inbound") {
    await sql`
      update follow_ups set
        status = case
          when ${connected} then 'completed'
          when attempt_count >= 3 then 'failed'
          else 'scheduled'
        end,
        completed_at = case when ${connected} then now() else completed_at end,
        scheduled_at = case when ${connected} or attempt_count >= 3 then scheduled_at else now() + interval '30 minutes' end
      where id = (
        select id from follow_ups
        where patient_id = ${String(patient.id)}::uuid and status = 'dialing'
        order by updated_at desc limit 1
      )
    `;
  }
  await touchSession({
    patientId: patient ? String(patient.id) : null,
    callSessionId: sessionId,
    agentType: kind === "inbound" ? "inbound" : "outbound",
    status: connected ? "completed" : "ended",
    extracted: variables ?? {},
  });
}

function metadataPurpose(body: Record<string, unknown>) {
  const webhook = body.webhook_config;
  if (!webhook || typeof webhook !== "object") return null;
  const metadata = (webhook as { metadata?: { purpose?: string } }).metadata;
  return metadata?.purpose ?? null;
}

function transcriptText(value: unknown) {
  if (!Array.isArray(value)) return null;
  return value
    .map((turn) => {
      if (!turn || typeof turn !== "object") return "";
      const row = turn as { role?: string; en_text?: string; message?: string };
      return `${row.role ?? "speaker"}: ${row.en_text ?? row.message ?? ""}`;
    })
    .join(" ")
    .slice(0, 4000);
}
