import postgres from "postgres";
import { config } from "./config.js";

export const sql = postgres(config.DATABASE_URL, {
  ssl: "require",
  max: 8,
  idle_timeout: 20,
  connect_timeout: 15,
  prepare: false,
  connection: { application_name: "dental-clinic" },
});

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function dbError(error: unknown): HttpError {
  const message = error instanceof Error ? error.message : "Database error";
  const clean = message.split("\n")[0] ?? message;
  if (/already has an appointment/i.test(clean)) return new HttpError(409, clean);
  if (/not found/i.test(clean)) return new HttpError(404, clean);
  if (/outside the published|does not work|not accepting|in the past|required|no longer|confirm the full name/i.test(clean)) {
    return new HttpError(400, clean);
  }
  const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : "";
  if (code === "23505") return new HttpError(409, "That record already exists");
  return new HttpError(500, "The database could not complete that request");
}

export function asDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

export function asTime(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(11, 16);
  return String(value).slice(0, 5);
}
