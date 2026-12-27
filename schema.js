import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { today } from "./dates.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/*
 * Tạo bảng cho database mới và bổ sung cột còn thiếu cho database cũ.
 * Chạy lại bao nhiêu lần cũng được, không xóa dữ liệu.
 */
export async function migrate(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      id INTEGER PRIMARY KEY,
      teacher_name TEXT NOT NULL DEFAULT 'Giáo viên',
      teacher_phone TEXT NOT NULL DEFAULT '',
      bank_account TEXT NOT NULL DEFAULT '',
      bank_owner TEXT NOT NULL DEFAULT '',
      bank_name TEXT NOT NULL DEFAULT 'MB Bank',
      parent_note TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS students (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      class_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      fee_per_lesson INTEGER NOT NULL DEFAULT 100000,
      active BOOLEAN NOT NULL DEFAULT TRUE
    );

    CREATE TABLE IF NOT EXISTS classes (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      teacher TEXT NOT NULL DEFAULT 'Giáo viên'
    );

    CREATE TABLE IF NOT EXISTS subjects (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS time_slots (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      sort_order INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id SERIAL PRIMARY KEY,
      day TEXT NOT NULL,
      time TEXT NOT NULL,
      subject TEXT NOT NULL,
      class_name TEXT NOT NULL,
      room TEXT NOT NULL DEFAULT '',
      student_id INTEGER REFERENCES students(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS lessons (
      id SERIAL PRIMARY KEY,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      schedule_id INTEGER REFERENCES schedules(id) ON DELETE SET NULL,
      lesson_date DATE NOT NULL,
      time TEXT NOT NULL,
      subject TEXT NOT NULL,
      class_name TEXT NOT NULL DEFAULT '',
      room TEXT NOT NULL DEFAULT '',
      fee INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','attended','absent')),
      is_extra BOOLEAN NOT NULL DEFAULT FALSE,
      cancelled BOOLEAN NOT NULL DEFAULT FALSE,
      UNIQUE(student_id, schedule_id, lesson_date)
    );

    CREATE TABLE IF NOT EXISTS attendance (
      id SERIAL PRIMARY KEY,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      lesson_id INTEGER REFERENCES lessons(id) ON DELETE CASCADE,
      schedule_id INTEGER REFERENCES schedules(id) ON DELETE SET NULL,
      lesson_date DATE NOT NULL,
      status TEXT NOT NULL DEFAULT 'attended',
      fee INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      UNIQUE(student_id, lesson_id, lesson_date)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id SERIAL PRIMARY KEY,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      month TEXT NOT NULL,
      amount INTEGER NOT NULL,
      paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      note TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS share_links (
      id SERIAL PRIMARY KEY,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE
    );

    ALTER TABLE students
      ADD COLUMN IF NOT EXISTS comment TEXT NOT NULL DEFAULT '';
    ALTER TABLE attendance
      ADD COLUMN IF NOT EXISTS lesson_id INTEGER
      REFERENCES lessons(id) ON DELETE CASCADE;

    -- Khoảng thời gian áp dụng của lịch cố định (end_date trống = không hạn).
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS start_date DATE;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS end_date DATE;

    -- Ảnh QR lưu trong database để không mất khi deploy lại.
    -- NULL = chưa từng lưu, '' = đã chủ động xóa.
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS qr_code TEXT;

    CREATE INDEX IF NOT EXISTS lessons_date_idx ON lessons(lesson_date);
    CREATE INDEX IF NOT EXISTS attendance_lesson_idx ON attendance(lesson_id);
  `);

  await db.q(`
    INSERT INTO app_settings(id, teacher_name, bank_name, parent_note)
    VALUES(1, 'Giáo viên', 'MB Bank', 'Vui lòng thanh toán học phí đúng hạn.')
    ON CONFLICT(id) DO NOTHING
  `);

  if (!(await db.q("SELECT 1 FROM time_slots LIMIT 1"))[0]) {
    await db.q(`
      INSERT INTO time_slots(name, start_time, end_time, sort_order)
      VALUES
        ('Tiết 1','08:00','09:00',1),
        ('Tiết 2','09:00','10:00',2),
        ('Tiết 3','10:00','11:00',3),
        ('Tiết 4','13:30','14:30',4),
        ('Tiết 5','14:30','15:30',5),
        ('Tiết 6','15:30','16:30',6)
    `);
  }

  /*
   * Lịch tạo từ bản cũ không có ngày bắt đầu. Lấy buổi học sớm nhất đã có,
   * để xem lại tháng cũ không tự sinh thêm buổi học chưa từng tồn tại.
   */
  await db.q(
    `
    UPDATE schedules s
    SET start_date = COALESCE(
      (SELECT MIN(l.lesson_date) FROM lessons l WHERE l.schedule_id = s.id),
      $1::date
    )
    WHERE s.start_date IS NULL
    `,
    [today()]
  );

  // Lớp chỉ có tên trong hồ sơ học sinh cũng phải hiện ở trang Lớp học.
  await db.q(`
    INSERT INTO classes(name, teacher)
    SELECT DISTINCT ON (LOWER(class_name)) class_name, ''
    FROM students s
    WHERE class_name <> '' AND NOT EXISTS (
      SELECT 1 FROM classes c WHERE LOWER(c.name) = LOWER(s.class_name)
    )
    ORDER BY LOWER(class_name)
  `);

  await importQrFile(db);
}

/*
 * Bản cũ lưu QR trong file qr-code.txt. Chép vào database đúng một lần.
 */
async function importQrFile(db) {
  const [row] = await db.q("SELECT qr_code FROM app_settings WHERE id=1");

  if (row.qr_code !== null) return;

  try {
    const qr = await fs.readFile(path.join(here, "qr-code.txt"), "utf8");

    if (qr.trim()) {
      await db.q("UPDATE app_settings SET qr_code=$1 WHERE id=1", [qr.trim()]);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
