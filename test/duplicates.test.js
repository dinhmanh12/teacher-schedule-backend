/* Dữ liệu trùng do bản cũ để lại: mỗi buổi chỉ được hiện và tính tiền một lần. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { DAY_NAMES, addDays, today } from "../dates.js";
import {
  cancelLesson,
  deleteSchedule,
  generateLessons,
  isMainSchedule,
  listAttendance,
  listLessons,
  markLesson,
  updateLesson,
  updateSchedule,
} from "../lessons.js";
import { migrate } from "../schema.js";

const dayName = (date) =>
  DAY_NAMES[(new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7];
const TIME = "17:30 - 19:30";
const from = addDays(today(), -14);
const past = addDays(today(), -7);
const all = { from, to: addDays(today(), 14), studentId: null };

async function setup() {
  const lite = await PGlite.create();
  const q = async (text, params = []) => (await lite.query(text, params)).rows;
  await migrate({ q, exec: (text) => lite.exec(text) });
  await q(
    "INSERT INTO students(name, class_name, fee_per_lesson) VALUES('An','8A',80000)"
  );
  // Ba lịch y hệt nhau, như trong dữ liệu thật.
  for (let i = 0; i < 3; i++) {
    await q(
      `INSERT INTO schedules(day, time, subject, class_name, student_id, start_date)
       VALUES($1,$2,$3,'8A',1,$4::date)`,
      [dayName(past), TIME, i ? "Tiếng Anh" : "tiếng anh ", from]
    );
  }
  await generateLessons(q, all);
  const rows = await q(
    "SELECT id FROM lessons WHERE lesson_date=$1::date ORDER BY id",
    [past]
  );
  assert.equal(rows.length, 3);
  // Bản cũ điểm danh từng dòng trùng một lần.
  for (const { id } of rows) {
    await q("UPDATE lessons SET status='attended' WHERE id=$1", [id]);
    await q(
      `INSERT INTO attendance(student_id, lesson_id, lesson_date, status, fee)
       VALUES(1,$1,$2::date,'attended',80000)`,
      [id, past]
    );
  }
  const on = async (date) =>
    (await listLessons(q, all)).filter((x) => x.lessonDate === date);
  const charged = async () =>
    (await listAttendance(q, all)).reduce((sum, x) => sum + x.fee, 0);
  return { q, on, charged, first: rows[0].id };
}

test("buổi trùng chỉ hiện và tính tiền một lần", async () => {
  const { on, charged, first } = await setup();
  assert.deepEqual((await on(past)).map((x) => x.id), [first]);
  assert.equal(await charged(), 80000);
});

test("bỏ điểm danh, báo nghỉ: dòng trùng không hiện lại", async () => {
  const { q, on, charged, first } = await setup();
  await markLesson(q, { lessonId: first, status: "pending" });
  assert.deepEqual((await on(past)).map((x) => x.status), ["pending"]);
  assert.equal(await charged(), 0);
  await markLesson(q, { lessonId: first, status: "absent" });
  assert.equal(await charged(), 0);
  await markLesson(q, { lessonId: first, status: "attended" });
  assert.equal(await charged(), 80000);
});

test("xóa hoặc sửa buổi trùng", async () => {
  const a = await setup();
  await cancelLesson(a.q, a.first);
  await generateLessons(a.q, all);
  assert.equal((await a.on(past)).length, 0);
  assert.equal(await a.charged(), 0);

  const b = await setup();
  await updateLesson(b.q, b.first, {
    lessonDate: past,
    time: "18:00 - 20:00",
    subject: "Tiếng Anh",
    room: "",
    fee: 90000,
  });
  await generateLessons(b.q, all);
  assert.deepEqual((await b.on(past)).map((x) => x.time), ["18:00 - 20:00"]);
  assert.equal(await b.charged(), 90000);
});

test("lịch cố định trùng: hiện một, xóa và sửa đều dọn hết", async () => {
  const list = (q) =>
    q(`SELECT s.id FROM schedules s WHERE ${isMainSchedule}`);
  const next = addDays(today(), 7);

  const a = await setup();
  const [{ id }, ...rest] = await list(a.q);
  assert.equal(rest.length, 0);
  await deleteSchedule(a.q, id);
  await generateLessons(a.q, all);
  assert.equal((await list(a.q)).length, 0);
  assert.equal((await a.on(next)).length, 0);
  assert.equal(await a.charged(), 80000);

  const b = await setup();
  await updateSchedule(b.q, id, {
    day: dayName(past),
    time: "19:00 - 20:00",
    subject: "Tiếng Anh",
    className: "8A",
    room: "",
    studentId: 1,
    startDate: from,
    endDate: null,
  });
  await generateLessons(b.q, all);
  assert.deepEqual((await b.on(next)).map((x) => x.time), ["19:00 - 20:00"]);
  assert.equal(await b.charged(), 80000);
});
