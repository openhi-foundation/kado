import type { OrgSettings, Weekday } from "@kado/protocol";

const WEEKDAYS: ReadonlyArray<Weekday> = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
];

const minutesOf = (clock: string) => {
  const [h, m] = clock.split(":").map(Number);
  return h * 60 + m;
};

/** A moment as the organization's clock and calendar show it. */
export const localTime = (
  at: Date,
  timeZone: string,
): { date: string; weekday: Weekday; minutes: number } => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday.toLowerCase().slice(0, 3) as Weekday,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
};

/** Whether the organization is at work at this moment. */
export const isWorkingTime = (settings: OrgSettings, at: Date): boolean => {
  const local = localTime(at, settings.timeZone);
  return (
    settings.days.includes(local.weekday) &&
    local.minutes >= minutesOf(settings.start) &&
    local.minutes < minutesOf(settings.end)
  );
};

/**
 * Whether it's working time for one person, who may be in another zone: the
 * organization's days and hours on their clock.
 */
export const isWorkingTimeFor = (
  settings: OrgSettings,
  at: Date,
  timeZone?: string,
): boolean =>
  isWorkingTime(timeZone ? { ...settings, timeZone } : settings, at);

/**
 * Which check-in slot this moment falls in, such as "2026-10-28#1", or
 * undefined outside working hours. Slots start at the start of the day and
 * repeat every `checkinEveryHours`.
 */
export const checkinSlot = (
  settings: OrgSettings,
  at: Date,
): string | undefined => {
  if (!isWorkingTime(settings, at)) return undefined;
  const local = localTime(at, settings.timeZone);
  const index = Math.floor(
    (local.minutes - minutesOf(settings.start)) /
      (settings.checkinEveryHours * 60),
  );
  return `${local.date}#${index}`;
};

/**
 * Working days that have begun since `from`, up to `to`: 0 the same day,
 * 1 the next working day, and so on. Days off don't count.
 */
export const workingDaysSince = (
  settings: OrgSettings,
  from: Date,
  to: Date,
): number => {
  const start = localTime(from, settings.timeZone).date;
  const end = localTime(to, settings.timeZone).date;
  let days = 0;
  // Walk calendar days at noon UTC, so no zone shifts a date.
  const cursor = new Date(`${start}T12:00:00Z`);
  const last = new Date(`${end}T12:00:00Z`);
  for (
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    cursor <= last;
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  ) {
    if (settings.days.includes(WEEKDAYS[cursor.getUTCDay()])) days++;
  }
  return days;
};
