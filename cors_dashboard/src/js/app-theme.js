(() => {
    const root = document.documentElement;
    if (typeof window !== 'undefined' && window.self !== window.top) root.classList.add('is-embedded-page');
    const storageKey = 'aitogy_theme';
    const systemDark = matchMedia('(prefers-color-scheme: dark)');
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    let preference;
    let transition;
    let fallbackTimer;

    try {
        const saved = localStorage.getItem(storageKey);
        if (saved === 'light' || saved === 'dark') preference = saved;
    } catch (_) {
        // The theme still works when browser storage is unavailable.
    }

    function applyTheme() {
        root.dataset.bsTheme = preference ?? (systemDark.matches ? 'dark' : 'light');
    }

    applyTheme();
    systemDark.addEventListener('change', () => {
        if (!preference) applyTheme();
    });
    if (typeof window !== 'undefined') {
        window.addEventListener?.('storage', event => {
            if (event.key !== storageKey) return;
            preference = event.newValue === 'light' || event.newValue === 'dark' ? event.newValue : undefined;
            applyTheme();
        });
    }

    document.addEventListener('click', event => {
        const button = event.target.closest('[data-app-theme-toggle]');
        if (!button) return;

        transition?.skipTransition();
        preference = (preference ?? root.dataset.bsTheme) === 'light' ? 'dark' : 'light';
        const update = () => {
            applyTheme();
            try {
                localStorage.setItem(storageKey, preference);
            } catch (_) {
                // Keep the theme for the current page.
            }
        };

        button.closest('[popover]')?.hidePopover?.();
        if (document.startViewTransition && !reducedMotion.matches) {
            transition = document.startViewTransition(update);
        } else {
            if (!reducedMotion.matches) {
                root.classList.add('app-theme-changing');
                clearTimeout(fallbackTimer);
                fallbackTimer = setTimeout(() => root.classList.remove('app-theme-changing'), 240);
            }
            update();
        }
    });
})();
