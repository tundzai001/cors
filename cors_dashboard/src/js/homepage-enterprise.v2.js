function finishBaseEntrance(event) {
    for (let element = event.target; element !== event.currentTarget && element; element = element.parentElement) {
        for (const animation of element.getAnimations?.() ?? []) {
            if (animation.animationName === 'base-slide-in') animation.finish();
        }
    }
}

const welcomeArtwork = {
    vi: '/assets/img/base-welcome-vi.svg',
    en: '/assets/img/base-welcome-en.svg',
};

function BaseWelcome({ artworkReady }) {
    return (
        <h1 className="base-welcome-title" id="base-login-title">
            <span className={artworkReady ? 'visually-hidden' : undefined}>Chào mừng trở lại.</span>
            {artworkReady && <span className="base-welcome" aria-hidden="true" style={{
                '--welcome-vi': `url(${welcomeArtwork.vi})`,
                '--welcome-en': `url(${welcomeArtwork.en})`,
            }} />}
        </h1>
    );
}

/* Login Page Component */
const BaseLogin = () => {
    const [username, setUsername] = React.useState('');
    const [password, setPassword] = React.useState('');
    const [showPassword, setShowPassword] = React.useState(false);
    const [remember, setRemember] = React.useState(false);
    const [error, setError] = React.useState('');
    const [loading, setLoading] = React.useState(false);
    const [scene, setScene] = React.useState(null);
    const page = React.useRef(null);

    React.useEffect(() => {
        const backdrop = page.current.querySelector('.base-login-backdrop');
        const map = page.current.querySelector('.base-login-outline');
        const brand = page.current.querySelector('.landing-nav-brand img');
        const welcome = new Image();
        welcome.src = welcomeArtwork[document.documentElement.lang.startsWith('en') ? 'en' : 'vi'];
        const decoded = new Set();
        const images = [backdrop, map, brand, welcome].map(image => image.decode().then(() => decoded.add(image)));

        let finished = false;
        const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            setScene({ backdrop: decoded.has(backdrop), map: decoded.has(map), welcome: decoded.has(welcome) });
        };
        const timeout = setTimeout(finish, 18000);
        Promise.allSettled([...images, document.fonts.ready]).then(finish);

        return () => {
            finished = true;
            clearTimeout(timeout);
        };
    }, []);

    React.useEffect(() => {
        if (scene) window.hideAppPreloader?.();
    }, [scene]);

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (loading) return;
        if (!username.trim() || !password) {
            setError('Vui lòng nhập đầy đủ thông tin!');
            return;
        }
        setLoading(true);
        setError('');
        try {
            const api = window.ApiClient;
            const clientMeta = await api.getClientMeta();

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
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.access_token) {
                setError(typeof data.detail === 'string' && data.detail || 'Đăng nhập thất bại');
                setLoading(false);
                return;
            }
            api.setToken(data.access_token, remember);
            window.location.assign('/');
        } catch {
            setError('Không thể kết nối để đăng nhập. Vui lòng thử lại.');
            setLoading(false);
        }
    };

    return (
        <div className="base-landing base-auth-page" ref={page} aria-busy={!scene}>
            <img className={scene?.backdrop ? 'base-login-backdrop is-ready' : 'base-login-backdrop'}
                src="/assets/img/base-landing-satellite.webp"
                alt="" width="1920" height="654" fetchPriority="high" />
            <nav className="landing-navbar" aria-label="Điều hướng chính">
                <div className="base-shell base-nav">
                    <a className="landing-nav-brand" href="/">
                        <img src="/assets/img/aitogy.png" alt="Aitogy" width="74" height="32" />
                        <span>Base</span>
                    </a>
                    <div className="landing-nav-actions">
                        <a className="base-button base-button-outline base-login-home" href="/">
                            <i className="bi bi-arrow-left" aria-hidden="true" />
                            <span>Về trang chủ</span>
                        </a>
                    </div>
                </div>
            </nav>
            <div className="base-login base-shell">
                <figure className="base-login-visual">
                    <img className={scene?.map ? 'base-login-outline is-ready' : 'base-login-outline'}
                        src="/assets/img/vietnam-map.svg"
                        alt="Bản đồ Việt Nam" width="634" height="875" decoding="async" />
                    <figcaption className="base-eyebrow base-login-reveal">
                        Mạng lưới trạm Base Aitogy
                    </figcaption>
                </figure>
                <section className="base-login-content" aria-labelledby="base-login-title">
                    <header className="base-login-header">
                        <BaseWelcome artworkReady={scene?.welcome} />
                        <p className="base-login-reveal">Dùng tài khoản của bạn để vào bảng điều khiển.</p>
                    </header>
                    <form onSubmit={handleSubmit} method="post" action="/api/auth/login">
                        <div className="base-login-field base-login-reveal" style={{ '--step': 1 }}>
                            <label htmlFor="base-username">Tên đăng nhập</label>
                            <div className="base-login-control">
                                <i className="base-login-field-icon bi bi-person" aria-hidden="true" />
                                <input id="base-username" className="login-input" name="username" value={username} autoComplete="username"
                                    autoCapitalize="none" spellCheck={false} required
                                    onChange={event => setUsername(event.target.value)} />
                            </div>
                        </div>
                        <div className="base-login-field base-login-reveal" style={{ '--step': 2 }}>
                            <label htmlFor="base-password">Mật khẩu</label>
                            <div className="base-login-control base-login-password">
                                <i className="base-login-field-icon bi bi-lock" aria-hidden="true" />
                                <input id="base-password" className="login-input" name="password"
                                    type={showPassword ? 'text' : 'password'} value={password}
                                    autoComplete="current-password" autoCapitalize="none" spellCheck={false} required
                                    onChange={event => setPassword(event.target.value)} />
                                <button type="button" className="base-password-toggle" aria-controls="base-password"
                                    aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                                    onClick={() => setShowPassword(value => !value)}>
                                    <i className={showPassword ? 'bi bi-eye-slash' : 'bi bi-eye'} aria-hidden="true" />
                                </button>
                            </div>
                        </div>
                        <label className="base-login-remember base-login-reveal" style={{ '--step': 3 }}>
                            <input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />
                            Ghi nhớ đăng nhập
                        </label>
                        {error && <p className="login-error" role="alert">{error}</p>}
                        <button type="submit" className="base-button base-button-primary base-login-submit base-login-reveal"
                            style={{ '--step': 4 }} disabled={loading} aria-busy={loading}>
                            <span>{loading ? 'Đang đăng nhập…' : 'Đăng nhập'}</span>
                            {loading
                                ? <span className="spinner-border spinner-border-sm" aria-hidden="true" />
                                : <i className="bi bi-arrow-right" aria-hidden="true" />}
                        </button>
                    </form>
                </section>
            </div>
        </div>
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

    const systemHref = isLoggedIn ? '/' : '/login';
    const openSystem = event => {
        if (!isLoggedIn || !window.switchView || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        window.switchView('dashboard');
    };
    const openMap = event => window.openPublicMap?.(event.currentTarget);
    const fixedStations = devices.filter(device => !(device.is_mobile ?? /^(?:esp_|monitor_7)/i.test(String(device.serial || '').trim())));
    const stationTotal = networkSummary?.total_stations ?? (devices.length || '—');
    const activeTotal = networkSummary?.active_stations ?? (devices.length
        ? devices.filter(device => activeStatuses.has(device.status)).length
        : '—');

    return (
        <div className="base-landing" ref={page} onFocusCapture={finishBaseEntrance}>
            <nav className="landing-navbar" aria-label="Điều hướng chính">
                <div className="base-shell base-nav">
                    <a href="/" className="landing-nav-brand base-enter">
                        <img src="/assets/img/aitogy.png" alt="Aitogy" width="74" height="32" />
                        <span>Base</span>
                    </a>
                    <div className="landing-nav-links">
                        <a href="#base-network" className="base-enter" style={{ '--step': 1 }}>Mạng lưới</a>
                        <a href="/blog" className="base-enter" style={{ '--step': 2 }}>Bài viết</a>
                        <a href="/api/docs" className="base-enter" style={{ '--step': 3 }}>Tài liệu API</a>
                        <a href="/coordinates" className="base-enter" style={{ '--step': 4 }}>Công cụ</a>
                    </div>
                    <div className="landing-nav-actions base-enter" style={{ '--step': 2 }}>
                        <a href={systemHref} className="base-button base-button-outline btn-login-nav" onClick={openSystem}>
                            {isLoggedIn ? 'Bảng điều khiển' : 'Đăng nhập'}
                            <i className="bi bi-arrow-up-right" aria-hidden="true" />
                        </a>
                    </div>
                </div>
            </nav>

            <section className="base-hero" aria-labelledby="base-hero-title">
                <img className="base-hero-backdrop" src="/assets/img/base-landing-satellite.webp"
                    alt="" width="1920" height="654" decoding="async" fetchPriority="high" />
                <div className="base-shell base-hero-layout">
                    <div className="base-hero-copy">
                        <p className="base-eyebrow base-enter"><i className="bi bi-broadcast-pin" aria-hidden="true" /> Mạng lưới trạm Base Aitogy</p>
                        <h1 id="base-hero-title">
                            <span className="base-enter" style={{ '--step': 1 }} data-i18n-en="Precise RTK">Định vị RTK</span>
                            <span className="base-enter" style={{ '--step': 2 }} data-i18n-en="positioning">chính xác cao</span>
                        </h1>
                        <p className="base-hero-description base-enter" style={{ '--step': 3 }}>
                            Tra cứu trạm Base Aitogy và nhận dữ liệu hiệu chỉnh RTK qua NTRIP cho khảo sát, đo đạc.
                        </p>
                        <div className="base-hero-actions">
                            <button type="button" className="base-button base-button-primary base-enter" onClick={openMap} style={{ '--step': 4 }}>
                                <i className="bi bi-map" aria-hidden="true" />
                                Xem bản đồ trạm
                            </button>
                            <a href={systemHref} className="base-button base-button-ghost base-enter" onClick={openSystem} style={{ '--step': 5 }}>
                                {isLoggedIn ? 'Vào bảng điều khiển' : 'Đăng nhập'}
                                <i className="bi bi-arrow-right" aria-hidden="true" />
                            </a>
                        </div>
                    </div>
                    <div className="base-hero-map base-enter" style={{ '--step': 2 }}>
                        <img className="base-hero-outline base-enter" src="/assets/img/vietnam-map.svg"
                            alt="" width="634" height="875" decoding="async" style={{ '--step': 4 }} />
                    </div>
                </div>
            </section>

            <section id="base-network" className="base-directory base-shell" aria-labelledby="base-network-title">
                <dl className="base-stats" data-base-reveal>
                    <div><dt>Tổng số trạm</dt><dd>{stationTotal}</dd></div>
                    <div><dt>Đang hoạt động</dt><dd>{activeTotal}</dd></div>
                </dl>
                <header className="base-section-heading" data-base-reveal>
                    <div>
                        <h2 id="base-network-title">Danh mục trạm Base</h2>
                        <p>{fixedStations.length > 0 ? <>{fixedStations.length}{' '}<span>trạm cố định có tọa độ</span></>
                            : 'Tra cứu các trạm Base cố định của Aitogy.'}</p>
                    </div>
                    <button type="button" className="base-button base-button-outline" onClick={openMap}>
                        Mở bản đồ <i className="bi bi-arrow-up-right" aria-hidden="true" />
                    </button>
                </header>
                {fixedStations.length > 0 && <ul className="base-stations" aria-label="Danh sách trạm Base cố định">
                    {fixedStations.map(device => {
                        const name = device.name || device.serial;
                        const active = activeStatuses.has(device.status);
                        return <li key={device.serial || name}>
                            <a href={`/station/${encodeURIComponent(toStationSlug(name) || device.serial)}`}>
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

        </div>
    );
};

window.HomePageEnterprise = HomePageEnterprise;

window.BaseLogin = BaseLogin;
