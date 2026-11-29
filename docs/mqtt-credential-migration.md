# Chuyển tài khoản MQTT theo từng trạm

Tài khoản MQTT dùng chung vẫn đang hoạt động. Không xóa hoặc thay mật khẩu
chung trước khi từng trạm đã được chuyển và xác nhận; không ghi mật khẩu mới
vào repository công khai. Broker phải có tài khoản riêng và ACL tương ứng cho
từng trạm trước khi đổi cấu hình thiết bị. Chỉ kiểm tra kết nối thành công
không chứng minh ACL đã đúng.

1. Xác định phần mềm broker, phương thức quản trị, topic cần thiết và đường
   khôi phục. Tạo listener TLS với chứng chỉ hợp lệ và cấu hình quyền cho từng
   tài khoản, đồng thời giữ tài khoản cũ hoạt động.
2. Trên máy có `paho-mqtt`, chạy
   `python tools/diagnostics/probe_mqtt_credentials.py <broker> --port <tls-port>`.
   Nhập tài khoản khi được hỏi; mật khẩu được nhập ẩn. Công cụ chỉ tạo một
   kết nối thử có client ID riêng, không đặt will, không publish hay subscribe
   và không thay đổi cấu hình trạm. Kiểm tra ACL riêng theo cách phù hợp với
   broker trước khi dùng tài khoản.
3. Thử trên một trạm thử nghiệm. Xác minh phiên bản agent, đường cập nhật,
   khôi phục và khả năng kết nối bảo mật. Theo dõi MQTT, WebSocket và luồng
   NTRIP sau khi chuyển; chỉ chuyển trạm tiếp theo khi trạm trước ổn định.
4. Thu hồi tài khoản chung chỉ sau khi đã kiểm kê và chuyển tất cả client,
   bao gồm backend, Geotek và ESP32; kiểm tra lại kết nối sau khi thu hồi.

Hiện agent Pi, Geotek và ESP32 vẫn có mặc định dùng chung để tương thích.
ESP32 hiện dùng MQTT không TLS; lệnh cấu hình MQTT đời cũ cũng đi qua MQTT,
không nên dùng để gửi mật khẩu mới. Công cụ trên không nâng cấp transport,
không cấu hình broker, không kiểm tra ACL và không tự chuyển tài khoản. Các
bước đó cần thực hiện và xác nhận trên hạ tầng thực tế trước khi thu hồi cũ.
