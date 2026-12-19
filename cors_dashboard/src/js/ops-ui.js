(() => {
'use strict';

function formatDistance(meters) {
    const value = Number(meters || 0);
    if (!Number.isFinite(value)) return '--';
    if (value < 1000) return `${Math.round(value)} m`;
    return `${(value / 1000).toFixed(value < 10000 ? 1 : 0)} km`;
}

function formatSpeed(bitsPerSecond) {
    const value = Number(bitsPerSecond || 0);
    if (!Number.isFinite(value) || value <= 0) return '0 bps';
    if (value < 1000) return `${Math.round(value)} bps`;
    if (value < 1000000) return `${(value / 1000).toFixed(value < 10000 ? 1 : 0)} kbps`;
    return `${(value / 1000000).toFixed(value < 10000000 ? 2 : 1)} Mbps`;
}

function formatTime(value) {
    if (!value) return '--';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString();
}

function createElement(document, tag, className, text) {
    const element = document.createElement(tag);
    element.className = className;
    if (text !== undefined) element.textContent = String(text ?? '');
    return element;
}

function createCorsUI(document, getBootstrap) {
    const statusMap = {
        online: { key: 'online', label: 'Online', color: '#22c55e', className: 'bg-success' },
        streaming: { key: 'online', label: 'Online', color: '#22c55e', className: 'bg-success' },
        sleep: { key: 'sleep', label: 'Sleep', color: '#06b6d4', className: 'bg-info' },
        offline: { key: 'offline', label: 'Offline', color: '#ef4444', className: 'bg-danger' },
        locked: { key: 'locked', label: 'Locked', color: '#94a3b8', className: 'bg-secondary' },
        unprovisioned: { key: 'locked', label: 'Unprovisioned', color: '#94a3b8', className: 'bg-secondary' },
        starting: { key: 'sleep', label: 'Starting', color: '#f59e0b', className: 'bg-warning text-dark' },
        configuring: { key: 'sleep', label: 'Configuring', color: '#0ea5e9', className: 'bg-primary' },
        rover: { key: 'rover', label: 'Rover', color: '#0ea5e9', className: 'bg-primary' }
    };

    function getStatusMeta(status) {
        const key = String(status || 'offline').toLowerCase();
        return statusMap[key] || { key, label: key ? key.replaceAll('_', ' ') : 'Unknown', color: '#64748b', className: 'bg-secondary' };
    }

    function getToastContainer() {
        let container = document.getElementById('toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'toast-container';
        }
        const parent = document.querySelector('dialog[open]') || document.body;
        if (container.parentElement !== parent) parent.appendChild(container);
        if (parent.tagName === 'DIALOG') parent.addEventListener('close', () => document.body.appendChild(container), { once: true });
        container.className = 'toast-container ops-toast-container position-fixed top-0 end-0 p-3';
        container.style.zIndex = '1100';
        return container;
    }

    function showToast(type, message) {
        const normalizedType = ['success', 'danger', 'warning', 'info'].includes(type) ? type : 'info';
        const container = getToastContainer();
        const toastEl = createElement(document, 'div', `toast ops-toast ${normalizedType}`);
        toastEl.setAttribute('role', 'alert');
        const layout = createElement(document, 'div', 'd-flex align-items-center');
        const content = createElement(document, 'div', 'toast-body', message ?? '');
        const close = createElement(document, 'button', 'btn-close btn-close-white me-2 m-auto');
        close.type = 'button';
        close.setAttribute('data-bs-dismiss', 'toast');
        close.setAttribute('aria-label', 'Đóng thông báo');
        layout.appendChild(content);
        layout.appendChild(close);
        toastEl.appendChild(layout);
        container.appendChild(toastEl);
        const { Toast } = getBootstrap();
        const toast = new Toast(toastEl, { delay: 5000 });
        toast.show();
        toastEl.addEventListener('hidden.bs.toast', () => toastEl.remove());
    }

    function confirmAction(options = {}) {
        const title = options.title || 'Confirm action';
        const message = options.message || 'Continue?';
        const confirmText = options.confirmText || 'Confirm';
        const cancelText = options.cancelText || 'Cancel';
        const confirmButtonClass = options.tone === 'danger' ? 'btn-danger' : 'btn-primary';

        return new Promise((resolve) => {
            const backdrop = createElement(document, 'div', 'ops-confirm-backdrop');
            const dialog = createElement(document, 'div', 'ops-confirm');
            dialog.setAttribute('role', 'dialog');
            dialog.setAttribute('aria-modal', 'true');
            const heading = createElement(document, 'div', 'ops-confirm-head', title);
            const body = createElement(document, 'div', 'ops-confirm-body', message);
            const actions = createElement(document, 'div', 'ops-confirm-actions');
            const cancel = createElement(document, 'button', 'btn btn-outline-secondary ops-confirm-cancel', cancelText);
            const confirm = createElement(document, 'button', `btn ${confirmButtonClass} ops-confirm-ok`, confirmText);
            cancel.type = 'button';
            confirm.type = 'button';
            actions.appendChild(cancel);
            actions.appendChild(confirm);
            dialog.appendChild(heading);
            dialog.appendChild(body);
            dialog.appendChild(actions);
            backdrop.appendChild(dialog);
            const done = (value) => {
                backdrop.remove();
                resolve(value);
            };
            backdrop.addEventListener('click', (event) => {
                if (event.target === backdrop || event.target.closest('.ops-confirm-cancel')) done(false);
                if (event.target.closest('.ops-confirm-ok')) done(true);
            });
            document.addEventListener('keydown', function onKey(event) {
                if (!document.body.contains(backdrop)) {
                    document.removeEventListener('keydown', onKey);
                    return;
                }
                if (event.key === 'Escape') {
                    document.removeEventListener('keydown', onKey);
                    done(false);
                }
            });
            document.body.appendChild(backdrop);
            confirm.focus();
        });
    }

    return {
        getStatusMeta,
        formatDistance,
        formatSpeed,
        formatTime,
        showToast,
        confirmAction
    };
}

if (typeof module === 'object' && module.exports) module.exports = createCorsUI;
else window.CorsUI = createCorsUI(document, () => globalThis.bootstrap);
})();
