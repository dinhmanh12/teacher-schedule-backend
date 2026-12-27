/*
 * Kết nối cơ sở dữ liệu.
 *
 * - Có DATABASE_URL  -> dùng PostgreSQL (Render, Supabase, máy chủ riêng...).
 * - Không có         -> dùng PGlite: PostgreSQL nhúng, lưu ngay trong
 *                       backend/data/pgdata, không cần cài đặt gì thêm.
 *                       Chỉ dành cho chạy trên máy cá nhân.
 */
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";
import "dotenv/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export const DATA_DIR = process.env.DATA_DIR || path.join(here, "data");

/*
 * Máy chủ từ xa luôn dùng SSL, database trên chính máy này thì không cần.
 * sslmode trong URL được đọc ở đây rồi bỏ đi, vì thư viện pg sẽ ưu tiên nó
 * hơn tùy chọn ssl và từ chối chứng chỉ tự ký của nhiều nhà cung cấp.
 */
function connectionOptions(connectionString) {
  const remote = { connectionString, ssl: { rejectUnauthorized: false } };
  let url;

  try {
    url = new URL(connectionString);
  } catch {
    return remote;
  }

  const sslmode = url.searchParams.get("sslmode") || "";
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

  if (sslmode && sslmode !== "verify-full") url.searchParams.delete("sslmode");

  return {
    connectionString: url.toString(),
    ssl:
      sslmode === "disable" || (isLocal && !sslmode)
        ? false
        : remote.ssl,
  };
}

async function connectPostgres(connectionString) {
  const pool = new pg.Pool({
    ...connectionOptions(connectionString),
    connectionTimeoutMillis: 20000,
  });

  // Kết nối rảnh bị ngắt (Render ngủ, mạng chập chờn) không được làm sập server.
  pool.on("error", (error) => {
    console.error("PostgreSQL idle connection error:", error.message);
  });

  return {
    name: "PostgreSQL",
    q: async (text, params = []) => (await pool.query(text, params)).rows,
    exec: (text) => pool.query(text),
    tx: async (work) => {
      const client = await pool.connect();
      let broken;

      // Database ngắt kết nối giữa chừng (Neon ngủ, bảo trì): không có dòng này
      // thì cả server sập theo thay vì chỉ một yêu cầu bị lỗi.
      const onError = (error) => {
        broken = error;
      };
      client.on("error", onError);

      try {
        await client.query("BEGIN");
        const result = await work(
          async (text, params = []) => (await client.query(text, params)).rows
        );
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(onError);
        throw error;
      } finally {
        client.off("error", onError);
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

async function connectEmbedded() {
  const { PGlite } = await import("@electric-sql/pglite");
  const dir = path.join(DATA_DIR, "pgdata");

  await fs.mkdir(dir, { recursive: true });

  const lite = await PGlite.create(dir);

  return {
    name: "PGlite (cục bộ)",
    q: async (text, params = []) => (await lite.query(text, params)).rows,
    exec: (text) => lite.exec(text),
    tx: (work) =>
      lite.transaction((t) =>
        work(async (text, params = []) => (await t.query(text, params)).rows)
      ),
    close: () => lite.close(),
  };
}

export async function connect() {
  if (process.env.DATABASE_URL) {
    return connectPostgres(process.env.DATABASE_URL);
  }

  // Trên hosting, ổ đĩa thường bị xóa mỗi lần deploy. Thà dừng lại và báo rõ
  // còn hơn lặng lẽ ghi dữ liệu vào nơi sẽ mất.
  if (process.env.RENDER || process.env.NODE_ENV === "production") {
    throw new Error(
      "Thiếu biến môi trường DATABASE_URL. Hãy đặt DATABASE_URL trỏ tới PostgreSQL."
    );
  }

  return connectEmbedded();
}
