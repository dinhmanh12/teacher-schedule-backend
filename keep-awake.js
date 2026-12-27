/*
 * Gói miễn phí của Render cho máy chủ ngủ sau 15 phút không ai dùng, lần mở
 * kế tiếp phải chờ khoảng một phút. Trong giờ dùng web, máy chủ tự gọi địa chỉ
 * công khai của mình để không ngủ. Ban đêm vẫn cho ngủ: mỗi tháng chỉ có 750
 * giờ miễn phí.
 */
import { TIMEZONE } from "./dates.js";

const EVERY = 10 * 60 * 1000;
const FROM_HOUR = 6;
const TO_HOUR = 23;

const hourFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIMEZONE,
  hour: "2-digit",
  hourCycle: "h23",
});

export function isUsingHours(date = new Date()) {
  const hour = Number(hourFormat.format(date));
  return hour >= FROM_HOUR && hour < TO_HOUR;
}

// Render tự đặt RENDER_EXTERNAL_URL. Chạy ở nơi khác thì không làm gì.
export function keepAwake(url = process.env.RENDER_EXTERNAL_URL) {
  if (!url) return null;

  const timer = setInterval(async () => {
    if (!isUsingHours()) return;

    try {
      // /api/auth không đụng tới database, nên Neon vẫn được nghỉ.
      const response = await fetch(`${url}/api/auth`, {
        signal: AbortSignal.timeout(30000),
      });
      await response.arrayBuffer();
    } catch (error) {
      console.error("Không tự gọi được máy chủ:", error.message);
    }
  }, EVERY);

  timer.unref();
  return timer;
}
