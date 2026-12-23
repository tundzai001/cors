# Trang bảo trì Aitogy Base

Trang chủ đăng ký Service Worker trên HTTPS. Sau lần tải thành công và khi Service Worker đã kích hoạt, trình duyệt giữ bản giới thiệu tĩnh và hình địa hình trong Cache Storage. Lần truy cập sau, nếu máy chủ mất kết nối, trả 5xx hoặc mất hơn 5 giây để phản hồi, trình duyệt dùng bản đã lưu và hiện thông báo bảo trì. Nút **Thử lại** luôn kiểm tra máy chủ trước.

Cache chỉ giữ hai tài nguyên công khai của trang dự phòng. API, đăng nhập, WebSocket và các trang quản trị giữ luồng kết nối riêng. Người dùng truy cập lần đầu hoặc đã xóa dữ liệu trang cần có máy chủ đang chạy để tải bản dự phòng.

## Kiểm tra sau khi triển khai

Triển khai backend cùng thư mục frontend như bình thường. Service Worker không yêu cầu thay đổi cấu hình Nginx. Mở trang chủ qua HTTPS và đợi trang tải xong. Trong DevTools, kiểm tra Service Worker đã kích hoạt và cache `aitogy-base-offline-v1` có hai tài nguyên. Chuyển mạng sang Offline rồi tải lại trang chủ để xem thông báo. Bật mạng lại và bấm **Thử lại** để xác nhận trang chủ trở lại.

Khi sửa trang dự phòng hoặc hình minh họa, tăng phiên bản cache trong `base-offline-worker.js` để trình duyệt tải lại hai tài nguyên.
