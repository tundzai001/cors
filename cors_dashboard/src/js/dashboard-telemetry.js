// Shared dashboard telemetry, satellite selection and formatting.
(() => {
'use strict';

function formatTelemetryNumber(value, digits, fallback) {
    if (typeof value !== 'number' && typeof value !== 'string') return fallback;
    if (typeof value === 'string' && !value.trim()) return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? number.toFixed(digits) : fallback;
}

function getGnssQuality(device, nmeaData, live = true, now = Date.now() / 1000) {
    if (!live) return null;
    const quality = device.gnss_quality;
    if (quality && ['ubx_nav_pvt', 'nmea_gst', 'unicore_bestnav_sigma'].includes(quality.source)) {
        const received = Number(device.server_received_at || device.timestamp);
        const age = quality.age_seconds + (Number.isFinite(received) ? Math.max(0, now - received) : 0);
        const limit = quality.source === 'nmea_gst' ? 15 : 45;
        if (typeof quality.age_seconds !== 'number' || !Number.isFinite(age) || age < 0 || age > limit) return null;
        return {...quality, age_seconds: age,
            hacc_m: typeof quality.hacc_m === 'number' && Number.isFinite(quality.hacc_m)
                && quality.hacc_m >= 0 && quality.fix_valid !== false ? quality.hacc_m : null};
    }
    const gst = nmeaData?.gst;
    const age = now - gst?.received_at;
    if (gst?.hacc_source === 'gst_lat_lon_sigma' && typeof gst.hacc === 'number'
        && Number.isFinite(gst.hacc) && gst.hacc > 0 && age >= 0 && age <= 15) {
        return {hacc_m: gst.hacc, source: 'nmea_gst', age_seconds: age};
    }
    // Untagged legacy hacc can be mm, m or HDOP. Do not guess its units.
    return null;
}

function getGnssDop(device, data, live = true, now = Date.now() / 1000) {
    const usable = value => (typeof value === 'number' || (typeof value === 'string' && value.trim()))
        && Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) < 99 ? Number(value) : null;
    if (!live) return {hdop: null, pdop: null, source: 'Thiết bị ngoại tuyến'};
    const dop = device.gnss_dop;
    const receipt = Number(device.server_received_at || device.timestamp);
    const age = dop?.age_seconds + (Number.isFinite(receipt) ? Math.max(0, now - receipt) : 0);
    const readback = dop?.source === 'ubx_nav_dop' && age >= 0 && age <= 45 ? dop : null;
    const fresh = entry => !entry?.received_at || now - entry.received_at <= 15;
    const gsa = fresh(data?.gsa) ? data?.gsa : null;
    const gga = fresh(data?.gga) ? data?.gga : null;
    const quality = getGnssQuality(device, data, live, now);
    const reported = value => typeof value === 'number' && Number.isFinite(value)
        && value >= 0 && value <= 655.35 ? value : null;
    const rawHdop = reported(readback?.hdop), rawPdop = reported(readback?.pdop);
    const hdop = rawHdop > 0 ? rawHdop : usable(gsa?.hdop) ?? usable(gga?.hdop);
    const pdop = rawPdop > 0 ? rawPdop : usable(gsa?.pdop) ?? usable(quality?.pdop);
    const timeOnly = quality?.source === 'ubx_nav_pvt' && quality.fix_type === 5;
    let source = 'Chưa đọc được DOP từ chip';
    if (hdop !== null || pdop !== null) source = 'GSA / GGA / NAV-PVT';
    if (readback) source = `NAV-DOP · ${Math.floor(age)} giây`;
    if (timeOnly) source = 'Time-only: chip dùng tọa độ cố định, DOP vị trí không áp dụng.';
    return {hdop, pdop, timeOnly, rawHdop, rawPdop, source};
}

function getDashboardPosition(device, data, receiverCoordinates = globalThis.window?.CorsReceiverCoordinates) {
    const position = (lat, lon, source) => {
        const valid = value => (typeof value === 'number' || (typeof value === 'string' && value.trim()))
            && Number.isFinite(Number(value));
        return valid(lat) && valid(lon) && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lon)) <= 180
            ? {lat, lon, source} : null;
    };
    const gga = data?.gga;
    const live = gga?.fix_status !== 'NO_FIX' && (!gga?.received_at || Date.now() / 1000 - gga.received_at <= 15)
        ? position(gga?.latitude, gga?.longitude, 'NMEA GGA') : null;
    if (live) return live;
    const readback = device.system_info?.receiver_base_readback;
    const receiver = readback?.state === 'ok' && readback.age_seconds <= 45
        ? receiverCoordinates?.fromReceiver(readback.bestpos) : null;
    const saved = device.base_config?.coords || device.base_config;
    return position(receiver?.lat, receiver?.lon, 'Chip trả về')
        || position(data?.base_coords?.lat, data?.base_coords?.lon, 'RTCM 1005/1006')
        || position(saved?.lat, saved?.lon, 'Cấu hình Base đã lưu');
}

function decodeReceiverSatellites(snapshot, now, age) {
    try {
        const raw = atob(snapshot.payload_b64);
        const bytes = Uint8Array.from(raw, c => c.codePointAt(0));
        if (bytes.length < 8 || bytes[4] !== 1 || bytes[5] > 128 || bytes.length !== 8 + bytes[5] * 12) return null;
        const view = new DataView(bytes.buffer), seen = new Set(), satellites = [];
        const systems = ['us', 'sb', 'eu', 'cn', 'im', 'jp', 'ru', 'in'];
        for (let offset = 8; offset < bytes.length; offset += 12) {
            const gnss = bytes[offset], prn = bytes[offset + 1], key = `${gnss}:${prn}`;
            if (gnss === 6 && prn === 255) continue; // No known slot to correlate with decoded RTCM.
            if (gnss > 7 || prn === 0 || seen.has(key)) return null;
            seen.add(key);
            const cno = bytes[offset + 2], elevation = view.getInt8(offset + 3);
            const azimuth = view.getInt16(offset + 4, true), flags = view.getUint32(offset + 8, true);
            const geometry = elevation >= -90 && elevation <= 90 && azimuth >= 0 && azimuth <= 360;
            satellites.push({id: `UBX:${key}`, system: systems[gnss], prn, snr: cno,
                elevation: geometry ? elevation : null, azimuth: geometry ? azimuth : null,
                has_geometry: geometry, isTracking: (flags & 7) >= 2,
                used_in_solution: Boolean(flags & 8), source: 'ubx_nav_sat',
                lastSeen: (now - age) * 1000});
        }
        return {satellites, age_seconds: age};
    } catch (error) {
        console.debug('Satellite telemetry is malformed:', error?.message);
        return null;
    }
}

function getReceiverSatellites(device, live = true, now = Date.now() / 1000) {
    if (device.detected_chip_type === 'Unicorecomm') return null;
    const snapshot = device.gnss_satellites;
    if (!live || snapshot?.source !== 'ubx_nav_sat' || typeof snapshot.payload_b64 !== 'string'
        || snapshot.payload_b64.length > 2060 || typeof snapshot.age_seconds !== 'number') return null;
    const received = Number(device.server_received_at || device.timestamp);
    const age = snapshot.age_seconds + (Number.isFinite(received) ? Math.max(0, now - received) : 0);
    if (!Number.isFinite(age) || age < 0 || age > 45) return null;
    return decodeReceiverSatellites(snapshot, now, age);
}

// NAV-SAT reports one C/N₀ per satellite; it cannot separate signal bands.
function getReceptionSample(device, live = true, now = Date.now() / 1000) {
    const reading = getReceiverSatellites(device, live, now);
    if (!reading) return null;
    const satellites = reading.satellites.filter(sat => sat.isTracking && sat.snr > 0);
    const values = satellites.map(sat => sat.snr).sort((a,b) => a-b);
    const middle = Math.floor(values.length / 2);
    const median = values.length ? (values[middle] + values[Math.floor((values.length-1)/2)]) / 2 : null;
    return {at:now-reading.age_seconds, median, tracking:satellites.length,
        used:reading.satellites.filter(sat => sat.used_in_solution).length,
        satellites:satellites.map(sat => ({key:sat.id, system:sat.system, cno:sat.snr}))};
}

function compareReception(current, previous) {
    if (!current || !previous || current.at <= previous.at || current.at-previous.at > 60) return null;
    const before = new Map(previous.satellites.map(sat => [sat.key,sat.cno]));
    const changes = current.satellites.filter(sat => before.has(sat.key)).map(sat => sat.cno-before.get(sat.key)).sort((a,b)=>a-b);
    return {matched:changes.length, delta:changes.length >= 4 ? (changes[Math.floor(changes.length/2)]+changes[Math.floor((changes.length-1)/2)])/2 : null,
        lost:previous.satellites.filter(sat=>!current.satellites.some(next=>next.key===sat.key)).length};
}

function compareSpectrum(block, previous) {
    if (!previous || block.center !== previous.center || block.span !== previous.span || block.resolution !== previous.resolution || block.pga !== previous.pga) return null;
    const changes=block.bins.map((value,index)=>value-previous.bins[index]).sort((a,b)=>a-b);
    return {median:(changes[127]+changes[128])/2, peak:Math.max(...block.bins)};
}

function getSatelliteTelemetrySource(sat) {
    const identifier = String(sat?.talker || sat?.id || '');
    if ([sat?.id, sat?.talker].some(value=>/^RTCM(?::|$)/i.test(String(value || '')))) return 'rtcm';
    if (sat?.telemetry_source) return sat.telemetry_source;
    if (/^(G[PNLABDQI]|BD|QZ)(?::|$)/i.test(identifier)) return 'nmea';
    return null;
}

function getSatellitePlotSource(device, data, live = true, now = Date.now() / 1000) {
    const receiver = getReceiverSatellites(device, live, now);
    const angles = new Map((receiver?.satellites || [])
        .filter(hasSatellitePosition).map(sat => [getSatelliteKey(sat), sat]));
    const satellites = live ? Object.values(data?.satellites || {})
        .filter(sat => getSatelliteTelemetrySource(sat) === 'rtcm').map(sat => {
            const angle = angles.get(getSatelliteKey(sat));
            return angle ? {...sat, azimuth: angle.azimuth, elevation: angle.elevation,
                has_geometry: true, geometry_source: 'ubx_nav_sat'} : sat;
        }) : [];
    return {satellites, source: 'RTCM', maxAgeMs: 7000};
}

const satelliteSystems = new Set(['us', 'ru', 'eu', 'cn', 'jp', 'sb', 'im', 'in']);
const satelliteSystemAliases = {
    g: 'us', gps: 'us',
    r: 'ru', glonass: 'ru',
    e: 'eu', galileo: 'eu',
    c: 'cn', beidou: 'cn', compass: 'cn',
    j: 'jp', qzss: 'jp'
};

function getSatelliteSystemFromPrn(prn) {
    if (prn >= 1 && prn <= 32) return 'us';
    if (prn >= 65 && prn <= 96) return 'ru';
    if (prn >= 301 && prn <= 336) return 'eu';
    if (prn >= 193 && prn <= 202) return 'jp';
    if ((prn >= 33 && prn <= 64) || (prn >= 401 && prn <= 463)) return 'cn';
    return null;
}

function getSatelliteSystem(sat) {
    if (!sat) return 'un';
    const sys = String(sat.system || '').toLowerCase();
    if (satelliteSystems.has(sys)) return sys;
    if (satelliteSystemAliases[sys]) return satelliteSystemAliases[sys];
    const prnStr = String(sat.prn || '');
    if (prnStr.length >= 2) {
        const prefixSystem = satelliteSystemAliases[prnStr[0].toLowerCase()];
        if (prefixSystem) return prefixSystem;
    }
    return getSatelliteSystemFromPrn(Number(sat.prn)) || 'un';
}

function updateSkyplotTextStats({ device, nmeaData, now, lastUpdate, interval, satelliteMaxAgeMs, live, getElementById }) {
    if (now - lastUpdate.current < interval) return;
    const satellites = nmeaData.satellites;
    const satelliteCount = getElementById('db-sats');
    if (satelliteCount) {
        const counts = getDecodedSatelliteCounts(Object.values(satellites || {}), satelliteMaxAgeMs, now);
        satelliteCount.textContent = counts.rtcm;
    }
    const dop = getGnssDop(device, nmeaData, live, now / 1000);
    const dopElement = getElementById('db-dop');
    if (dopElement) dopElement.textContent = dop.timeOnly ? 'Không áp dụng'
        : `${formatTelemetryNumber(dop.hdop, 2, '—')} / ${formatTelemetryNumber(dop.pdop, 2, '—')}`;
    const rawDopElement = getElementById('db-dop-raw');
    if (rawDopElement) rawDopElement.textContent = dop.timeOnly && (dop.rawHdop !== null || dop.rawPdop !== null)
        ? `Chip trả: ${formatTelemetryNumber(dop.rawHdop, 2, '—')} / ${formatTelemetryNumber(dop.rawPdop, 2, '—')}` : '';
    const dopSourceElement = getElementById('db-dop-source');
    if (dopSourceElement) dopSourceElement.textContent = dop.source;
    const position = getDashboardPosition(device, nmeaData);
    const latitudeElement = getElementById('db-lat');
    if (latitudeElement) latitudeElement.textContent = formatTelemetryNumber(position?.lat, 8, '—');
    const longitudeElement = getElementById('db-lon');
    if (longitudeElement) longitudeElement.textContent = formatTelemetryNumber(position?.lon, 8, '—');
    const positionSourceElement = getElementById('db-position-source');
    if (positionSourceElement) positionSourceElement.textContent = position?.source || 'Chưa có tọa độ';
    lastUpdate.current = now;
}

function getNormalizedPrn(sat) {
    const prn = Number(String(sat.prn).replace(/^[GRECJ]/i, ''));
    const sys = getSatelliteSystem(sat);
    if (sys === 'ru' && prn >= 65 && prn <= 96) return prn - 64;  // GLONASS NMEA→RTCM
    if (sys === 'eu' && prn >= 301 && prn <= 336) return prn - 300; // Galileo NMEA→RTCM
    if (sys === 'cn' && prn >= 401 && prn <= 463) return prn - 400; // BeiDou NMEA→RTCM
    if (sys === 'jp' && prn >= 193 && prn <= 202) return prn - 192; // QZSS NMEA→RTCM
    return prn; // GPS or already RTCM-space
}

function getSatelliteKey(sat) {
    return `${getSatelliteSystem(sat)}:${getNormalizedPrn(sat)}`;
}

function hasSatellitePosition(sat) {
    if (!sat || sat.has_geometry === false || sat.azimuth === null || sat.elevation === null) return false;
    const az = Number(sat.azimuth), el = Number(sat.elevation);
    return Number.isFinite(az) && Number.isFinite(el) && az >= 0 && az <= 360 && el >= 0 && el <= 90
        && (az !== 0 || el !== 0 || sat.has_geometry === true);
}

function getVisibleSatellites(satellites, maxAgeMs, now = Date.now()) {
    const visibleByKey = new Map();

    (satellites || []).forEach(sat => {
        const snr = Number(sat?.snr);
        if (!sat || !Number.isFinite(snr) || snr <= 0) return;

        let lastSeen = Number(sat.lastSeen || sat.last_seen || 0);
        if (lastSeen > 0 && lastSeen < 1e11) lastSeen *= 1000;
        if (lastSeen > 0 && now - lastSeen > maxAgeMs) return; // Uncommented to clear stale satellites

        if (!Number.isInteger(getNormalizedPrn(sat))) return;
        const key = getSatelliteKey(sat);
        const existing = visibleByKey.get(key);
        const best = !existing || snr > Number(existing.snr) ? sat : existing;
        let geometry = null;
        if (hasSatellitePosition(sat)) geometry = sat;
        else if (hasSatellitePosition(existing)) geometry = existing;
        visibleByKey.set(key, geometry
            ? {...best, azimuth: geometry.azimuth, elevation: geometry.elevation, has_geometry: true} : best);
    });

    return Array.from(visibleByKey.values());
}

function getDecodedSatelliteCounts(satellites, maxAgeMs, now = Date.now()) {
    const bySource = {rtcm: [], nmea: []};
    (satellites || []).forEach(sat => {
        const source = getSatelliteTelemetrySource(sat);
        if (bySource[source]) bySource[source].push(sat);
    });
    return {rtcm: getVisibleSatellites(bySource.rtcm, maxAgeMs, now).length,
        nmea: getVisibleSatellites(bySource.nmea, maxAgeMs, now).length};
}

function createSkyplotAnimation(runFrame, scheduleNext) {
    const animate = () => {
        runFrame();
        scheduleNext(animate);
    };
    return animate;
}

const telemetryHelpers = {
    createSkyplotAnimation,
    formatTelemetryNumber, getGnssQuality, getGnssDop, getDashboardPosition,
    decodeReceiverSatellites, getReceiverSatellites, getReceptionSample, compareReception,
    compareSpectrum, getSatelliteTelemetrySource, getSatellitePlotSource, getSatelliteSystemFromPrn,
    getSatelliteSystem, updateSkyplotTextStats, getNormalizedPrn, getSatelliteKey,
    hasSatellitePosition, getVisibleSatellites, getDecodedSatelliteCounts,
};
if (typeof module !== 'undefined' && module.exports) module.exports = telemetryHelpers;
else window.CorsDashboardTelemetry = telemetryHelpers;
})();
