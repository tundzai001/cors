document.addEventListener('DOMContentLoaded', async () => {
    const status = document.getElementById('access-status');
    try {
        const user = await window.ApiClient.requireAuthenticatedPage();
        if (!user) return;
        if (user.role !== 'admin') throw new Error('Chỉ quản trị viên được truy cập trang API Keys.');
        window.location.replace('/api/admin/api-keys/page');
    } catch (error) {
        status.textContent = error.message;
        status.setAttribute('aria-busy', 'false');
    }
});
