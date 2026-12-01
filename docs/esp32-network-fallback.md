# Dự phòng SIM và Wi-Fi trên ESP32

Nếu lựa chọn đã lưu là 4G, firmware thử SIM trước. Khi khởi động, mỗi lượt kết nối GSM chỉ thử một lần trước khi chuyển sang thử Wi-Fi đã lưu nếu không đăng ký được GPRS.

GPRS đã kết nối không chứng minh truy cập được dịch vụ. Khi cả MQTT và NTRIP không kết nối được liên tục ít nhất 30 giây, firmware thử Wi-Fi. Kiểm tra này chạy trước/sau lượt kết nối MQTT trong chính task MQTT, cùng với vòng quản lý mạng, để không bị bỏ lỡ do các lượt reconnect đang giữ mutex modem. Thời gian timeout của các lệnh modem có thể làm việc chuyển mạng muộn hơn mốc 30 giây.

Wi-Fi phải kết nối thành công và bắt tay MQTT với broker đã cấu hình trước khi được chọn. TCP Wi-Fi chờ tối đa 3 giây; bắt tay MQTT chờ tối đa 3 giây. Nếu Wi-Fi chưa dùng được, giữ SIM và thử lại có khoảng nghỉ. Không dùng socket probe SIM mux 4 hay IP Internet công cộng để quyết định fallback. Thiết bị không khởi động lại chỉ vì mất GPRS hoặc caster từ chối mountpoint.

Khi chuyển, đóng socket MQTT/NTRIP trên SIM trước khi đổi transport, cấu hình lại MQTT/NTRIP và WebSocket trên Wi-Fi. Dùng chung mutex của modem để tránh lẫn phản hồi AT.

Fallback không sửa `CONNECTION_TYPE` trong NVS. Thiết bị tiếp tục dùng Wi-Fi dự phòng khi Wi-Fi ổn định; lần khởi động sau lại đọc lựa chọn SIM đã lưu. Chỉ Wi-Fi được chọn qua fallback mới được tự chuyển về SIM; Wi-Fi chọn thủ công không bị đổi. Khi SIM đã đăng ký mạng, mỗi 60 giây firmware thử bắt tay MQTT qua socket SIM riêng (TCP tối đa 5 giây, MQTT tối đa 3 giây). Hai lần thành công liên tiếp sẽ chuyển về SIM. Khi Wi-Fi mất kết nối, khoảng thử giảm còn 15 giây và chỉ cần một lần thành công. Probe không có LWT, không publish/subscribe và không sửa status trạm. Modem vẫn được cấp điện để theo dõi khả năng khôi phục SIM; đèn modem có thể tiếp tục nháy khi đang truyền dữ liệu qua Wi-Fi. Các lệnh AT/GPRS vẫn có thể làm chu kỳ thử kéo dài hơn dự kiến.

Gói MQTT status lớn được chia thành các lần ghi modem tối đa 1024 byte nhưng vẫn giữ nguyên một gói MQTT. Nếu modem ghi thiếu, firmware đóng TCP để kết nối lại thay vì chèn gói mới vào giữa gói cũ.

Lỗi `ERROR - Mountpoint already in using` vẫn được caster trả khi nguồn đang được đánh dấu sử dụng. Firmware không bỏ qua xác thực hoặc tự ngắt nguồn khác để chiếm mountpoint.

Khi áp dụng danh sách Wi-Fi mới trên transport Wi-Fi, đóng MQTT/NTRIP trước khi `setupWiFi()` ngắt STA. Đóng sau khi đổi mạng có thể khiến caster còn giữ phiên nguồn cũ. Khi đang dùng SIM, giữ socket SIM đến khi Wi-Fi vượt qua kiểm tra broker. Khi Wi-Fi đã rớt, đóng socket cũ trước khi thử kết nối lại; không bảo đảm caster nhận được TCP FIN nếu đường truyền đã mất.

Khi triển khai, xác nhận broker đã cấu hình có thể bắt tay qua Wi-Fi và kiểm tra trạng thái kết nối trên dashboard. Lỗi `Mountpoint already in using` là caster đang giữ mountpoint, không phải lý do để tắt xác thực hoặc chiếm phiên khác.
