/* Login Panel Component */
const LoginPanel = ({ dialogRef }) => {
    const [username, setUsername] = React.useState('');
    const [password, setPassword] = React.useState('');
    const [remember, setRemember] = React.useState(false);
    const [error, setError] = React.useState('');
    const [loading, setLoading] = React.useState(false);

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!username.trim() || !password) {
            setError('Vui lòng nhập đầy đủ thông tin!');
            return;
        }
        setLoading(true);
        setError('');
        try {
            const clientMeta = window.ApiClient && typeof window.ApiClient.getClientMeta === 'function'
                ? await window.ApiClient.getClientMeta()
                : { device_id: null, device_name: null, local_ip: null };

            const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: username.trim(),
                    password,
                    remember_me: remember,
                    device_id: clientMeta.device_id,
                    device_name: clientMeta.device_name,
                    local_ip: clientMeta.local_ip
                })
            });
            const data = await res.json();
            if (!res.ok) {
                let msg = data.detail;
                if (Array.isArray(msg)) msg = msg.map(e => `${(e.loc||[]).join('.')}: ${e.msg}`).join('\n');
                else if (typeof msg === 'object') msg = JSON.stringify(msg);
                throw new Error(msg || 'Đăng nhập thất bại');
            }
            if (remember) {
                localStorage.setItem('access_token', data.access_token);
                sessionStorage.removeItem('access_token');
            } else {
                sessionStorage.setItem('access_token', data.access_token);
                localStorage.removeItem('access_token');
            }
            window.location.href = '/';
        } catch (err) {
            setError(err.message);
            setLoading(false);
        }
    };

    return (
        <dialog ref={dialogRef} className="base-login" aria-labelledby="base-login-title"
            onClick={event => {
                if (event.target === event.currentTarget) dialogRef.current.close();
            }}>
            <div className="base-login-content">
                <button type="button" className="base-login-close base-enter" aria-label="Đóng đăng nhập"
                    autoFocus onClick={() => dialogRef.current.close()}>
                    <i className="bi bi-x-lg" aria-hidden="true" />
                </button>
                <header className="base-login-header base-enter" style={{ '--step': 1 }}>
                    <img src="/assets/img/aitogy.png" alt="Aitogy" width="82" height="36" />
                    <h2 id="base-login-title">Đăng nhập</h2>
                </header>
                <form onSubmit={handleSubmit}>
                    {error && <p className="login-error" role="alert">{error}</p>}
                    <label className="base-login-field base-enter" style={{ '--step': 2 }}>
                        Tên đăng nhập
                        <input className="login-input" value={username} autoComplete="username"
                            autoCapitalize="none" spellCheck={false} required
                            onChange={event => setUsername(event.target.value)} />
                    </label>
                    <label className="base-login-field base-enter" style={{ '--step': 3 }}>
                        Mật khẩu
                        <input className="login-input" type="password" value={password}
                            autoComplete="current-password" required
                            onChange={event => setPassword(event.target.value)} />
                    </label>
                    <label className="base-login-remember base-enter" style={{ '--step': 4 }}>
                        <input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />
                        Ghi nhớ đăng nhập
                    </label>
                    <button type="submit" className="base-button base-button-primary base-enter"
                        style={{ '--step': 5 }} disabled={loading}>
                        {loading && <span className="spinner-border spinner-border-sm" aria-hidden="true" />}
                        {loading ? 'Đang đăng nhập…' : 'Đăng nhập'}
                    </button>
                </form>
            </div>
        </dialog>
    );
};

const activeStatuses = new Set(['online', 'sleep', 'streaming', 'starting']);
const toStationSlug = (value) => String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '.')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.|\.$/g, '')
    .toLowerCase();

const HomePageEnterprise = ({ devices = [], networkSummary = null }) => {
    const isLoggedIn = !!(localStorage.getItem('access_token') || sessionStorage.getItem('access_token'));
    const dialog = React.useRef(null);
    const page = React.useRef(null);

    React.useEffect(() => {
        if (!window.IntersectionObserver || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                entry.target.classList.add('base-in-view');
                observer.unobserve(entry.target);
            }
        }, { rootMargin: '0px 0px -32px 0px' });
        page.current.querySelectorAll('[data-base-reveal]').forEach(section => observer.observe(section));
        return () => observer.disconnect();
    }, []);

    const openSystem = () => {
        if (isLoggedIn) window.switchView?.('dashboard');
        else dialog.current?.showModal();
    };
    const openMap = () => window.openPublicMap?.();
    const stationTotal = networkSummary?.total_stations ?? (devices.length || '—');
    const activeTotal = networkSummary?.active_stations ?? (devices.length
        ? devices.filter(device => activeStatuses.has(device.status)).length
        : '—');

    return (
        <div className="base-landing" ref={page}>
            <nav className="landing-navbar" aria-label="Điều hướng chính">
                <div className="base-shell base-nav">
                    <a href="/" className="landing-nav-brand base-enter">
                        <img src="/assets/img/aitogy.png" alt="Aitogy" width="74" height="32" />
                        <span>Base</span>
                    </a>
                    <div className="landing-nav-links base-enter" style={{ '--step': 1 }}>
                        <a href="#base-network">Mạng lưới</a>
                        <a href="/blog">Bài viết</a>
                        <a href="/api/docs">Tài liệu API</a>
                        <a href="/coordinates">Công cụ</a>
                    </div>
                    <div className="landing-nav-actions base-enter" style={{ '--step': 2 }}>
                        <button type="button" className="base-button base-button-outline btn-login-nav" onClick={openSystem}>
                            {isLoggedIn ? 'Bảng điều khiển' : 'Đăng nhập'}
                            <i className="bi bi-arrow-up-right" aria-hidden="true" />
                        </button>
                    </div>
                </div>
            </nav>

            <section className="base-hero base-shell" aria-labelledby="base-hero-title">
                <img className="base-hero-art base-enter" src="/assets/img/base-landing-satellite.webp"
                    alt="" width="1920" height="654" decoding="async" fetchpriority="high" style={{ '--step': 2 }} />
                <div className="base-hero-copy">
                    <p className="base-eyebrow base-enter"><i className="bi bi-broadcast-pin" aria-hidden="true" /> Mạng trạm GNSS Việt Nam</p>
                    <h1 id="base-hero-title">
                        <span className="base-enter" style={{ '--step': 1 }}>Định vị RTK</span>
                        <span className="base-enter" style={{ '--step': 2 }}>chính xác cao</span>
                    </h1>
                    <p className="base-hero-description base-enter" style={{ '--step': 3 }}>
                        Tra cứu trạm tham chiếu GNSS và nhận dữ liệu hiệu chỉnh RTK qua NTRIP cho công việc khảo sát, đo đạc.
                    </p>
                    <div className="base-hero-actions">
                        <button type="button" className="base-button base-button-primary base-enter" onClick={openMap} style={{ '--step': 4 }}>
                            <i className="bi bi-map" aria-hidden="true" />
                            Xem bản đồ trạm
                        </button>
                        <button type="button" className="base-button base-button-ghost base-enter" onClick={openSystem} style={{ '--step': 5 }}>
                            {isLoggedIn ? 'Vào bảng điều khiển' : 'Truy cập hệ thống'}
                            <i className="bi bi-arrow-right" aria-hidden="true" />
                        </button>
                    </div>
                </div>
            </section>

            <section id="base-network" className="base-directory base-shell" aria-labelledby="base-network-title">
                <dl className="base-stats" data-base-reveal>
                    <div><dt>Tổng số trạm</dt><dd>{stationTotal}</dd></div>
                    <div><dt>Đang hoạt động</dt><dd>{activeTotal}</dd></div>
                    <div><dt>Khu vực phủ sóng</dt><dd>{networkSummary?.coverage_areas ?? '—'}</dd></div>
                </dl>
                <header className="base-section-heading" data-base-reveal>
                    <div>
                        <h2 id="base-network-title">Danh mục trạm Base</h2>
                        <p>{devices.length > 0 ? <>{devices.length}{' '}<span>trạm có tọa độ trên toàn Việt Nam</span></>
                            : 'Xem vị trí và trạng thái trạm trên bản đồ.'}</p>
                    </div>
                    <button type="button" className="base-button base-button-outline" onClick={openMap}>
                        Mở bản đồ <i className="bi bi-arrow-up-right" aria-hidden="true" />
                    </button>
                </header>
                {devices.length > 0 && <ul className="base-stations" aria-label="Danh sách trạm Base" data-base-reveal>
                    {devices.map(device => {
                        const name = device.name || device.serial;
                        const active = activeStatuses.has(device.status);
                        return <li key={device.serial || name}>
                            <a href={`/station/${encodeURIComponent(toStationSlug(name))}`}>
                                <span className="base-station-name" data-no-translate>{name}</span>
                                <small className={active ? 'base-station-active' : undefined}>
                                    {active ? 'Đang hoạt động' : 'Ngoại tuyến'}
                                </small>
                            </a>
                        </li>;
                    })}
                </ul>}
            </section>

            <footer className="base-footer base-shell" data-base-reveal>
                <div>
                    <h2>Liên hệ Aitogy</h2>
                    <p>Tư vấn triển khai và hỗ trợ vận hành GNSS/RTK.</p>
                </div>
                <address>
                    <a href="tel:+84912844919"><i className="bi bi-telephone" aria-hidden="true" /> +84 912 844 919</a>
                    <a href="mailto:aitogyaitogy@gmail.com"><i className="bi bi-envelope" aria-hidden="true" /> aitogyaitogy@gmail.com</a>
                </address>
            </footer>

            <LoginPanel dialogRef={dialog} />
        </div>
    );
};

window.HomePageEnterprise = HomePageEnterprise;
