import { config } from "./config.js";
import { dueFollowUps, getAppointment, isDnd, saveCall, updateFollowUp } from "./clinic.js";
import { asDate, asTime, HttpError, sql } from "./db.js";
import { buildReminderAgentVariables, reminderOpeningLine, toE164 } from "./domain.js";
import { placeInstantCall } from "./providers.js";

export async function dialFollowUp(row: Record<string, unknown>) {
  const phone = toE164(String(row.phone_number));
  if (await isDnd(phone)) {
    await updateFollowUp(String(row.id), "cancelled");
    return { skipped: "dnd" as const };
  }
  if (!row.consent_calls) throw new HttpError(403, "This patient has not consented to calls");

  const purpose = String(row.follow_up_type);
  const patientId = String(row.patient_id);
  const appointmentId = row.appointment_id ? String(row.appointment_id) : null;
  let agentVariables: Record<string, string> | undefined;
  let initialBotMessage: string | undefined;

  if (appointmentId && purpose === "reminder") {
    const appointment = await getAppointment(appointmentId);
    const vars = buildReminderAgentVariables({
      clinicName: config.CLINIC_NAME,
      userName: String(appointment.patient_name),
      doctorName: String(appointment.doctor_name),
      department: String(appointment.specialization || "Dentistry"),
      appointmentDate: asDate(appointment.appointment_date),
      appointmentTime: asTime(appointment.start_time),
      serviceType: String(appointment.service_type),
      appointmentId,
      appointmentCode: String(appointment.appointment_code),
    });
    agentVariables = vars;
    initialBotMessage = reminderOpeningLine({
      clinicName: vars.clinic_name,
      userName: vars.user_name,
      doctorName: vars.doctor_name,
      appointmentDate: vars.appointment_date,
      appointmentTime: vars.appointment_time,
      serviceType: vars.request_reason,
    });
  }

  const attemptId = await placeInstantCall({
    phone,
    purpose,
    patientId,
    appointmentId,
    agentVariables,
    initialBotMessage,
  });
  await saveCall({
    patientId,
    callSessionId: attemptId,
    phone,
    callType: "outbound",
    status: "queued",
    purpose,
  });
  await sql`
    update follow_ups
    set status = 'dialing', attempt_count = attempt_count + 1
    where id = ${String(row.id)}::uuid
  `;
  return { attempt_id: attemptId };
}

export async function dialDueFollowUps() {
  if (config.ELEVENLABS_AUTO_DIAL !== "true") return;
  const due = await dueFollowUps(5);
  for (const row of due) {
    try {
      await dialFollowUp(row);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Call failed";
      await sql`
        update follow_ups
        set status = case when attempt_count + 1 >= 3 then 'failed' else 'scheduled' end,
            scheduled_at = now() + interval '30 minutes',
            attempt_count = attempt_count + 1,
            notes = ${message}
        where id = ${String(row.id)}::uuid
      `;
    }
  }
}
