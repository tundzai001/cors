const cachePrefix = 'aitogy-base-offline-';
const cacheName = cachePrefix + 'v1';
const offlinePage = '/base-offline';
const offlineArt = '/assets/img/landing-terrain.svg?base-offline=1';

self.addEventListener('install', event => {
    event.waitUntil(installOfflinePage());
});

async function installOfflinePage() {
    const cache = await caches.open(cacheName);
    // Only the signed-out, static fallback and its illustration are saved.
    const requests = [offlinePage, offlineArt].map(path =>
        new Request(path, { credentials: 'omit', redirect: 'error', cache: 'reload' })
    );
    await cache.addAll(requests);
    await self.skipWaiting();
}

self.addEventListener('activate', event => {
    event.waitUntil(activateOfflinePage());
});

async function activateOfflinePage() {
    const keys = await caches.keys();
    await Promise.all(keys
        .filter(key => key.startsWith(cachePrefix) && key !== cacheName)
        .map(key => caches.delete(key)));
    await self.clients.claim();
}

async function loadHomepage(request) {
    let response;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
        response = await fetch(request, { signal: controller.signal });
        if (response.status < 500) return response;
    } catch {
        // Network loss and timeouts use the same static fallback.
    } finally {
        clearTimeout(timeout);
    }
    const cached = await caches.match(offlinePage, { cacheName });
    if (!cached) {
        return response ?? new Response('Hệ thống đang bảo trì. Vui lòng thử lại sau.', { status: 503 });
    }
    const headers = new Headers({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': '60',
        'X-Robots-Tag': 'noindex',
    });
    const policy = cached.headers.get('Content-Security-Policy');
    if (policy) headers.set('Content-Security-Policy', policy);
    return new Response(cached.body, { status: 503, headers });
}

self.addEventListener('fetch', event => {
    const { request } = event;
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== self.location.origin) return;
    if (request.mode === 'navigate' && url.pathname === '/') {
        event.respondWith(loadHomepage(request));
    } else if (request.destination === 'image' && url.pathname + url.search === offlineArt) {
        event.respondWith(caches.match(offlineArt, { cacheName }).then(cached => cached ?? fetch(request)));
    }
});
