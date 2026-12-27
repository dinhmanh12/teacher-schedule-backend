# Teacher Schedule Backend

Express + PostgreSQL. Cấu hình, deploy và cách kiểm tra: xem README ở thư mục gốc của dự án.

- `server.js`: các đường dẫn API
- `lessons.js`: quy tắc lịch cố định, buổi học, điểm danh
- `schema.js`: tạo và nâng cấp bảng
- `keep-awake.js`: giữ máy chủ Render miễn phí không ngủ từ 6h đến 23h
- `db.js`: kết nối PostgreSQL, hoặc PGlite khi chạy trên máy cá nhân

Không đưa `.env` hay mật khẩu database lên GitHub.
