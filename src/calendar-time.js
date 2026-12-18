// Calendar dates carry wall-clock fields in UTC slots. They never inherit the computer's zone.
export class CalendarDate extends Date {
  getFullYear() { return this.getUTCFullYear(); }
  getMonth() { return this.getUTCMonth(); }
  getDate() { return this.getUTCDate(); }
  getDay() { return this.getUTCDay(); }
  getHours() { return this.getUTCHours(); }
  getMinutes() { return this.getUTCMinutes(); }
  getSeconds() { return this.getUTCSeconds(); }
}

export const BIRTH_TIME_ZONES = [
  { id: "Asia/Shanghai", label: "中国大陆（北京时间）", offset: 480 },
  { id: "Asia/Hong_Kong", label: "香港", offset: 480 },
  { id: "Asia/Taipei", label: "台湾", offset: 480 },
  { id: "Asia/Urumqi", label: "新疆当地时间（UTC+6）", offset: 360 },
  { id: "Asia/Tokyo", label: "日本", offset: 540 },
  { id: "America/New_York", label: "美国东部", offset: -300 },
  { id: "America/Los_Angeles", label: "美国西部", offset: -480 },
  { id: "Europe/London", label: "英国", offset: 0 },
  { id: "Australia/Sydney", label: "澳大利亚悉尼", offset: 600 },
  { id: "UTC", label: "UTC", offset: 0 }
];

export function wallDate(year, month, day, hour = 0, minute = 0, second = 0) {
  return new CalendarDate(Date.UTC(year, month - 1, day, hour, minute, second));
}

export function asCalendarDate(date) {
  if (date instanceof CalendarDate) return date;
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new Error("日期无效。");
  return wallDate(date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds());
}

export function instantOf(date) {
  const value = asCalendarDate(date);
  return value.instantMs ?? value.getTime() - (value.standardOffset ?? 480) * 60000;
}

export function fromInstant(instantMs, offset = 480) {
  const date = new CalendarDate(instantMs + offset * 60000);
  date.instantMs = instantMs;
  date.standardOffset = offset;
  return date;
}

export function parseCalendarDate(date, time) {
  const parts = String(date).split("-").map(Number);
  const clock = String(time).split(":").map(Number);
  const [year, month, day] = parts;
  const [hour, minute = 0, second = 0] = clock;
  const value = wallDate(year, month, day, hour, minute, second);
  if (parts.length !== 3 || clock.length < 2 || !Number.isFinite(value.getTime())
      || year < 1600 || year > 2310 || value.getFullYear() !== year
      || value.getMonth() + 1 !== month || value.getDate() !== day
      || value.getHours() !== hour || value.getMinutes() !== minute || value.getSeconds() !== second) {
    throw new Error("请填写1600至2310年的有效日期和时间。");
  }
  return value;
}

function zonedParts(instantMs, zone) {
  const fields = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(instantMs));
  const values = Object.fromEntries(fields.filter((p) => p.type !== "literal").map((p) => [p.type, Number(p.value)]));
  return Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second);
}

/** Convert recorded birth time to an instant and a standard-time calendar clock. */
export function resolveBirthClock(date, time, zone = "Asia/Shanghai", basis = "standard") {
  const profile = BIRTH_TIME_ZONES.find((item) => item.id === zone);
  if (!profile) throw new Error("请选择已支持的出生时间地区；不能用电脑时区代替。");
  const recorded = parseCalendarDate(date, time);
  if (recorded.getFullYear() > 2200) throw new Error("出生年份须在1600至2200年内。");
  let instantMs = recorded.getTime() - profile.offset * 60000;
  if (basis === "civil") {
    const offsets = new Set();
    for (let h = -48; h <= 48; h += 6) {
      const sample = instantMs + h * 3600000;
      offsets.add(zonedParts(sample, zone) - sample);
    }
    const matches = [...offsets].map((offset) => recorded.getTime() - offset)
      .filter((candidate) => zonedParts(candidate, zone) === recorded.getTime());
    if (matches.length !== 1) {
      throw new Error(matches.length ? "此时间处于夏令时回拨的重复时段。请先核实并换算为标准时间，再选择“已还原标准时间”。" : "此当地时间处于拨快后的空缺时段，请核实出生记录。");
    }
    instantMs = matches[0];
  } else if (basis !== "standard") throw new Error("出生时间口径无效。");
  const standard = fromInstant(instantMs, profile.offset);
  standard.birthClock = { recorded, zone, basis, recordedOffset: (recorded.getTime() - instantMs) / 60000 };
  return standard;
}

export function shiftCalendarClock(date, minutes) {
  const source = asCalendarDate(date);
  const shifted = new CalendarDate(source.getTime() + minutes * 60000);
  shifted.instantMs = instantOf(source);
  shifted.standardOffset = source.standardOffset ?? 480;
  shifted.standardClock = source.standardClock || source;
  shifted.birthClock = source.birthClock;
  return shifted;
}

export function addCalendarInterval(date, years = 0, months = 0, days = 0, hours = 0) {
  const source = asCalendarDate(date);
  const yearMaxDay = wallDate(source.getFullYear() + years, source.getMonth() + 2, 0).getDate();
  const yearDay = Math.min(source.getDate(), yearMaxDay);
  const monthStart = wallDate(source.getFullYear() + years, source.getMonth() + 1 + months, 1);
  const maxDay = wallDate(monthStart.getFullYear(), monthStart.getMonth() + 2, 0).getDate();
  const result = wallDate(monthStart.getFullYear(), monthStart.getMonth() + 1, Math.min(yearDay, maxDay), source.getHours(), source.getMinutes(), source.getSeconds());
  const shifted = new CalendarDate(result.getTime() + (days * 24 + hours) * 3600000);
  shifted.standardOffset = source.standardOffset ?? 480;
  shifted.instantMs = shifted.getTime() - shifted.standardOffset * 60000;
  return shifted;
}

export function ageAt(birth, target) {
  const start = asCalendarDate(birth).standardClock || asCalendarDate(birth);
  const end = asCalendarDate(target);
  let years = end.getFullYear() - start.getFullYear();
  if (end < addCalendarInterval(start, years)) years--;
  return Math.max(0, years);
}
