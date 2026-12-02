"""Per-server status change detection and caster notifications."""

import asyncio
import logging
import os
import time
import urllib.error
import urllib.request
from typing import Dict

from . import models
from .crud import normalize_service_config, normalize_ntrip_status_payload
from .rtcm_stream_state import get_server_stream_state, _as_bool
from .background_tasks import schedule_background

logger = logging.getLogger("app.main")


CASTER_STATUS_NOTIFY_CONCURRENCY = max(
    1,
    int(os.getenv("CASTER_STATUS_NOTIFY_CONCURRENCY", "4")),
)
caster_status_notify_semaphore = asyncio.Semaphore(CASTER_STATUS_NOTIFY_CONCURRENCY)

device_status_cache: Dict[str, dict] = {}
device_status_cache_lock = asyncio.Lock()
_status_last_notify: Dict[str, float] = {}
STATUS_REFRESH_SECONDS = 30.0


class _RejectCasterRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _stream_info_state(info: dict, switch) -> str:
    enabled = _as_bool(info.get("enabled"), switch.enabled)
    active = _as_bool(info.get("active"), switch.active)
    on_demand = _as_bool(info.get("on_demand"), switch.on_demand)
    connected = _as_bool(info.get("connected"))
    can_push = _as_bool(info.get("effective_can_push", info.get("can_push")), active or not on_demand)
    if enabled and connected and can_push:
        return "streaming"
    if enabled and on_demand:
        return "starting" if active else "sleep"
    return "offline"


def _legacy_stream_state(server, payload, device, switch) -> str:
    if isinstance(server, dict):
        connected = _as_bool(server.get("connected"))
    elif server is not None:
        connected = _as_bool(server)
    else:
        connected = _as_bool(payload.get("ntrip_connected"), device.ntrip_connected)
    if switch.can_push and connected:
        return "streaming"
    if switch.on_demand:
        return "starting" if switch.active else "sleep"
    return "offline"


def _server_stream_state(device_status, switch, info, ntrip, payload, device) -> str:
    unavailable = {"offline", "locked", "unprovisioned", "awaiting_license"}
    if not switch.enabled or device_status in unavailable:
        return "offline"
    if isinstance(info, dict):
        return _stream_info_state(info, switch)
    return _legacy_stream_state(ntrip.get(f"server{switch.server_id}"), payload, device, switch)


def _extract_per_server_status(device: models.Device, payload: dict | None = None) -> dict:
    """
    Trích xuất per-server NTRIP status từ device và payload.
    Dùng để tracking thay đổi status S1/S2 riêng biệt.
    
    Ưu tiên sử dụng ntrip_stream_state từ payload (nếu có) để nhận data chi tiết từ Agent.
    Fallback sang device fields nếu payload không có.
    
    State mapping:
    - streaming: active=true && connected=true (đang push dữ liệu)
    - sleep: agent blocks output (active=false && on_demand=true)
    - starting: wake requested, waiting for the source connection
    - offline: device unavailable, disabled output, or failed Always-On connection
    
    Returns: {
        "server1": {"enabled": bool, "state": "streaming|sleep|offline", "mountpoint": str},
        "server2": {...}
    }
    """
    cfg = normalize_service_config(getattr(device, "service_config", None))
    payload = payload or {}
    device_status = str(payload.get("status") or device.status or "").lower()
    stream_state = payload.get("ntrip_stream_state") or {}
    ntrip = normalize_ntrip_status_payload(payload) or (getattr(device, "ntrip_status", None) or {})
    result = {}
    for sid in (1, 2):
        key = f"server{sid}"
        switch = get_server_stream_state(cfg, sid)
        info = stream_state.get(key)
        state = _server_stream_state(device_status, switch, info, ntrip, payload, device)
        result[key] = {"enabled": switch.enabled, "state": state,
                       "mountpoint": cfg.get(f"mountpoint{sid}") or ""}
    return result


def _status_changed(old_status: dict, new_status: dict) -> dict:
    """
    So sánh old vs new status, trả về dict chứa thay đổi per-server.
    
    Returns: {
        "server1": {"changed": bool, "old": {...}, "new": {...}},
        "server2": {...},
        "overall_changed": bool
    }
    """
    result = {
        "server1": {"changed": False, "old": old_status.get("server1", {}), "new": new_status.get("server1", {})},
        "server2": {"changed": False, "old": old_status.get("server2", {}), "new": new_status.get("server2", {})},
        "overall_changed": False
    }

    for sid in ("server1", "server2"):
        if result[sid]["old"] != result[sid]["new"]:
            result[sid]["changed"] = True
            result["overall_changed"] = True

    return result


def _status_service_config(device):
    raw_config = getattr(device, "service_config", None)
    if isinstance(raw_config, str):
        import json
        try:
            raw_config = json.loads(raw_config)
        except ValueError:
            raw_config = None
    return raw_config if isinstance(raw_config, dict) else {}


def _schedule_caster_status(serial, config, status_change, server_id):
    change = status_change[f"server{server_id}"]
    if not change["changed"]:
        return
    current = change["new"]
    host = str(config.get(f"serverhost{server_id}") or "").strip()
    port = config.get(f"port{server_id}")
    target = _caster_status_target(host, port)
    mountpoint = str(config.get(f"mountpoint{server_id}") or "").strip()
    if target and mountpoint:
        payload = {
            "mountpoint": mountpoint,
            "state": current.get("state", "offline"),
            "enabled": current.get("enabled", False),
        }
        schedule_background(_send_status_to_caster(target, payload, f"S{server_id}", serial))


def _caster_status_target(host, port):
    if not host:
        return host
    from urllib.parse import urlsplit

    configured = str(host).strip()
    parsed = urlsplit(configured if "://" in configured else f"http://{configured}")
    hostname = (parsed.hostname or "").lower()
    is_production_domain = (
        hostname == "aitogy.com.vn"
        or hostname.endswith(".aitogy.com.vn")
        or hostname == "aitogy.click"
        or hostname.endswith(".aitogy.click")
    )

    if is_production_domain and parsed.scheme in ("http", "https") and not parsed.username and not parsed.password:
        target_port = parsed.port or port
        netloc = hostname if not target_port else f"{hostname}:{target_port}"
        return parsed._replace(
            scheme="http", netloc=netloc, path="", query="", fragment=""
        ).geturl()

    if not port:
        return host
    if "://" in configured:
        if parsed.port is None:
            return parsed._replace(netloc=f"{parsed.netloc}:{port}").geturl()
        return configured
    return configured if ":" in configured else f"{configured}:{port}"


def _notify_casters_on_status_change(serial: str, device: models.Device, status_change: dict) -> None:
    """Send a separate snapshot to each affected caster."""
    try:
        config = _status_service_config(device)
        for server_id in (1, 2):
            _schedule_caster_status(serial, config, status_change, server_id)

    except Exception as e:
        logger.exception(f"[CASTER SYNC] Error notifying casters for '{serial}': {e}")


def _build_caster_status_request(caster_host: str, status_payload: dict):
    # Chỉ gửi sync status tới aitogy.com.vn hoặc aitogy.click
    from urllib.parse import urlsplit

    configured_url = str(caster_host or "").strip()
    parsed = urlsplit(configured_url if "://" in configured_url else f"http://{configured_url}")
    hostname = (parsed.hostname or "").lower()
    is_allowed_domain = (
        hostname == "aitogy.com.vn"
        or hostname.endswith(".aitogy.com.vn")
        or hostname == "aitogy.click"
        or hostname.endswith(".aitogy.click")
    )
    if not is_allowed_domain:
        return None
    if parsed.scheme not in ("http", "https") or parsed.username or parsed.password:
        logger.warning("Skipping caster status sync with unsupported protocol")
        return None

    # Accepted HTTP-only endpoint: payload contains station state, not credentials.
    # Both production caster domains expose it on NTRIP port 2101; TLS fails there.
    url = parsed._replace(
        scheme="http", path="/api/station-status", query="", fragment=""
    ).geturl()
    import json as json_lib
    payload_json = json_lib.dumps(status_payload).encode("utf-8")
    return urllib.request.Request(
        url,
        data=payload_json,
        headers={"Content-Type": "application/json"},
        method="POST",
    )


def _post_caster_status_sync(request) -> None:
    # urllib is blocking, so this function must never execute on the
    # single Uvicorn event-loop thread.
    try:
        response = urllib.request.build_opener(_RejectCasterRedirects()).open(request, timeout=3)
    except urllib.error.HTTPError as error:
        error.close()
        raise
    response.close()


async def _send_caster_status_with_retries(request) -> None:
    async with caster_status_notify_semaphore:
        for attempt in range(3):
            try:
                await asyncio.wait_for(asyncio.to_thread(_post_caster_status_sync, request), timeout=4.0)
                return
            except Exception:
                if attempt == 2:
                    raise
                await asyncio.sleep(0.25)


async def _send_status_to_caster(caster_host: str, status_payload: dict, server_label: str, serial: str) -> None:
    """
    Gửi trạng thái đến API HTTP của caster trên cổng NTRIP.
    
    Payload: {
        "mountpoint": "HN01",
        "state": "streaming|sleep|offline",
        "enabled": bool
    }
    """
    try:
        request = _build_caster_status_request(caster_host, status_payload)
        if request is None:
            return
        await _send_caster_status_with_retries(request)

        state = status_payload.get('state', 'unknown')
        mp = status_payload.get('mountpoint', '?')
        logger.debug(
            f"[CASTER SYNC] ✓ Sent {server_label} status to {caster_host}: "
            f"{mp} → {state}"
        )
    except Exception as e:
        logger.warning(
            f"[CASTER SYNC] ✗ Failed to notify {caster_host} ({server_label}) "
            f"for '{serial}': {e}"
        )


async def _on_device_status_update(device: models.Device, payload: dict | None = None) -> None:
    """
    Nhận trạng thái đã được chấp nhận từ MQTT, WebSocket hoặc hết hạn heartbeat.
    Gửi thay đổi theo từng đầu ra; gửi lại định kỳ để caster phục hồi sau lỗi kết nối.
    
    Args:
        device: Device object from DB (để lấy config)
        payload: Raw MQTT payload từ Agent (chứa ntrip_stream_state)
    """
    serial = device.serial
    if not serial:
        return

    # Extract status with rich data từ payload
    new_status = _extract_per_server_status(device, payload)

    async with device_status_cache_lock:
        old_status = device_status_cache.get(serial, {})

        # Gửi khi trạng thái đổi hoặc đã đến hạn gửi lại.
        refresh = time.monotonic() - _status_last_notify.get(serial, float("-inf")) >= STATUS_REFRESH_SECONDS
        if old_status != new_status or refresh:
            # Detect what changed
            status_change = _status_changed({} if refresh else old_status, new_status)
            _status_last_notify[serial] = time.monotonic()

            # Update cache
            device_status_cache[serial] = new_status

            # Notify casters (non-blocking)
            _notify_casters_on_status_change(serial, device, status_change)

