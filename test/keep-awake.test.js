import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { isUsingHours, keepAwake } from "../keep-awake.js";

test("chỉ giữ máy chủ thức từ 6h đến 23h giờ Việt Nam", () => {
  const at = (time) => isUsingHours(new Date(`2026-12-27T${time}:00+07:00`));
  assert.deepEqual(
    ["05:59", "06:00", "22:59", "23:00", "00:00"].map(at),
    [false, true, true, false, false]
  );
});

test("tự gọi địa chỉ công khai mỗi 10 phút, ban đêm thì thôi", async (t) => {
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url);
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const wait = () => new Promise((resolve) => setImmediate(resolve));
  const settle = async () => {
    for (let i = 0; i < 200 && !paths.length; i++) await wait();
  };

  t.mock.timers.enable({
    apis: ["setInterval", "Date"],
    now: new Date("2026-12-27T22:45:00+07:00"),
  });
  const timer = keepAwake(`http://localhost:${server.address().port}`);

  t.mock.timers.tick(10 * 60 * 1000);
  await settle();
  assert.deepEqual(paths, ["/api/auth"]);

  t.mock.timers.tick(10 * 60 * 1000);
  await settle();
  assert.equal(paths.length, 1);

  clearInterval(timer);
  server.close();
  server.closeAllConnections();
});

test("không chạy trên Render thì không làm gì", () => {
  assert.equal(keepAwake(undefined), null);
});
