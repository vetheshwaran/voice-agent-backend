import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

function loadDotEnv() {
  const candidates = [resolve(process.cwd(), ".env"), resolve(process.cwd(), "../../.env")];
  for (const candidate of candidates) {
    let text: string;
    try {
      text = readFileSync(candidate, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
    return;
  }
}

loadDotEnv();

const deploymentHost = process.env.VERCEL_ENV === "production"
  ? process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL
  : process.env.VERCEL_URL ?? process.env.VERCEL_PROJECT_PRODUCTION_URL;
const deploymentOrigin = deploymentHost ? `https://${deploymentHost}` : undefined;

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().default(3000),
  PUBLIC_BASE_URL: z.string().url().default(deploymentOrigin ?? "http://localhost:3000"),
  WEB_ORIGIN: z.string().url().default(deploymentOrigin ?? "http://localhost:5173"),
  JWT_SECRET: z.string().min(16),
  TOKEN_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/),
  VOICE_TOOL_SECRET: z.string().min(16),
  VOICE_WEBHOOK_TOKEN: z.string().min(12),
  STAFF_BOOTSTRAP_EMAIL: z.string().email().optional(),
  STAFF_BOOTSTRAP_PASSWORD: z.string().min(8).optional(),
  STAFF_BOOTSTRAP_NAME: z.string().default("Clinic admin"),
  ELEVENLABS_API_KEY: z.string().min(1),
  ELEVENLABS_AGENT_ID: z.string().min(1),
  ELEVENLABS_PHONE_NUMBER_ID: z.string().min(1),
  ELEVENLABS_AUTO_DIAL: z.enum(["true", "false"]).default("false"),
  CLINIC_NAME: z.string().default("Dental clinic"),
  RECEPTIONIST_PHONE: z.string().default(""),
  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  GOOGLE_REDIRECT_URI: z.string().default(""),
  WHATSAPP_TOKEN: z.string().default(""),
  WHATSAPP_PHONE_NUMBER_ID: z.string().default(""),
  WHATSAPP_VERIFY_TOKEN: z.string().default(""),
  WHATSAPP_APP_SECRET: z.string().default(""),
  WHATSAPP_TEMPLATE_CONFIRMATION: z.string().default(""),
  WHATSAPP_TEMPLATE_REMINDER: z.string().default(""),
  WHATSAPP_TEMPLATE_RESCHEDULE: z.string().default(""),
  WHATSAPP_TEMPLATE_CANCELLATION: z.string().default(""),
  WHATSAPP_TEMPLATE_FOLLOW_UP: z.string().default(""),
  WHATSAPP_TEMPLATE_FEEDBACK: z.string().default(""),
  SECURE_COOKIES: z.enum(["true", "false"]).default("false"),
}).superRefine((value, context) => {
  if (value.NODE_ENV !== "production") return;
  for (const key of ["PUBLIC_BASE_URL", "WEB_ORIGIN"] as const) {
    if (new URL(value[key]).hostname === "localhost") {
      context.addIssue({ code: "custom", path: [key], message: `${key} must use the public production URL` });
    }
  }
});

export const config = schema.parse(process.env);

export function webhookUrl(): string {
  return `${config.PUBLIC_BASE_URL.replace(/\/$/, "")}/api/voice/webhook/elevenlabs/${config.VOICE_WEBHOOK_TOKEN}`;
}

export function templateName(kind: string): string {
  const map: Record<string, string> = {
    confirmation: config.WHATSAPP_TEMPLATE_CONFIRMATION,
    reminder: config.WHATSAPP_TEMPLATE_REMINDER,
    reschedule: config.WHATSAPP_TEMPLATE_RESCHEDULE,
    cancellation: config.WHATSAPP_TEMPLATE_CANCELLATION,
    follow_up: config.WHATSAPP_TEMPLATE_FOLLOW_UP,
    feedback: config.WHATSAPP_TEMPLATE_FEEDBACK,
  };
  return map[kind] ?? "";
}
