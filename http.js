import { isValidDate, normalizeClock, normalizeTimeRange } from "./dates.js";

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/*
 * Express 4 không bắt lỗi của hàm async: một lỗi nhỏ (ví dụ trùng tên lớp)
 * sẽ làm sập cả server. Mọi route async đều phải đi qua hàm này.
 */
export const route = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

/* ----------------------- Kiểm tra dữ liệu đầu vào ----------------------- */

export function text(value, label, { required = false, max = 2000 } = {}) {
  // NFC: cùng một chữ có dấu gõ từ hai máy khác nhau phải là một chữ.
  const result = String(value ?? "").normalize("NFC").trim();

  if (required && !result) throw httpError(400, `Vui lòng nhập ${label}.`);
  if (result.length > max) throw httpError(400, `Nội dung ${label} quá dài.`);

  return result;
}

export function id(value, label = "mã") {
  const result = Number(value);

  if (!Number.isInteger(result) || result <= 0 || result > 2147483647) {
    throw httpError(400, `Giá trị ${label} không hợp lệ.`);
  }

  return result;
}

export function amount(value, label) {
  const result = Number(value);

  if (
    value === "" ||
    value === null ||
    !Number.isInteger(result) ||
    result < 0 ||
    result > 2000000000
  ) {
    throw httpError(400, `Giá trị ${label} phải là số nguyên từ 0 trở lên.`);
  }

  return result;
}

export function date(value, label) {
  if (!isValidDate(value)) throw httpError(400, `Giá trị ${label} không hợp lệ.`);
  return value;
}

export function month(value) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(value ?? ""))) {
    throw httpError(400, "Tháng không hợp lệ.");
  }
  return value;
}

export function timeRange(value) {
  const result = normalizeTimeRange(value);

  if (!result) {
    throw httpError(400, "Giờ học không hợp lệ: giờ kết thúc phải sau giờ bắt đầu.");
  }

  return result;
}

export function clock(value, label) {
  const result = normalizeClock(value);
  if (!result) throw httpError(400, `Giá trị ${label} không hợp lệ.`);
  return result;
}

const PG_ERRORS = {
  23505: [409, "Dữ liệu này đã tồn tại."],
  23503: [409, "Dữ liệu liên quan không tồn tại hoặc đang được sử dụng."],
  "22P02": [400, "Dữ liệu gửi lên không hợp lệ."],
  "22003": [400, "Số quá lớn."],
};

export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);

  if (error.type === "entity.too.large") {
    return res.status(413).json({ message: "Dữ liệu gửi lên quá lớn." });
  }

  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Dữ liệu gửi lên không hợp lệ." });
  }

  const [status, message] = error.status
    ? [error.status, error.message]
    : PG_ERRORS[error.code] || [500, "Máy chủ gặp lỗi. Vui lòng thử lại."];

  if (status >= 500) console.error(`${req.method} ${req.path}`, error);

  res.status(status).json({ message });
}
