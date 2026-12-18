// Holiday hours for the footer, the contact pages and the LocalBusiness schema, all from the
// "special" table in src/data/hours.json (Jerry, 2026-12-18). Shown from three weeks ahead
// until the day itself has passed, decided at build time; a build runs several times a day.
// An unconfirmed day is left out here: only a confirmed answer is printed as hours.
import hours from '../data/hours.json';
import { today } from './holiday';

type Special = { state: string; opens?: string; closes?: string; label: string; label_es: string };

const limit = new Date(`${today}T12:00:00Z`);
limit.setUTCDate(limit.getUTCDate() + 21);
const last = limit.toISOString().slice(0, 10);

const upcoming = (Object.entries(hours.special) as [string, Special][])
  .filter(([d, s]) => d >= today && d <= last && (s.state === 'closed' || s.state === 'open'))
  .sort(([a], [b]) => a.localeCompare(b));

// Same form the weekly tables use: "1:00 PM - 7:00 PM".
const clock = (hm: string) => {
  const [h, m] = hm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};

/** Rows such as { day: 'Christmas Day, Dec 25', time: 'Closed', closed: true }. */
export function holidayRows(lang: 'en' | 'es') {
  return upcoming.map(([d, s]) => {
    const date = new Date(`${d}T12:00:00Z`);
    const day = lang === 'es'
      ? `${s.label_es}, ${date.getUTCDate()} de ${date.toLocaleDateString('es', { month: 'long', timeZone: 'UTC' })}`
      : `${s.label}, ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}`;
    const closed = s.state === 'closed';
    return { day, closed, time: closed ? (lang === 'es' ? 'Cerrado' : 'Closed') : `${clock(s.opens!)} - ${clock(s.closes!)}` };
  });
}

/** Entries for openingHoursSpecification. Google reads 00:00 to 00:00 as closed all day. */
export const holidaySchema = upcoming.map(([d, s]) => ({
  '@type': 'OpeningHoursSpecification',
  opens: s.state === 'closed' ? '00:00' : s.opens,
  closes: s.state === 'closed' ? '00:00' : s.closes,
  validFrom: d,
  validThrough: d,
}));
