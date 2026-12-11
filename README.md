# Dental clinic desk

Appointment desk for one clinic. Patient and appointment records live in Supabase. Phone calls run through ElevenLabs Conversational AI over the clinic's Vobiz SIP trunk. Google Calendar and WhatsApp use their real APIs when those environment variables are set.

Inbound reception and outbound follow-up use `ELEVENLABS_AGENT_ID`. The imported Vobiz SIP phone number is selected through `ELEVENLABS_PHONE_NUMBER_ID`; calls are initiated through ElevenLabs' SIP trunk API using `ELEVENLABS_API_KEY`.

Import the Vobiz number into ElevenLabs as a SIP trunk number and assign the agent to it. Route the Vobiz inbound trunk to ElevenLabs' SIP origination URI, and configure the Vobiz outbound trunk address and credentials on the imported ElevenLabs number.

## Run locally

```bash
npm install
npm run dev
```

The API listens on port 3000. The desk is at http://localhost:5173 and proxies `/api` to the API.

Sign in with `STAFF_BOOTSTRAP_EMAIL` and `STAFF_BOOTSTRAP_PASSWORD` from `.env`. That admin is created only when the staff table is empty.

Copy `.env.example` to `.env` on a new machine. `.env` is gitignored and holds the ElevenLabs API key, agent and phone number IDs, and the database password.

## Deploy to Vercel

This repository deploys as two Vercel Services: the Vite desk at `/` and the Fastify API at `/api`. The configuration is in `vercel.json`. Vercel currently gates Services access, so enable it for your account and set the project's framework preset to **Services** before deploying.

### 1. Prepare the database

Apply the SQL migrations in `supabase/migrations` to Supabase in timestamp order before deploying. For an existing database, check which migrations have already run and apply only the pending ones. Vercel does not apply migrations automatically.

### 2. Create the Vercel project

Import this repository in Vercel. Use the repository root as the project root so Vercel can read `vercel.json`, the root workspace files, and both app directories. Select the **Services** framework preset; do not set the root directory to `apps/web` or `apps/api`.

### 3. Configure environment variables

Add the required API values from `.env.example` in **Project Settings → Environment Variables**. Production requires `DATABASE_URL`, `JWT_SECRET`, `TOKEN_ENCRYPTION_KEY`, `VOICE_TOOL_SECRET`, `VOICE_WEBHOOK_TOKEN`, and the three `ELEVENLABS_*` credentials. Use a different Supabase database for Preview deployments so preview activity cannot change production data.

For Production, set `PUBLIC_BASE_URL` and `WEB_ORIGIN` to the public production origin, such as `https://clinic.example`. For Preview, leave these two variables unset so the app can use Vercel's deployment URL. Add Google and WhatsApp variables only when those integrations are configured.

### 4. Deploy

Vercel deploys automatically when you push to the connected Git branch. To deploy from the CLI, run these commands from the repository root:

```bash
npm install
npm install --global vercel
vercel login
vercel link
vercel          # preview deployment
vercel --prod   # production deployment
```

After deployment, open `/api/health` on the deployment URL and confirm it returns `{"ok":true}`. Then open the site root and sign in. Production deployment requires Services access and its project setting to be enabled before the build will work.

## What the voice agent calls

`PUBLIC_BASE_URL` is the public https address ElevenLabs uses for tool calls and call results. The host must resolve publicly and forward to port 3000. Configure the ElevenLabs agent post-call webhook as `/api/voice/webhook/elevenlabs/$VOICE_WEBHOOK_TOKEN`; the receptionist deployment webhook action returns this URL.

Tool requests accept `X-API-Key` or the existing `X-Tool-Key`, both set to `$VOICE_TOOL_SECRET`.

| Tool | Method and path |
| --- | --- |
| Identify registered dentist at call start | `POST /api/voice/tools/identify-doctor-caller` |
| Known-patient check, no personal details | `POST /api/voice/patient-context` with `patient_code` or `phone_number` |
| Identity check | `POST /api/voice/tools/verify` with `patient_code` or `phone_number` and `spoken_name` |
| Context after verification | `POST /api/voice/patient-context` with `verification_token` |
| Upcoming appointments after verification | `POST /api/voice/tools/patient-appointments` with `verification_token` |
| Free slots | `POST /api/voice/tools/availability` |
| Book | `POST /api/voice/tools/book` |
| Reschedule | `POST /api/voice/tools/reschedule` |
| Cancel | `POST /api/voice/tools/cancel` |
| Dentist availability command | `POST /api/voice/tools/doctor-availability` |
| Receptionist callback | `POST /api/voice/tools/receptionist` |
| Outcome | `POST /api/voice/tools/outcome` |

Completed calls post to `/api/voice/webhook/elevenlabs/$VOICE_WEBHOOK_TOKEN`.

The agent must not diagnose or prescribe. A `medical_question` outcome creates a receptionist callback and returns a refusal line.

For patient lookup, the agent can use the patient's `SH` ID or their phone number. If the patient has forgotten the ID, look them up by phone number. Verify the spoken name before returning patient context or booking an appointment. Patient IDs run `SH0001` through `SH9999`, then continue at `SH10001`.

For appointment reminder calls, the outbound agent receives `appointment_id`, `appointment_code`, and the current visit details. Configure its `reschedule` HTTP tool to call `POST {PUBLIC_BASE_URL}/api/voice/tools/reschedule` with `X-Tool-Key: {VOICE_TOOL_SECRET}` and JSON fields `verification_token`, `appointment_id`, `date` (`YYYY-MM-DD`), `start_time` (`HH:mm`), `patient_confirmed: true`, and an `idempotency_key` (use the ElevenLabs conversation ID). The agent must verify the patient's identity, look up available slots, and only invoke reschedule after the patient confirms the new date and time. The endpoint checks appointment ownership and availability and updates the one-hour reminder.

Outbound calls are blocked when the number is on the clinic do-not-call list or the patient has not consented. The do-not-call list is stored here. ElevenLabs Campaign Manager handles scheduled campaigns, with the clinic's weekday calling window and retry settings. One-off calls retry a follow-up up to three attempts, 30 minutes apart, and only when `ELEVENLABS_AUTO_DIAL=true`. The Follow-ups page can place a single authorized call without that flag.

## Calendar and WhatsApp

Set the Google OAuth client and `GOOGLE_REDIRECT_URI`, then use Connect calendar on a dentist. The database booking remains if Calendar sync fails; the job retries and the Calendar sync page shows the error.

WhatsApp sends approved template messages through `https://graph.facebook.com/v22.0/{phone-number-id}/messages`. Each template should have six body parameters: patient name, date, time, dentist, service, appointment code. Status callbacks arrive at `/api/integrations/whatsapp/webhook` and are checked with `X-Hub-Signature-256`.

For inbound voice bookings, the API queues the confirmation template after a new appointment is saved when the patient has WhatsApp consent. The worker sends it using `WHATSAPP_TEMPLATE_CONFIRMATION`.

## Dentist availability by phone or WhatsApp

Each dentist's approved command number is set in the Dentists table → `Command phone` → `Save phone`. It may be left blank until the clinic supplies the dentist's number. A sender is authorized only when that number matches a dentist record.

Dentists do not have their own desk login. The clinic admin/reception login manages dentists. Leave and half-day leave arrive by voice call or WhatsApp from the dentist's registered `Command phone`, or reception records it from the Dentists page (`Add leave` → Full day / Morning off / Afternoon off; `Cancel` removes it).

Commands supported by both channels (case-insensitive; `LEAVE` = `OFF`, `BACK` = `ON`):

- `OFF` / `ON` changes the dentist's overall availability.
- Dates may be `YYYY-MM-DD`, `DD-MM-YYYY`, `DD/MM/YYYY`, `TODAY` or `TOMORROW`.
- `OFF TOMORROW` / `OFF 2026-11-25` blocks the whole date.
- `OFF 2026-11-25 MORNING` (or `FIRST HALF`) blocks until 1 PM; `OFF TODAY AFTERNOON` (or `SECOND HALF`) blocks from 1 PM.
- `OFF YYYY-MM-DD HH:mm-HH:mm` blocks a time range in Asia/Kolkata time.
- `OFF YYYY-MM-DD TO YYYY-MM-DD` blocks an inclusive date range.
- `ON` with the same date and period removes the matching leave; `ON` alone restores overall availability.

Date/time blocks hide slots from availability lookups and are rejected by the booking database trigger. Existing appointments are not cancelled; the confirmation tells the dentist how many booked visits overlap and asks reception to contact those patients. The receptionist can inspect upcoming blocks in the Dentists table. Each applied command is deduplicated and audited.

The WhatsApp callback is `/api/integrations/whatsapp/webhook`. In Meta's app, subscribe the WhatsApp webhook to `messages` and keep the existing `WHATSAPP_VERIFY_TOKEN` and `WHATSAPP_APP_SECRET` configuration. Incoming command replies use the WhatsApp Cloud API text-message endpoint. Meta's signed callback is verified before message processing.

Use the merged ElevenLabs agent for the doctor and patient branches. Configure its `identify_doctor_caller` webhook tool to POST to `{PUBLIC_BASE_URL}/api/voice/tools/identify-doctor-caller` with `caller_phone_number` mapped from the ElevenLabs caller ID. It saves `is_doctor_caller` and `doctor_name` from the response into agent variables. Enable conversation initiation data fetching for the inbound phone number so the API can identify the caller before the agent speaks.

Add a during-conversation API tool named `doctor_availability` that POSTs to `{PUBLIC_BASE_URL}/api/voice/tools/doctor-availability` with JSON fields `caller_phone_number` (map from the caller ID), `command` (the normalized command string), and `call_session_id` (map from the conversation ID). Configure both tools to send `X-API-Key` using an ElevenLabs secret containing `VOICE_TOOL_SECRET`. The API also accepts `X-Tool-Key` for existing integrations. Never paste the secret into an agent prompt or an unencrypted tool field. In the single agent prompt, route `is_doctor_caller=true` into the doctor branch. Ask the dentist for the requested date/time, repeat it back, and only call the tool after the dentist confirms. Speak the returned `spoken_response`. For all other callers, keep the existing patient booking flow as the default. If an unrecognized caller asks to change doctor availability, explain that the request must come from a dentist's registered phone; do not treat their spoken name as authorization.

## Docker

```bash
docker compose up --build
```

Production serves the built desk from the API on port 3000.
