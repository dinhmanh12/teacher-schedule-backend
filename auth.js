/*
 * Mật khẩu cho trang quản lý (tùy chọn).
 *
 * Đặt biến môi trường ADMIN_PASSWORD để bật. Khi không đặt, trang quản lý mở
 * tự do như trước. Link lịch học gửi phụ huynh luôn xem được, không cần mật khẩu.
 */
import crypto from "crypto";

const PASSWORD = process.env.ADMIN_PASSWORD || "";
const SESSION_DAYS = 30;
const MAX_FAILURES = 10;
const FAILURE_WINDOW = 15 * 60 * 1000;

const failures = new Map();
const secret = crypto
  .createHash("sha256")
  .update(`teacher-schedule:${PASSWORD}`)
  .digest();

export const authEnabled = PASSWORD !== "";

const sign = (value) =>
  crypto.createHmac("sha256", secret).update(value).digest("hex");

const safeEqual = (a, b) => {
  const left = crypto.createHash("sha256").update(String(a)).digest();
  const right = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
};

function isValidToken(token) {
  const [expires, signature] = String(token || "").split(".");

  return (
    !!signature &&
    safeEqual(signature, sign(expires)) &&
    Number(expires) > Date.now()
  );
}

const readToken = (req) =>
  (req.get("authorization") || "").replace(/^Bearer\s+/i, "");

export function requireAuth(req, res, next) {
  if (!authEnabled || isValidToken(readToken(req))) return next();

  res.status(401).json({ message: "Vui lòng đăng nhập để tiếp tục." });
}

export function authStatus(req, res) {
  res.json({
    required: authEnabled,
    signedIn: !authEnabled || isValidToken(readToken(req)),
  });
}

/*
 * Render đứng sau Cloudflare nên req.ip là địa chỉ của Cloudflare, nhiều người
 * dùng chung: một người lạ gõ sai có thể khóa luôn giáo viên.
 */
const clientIp = (req) =>
  (process.env.RENDER && req.get("cf-connecting-ip")) || req.ip;

export function login(req, res) {
  const now = Date.now();
  const ip = clientIp(req);

  for (const [key, entry] of failures) {
    if (now - entry.since > FAILURE_WINDOW) failures.delete(key);
  }

  const entry = failures.get(ip) || { count: 0, since: now };

  if (entry.count >= MAX_FAILURES) {
    return res.status(429).json({
      message: "Nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút.",
    });
  }

  if (!authEnabled || !safeEqual(req.body?.password ?? "", PASSWORD)) {
    failures.set(ip, { ...entry, count: entry.count + 1 });
    return res.status(401).json({ message: "Mật khẩu không đúng." });
  }

  failures.delete(ip);

  const expires = String(now + SESSION_DAYS * 86400000);
  res.json({ token: `${expires}.${sign(expires)}` });
}
