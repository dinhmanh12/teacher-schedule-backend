/*
 * Quy tắc nghiệp vụ của lịch cố định, buổi học và điểm danh.
 * Mỗi hàm nhận `q` để chạy được cả trong lẫn ngoài transaction.
 */
import {
  DAY_NAMES,
  addDays,
  timesOverlap,
  today,
} from "./dates.js";
import { httpError } from "./http.js";

export const lessonSelect = `
  l.id,
  l.student_id AS "studentId",
  l.schedule_id AS "scheduleId",
  l.lesson_date::text AS "lessonDate",
  l.time,
  l.subject,
  l.class_name AS "className",
  l.room,
  l.fee,
  l.status,
  l.is_extra AS "isExtra",
  l.cancelled
`;

const attendanceSelect = `
  a.id,
  a.student_id AS "studentId",
  a.lesson_id AS "lessonId",
  a.schedule_id AS "scheduleId",
  a.lesson_date::text AS "lessonDate",
  a.status,
  a.fee,
  a.note,
  st.name AS "studentName",
  COALESCE(l.time, s.time) AS time,
  COALESCE(l.subject, s.subject) AS subject
`;

const attendanceFrom = `
  FROM attendance a
  JOIN students st ON st.id = a.student_id
  LEFT JOIN lessons l ON l.id = a.lesson_id
  LEFT JOIN schedules s ON s.id = a.schedule_id
`;

/*
 * Bản cũ cho phép tạo cùng một lịch nhiều lần, nên một buổi có thể nằm nhiều
 * dòng trong database và bị tính tiền nhiều lần. Chỉ một dòng được dùng:
 * dòng đã điểm danh, nếu có nhiều thì dòng tạo trước.
 */
const sameLesson = `
  t.student_id = l.student_id
  AND t.lesson_date = l.lesson_date
  AND BTRIM(t.time) = BTRIM(l.time)
  AND LOWER(BTRIM(t.subject)) = LOWER(BTRIM(l.subject))
  AND t.id <> l.id
`;

const isMainLesson = `
  NOT EXISTS (
    SELECT 1 FROM lessons t
    WHERE ${sameLesson}
      AND t.cancelled = false
      AND (t.status <> 'pending', -t.id) > (l.status <> 'pending', -l.id)
  )
`;

// Khi giáo viên sửa một buổi, các dòng trùng của nó được dọn luôn.
async function dropDuplicates(q, id) {
  const rows = await q(
    `
    UPDATE lessons t
    SET cancelled=true, status='pending'
    FROM lessons l
    WHERE l.id=$1 AND ${sameLesson} AND t.cancelled=false
    RETURNING t.id
    `,
    [id]
  );
  await q("DELETE FROM attendance WHERE lesson_id = ANY($1::int[])", [
    rows.map((x) => x.id),
  ]);
}

export async function listLessons(q, { from, to, studentId = null }) {
  return q(
    `
    SELECT ${lessonSelect}, st.name AS "studentName"
    FROM lessons l
    JOIN students st ON st.id = l.student_id
    WHERE l.lesson_date BETWEEN $1::date AND $2::date
      AND l.cancelled = false
      AND ${isMainLesson}
      AND ($3::int IS NULL OR l.student_id = $3::int)
    ORDER BY l.lesson_date, l.time, st.name
    `,
    [from, to, studentId]
  );
}

export async function getLesson(q, id) {
  const [row] = await q(
    `
    SELECT ${lessonSelect}, st.name AS "studentName"
    FROM lessons l
    JOIN students st ON st.id = l.student_id
    WHERE l.id = $1
    `,
    [id]
  );

  if (!row) throw httpError(404, "Không tìm thấy buổi học.");

  return row;
}

/*
 * Sinh buổi học từ lịch cố định trong khoảng [from, to], luôn nằm trong
 * thời gian áp dụng của lịch. Buổi đã có hoặc đã hủy được giữ nguyên.
 */
export async function generateLessons(
  q,
  { from, to, scheduleId = null, studentId = null }
) {
  await q(
    `
    INSERT INTO lessons(
      student_id, schedule_id, lesson_date, time,
      subject, class_name, room, fee, status, is_extra
    )
    SELECT
      s.student_id, s.id, d::date, s.time,
      s.subject, s.class_name, s.room, st.fee_per_lesson, 'pending', false
    FROM schedules s
    JOIN students st ON st.id = s.student_id AND st.active
    CROSS JOIN LATERAL generate_series(
      GREATEST($1::date, s.start_date)::timestamp,
      LEAST($2::date, s.end_date)::timestamp,
      INTERVAL '1 day'
    ) d
    WHERE EXTRACT(ISODOW FROM d)::int = array_position($3::text[], s.day)
      AND ($4::int IS NULL OR s.id = $4::int)
      AND ($5::int IS NULL OR s.student_id = $5::int)
    ON CONFLICT(student_id, schedule_id, lesson_date) DO NOTHING
    `,
    [from, to, DAY_NAMES, scheduleId, studentId]
  );
}

/*
 * Ghi lại các buổi đã qua trước khi lịch thay đổi, để lịch sử không bị
 * tính lại theo thông tin mới.
 */
export async function freezePast(q, scheduleId) {
  const [schedule] = await q(
    `SELECT start_date::text AS "startDate" FROM schedules WHERE id=$1`,
    [scheduleId]
  );

  await generateLessons(q, {
    from: schedule.startDate,
    to: addDays(today(), -1),
    scheduleId,
  });
}

const removeUpcoming = (q, scheduleId) =>
  q(
    `
    DELETE FROM lessons
    WHERE schedule_id=$1 AND status='pending' AND lesson_date >= $2::date
    `,
    [scheduleId, today()]
  );

/* Lịch cố định trùng y hệt (xem sameLesson): chỉ dùng lịch tạo trước. */
const sameSchedule = `
  t.student_id = s.student_id
  AND t.day = s.day
  AND BTRIM(t.time) = BTRIM(s.time)
  AND LOWER(BTRIM(t.subject)) = LOWER(BTRIM(s.subject))
  AND (s.end_date IS NULL OR t.start_date IS NULL OR t.start_date <= s.end_date)
  AND (t.end_date IS NULL OR s.start_date IS NULL OR s.start_date <= t.end_date)
`;

export const isMainSchedule = `
  NOT EXISTS (SELECT 1 FROM schedules t WHERE ${sameSchedule} AND t.id < s.id)
`;

async function dropDuplicateSchedules(q, id) {
  const rows = await q(
    `
    SELECT t.id FROM schedules s
    JOIN schedules t ON ${sameSchedule} AND t.id <> s.id
    WHERE s.id=$1
    `,
    [id]
  );

  for (const row of rows) {
    await freezePast(q, row.id);
    await removeUpcoming(q, row.id);
    await q("DELETE FROM schedules WHERE id=$1", [row.id]);
  }
}

/*
 * Một học sinh không thể có hai lịch cố định chồng giờ trong cùng một thứ.
 */
async function assertNoScheduleConflict(q, schedule, ignoreId = null) {
  const others = await q(
    `
    SELECT s.time, s.subject, st.name
    FROM schedules s
    JOIN students st ON st.id = s.student_id
    WHERE s.student_id = $1
      AND s.day = $2
      AND ($3::int IS NULL OR s.id <> $3::int)
      AND ($4::date IS NULL OR s.start_date <= $4::date)
      AND (s.end_date IS NULL OR s.end_date >= $5::date)
    `,
    [
      schedule.studentId,
      schedule.day,
      ignoreId,
      schedule.endDate,
      schedule.startDate,
    ]
  );

  const clash = others.find((x) => timesOverlap(x.time, schedule.time));

  if (clash) {
    throw httpError(
      409,
      `${clash.name} đã có lịch ${clash.subject} vào ${schedule.day}, ${clash.time}.`
    );
  }
}

export async function createSchedule(q, schedule) {
  await assertNoScheduleConflict(q, schedule);

  const [row] = await q(
    `
    INSERT INTO schedules(
      day, time, subject, class_name, room, student_id, start_date, end_date
    )
    VALUES($1,$2,$3,$4,$5,$6,$7::date,$8::date)
    RETURNING id
    `,
    [
      schedule.day,
      schedule.time,
      schedule.subject,
      schedule.className,
      schedule.room,
      schedule.studentId,
      schedule.startDate,
      schedule.endDate,
    ]
  );

  return row.id;
}

/*
 * Sửa lịch cố định: thay đổi áp dụng từ hôm nay, buổi đã qua giữ nguyên.
 */
export async function updateSchedule(q, id, schedule) {
  await dropDuplicateSchedules(q, id);
  await assertNoScheduleConflict(q, schedule, id);
  await freezePast(q, id);

  const [before] = await q("SELECT day FROM schedules WHERE id=$1", [id]);

  if (before.day === schedule.day) {
    // Cùng thứ: buổi lẻ đã hủy vẫn phải là buổi đã hủy.
    await q(
      `
      DELETE FROM lessons
      WHERE schedule_id=$1 AND status='pending'
        AND lesson_date >= $2::date AND cancelled=false
      `,
      [id, today()]
    );
  } else {
    await removeUpcoming(q, id);
  }

  const startDate =
    schedule.startDate > today() ? schedule.startDate : today();

  await q(
    `
    UPDATE schedules
    SET day=$1, time=$2, subject=$3, class_name=$4, room=$5,
        student_id=$6, start_date=$7::date, end_date=$8::date
    WHERE id=$9
    `,
    [
      schedule.day,
      schedule.time,
      schedule.subject,
      schedule.className,
      schedule.room,
      schedule.studentId,
      startDate,
      schedule.endDate,
      id,
    ]
  );
}

/*
 * Xóa lịch cố định cùng các buổi sắp tới chưa điểm danh.
 * Buổi đã qua và buổi đã điểm danh được giữ lại để tính học phí.
 */
export async function deleteSchedule(q, id) {
  await dropDuplicateSchedules(q, id);
  await freezePast(q, id);
  await removeUpcoming(q, id);
  await q("DELETE FROM schedules WHERE id=$1", [id]);
}

/*
 * Tạm nghỉ: gỡ các buổi sắp tới. Học lại: lịch chạy tiếp từ hôm nay,
 * không sinh bù các buổi trong thời gian nghỉ.
 */
export async function setStudentActive(q, studentId, active) {
  const schedules = await q("SELECT id FROM schedules WHERE student_id=$1", [
    studentId,
  ]);

  if (!active) {
    for (const { id } of schedules) await freezePast(q, id);

    // Gồm cả buổi lẻ. Buổi đã hủy vẫn phải là buổi đã hủy khi học lại.
    await q(
      `
      DELETE FROM lessons
      WHERE student_id=$1 AND status='pending'
        AND lesson_date >= $2::date AND cancelled=false
      `,
      [studentId, today()]
    );
  }

  await q("UPDATE students SET active=$1 WHERE id=$2", [active, studentId]);

  if (active) {
    await q(
      `
      UPDATE schedules
      SET start_date = GREATEST(start_date, $1::date)
      WHERE student_id=$2
      `,
      [today(), studentId]
    );
  }
}

export async function assertNoLessonConflict(q, lesson, ignoreId = null) {
  const others = await q(
    `
    SELECT l.time, l.subject, st.name
    FROM lessons l
    JOIN students st ON st.id = l.student_id
    WHERE l.student_id=$1
      AND l.lesson_date=$2::date
      AND l.cancelled=false
      AND ($3::int IS NULL OR l.id <> $3::int)
    `,
    [lesson.studentId, lesson.lessonDate, ignoreId]
  );

  const clash = others.find((x) => timesOverlap(x.time, lesson.time));

  if (clash) {
    const date = lesson.lessonDate.split("-").reverse().join("/");
    throw httpError(
      409,
      `${clash.name} đã có buổi ${clash.subject} lúc ${clash.time} ngày ${date}.`
    );
  }
}

/*
 * Sửa hoặc dời một buổi học. Khi dời khỏi ngày gốc của lịch cố định,
 * ngày gốc được đánh dấu hủy để không tự sinh lại.
 */
export async function updateLesson(q, id, changes) {
  const lesson = await getLesson(q, id);

  if (lesson.cancelled) throw httpError(404, "Buổi học này đã bị xóa.");

  await dropDuplicates(q, id);
  await generateLessons(q, {
    from: changes.lessonDate,
    to: changes.lessonDate,
    studentId: lesson.studentId,
  });
  await assertNoLessonConflict(
    q,
    { ...changes, studentId: lesson.studentId },
    id
  );

  const detached =
    lesson.scheduleId !== null && lesson.lessonDate !== changes.lessonDate;

  await q(
    `
    UPDATE lessons
    SET lesson_date=$1::date, time=$2, subject=$3, room=$4, fee=$5,
        schedule_id = CASE WHEN $6::boolean THEN NULL ELSE schedule_id END,
        is_extra = is_extra OR $6::boolean
    WHERE id=$7
    `,
    [
      changes.lessonDate,
      changes.time,
      changes.subject,
      changes.room,
      changes.fee,
      detached,
      id,
    ]
  );

  if (detached) {
    await q(
      `
      INSERT INTO lessons(
        student_id, schedule_id, lesson_date, time,
        subject, class_name, room, fee, cancelled
      )
      VALUES($1,$2,$3::date,$4,$5,$6,$7,$8,true)
      ON CONFLICT(student_id, schedule_id, lesson_date) DO NOTHING
      `,
      [
        lesson.studentId,
        lesson.scheduleId,
        lesson.lessonDate,
        lesson.time,
        lesson.subject,
        lesson.className,
        lesson.room,
        lesson.fee,
      ]
    );
  }

  await q(
    `
    UPDATE attendance
    SET lesson_date=$1::date,
        fee = CASE WHEN status='attended' THEN $2::int ELSE 0 END
    WHERE lesson_id=$3
    `,
    [changes.lessonDate, changes.fee, id]
  );

  return getLesson(q, id);
}

/* Xóa một buổi, kèm các dòng trùng của nó. */
export async function cancelLesson(q, id) {
  await getLesson(q, id);
  await dropDuplicates(q, id);
  await q("UPDATE lessons SET cancelled=true, status='pending' WHERE id=$1", [
    id,
  ]);
  await q("DELETE FROM attendance WHERE lesson_id=$1", [id]);
}

/*
 * Điểm danh một buổi. status = 'pending' nghĩa là bỏ điểm danh.
 * Học phí được chốt theo từng buổi, nên đổi mức phí sau này
 * không làm thay đổi các buổi đã học.
 */
export async function markLesson(q, { lessonId, status, note }) {
  const lesson = await getLesson(q, lessonId);

  if (lesson.cancelled) throw httpError(404, "Buổi học này đã bị xóa.");

  await dropDuplicates(q, lessonId);

  let fee = lesson.fee;

  // Bản cũ đặt phí về 0 khi báo nghỉ: lấy lại mức phí của học sinh.
  if (lesson.status === "absent" && fee === 0 && !lesson.isExtra) {
    const [student] = await q(
      "SELECT fee_per_lesson FROM students WHERE id=$1",
      [lesson.studentId]
    );
    fee = student.fee_per_lesson;
  }

  await q("UPDATE lessons SET status=$1, fee=$2 WHERE id=$3", [
    status,
    fee,
    lessonId,
  ]);

  const [existing] = await q(
    "SELECT id, note FROM attendance WHERE lesson_id=$1 ORDER BY id LIMIT 1",
    [lessonId]
  );

  let attendanceId = null;

  if (status === "pending") {
    await q("DELETE FROM attendance WHERE lesson_id=$1", [lessonId]);
  } else {
    const charged = status === "attended" ? fee : 0;

    const [saved] = existing
      ? await q(
          `
          UPDATE attendance
          SET status=$1, fee=$2, note=$3, lesson_date=$4::date
          WHERE id=$5
          RETURNING id
          `,
          [status, charged, note ?? existing.note, lesson.lessonDate, existing.id]
        )
      : await q(
          `
          INSERT INTO attendance(
            student_id, lesson_id, schedule_id, lesson_date, status, fee, note
          )
          VALUES($1,$2,$3,$4::date,$5,$6,$7)
          RETURNING id
          `,
          [
            lesson.studentId,
            lessonId,
            lesson.scheduleId,
            lesson.lessonDate,
            status,
            charged,
            note ?? "",
          ]
        );

    attendanceId = saved.id;
  }

  const attendance = attendanceId
    ? (
        await q(
          `SELECT ${attendanceSelect} ${attendanceFrom} WHERE a.id=$1`,
          [attendanceId]
        )
      )[0]
    : null;

  return { lesson: await getLesson(q, lessonId), attendance };
}

export async function listAttendance(q, { from, to, studentId }) {
  return q(
    `
    SELECT ${attendanceSelect}
    ${attendanceFrom}
    WHERE ($1::date IS NULL OR a.lesson_date >= $1::date)
      AND ($2::date IS NULL OR a.lesson_date <= $2::date)
      AND ($3::int IS NULL OR a.student_id = $3::int)
      AND (l.id IS NULL OR ${isMainLesson})
    ORDER BY a.lesson_date DESC, a.id DESC
    `,
    [from, to, studentId]
  );
}
