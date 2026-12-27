/*
 * Chạy: npm test
 * Mặc định dùng PGlite trong thư mục tạm, không đụng tới dữ liệu thật.
 * Muốn thử trên PostgreSQL: đặt TEST_DATABASE_URL trỏ tới một database trống.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { addDays, today } from "../dates.js";

const PORT = 4700 + Math.floor(Math.random() * 200);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIME = "08:00 - 09:00";
let server;
let dir;

async function call(method, url, body, headers = {}) {
  const res = await fetch(`http://localhost:${PORT}/api${url}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function ok(...args) {
  const res = await call(...args);
  assert.ok(res.status < 300, `${args[0]} ${args[1]}: ${JSON.stringify(res)}`);
  return res.body;
}

async function start(env = {}) {
  const child = spawn("node", ["server.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT,
      DATA_DIR: dir,
      DATABASE_URL: process.env.TEST_DATABASE_URL || "",
      ADMIN_PASSWORD: "",
      ...env,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });

  for (let i = 0; i < 100; i++) {
    try {
      if ((await call("GET", "/health")).status === 200) return child;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error("Server không khởi động được");
}

const stop = (child) =>
  new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill();
  });

let counter = 0;
const newStudent = (extra = {}) =>
  ok("POST", "/students", {
    name: `Học sinh ${++counter}`,
    className: "8A",
    feePerLesson: 100000,
    ...extra,
  });

const isoDay = (date) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;

const lessonsOf = async (student, from, to) =>
  (await ok("GET", `/lessons?from=${from}&to=${to}`)).filter(
    (x) => x.studentId === student.id
  );

const recurring = (student, extra) =>
  ok("POST", "/lessons/recurring", {
    studentId: student.id,
    time: TIME,
    subject: "Toán",
    ...extra,
  });

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "schedule-test-"));
  server = await start();
});

after(async () => {
  await stop(server);
  await fs.rm(dir, { recursive: true, force: true });
});

test("dữ liệu sai trả về lỗi rõ ràng và không làm sập server", async () => {
  await ok("POST", "/classes", { name: "8A" });
  const dup = await call("POST", "/classes", { name: "8a" });
  assert.equal(dup.status, 409);
  assert.match(dup.body.message, /đã tồn tại/);

  const student = await newStudent();
  assert.equal((await call("PUT", `/students/${student.id}`, {})).status, 400);
  assert.equal(
    (await call("POST", "/share-links", { studentId: 999999 })).status,
    404
  );
  assert.equal((await call("GET", "/lessons?from=abc")).status, 400);

  const broken = await fetch(`http://localhost:${PORT}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{x",
  });
  assert.equal(broken.status, 400);
  assert.match((await broken.json()).message, /không hợp lệ/);

  // Cùng tên, khác cách mã hóa dấu (máy Mac và Windows).
  await ok("POST", "/classes", { name: "Lớp Tối".normalize("NFC") });
  const other = { name: "Lớp Tối".normalize("NFD") };
  assert.equal((await call("POST", "/classes", other)).status, 409);
  assert.equal((await call("GET", "/health")).status, 200);
});

test("lịch cố định chỉ nằm trong khoảng ngày đã chọn", async () => {
  const student = await newStudent();
  const startDate = addDays(today(), 10);
  const endDate = addDays(startDate, 20);

  const res = await recurring(student, {
    startDate,
    endDate,
    dayOfWeek: isoDay(startDate),
  });
  assert.equal(res.count, 3);

  const all = await lessonsOf(
    student,
    addDays(today(), -60),
    addDays(today(), 120)
  );
  assert.deepEqual(
    all.map((x) => x.lessonDate),
    [startDate, addDays(startDate, 7), addDays(startDate, 14)]
  );
});

test("chủ nhật và nhiều thứ cùng lúc", async () => {
  const student = await newStudent();
  const startDate = addDays(today(), 1);
  const res = await recurring(student, {
    startDate,
    endDate: addDays(startDate, 13),
    daysOfWeek: [0, 3],
  });
  assert.equal(res.count, 4);
});

test("không tạo được lịch chồng giờ cho cùng một học sinh", async () => {
  const student = await newStudent();
  const data = {
    startDate: today(),
    endDate: addDays(today(), 30),
    dayOfWeek: 2,
  };
  await recurring(student, data);
  const dup = await call("POST", "/lessons/recurring", {
    studentId: student.id,
    subject: "Lý",
    ...data,
    time: "08:30 - 09:30",
  });
  assert.equal(dup.status, 409);
});

test("sửa và xóa lịch cố định không để lại buổi thừa", async () => {
  const student = await newStudent();
  const startDate = addDays(today(), 1);
  const endDate = addDays(today(), 28);
  const { scheduleIds } = await recurring(student, {
    startDate,
    endDate,
    dayOfWeek: isoDay(startDate),
  });
  const moved = "Thứ " + ((isoDay(startDate) % 6) + 2);

  await ok("PUT", `/schedules/${scheduleIds[0]}`, {
    day: moved,
    time: "10:00 - 11:00",
    subject: "Văn",
  });
  const changed = await lessonsOf(student, today(), addDays(endDate, 60));
  assert.equal(changed.length, 4);
  assert.ok(changed.every((x) => x.subject === "Văn"));

  await ok("DELETE", `/schedules/${scheduleIds[0]}`);
  assert.equal(
    (await lessonsOf(student, today(), addDays(endDate, 60))).length,
    0
  );
});

test("học phí chốt theo buổi, báo nghỉ rồi đổi lại không mất phí", async () => {
  const student = await newStudent();
  const lesson = await ok("POST", "/lessons", {
    studentId: student.id,
    lessonDate: today(),
    time: TIME,
    subject: "Toán",
    fee: 150000,
  });
  const mark = async (status) =>
    (await ok("POST", "/attendance", { lessonId: lesson.id, status }))
      .results[0];

  assert.equal((await mark("attended")).attendance.fee, 150000);
  assert.equal((await mark("absent")).attendance.fee, 0);
  assert.equal((await mark("attended")).attendance.fee, 150000);

  await ok("PUT", `/students/${student.id}`, {
    ...student,
    feePerLesson: 300000,
  });
  const rows = await ok("GET", `/attendance?studentId=${student.id}`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fee, 150000);

  assert.equal((await mark("pending")).attendance, null);
  assert.equal(
    (await ok("GET", `/attendance?studentId=${student.id}`)).length,
    0
  );
});

test("hai buổi cùng ngày: điểm danh trả về đúng buổi", async () => {
  const student = await newStudent();
  const add = (time) =>
    ok("POST", "/lessons", {
      studentId: student.id,
      lessonDate: today(),
      time,
      subject: "Toán",
    });
  const first = await add(TIME);
  const second = await add("14:00 - 15:00");
  await ok("POST", "/attendance", { lessonId: second.id, status: "absent" });
  const { results } = await ok("POST", "/attendance", {
    lessonId: first.id,
    status: "attended",
  });
  await ok("POST", "/attendance", { lessonId: second.id, status: "absent" });
  assert.equal(results[0].attendance.lessonId, first.id);
  const again = await ok("POST", "/attendance", {
    lessonId: first.id,
    status: "attended",
  });
  assert.equal(again.results[0].attendance.lessonId, first.id);
});

test("dời và xóa một buổi của lịch cố định, buổi cũ không mọc lại", async () => {
  const student = await newStudent();
  const startDate = addDays(today(), 1);
  const endDate = addDays(startDate, 13);
  await recurring(student, {
    startDate,
    endDate,
    dayOfWeek: isoDay(startDate),
  });
  const [first, second] = await lessonsOf(student, startDate, endDate);
  const newDate = addDays(startDate, 2);

  await ok("PUT", `/lessons/${first.id}`, { ...first, lessonDate: newDate });
  await ok("DELETE", `/lessons/${second.id}`);

  const left = await lessonsOf(student, startDate, endDate);
  assert.deepEqual(
    left.map((x) => x.lessonDate),
    [newDate]
  );
});

test("tạm nghỉ gỡ buổi sắp tới, học lại thì có lại", async () => {
  const student = await newStudent();
  const range = [today(), addDays(today(), 27)];
  await recurring(student, {
    startDate: range[0],
    endDate: range[1],
    dayOfWeek: 4,
  });
  await ok("PUT", `/students/${student.id}`, { ...student, active: false });
  assert.equal((await lessonsOf(student, ...range)).length, 0);
  await ok("PUT", `/students/${student.id}`, { ...student, active: true });
  assert.equal((await lessonsOf(student, ...range)).length, 4);
});

test("tạm nghỉ gỡ cả buổi lẻ, học lại không làm sống lại buổi đã xóa", async () => {
  const student = await newStudent();
  const startDate = addDays(today(), 1);
  const endDate = addDays(startDate, 13);
  await recurring(student, { startDate, endDate, dayOfWeek: isoDay(startDate) });
  await ok("POST", "/lessons", {
    studentId: student.id,
    lessonDate: addDays(startDate, 2),
    time: TIME,
    subject: "Toán",
  });
  const [first] = await lessonsOf(student, startDate, endDate);
  await ok("DELETE", `/lessons/${first.id}`);

  await ok("PUT", `/students/${student.id}`, { ...student, active: false });
  assert.equal((await lessonsOf(student, startDate, endDate)).length, 0);

  await ok("PUT", `/students/${student.id}`, { ...student, active: true });
  assert.deepEqual(
    (await lessonsOf(student, startDate, endDate)).map((x) => x.lessonDate),
    [addDays(startDate, 7)]
  );
});

test("đổi giờ khung giờ kéo theo lịch sắp tới", async () => {
  const slot = await ok("POST", "/time-slots", {
    name: "Tối",
    startTime: "18:00",
    endTime: "19:00",
  });
  const student = await newStudent();
  const startDate = addDays(today(), 1);
  await recurring(student, {
    startDate,
    endDate: addDays(startDate, 6),
    dayOfWeek: isoDay(startDate),
    time: "18:00 - 19:00",
  });
  await ok("PUT", `/time-slots/${slot.id}`, {
    ...slot,
    startTime: "18:30",
    endTime: "19:30",
  });
  const [lesson] = await lessonsOf(student, startDate, startDate);
  assert.equal(lesson.time, "18:30 - 19:30");
});

test("đổi giờ khung giờ không đổi giờ các buổi đã qua", async () => {
  const student = await newStudent();
  const past = addDays(today(), -7);
  const slot = await ok("POST", "/time-slots", {
    name: "Khuya",
    startTime: "20:00",
    endTime: "21:00",
  });
  await recurring(student, {
    startDate: past,
    endDate: addDays(today(), 6),
    dayOfWeek: isoDay(past),
    time: "20:00 - 21:00",
  });
  await ok("PUT", `/time-slots/${slot.id}`, {
    ...slot,
    startTime: "20:30",
    endTime: "21:30",
  });
  const times = (await lessonsOf(student, past, addDays(today(), 6))).map(
    (x) => x.time
  );
  assert.deepEqual(times, ["20:00 - 21:00", "20:30 - 21:30"]);
});

test("link phụ huynh chỉ có lịch, không lộ học phí", async () => {
  const student = await newStudent();
  await ok("POST", "/lessons", {
    studentId: student.id,
    lessonDate: today(),
    time: TIME,
    subject: "Toán",
  });
  const { token } = await ok("POST", "/share-links", { studentId: student.id });
  const shared = await ok("GET", `/share/${token}`);
  assert.equal(shared.lessons.length, 1);
  assert.equal("fee" in shared.lessons[0], false);
  assert.equal((await call("GET", "/share/sai")).status, 404);
});

test("thanh toán: ghi nhận, sửa, xóa, chặn số tiền sai", async () => {
  const student = await newStudent();
  const base = { studentId: student.id, month: "2026-12" };
  assert.equal(
    (await call("POST", "/payments", { ...base, amount: -5 })).status,
    400
  );
  const paid = await ok("POST", "/payments", { ...base, amount: 200000 });
  assert.equal(
    (await ok("PUT", `/payments/${paid.id}`, { amount: 100000 })).amount,
    100000
  );
  await ok("DELETE", `/payments/${paid.id}`);
  const rows = await ok("GET", "/payments");
  assert.ok(rows.every((x) => x.studentId !== student.id));
});

test("mật khẩu quản trị chặn dữ liệu, không chặn link phụ huynh", async () => {
  const student = await newStudent();
  const { token } = await ok("POST", "/share-links", { studentId: student.id });
  await stop(server);
  server = await start({ ADMIN_PASSWORD: "bi-mat" });

  assert.equal((await call("GET", "/students")).status, 401);
  assert.equal((await call("GET", `/share/${token}`)).status, 200);
  assert.equal((await call("POST", "/login", { password: "x" })).status, 401);
  const session = await ok("POST", "/login", { password: "bi-mat" });
  const auth = { Authorization: `Bearer ${session.token}` };
  assert.equal((await call("GET", "/students", null, auth)).status, 200);
  const forged = { Authorization: `Bearer 9999999999999.${"0".repeat(64)}` };
  assert.equal((await call("GET", "/students", null, forged)).status, 401);
});

test(
  "database ngắt kết nối giữa chừng không làm sập server",
  { skip: !process.env.TEST_DATABASE_URL && "cần TEST_DATABASE_URL" },
  async () => {
    const { default: pg } = await import("pg");
    const db = new pg.Client(process.env.TEST_DATABASE_URL);
    await db.connect();
    await db.query("BEGIN; LOCK TABLE lessons IN ACCESS EXCLUSIVE MODE");

    const { token } = await ok("POST", "/login", { password: "bi-mat" });
    const request = call("DELETE", "/lessons/1", null, {
      Authorization: `Bearer ${token}`,
    });
    await new Promise((r) => setTimeout(r, 500));
    await db.query(`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `);
    assert.equal((await request).status, 500);
    await db.query("ROLLBACK");
    await db.end();
    assert.equal((await call("GET", "/health")).status, 200);
  }
);
