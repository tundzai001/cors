// Shared public navigation and role-based dashboard navigation.
const NavigationManager = {
    currentUser: null,
    currentPage: '',
    publicRoutes: ['/', '/station/', '/network-status', '/coverage', '/blog', '/api/docs'],

    isPublicRoute(pathname = window.location.pathname) {
        return pathname === '/login' || this.publicRoutes.some(route => route === '/' ? pathname === '/' : pathname.startsWith(route));
    },

    async init() {
        try {
            this.renderPublicNavigation();
            this.detectCurrentPage();
            if (!window.ApiClient?.hasToken?.()) {
                if (!this.isPublicRoute()) this.forceLogout('missing_token');
                return;
            }

            await this.loadCurrentUser();
            this.detectCurrentPage();
            this.renderNavigation();
            this.setupTopbar();
            this.setupLogoutButton();
            if (typeof window.switchView === 'function' && document.getElementById('view-subpage')) {
                window.addEventListener('popstate', () => {
                    this.detectCurrentPage();
                    const activeLink = document.getElementById(`nav-${this.currentPage}`);
                    const href = activeLink?.getAttribute('href') || (window.location.pathname + window.location.search);
                    this.navigateInShell(this.currentPage, href, false);
                });
            }
        } catch (error) {
            if (error.message === 'Unauthorized') return;
            console.error('[Nav] init failed:', error);
            window.CorsUI?.showToast?.('danger', 'Cannot initialize admin navigation');
        }
    },

    async loadCurrentUser() {
        const response = await window.ApiClient.apiFetch(window.ApiRoutes.auth.me, {}, 0);
        if (!response.ok) {
            if (response.status === 401 || response.status === 403) {
                this.forceLogout(`auth_${response.status}`);
                throw new Error('Unauthorized');
            }
            throw new Error(`Auth check failed: ${response.status}`);
        }
        this.currentUser = await response.json();
        return this.currentUser;
    },

    detectCurrentPage() {
        const path = window.location.pathname;
        const params = new URLSearchParams(window.location.search);
        if ((path === '/' || path.endsWith('/index.html')) && params.get('view') === 'map') this.currentPage = 'map';
        else if (path === '/' || path.endsWith('/index.html')) this.currentPage = 'dashboard';
        else if (path.includes('operations')) this.currentPage = 'operations';
        else if (path.includes('users')) this.currentPage = 'users';
        else if (path.includes('api-keys')) this.currentPage = 'api-keys';
        else if (path.includes('analytics')) this.currentPage = 'security';
        else if (path.includes('security')) this.currentPage = 'security';
        else if (path.includes('rovers-global')) this.currentPage = 'rovers';
        else if (path.includes('zalo')) this.currentPage = 'zalo';
        else if (path.includes('coordinates')) this.currentPage = 'coordinates';
        else this.currentPage = 'dashboard';
    },

    renderPublicNavigation() {
        const host = document.getElementById('public-navigation');
        if (!host) return;
        const path = window.location.pathname;
        const links = [
            ['/network-status', 'Mạng lưới', path === '/network-status' || path === '/coverage' || path.startsWith('/station/')],
            ['/blog', 'Bài viết', path === '/blog' || path.startsWith('/blog/')],
            ['/api/docs', 'Tài liệu API', path === '/api/docs'],
        ];
        const signedIn = Boolean(window.ApiClient?.hasToken?.());
        host.innerHTML = `
            <nav class="landing-navbar public-navbar" aria-label="Điều hướng chính">
                <div class="public-navbar-inner">
                    <a class="landing-nav-brand public-brand" href="/">
                        <img src="/assets/img/aitogy.png" alt="Aitogy" width="74" height="32">
                        <span>Base</span>
                    </a>
                    <div class="public-nav-links">
                        ${links.map(([href, label, active]) => `<a href="${href}"${active ? ' aria-current="page"' : ''}>${label}</a>`).join('')}
                    </div>
                    <div class="landing-nav-actions public-nav-actions">
                        <button type="button" class="app-theme-toggle" data-app-theme-toggle aria-label="Đổi giao diện sáng tối">
                            <i class="bi bi-moon-stars app-theme-moon" aria-hidden="true"></i>
                            <i class="bi bi-sun app-theme-sun" aria-hidden="true"></i>
                        </button>
                        <a href="${signedIn ? '/' : '/login'}" class="public-action btn-login-nav">
                            ${signedIn ? 'Bảng điều khiển' : 'Đăng nhập'}
                        </a>
                    </div>
                </div>
            </nav>`;
        window.AppI18n?.apply?.(host);
    },

    renderNavigation() {
        const navContainer = document.getElementById('main-nav') || document.querySelector('.navbar-nav');
        if (!navContainer) return;
        navContainer.innerHTML = '';
        const mobileItems = document.getElementById('dashboard-mobile-nav-items');
        mobileItems?.replaceChildren();

        if (!this.currentUser) {
            this.addNavItem(navContainer, { id: 'home', icon: 'bi-house', text: 'Trang chủ', href: '/' });
            this.addNavItem(navContainer, { id: 'network', icon: 'bi-map', text: 'Mạng lưới', href: '/network-status' });
            this.addNavItem(navContainer, { id: 'blog', icon: 'bi-journal-text', text: 'Bài viết', href: '/blog' });
            this.addTools(navContainer);
            window.AppI18n?.apply?.(navContainer);
            return;
        }

        this.addGroup(navContainer, 'Operate');
        this.addNavItem(navContainer, { id: 'dashboard', icon: 'bi-grid-1x2-fill', text: 'Dashboard', href: '/', active: this.currentPage === 'dashboard' });
        this.addNavItem(navContainer, { id: 'map', icon: 'bi-map-fill', text: 'Station Map', href: '/?view=map', active: this.currentPage === 'map' });
        this.addNavItem(navContainer, { id: 'zalo', icon: 'bi-chat-dots-fill', text: 'Zalo Bot', href: '/zalo.html', active: this.currentPage === 'zalo' });

        if (this.currentUser?.role === 'admin') {
            this.addGroup(navContainer, 'Admin');
            this.addNavItem(navContainer, { id: 'operations', icon: 'bi-activity', text: 'Operations', href: '/operations.html', active: this.currentPage === 'operations' });
            this.addNavItem(navContainer, { id: 'security', icon: 'bi-shield-lock-fill', text: 'Security', href: '/security.html', active: this.currentPage === 'security' });
            this.addNavItem(navContainer, { id: 'api-keys', icon: 'bi-key-fill', text: 'API Keys', href: '/api-keys.html', active: this.currentPage === 'api-keys' });
        }

        if (this.currentUser?.role === 'admin' || (this.currentUser?.role === 'coordinator' && this.currentUser?.can_create_users)) {
            if (this.currentUser?.role !== 'admin') {
                this.addGroup(navContainer, 'Admin');
            }
            this.addNavItem(navContainer, { id: 'users', icon: 'bi-people-fill', text: 'Users', href: '/users.html', active: this.currentPage === 'users' });
        }

        if (this.currentUser?.role === 'admin' || this.currentUser?.can_view_rovers || this.currentUser?.permissions?.includes('view:rovers')) {
            this.addGroup(navContainer, 'System');
            this.addNavItem(navContainer, { id: 'rovers', icon: 'bi-hdd-network-fill', text: 'Rover & Caster', href: '/rovers-global.html', active: this.currentPage === 'rovers' });
        }

        this.addTools(navContainer);
        if (mobileItems) {
            for (const link of navContainer.querySelectorAll('.nav-link:not(#nav-dashboard, #nav-map)')) {
                const item = document.createElement('li');
                const shortcut = link.cloneNode(true);
                shortcut.removeAttribute('id');
                item.appendChild(shortcut);
                mobileItems.appendChild(item);
            }
            window.AppI18n?.apply?.(mobileItems);
        }
        window.AppI18n?.apply?.(navContainer);
    },

    addTools(container) {
        this.addGroup(container, 'Công cụ');
        this.addNavItem(container, { id: 'coordinates', icon: 'bi-crosshair', text: 'Chuyển tọa độ', href: '/coordinates', active: this.currentPage === 'coordinates' });
    },

    addGroup(container, label) {
        const li = document.createElement('li');
        li.className = 'nav-item ops-nav-group-label';
        li.textContent = label;
        container.appendChild(li);
    },

    addNavItem(container, { id, icon, text, href, active }) {
        const li = document.createElement('li');
        li.className = 'nav-item';
        const a = document.createElement('a');
        a.className = `nav-link ${active ? 'active' : ''}`;
        a.id = `nav-${id}`;
        a.href = href;
        a.setAttribute('aria-current', active ? 'page' : 'false');
        a.innerHTML = `<i class="bi ${icon}"></i><span>${text}</span>`;
        if (this.currentUser && typeof window.switchView === 'function' && document.getElementById('view-subpage')) {
            a.addEventListener('click', (event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                this.navigateInShell(id, href);
            });
        }
        li.appendChild(a);
        container.appendChild(li);
    },

    setActiveNavItem(id) {
        this.currentPage = id;
        for (const link of document.querySelectorAll('#main-nav .nav-link, #dashboard-mobile-nav-items .nav-link')) {
            const isActive = link.id === `nav-${id}` || link.getAttribute('href') === document.getElementById(`nav-${id}`)?.getAttribute('href');
            link.classList.toggle('active', isActive);
            link.setAttribute('aria-current', isActive ? 'page' : 'false');
        }
    },

    navigateInShell(id, href, pushHistory = true) {
        if (id === 'dashboard' || id === 'map') {
            window.switchView(id === 'map' ? 'map' : 'dashboard');
        } else {
            const frame = document.getElementById('ops-subpage-frame');
            if (frame && frame.getAttribute('src') !== href) {
                frame.classList.add('is-loading');
                frame.onload = () => frame.classList.remove('is-loading');
                frame.src = href;
            }
            window.switchView('subpage');
        }
        if (pushHistory) window.history.pushState({ spaPageId: id, href }, '', href);
        this.setActiveNavItem(id);
    },

    setupTopbar() {
        document.getElementById('coordinates-login')?.classList.toggle('d-none', !!this.currentUser);
        if (this.currentUser) document.getElementById('logout-btn')?.classList.remove('d-none');
        const userInfo = document.getElementById('user-info');
        if (userInfo && this.currentUser) {
            userInfo.textContent = `${this.currentUser.full_name || this.currentUser.username} (${String(this.currentUser.role || '').toUpperCase()})`;
        }

        if (userInfo && !document.getElementById('connection-status-pill')) {
            const pill = document.createElement('span');
            pill.id = 'connection-status-pill';
            pill.className = 'badge border me-2';
            pill.innerHTML = '<span class="ops-connection-dot online me-1"></span><span class="ops-connection-label">Connected</span>';
            userInfo.parentElement?.insertBefore(pill, userInfo);
        }

        const logoutBtn = document.getElementById('logout-btn');
        const actionsBar = logoutBtn?.parentElement;
        if (actionsBar && !actionsBar.querySelector('[data-app-theme-toggle]')) {
            const themeBtn = document.createElement('button');
            themeBtn.type = 'button';
            themeBtn.className = 'app-theme-toggle app-theme-toggle-desktop';
            themeBtn.dataset.appThemeToggle = '';
            themeBtn.setAttribute('aria-label', 'Đổi giao diện sáng tối');
            themeBtn.innerHTML = '<i class="bi bi-moon-stars app-theme-moon" aria-hidden="true"></i><i class="bi bi-sun app-theme-sun" aria-hidden="true"></i>';
            logoutBtn.before(themeBtn);
        }
    },

    setupLogoutButton() {
        const logoutBtn = document.getElementById('logout-btn');
        if (!logoutBtn) return;
        const freshBtn = logoutBtn.cloneNode(true);
        logoutBtn.parentNode.replaceChild(freshBtn, logoutBtn);
        freshBtn.addEventListener('click', async (event) => {
            event.preventDefault();
            const ok = await window.CorsUI.confirmAction({
                title: 'Logout',
                message: 'End this admin session?',
                confirmText: 'Logout',
                tone: 'danger'
            });
            if (ok) this.forceLogout('logout');
        });
    },

    forceLogout(reason = 'session_expired') {
        if (window.ApiClient?.forceLogout) {
            window.ApiClient.forceLogout(reason);
            return;
        }
        localStorage.removeItem('access_token');
        sessionStorage.removeItem('access_token');
        if (window.self !== window.top) {
            try {
                window.top.location.replace('/');
                return;
            } catch (_) {
                // Cross-origin or detached top frame; fall through to local redirect.
            }
        }
        if (window.location.pathname === '/' || this.isPublicRoute()) return;
        try {
            window.history.replaceState({}, '', '/');
        } catch (_) {}
        if (typeof window.switchView === 'function') {
            window.switchView('homepage');
            return;
        }
        window.location.assign('/');
    }
};

window.NavigationManager = NavigationManager;

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => NavigationManager.init(), { once: true });
} else {
    void NavigationManager.init();
}
