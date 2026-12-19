(() => {
    'use strict';
    document.body.classList.add('coordinates-page');
    const rootElement = document.getElementById('coordinate-root');
    if (!rootElement || !window.React || !window.ReactDOM) return;

    function CoordinateToolShell() {
        return (
            <>
                <main className="coordinate-tool">
                    <header className="tool-heading">
                        <div>
                            <p className="tool-breadcrumb">Công cụ / Chuyển đổi tọa độ</p>
                            <h1>Chuyển đổi tọa độ</h1>
                            <p className="tool-subtitle">Chọn hệ nguồn, hệ đích và nhập từng giá trị. Độ cao được chuyển khi có dữ liệu.</p>
                        </div>
                    </header>

                    <form id="converter" aria-busy="true">
                        <div className="tool-toolbar">
                            <div>
                                <label htmlFor="edition">Tra cứu tỉnh thành</label>
                                <select id="edition" defaultValue="63" disabled>
                                    <option value="63">63 tỉnh thành trước sáp nhập</option>
                                    <option value="34">34 tỉnh thành hiện tại</option>
                                </select>
                            </div>
                            <button type="button" id="swap" disabled>
                                <i className="bi bi-arrow-left-right" aria-hidden="true" />{' '}
                                Đảo chiều
                            </button>
                        </div>

                        <div className="tool-systems" id="system-panels" />

                        <section className="tool-card tool-input" aria-labelledby="input-title">
                            <div className="tool-section-head">
                                <h2 id="input-title">Tọa độ đầu vào</h2>
                                <button type="button" id="example" disabled>Dùng ví dụ</button>
                            </div>

                            <div className="tool-toolbar" id="angle-input" hidden>
                                <div>
                                    <label htmlFor="angle-format">Định dạng kinh độ / vĩ độ đầu vào</label>
                                    <select id="angle-format" aria-describedby="angle-help" defaultValue="dd" disabled>
                                        <option value="dd">Độ thập phân (DD.dddd°)</option>
                                        <option value="dms">Độ – phút – giây (DMS)</option>
                                        <option value="packed_dms">DMS gộp (ddmmss.s)</option>
                                    </select>
                                </div>
                                <button type="button" id="dms-to-decimal" disabled>DMS → độ thập phân</button>
                            </div>

                            <p className="tool-hint" id="angle-help" hidden />
                            <div id="point-rows" />

                            <button type="button" id="add-point" className="tool-add" disabled>
                                <i className="bi bi-plus-lg" aria-hidden="true" />{' '}
                                Thêm điểm
                            </button>

                            <details id="height-options" className="tool-details">
                                <summary>Tùy chọn hệ độ cao</summary>
                                <p className="tool-hint">Mặc định dùng h ellipsoid như dữ liệu GNSS. Nếu nhập cao độ H, cần cung cấp độ lệch geoid N tại điểm đo theo quan hệ h = H + N.</p>
                                <div className="tool-two-columns" id="height-fields" />
                                <p className="tool-hint">N do bạn cung cấp, áp dụng cho các điểm trong lần chuyển này. Chưa tự tra mô hình geoid hay hệ độ cao Hòn Dấu.</p>
                            </details>

                            <p className="tool-hint" id="height-help">Bỏ trống độ cao nếu chỉ đổi tọa độ ngang. Đơn vị độ cao là mét.</p>

                            <div className="tool-actions">
                                <button id="convert" className="tool-primary" type="submit" disabled>Chuyển đổi</button>
                                <p id="status" aria-live="polite">Đang tải danh mục…</p>
                                <button id="retry" type="button" hidden>Thử lại</button>
                            </div>
                        </section>
                    </form>

                    <section className="tool-card tool-result" id="result" hidden aria-labelledby="result-title">
                        <div className="tool-section-head">
                            <h2 id="result-title">Kết quả</h2>
                            <div className="tool-result-actions">
                                <div id="copy-point-field" hidden>
                                    <label htmlFor="copy-point" className="visually-hidden">Điểm để sao chép cho GNSS</label>
                                    <select id="copy-point" />
                                </div>
                                <button type="button" id="copy">Sao chép cho GNSS</button>
                                <button type="button" id="download">Tải CSV</button>
                            </div>
                        </div>
                        <p id="result-summary" className="tool-hint" />
                        <p className="tool-hint">Sao chép cho GNSS sẽ chuẩn hóa điểm về WGS 84 và độ cao h để dán thẳng vào form cấu hình trạm.</p>
                        <div className="tool-table-wrap">
                            <table>
                                <thead>
                                    <tr>
                                        <th scope="col">Điểm</th>
                                        <th scope="col" id="first-heading" />
                                        <th scope="col" id="second-heading" />
                                        <th scope="col" id="third-heading" />
                                    </tr>
                                </thead>
                                <tbody id="result-body" />
                            </table>
                        </div>
                        <p className="tool-hint" id="accuracy" />
                    </section>

                    <details className="tool-details tool-notes">
                        <summary>Quy ước và nguồn thông số</summary>
                        <p>WGS 84 và VN-2000 là hai hệ quy chiếu. Có thể biểu diễn bằng kinh độ/vĩ độ, tọa độ phẳng Bắc/Đông hoặc XYZ địa tâm. X/Y phẳng tương ứng Bắc/Đông; XYZ địa tâm là ba tọa độ không gian.</p>
                        <p>Danh mục 34 tỉnh vẫn giữ từng vùng đo cũ. Chọn kinh tuyến theo hồ sơ; không tự gán một kinh tuyến chung cho tỉnh sau sáp nhập.</p>
                        <p>
                            Kinh tuyến địa chính 63 tỉnh cũ và múi 3°: Phụ lục 01, Điều 3 của{' '}
                            <a href="https://files.thuvienphapluat.vn/uploads/DOC2HTM/VB_637676.htm" target="_blank" rel="noopener">Thông tư 26/2024/TT-BTNMT</a>.
                            {' '}Phép đổi datum lấy từ EPSG/PROJ. Độ cao h được đổi qua XYZ địa tâm và Helmert 7 tham số; không đồng nghĩa với cao độ H quốc gia.
                        </p>
                    </details>
                </main>
                <div id="toast-container" className="toast-container position-fixed top-0 end-0 p-3" style={{ zIndex: 1100 }} />
            </>
        );
    }

    const root = ReactDOM.createRoot(rootElement);
    if (typeof ReactDOM.flushSync === 'function') {
        ReactDOM.flushSync(() => root.render(<CoordinateToolShell />));
    } else {
        root.render(<CoordinateToolShell />);
    }
})();
