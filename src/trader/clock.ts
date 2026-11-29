// SPDX-License-Identifier: Apache-2.0
/**
 * Indian Standard Time helpers. IST is UTC+05:30 all year (no daylight saving), so every conversion is a
 * fixed offset, whatever time zone the machine running the trader is set to.
 */

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

/** "HH:MM" as minutes after midnight. */
export function minutesOf(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) throw new Error(`"${hhmm}" is not a time of day (HH:MM)`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) throw new Error(`"${hhmm}" is not a time of day (HH:MM)`);
  return hours * 60 + minutes;
}

/** The IST calendar date of an instant, as YYYY-MM-DD. */
export function istDate(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Minutes after IST midnight of an instant. */
export function istMinutes(ms: number): number {
  const shifted = new Date(ms + IST_OFFSET_MS);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/** The IST weekday of an instant: 0 is Sunday, 6 is Saturday. */
export function istWeekday(ms: number): number {
  return new Date(ms + IST_OFFSET_MS).getUTCDay();
}

/** The instant of an IST date and time ("2026-11-30", "09:15"). */
export function istInstant(date: string, hhmm = "00:00"): number {
  const midnight = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(midnight)) throw new Error(`"${date}" is not a date (YYYY-MM-DD)`);
  return midnight - IST_OFFSET_MS + minutesOf(hhmm) * 60_000;
}

/** "YYYY-MM-DD HH:MM:SS" in IST, the format Kite's historical API takes. */
export function kiteTime(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ");
}

/** "HH:MM" in IST, for messages and reports. */
export function istClock(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(11, 16);
}

/** Kite's candle timestamps ("2026-11-27T09:15:00+0530") as epoch ms. */
export function parseKiteTime(text: string): number {
  const normal = text.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const ms = Date.parse(normal);
  if (Number.isNaN(ms)) throw new Error(`unreadable time from Kite: ${text}`);
  return ms;
}

/** The IST date `days` calendar days after `date`. */
export function addDays(date: string, days: number): string {
  return istDate(istInstant(date) + days * DAY_MS);
}

/** Whether an IST date is a trading day: a weekday that is not a listed holiday. */
export function isTradingDay(date: string, holidays: readonly string[]): boolean {
  const weekday = istWeekday(istInstant(date, "12:00"));
  return weekday !== 0 && weekday !== 6 && !holidays.includes(date);
}
