# Tiến độ xử lý báo cáo security

Báo cáo gốc [security-scan](../reports/security-scan/report.md) ghi nhận một
phiên bản mã cũ. Bảng dưới chỉ ghi những mục đã đối chiếu trực tiếp; không dùng
số issue Sonar để suy ra toàn bộ báo cáo đã được xử lý. “Đã sửa trong mã” chưa
có nghĩa là bản sửa đã được triển khai và kiểm chứng trên trạm thực tế.

| Mục trong báo cáo | Trạng thái | Kiểm chứng |
| --- | --- | --- |
| [Mật khẩu Rover lộ cho viewer](../reports/security-scan/findings/front-e-004/front-e-004.md) | Đã sửa trong mã: các API danh sách và phản hồi chỉnh sửa không trả mật khẩu cho viewer. | `tests.test_rover_password_visibility`; chỉnh sửa để trống mật khẩu vẫn giữ mật khẩu cũ. |
| [Header NTRIP không giới hạn](../reports/security-scan/findings/geo-009/geo-009.md) | Đã bổ sung giới hạn 16 KiB và thời hạn cho Geotek; Pi agent đã có giới hạn tương ứng. | `test_ntrip_header_limits.py`; giữ dữ liệu RTCM theo sau header hợp lệ. |
| [JSON skyview lỗi sau khi nhận vị trí Base](../reports/security-scan/findings/proto-006/proto-006.md) | Đã sửa trong mã: tiếp tục trả tín hiệu, chỉ dùng góc vệ tinh có sẵn và còn mới. | `tests.test_rtcm_json_skyview`. |
| [Thời gian tương lai làm kẹt trạng thái trạm](../reports/security-scan/findings/proto-008/proto-008.md) | Đã giới hạn thời gian tương lai; số không hữu hạn hoặc quá lớn không còn làm lỗi chuyển đổi hay lưu thứ tự bất thường. | `tests.test_status_reconciler`; trạng thái hợp lệ tiếp theo vẫn được nhận. |
| [Secret Zalo dạng lệnh](../reports/security-scan/findings/zalo-configset-space-password-log-disclosure/zalo-configset-space-password-log-disclosure.md) | Đã bổ sung che các alias mật khẩu và alias có hậu tố số trong log và dữ liệu chẩn đoán. | `tests.test_security_report_regressions`. |
| [Credential trong trạng thái MQTT](../reports/security-scan/findings/geo-013/geo-013.md) | Đã bổ sung loại alias mật khẩu có hậu tố số khỏi trạng thái Pi/Geotek. | `test_protocol_compatibility.py`, `tests.test_security_report_regressions`. |
| [Giới hạn WebSocket khách](../reports/security-scan/findings/main-004/main-004.md) | Đã giới hạn cả kết nối đang chờ chấp nhận và giải phóng chỗ khi tác vụ bị hủy; cần rà tiếp tần suất kết nối và broadcast. | `tests.test_visitor_connection_limits`. |
| [Redis và giới hạn yêu cầu](../reports/security-scan/findings/redis-url-ignored-security-failopen/redis-url-ignored-security-failopen.md) | Đọc `REDIS_URL`, có giới hạn cục bộ khi Redis không khả dụng lúc khởi động; bộ đếm Redis được cập nhật nguyên tử. Fallback cục bộ không đồng bộ giữa các tiến trình. | `tests.test_security_report_regressions`; kiểm tra đồng thời và thời hạn bằng Redis giả lập. |
| [Token thiết bị có thể đoán](../reports/security-scan/findings/auth-predictable-device-token/auth-predictable-device-token.md) | Chưa đóng: đã có cơ chế chuyển từng Pi, nhưng trạm cũ chưa được xác minh và chuyển. | Xem [chuyển token](device-token-rotation.md). |
| [Tài khoản MQTT dùng chung](../reports/security-scan/findings/geo-001/geo-001.md) | Chưa đóng: tài khoản cũ và kết nối đang hoạt động được giữ lại. | Xem [chuyển tài khoản MQTT](mqtt-credential-migration.md). |

Các mục khác trong báo cáo vẫn cần đối chiếu hoặc xác minh riêng trước khi
đánh dấu hoàn tất.
