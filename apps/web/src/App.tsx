import { FormEvent, ReactNode, useEffect, useState } from "react";
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api } from "./api";

type DeskRole = "reception" | "dentist" | "patient";
type Staff = { id: string; full_name: string; role: string; email: string };
type Row = Record<string, unknown>;

const links = [
  ["/", "Desk"],
  ["/patients", "Patients"],
  ["/appointments", "Appointments"],
  ["/doctors", "Dentists"],
  ["/follow-ups", "Follow-ups"],
  ["/calls", "Calls"],
];

function deskRole(role: string): DeskRole {
  if (role === "dentist" || role === "patient") return role;
  return "reception";
}

function homeFor(role: DeskRole) {
  if (role === "patient") return "/doctors";
  if (role === "dentist") return "/appointments";
  return "/";
}

function linksFor(role: DeskRole) {
  if (role === "patient") return links.filter(([to]) => to === "/doctors" || to === "/appointments" || to === "/calls");
  if (role === "dentist") return links.filter(([to]) => to === "/" || to === "/appointments" || to === "/doctors" || to === "/calls");
  return links;
}

function roleLabel(role: DeskRole) {
  if (role === "reception") return "Reception";
  if (role === "dentist") return "Dentist";
  return "Patient";
}

export function App() {
  const [staff, setStaff] = useState<Staff | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    api<{ staff: Staff }>("/api/auth/me")
      .then((data) => setStaff(data.staff))
      .catch(() => setStaff(null))
      .finally(() => setReady(true));
  }, []);

  if (!ready) return <main className="p-10 text-spruce">Opening the desk…</main>;
  if (!staff) return <Login onSuccess={setStaff} />;

  const role = deskRole(staff.role);
  const nav = linksFor(role);

  return (
    <div className="min-h-screen">
      <header className="border-b border-line bg-white/70">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-4">
          <div>
            {role !== "reception" && <p className="text-xs uppercase tracking-[0.18em] text-clay">{roleLabel(role)}</p>}
            <h1 className="text-2xl text-spruce">Raj Dental Care</h1>
            <p className="text-xs text-clay">{role === "reception" ? "Receptionist" : staff.email}</p>
          </div>
          <nav className="flex flex-wrap gap-2">
            {nav.map(([to, label]) => (
              <NavLink
                key={to}
                to={to}
                end={to === "/"}
                className={({ isActive }) =>
                  `rounded-full px-3 py-1 text-sm ${isActive ? "bg-spruce text-white" : "bg-moss text-spruce"}`
                }
              >
                {label}
              </NavLink>
            ))}
          </nav>
          <button
            className="text-sm text-clay"
            onClick={async () => {
              await api("/api/auth/logout", { method: "POST" });
              setStaff(null);
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6">
        <DeskRoutes role={role} />
      </main>
    </div>
  );
}

function DeskRoutes({ role }: { role: DeskRole }) {
  const location = useLocation();
  const allowed = new Set(linksFor(role).map(([to]) => to));
  if (!allowed.has(location.pathname)) return <Navigate to={homeFor(role)} replace />;
  return (
    <Routes>
      <Route path="/" element={<Overview />} />
      <Route path="/patients" element={<Patients />} />
      <Route path="/appointments" element={role === "patient" ? <PatientAppointments /> : <Appointments canCancel={role === "reception"} />} />
      <Route path="/doctors" element={<Doctors canManage={role === "reception"} showCalendar={role !== "patient"} />} />
      <Route path="/follow-ups" element={<FollowUps />} />
      <Route path="/calls" element={role === "patient" ? <PatientCallOverview /> : <Calls showReception />} />
    </Routes>
  );
}

function Login({ onSuccess }: { onSuccess: (staff: Staff) => void }) {
  const navigate = useNavigate();
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const data = await api<{ staff: Staff }>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email"), password: form.get("password") }),
      });
      onSuccess(data.staff);
      navigate(homeFor(deskRole(data.staff.role)), { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed");
    }
  }
  return (
    <main className="grid min-h-screen place-items-center px-4">
      <form onSubmit={submit} className="w-full max-w-md rounded-3xl bg-white p-8 shadow-sm">
        <p className="text-xs uppercase tracking-[0.18em] text-clay">Raj Dental Care</p>
        <h1 className="mt-2 text-4xl text-spruce">Sign in to the desk</h1>
        <label className="mt-6 block text-sm">Email<input className="mt-1 w-full rounded-xl border border-line p-3" name="email" type="email" required /></label>
        <label className="mt-3 block text-sm">Password<input className="mt-1 w-full rounded-xl border border-line p-3" name="password" type="password" required /></label>
        {error && <p className="mt-3 text-sm text-clay">{error}</p>}
        <button className="mt-6 w-full rounded-full bg-spruce py-3 text-white">Enter</button>
      </form>
    </main>
  );
}

function Overview() {
  const [data, setData] = useState<{ counts: Row; calls_by_day: Row[]; appointments_by_status: Row[] } | null>(null);
  useEffect(() => {
    api<typeof data>("/api/reports/overview").then(setData);
  }, []);
  if (!data) return <p>Loading the desk…</p>;
  const counts = data.counts;
  const cards = [
    ["Patients", counts.patients],
    ["Today", counts.today_appointments],
    ["Upcoming", counts.upcoming_appointments],
    ["Completed", counts.completed_appointments],
    ["Cancelled", counts.cancelled_appointments],
    ["Inbound calls", counts.inbound_calls],
    ["Outbound calls", counts.outbound_calls],
  ];
  return (
    <section>
      <h2 className="text-3xl text-spruce">Today at the clinic</h2>
      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map(([label, value]) => (
          <article key={String(label)} className="rounded-2xl bg-white p-4">
            <p className="text-sm text-clay">{String(label)}</p>
            <p className="serif text-3xl">{String(value ?? 0)}</p>
          </article>
        ))}
      </div>
      <div className="mt-6 h-72 rounded-2xl bg-white p-4">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data.appointments_by_status}>
            <CartesianGrid stroke="#e3d8c6" vertical={false} />
            <XAxis dataKey="status" />
            <YAxis allowDecimals={false} />
            <Tooltip />
            <Bar dataKey="total" fill="#1d4a42" radius={6} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </section>
  );
}

function Patients() {
  const [rows, setRows] = useState<Row[]>([]);
  const [q, setQ] = useState("");
  async function load(query = q) {
    const data = await api<{ patients: Row[] }>(`/api/patients/search?q=${encodeURIComponent(query)}`);
    setRows(data.patients);
  }
  useEffect(() => {
    void load("");
  }, []);
  return (
    <section>
      <h2 className="text-3xl text-spruce">Patients</h2>
      <div className="mt-4 flex gap-2">
        <input value={q} onChange={(event) => setQ(event.target.value)} placeholder="Name, phone, or code" className="flex-1 rounded-xl border border-line p-2" />
        <button className="rounded-full bg-moss px-4" onClick={() => load(q)}>Search</button>
      </div>
      <Table
        rows={rows}
        columns={["patient_code", "follow_up_status"]}
        cell={(column, row) => column === "follow_up_status" ? String(row.follow_up_status ?? "none") : formatCell(row[column])}
      />
    </section>
  );
}

type PatientAppointment = {
  id: string;
  code: string;
  date: string;
  time: string;
  dentist: string;
  service: string;
  status: string;
};

function Appointments({ canCancel }: { canCancel: boolean }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [patientHistory, setPatientHistory] = useState<Row | null>(null);
  async function load() {
    const data = await api<{ appointments: Row[] }>("/api/appointments");
    setRows(data.appointments);
  }
  useEffect(() => {
    let active = true;
    const refresh = () => {
      api<{ appointments: Row[] }>("/api/appointments")
        .then((data) => { if (active) setRows(data.appointments); })
        .catch(() => undefined);
    };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return (
    <section>
      <h2 className="text-3xl text-spruce">Appointments</h2>
      <Table
        rows={rows}
        columns={["appointment_code", "patient_code", "appointment_date", "start_time", "appointment_status", "calendar_sync_status"]}
        cell={(column, row) => column === "patient_code" ? (
          <button className="text-spruce underline decoration-moss underline-offset-2" onClick={async () => {
            const history = await api<Row>(`/api/patients/${row.patient_id}/history`);
            setPatientHistory(history);
          }}>{String(row.patient_code ?? "Patient ID")}</button>
        ) : undefined}
        action={canCancel ? (row) =>
          row.appointment_status !== "cancelled" && row.appointment_status !== "completed" ? (
            <button
              className="text-clay"
              onClick={async () => {
                await api(`/api/appointments/${row.id}/cancel`, { method: "POST" });
                await load();
              }}
            >
              Cancel
            </button>
          ) : null
        : undefined}
      />
      {patientHistory && <PatientHistoryModal data={patientHistory} onClose={() => setPatientHistory(null)} />}
    </section>
  );
}

function PatientAppointments() {
  const [rows, setRows] = useState<PatientAppointment[]>([]);
  useEffect(() => {
    api<{ appointments: PatientAppointment[] }>("/api/appointments").then((data) => setRows(data.appointments));
  }, []);
  return (
    <section>
      <h2 className="text-3xl text-spruce">Appointments</h2>
      {rows.length === 0 && <p className="mt-4 text-clay">No appointments yet.</p>}
      <div className="mt-4 grid gap-3">
        {rows.map((visit) => (
          <article key={visit.id} className="rounded-2xl bg-white p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-lg text-spruce">{visit.date}</h3>
              <p className="font-medium">{visit.status}</p>
            </div>
            <p className="mt-1">{visit.time} · {visit.dentist}</p>
            <p className="mt-1">{visit.service}</p>
            <p className="mt-2 text-sm text-clay">{visit.code}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

function Doctors({ canManage, showCalendar }: { canManage: boolean; showCalendar: boolean }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState("");
  async function load() {
    setRows((await api<{ doctors: Row[] }>("/api/doctors")).doctors);
  }
  useEffect(() => {
    void load().catch((err) => setError(err instanceof Error ? err.message : "Could not load dentists"));
  }, []);
  return (
    <section>
      <h2 className="text-3xl text-spruce">Dentists</h2>
      {showCalendar && <DentistAppointmentCalendar doctors={rows} />}
      {canManage && (
        <form
          className="mt-4 grid gap-2 rounded-2xl bg-white p-4 md:grid-cols-4"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const formElement = event.currentTarget;
            try {
              const saved = await api<Row>("/api/doctors", {
                method: "POST",
                body: JSON.stringify({
                  doctor_name: form.get("doctor_name"),
                  specialization: form.get("specialization"),
                  slot_minutes: Number(form.get("slot_minutes")),
                  start_time: form.get("start_time"),
                  end_time: form.get("end_time"),
                }),
              });
              // The dentist's phone is how WhatsApp / voice leave messages are recognised.
              const phone = String(form.get("availability_phone") ?? "").trim();
              await api(`/api/doctors/${saved.id}/availability-phone`, {
                method: "PATCH",
                body: JSON.stringify({ availability_phone: phone }),
              });
              setError("");
              formElement.reset();
              await load();
            } catch (err) {
              setError(err instanceof Error ? err.message : "Could not save");
            }
          }}
        >
          <input name="doctor_name" placeholder="Name" className="rounded-xl border border-line p-2" required />
          <input name="specialization" placeholder="Specialisation" className="rounded-xl border border-line p-2" required />
          <input name="availability_phone" type="tel" placeholder="Phone number" title="Messages from this number update availability automatically" className="rounded-xl border border-line p-2" required />
          <select name="slot_minutes" className="rounded-xl border border-line p-2" defaultValue="30">
            {[15, 20, 30, 45, 60].map((minutes) => <option key={minutes} value={minutes}>{minutes} min</option>)}
          </select>
          <p className="flex items-center rounded-xl border border-line px-3 text-sm">Monday–Friday</p>
          <input name="start_time" type="time" defaultValue="10:00" aria-label="Start time" className="rounded-xl border border-line p-2" required />
          <input name="end_time" type="time" defaultValue="17:00" aria-label="End time" className="rounded-xl border border-line p-2" required />
          <button className="rounded-full bg-spruce text-white">Add dentist</button>
        </form>
      )}
      {error && <p className="mt-2 text-sm text-clay">{error}</p>}
      <Table
        rows={rows}
        columns={["doctor_name", "specialization", "slot_minutes", "availability_phone", "hours"]}
        cell={(column, row) => column === "hours" ? (
          Array.isArray(row.weekly_hours)
            ? row.weekly_hours.map((item) => {
              const hours = item as Row;
              return `${String(hours.start_time).slice(0, 5)}–${String(hours.end_time).slice(0, 5)}`;
            }).join(", ")
            : "—"
        ) : undefined}
        action={canManage ? (row) => (
          <button
            className="text-clay"
            onClick={async () => {
              try {
                await api(`/api/doctors/${row.id}`, { method: "DELETE" });
                setError("");
                await load();
              } catch (err) {
                setError(err instanceof Error ? err.message : "Could not remove this dentist");
              }
            }}
          >Delete</button>
        ) : undefined}
        actionLabel="Delete"
      />
    </section>
  );
}

function DentistAppointmentCalendar({ doctors }: { doctors: Row[] }) {
  const [doctorId, setDoctorId] = useState("");
  const [month, setMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const [appointments, setAppointments] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedDate, setSelectedDate] = useState("");

  useEffect(() => {
    if (!doctorId && doctors[0]?.id) setDoctorId(String(doctors[0].id));
  }, [doctors, doctorId]);

  useEffect(() => {
    if (!doctorId) { setAppointments([]); return; }
    setSelectedDate("");
    const from = dateKey(month);
    const to = dateKey(new Date(month.getFullYear(), month.getMonth() + 1, 1));
    setLoading(true);
    api<{ appointments: Row[] }>(`/api/appointments?doctor_id=${encodeURIComponent(doctorId)}&date_from=${from}&date_to=${to}`)
      .then((data) => setAppointments(data.appointments))
      .catch(() => setAppointments([]))
      .finally(() => setLoading(false));
  }, [doctorId, month]);

  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const offset = new Date(month.getFullYear(), month.getMonth(), 1).getDay();
  const cells = Array.from({ length: Math.ceil((offset + daysInMonth) / 7) * 7 }, (_, index) => {
    const day = index - offset + 1;
    return day > 0 && day <= daysInMonth ? day : null;
  });
  const byDate = new Map<string, Row[]>();
  for (const appointment of appointments) {
    const key = String(appointment.appointment_date).slice(0, 10);
    byDate.set(key, [...(byDate.get(key) ?? []), appointment]);
  }
  const monthLabel = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric" }).format(month);

  return (
    <section className="mt-6 w-full rounded-2xl bg-white p-4 md:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h3 className="text-xl text-spruce">Appointment calendar</h3><p className="text-sm text-clay">View bookings by dentist</p></div>
        <select aria-label="Select dentist for calendar" value={doctorId} onChange={(event) => setDoctorId(event.target.value)} className="min-w-52 rounded-xl border border-line p-2">
          {doctors.length === 0 && <option value="">No dentists available</option>}
          {doctors.map((doctor) => <option key={String(doctor.id)} value={String(doctor.id)}>{String(doctor.doctor_name)}</option>)}
        </select>
        <div className="flex items-center gap-2"><button className="rounded-full border border-line px-3 py-1" aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>‹</button><p className="min-w-36 text-center font-medium text-spruce">{monthLabel}</p><button className="rounded-full border border-line px-3 py-1" aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>›</button></div>
      </div>
      <div className="mt-4 flex flex-col gap-4 md:flex-row md:items-start">
      <div className="w-full shrink-0 md:w-3/5">
      <div className="grid grid-cols-7 border-b border-line pb-2 text-center text-[11px] font-medium uppercase text-clay">{["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((day) => <div key={day}>{day}</div>)}</div>
      <div className="grid grid-cols-7">
        {cells.map((day, index) => {
          const key = day ? dateKey(new Date(month.getFullYear(), month.getMonth(), day)) : "";
          const dayAppointments = byDate.get(key) ?? [];
          return <div key={`${key}-${index}`} className="border-b border-r border-line p-1">
            {day && <button aria-label={`${day} ${monthLabel}${dayAppointments.length ? `, ${dayAppointments.length} appointments` : ", no appointments"}`} onClick={() => setSelectedDate(key)} className={`flex h-10 w-full flex-col items-center justify-center rounded-lg text-sm transition hover:bg-moss ${selectedDate === key ? "bg-spruce text-white hover:bg-spruce" : key === dateKey(new Date()) ? "bg-moss font-semibold text-spruce" : "text-spruce"}`}>
              <span>{day}</span>{dayAppointments.length > 0 && <span className={`text-[9px] leading-none ${selectedDate === key ? "text-white" : "text-clay"}`}>{dayAppointments.length} booked</span>}
            </button>}
          </div>;
        })}
      </div>
      <p className="mt-3 text-xs text-clay">{loading ? "Loading appointments…" : `${appointments.length} appointment${appointments.length === 1 ? "" : "s"} this month`}</p>
      </div>
      <div className="min-h-28 min-w-0 flex-1 rounded-xl border border-line p-3">
        {selectedDate ? <>
        <h4 className="font-medium text-spruce">Appointments · {new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${selectedDate}T00:00:00Z`))}</h4>
        {(byDate.get(selectedDate) ?? []).length === 0 ? <p className="mt-2 text-sm text-clay">No appointments booked for this date.</p> : <div className="mt-2 space-y-2">{(byDate.get(selectedDate) ?? []).map((appointment) => <article key={String(appointment.id)} className="rounded-lg bg-moss p-3 text-sm">
          <p className="font-medium text-spruce">{formatCell(appointment.start_time)} · {String(appointment.patient_code ?? "Patient ID")}</p>
          <p className="mt-1">Reason for visit: {String(appointment.service_type)}</p>
          <p className="mt-1 text-xs text-clay">{String(appointment.appointment_status)} · {String(appointment.appointment_code)}</p>
        </article>)}</div>}
        </> : <p className="text-sm text-clay">Select a date to view its appointments.</p>}
      </div>
      </div>
    </section>
  );
}

function dateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function FollowUps() {
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState("");
  async function load() {
    setRows((await api<{ follow_ups: Row[] }>("/api/follow-ups")).follow_ups);
  }
  useEffect(() => {
    void load();
  }, []);
  return (
    <section>
      <h2 className="text-3xl text-spruce">Follow-ups</h2>
      <form
        className="mt-4 grid gap-2 rounded-2xl bg-white p-4 md:grid-cols-4"
        onSubmit={async (event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          try {
            const found = await api<{ patients: Row[] }>(`/api/patients/search?patient_code=${encodeURIComponent(String(form.get("patient_code")))}`);
            if (!found.patients[0]) throw new Error("No patient with that ID");
            await api("/api/follow-ups", {
              method: "POST",
              body: JSON.stringify({
                patient_id: found.patients[0].id,
                follow_up_type: form.get("follow_up_type"),
                scheduled_at: new Date(String(form.get("scheduled_at"))).toISOString(),
                notes: form.get("notes"),
              }),
            });
            setError("");
            await load();
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not save");
          }
        }}
      >
        <input name="patient_code" placeholder="Patient ID" className="rounded-xl border border-line p-2" required />
        <select name="follow_up_type" className="rounded-xl border border-line p-2">
          {["reminder", "post_visit", "callback", "receptionist", "feedback"].map((type) => <option key={type}>{type}</option>)}
        </select>
        <input name="scheduled_at" type="datetime-local" className="rounded-xl border border-line p-2" required />
        <button className="rounded-full bg-spruce text-white">Schedule</button>
      </form>
      {error && <p className="mt-2 text-sm text-clay">{error}</p>}
      <Table
        rows={rows}
        columns={["patient_code", "follow_up_type", "appointment_code", "scheduled_at", "status", "attempt_count"]}
      />
    </section>
  );
}

type ClientCall = {
  id: string;
  patient_name: string;
  phone_number: string;
  called_at: string;
  direction: string;
  duration: string;
  outcome: string;
  appointment: { code: string; date: string; time: string; dentist: string; service: string } | null;
  desk?: { status: string; summary: string; follow_up: string };
};

function PatientCallOverview() {
  const [rows, setRows] = useState<ClientCall[]>([]);
  useEffect(() => {
    api<{ calls: ClientCall[] }>("/api/calls").then((data) => setRows(data.calls));
  }, []);
  return (
    <section>
      <h2 className="text-3xl text-spruce">Calls</h2>
      <article className="mt-4 w-full max-w-xs rounded-2xl bg-white p-4">
        <p className="text-sm text-clay">Calls</p>
        <p className="serif text-3xl">{rows.length}</p>
      </article>
      {rows.length === 0 && <p className="mt-6 text-clay">No calls yet.</p>}
      <div className="mt-6 grid gap-3">
        {rows.map((call) => call.appointment ? <BookedConfirmation key={call.id} call={call} /> : (
          <article key={call.id} className="rounded-2xl bg-white p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-lg text-spruce">{call.called_at}</h3>
              <p className="font-medium">{call.outcome}</p>
            </div>
            <p className="mt-1">{call.direction}{call.duration ? ` · ${call.duration}` : ""}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

function Calls({ showReception }: { showReception: boolean }) {
  const [rows, setRows] = useState<ClientCall[]>([]);
  const [patientCode, setPatientCode] = useState("");
  const [appointment, setAppointment] = useState<Row | null>(null);
  const [lookupError, setLookupError] = useState("");
  const [hasSearchedPatient, setHasSearchedPatient] = useState(false);
  useEffect(() => {
    if (!showReception) api<{ calls: ClientCall[] }>("/api/calls").then((data) => setRows(data.calls));
  }, [showReception]);
  return (
    <section>
      <h2 className="text-3xl text-spruce">Calls</h2>
      {showReception && <form className="mt-3 flex flex-wrap gap-2" onSubmit={async (event) => {
        event.preventDefault();
        setLookupError("");
        setAppointment(null);
        setRows([]);
        setHasSearchedPatient(false);
        try {
          const found = await api<{ patients: Row[] }>(`/api/patients/search?patient_code=${encodeURIComponent(patientCode)}`);
          const patient = found.patients[0];
          if (!patient) throw new Error("No patient with that ID");
          const [appointmentData, callData] = await Promise.all([
            api<{ appointments: Row[] }>(`/api/appointments?patient_id=${encodeURIComponent(String(patient.id))}`),
            api<{ calls: ClientCall[] }>(`/api/calls?patient_code=${encodeURIComponent(patientCode)}`),
          ]);
          const data = appointmentData;
          setAppointment(data.appointments.find((item) => item.appointment_status !== "cancelled") ?? null);
          setRows(callData.calls);
          setHasSearchedPatient(true);
        } catch (err) {
          setLookupError(err instanceof Error ? err.message : "Could not find appointment");
        }
      }}>
        <input value={patientCode} onChange={(event) => { setPatientCode(event.target.value); setRows([]); setAppointment(null); setHasSearchedPatient(false); }} placeholder="Patient ID" className="rounded-xl border border-line bg-white p-2" required />
        <button className="rounded-full bg-spruce px-4 text-white">Find details</button>
      </form>}
      {lookupError && <p className="mt-2 text-sm text-clay">{lookupError}</p>}
      {appointment && <article className="mt-3 rounded-2xl bg-white p-4"><h3 className="font-medium text-spruce">Latest appointment for {String(appointment.patient_code)}</h3><p className="mt-1">{String(appointment.appointment_code)} · {formatCell(appointment.appointment_date)} {formatCell(appointment.start_time)} · {String(appointment.doctor_name)} · {String(appointment.service_type)}</p></article>}
      {(!showReception || hasSearchedPatient) && rows.filter((call) => !(call.desk?.status === "connected" && call.outcome === "Spoke, no outcome recorded")).length === 0 && <p className="mt-3 text-clay">No calls yet for this patient.</p>}
      <div className="mt-3 grid gap-3">
        {(!showReception || hasSearchedPatient) && rows.filter((call) => !(call.desk?.status === "connected" && call.outcome === "Spoke, no outcome recorded")).map((call) => <BookedConfirmation key={call.id} call={call} />)}
      </div>
      {showReception && (
        <>
          <h3 className="mt-8 text-xl text-spruce">Reception</h3>
          <Table
            rows={rows.map((call) => ({
              id: call.id,
              patient_name: call.patient_name,
              phone_number: call.phone_number,
              call_status: call.desk?.status ?? "",
              summary: call.desk?.summary ?? "",
              follow_up: call.desk?.follow_up ?? "",
            }))}
            columns={["patient_name", "phone_number", "call_status", "summary", "follow_up"]}
          />
        </>
      )}
    </section>
  );
}

function BookedConfirmation({ call }: { call: ClientCall }) {
  return (
    <article className="rounded-2xl bg-white p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-lg text-spruce">{call.patient_name}</h3>
        <p className="text-sm text-clay">{call.called_at}</p>
      </div>
      <p className="mt-1">{call.phone_number}</p>
      <p className="mt-2">{call.direction}{call.duration ? ` · ${call.duration}` : ""}</p>
      <p className="mt-1 font-medium">{call.outcome}</p>
      {call.appointment && (
        <p className="mt-2 text-sm">
          {call.appointment.code} · {formatCell(call.appointment.date)} {formatCell(call.appointment.time)} · {call.appointment.dentist} · {call.appointment.service}
        </p>
      )}
    </article>
  );
}

function Table({ rows, columns, action, actionLabel = "Action", cell }: { rows: Row[]; columns: string[]; action?: (row: Row) => ReactNode; actionLabel?: string; cell?: (column: string, row: Row) => ReactNode }) {
  return (
    <div className="mt-4 overflow-x-auto rounded-2xl bg-white">
      <table className="min-w-full text-left text-sm">
        <thead className="bg-moss text-spruce">
          <tr>
            {columns.map((column) => <th key={column} className="px-3 py-2 font-medium">{column === "follow_up_status" ? "follow up status" : column === "patient_code" ? "patient ID" : column.replaceAll("_", " ")}</th>)}
              {action && <th className="px-3 py-2">{actionLabel}</th>}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr><td className="px-3 py-4 text-clay" colSpan={columns.length + 1}>Nothing here yet.</td></tr>
          )}
          {rows.map((row, index) => (
            <tr key={String(row.id ?? index)} className="border-t border-line">
              {columns.map((column) => <td key={column} className="px-3 py-2 align-top">{cell?.(column, row) ?? formatCell(row[column])}</td>)}
              {action && <td className="px-3 py-2">{action(row)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PatientHistoryModal({ data, onClose }: { data: Row; onClose: () => void }) {
  const patient = data.patient as Row;
  const visits = data.appointments as Row[];
  const lastVisit = visits.find((visit) => visit.appointment_status === "completed");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <section className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white p-6 shadow-xl" onClick={(event) => event.stopPropagation()}>
        <div className="flex items-start justify-between gap-4">
          <div><p className="text-sm text-clay">{String(patient.patient_code ?? "Patient")}</p><h3 className="text-2xl text-spruce">{String(patient.full_name ?? "")}</h3><p className="text-sm text-clay">{String(patient.phone_number ?? "")}</p></div>
          <button className="rounded-full px-3 py-1 text-clay hover:bg-moss" onClick={onClose} aria-label="Close patient history">Close</button>
        </div>
        <div className="mt-5 rounded-xl bg-moss/30 p-4">
          <h4 className="font-medium text-spruce">Last clinic visit</h4>
          {lastVisit ? <p className="mt-1">{formatCell(lastVisit.appointment_date)} · {String(lastVisit.service_type)} with {String(lastVisit.doctor_name)}</p> : <p className="mt-1 text-clay">No completed visit recorded yet.</p>}
        </div>
        <h4 className="mt-5 font-medium text-spruce">Appointment history</h4>
        {visits.length ? <div className="mt-2 divide-y divide-line rounded-xl border border-line">
          {visits.map((visit) => <div key={String(visit.id)} className="flex flex-wrap justify-between gap-2 p-3 text-sm"><span>{formatCell(visit.appointment_date)} · {String(visit.service_type)} · {String(visit.doctor_name)}</span><span className="text-clay">{String(visit.appointment_status)} · {String(visit.appointment_code)}</span></div>)}
        </div> : <p className="mt-2 text-sm text-clay">No appointments recorded.</p>}
      </section>
    </div>
  );
}

function formatCell(value: unknown) {
  if (value == null) return "";
  if (typeof value === "boolean") return value ? "yes" : "no";
  const text = String(value);
  const stamp = text.match(/^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?$/);
  if (stamp) {
    const [year, month, day] = stamp[1].split("-").map(Number);
    return new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, day)));
  }
  if (/^\d{2}:\d{2}:\d{2}$/.test(text)) return text.slice(0, 5);
  return text;
}
