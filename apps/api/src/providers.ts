import { google } from "googleapis";
import { SignJWT, jwtVerify } from "jose";
import { config, templateName, webhookUrl } from "./config.js";
import { decryptSecret } from "./crypto.js";
import { doctorCredential, getAppointment, markCalendar, recordNotification } from "./clinic.js";
import { HttpError } from "./db.js";
import {
  kolkataDateTime,
  whatsAppRecipient,
} from "./domain.js";

const elevenLabsApi = "https://api.elevenlabs.io/v1";

async function elevenLabs(path: string, init: RequestInit = {}) {
  const response = await fetch(`${elevenLabsApi}${path}`, {
    ...init,
    headers: {
      "xi-api-key": config.ELEVENLABS_API_KEY,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const text = await response.text();
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!response.ok) {
    const detail = body.detail && typeof body.detail === "object" ? (body.detail as { message?: string }).message : undefined;
    const message = detail || (typeof body.message === "string" ? body.message : text);
    throw new HttpError(response.status, `ElevenLabs: ${message}`);
  }
  return body;
}

export async function placeInstantCall(input: {
  phone: string;
  purpose: string;
  patientId: string;
  appointmentId?: string | null;
  agentVariables?: Record<string, string>;
  initialBotMessage?: string | null;
}) {
  const variables = {
    ...(input.agentVariables ?? {
      call_purpose: input.purpose,
      verification_required: "true",
      clinic_name: config.CLINIC_NAME,
    }),
    patient_id: input.patientId,
    purpose: input.purpose,
    agent_type: "outbound",
    ...(input.appointmentId ? { appointment_id: input.appointmentId } : {}),
  };
  const result = await elevenLabs("/convai/sip-trunk/outbound-call", {
    method: "POST",
    body: JSON.stringify({
      agent_id: config.ELEVENLABS_AGENT_ID,
      agent_phone_number_id: config.ELEVENLABS_PHONE_NUMBER_ID,
      to_number: input.phone,
      conversation_initiation_client_data: {
        dynamic_variables: variables,
        ...(input.initialBotMessage ? { conversation_config_override: { agent: { first_message: input.initialBotMessage } } } : {}),
      },
    }),
  });
  if (typeof result.conversation_id !== "string") throw new HttpError(502, "ElevenLabs did not return a conversation id");
  return result.conversation_id;
}

export async function createReminderCampaign(input: {
  name: string;
  users: Array<{ phone: string; patientId: string; purpose: string }>;
  start: string;
  end: string;
}) {
  const created = await elevenLabs("/convai/outbound-campaigns/campaigns/submit", {
    method: "POST",
    body: JSON.stringify({
      call_name: input.name.slice(0, 50),
      agent_id: config.ELEVENLABS_AGENT_ID,
      channel_config: { channel: "phone", agent_phone_number_id: config.ELEVENLABS_PHONE_NUMBER_ID },
      variant: "advanced",
      timezone: "Asia/Kolkata",
      scheduled_time_unix: Math.floor(new Date(input.start).getTime() / 1000),
      recipients: input.users.map((user) => ({
        phone_number: user.phone,
        dynamic_variables: {
          patient_id: user.patientId,
          call_purpose: user.purpose,
          verification_required: "true",
          agent_type: "outbound",
        },
      })),
      policy: {
        timezone: "Asia/Kolkata",
        retry: { retry_delay_seconds: 1800, max_short_retries: 2, max_total_calls: 3 },
        calling_periods: [{ weekdays: [1, 2, 3, 4, 5], intervals: [{ start: "10:00", end: "17:00" }] }],
        data_collection: {},
        followup_context: {},
        date_overrides: [{ start_date: input.start.slice(0, 10), end_date: input.end.slice(0, 10) }],
      },
    }),
  });
  const campaign = created.campaign as Record<string, unknown> | undefined;
  const campaignId = String(campaign?.campaign_id ?? "");
  if (!campaignId) throw new HttpError(502, "ElevenLabs did not return a campaign id");
  return { campaignId, cohortId: campaignId, status: String(campaign?.status ?? "active") };
}

export async function setCampaignAction(campaignId: string, action: "pause" | "resume" | "cancel") {
  const actionPath = action === "cancel" ? "stop" : action;
  return elevenLabs(`/convai/outbound-campaigns/campaigns/${encodeURIComponent(campaignId)}/${actionPath}`, { method: "POST" });
}

export async function pointDeploymentWebhook() {
  if (!config.PUBLIC_BASE_URL.startsWith("https://")) throw new HttpError(400, "Set PUBLIC_BASE_URL to the public https address ElevenLabs can reach");
  return { webhook_url: webhookUrl(), instructions: "Set this as the agent post-call webhook and add the matching VOICE_WEBHOOK_TOKEN to the URL." };
}

export async function listAttempts(appId: string, start: string, end: string) {
  const params = new URLSearchParams({ agent_id: appId || config.ELEVENLABS_AGENT_ID, call_start_after_unix: String(Math.floor(new Date(start).getTime() / 1000)), call_start_before_unix: String(Math.floor(new Date(end).getTime() / 1000)), page_size: "100" });
  return elevenLabs(`/convai/conversations?${params}`);
}

export async function listInteractions(appId: string, start: string, end: string) {
  return listAttempts(appId, start, end);
}

function googleAuth() {
  if (!config.GOOGLE_CLIENT_ID || !config.GOOGLE_CLIENT_SECRET || !config.GOOGLE_REDIRECT_URI) {
    throw new HttpError(503, "Google Calendar OAuth is not configured");
  }
  return new google.auth.OAuth2(config.GOOGLE_CLIENT_ID, config.GOOGLE_CLIENT_SECRET, config.GOOGLE_REDIRECT_URI);
}

const stateSecret = new TextEncoder().encode(config.JWT_SECRET);

export async function googleConnectUrl(doctorId: string) {
  const client = googleAuth();
  const state = await new SignJWT({ doctorId }).setProtectedHeader({ alg: "HS256" }).setExpirationTime("15m").sign(stateSecret);
  return client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: ["https://www.googleapis.com/auth/calendar.events"],
    state,
  });
}

export async function googleDoctorFromState(state: string) {
  const { payload } = await jwtVerify(state, stateSecret);
  if (typeof payload.doctorId !== "string") throw new HttpError(400, "Google sign-in state was invalid");
  return payload.doctorId;
}

export async function exchangeGoogleCode(code: string) {
  const client = googleAuth();
  const { tokens } = await client.getToken(code);
  if (!tokens.refresh_token) throw new HttpError(400, "Google did not return a refresh token. Connect again and grant offline access.");
  return tokens.refresh_token;
}

async function calendarFor(doctorId: string) {
  const credential = await doctorCredential(doctorId);
  if (!credential) throw new HttpError(409, "This dentist has not connected Google Calendar");
  const client = googleAuth();
  client.setCredentials({ refresh_token: decryptSecret(String(credential.refresh_token_ciphertext)) });
  return google.calendar({ version: "v3", auth: client });
}

export async function syncCalendarJob(appointmentId: string, cancel: boolean) {
  const appointment = await getAppointment(appointmentId);
  const doctorId = String(appointment.doctor_id);
  if (cancel) {
    const eventId = appointment.google_calendar_event_id ? String(appointment.google_calendar_event_id) : "";
    if (!eventId) {
      await markCalendar(appointmentId, "not_required", null, null);
      return;
    }
    const calendar = await calendarFor(doctorId);
    try {
      await calendar.events.delete({ calendarId: String(appointment.google_calendar_id || "primary"), eventId });
    } catch (error) {
      const status = typeof error === "object" && error && "code" in error ? Number((error as { code: number }).code) : 0;
      if (status !== 404 && status !== 410) throw error;
    }
    await markCalendar(appointmentId, "synced", eventId, null);
    return;
  }
  const calendar = await calendarFor(doctorId);
  const requestBody = {
    summary: `${config.CLINIC_NAME}: ${appointment.patient_name} — ${appointment.service_type}`,
    description: `Appointment ${appointment.appointment_code}. Phone ${appointment.phone_number}.`,
    start: {
      dateTime: kolkataDateTime(String(appointment.appointment_date).slice(0, 10), String(appointment.start_time)),
      timeZone: "Asia/Kolkata",
    },
    end: {
      dateTime: kolkataDateTime(String(appointment.appointment_date).slice(0, 10), String(appointment.end_time)),
      timeZone: "Asia/Kolkata",
    },
  };
  const calendarId = String(appointment.google_calendar_id || "primary");
  const existing = appointment.google_calendar_event_id ? String(appointment.google_calendar_event_id) : "";
  const event = existing
    ? await calendar.events.patch({ calendarId, eventId: existing, requestBody })
    : await calendar.events.insert({ calendarId, requestBody });
  await markCalendar(appointmentId, "synced", event.data.id ?? existing, null);
}

export async function sendWhatsApp(appointmentId: string, kind: string) {
  if (!config.WHATSAPP_TOKEN || !config.WHATSAPP_PHONE_NUMBER_ID) {
    throw new HttpError(503, "WhatsApp Cloud API is not configured");
  }
  const name = templateName(kind);
  if (!name) throw new HttpError(503, `WhatsApp template for ${kind} is not configured`);
  const appointment = await getAppointment(appointmentId);
  const response = await fetch(`https://graph.facebook.com/v22.0/${config.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: whatsAppRecipient(String(appointment.phone_number)),
      type: "template",
      template: {
        name,
        language: { code: "en" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: String(appointment.patient_name) },
              { type: "text", text: String(appointment.appointment_date).slice(0, 10) },
              { type: "text", text: String(appointment.start_time).slice(0, 5) },
              { type: "text", text: String(appointment.doctor_name) },
              { type: "text", text: String(appointment.service_type) },
              { type: "text", text: String(appointment.appointment_code) },
            ],
          },
        ],
      },
    }),
  });
  const body = (await response.json()) as { messages?: Array<{ id: string }>; error?: { message?: string } };
  if (!response.ok) {
    await recordNotification({
      patientId: String(appointment.patient_id),
      appointmentId,
      kind,
      status: "failed",
      error: body.error?.message ?? "WhatsApp rejected the message",
    });
    throw new HttpError(response.status, body.error?.message ?? "WhatsApp rejected the message");
  }
  await recordNotification({
    patientId: String(appointment.patient_id),
    appointmentId,
    kind,
    status: "sent",
    providerMessageId: body.messages?.[0]?.id ?? null,
  });
}

export async function sendWhatsAppText(phone: string, text: string) {
  if (!config.WHATSAPP_TOKEN || !config.WHATSAPP_PHONE_NUMBER_ID) {
    throw new HttpError(503, "WhatsApp Cloud API is not configured");
  }
  const response = await fetch(`https://graph.facebook.com/v22.0/${config.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: whatsAppRecipient(phone),
      type: "text",
      text: { preview_url: false, body: text },
    }),
  });
  const body = (await response.json()) as { error?: { message?: string } };
  if (!response.ok) throw new HttpError(response.status, body.error?.message ?? "WhatsApp rejected the reply");
}
