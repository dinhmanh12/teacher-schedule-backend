import crypto from "crypto";
import cors from "cors";
import express from "express";
import { authEnabled, authStatus, login, requireAuth } from "./auth.js";
import {
  DAY_NAMES,
  addDays,
  daysBetween,
  monthRange,
  today,
} from "./dates.js";
import { connect } from "./db.js";
import * as valid from "./http.js";
import { errorHandler, httpError, route } from "./http.js";
import { keepAwake } from "./keep-awake.js";
import {
  assertNoLessonConflict,
  cancelLesson,
  createSchedule,
  deleteSchedule,
  freezePast,
  generateLessons,
  getLesson,
  listAttendance,
  isMainSchedule,
  listLessons,
  markLesson,
  setStudentActive,
  updateLesson,
  updateSchedule,
} from "./lessons.js";
import { migrate } from "./schema.js";

const PORT = Number(process.env.PORT || 4000);
const MAX_RANGE_DAYS = 400;
const MAX_RECURRING_DAYS = 731;
const SHARE_WEEKS_AHEAD = 8;

const db = await connect();
await migrate(db);

const { q, tx } = db;

const app = express();
app.set("trust proxy", 1);
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "5mb" }));

/* =============================== CÔNG KHAI =============================== */

app.get(
  "/api/health",
  route(async (_, res) => {
    await q("SELECT 1");
    res.json({ success: true, database: db.name });
  })
);

app.get("/api/auth", authStatus);
app.post("/api/login", login);

/*
 * Lịch học gửi phụ huynh: chỉ gồm lịch của đúng học sinh đó, không có học phí.
 */
app.get(
  "/api/share/:token",
  route(async (req, res) => {
    const [student] = await q(
      `
      SELECT st.id, st.name, st.class_name AS "className"
      FROM share_links sl
      JOIN students st ON st.id = sl.student_id
      WHERE sl.token = $1
      `,
      [req.params.token]
    );

    if (!student) throw httpError(404, "Link không hợp lệ.");

    await generateLessons(q, {
      from: monthRange().from,
      to: addDays(today(), SHARE_WEEKS_AHEAD * 7),
      studentId: student.id,
    });

    const lessons = await listLessons(q, {
      from: addDays(today(), -MAX_RANGE_DAYS),
      to: addDays(today(), MAX_RANGE_DAYS),
      studentId: student.id,
    });
    const [settings] = await q(
      `SELECT teacher_name AS "teacherName" FROM app_settings WHERE id=1`
    );

    res.json({
      student: { name: student.name, className: student.className },
      teacherName: settings?.teacherName || "",
      lessons: lessons.map(
        ({ id, lessonDate, time, subject, room, status }) => ({
          id,
          lessonDate,
          time,
          subject,
          room,
          status,
        })
      ),
    });
  })
);

/* ==================== TỪ ĐÂY TRỞ XUỐNG CẦN ĐĂNG NHẬP ==================== */

app.use("/api", requireAuth);

/* =============================== HỌC SINH =============================== */

const studentSelect = `
  id,
  name,
  class_name AS "className",
  phone,
  note,
  comment,
  fee_per_lesson AS "feePerLesson",
  active
`;

const readStudent = (body) => ({
  name: valid.text(body.name, "họ tên", { required: true, max: 200 }),
  className: valid.text(body.className, "lớp", { required: true, max: 100 }),
  phone: valid.text(body.phone, "số điện thoại", { max: 50 }),
  note: valid.text(body.note, "ghi chú"),
  comment: valid.text(body.comment, "nhận xét"),
  feePerLesson: valid.amount(body.feePerLesson ?? 100000, "học phí"),
  active: body.active === undefined ? true : !!body.active,
});

async function getStudent(run, id) {
  const [row] = await run(
    `SELECT ${studentSelect} FROM students WHERE id=$1`,
    [id]
  );

  if (!row) throw httpError(404, "Không tìm thấy học sinh.");

  return row;
}

/*
 * Dùng đúng tên lớp đã có (không phân biệt hoa thường), chưa có thì tạo mới.
 */
async function ensureClass(run, name) {
  const [existing] = await run(
    "SELECT name FROM classes WHERE LOWER(name)=LOWER($1) LIMIT 1",
    [name]
  );

  if (existing) return existing.name;

  await run("INSERT INTO classes(name, teacher) VALUES($1,'')", [name]);
  return name;
}

app.get(
  "/api/students",
  route(async (_, res) => {
    res.json(await q(`SELECT ${studentSelect} FROM students ORDER BY name`));
  })
);

app.post(
  "/api/students",
  route(async (req, res) => {
    const v = readStudent(req.body);
    const className = await ensureClass(q, v.className);
    const [row] = await q(
      `
      INSERT INTO students(
        name, class_name, phone, note, comment, fee_per_lesson, active
      )
      VALUES($1,$2,$3,$4,$5,$6,$7)
      RETURNING ${studentSelect}
      `,
      [
        v.name,
        className,
        v.phone,
        v.note,
        v.comment,
        v.feePerLesson,
        v.active,
      ]
    );

    res.status(201).json(row);
  })
);

app.put(
  "/api/students/:id",
  route(async (req, res) => {
    const id = valid.id(req.params.id);
    const v = readStudent(req.body);

    const row = await tx(async (run) => {
      const before = await getStudent(run, id);
      const className = await ensureClass(run, v.className);

      await run(
        `
        UPDATE students
        SET name=$1, class_name=$2, phone=$3, note=$4, comment=$5,
            fee_per_lesson=$6
        WHERE id=$7
        `,
        [
          v.name,
          className,
          v.phone,
          v.note,
          v.comment,
          v.feePerLesson,
          id,
        ]
      );

      // Mức phí mới chỉ áp dụng cho buổi chưa điểm danh và chưa sửa phí riêng.
      await run(
        `
        UPDATE lessons SET fee=$1
        WHERE student_id=$2 AND status='pending' AND fee=$3
        `,
        [v.feePerLesson, id, before.feePerLesson]
      );

      if (className !== before.className) {
        await run("UPDATE schedules SET class_name=$1 WHERE student_id=$2", [
          className,
          id,
        ]);
        await run(
          `
          UPDATE lessons SET class_name=$1
          WHERE student_id=$2 AND status='pending'
          `,
          [className, id]
        );
      }

      if (v.active !== before.active) {
        await setStudentActive(run, id, v.active);
      }

      return getStudent(run, id);
    });

    res.json(row);
  })
);

app.delete(
  "/api/students/:id",
  route(async (req, res) => {
    await q("DELETE FROM students WHERE id=$1", [valid.id(req.params.id)]);
    res.json({ success: true });
  })
);

/* ================================ LỚP HỌC ================================ */

const assertClassNameFree = async (run, name, ignoreId = null) => {
  const [taken] = await run(
    `
    SELECT 1 FROM classes
    WHERE LOWER(name)=LOWER($1) AND ($2::int IS NULL OR id <> $2::int)
    `,
    [name, ignoreId]
  );

  if (taken) throw httpError(409, `Lớp ${name} đã tồn tại.`);
};

app.get(
  "/api/classes",
  route(async (_, res) => {
    res.json(await q("SELECT id, name, teacher FROM classes ORDER BY name"));
  })
);

app.post(
  "/api/classes",
  route(async (req, res) => {
    const name = valid.text(req.body.name, "tên lớp", {
      required: true,
      max: 100,
    });

    await assertClassNameFree(q, name);

    const [row] = await q(
      "INSERT INTO classes(name, teacher) VALUES($1,$2) RETURNING id, name, teacher",
      [name, valid.text(req.body.teacher, "giáo viên", { max: 200 })]
    );

    res.status(201).json(row);
  })
);

app.put(
  "/api/classes/:id",
  route(async (req, res) => {
    const id = valid.id(req.params.id);
    const name = valid.text(req.body.name, "tên lớp", {
      required: true,
      max: 100,
    });

    const row = await tx(async (run) => {
      const [before] = await run("SELECT name FROM classes WHERE id=$1", [id]);

      if (!before) throw httpError(404, "Không tìm thấy lớp.");

      await assertClassNameFree(run, name, id);

      for (const table of ["students", "schedules", "lessons"]) {
        await run(
          `UPDATE ${table} SET class_name=$1 WHERE class_name=$2`,
          [name, before.name]
        );
      }

      const [updated] = await run(
        "UPDATE classes SET name=$1 WHERE id=$2 RETURNING id, name, teacher",
        [name, id]
      );

      return updated;
    });

    res.json(row);
  })
);

app.delete(
  "/api/classes/:id",
  route(async (req, res) => {
    const id = valid.id(req.params.id);
    const [{ count }] = await q(
      `
      SELECT COUNT(*)::int AS count
      FROM students
      WHERE class_name = (SELECT name FROM classes WHERE id=$1)
      `,
      [id]
    );

    if (count > 0) {
      throw httpError(
        409,
        `Lớp này còn ${count} học sinh. Hãy chuyển học sinh sang lớp khác trước.`
      );
    }

    await q("DELETE FROM classes WHERE id=$1", [id]);
    res.json({ success: true });
  })
);

/* ================================ MÔN HỌC ================================ */

app.get(
  "/api/subjects",
  route(async (_, res) => {
    const rows = await q(`
      SELECT DISTINCT ON (LOWER(name)) name
      FROM (
        SELECT name, 0 AS priority FROM subjects
        UNION ALL SELECT DISTINCT subject, 1 FROM schedules
        UNION ALL SELECT DISTINCT subject, 1 FROM lessons WHERE cancelled=false
      ) all_subjects
      WHERE name <> ''
      ORDER BY LOWER(name), priority
    `);

    res.json(rows.map((x) => x.name));
  })
);

app.post(
  "/api/subjects",
  route(async (req, res) => {
    const name = valid.text(req.body.name, "tên môn học", {
      required: true,
      max: 100,
    });

    await q("INSERT INTO subjects(name) VALUES($1) ON CONFLICT DO NOTHING", [
      name,
    ]);
    res.status(201).json({ name });
  })
);

/* =============================== KHUNG GIỜ =============================== */

const slotSelect = `
  id,
  name,
  start_time AS "startTime",
  end_time AS "endTime",
  sort_order AS "sortOrder"
`;

const readSlot = (body) => {
  const slot = {
    name: valid.text(body.name, "tên khung giờ", { required: true, max: 100 }),
    startTime: valid.clock(body.startTime, "giờ bắt đầu"),
    endTime: valid.clock(body.endTime, "giờ kết thúc"),
  };

  valid.timeRange(`${slot.startTime} - ${slot.endTime}`);

  return slot;
};

const assertSlotFree = async (run, slot, ignoreId = null) => {
  const [taken] = await run(
    `
    SELECT name FROM time_slots
    WHERE start_time=$1 AND end_time=$2 AND ($3::int IS NULL OR id <> $3::int)
    `,
    [slot.startTime, slot.endTime, ignoreId]
  );

  if (taken) throw httpError(409, `Khung giờ này trùng với "${taken.name}".`);
};

app.get(
  "/api/time-slots",
  route(async (_, res) => {
    res.json(
      await q(`SELECT ${slotSelect} FROM time_slots ORDER BY start_time, end_time`)
    );
  })
);

app.post(
  "/api/time-slots",
  route(async (req, res) => {
    const slot = readSlot(req.body);
    await assertSlotFree(q, slot);

    const [row] = await q(
      `
      INSERT INTO time_slots(name, start_time, end_time, sort_order)
      SELECT $1, $2, $3, COALESCE(MAX(sort_order), 0) + 1 FROM time_slots
      RETURNING ${slotSelect}
      `,
      [slot.name, slot.startTime, slot.endTime]
    );

    res.status(201).json(row);
  })
);

/*
 * Đổi giờ của một khung giờ kéo theo lịch cố định và các buổi sắp tới
 * đang dùng khung giờ đó. Buổi đã qua giữ nguyên giờ cũ.
 */
app.put(
  "/api/time-slots/:id",
  route(async (req, res) => {
    const id = valid.id(req.params.id);
    const slot = readSlot(req.body);

    const row = await tx(async (run) => {
      const [before] = await run(
        `SELECT ${slotSelect} FROM time_slots WHERE id=$1`,
        [id]
      );

      if (!before) throw httpError(404, "Không tìm thấy khung giờ.");

      await assertSlotFree(run, slot, id);

      const [updated] = await run(
        `
        UPDATE time_slots SET name=$1, start_time=$2, end_time=$3
        WHERE id=$4
        RETURNING ${slotSelect}
        `,
        [slot.name, slot.startTime, slot.endTime, id]
      );

      const oldTime = `${before.startTime} - ${before.endTime}`;
      const newTime = `${slot.startTime} - ${slot.endTime}`;

      if (oldTime !== newTime) {
        const affected = await run("SELECT id FROM schedules WHERE time=$1", [
          oldTime,
        ]);
        for (const { id } of affected) await freezePast(run, id);

        await run("UPDATE schedules SET time=$1 WHERE time=$2", [
          newTime,
          oldTime,
        ]);
        await run(
          `
          UPDATE lessons SET time=$1
          WHERE time=$2 AND status='pending' AND lesson_date >= $3::date
          `,
          [newTime, oldTime, today()]
        );
      }

      return updated;
    });

    res.json(row);
  })
);

app.delete(
  "/api/time-slots/:id",
  route(async (req, res) => {
    await q("DELETE FROM time_slots WHERE id=$1", [valid.id(req.params.id)]);
    res.json({ success: true });
  })
);

/* ============================= LỊCH CỐ ĐỊNH ============================= */

const scheduleQuery = `
  SELECT
    s.id,
    s.day,
    s.time,
    s.subject,
    s.class_name AS "className",
    s.room,
    s.student_id AS "studentId",
    s.start_date::text AS "startDate",
    s.end_date::text AS "endDate",
    st.name AS "studentName"
  FROM schedules s
  LEFT JOIN students st ON st.id = s.student_id
`;

app.get(
  "/api/schedules",
  route(async (_, res) => {
    res.json(
      await q(
        `${scheduleQuery} WHERE ${isMainSchedule}
         ORDER BY array_position($1::text[], s.day), s.time, st.name`,
        [DAY_NAMES]
      )
    );
  })
);

app.put(
  "/api/schedules/:id",
  route(async (req, res) => {
    const id = valid.id(req.params.id);
    const { day } = req.body;

    if (!DAY_NAMES.includes(day)) throw httpError(400, "Thứ không hợp lệ.");

    const row = await tx(async (run) => {
      const [before] = await run(`${scheduleQuery} WHERE s.id=$1`, [id]);

      if (!before) throw httpError(404, "Không tìm thấy lịch.");

      const student = await getStudent(
        run,
        valid.id(req.body.studentId ?? before.studentId, "học sinh")
      );
      const endDate =
        req.body.endDate === undefined ? before.endDate : req.body.endDate;
      const startDate = req.body.startDate || before.startDate;

      if (endDate) valid.date(endDate, "ngày kết thúc");
      if (endDate && endDate < startDate) {
        throw httpError(400, "Ngày kết thúc phải từ ngày bắt đầu trở đi.");
      }

      await updateSchedule(run, id, {
        day,
        time: valid.timeRange(req.body.time),
        subject: valid.text(req.body.subject, "môn học", {
          required: true,
          max: 100,
        }),
        room: valid.text(req.body.room, "phòng", { max: 100 }),
        className: student.className,
        studentId: student.id,
        startDate: valid.date(startDate, "ngày bắt đầu"),
        endDate: endDate || null,
      });

      return (await run(`${scheduleQuery} WHERE s.id=$1`, [id]))[0];
    });

    res.json(row);
  })
);

app.delete(
  "/api/schedules/:id",
  route(async (req, res) => {
    const id = valid.id(req.params.id);

    await tx(async (run) => {
      const [exists] = await run("SELECT 1 FROM schedules WHERE id=$1", [id]);
      if (exists) await deleteSchedule(run, id);
    });

    res.json({ success: true });
  })
);

/* =============================== BUỔI HỌC =============================== */

const readStudentIds = (body) => {
  const ids = Array.isArray(body.studentIds)
    ? body.studentIds
    : [body.studentId];

  if (!ids.length) throw httpError(400, "Vui lòng chọn học sinh.");

  return [...new Set(ids.map((x) => valid.id(x, "học sinh")))];
};

app.get(
  "/api/lessons",
  route(async (req, res) => {
    const month = monthRange();
    const from = valid.date(req.query.from || month.from, "ngày bắt đầu");
    const to = valid.date(req.query.to || month.to, "ngày kết thúc");

    if (to < from || daysBetween(from, to) > MAX_RANGE_DAYS) {
      throw httpError(400, "Khoảng ngày không hợp lệ.");
    }

    await generateLessons(q, { from, to });
    res.json(await listLessons(q, { from, to }));
  })
);

app.post(
  "/api/lessons",
  route(async (req, res) => {
    const { body } = req;
    const studentIds = readStudentIds(body);
    const lesson = {
      lessonDate: valid.date(body.lessonDate, "ngày học"),
      time: valid.timeRange(body.time),
      subject: valid.text(body.subject, "môn học", { required: true, max: 100 }),
      room: valid.text(body.room, "phòng", { max: 100 }),
    };
    const customFee =
      body.fee === undefined || body.fee === null || body.fee === ""
        ? null
        : valid.amount(body.fee, "học phí");

    const lessons = await tx(async (run) => {
      const created = [];

      for (const studentId of studentIds) {
        const student = await getStudent(run, studentId);

        await generateLessons(run, {
          from: lesson.lessonDate,
          to: lesson.lessonDate,
          studentId,
        });
        await assertNoLessonConflict(run, { ...lesson, studentId });

        const [row] = await run(
          `
          INSERT INTO lessons(
            student_id, lesson_date, time, subject,
            class_name, room, fee, status, is_extra
          )
          VALUES($1,$2::date,$3,$4,$5,$6,$7,'pending',true)
          RETURNING id
          `,
          [
            studentId,
            lesson.lessonDate,
            lesson.time,
            lesson.subject,
            student.className,
            lesson.room,
            customFee ?? student.feePerLesson,
          ]
        );

        created.push(await getLesson(run, row.id));
      }

      return created;
    });

    res.status(201).json({ ...lessons[0], lessons });
  })
);

/*
 * Tạo lịch cố định hằng tuần, đúng trong khoảng [startDate, endDate].
 * Nhận một hoặc nhiều học sinh (studentIds) và một hoặc nhiều thứ (daysOfWeek:
 * 1 = Thứ 2 ... 7 = Chủ nhật; 0 cũng được hiểu là Chủ nhật).
 */
app.post(
  "/api/lessons/recurring",
  route(async (req, res) => {
    const { body } = req;
    const studentIds = readStudentIds(body);
    const rawDays = Array.isArray(body.daysOfWeek)
      ? body.daysOfWeek
      : [body.dayOfWeek];
    const days = [
      ...new Set(rawDays.map((x) => (Number(x) === 0 ? 7 : Number(x)))),
    ];

    if (!days.length || days.some((x) => !DAY_NAMES[x - 1])) {
      throw httpError(400, "Vui lòng chọn ít nhất một thứ trong tuần.");
    }

    const startDate = valid.date(body.startDate, "ngày bắt đầu");
    const endDate = valid.date(
      body.endDate || `${startDate.slice(0, 4)}-12-31`,
      "ngày kết thúc"
    );

    if (endDate < startDate) {
      throw httpError(400, "Ngày kết thúc phải từ ngày bắt đầu trở đi.");
    }
    if (daysBetween(startDate, endDate) > MAX_RECURRING_DAYS) {
      throw httpError(400, "Lịch cố định chỉ tạo được tối đa 2 năm mỗi lần.");
    }

    const common = {
      startDate,
      endDate,
      time: valid.timeRange(body.time),
      subject: valid.text(body.subject, "môn học", { required: true, max: 100 }),
      room: valid.text(body.room, "phòng", { max: 100 }),
    };

    const { scheduleIds, count } = await tx(async (run) => {
      const created = [];

      for (const studentId of studentIds) {
        const student = await getStudent(run, studentId);

        if (!student.active) {
          throw httpError(400, `${student.name} đang tạm nghỉ.`);
        }

        for (const day of days) {
          created.push(
            await createSchedule(run, {
              ...common,
              studentId,
              className: student.className,
              day: DAY_NAMES[day - 1],
            })
          );
        }

        await generateLessons(run, { from: startDate, to: endDate, studentId });
      }

      const [total] = await run(
        `
        SELECT COUNT(*)::int AS count FROM lessons
        WHERE schedule_id = ANY($1::int[])
        `,
        [created]
      );

      if (!total.count) {
        throw httpError(
          400,
          "Khoảng ngày đã chọn không có ngày nào rơi vào thứ này."
        );
      }

      return { scheduleIds: created, count: total.count };
    });

    res.status(201).json({ success: true, scheduleIds, count });
  })
);

app.put(
  "/api/lessons/:id",
  route(async (req, res) => {
    const { body } = req;
    const changes = {
      lessonDate: valid.date(body.lessonDate, "ngày học"),
      time: valid.timeRange(body.time),
      subject: valid.text(body.subject, "môn học", { required: true, max: 100 }),
      room: valid.text(body.room, "phòng", { max: 100 }),
      fee: valid.amount(body.fee, "học phí"),
    };

    res.json(
      await tx((run) => updateLesson(run, valid.id(req.params.id), changes))
    );
  })
);

app.delete(
  "/api/lessons/:id",
  route(async (req, res) => {
    await tx((run) => cancelLesson(run, valid.id(req.params.id)));
    res.json({ success: true });
  })
);

/* =============================== ĐIỂM DANH =============================== */

const readMark = (body) => {
  const status = body.status ?? "attended";

  if (!["pending", "attended", "absent"].includes(status)) {
    throw httpError(400, "Trạng thái điểm danh không hợp lệ.");
  }

  return {
    lessonId: valid.id(body.lessonId, "buổi học"),
    status,
    note:
      body.note === undefined ? undefined : valid.text(body.note, "ghi chú"),
  };
};

app.get(
  "/api/attendance",
  route(async (req, res) => {
    const { from, to, studentId } = req.query;

    res.json(
      await listAttendance(q, {
        from: from ? valid.date(from, "ngày bắt đầu") : null,
        to: to ? valid.date(to, "ngày kết thúc") : null,
        studentId: studentId ? valid.id(studentId, "học sinh") : null,
      })
    );
  })
);

app.post(
  "/api/attendance",
  route(async (req, res) => {
    const items = Array.isArray(req.body.items) ? req.body.items : [req.body];
    const marks = items.slice(0, 500).map(readMark);

    const results = await tx(async (run) => {
      const saved = [];
      for (const mark of marks) saved.push(await markLesson(run, mark));
      return saved;
    });

    res.status(201).json({ results });
  })
);

/* =============================== HỌC PHÍ =============================== */

const paymentSelect = `
  id,
  student_id AS "studentId",
  month,
  amount,
  paid_at AS "paidAt",
  note
`;

app.get(
  "/api/payments",
  route(async (_, res) => {
    res.json(
      await q(`SELECT ${paymentSelect} FROM payments ORDER BY paid_at DESC, id DESC`)
    );
  })
);

app.post(
  "/api/payments",
  route(async (req, res) => {
    const amount = valid.amount(req.body.amount, "số tiền");

    if (amount === 0) throw httpError(400, "Số tiền phải lớn hơn 0.");

    const student = await getStudent(
      q,
      valid.id(req.body.studentId, "học sinh")
    );
    const [row] = await q(
      `
      INSERT INTO payments(student_id, month, amount, note)
      VALUES($1,$2,$3,$4)
      RETURNING ${paymentSelect}
      `,
      [
        student.id,
        valid.month(req.body.month),
        amount,
        valid.text(req.body.note, "ghi chú"),
      ]
    );

    res.status(201).json(row);
  })
);

app.put(
  "/api/payments/:id",
  route(async (req, res) => {
    const amount = valid.amount(req.body.amount, "số tiền");

    if (amount === 0) throw httpError(400, "Số tiền phải lớn hơn 0.");

    const [row] = await q(
      `UPDATE payments SET amount=$1 WHERE id=$2 RETURNING ${paymentSelect}`,
      [amount, valid.id(req.params.id)]
    );

    if (!row) throw httpError(404, "Không tìm thấy khoản thu.");

    res.json(row);
  })
);

app.delete(
  "/api/payments/:id",
  route(async (req, res) => {
    await q("DELETE FROM payments WHERE id=$1", [valid.id(req.params.id)]);
    res.json({ success: true });
  })
);

/* =============================== CÀI ĐẶT =============================== */

const settingsSelect = `
  teacher_name AS "teacherName",
  teacher_phone AS "teacherPhone",
  bank_account AS "bankAccount",
  bank_owner AS "bankOwner",
  bank_name AS "bankName",
  parent_note AS "parentNote",
  COALESCE(qr_code, '') AS "qrCode"
`;

app.get(
  "/api/settings",
  route(async (_, res) => {
    const [row] = await q(
      `SELECT ${settingsSelect} FROM app_settings WHERE id=1`
    );
    res.json(row);
  })
);

app.put(
  "/api/settings",
  route(async (req, res) => {
    const { body } = req;
    const qrCode = body.qrCode;

    if (
      qrCode !== undefined &&
      qrCode !== "" &&
      !/^data:image\/(png|jpeg|webp);base64,/.test(String(qrCode))
    ) {
      throw httpError(400, "Ảnh QR không hợp lệ.");
    }

    const [row] = await q(
      `
      UPDATE app_settings
      SET teacher_name=$1, teacher_phone=$2, bank_account=$3,
          bank_owner=$4, bank_name=$5, parent_note=$6,
          qr_code=COALESCE($7, qr_code)
      WHERE id=1
      RETURNING ${settingsSelect}
      `,
      [
        valid.text(body.teacherName, "tên giáo viên", { max: 200 }),
        valid.text(body.teacherPhone, "số điện thoại", { max: 50 }),
        valid.text(body.bankAccount, "số tài khoản", { max: 50 }),
        valid.text(body.bankOwner, "chủ tài khoản", { max: 200 }),
        valid.text(body.bankName, "ngân hàng", { max: 100 }),
        valid.text(body.parentNote, "lưu ý phụ huynh"),
        qrCode ?? null,
      ]
    );

    res.json(row);
  })
);

/* ============================= LINK CHIA SẺ ============================= */

app.post(
  "/api/share-links",
  route(async (req, res) => {
    const student = await getStudent(
      q,
      valid.id(req.body.studentId, "học sinh")
    );
    const [existing] = await q(
      "SELECT token FROM share_links WHERE student_id=$1 ORDER BY id LIMIT 1",
      [student.id]
    );

    if (existing) return res.json({ token: existing.token });

    const [row] = await q(
      "INSERT INTO share_links(student_id, token) VALUES($1,$2) RETURNING token",
      [student.id, crypto.randomBytes(16).toString("hex")]
    );

    res.json({ token: row.token });
  })
);

app.use("/api", (req, res) => {
  res.status(404).json({ message: "Không tìm thấy đường dẫn này." });
});

app.use(errorHandler);

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Teacher Schedule API: http://localhost:${PORT} (${db.name})`);
  keepAwake();

  if (!authEnabled) {
    console.log(
      "Chưa đặt ADMIN_PASSWORD: ai có địa chỉ web đều vào được trang quản lý."
    );
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    db.close().finally(() => process.exit(0));
  });
}
