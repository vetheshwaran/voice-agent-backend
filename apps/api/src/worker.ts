import { dialDueFollowUps } from "./dial.js";
import { sql } from "./db.js";
import { sendWhatsApp, syncCalendarJob } from "./providers.js";

let running = false;

export async function processJobs() {
  if (running) return;
  running = true;
  try {
    await dialDueFollowUps();
    for (let n = 0; n < 10; n += 1) {
      const claimed = await sql<{ result: { id: string; job_type: string; payload: { appointment_id: string; template_kind?: string } } | null }[]>`
        select public.claim_integration_job('api') as result
      `;
      const job = claimed[0]?.result;
      if (!job) break;
      try {
        if (job.job_type === "google_calendar_upsert") await syncCalendarJob(job.payload.appointment_id, false);
        else if (job.job_type === "google_calendar_cancel") await syncCalendarJob(job.payload.appointment_id, true);
        else if (job.job_type === "whatsapp_send") await sendWhatsApp(job.payload.appointment_id, job.payload.template_kind ?? "confirmation");
        else throw new Error(`Unknown job ${job.job_type}`);
        await sql`select public.finish_integration_job(${job.id}::uuid, true, null)`;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Integration failed";
        if (job.job_type.startsWith("google_calendar")) {
          const { markCalendar } = await import("./clinic.js");
          await markCalendar(job.payload.appointment_id, "failed", null, message);
        }
        await sql`select public.finish_integration_job(${job.id}::uuid, false, ${message})`;
      }
    }
  } finally {
    running = false;
  }
}

export function startWorker() {
  const timer = setInterval(() => {
    // The worker runs outside a Fastify request, so a transient database
    // disconnect must be handled here instead of becoming an unhandled
    // rejection that terminates the API process.
    void processJobs().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Integration worker failed; it will retry on the next tick:", message);
    });
  }, 15000);
  timer.unref();
}
