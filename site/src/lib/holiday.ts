// The temporary holiday look of the whole site (Jerry, 2026-12-18). Dates and greetings live
// in src/data/holiday.json; the markup and styles are in components/Holiday.astro.
//
// Two gates. Here, at build time: after the last date nothing is rendered at all. In the
// visitor's browser: which period it is today, so the look changes and ends at midnight in
// Chicago even when no build runs over the holidays.
//
// To see another build date locally: HOLIDAY_DATE=2026-12-24 npm run build
import cfg from '../data/holiday.json';

export interface HolidayPeriod { from: string; to: string; santa: boolean; look?: 'newyear'; en: string; es: string; en_note: string; es_note: string }

export const holidayPeriods = cfg.periods as HolidayPeriod[];

function chicagoToday(): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const pick = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

/** Build date in Chicago, YYYY-MM-DD. */
export const today = process.env.HOLIDAY_DATE || chicagoToday();

/** False once the last period is over: the pages then carry none of this. */
export const holidayOn = holidayPeriods.some(p => today <= p.to);

/** Built on a Santa day: the page leaves the family photo out, because Santa covers its place
 *  and a hidden picture would still download. */
export const santaToday = holidayPeriods.some(p => p.santa && today >= p.from && today <= p.to);
