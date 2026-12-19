// Shared RF telemetry decoding and presentation helpers.
(() => {
'use strict';

function getAutomaticRfAssessment(device, live = true, now = Date.now() / 1000) {
    const report = device?.gnss_rf_monitor;
    if (device?.detected_chip_type !== 'Unicorecomm' && device?.gnss_receiver?.itfm_supported === false && report?.source !== 'ubx_sec_sig')
        return {tone:'secondary',title:'Chờ dữ liệu SEC-SIG',report:null};
    const received = Number(device?.server_received_at || device?.timestamp);
    const age = report?.age_seconds + (Number.isFinite(received) ? Math.max(0, now - received) : 0);
    if (!report || !['ubx_mon_rf','unicore_rf','ubx_sec_sig'].includes(report.source)
        || !['sample_count','warning_samples','critical_samples','episodes','coincident_cno_drops','quality_comparisons'].every(key => Number.isInteger(report[key]) && report[key] >= 0 && report[key] <= 120)
        || typeof report.age_seconds !== 'number' || !Number.isFinite(age) || age < 0)
        return {tone:'secondary',title:'Chờ dữ liệu RF',report:null};
    if (!live || age > 45 || report.current_severity == null)
        return {tone:'warning',title:'Tạm thiếu mẫu RF',report};
    if (report.sample_count < 3) return {tone:'info',title:'Đang thu mẫu',report};
    let title = 'Không có cảnh báo trong các mẫu đã thu';
    if (report.warning_samples) title = 'Có cảnh báo RF';
    if (report.coincident_cno_drops) title = 'Cảnh báo RF kèm C/N₀ giảm';
    return {tone:report.warning_samples ? 'warning' : 'info',report,title};
}

function getRfMonitorWindow(device, live = true, now = Date.now() / 1000) {
    const assessment = getAutomaticRfAssessment(device, live, now), report = assessment.report;
    if (!report) return {...assessment, elapsed:0, age:null, samples:[]};
    const received = Number(device.server_received_at || device.timestamp);
    const age = report.age_seconds + (Number.isFinite(received) ? Math.max(0, now - received) : 0);
    const duration = typeof report.observed_seconds === 'number' ? report.observed_seconds : report.last_sample_at - report.first_sample_at;
    const fixed = report.window_mode === 'fixed' && Number.isFinite(report.window_started_at) && report.window_ends_at - report.window_started_at === 600;
    const progress = fixed && live && age <= 45 ? now - report.window_started_at : duration;
    const elapsed = Number.isFinite(progress) ? Math.max(0,Math.min(600,progress)) : 0;
    const samples = Array.isArray(report.samples) && report.samples.length <= 120 ? report.samples.filter(sample =>
        Array.isArray(sample) && [3,7].includes(sample.length) && typeof sample[0] === 'number' && Number.isFinite(sample[0]) && sample[0] >= 0 && sample[0] + age <= 600
        && [0,1,2].includes(sample[1]) && (sample[2] === null || typeof sample[2] === 'number' && Number.isFinite(sample[2]))
        && (sample.length === 3 || [sample[3],sample[4]].every(value=>Number.isInteger(value)&&value>=0&&value<=128)
            && sample.slice(5).every(value=>value===null||typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=255))) : [];
    return {...assessment,elapsed,age,samples,fixed};
}

function getRfMonitorHistory(report) {
    const rows = report?.history_24h?.hours;
    const stamp = report?.history_24h?.last_sample_at;
    if (typeof stamp !== 'number' || !Number.isFinite(stamp) || stamp <= 0 || !Array.isArray(rows) || rows.length > 25) return [];
    return rows.filter(row=>Array.isArray(row)&&row.length===7&&Number.isInteger(row[0])&&row[0]>0
        &&row.slice(1,6).every(value=>Number.isInteger(value)&&value>=0&&value<=20000)
        &&row[2]<=row[1]&&row[3]<=row[2]&&row[4]<=row[2]&&row[5]<=row[1]
        &&(row[6]===null||typeof row[6]==='number'&&Number.isFinite(row[6])&&Math.abs(row[6])<=255));
}

function getRfDiagnostic(device, field, live = true, now = Date.now() / 1000) {
    const snapshot = device?.[field], spectrum = field === 'gnss_spectrum';
    if (!live || !snapshot?.source || snapshot.source !== (spectrum ? 'ubx_mon_span' : 'ubx_mon_rf')
        || typeof snapshot.payload_b64 !== 'string' || snapshot.payload_b64.length > 1456
        || typeof snapshot.age_seconds !== 'number') return null;
    const received = Number(device.server_received_at || device.timestamp);
    const age = snapshot.age_seconds + (Number.isFinite(received) ? Math.max(0, now - received) : 0);
    if (!Number.isFinite(age) || age < 0 || age > 45) return null;
    try {
        const bytes = Uint8Array.from(atob(snapshot.payload_b64), c => c.codePointAt(0));
        const stride = spectrum ? 272 : 24;
        if (bytes.length < 4 || bytes[0] !== 0 || bytes[1] < 1 || bytes[1] > 4
            || bytes.length !== 4 + bytes[1] * stride) return null;
        const view = new DataView(bytes.buffer), blocks = [];
        for (let o = 4; o < bytes.length; o += stride) {
            if (spectrum) {
                const span = view.getUint32(o + 256, true), resolution = view.getUint32(o + 260, true);
                const center = view.getUint32(o + 264, true);
                if (!span || !resolution || !center) return null;
                blocks.push({bins: Array.from(bytes.slice(o, o + 256)), span, resolution, center, pga: bytes[o + 268]});
            } else {
                const id = bytes[o], agc = view.getUint16(o + 14, true);
                blocks.push({id, index: blocks.length, agc_valid: agc <= 8191, jamming: bytes[o + 1] & 3, antenna: bytes[o + 2], power: bytes[o + 3],
                    noise: view.getUint16(o + 12, true), agc, cw: bytes[o + 16]});
            }
        }
        return {source: snapshot.source, age_seconds: age, blocks};
    } catch (error) {
        console.debug('RF spectrum telemetry is malformed:', error?.message);
        return null;
    }
}

function getSecurityDiagnostic(device, field = 'gnss_security', live = true, now = Date.now() / 1000) {
    const raw = device?.[field], log = field === 'gnss_security_log';
    const received = Number(device?.server_received_at || device?.timestamp);
    const age = raw?.age_seconds + (Number.isFinite(received) ? Math.max(0, now - received) : 0);
    if (!live || raw?.source !== (log ? 'ubx_sec_siglog' : 'ubx_sec_sig') || typeof raw.age_seconds !== 'number' || !Number.isFinite(age) || age < 0 || age > 45) return null;
    if (raw.error) return {error:String(raw.error).slice(0,160),age_seconds:age};
    if (typeof raw.payload_b64 !== 'string' || raw.payload_b64.length > (log ? 184 : 92)) return null;
    try {
        const bytes = Uint8Array.from(atob(raw.payload_b64), c=>c.codePointAt(0)), view = new DataView(bytes.buffer);
        if (log) {
            if (bytes.length < 8 || bytes[0] !== 1 || bytes[1] > 16 || bytes.length !== 8 + bytes[1]*8) return null;
            return {age_seconds:age,events:Array.from({length:bytes[1]},(_,i)=>{const o=8+i*8;return {elapsed_seconds:view.getUint32(o,true),detection:bytes[o+4],event:bytes[o+5]};})};
        }
        if (bytes.length < 4 || bytes[0] !== 2 || bytes[3] > 16 || bytes.length !== 4 + bytes[3]*4) return null;
        const flags=bytes[1], jam=(flags>>1)&3, spoof=(flags>>4)&7, frequencies=[];
        if (jam > 2 || spoof > 3) return null;
        for(let o=4;o<bytes.length;o+=4){const value=view.getUint32(o,true),khz=value&0xffffff;
            if(!khz || frequencies.some(row=>row.khz===khz))return null;
            frequencies.push({khz,jammed:Boolean(value&0x1000000)});
        }
        return {age_seconds:age,jam_enabled:Boolean(flags&1),jam_state:jam,spoof_enabled:Boolean(flags&8),spoof_state:spoof,frequencies};
    } catch (error) {
        console.debug('GNSS security telemetry is malformed:', error?.message);
        return null;
    }
}

function getReceiverDiagnostic(device, live = true, now = Date.now() / 1000) {
    const raw = device?.gnss_receiver;
    const received = Number(device?.server_received_at || device?.timestamp);
    const age = raw?.age_seconds + (Number.isFinite(received) ? Math.max(0, now - received) : 0);
    if (!live || raw?.source !== 'ubx_mon_ver' || typeof raw.age_seconds !== 'number' || !Number.isFinite(age) || age < 0 || age > 45) return null;
    const result = {age_seconds:age, itfm_enabled:typeof raw.itfm_enabled === 'boolean' ? raw.itfm_enabled : null,
        jamming_sensitivity_high:typeof raw.jamming_sensitivity_high === 'boolean' ? raw.jamming_sensitivity_high : null,
        sensitivity_error:typeof raw.sensitivity_error === 'string' ? raw.sensitivity_error.slice(0,160) : null,
        error:typeof raw.error === 'string' ? raw.error.slice(0,160) : null,
        itfm_error:typeof raw.itfm_error === 'string' ? raw.itfm_error.slice(0,160) : null};
    try {
        if (typeof raw.payload_b64 !== 'string' || raw.payload_b64.length > 696) return result;
        const bytes = atob(raw.payload_b64);
        if (bytes.length < 40 || bytes.length > 520 || (bytes.length - 40) % 30) return {...result,error:'Phản hồi MON-VER không hợp lệ.'};
        const text = (start, length) => bytes.slice(start,start+length).split('\0')[0].trim();
        const extensions = [];
        for (let i=40; i<bytes.length; i+=30) extensions.push(text(i,30));
        const fields = [text(0,30),text(30,10),...extensions];
        if (!fields[0] || fields.some(value=>/[^\x20-\x7e]/.test(value))) return {...result,error:'Phản hồi MON-VER không hợp lệ.'};
        const extension = key => extensions.find(value=>value.startsWith(key+'='))?.slice(key.length+1) || null;
        return {...result,itfm_supported:!['HPG 1.50','HPG 1.51'].includes(extension('FWVER')),software:fields[0],hardware:fields[1],firmware:extension('FWVER'),protocol:extension('PROTVER'),model:extension('MOD'),extensions};
    } catch (error) {
        console.debug('Receiver MON-VER payload is malformed:', error?.message);
        return {...result,error:'Phản hồi MON-VER không hợp lệ.'};
    }
}

function getReceiverVersionRows(receiver) {
    if (!receiver?.software) return [];
    const extensions = receiver.extensions || [];
    const rom = extensions.find(value=>/^ROM BASE\s+/.test(value));
    return [
        {key:'software',label:'Phần mềm lõi (swVersion)',value:receiver.software},
        {key:'hardware',label:'Phần cứng (hwVersion)',value:receiver.hardware || 'Chip không trả trường này'},
        {key:'rom',label:'ROM BASE',value:rom ? rom.replace(/^ROM BASE\s+/, '') : 'Chip không trả trường này'},
        ...extensions.map((value,index)=>({key:`extension-${value}`,label:`extension[${index}]`,value:value || '(trống)'}))
    ];
}

function getInterferenceConfigStatus(device, receiver) {
    if (receiver?.itfm_supported === false) return {desired:null,label:'Firmware này không hỗ trợ công tắc ITFM cũ.',tone:'text-muted'};
    const config = device?.base_config;
    if (!config?.base_setup_method) return {desired:null, label:'Chưa lưu cấu hình BASE', tone:'text-muted'};
    const desired = config.gnss_options?.interference_detection_enabled !== false;
    if (typeof receiver?.itfm_enabled !== 'boolean' || receiver.itfm_error)
        return {desired,label:receiver?.itfm_error ? 'Lỗi đọc trạng thái chip' : 'Chưa xác minh',tone:'text-warning'};
    return {desired, label:receiver.itfm_enabled === desired ? 'Khớp trạng thái đang chạy' : 'Không khớp cấu hình đã lưu',
        tone:receiver.itfm_enabled === desired ? 'text-success' : 'text-warning'};
}

function getUnicoreRfDiagnostic(device, live = true, now = Date.now() / 1000) {
    const snapshot = device?.gnss_rf;
    if (!live || snapshot?.source !== 'unicore_rf') return null;
    const received = Number(device.server_received_at || device.timestamp);
    const fresh = value => {
        const age = value?.age_seconds + (Number.isFinite(received) ? Math.max(0, now - received) : 0);
        return typeof value?.age_seconds === 'number' && Number.isFinite(age) && age >= 0 && age <= 45
            ? {...value, age_seconds: age} : null;
    };
    let agc = fresh(snapshot.agc), jamming = fresh(snapshot.jamming);
    if (agc?.source !== 'unicore_agca' || !Array.isArray(agc.values) || agc.values.length !== 10
        || !agc.values.every(value => Number.isInteger(value) && value >= -1 && value <= 255)) agc = null;
    let count = 0;
    if (jamming?.source === 'unicore_jamstatusa') count = 1;
    if (jamming?.source === 'unicore_freqjamstatusa') count = 3;
    if (!count || !Array.isArray(jamming.ratios) || !Array.isArray(jamming.flags)
        || jamming.ratios.length !== count || jamming.flags.length !== count
        || !jamming.ratios.every(value => Number.isInteger(value) && value >= 0 && value <= 255)
        || !jamming.flags.every(value => Number.isInteger(value) && value >= 0 && value <= 2)) jamming = null;
    return agc || jamming ? {source:'unicore_rf', agc, jamming} : null;
}

function getRfReadError(device, rf, live = true, now = Date.now() / 1000) {
    if (!live || device?.gnss_rf?.source !== 'ubx_mon_rf') return null;
    const raw = device.gnss_rf, error = raw.last_error || (raw.state === 'read_error' ? raw : null);
    const received = Number(device.server_received_at || device.timestamp);
    const fresh = value => typeof value?.age_seconds === 'number' && Number.isFinite(value.age_seconds)
        && value.age_seconds >= 0 && value.age_seconds + (Number.isFinite(received) ? Math.max(0, now - received) : 0) <= 45;
    if (error && fresh(error)) return {error_kind: error.error_kind, error: String(error.error || 'Lỗi truy vấn RF').slice(0,160)};
    if (!rf && typeof raw.payload_b64 === 'string' && fresh(raw))
        return {error_kind:'invalid_response', error:'Có phản hồi RF nhưng giao diện không giải mã được.'};
    return null;
}

function getSensitivityLabel(value) {
    if (value === null) return 'Chưa đọc được';
    return value ? 'Cao' : 'Thường';
}

function getInterferenceDesiredLabel(value) {
    if (value === null) return 'Chưa có';
    return value ? 'Bật' : 'Tắt';
}

function getInterferenceReadbackLabel(value) {
    if (value === true) return 'Đang bật';
    if (value === false) return 'Đang tắt';
    return 'Chưa đọc được';
}

function getRfBlockLabel(block, blocks, receiver = null) {
    const unique = blocks.filter(other => other.id === block.id).length === 1;
    if (unique && block.id === 0) return 'L1';
    if (unique && block.id === 1) {
        if (receiver?.model === 'ZED-F9P' && receiver?.firmware === 'HPG 1.51') return 'L2';
        return 'L2/L5';
    }
    return `RF ${block.index + 1} (ID ${block.id})`;
}

function getRfFigureLabel(index, receiver) {
    if (index === 0) return 'L1';
    if (index === 1 && receiver?.model === 'ZED-F9P' && receiver?.firmware === 'HPG 1.51') return 'L2';
    if (index === 1) return 'L2 / L5';
    return `RF ${index}`;
}

function getRfDifferenceText(previous, difference) {
    if (!previous) return 'Giữ mẫu hiện tại để so sánh thay đổi phổ.';
    if (!difference) return 'Mốc khác mức khuếch đại; giữ mẫu mới để so sánh.';
    const sign = difference.median > 0 ? '+' : '';
    return `So với mốc: trung vị ${sign}${difference.median} mức thô · Đỉnh hiện tại ${difference.peak}/255`;
}

function getRfReadErrorReason(errorKind) {
    if (errorKind === 'timeout') return 'Agent đã hỏi MON-RF nhưng không nhận được phản hồi đúng hạn.';
    if (errorKind === 'invalid_response') return 'Có phản hồi nhưng bộ đọc từ chối dữ liệu RF.';
    return 'Lần đọc MON-RF gần nhất bị lỗi.';
}

function unknownRfAssessment(reason, next) {
    return {tone: 'warning', title: 'Chưa đủ dữ liệu kết luận', reason, next};
}

function getSecurityRfAssessment(security) {
    if (!security || security.error) {
        const reason = security?.error ? 'Lần đọc SEC-SIG chưa thành công.' : 'Đang chờ trạng thái nhiễu và giả mạo tín hiệu từ chip.';
        return unknownRfAssessment(reason, 'Pi tự đọc lại SEC-SIG; chưa có phản hồi mới để kết luận.');
    }
    if (security.spoof_enabled && security.spoof_state >= 2) {
        return {
            tone: 'danger',
            title: security.spoof_state === 3 ? 'Chip xác nhận giả mạo tín hiệu' : 'Chip nghi ngờ giả mạo tín hiệu',
            reason: 'Cảnh báo từ SEC-SIG; xem nhật ký sự kiện và trạng thái nhiễu bên dưới.',
            next: 'Đối chiếu nguồn tín hiệu và tọa độ trước khi dùng kết quả đo.',
        };
    }
    if (security.jam_enabled && security.jam_state === 2) {
        return {
            tone: 'warning',
            title: 'Chip báo nhiễu ảnh hưởng thu tín hiệu',
            reason: 'SEC-SIG báo nhiễu ảnh hưởng khả năng bám tín hiệu. Các tần số bị ảnh hưởng được liệt kê bên dưới.',
            next: 'Theo dõi các đợt tiếp theo và mức C/N₀. Cảnh báo không xác định thiết bị phát gây nhiễu.',
        };
    }
    if (!security.jam_enabled || !security.spoof_enabled || security.jam_state === 0 || security.spoof_state === 0) {
        return unknownRfAssessment(
            'Chip chưa có kết luận đầy đủ hoặc một bộ phát hiện đang tắt.',
            'Xem riêng trạng thái nhiễu và giả mạo bên dưới; Pi tiếp tục thu mẫu.'
        );
    }
    return {
        tone: 'info',
        title: 'Chip chưa báo nhiễu hoặc giả mạo',
        reason: 'SEC-SIG hiện không báo bất thường trong hai bộ phát hiện.',
        next: 'Xem lịch sử để kiểm tra những thời điểm khác; trạng thái này không xác minh độ đúng tọa độ Base.',
    };
}

function getUnicoreRfAssessment(um) {
    if (!um?.jamming) {
        const reason = um?.agc ? 'UM mới có AGC; chưa có chỉ báo nhiễu CW.' : 'Chưa nhận được chỉ báo nhiễu CW từ UM.';
        return unknownRfAssessment(reason, 'AGC đơn lẻ không đủ để phân loại nhiễu. Cần phản hồi JAMSTATUS hoặc FREQJAMSTATUS.');
    }
    const severity = Math.max(...um.jamming.flags);
    const severityDetails = {
        2: {tone: 'danger', title: 'Chip báo nhiễu CW mạnh'},
        1: {tone: 'warning', title: 'Chip báo có nhiễu CW'},
        0: {tone: 'info', title: 'Chưa ghi nhận nhiễu CW'},
    }[severity] || {tone: 'info', title: 'Chưa ghi nhận nhiễu CW'};
    const next = severity
        ? 'Giữ mẫu hiện tại, thử tách nguồn phát của mình khỏi anten rồi so sánh lại.'
        : 'Kết quả chỉ áp dụng cho nhiễu CW lúc đọc; nếu đo vẫn lệch, tiếp tục kiểm tra tọa độ, hệ quy chiếu và chiều cao anten.';
    return {...severityDetails, reason: 'Kết quả từ cờ cảnh báo CW của UM, không suy ra từ AGC hay hình phổ.', next};
}

function getUbxUnknownJammingAssessment(receiver) {
    if (receiver?.itfm_enabled === false) {
        return unknownRfAssessment(
            'Chip xác nhận bộ phát hiện nhiễu đang tắt (CFG-ITFM-ENABLE = 0).',
            'Bật Phát hiện nhiễu GNSS trong cấu hình BASE rồi bấm Áp dụng cấu hình BASE.'
        );
    }
    if (receiver?.itfm_enabled === true) {
        return unknownRfAssessment(
            'Bộ phát hiện nhiễu đang bật, nhưng MON-RF vẫn trả trạng thái chưa xác định.',
            'Đối chiếu firmware chip và giữ mẫu RF; không coi cờ 0 là trạm sạch nhiễu.'
        );
    }
    return unknownRfAssessment(
        'MON-RF trả trạng thái chưa xác định; chưa đọc được cấu hình bộ phát hiện nhiễu.',
        'Cần phản hồi MON-VER và cấu hình ITFM để phân biệt phiên bản và trạng thái bật/tắt.'
    );
}

function getUbxRfAssessment(rf, receiver) {
    if (!rf) {
        return unknownRfAssessment(
            'Chưa có MON-RF hợp lệ. Có phổ MON-SPAN cũng chưa thay thế được trạng thái cảnh báo.',
            'Kiểm tra phản hồi MON-RF; giữ mẫu phổ để so sánh trước/sau khi đổi vị trí anten hoặc tắt thiết bị phát của mình.'
        );
    }
    const band = block => getRfBlockLabel(block, rf.blocks, receiver);
    const faults = rf.blocks.filter(block => block.antenna === 3 || block.antenna === 4);
    if (faults.length) {
        return {
            tone: 'danger',
            title: 'Chip báo lỗi đường anten',
            reason: `${faults.map(band).join(', ')}: có chỉ báo hở mạch hoặc ngắn mạch anten.`,
            next: 'Kiểm tra cáp, đầu nối và nguồn anten.',
        };
    }
    const severity = Math.max(...rf.blocks.map(block => block.jamming));
    if (severity >= 2) {
        return {
            tone: severity === 3 ? 'danger' : 'warning',
            title: severity === 3 ? 'Chip báo nhiễu nghiêm trọng' : 'Chip báo có nhiễu',
            reason: `MON-RF báo nhiễu ở ${rf.blocks.filter(block => block.jamming >= 2).map(band).join(', ')}.`,
            next: 'Giữ mẫu hiện tại, thử tách nguồn phát của mình khỏi anten rồi so sánh lại.',
        };
    }
    if (rf.blocks.some(block => block.agc_valid === false)) {
        return unknownRfAssessment(
            'Chip có trả RF nhưng có AGC ngoài dải mô tả.',
            'Xem giá trị AGC gốc trong chi tiết; chưa dùng giá trị ngoài dải để đánh giá mức nhiễu.'
        );
    }
    if (rf.blocks.some(block => block.jamming === 0)) return getUbxUnknownJammingAssessment(receiver);
    return {
        tone: 'info',
        title: 'Chưa ghi nhận nhiễu đáng kể',
        reason: `MON-RF của ${rf.blocks.map(band).join(', ')} đều báo không có nhiễu đáng kể ở lần đọc này.`,
        next: 'Nếu đo vẫn lệch, tiếp tục kiểm tra tọa độ, hệ quy chiếu và chiều cao anten; kết quả RF không chứng minh tọa độ Base đúng.',
    };
}

function getRfAssessment({live, rf, um, readError, receiver, security, unicore = false}) {
    if (!live) return unknownRfAssessment('Trạm không có dữ liệu trực tiếp.', 'Kết nối lại trạm rồi kiểm tra mẫu RF mới.');
    if (!unicore && (security || receiver?.itfm_supported === false)) return getSecurityRfAssessment(security);
    if (readError) {
        return unknownRfAssessment(
            getRfReadErrorReason(readError.error_kind),
            'Xem chi tiết lỗi đọc; chưa dùng riêng hình phổ để kết luận trạm sạch nhiễu.'
        );
    }
    if (unicore || um) return getUnicoreRfAssessment(um);
    return getUbxRfAssessment(rf, receiver);
}

const rfHelpers = {
    getAutomaticRfAssessment, getRfMonitorWindow, getRfMonitorHistory, getRfDiagnostic,
    getSecurityDiagnostic, getReceiverDiagnostic, getReceiverVersionRows, getInterferenceConfigStatus,
    getUnicoreRfDiagnostic, getRfReadError, getSensitivityLabel, getInterferenceDesiredLabel,
    getInterferenceReadbackLabel, getRfBlockLabel, getRfFigureLabel, getRfDifferenceText,
    getRfReadErrorReason, unknownRfAssessment, getSecurityRfAssessment, getUnicoreRfAssessment,
    getUbxUnknownJammingAssessment, getUbxRfAssessment, getRfAssessment,
};
if (typeof module !== 'undefined' && module.exports) module.exports = rfHelpers;
else window.CorsDashboardRf = rfHelpers;
})();
