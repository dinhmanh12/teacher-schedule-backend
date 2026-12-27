/*
 * Mọi ngày trong hệ thống là chuỗi "YYYY-MM-DD" theo giờ Việt Nam,
 * không phụ thuộc múi giờ của máy chủ (Render chạy giờ UTC).
 */
export const TIMEZONE = process.env.APP_TIMEZONE || "Asia/Ho_Chi_Minh";

export const DAY_NAMES = [
  "Thứ 2",
  "Thứ 3",
  "Thứ 4",
  "Thứ 5",
  "Thứ 6",
  "Thứ 7",
  "Chủ nhật",
];

export function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const date = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

export function addDays(value, amount) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  return Math.round(
    (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000
  );
}

export function monthRange(value = today()) {
  const [year, month] = value.split("-").map(Number);

  return {
    from: `${value.slice(0, 7)}-01`,
    to: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10),
  };
}

/*
 * "8:00-9:00" -> "08:00 - 09:00". Trả về null nếu không phải khung giờ.
 */
export function normalizeTimeRange(value) {
  const match = /^\s*(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})\s*$/.exec(
    String(value ?? "")
  );

  if (!match) return null;

  const start = normalizeClock(`${match[1]}:${match[2]}`);
  const end = normalizeClock(`${match[3]}:${match[4]}`);

  if (!start || !end || end <= start) return null;

  return `${start} - ${end}`;
}

export function normalizeClock(value) {
  const match = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(value ?? ""));

  if (!match) return null;

  const hour = Number(match[1]);
  const minute = Number(match[2]);

  if (hour > 23 || minute > 59) return null;

  return `${String(hour).padStart(2, "0")}:${match[2]}`;
}

export function timesOverlap(a, b) {
  const first = normalizeTimeRange(a);
  const second = normalizeTimeRange(b);

  if (!first || !second) return String(a).trim() === String(b).trim();

  const [aStart, aEnd] = first.split(" - ");
  const [bStart, bEnd] = second.split(" - ");

  return aStart < bEnd && bStart < aEnd;
}
