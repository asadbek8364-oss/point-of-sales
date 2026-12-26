// Время магазина. В базе — UTC текстом 'ГГГГ-ММ-ДД ЧЧ:ММ:СС', а «сегодня», дни и часы отчётов —
// в часовом поясе магазина (KASSA_TIMEZONE), с учётом перевода часов.
import { HttpError } from './http.js';

const FOREVER = '9999-12-31 23:59:59';

export const toDb = (instant) => instant.toString({ smallestUnit: 'second' }).slice(0, 19).replace('T', ' ');

/** Момент времени из строки ISO; без пояса — UTC. Не дата — null. */
export function parseTime(text) {
  for (const parse of [(t) => Temporal.Instant.from(t), (t) => Temporal.PlainDateTime.from(t).toZonedDateTime('UTC').toInstant()]) {
    try {
      return parse(text);
    } catch {
      // пробуем следующий вид записи
    }
  }

  return null;
}

export const daysBetween = (from, to) => from.until(to, { largestUnit: 'days' }).days;

export class Clock {
  constructor(timeZone, now = Date.now()) {
    this.timeZone = timeZone;
    this.instant = Temporal.Instant.fromEpochMilliseconds(now);
    this.now = toDb(this.instant);
    try {
      this.today = this.instant.toZonedDateTimeISO(timeZone).toPlainDate();
    } catch {
      throw new HttpError(500, `Неизвестный часовой пояс KASSA_TIMEZONE: «${timeZone}»`);
    }
  }

  /** Момент через duration от «сейчас», в формате базы. */
  after(duration) {
    return toDb(this.instant.add(duration));
  }

  /** Время из базы → время магазина. */
  local(text) {
    return Temporal.Instant.from(`${text.replace(' ', 'T')}Z`).toZonedDateTimeISO(this.timeZone);
  }

  /** Время из базы → '2026-11-03T15:00:00+05:00'. */
  iso(text) {
    return text && this.local(text).toString({ timeZoneName: 'never' });
  }

  /** Поля created_at и day для ответа. */
  stamp(text) {
    const created_at = this.iso(text);

    return { created_at, day: created_at.slice(0, 10) };
  }

  day(text) {
    return this.local(text).toPlainDate();
  }

  /** Начало суток магазина в формате базы. */
  start(day) {
    return toDb(day.toZonedDateTime(this.timeZone).toInstant());
  }

  /** Начало периода, который заканчивается сегодня: 30 дней — это сегодня и ещё 29. */
  back(days) {
    return this.today.subtract({ days: days - 1 });
  }

  /** Отрезки [с, до) в формате базы для вложенных периодов, от длинного к короткому: месяц, неделя, сегодня. */
  nested(...days) {
    return days.map((n, i) => ({ from: this.start(this.back(n)), to: i + 1 < days.length ? this.start(this.back(days[i + 1])) : FOREVER }));
  }

  /** Часы суток. */
  hours(day) {
    const at = (hour) => day.toZonedDateTime({ timeZone: this.timeZone, plainTime: { hour } });
    const starts = Array.from({ length: 24 }, (_, hour) => at(hour));

    return starts.map((t, i) => ({
      key: t.toString({ timeZoneName: 'never' }),
      from: toDb(t.toInstant()),
      to: i < 23 ? toDb(starts[i + 1].toInstant()) : this.start(day.add({ days: 1 })),
    }));
  }

  days(from, to) {
    return this.#steps(from, to, { days: 1 }, 10);
  }

  months(from, to) {
    return this.#steps(from.with({ day: 1 }), to, { months: 1 }, 7);
  }

  #steps(from, to, step, keyLength) {
    const out = [];
    for (let day = from; Temporal.PlainDate.compare(day, to) <= 0; day = day.add(step)) {
      out.push({ key: day.toString().slice(0, keyLength), from: this.start(day), to: this.start(day.add(step)) });
    }

    return out;
  }
}
