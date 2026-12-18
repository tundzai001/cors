const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const [option, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length || (option !== undefined && option !== '--preview')) {
  throw new Error('Only --preview is supported; file paths are not accepted.');
}
const preview = option === '--preview';
const log = preview ? console.error : console.log;
const source = fs.readFileSync('cors_dashboard/src/js/security.js', 'utf8');
const table = {innerHTML:'', rows:[], appendChild(row){this.rows.push(row);}};
const history = {innerHTML:''};
const blacklist = {innerHTML:'', rows:[], appendChild(row){this.rows.push(row);}};
const scope = {Date, Math, tempBlockedTableBody:table, blacklistTableBody:blacklist, document:{createElement:()=>({innerHTML:''}),getElementById:()=>history}};
vm.createContext(scope);
vm.runInContext(source.slice(source.indexOf('function escapeHtml'), source.indexOf('{\n    function formatRelativeTime')),scope);
vm.runInContext(source.slice(source.indexOf('    function renderTemporaryBlocksTable'),source.indexOf('    function renderSuspiciousIPs')),scope);
vm.runInContext(source.slice(source.indexOf('    function renderBlacklistTable'),source.indexOf('    function renderTemporaryBlocksTable')),scope);
scope.renderBlacklistTable([{ip:'192.0.2.1',blocked_at:1792300000,reason:'Auto <scan>',nginx_reload_requested:true}]);
assert(blacklist.rows[0].innerHTML.includes('Vĩnh viễn · đến khi mở chặn'));
assert(blacklist.rows[0].innerHTML.includes('đã gửi lệnh cập nhật Nginx'));
assert(blacklist.rows[0].innerHTML.includes('Auto &lt;scan&gt;'));
scope.renderBlacklistTable([{ip:'192.0.2.2'}]);
assert(blacklist.rows[1].innerHTML.includes('Chưa có thời điểm (lệnh cũ)'));
scope.renderTemporaryBlocksTable([{ip:'192.0.2.1',remaining_seconds:2,reason:'HTTP <limit>'}]);
assert(table.rows[0].innerHTML.includes('2s'), 'Short blocks show seconds, not a rounded minute');
assert(table.rows[0].innerHTML.includes('&lt;limit&gt;'), 'Block reasons remain escaped');
scope.renderBlockHistory([{ip:'192.0.2.1',source:'http_rate_limit',reason:'HTTP <limit>',last_seen:1000,count:4,blocked_until:1002}]);
assert(history.innerHTML.includes('192.0.2.1'), 'Expired short block remains visible in history');
assert(history.innerHTML.includes('Giới hạn HTTP'));
assert(history.innerHTML.includes('&lt;limit&gt;'));
const sessionsTable = {innerHTML:''};
const sessionsBadge = {textContent:''};
scope.document.getElementById = id => id === 'active-sessions-badge' ? sessionsBadge : sessionsTable;
vm.runInContext(source.slice(source.indexOf('    function formatRelativeTime'), source.indexOf('document.addEventListener')), scope);
vm.runInContext(source.slice(source.indexOf('    function renderActiveSessions'), source.indexOf('    function renderBlockedDevices')), scope);
scope.renderActiveSessions([]);
assert.equal(sessionsBadge.textContent, '0 phiên đang hoạt động');
scope.renderActiveSessions([], 'Network unavailable');
assert.equal(sessionsBadge.textContent, 'Chưa xác định', 'An unavailable feed must not pretend nobody is online');
scope.renderActiveSessions([{username:'viewer', role:'viewer', created_at:Date.now()/1000, last_active_at:Date.now()/1000}]);
assert.equal(sessionsBadge.textContent, '1 phiên đang hoạt động');
assert(sessionsTable.innerHTML.includes('Vừa xong'));
scope.renderActiveSessions([{username:'old-viewer', role:'viewer', created_at:1000, last_active_at:1001, is_revoked:true}], null, true);
assert(sessionsTable.innerHTML.includes('Đã thu hồi'));
assert(!sessionsTable.innerHTML.includes('revoke-session-btn'), 'Revoked historical sessions have no live revoke action');
scope.renderActiveSessions([], null, true);
assert(sessionsTable.innerHTML.includes('Chưa có lịch sử đăng nhập'));
const phone = JSON.parse(fs.readFileSync('scripts/fixtures/session-devices.json', 'utf8'))[0];
scope.renderActiveSessions([{username:'viewer', role:'viewer', device_name:phone.expected, user_agent:phone.ua, created_at:Date.now()/1000, last_active_at:Date.now()/1000}]);
assert(sessionsTable.innerHTML.includes('iPhone · iOS · Safari'));
assert(sessionsTable.innerHTML.includes('bi-phone'), 'iPhone sessions use a phone icon');
if (preview) process.stdout.write(`<html lang="vi" data-bs-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css"><style>${fs.readFileSync('cors_dashboard/frontend/css/dist/ops-ui.min.css','utf8')}</style><body class="ops-admin-page" style="padding:32px;background:#0b101a;color:#eef4ff"><main><h1>Security · Lượt chặn gần đây</h1><p>Lượt chặn vẫn hiển thị sau khi hết hạn.</p><div class="table-responsive"><div class="table-responsive"><table class="table ops-table"><thead><tr><th>Lần cuối</th><th>IP</th><th>Nguồn chặn</th><th>Lý do</th><th>Số lượt</th></tr></thead><tbody>${history.innerHTML}</tbody></table></div></div><h2>Đang chặn tạm thời</h2><div class="table-responsive"><table class="table ops-table"><thead><tr><th>IP</th><th>Còn lại</th><th>Lý do</th><th>Thao tác</th></tr></thead><tbody>${table.rows[0].innerHTML}</tbody></table></div><h2>Danh sách IP bị chặn vĩnh viễn</h2><p>Nginx: đã gửi cập nhật danh sách chặn</p><div class="table-responsive"><div class="table-responsive"><table class="table ops-table"><thead><tr><th>IP</th><th>Bắt đầu / thời hạn</th><th>Lý do / tầng chặn</th><th>Thao tác</th></tr></thead><tbody>${blacklist.rows.map(row=>'<tr>'+row.innerHTML+'</tr>').join('')}</tbody></table></div></div><h2>Thiết bị đăng nhập</h2><div class="table-responsive"><table class="table ops-table"><tbody>${sessionsTable.innerHTML}</tbody></table></div></main></body></html>`);


const metrics = new Map();
scope.document.getElementById = id => {
    if (!metrics.has(id)) metrics.set(id, {textContent:'',className:''});
    return metrics.get(id);
};
scope.updateThreatLevel = () => {};
vm.runInContext(source.slice(source.indexOf('    function updateDashboardMetrics'),source.indexOf('    function renderBlacklistTable')),scope);
scope.updateDashboardMetrics({blocked_ips_count:2,permanent_blacklist_count:17,total_ips_tracked:6,attack_mode:false},{firewall_enabled:true,vpn_detection_enabled:true,pattern_analysis_enabled:true});
assert.equal(metrics.get('system-status-badge').textContent,'Đang bảo vệ','Historical bans do not imply an active attack');
assert.equal(metrics.get('permanent-blacklist-count').textContent,17);
scope.updateDashboardMetrics({blocked_ips_count:0,permanent_blacklist_count:0,total_ips_tracked:1,attack_mode:true},{firewall_enabled:true,vpn_detection_enabled:true,pattern_analysis_enabled:true});
assert.equal(metrics.get('system-status-badge').className,'badge bg-danger','Active attacks remain visible');

log('PASS: block history, escaped rendering, session controls and protection status');
