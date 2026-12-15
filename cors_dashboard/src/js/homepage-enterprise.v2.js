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
    const journey = React.useRef(null);

    React.useEffect(() => {
        if (!window.IntersectionObserver || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const landing = page.current;
        const revealAt = .23;
        const hideAt = .11;
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const classes = entry.target.classList;
                const threshold = classes.contains('base-in-view') ? hideAt : revealAt;
                const visible = entry.isIntersecting && entry.intersectionRatio >= threshold;
                if (!visible) {
                    classes.toggle('base-reveal-above', entry.boundingClientRect.top < (entry.rootBounds?.top ?? 0));
                }
                classes.toggle('base-in-view', visible);
            }
        }, { rootMargin: '-72px 0px -38px 0px', threshold: [hideAt, revealAt] });
        landing.classList.add('base-reveal-enabled');
        landing.querySelectorAll('[data-base-reveal]').forEach(section => observer.observe(section));
        return () => {
            observer.disconnect();
            landing.classList.remove('base-reveal-enabled');
        };
    }, []);

    React.useEffect(() => {
        const story = journey.current;
        const stage = story.querySelector('.base-journey-stage');
        const scenes = Array.from(stage.children);
        const images = scenes.map(scene => scene.querySelector('img'));
        const chapters = Array.from(story.querySelectorAll('[data-base-chapter]'));
        const motion = window.matchMedia('(min-height: 640px) and (prefers-reduced-motion: no-preference)');
        let frame = 0;

        const draw = () => {
            frame = 0;
            const bounds = story.getBoundingClientRect();
            if (bounds.top >= window.innerHeight || bounds.bottom <= 0) return;
            const viewport = stage.getBoundingClientRect();
            if (!viewport.height) return;

            const enter = chapters.map((chapter, index) => {
                if (index === 0) return 1;
                if (!images[index].complete) return 0;
                const distance = viewport.top + viewport.height * .7 - chapter.getBoundingClientRect().top;
                return Math.min(1, Math.max(0, distance / (viewport.height * .52)));
            });
            scenes.forEach((scene, index) => {
                const next = enter[index + 1] ?? 0;
                const opacity = (next >= 1 ? 0 : enter[index]).toFixed(3);
                const scale = (1 + (index > 0 ? enter[index] * .08 : 0) + next * .26).toFixed(3);
                if (scene.style.getPropertyValue('--scene-opacity') !== opacity) {
                    scene.style.setProperty('--scene-opacity', opacity);
                }
                if (scene.style.getPropertyValue('--scene-scale') !== scale) {
                    scene.style.setProperty('--scene-scale', scale);
                }
            });
        };
        const schedule = () => {
            if (motion.matches && !frame) frame = window.requestAnimationFrame(draw);
        };
        const syncMotion = () => {
            story.classList.toggle('base-journey-scrubbed', motion.matches);
            if (motion.matches) schedule();
            else if (frame) {
                window.cancelAnimationFrame(frame);
                frame = 0;
            }
        };

        images.forEach(img => {
            img.addEventListener('load', schedule);
            img.addEventListener('error', schedule);
        });
        window.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule);
        motion.addEventListener('change', syncMotion);
        syncMotion();

        return () => {
            images.forEach(img => {
                img.removeEventListener('load', schedule);
                img.removeEventListener('error', schedule);
            });
            window.removeEventListener('scroll', schedule);
            window.removeEventListener('resize', schedule);
            motion.removeEventListener('change', syncMotion);
            window.cancelAnimationFrame(frame);
        };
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
        <div className="base-landing base-home" ref={page} onFocusCapture={finishBaseEntrance}>
            <nav className="landing-navbar" aria-label="Điều hướng chính">
                <div className="base-shell base-nav">
                    <a href="/" className="landing-nav-brand base-enter">
                        <img src="/assets/img/aitogy.png" alt="Aitogy" width="74" height="32" />
                        <span>Base</span>
                    </a>
                    <div className="landing-nav-links">
                        <a href="#base-applications" className="base-enter" style={{ '--step': 1 }} data-i18n-en="Applications">Ứng dụng</a>
                        <a href="#base-network" className="base-enter" style={{ '--step': 2 }}>Mạng lưới</a>
                        <a href="/blog" className="base-enter" style={{ '--step': 3 }}>Bài viết</a>
                        <a href="/api/docs" className="base-enter" style={{ '--step': 4 }} aria-label="Tài liệu API">API</a>
                        <a href="/coordinates" className="base-enter" style={{ '--step': 5 }}>Công cụ</a>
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
                    <div data-base-reveal>
                        <div className="base-hero-copy">
                            <p className="base-eyebrow base-enter">Mạng lưới trạm Base Aitogy</p>
                            <h1 id="base-hero-title">
                                <span className="base-enter" style={{ '--step': 1 }} data-i18n-en="Precise RTK">Định vị RTK</span>
                                <span className="base-enter" style={{ '--step': 2 }} data-i18n-en="positioning">chính xác cao</span>
                            </h1>
                            <p className="base-hero-description base-enter" style={{ '--step': 3 }}
                                data-i18n-en="Find a reference station and connect your rover to Aitogy’s RTK corrections via NTRIP.">
                                Tra cứu trạm tham chiếu và kết nối rover với nguồn hiệu chỉnh RTK của Aitogy qua NTRIP.
                            </p>
                            <div className="base-hero-actions">
                                <button type="button" className="base-button base-button-primary base-enter" onClick={openMap} style={{ '--step': 4 }}>
                                    <i className="bi bi-map" aria-hidden="true" />
                                    Xem bản đồ trạm
                                </button>
                                <a href="#base-journey" className="base-button base-button-ghost base-enter" style={{ '--step': 5 }}>
                                    <span data-i18n-en="Follow the signal">Theo dấu tín hiệu</span>
                                    <i className="bi bi-arrow-down" aria-hidden="true" />
                                </a>
                            </div>
                        </div>
                    </div>
                </div>
            </section>

            <div id="base-journey" className="base-journey" ref={journey}>
                <div className="base-journey-stage">
                    <div className="base-journey-scene base-journey-orbit">
                        <img className="base-journey-photo" src="/assets/img/base-earth-orbit.webp"
                            width="1599" height="900" alt="" loading="lazy" decoding="async" />
                    </div>
                    <div className="base-journey-scene base-journey-network">
                        <img className="base-network-outline" src="/assets/img/vietnam-map.svg"
                            width="634" height="875" alt="Bản đồ Việt Nam" loading="lazy" decoding="async" />
                    </div>
                    <div className="base-journey-scene base-journey-rover">
                        <img className="base-journey-photo" src="/assets/img/base-rover-field.webp"
                            width="1599" height="900" alt="" loading="lazy" decoding="async" />
                    </div>
                </div>
                <div className="base-journey-script">
                    <section className="base-shell base-journey-chapter base-orbit-chapter" data-base-chapter aria-labelledby="base-orbit-title">
                        <div className="base-journey-copy">
                            <p className="base-eyebrow" data-i18n-en="GNSS signals">Tín hiệu GNSS</p>
                            <h2 className="base-story-title" id="base-orbit-title" data-i18n-en="It starts in orbit.">Bắt đầu từ quỹ đạo.</h2>
                            <p data-i18n-en="Satellites transmit timing and orbital data. GNSS receivers use those signals to estimate where they are on Earth.">
                                Vệ tinh phát dữ liệu thời gian và quỹ đạo. Máy thu GNSS dùng những tín hiệu đó để tính vị trí trên mặt đất.
                            </p>
                        </div>
                    </section>
                    <section id="base-network" className="base-shell base-journey-chapter base-network-chapter" data-base-chapter aria-labelledby="base-network-title">
                        <div className="base-journey-copy">
                            <p className="base-eyebrow">Mạng lưới trạm Base Aitogy</p>
                            <h2 id="base-network-title" className="base-story-title" data-i18n-en="Corrections start at the Base.">
                                Hiệu chỉnh từ trạm Base.
                            </h2>
                            <p data-i18n-en="At a known position, each Base station tracks GNSS signals and supplies RTCM corrections over NTRIP.">
                                Tại vị trí đã biết, trạm Base thu tín hiệu GNSS và cung cấp dữ liệu hiệu chỉnh RTCM qua NTRIP.
                            </p>
                            <dl className="base-stats">
                                <div><dt>Tổng số trạm</dt><dd>{stationTotal}</dd></div>
                                <div><dt>Đang hoạt động</dt><dd>{activeTotal}</dd></div>
                            </dl>
                            <div className="base-hero-actions">
                                <button type="button" className="base-button base-button-primary" onClick={openMap}>
                                    Mở bản đồ <i className="bi bi-arrow-up-right" aria-hidden="true" />
                                </button>
                                {fixedStations.length > 0 && <a className="base-button base-button-ghost" href="#base-directory">
                                    <span data-i18n-en="Station directory">Danh mục trạm</span>
                                </a>}
                            </div>
                        </div>
                    </section>
                    <section className="base-shell base-journey-chapter base-rover-chapter" data-base-chapter aria-labelledby="base-rover-title">
                        <div className="base-journey-copy">
                            <p className="base-eyebrow" data-i18n-en="RTK rover">Rover RTK</p>
                            <h2 className="base-story-title" id="base-rover-title" data-i18n-en="Measure in the field.">Đo ngay tại hiện trường.</h2>
                            <p data-i18n-en="The rover combines the correction stream with its own GNSS observations to refine each measured point in real time.">
                                Rover kết hợp luồng hiệu chỉnh với tín hiệu GNSS thu tại chỗ để cải thiện tọa độ điểm đo theo thời gian thực.
                            </p>
                            <a className="base-button base-button-ghost" href="#base-applications">
                                <span data-i18n-en="Explore applications">Khám phá ứng dụng</span>
                                <i className="bi bi-arrow-down" aria-hidden="true" />
                            </a>
                        </div>
                    </section>
                </div>
            </div>

            <section id="base-applications" className="base-applications" aria-labelledby="base-applications-title">
                <div className="base-field-scene">
                    <div className="base-field-media" aria-hidden="true">
                        <img className="base-field-photo" src="/assets/img/base-field-survey.webp"
                            width="1599" height="900" alt="" loading="lazy" decoding="async" />
                    </div>
                    <div className="base-shell base-field-copy" data-base-reveal>
                        <h2 className="base-story-title" id="base-applications-title" data-i18n-en="From the map to the job site.">
                            Từ bản đồ đến công trường.
                        </h2>
                        <p data-i18n-en="Use RTK corrections for ground surveys, aerial mapping and tracking how structures move over time.">
                            Ứng dụng dữ liệu hiệu chỉnh RTK vào đo đạc thực địa, lập bản đồ từ ảnh bay và quan trắc chuyển dịch công trình.
                        </p>
                    </div>
                </div>
                <div className="base-shell base-application-features">
                    <article className="base-application-feature" data-base-reveal aria-labelledby="base-uav-title">
                        <figure className="base-application-image">
                            <img src="/assets/img/base-uav-mapping.webp" width="1440" height="960"
                                alt="" loading="lazy" decoding="async" />
                            <figcaption className="visually-hidden" data-i18n-en="Illustration of a mapping drone over a mountain construction site.">
                                Ảnh minh họa UAV khảo sát trên một công trường miền núi.
                            </figcaption>
                        </figure>
                        <div className="base-application-copy">
                            <p className="base-eyebrow">UAV RTK</p>
                            <h3 id="base-uav-title" data-i18n-en="Map from the air.">Lập bản đồ từ ảnh bay.</h3>
                            <p data-i18n-en="Compatible UAVs receive RTK corrections over NTRIP from Aitogy Base to record each photo’s capture position. Photogrammetry software then processes the overlapping images.">
                                UAV tương thích nhận hiệu chỉnh RTK từ Aitogy Base qua NTRIP để ghi vị trí chụp của từng ảnh. Phần mềm đo ảnh xử lý các ảnh chồng phủ để dựng bản đồ và mô hình.
                            </p>
                            <dl>
                                <div>
                                    <dt data-i18n-en="Outputs">Đầu ra</dt>
                                    <dd data-i18n-en="Orthomosaics, point clouds and digital surface models.">
                                        Ảnh trực giao, đám mây điểm và mô hình số bề mặt.
                                    </dd>
                                </div>
                                <div>
                                    <dt data-i18n-en="Use cases">Ứng dụng</dt>
                                    <dd data-i18n-en="Site surveys, topographic mapping and earthwork volume estimates.">
                                        Khảo sát công trường, lập bản đồ địa hình và tính khối lượng đào đắp.
                                    </dd>
                                </div>
                            </dl>
                        </div>
                    </article>
                    <article className="base-application-feature" data-base-reveal aria-labelledby="base-monitoring-title">
                        <figure className="base-application-image">
                            <img src="/assets/img/base-gnss-monitoring.webp" width="1440" height="960"
                                alt="" loading="lazy" decoding="async" />
                            <figcaption className="visually-hidden" data-i18n-en="Illustration of a fixed GNSS antenna beside a dam.">
                                Ảnh minh họa ăng-ten GNSS lắp cố định cạnh đập.
                            </figcaption>
                        </figure>
                        <div className="base-application-copy">
                            <p className="base-eyebrow" data-i18n-en="GNSS monitoring">Quan trắc GNSS</p>
                            <h3 id="base-monitoring-title" data-i18n-en="Track structural movement.">Theo dõi chuyển dịch công trình.</h3>
                            <p data-i18n-en="RTK corrections from Aitogy Base support GNSS measurements at monitoring points. Compare their coordinates across surveys against a stable reference to track movement over time.">
                                Hiệu chỉnh RTK từ Aitogy Base hỗ trợ đo GNSS tại các mốc quan trắc. Đối chiếu tọa độ qua các kỳ đo với mốc tham chiếu ổn định để theo dõi chuyển dịch theo thời gian.
                            </p>
                            <dl>
                                <div>
                                    <dt data-i18n-en="Outputs">Đầu ra</dt>
                                    <dd data-i18n-en="Coordinate time series and trends in horizontal and vertical displacement.">
                                        Chuỗi tọa độ theo thời gian và xu hướng chuyển dịch theo phương ngang, phương đứng.
                                    </dd>
                                </div>
                                <div>
                                    <dt data-i18n-en="Use cases">Ứng dụng</dt>
                                    <dd data-i18n-en="Tracking movement at dams, slopes and structural foundations.">
                                        Theo dõi chuyển dịch tại đập, mái dốc và nền công trình.
                                    </dd>
                                </div>
                            </dl>
                        </div>
                    </article>
                </div>
                <section className="base-shell" aria-labelledby="base-more-applications">
                    <h3 className="base-more-applications" id="base-more-applications" data-i18n-en="More RTK applications">
                        Các ứng dụng RTK khác
                    </h3>
                    <div className="base-use-cases">
                        <article data-base-reveal>
                            <i className="bi bi-compass" aria-hidden="true" />
                            <h4 data-i18n-en="Land surveying">Khảo sát địa hình</h4>
                            <p data-i18n-en="Capture control points and elevation to build topographic maps.">
                                Thu tọa độ điểm khống chế và cao độ để lập bản đồ địa hình.
                            </p>
                        </article>
                        <article data-base-reveal>
                            <i className="bi bi-cone-striped" aria-hidden="true" />
                            <h4 data-i18n-en="Construction layout">Bố trí thi công</h4>
                            <p data-i18n-en="Stake out design points, alignments and elevations in the field.">
                                Đưa tim tuyến, điểm thiết kế và cao độ ra thực địa.
                            </p>
                        </article>
                        <article data-base-reveal>
                            <i className="bi bi-layers" aria-hidden="true" />
                            <h4 data-i18n-en="GIS data collection">Thu thập dữ liệu GIS</h4>
                            <p data-i18n-en="Record the locations of roads, utilities and other field assets for your GIS.">
                                Ghi nhận vị trí đường sá, hạ tầng và tài sản để cập nhật dữ liệu GIS.
                            </p>
                        </article>
                        <article data-base-reveal>
                            <i className="bi bi-flower1" aria-hidden="true" />
                            <h4 data-i18n-en="Precision agriculture">Nông nghiệp chính xác</h4>
                            <p data-i18n-en="Guide compatible farm equipment along planned rows and repeat the same passes.">
                                Dẫn đường cho máy nông nghiệp tương thích chạy theo luống và lặp lại tuyến đã thiết lập.
                            </p>
                        </article>
                        <article data-base-reveal>
                            <i className="bi bi-clipboard-check" aria-hidden="true" />
                            <h4 data-i18n-en="As-built surveying">Đo hoàn công</h4>
                            <p data-i18n-en="Record installed locations and elevations to compare with the design drawings.">
                                Đo vị trí và cao độ sau thi công để đối chiếu với bản vẽ thiết kế.
                            </p>
                        </article>
                    </div>
                </section>
            </section>

            <section className="base-shell base-field-guide" aria-labelledby="base-field-guide-title">
                <header data-base-reveal>
                    <h2 id="base-field-guide-title" className="base-story-title" data-i18n-en="Prepare for an RTK survey.">
                        Chuẩn bị một ca đo RTK.
                    </h2>
                </header>
                <ol data-base-reveal>
                    <li>
                        <strong data-i18n-en="Find a reference station">Tra cứu trạm tham chiếu</strong>
                        <span data-i18n-en="Use the station map to find a reference near your work area and check its status.">
                            Mở bản đồ để tìm trạm gần khu vực đo và kiểm tra trạng thái hoạt động.
                        </span>
                    </li>
                    <li>
                        <strong data-i18n-en="Set up NTRIP on the rover">Cấu hình NTRIP trên rover</strong>
                        <span data-i18n-en="Enter the server address, port, mountpoint and credentials on your compatible receiver.">
                            Nhập địa chỉ máy chủ, cổng, mountpoint và thông tin đăng nhập trên thiết bị tương thích.
                        </span>
                    </li>
                    <li>
                        <strong data-i18n-en="Check the RTK solution">Kiểm tra nghiệm đo RTK</strong>
                        <span data-i18n-en="Check the FIX status and the project coordinate system before recording points.">
                            Kiểm tra trạng thái FIX và hệ tọa độ của dự án trước khi ghi điểm.
                        </span>
                    </li>
                </ol>
            </section>

            {fixedStations.length > 0 &&
                <div id="base-directory" className="base-shell base-directory" data-base-reveal>
                    <details>
                        <summary>
                            <span>
                                <strong>Danh mục trạm Base</strong>
                                <span>{fixedStations.length}{' '}<span>trạm cố định có tọa độ</span></span>
                            </span>
                            <i className="bi bi-chevron-down" aria-hidden="true" />
                        </summary>
                        <ul className="base-stations" aria-label="Danh sách trạm Base cố định">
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
                        </ul>
                    </details>
                </div>}

            <footer className="base-footer base-shell" data-base-reveal>
                <div>
                    <h2>Liên hệ Aitogy</h2>
                    <p>Tư vấn triển khai và hỗ trợ vận hành GNSS/RTK.</p>
                </div>
                <address>
                    <a href="tel:+84912844919"><i className="bi bi-telephone" aria-hidden="true" /> +84 912 844 919</a>
                    <a href="mailto:aitogyaitogy@gmail.com"><i className="bi bi-envelope" aria-hidden="true" /> aitogyaitogy@gmail.com</a>
                </address>
                <a href={systemHref} className="base-button base-button-outline" onClick={openSystem}>
                    {isLoggedIn ? 'Vào bảng điều khiển' : 'Đăng nhập'}
                    <i className="bi bi-arrow-up-right" aria-hidden="true" />
                </a>
            </footer>

        </div>
    );
};

window.HomePageEnterprise = HomePageEnterprise;

window.BaseLogin = BaseLogin;
