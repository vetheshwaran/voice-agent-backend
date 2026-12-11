import { describe, expect, it } from "vitest";
import { parseCommand } from "./availability.js";

const today = "2026-11-20";

describe("dentist leave commands", () => {
  it("handles full-day leave with words and Indian dates", () => {
    expect(parseCommand("OFF TOMORROW", today)).toMatchObject({ scope: "date", available: false, from: "2026-11-21", through: "2026-11-21", startTime: null });
    expect(parseCommand("leave 25/11/2026", today)).toMatchObject({ from: "2026-11-25", startTime: null });
    expect(parseCommand("OFF 2026-11-25 TO 2026-11-28", today)).toMatchObject({ from: "2026-11-25", through: "2026-11-28" });
  });

  it("handles half-day leave", () => {
    expect(parseCommand("OFF TODAY MORNING", today)).toMatchObject({ from: today, startTime: "00:00", endTime: "13:00" });
    expect(parseCommand("off 2026-11-25 afternoon", today)).toMatchObject({ startTime: "13:00", endTime: "23:59" });
    expect(parseCommand("OFF 2026-11-25 second half", today)).toMatchObject({ startTime: "13:00" });
    expect(parseCommand("OFF 2026-11-25 9:30-12:00", today)).toMatchObject({ startTime: "09:30", endTime: "12:00" });
  });

  it("cancels leave with ON and keeps global switches", () => {
    expect(parseCommand("ON 2026-11-25 MORNING", today)).toMatchObject({ available: true, startTime: "00:00", endTime: "13:00" });
    expect(parseCommand("OFF", today)).toEqual({ scope: "global", available: false });
    expect(parseCommand("BACK", today)).toEqual({ scope: "global", available: true });
  });

  it("rejects invalid input", () => {
    expect(parseCommand("OFF 31-02-2026", today)).toBeNull();
    expect(parseCommand("OFF 2026-11-25 14:00-10:00", today)).toBeNull();
    expect(parseCommand("please cancel my day", today)).toBeNull();
  });
});
