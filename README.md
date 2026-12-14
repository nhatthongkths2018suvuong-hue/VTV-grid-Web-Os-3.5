# VTV Grid cho LG webOS 3.5

Lưới kênh 5 cột (ô neon màu ngẫu nhiên như bản Tizen), danh sách kênh lấy từ file .txt trên Google Drive,
dịch vụ Node chạy nền gọi API, có nút đổi trình phát và đổi chất lượng.

## Cấu trúc
- `app/` : giao diện (index.html, app.js, style.css, config.js, channels.js, icon...). **Chỉ dùng ES5** (Chromium 38).
- `svc/` : dịch vụ JS chạy nền (service.js, Node 0.12 -> cũng chỉ ES5), kèm cacerts.pem.
- `build_ipk.py` : đóng gói ipk. Số phiên bản lấy từ `app/appinfo.json`.

## Build online
Đẩy lên GitHub -> tab **Actions** -> chạy "Build ipk" -> tải artifact `vtvgrid-ipk` (giải nén ra file .ipk).
Mỗi lần sửa nhớ tăng `version` trong `app/appinfo.json`.

## Build trên máy
`python3 build_ipk.py` -> file nằm trong `out/`.

## Cài lên TV (đã bật Developer Mode / root)
Chép .ipk vào /tmp của TV rồi chạy:

    luna-send-pub -i -f luna://com.webos.appInstallService/dev/install '{"id":"com.ares.defaultName","ipkUrl":"/tmp/TEN_FILE.ipk","subscribe":true}'

## Sửa nhanh
- Link Drive / API: `app/config.js` (hoặc sửa trực tiếp trên TV trong /media/developer/apps/usr/palm/applications/com.vtvgrid.tv/config.js).
- Danh sách mặc định (khi chưa tải được từ Drive): `app/channels.js`.
- Màu ô, kích thước: `app/style.css` và hàm `pickHues` trong `app/app.js`.
