import { describe, expect, it } from "vitest";
import {
  buildCampaignRequest,
  buildInstantOutboundRequest,
  buildReminderAgentVariables,
  classifyWebhook,
  namesMatch,
  hoursLabel,
  patientCallView,
  presentClientCall,
  presentDoctor,
  presentPatientAppointment,
  reminderOpeningLine,
  reminderScheduledAt,
  spokenBooking,
  toE164,
  whatsAppRecipient,
} from "./domain.js";

describe("client call view", () => {
  it("uses plain language and hides the visit unless it was booked or changed", () => {
    const booked = presentClientCall({
      id: "1",
      patientName: "Desk Test Patient",
      phoneNumber: "+919800099001",
      calledAt: "2026-11-16T04:30:00.000Z",
      callType: "inbound",
      callStatus: "connected",
      durationSeconds: 95,
      outcome: "confirmed",
      summary: "Booked a check-up",
      followUpStatus: "completed",
      appointment: { code: "APT-000001", date: "2026-11-16", time: "10:00", dentist: "Dr. Meera Iyer", service: "Check-up" },
    });
    expect(booked.direction).toBe("They called the clinic");
    expect(booked.duration).toBe("1 min 35 sec");
    expect(booked.outcome).toBe("Booked");
    expect(booked.appointment?.code).toBe("APT-000001");
    expect(booked.desk).toEqual({ status: "connected", summary: "Booked a check-up", follow_up: "Done" });

    const missed = presentClientCall({
      id: "2",
      phoneNumber: "+919800099001",
      calledAt: "2026-11-16T04:30:00.000Z",
      callType: "outbound",
      callStatus: "no_answer",
      outcome: null,
      appointment: { code: "APT-000001", date: "2026-11-16", time: "10:00", dentist: "Dr. Meera Iyer", service: "Check-up" },
    });
    expect(missed.direction).toBe("The clinic called them");
    expect(missed.outcome).toBe("No answer");
    expect(missed.patient_name).toBe("Unknown caller");
    expect(missed.appointment).toBeNull();
    expect(missed.desk.follow_up).toBe("No follow-up");
    const patientView = patientCallView(booked);
    expect(patientView).not.toHaveProperty("desk");
    expect(patientView.patient_name).toBe("Desk Test Patient");
    expect(JSON.stringify(patientView)).not.toMatch(/transcript|interaction_id|call_session_id|follow_up/);
  });
});

describe("patient appointment", () => {
  it("shows the visit in plain language and leaves out desk fields", () => {
    const visit = presentPatientAppointment({
      id: "apt-1",
      code: "APT-000003",
      date: "2026-11-16",
      time: "10:00:00",
      dentist: "Dr. Meera Iyer",
      service: "Check-up",
      status: "cancelled",
    });
    expect(visit).toEqual({
      id: "apt-1",
      code: "APT-000003",
      date: "16 Nov 2026",
      time: "10:00",
      dentist: "Dr. Meera Iyer",
      service: "Check-up",
      status: "Cancelled",
    });
    expect(JSON.stringify(visit)).not.toMatch(/phone|calendar|transcript/);
  });
});

describe("dentist hours", () => {
  it("shows one Monday to Friday window", () => {
    expect(
      hoursLabel([
        { weekday: 1, start_time: "10:00", end_time: "17:00" },
        { weekday: 2, start_time: "10:00:00", end_time: "17:00:00" },
        { weekday: 3, start_time: "10:00", end_time: "17:00" },
        { weekday: 4, start_time: "10:00", end_time: "17:00" },
        { weekday: 5, start_time: "10:00", end_time: "17:00" },
      ]),
    ).toBe("Mon–Fri 10:00–17:00");
    expect(hoursLabel([{ weekday: 1, start_time: "10:00", end_time: "17:00" }])).toBe("Mon 10:00–17:00");
  });

  it("hides calendar details from a patient", () => {
    expect(
      presentDoctor(
        {
          id: "108e0939-9d32-41b9-adcc-886c45e6e04c",
          doctor_name: "Dr. Meera Iyer",
          specialization: "General dentistry",
          slot_minutes: 30,
          hours: "Mon–Fri 10:00–17:00",
          email: "meera@clinic.local",
          google_calendar_id: "primary",
        },
        "patient",
      ),
    ).toEqual({
      id: "108e0939-9d32-41b9-adcc-886c45e6e04c",
      doctor_name: "Dr. Meera Iyer",
      specialization: "General dentistry",
      slot_minutes: 30,
      hours: "Mon–Fri 10:00–17:00",
      availability_status: "available",
    });
  });
});

describe("phone numbers", () => {
  it("normalizes Indian mobiles to E.164", () => {
    expect(toE164("9876543210")).toBe("+919876543210");
    expect(toE164("09876543210")).toBe("+919876543210");
    expect(toE164("+91 98765 43210")).toBe("+919876543210");
  });

  it("rejects short numbers", () => {
    expect(() => toE164("12345")).toThrow(/valid phone number/);
  });
});

describe("identity check", () => {
  it("requires every part of the stored name", () => {
    expect(namesMatch("Rahul Sharma", "Rahul Sharma")).toBe(true);
    expect(namesMatch("Rahul Sharma", "this is rahul sharma speaking")).toBe(true);
    expect(namesMatch("Rahul Sharma", "Rahul")).toBe(false);
    expect(namesMatch("Rahul Sharma", "Priya Sharma")).toBe(false);
  });
});

describe("appointment reminder schedule", () => {
  it("schedules the outbound reminder one hour before the visit", () => {
    const now = new Date("2026-11-12T04:00:00.000Z");
    expect(reminderScheduledAt("2026-11-12", "14:00", now)).toBe("2026-11-12T07:30:00.000Z");
  });

  it("skips a reminder when the visit has already started", () => {
    expect(reminderScheduledAt("2026-11-12", "14:00", new Date("2026-11-12T09:00:00.000Z"))).toBeNull();
  });

  it("builds the outbound agent variables from appointment details", () => {
    const vars = buildReminderAgentVariables({
      clinicName: "Dental clinic",
      userName: "Jyothimani",
      doctorName: "Dr Raj Priyan",
      department: "Tooth",
      appointmentDate: "2026-11-12",
      appointmentTime: "14:00",
      serviceType: "General consultation",
      appointmentId: "108e0939-9d32-41b9-adcc-886c45e6e04c",
      appointmentCode: "APT-000005",
    });
    expect(vars).toMatchObject({
      appointment_id: "108e0939-9d32-41b9-adcc-886c45e6e04c",
      appointment_date: "12 Nov 2026",
      appointment_time: "14:00",
      clinic_name: "Dental clinic",
      department: "Tooth",
      doctor_name: "Dr Raj Priyan",
      request_reason: "General consultation",
      request_type: "reminder",
      user_name: "Jyothimani",
    });
    expect(reminderOpeningLine({
      clinicName: vars.clinic_name,
      userName: vars.user_name,
      doctorName: vars.doctor_name,
      appointmentDate: vars.appointment_date,
      appointmentTime: vars.appointment_time,
      serviceType: vars.request_reason,
    })).toContain("12 Nov 2026 at 14:00");
  });
});

describe("Sarvam request shapes", () => {
  it("builds an instant outbound body from the published schema", () => {
    const body = buildInstantOutboundRequest({
      appId: "Lead-agent-71707dd2-ceb3",
      appVersion: 1,
      connectionId: "d21f7886-bb-3dec0372-a113",
      agentPhoneNumber: "+918065382331",
      userPhoneNumber: "+919876543210",
      webhookUrl: "https://clinic.example/api/voice/webhook/sarvam/token",
      agentVariables: {
        appointment_date: "12 Nov 2026",
        appointment_time: "14:00",
        call_summary: "Reminder",
        clinic_name: "Dental clinic",
        department: "Tooth",
        doctor_name: "Dr Raj Priyan",
        request_reason: "General consultation",
        request_type: "reminder",
        user_name: "Jyothimani",
      },
      initialBotMessage: "Hello Jyothimani, this is Dental clinic calling with a reminder.",
    });
    expect(body.app_config.connection_config).toEqual({
      connection_id: "d21f7886-bb-3dec0372-a113",
      agent_phone_number: "+918065382331",
    });
    expect(body.user_config.user_phone_number).toBe("+919876543210");
    expect(body.app_config.app_version).toBe(1);
    expect(body.app_config.agent_variables?.request_type).toBe("reminder");
    expect(body.app_config.app_overrides?.initial_bot_message).toContain("Jyothimani");
  });

  it("includes both connection fields the campaign schema and live deployment use", () => {
    const body = buildCampaignRequest({
      name: "Reminder batch",
      appId: "Lead-agent-71707dd2-ceb3",
      appVersion: 1,
      connectionId: "d21f7886-bb-3dec0372-a113",
      agentPhoneNumber: "+918065382331",
      webhookUrl: "https://clinic.example/hook",
      start: "2026-11-12T04:30:00Z",
      end: "2026-11-12T11:30:00Z",
    });
    expect(body.app_config.connection_configs[0]?.phone_numbers).toEqual(["+918065382331"]);
    expect(body.app_config.connection_configs[0]?.agent_phone_number).toBe("+918065382331");
    expect(body.app_config.retry_config.max_retries).toBe(2);
  });
});

describe("spoken booking", () => {
  it("reads a booked visit from the agent variables", () => {
    expect(
      spokenBooking({
        patient_name: "Jyothimani",
        appointment_date: "2026-11-12",
        appointment_time: "14:00",
        service_requested: "general consultation for tooth pain",
        appointment_intent: "booked",
      }),
    ).toEqual({
      fullName: "Jyothimani",
      date: "2026-11-12",
      startTime: "14:00",
      serviceType: "General consultation",
      doctorName: null,
    });
  });

  it("ignores a call that did not book a time", () => {
    expect(spokenBooking({ appointment_intent: "callback", patient_name: "Jyothimani" })).toBeNull();
    expect(spokenBooking(null)).toBeNull();
  });

  it("accepts a spoken afternoon time", () => {
    expect(spokenBooking({
      full_name: "Jyothimani",
      appointment_date: "2026-11-12",
      appointment_time: "2:00 PM",
      call_outcome: "confirmed",
    })?.startTime).toBe("14:00");
  });
});

describe("webhook classification", () => {
  it("separates campaign, inbound, and instant payloads", () => {
    expect(classifyWebhook({ campaign_id: "c", cohort_id: "h", attempt_id: "a" })).toBe("campaign");
    expect(classifyWebhook({ deployment_id: "d", user_phone_number: "+911" })).toBe("inbound");
    expect(classifyWebhook({ attempt_id: "a", channel_info: { channel_type: "v2v" }, status: "no_answer" })).toBe(
      "instant",
    );
  });
});

describe("WhatsApp recipient", () => {
  it("strips the plus sign", () => {
    expect(whatsAppRecipient("+919876543210")).toBe("919876543210");
  });
});
