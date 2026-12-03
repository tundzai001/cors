# Bộ nhớ ESP32: hướng dẫn quản trị

Tài liệu này áp dụng cho thiết bị có firmware hỗ trợ mục **Bộ nhớ ESP32** trong
System Monitor. Firmware cũ không có các thao tác bên dưới; hãy cập nhật thiết
bị trước khi dùng.

## Xem trạng thái bộ nhớ

Mở trạm trong dashboard và chọn **Cập nhật** ở mục **Bộ nhớ ESP32** để đọc số
liệu mới từ thiết bị. Dashboard hiển thị RAM trống, mức RAM thấp nhất từ khi
khởi động, khối RAM trống lớn nhất, dung lượng flash và số ô đã dùng/còn trống
trong các vùng NVS.

Các bộ đếm NVS là số ô lưu trữ, không phải dung lượng byte. Dọn NVS không làm
tăng RAM hoặc thu nhỏ phân vùng flash.

## Đọc dữ liệu NVS

Chọn **Kiểm tra NVS** để mở bảng chỉ đọc. Dùng **Trước**, **Sau** hoặc **Kiểm
tra lại** để chuyển trang hay đọc dữ liệu mới. Các trang được đọc riêng; nếu
cấu hình có thể vừa được thay đổi, hãy kiểm tra lại trước khi đối chiếu.

Mật khẩu, token, license và các giá trị nhạy cảm được che. Một số giá trị dài
có thể bị rút gọn; bảng chỉ hiển thị những trường firmware nhận diện được.

## Dọn dữ liệu cũ

Chỉ quản trị viên được thực hiện. Trạm phải trực tuyến, không bị khóa và đang
dùng firmware hỗ trợ quản lý bộ nhớ. Không dọn khi trạm đang chạy quy trình
GNSS hoặc Survey-In.

Dashboard chỉ cho xóa hai nhóm dữ liệu:

- **Wi-Fi cấu hình cũ**: danh sách mạng phụ và mật khẩu AP từ portal cũ. Mạng
  đang dùng được giữ lại.
- **Lịch sử Auto Base**: kết quả Auto Base đã lưu. Cấu hình Base hiện tại và
  kết quả Survey-In được giữ lại.

Xác nhận thao tác trong dashboard rồi chờ thiết bị báo đã cập nhật bộ nhớ.
Nếu không nhận được xác nhận, kiểm tra kết nối và đọc lại trạng thái trước khi
thử lại. Không coi hết thời gian chờ là thao tác đã thành công. Không dùng mục
này như thao tác khôi phục cài đặt gốc; firmware không cung cấp lệnh xóa toàn
bộ NVS ở đây.
