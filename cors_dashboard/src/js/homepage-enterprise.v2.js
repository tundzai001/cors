function BaseThemeToggle() {
    return <button type="button" className="app-theme-toggle" data-app-theme-toggle aria-label="Đổi giao diện sáng tối">
        <i className="bi bi-moon-stars app-theme-moon" aria-hidden="true" />
        <i className="bi bi-sun app-theme-sun" aria-hidden="true" />
    </button>;
}

function finishBaseEntrance(event) {
    for (let element = event.target; element !== event.currentTarget && element; element = element.parentElement) {
        element.classList?.remove('base-reveal-pending');
        for (const animation of element.getAnimations?.() ?? []) {
            if (animation.animationName === 'base-hero-arrive') animation.finish();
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
        void Promise.allSettled([...images, document.fonts.ready]).then(finish);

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
                        <BaseThemeToggle />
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
                            <div className="base-login-control base-floating-control">
                                <i className="base-login-field-icon bi bi-person" aria-hidden="true" />
                                <input id="base-username" className="login-input" placeholder=" " name="username" value={username} autoComplete="username"
                                    autoCapitalize="none" spellCheck={false} required
                                    onChange={event => setUsername(event.target.value)} />
                                <label className="base-floating-label" htmlFor="base-username">Tên đăng nhập</label>
                                <fieldset className="base-floating-border" aria-hidden="true">
                                    <legend>Tên đăng nhập</legend>
                                </fieldset>
                            </div>
                        </div>
                        <div className="base-login-field base-login-reveal" style={{ '--step': 2 }}>
                            <div className="base-login-control base-floating-control base-login-password">
                                <i className="base-login-field-icon bi bi-lock" aria-hidden="true" />
                                <input id="base-password" className="login-input" placeholder=" " name="password"
                                    type={showPassword ? 'text' : 'password'} value={password}
                                    autoComplete="current-password" autoCapitalize="none" spellCheck={false} required
                                    onChange={event => setPassword(event.target.value)} />
                                <label className="base-floating-label" htmlFor="base-password">Mật khẩu</label>
                                <fieldset className="base-floating-border" aria-hidden="true">
                                    <legend>Mật khẩu</legend>
                                </fieldset>
                                <button type="button" className="base-password-toggle" aria-controls="base-password"
                                    aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                                    onClick={() => setShowPassword(value => !value)}>
                                    <i className={showPassword ? 'bi bi-eye-slash' : 'bi bi-eye'} aria-hidden="true" />
                                </button>
                            </div>
                        </div>
                        <label className="base-login-remember base-login-reveal" style={{ '--step': 3 }}>
                            <input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />
                            <span>Ghi nhớ đăng nhập</span>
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
const aiNaviGooglePlay = 'https://play.google.com/store/apps/details?id=com.aitogy.ainavi.vn&hl=en';
const toStationSlug = (value) => String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '.')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.|\.$/g, '')
    .toLowerCase();

// Paths and glints use the original photographs’ pixel coordinates.
const photoSignals = {
    satellite: {
        paths: [['GNSS', 'M1080 491 C1060 590 1006 690 914 930', 0]],
        points: [['GNSS', 1080, 491, 0]],
    },
    base: {
        paths: [['GNSS', 'M926 -36 C970 21 1038 63 1088 130', 0]],
        points: [['GNSS', 1088, 130, 1.26]],
    },
    rover: {
        paths: [
            ['GNSS', 'M838 -32 C943 9 1024 51 1092 123', 0],
            ['RTCM', 'M710 944 C868 776 1106 724 1245 530', .48],
        ],
        points: [['GNSS', 1092, 123, 1.26], ['RTCM', 1245, 530, 1.74]],
    },
};

function BasePhotoSignal({ shot }) {
    const { paths, points } = photoSignals[shot];
    return (
        <svg className="base-photo-signal" viewBox="0 0 1599 900" preserveAspectRatio="none"
            aria-hidden="true" focusable="false">
            {paths.map(([kind, d, delay]) =>
                <g key={kind} className={`base-photo-signal-${kind.toLowerCase()}`} style={{ '--signal-delay': `${delay}s` }}>
                    <path className="base-photo-tail" d={d} pathLength="100" />
                    <path className="base-photo-packet" d={d} pathLength="100" />
                </g>
            )}
            {points.map(([kind, x, y, delay]) =>
                <circle key={kind} className={`base-photo-glint base-photo-signal-${kind.toLowerCase()}`}
                    cx={x} cy={y} r="23" style={{ '--signal-delay': `${delay}s` }} />
            )}
        </svg>
    );
}

const HomePageEnterprise = ({ devices = [], networkSummary = null }) => {
    const isLoggedIn = !!(localStorage.getItem('access_token') || sessionStorage.getItem('access_token'));
    const page = React.useRef(null);
    const journey = React.useRef(null);
    const terrain = React.useRef(null);
    const [heroReady, setHeroReady] = React.useState(false);

    React.useEffect(() => {
        if (!window.IntersectionObserver || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const landing = page.current;
        // Keep the reveal line reachable even when the footer is at the end of the document.
        const bottomInset = Math.min(64, Math.round(window.innerHeight * .2));
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                entry.target.classList.add('base-in-view');
                observer.unobserve(entry.target);
            }
        }, { rootMargin: `0px 0px -${bottomInset}px 0px` });
        const sections = landing.querySelectorAll('[data-base-reveal], [data-base-reveal-item]');
        sections.forEach(section => {
            // Keep content already on screen visible on the first paint.
            if (!section.hidden && section.getBoundingClientRect().top < window.innerHeight - bottomInset) {
                section.classList.add('base-in-view');
            } else {
                section.classList.add('base-reveal-pending');
                observer.observe(section);
            }
        });
        return () => {
            observer.disconnect();
            sections.forEach(section => {
                section.classList.remove('base-reveal-pending', 'base-in-view');
            });
        };
    }, []);

    React.useEffect(() => {
        const story = journey.current;
        const stage = story.querySelector('.base-journey-stage');
        const scenes = Array.from(stage.children);
        const photoScenes = scenes.filter(scene => scene.dataset.baseShot);
        const photos = scenes.map(scene => scene.querySelector('img'));
        const chapters = Array.from(story.querySelectorAll('[data-base-chapter]'));
        const motion = window.matchMedia('(min-height: 640px) and (prefers-reduced-motion: no-preference)');
        let frame = 0;
        let signalScene = -1;

        const activateSignal = index => {
            if (signalScene === index) return;
            scenes[signalScene]?.classList.remove('base-photo-signaling');
            signalScene = index;
            scenes[index]?.classList.add('base-photo-signaling');
        };

        const draw = () => {
            frame = 0;
            const bounds = story.getBoundingClientRect();
            if (bounds.top >= window.innerHeight || bounds.bottom <= 0) {
                activateSignal(-1);
                return;
            }
            const viewport = stage.getBoundingClientRect();
            if (!viewport.height) return;

            const enter = chapters.map((chapter, index) => {
                if (index === 0) return 1;
                if (!photos[index].complete) return 0;
                const distance = viewport.top + viewport.height * .7 - chapter.getBoundingClientRect().top;
                return Math.min(1, Math.max(0, distance / (viewport.height * .52)));
            });
            let active = 0;
            scenes.forEach((scene, index) => {
                const next = enter[index + 1] ?? 0;
                if (enter[index] >= .68) active = index;
                const opacity = (next >= 1 ? 0 : enter[index]).toFixed(3);
                const scale = (1 + (index > 0 ? enter[index] * .08 : 0) + next * .26).toFixed(3);
                if (scene.style.getPropertyValue('--scene-opacity') !== opacity) {
                    scene.style.setProperty('--scene-opacity', opacity);
                }
                if (scene.style.getPropertyValue('--scene-scale') !== scale) {
                    scene.style.setProperty('--scene-scale', scale);
                }
            });
            const visible = Math.min(viewport.bottom, window.innerHeight) - Math.max(viewport.top, 0);
            activateSignal(visible >= viewport.height * .52 ? active : -1);
        };

        // Match the effect to the same centered/sided crop used by object-fit: cover.
        const resizeEffects = new ResizeObserver(entries => {
            for (const { target: scene, contentRect } of entries) {
                const { width, height } = contentRect;
                if (!width || !height) continue;
                const photo = scene.querySelector('img');
                const effect = scene.querySelector('.base-photo-signal');
                const sourceWidth = Number(photo.getAttribute('width'));
                const sourceHeight = Number(photo.getAttribute('height'));
                const [x, y] = getComputedStyle(photo).objectPosition.split(' ').map(value => Number.parseFloat(value) / 100);
                const fit = Math.max(width / sourceWidth, height / sourceHeight);
                const viewWidth = width / fit;
                const viewHeight = height / fit;
                effect.setAttribute('viewBox', `${(sourceWidth - viewWidth) * x} ${(sourceHeight - viewHeight) * y} ${viewWidth} ${viewHeight}`);
            }
        });
        const staticVisibility = .4;
        const staticEffects = new IntersectionObserver(entries => {
            for (const entry of entries) {
                entry.target.classList.toggle('base-photo-signaling', entry.intersectionRatio >= staticVisibility);
            }
        }, { threshold: staticVisibility });

        const schedule = () => {
            if (motion.matches && !frame) frame = window.requestAnimationFrame(draw);
        };
        const markPhotoReady = photo => {
            if (photo.parentElement.dataset.baseShot) {
                photo.parentElement.classList.toggle('base-photo-ready', photo.complete && photo.naturalWidth > 0);
            }
        };
        const imageUpdated = event => {
            markPhotoReady(event.currentTarget);
            schedule();
        };
        const syncMotion = () => {
            story.classList.toggle('base-journey-scrubbed', motion.matches);
            activateSignal(-1);
            staticEffects.disconnect();
            for (const scene of photoScenes) scene.classList.remove('base-photo-signaling');
            if (motion.matches) schedule();
            else {
                photoScenes.forEach(scene => staticEffects.observe(scene));
                window.cancelAnimationFrame(frame);
                frame = 0;
            }
        };

        photoScenes.forEach(scene => resizeEffects.observe(scene));
        photos.forEach(img => {
            markPhotoReady(img);
            img.addEventListener('load', imageUpdated);
            img.addEventListener('error', imageUpdated);
        });
        window.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule);
        motion.addEventListener('change', syncMotion);
        syncMotion();

        return () => {
            resizeEffects.disconnect();
            staticEffects.disconnect();
            photos.forEach(img => {
                img.removeEventListener('load', imageUpdated);
                img.removeEventListener('error', imageUpdated);
            });
            window.removeEventListener('scroll', schedule);
            window.removeEventListener('resize', schedule);
            motion.removeEventListener('change', syncMotion);
            window.cancelAnimationFrame(frame);
        };
    }, []);

    React.useEffect(() => {
        const image = terrain.current;
        let active = true;
        const reveal = () => {
            if (active) setHeroReady(true);
        };
        const timeout = window.setTimeout(reveal, 850);
        Promise.allSettled([image.decode(), document.fonts.ready]).then(() => {
            window.clearTimeout(timeout);
            reveal();
        });
        return () => {
            active = false;
            window.clearTimeout(timeout);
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
        <div className="base-landing base-home" ref={page} onFocusCapture={event => {
            if (event.target.matches(':focus-visible')) finishBaseEntrance(event);
        }}>
            <section className="base-hero" data-hero-ready={heroReady} aria-labelledby="base-hero-title">
                <div className="base-shell base-hero-layout">
                    <div className="base-hero-copy">
                        <p className="base-eyebrow base-hero-enter" style={{ '--step': 0 }}>
                            <span className="base-hero-indicator" aria-hidden="true" />
                            <span data-i18n-en="Aitogy Base · CORS network">Aitogy Base · Mạng lưới CORS</span>
                        </p>
                        <h1 id="base-hero-title" className="base-hero-enter" style={{ '--step': 1 }}>
                            <span data-i18n-en="From the reference station">Từ trạm gốc</span>
                            <span data-i18n-en="to the survey point.">đến điểm đo.</span>
                        </h1>
                        <p className="base-hero-description base-hero-enter" style={{ '--step': 2 }}
                            data-i18n-en="Find a nearby CORS station and receive GNSS corrections for RTK surveying, stakeout and monitoring.">
                            Tìm trạm CORS gần khu đo và nhận hiệu chỉnh GNSS để khảo sát, bố trí điểm và quan trắc bằng RTK.
                        </p>
                        <div className="base-hero-actions">
                            <button type="button" className="base-button base-button-primary base-hero-enter" style={{ '--step': 3 }} onClick={openMap}>
                                <i className="bi bi-map" aria-hidden="true" />
                                <span data-i18n-en="Open station map">Xem bản đồ trạm</span>
                            </button>
                            <a href="#base-installation" className="base-button base-button-ghost base-hero-enter" style={{ '--step': 4 }}>
                                <i className="bi bi-hdd-network" aria-hidden="true" />
                                <span data-i18n-en="Base hardware">Thiết bị Aitogy Base</span>
                            </a>
                        </div>
                    </div>
                    <figure className="base-hero-terrain base-hero-enter" style={{ '--step': 2 }}>
                        <div className="base-terrain-map" aria-hidden="true">
                            <img ref={terrain} src="/assets/img/landing-terrain.svg" width="760" height="510"
                                alt="" fetchPriority="high" decoding="async" />
                            <svg className="base-terrain-route" viewBox="0 0 760 510" focusable="false">
                                <path d="M186 340 C228 315 247 274 290 282 S350 330 392 290 456 204 498 205 540 237 580 223" pathLength="1" />
                                <g className="base-terrain-origin">
                                    <circle cx="186" cy="340" r="17" />
                                    <circle cx="186" cy="340" r="5" />
                                </g>
                                <g className="base-terrain-destination">
                                    <circle cx="580" cy="223" r="17" />
                                    <circle cx="580" cy="223" r="5" />
                                </g>
                            </svg>
                            <span className="base-terrain-label base-terrain-start" data-i18n-en="Base station">Trạm gốc</span>
                            <span className="base-terrain-label base-terrain-end" data-i18n-en="Survey point">Điểm đo</span>
                        </div>
                        <figcaption data-i18n-en="Illustration of a base station and survey point">
                            Minh họa trạm gốc và điểm đo
                        </figcaption>
                    </figure>
                </div>
                <nav className="base-shell base-hero-links" aria-label="Aitogy">
                    <a href="#base-ainavi" className="base-hero-enter" style={{ '--step': 5 }}>
                        <span>AiNavi</span><i className="bi bi-arrow-down-right" aria-hidden="true" />
                    </a>
                    <a href="#base-installation" className="base-hero-enter" style={{ '--step': 6 }}>
                        <span>Aitogy Base</span><i className="bi bi-arrow-down-right" aria-hidden="true" />
                    </a>
                    <a href="#base-applications" className="base-hero-enter" style={{ '--step': 7 }}>
                        <span data-i18n-en="Applications">Ứng dụng</span><i className="bi bi-arrow-down-right" aria-hidden="true" />
                    </a>
                </nav>
            </section>

            <section id="base-ainavi" className="base-product-panel" aria-labelledby="base-ainavi-title">
                <div className="base-shell base-product-layout">
                    <div className="base-product-copy" data-base-reveal>
                        <h2 id="base-ainavi-title" className="base-story-title" data-i18n-en="Survey and stake out in AiNavi.">
                            Đo và bố trí điểm ngay trên AiNavi.
                        </h2>
                        <p data-i18n-en="Pair your receiver over Bluetooth, receive RTCM corrections from CORS and work in your project’s coordinate system. Import and export CSV, DXF and KML files.">
                            Kết nối máy thu qua Bluetooth, nhận hiệu chỉnh RTCM từ CORS và làm việc trong hệ tọa độ công trình. Nhập và xuất tệp CSV, DXF và KML.
                        </p>
                        <div className="base-hero-actions" data-base-reveal-parts>
                            <a href={aiNaviGooglePlay} className="base-button base-button-primary">
                                <i className="bi bi-google-play" aria-hidden="true" />
                                <span>Google Play</span>
                            </a>
                            <a href="#base-journey" className="base-button base-button-ghost">
                                <span data-i18n-en="Follow the signal">Theo dấu tín hiệu</span>
                                <i className="bi bi-arrow-down" aria-hidden="true" />
                            </a>
                        </div>
                    </div>
                    <div className="base-ainavi-screens" data-base-reveal>
                        <figure>
                            <img src="/assets/img/aitogy-ainavi-survey.webp" width="405" height="900" alt="" loading="lazy" decoding="async" />
                            <figcaption data-i18n-en="Survey points">Đo điểm</figcaption>
                        </figure>
                        <figure>
                            <img src="/assets/img/aitogy-ainavi-stakeout.webp" width="405" height="900" alt="" loading="lazy" decoding="async" />
                            <figcaption data-i18n-en="Stake out points">Bố trí điểm</figcaption>
                        </figure>
                    </div>
                </div>
            </section>

            <div id="base-journey" className="base-journey" ref={journey}>
                <div className="base-journey-stage">
                    <div className="base-journey-scene base-journey-orbit" data-base-shot="satellite">
                        <img className="base-journey-photo" src="/assets/img/base-gnss-satellite.webp"
                            width="1599" height="900" alt="" loading="lazy" decoding="async" />
                        <BasePhotoSignal shot="satellite" />
                    </div>
                    <div className="base-journey-scene base-journey-reference" data-base-shot="base">
                        <img className="base-journey-photo" src="/assets/img/aitogy-base-rooftop.webp"
                            width="1599" height="900" alt="" loading="lazy" decoding="async" />
                        <BasePhotoSignal shot="base" />
                    </div>
                    <div className="base-journey-scene base-journey-rover" data-base-shot="rover">
                        <img className="base-journey-photo" src="/assets/img/aitogy-b290-rover.webp"
                            width="1599" height="900" alt="" loading="lazy" decoding="async" />
                        <BasePhotoSignal shot="rover" />
                    </div>
                    <div className="base-journey-scene base-journey-network">
                        <img className="base-network-outline" src="/assets/img/vietnam-map.svg"
                            width="634" height="875" alt="Bản đồ Việt Nam" loading="lazy" decoding="async" />
                    </div>
                </div>
                <div className="base-journey-script">
                    <section className="base-shell base-journey-chapter base-orbit-chapter" data-base-chapter aria-labelledby="base-orbit-title">
                        <div className="base-journey-copy" data-base-reveal>
                            <p className="base-eyebrow" data-i18n-en="GNSS signals">Tín hiệu GNSS</p>
                            <h2 className="base-story-title" id="base-orbit-title" data-i18n-en="It starts in orbit.">Bắt đầu từ quỹ đạo.</h2>
                            <p data-i18n-en="Satellites broadcast timing and orbital data. Both the Base station and the rover receive these GNSS signals.">
                                Vệ tinh phát dữ liệu thời gian và quỹ đạo. Cả trạm Base lẫn rover đều thu tín hiệu GNSS này.
                            </p>
                        </div>
                    </section>
                    <section className="base-shell base-journey-chapter" data-base-chapter aria-labelledby="base-reference-title">
                        <div className="base-journey-copy" data-base-reveal>
                            <p className="base-eyebrow" data-i18n-en="GNSS reference station">Trạm tham chiếu GNSS</p>
                            <h2 className="base-story-title" id="base-reference-title" data-i18n-en="From GNSS to RTCM.">
                                Từ tín hiệu GNSS đến gói RTCM.
                            </h2>
                            <p data-i18n-en="At a surveyed reference point, Aitogy Base uses GNSS observations to generate RTCM corrections and delivers them to rovers over NTRIP.">
                                Tại mốc có tọa độ đã biết, Aitogy Base xử lý tín hiệu GNSS để tạo hiệu chỉnh RTCM. Rover nhận hiệu chỉnh qua NTRIP.
                            </p>
                            <a href="#base-installation" className="base-button base-button-ghost">
                                <span data-i18n-en="Explore Aitogy Base hardware">Xem thiết bị Aitogy Base</span>
                                <i className="bi bi-arrow-down" aria-hidden="true" />
                            </a>
                        </div>
                    </section>
                    <section className="base-shell base-journey-chapter base-rover-chapter" data-base-chapter aria-labelledby="base-rover-title">
                        <div className="base-journey-copy" data-base-reveal>
                            <p className="base-eyebrow">Aitogy B290</p>
                            <h2 className="base-story-title" id="base-rover-title" data-i18n-en="Measure in the field.">Đo ngay tại hiện trường.</h2>
                            <p data-i18n-en="The B290 rover combines RTCM corrections with its own GNSS observations to refine each point. Record the result in AiNavi.">
                                Rover B290 kết hợp hiệu chỉnh RTCM với tín hiệu GNSS thu tại chỗ để cải thiện tọa độ điểm đo. AiNavi lưu kết quả ngay ngoài thực địa.
                            </p>
                            <div className="base-hero-actions" data-base-reveal-parts>
                                <a className="base-button base-button-ghost" href="#base-applications">
                                    <span data-i18n-en="Explore applications">Khám phá ứng dụng</span>
                                    <i className="bi bi-arrow-down" aria-hidden="true" />
                                </a>
                            </div>
                        </div>
                    </section>
                    <section id="base-network" className="base-shell base-journey-chapter base-network-chapter" data-base-chapter aria-labelledby="base-network-title">
                        <div className="base-journey-copy" data-base-reveal>
                            <p className="base-eyebrow">Mạng lưới trạm Base Aitogy</p>
                            <h2 id="base-network-title" className="base-story-title" data-i18n-en="Find a station for your survey.">
                                Tìm trạm cho ca đo RTK.
                            </h2>
                            <p data-i18n-en="Check reference station locations and operating status before connecting your equipment.">
                                Tra cứu vị trí và tình trạng hoạt động của trạm tham chiếu trước khi kết nối thiết bị.
                            </p>
                            <dl className="base-stats" data-base-reveal-parts>
                                <div><dt>Tổng số trạm</dt><dd>{stationTotal}</dd></div>
                                <div><dt>Đang hoạt động</dt><dd>{activeTotal}</dd></div>
                            </dl>
                            <div className="base-hero-actions" data-base-reveal-parts>
                                <button type="button" className="base-button base-button-primary" onClick={openMap}>
                                    Mở bản đồ <i className="bi bi-arrow-up-right" aria-hidden="true" />
                                </button>
                                {fixedStations.length > 0 && <a className="base-button base-button-ghost" href="#base-directory">
                                    <span data-i18n-en="Station directory">Danh mục trạm</span>
                                </a>}
                            </div>
                        </div>
                    </section>
                </div>
            </div>

            <section id="base-installation" className="base-product-panel base-installation" aria-labelledby="base-installation-title">
                <div className="base-shell base-product-layout">
                    <div className="base-product-copy" data-base-reveal>
                        <p className="base-eyebrow" data-i18n-en="Reference station hardware">Phần cứng trạm tham chiếu</p>
                        <h2 id="base-installation-title" className="base-story-title">Aitogy Base</h2>
                        <p data-i18n-en="Dedicated CORS base station hardware engineered for 24/7 operation in a fanless anodized aluminum chassis. Captures multi-frequency GNSS signals and streams low-latency RTCM corrections.">
                            Thiết bị trạm gốc CORS chuyên dụng, vận hành 24/7 trong vỏ nhôm nguyên khối tản nhiệt thụ động. Thu tín hiệu GNSS đa tần số và truyền tải hiệu chỉnh RTCM độ trễ thấp.
                        </p>
                        <dl className="base-hardware-ports" data-base-reveal-parts>
                            <dt data-i18n-en="Interfaces & I/O">Giao tiếp & kết nối</dt>
                            <dd data-i18n-en="SMA GNSS Antenna · RJ45 LAN · 4 × USB-A · USB-C Power">
                                Ăng-ten GNSS (SMA) · LAN RJ45 · 4 cổng USB-A · Nguồn USB-C
                            </dd>
                        </dl>
                    </div>
                    <figure className="base-installation-media" data-base-reveal>
                        <img src="/assets/img/aitogy-base-pi-ports.webp" width="1440" height="960"
                            alt="Aitogy Base" loading="lazy" decoding="async" />
                        <figcaption data-i18n-en="Anodized aluminum chassis and industrial I/O layout on Aitogy Base">
                            Thiết kế vỏ nhôm nguyên khối cùng hệ thống cổng kết nối công nghiệp trên Aitogy Base
                        </figcaption>
                    </figure>
                </div>
            </section>

            <section id="base-applications" className="base-applications" aria-labelledby="base-applications-title">
                <div className="base-field-scene">
                    <div className="base-field-media" data-base-reveal-item aria-hidden="true">
                        <img className="base-field-photo" src="/assets/img/aitogy-b290-field.webp"
                            width="1599" height="900" alt="" loading="lazy" decoding="async" />
                    </div>
                    <div className="base-shell base-field-copy" data-base-reveal>
                        <h2 className="base-story-title" id="base-applications-title" data-i18n-en="From the map to the job site.">
                            Từ bản đồ đến công trường.
                        </h2>
                        <p data-i18n-en="Use RTK corrections for ground surveys, aerial mapping and tracking how structures move over time.">
                            Ứng dụng dữ liệu hiệu chỉnh RTK vào đo đạc thực địa, lập bản đồ từ ảnh bay và quan trắc chuyển dịch công trình.
                        </p>
                        <div className="base-application-links" data-base-reveal-parts>
                            <a className="base-button base-button-ghost" href="#base-uav">
                                UAV RTK <i className="bi bi-arrow-down" aria-hidden="true" />
                            </a>
                            <a className="base-button base-button-ghost" href="#base-monitoring">
                                <span data-i18n-en="GNSS monitoring">Quan trắc GNSS</span>
                                <i className="bi bi-arrow-down" aria-hidden="true" />
                            </a>
                        </div>
                    </div>
                </div>
                <div className="base-shell base-application-features">
                    <article id="base-uav" className="base-application-feature" aria-labelledby="base-uav-title">
                        <figure className="base-application-image" data-base-reveal-item>
                            <img src="/assets/img/aitogy-b290-uav.webp" width="1440" height="960"
                                alt="" loading="lazy" decoding="async" />
                            <figcaption className="visually-hidden" data-i18n-en="Illustration of an aerial survey with a B290 for ground control.">
                                Ảnh minh họa khảo sát UAV với máy B290 đo điểm khống chế mặt đất.
                            </figcaption>
                        </figure>
                        <div className="base-application-copy" data-base-reveal>
                            <p className="base-eyebrow">UAV RTK</p>
                            <h3 id="base-uav-title" data-i18n-en="Map from the air.">Lập bản đồ từ ảnh bay.</h3>
                            <p data-i18n-en="Compatible UAVs use Aitogy Base corrections over NTRIP to record each capture position. Photogrammetry turns overlapping images into maps and surface models.">
                                UAV tương thích nhận hiệu chỉnh từ Aitogy Base qua NTRIP để ghi tọa độ lúc chụp. Phần mềm đo ảnh dựng bản đồ và mô hình bề mặt từ các ảnh chồng phủ.
                            </p>
                        </div>
                        <dl className="base-application-results" data-base-reveal>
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
                    </article>
                    <article id="base-monitoring" className="base-application-feature base-application-monitoring"
                        aria-labelledby="base-monitoring-title">
                        <figure className="base-application-image" data-base-reveal-item>
                            <img src="/assets/img/aitogy-base-monitoring.webp" width="1440" height="960"
                                alt="" loading="lazy" decoding="async" />
                            <figcaption className="visually-hidden" data-i18n-en="Illustration of a fixed GNSS antenna beside a dam.">
                                Ảnh minh họa ăng-ten GNSS lắp cố định cạnh đập.
                            </figcaption>
                        </figure>
                        <div className="base-application-copy" data-base-reveal>
                            <p className="base-eyebrow" data-i18n-en="GNSS monitoring">Quan trắc GNSS</p>
                            <h3 id="base-monitoring-title" data-i18n-en="Track structural movement.">Theo dõi chuyển dịch công trình.</h3>
                            <p data-i18n-en="Use Aitogy Base corrections to measure GNSS monitoring points. Track movement by comparing coordinates from different survey epochs against a stable reference.">
                                Dùng hiệu chỉnh từ Aitogy Base để đo các mốc quan trắc GNSS. Đối chiếu tọa độ giữa các kỳ đo trong cùng hệ tham chiếu ổn định để theo dõi chuyển dịch.
                            </p>
                        </div>
                        <dl className="base-application-results" data-base-reveal>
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
                    </article>
                </div>
                <section className="base-shell" aria-labelledby="base-more-applications">
                    <h3 className="base-more-applications" data-base-reveal-item id="base-more-applications" data-i18n-en="RTK in the field">
                        RTK ngoài thực địa
                    </h3>
                    <div className="base-use-cases">
                        <article data-base-reveal>
                            <img src="/assets/img/aitogy-b290-topographic-survey.webp" width="960" height="720"
                                alt="" loading="lazy" decoding="async" />
                            <div className="base-use-case-copy" data-base-reveal-parts>
                                <h4 data-i18n-en="Topographic and GIS surveys">Khảo sát địa hình và GIS</h4>
                                <p data-i18n-en="Survey control points, elevations and infrastructure for topographic maps and GIS databases.">
                                    Đo điểm khống chế, cao độ và vị trí hạ tầng để lập bản đồ địa hình và cập nhật dữ liệu GIS.
                                </p>
                            </div>
                        </article>
                        <article data-base-reveal>
                            <img src="/assets/img/aitogy-b290-construction-stakeout.webp" width="960" height="720"
                                alt="" loading="lazy" decoding="async" />
                            <div className="base-use-case-copy" data-base-reveal-parts>
                                <h4 data-i18n-en="Stakeout and as-built surveys">Bố trí thi công và đo hoàn công</h4>
                                <p data-i18n-en="Mark design points and alignments at the site. Measure what was built and compare it with the drawings.">
                                    Bố trí điểm thiết kế và tim tuyến tại công trường. Đo lại vị trí và cao độ sau thi công để đối chiếu với bản vẽ.
                                </p>
                            </div>
                        </article>
                        <article data-base-reveal>
                            <img src="/assets/img/aitogy-b290-farm-survey.webp" width="960" height="720"
                                alt="" loading="lazy" decoding="async" />
                            <div className="base-use-case-copy" data-base-reveal-parts>
                                <h4 data-i18n-en="Precision agriculture">Nông nghiệp chính xác</h4>
                                <p data-i18n-en="Survey field boundaries and plan rows. Compatible guidance equipment can repeat the same paths.">
                                    Đo ranh thửa, xác định hướng luống và lặp lại tuyến đã thiết lập bằng thiết bị dẫn đường tương thích.
                                </p>
                            </div>
                        </article>
                    </div>
                    <p className="base-use-case-caption" data-base-reveal-item data-i18n-en="Illustrations of B290 field applications">
                        Phối cảnh ứng dụng B290 tại hiện trường
                    </p>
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

            <div id="base-directory" className="base-shell base-directory" hidden={!fixedStations.length} data-base-reveal>
                {fixedStations.length > 0 && (
                    <details>
                        <summary>
                            <span>
                                <strong>Danh mục trạm Base</strong>
                                <span>{fixedStations.length}{' '}<span>trạm cố định có tọa độ</span></span>
                            </span>
                            <i className="bi bi-chevron-down" aria-hidden="true" />
                        </summary>
                        <BaseStationList stations={fixedStations} />
                    </details>
                )}
            </div>

            <footer className="base-footer base-shell" data-base-reveal>
                <div data-base-reveal-parts>
                    <h2>Liên hệ Aitogy</h2>
                    <p>Tư vấn triển khai và hỗ trợ vận hành GNSS/RTK.</p>
                </div>
                <address data-base-reveal-parts>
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

function BaseStationList({ stations }) {
    return (
        <ul className="base-stations" aria-label="Danh sách trạm Base cố định">
            {stations.map(device => {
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
    );
}

function BaseNetwork({ devices, networkSummary, pending }) {
    const [query, setQuery] = React.useState('');
    const fixedStations = devices.filter(device => !(device.is_mobile ?? /^(?:esp_|monitor_7)/i.test(String(device.serial || '').trim())));
    const search = query.trim().toLocaleLowerCase();
    const visible = fixedStations.filter(device => [device.name, device.serial].some(value => String(value ?? '').toLocaleLowerCase().includes(search)));

    return (
        <div className="base-resource base-network-page">
            <header className="base-resource-heading public-enter">
                <div>
                    <h1>Mạng lưới trạm Base</h1>
                    <p>Tra cứu vị trí và trạng thái trạm tham chiếu trước khi kết nối rover.</p>
                </div>
                <button type="button" className="public-action" onClick={event => window.openPublicMap?.(event.currentTarget)}>
                    <i className="bi bi-map" aria-hidden="true" /> Mở bản đồ
                </button>
            </header>
            <dl className="public-network-stats public-enter" style={{ '--public-step': 1 }}>
                <div><dt>Tổng số trạm</dt><dd>{networkSummary?.total_stations ?? (pending ? '—' : devices.length)}</dd></div>
                <div><dt>Đang hoạt động</dt><dd>{networkSummary?.active_stations ?? (pending ? '—' : devices.filter(device => activeStatuses.has(device.status)).length)}</dd></div>
                <div><dt>Trạm cố định có tọa độ</dt><dd>{pending ? '—' : fixedStations.length}</dd></div>
            </dl>
            <section className="public-panel public-enter" style={{ '--public-step': 2 }} aria-labelledby="network-directory-title">
                <div className="public-directory-head">
                    <h2 id="network-directory-title">Danh mục trạm Base</h2>
                    <input type="search" aria-label="Tìm trạm" placeholder="Tìm theo tên hoặc serial" value={query} onChange={event => setQuery(event.target.value)} />
                </div>
                {visible.length > 0 ? <BaseStationList stations={visible} /> :
                    <output className="public-muted d-block mb-0">{pending ? 'Đang tải danh sách trạm…' : 'Không tìm thấy trạm.'}</output>}
            </section>
        </div>
    );
}

window.BaseNetwork = BaseNetwork;
window.HomePageEnterprise = HomePageEnterprise;

window.BaseLogin = BaseLogin;
