"""Preview or restore missing caster sources and rovers from the saved database."""
import argparse
import asyncio
import math
import sys

from sqlalchemy import select

from app import models, schemas
from app.caster_client import CasterClient
from app.caster_helpers import _read_caster_config_from_env, saved_rover_duration, validate_caster_hosts
from app.database import AsyncAuthSession, settings


async def read_sources(caster):
    raw = await caster._send_command('GET /sourcetable HTTP/1.0\r\n\r\n')
    if not isinstance(raw, str) or 'SOURCETABLE 200 OK' not in raw or 'ENDSOURCETABLE' not in raw:
        raise RuntimeError('Không đọc được đầy đủ sourcetable từ caster')
    return caster._parse_sourcetable(raw)


async def wait_for_user(caster, username):
    for _ in range(12):
        await asyncio.sleep(0.5)
        users = await caster.get_users(require_complete=True)
        if any(item['username'].casefold() == username.casefold() for item in users):
            return True
    return False


async def apply_source_restore(caster, host, source):
    try:
        current = await read_sources(caster)
        if any(item['mountpoint'].casefold() == source.mountpoint.casefold() for item in current):
            return 0
        allowed = schemas.CasterSourceCreateRequest.model_fields
        values = {key: value for key, value in (source.source_data or {}).items()
                  if key in allowed and key not in {'host', 'mountpoint', 'password', 'identifier'}}
        item = schemas.CasterSourceCreateRequest(host=host, mountpoint=source.mountpoint,
            password=source.password, identifier=(source.source_data or {}).get('identifier') or 'admin', **values)
        if not await caster.create_source(**item.model_dump(exclude={'host'})):
            raise RuntimeError('caster chưa xác nhận')
    except Exception as error:
        print(f'FAILED source {source.mountpoint}: {type(error).__name__}')
        return 1
    return 0


async def restore_source(caster, host, source, live_sources, apply):
    if source.mountpoint.casefold() in live_sources:
        return 0
    if not source.password:
        print(f'SKIP source {source.mountpoint}: thiếu mật khẩu đã lưu')
        return 1
    source_data = source.source_data or {}
    try:
        lat, lon = float(source_data['latitude']), float(source_data['longitude'])
        if not (math.isfinite(lat) and math.isfinite(lon) and abs(lat) <= 90 and abs(lon) <= 180):
            raise ValueError('invalid position')
    except (KeyError, TypeError, ValueError):
        print(f'SKIP source {source.mountpoint}: thiếu tọa độ hợp lệ')
        return 1
    print(f'{"RESTORE" if apply else "PREVIEW"} source {source.mountpoint}')
    if apply:
        return await apply_source_restore(caster, host, source)
    return 0


async def apply_rover_restore(caster, rover, duration):
    try:
        current = await caster.get_users(require_complete=True)
        if any(item['username'].casefold() == rover.username.casefold() for item in current):
            return 0, False
        confirmed = False
        for _ in range(3):
            await caster.create_user(creator='admin', username=rover.username,
                password=rover.password, mountpoints=rover.mountpoints, expiry_seconds=duration,
                max_users=rover.max_connections, show_position=rover.show_position,
                rtcm_cycle_enabled=bool(rover.rtcm_cycle_enabled),
                rtcm_disconnect_interval_seconds=rover.rtcm_disconnect_interval_seconds,
                rtcm_disconnect_duration_seconds=rover.rtcm_disconnect_duration_seconds)
            if await wait_for_user(caster, rover.username):
                confirmed = True
                break
        if not confirmed:
            raise RuntimeError('caster chưa xác nhận tài khoản trong danh sách')
    except Exception as error:
        print(f'FAILED rover {rover.username}: {type(error).__name__}')
        print('Dừng khôi phục rover để kiểm tra caster; các tài khoản còn lại chưa được xử lý.')
        return 1, True
    return 0, False


async def restore_rover(caster, host, rover, live_users, blocked, apply):
    if rover.username.casefold() in blocked:
        print(f'SKIP rover {rover.username}: có trong blocklist')
        return 1, False
    targets = [s.strip().lower() for s in (rover.target_casters or '').split(';') if s.strip()]
    if rover.username.casefold() in live_users or (targets and host.lower() not in targets):
        return 0, False
    try:
        duration = saved_rover_duration(rover)
        if not rover.password or not rover.mountpoints:
            raise ValueError('thiếu mật khẩu hoặc mountpoint')
    except ValueError as error:
        print(f'SKIP rover {rover.username}: {error}')
        return 1, False
    print(f'{"RESTORE" if apply else "PREVIEW"} rover {rover.username}')
    if apply:
        return await apply_rover_restore(caster, rover, duration)
    return 0, False


async def restore(host, apply=False):
    host = validate_caster_hosts([host])[0]
    _, config = _read_caster_config_from_env()
    port = int(config.get('port') or settings.CASTER_PORT or 2101)
    caster = CasterClient(host, port)
    users = await caster.get_users(require_complete=True)
    # Fail closed on incomplete inventory: do not recreate accounts blindly.
    live_sources = {s['mountpoint'].casefold() for s in await read_sources(caster)}
    live_users = {u['username'].casefold() for u in users}
    async with AsyncAuthSession() as db:
        sources = (await db.execute(select(models.CasterSource).where(
            models.CasterSource.host == host.lower(), models.CasterSource.port == port))).scalars().all()
        rovers = (await db.execute(select(models.RoverAccount))).scalars().all()
        blocked = {item.username.casefold() for item in
                   (await db.execute(select(models.RoverBlocklist))).scalars().all()}
    failed = 0
    for source in sources:
        failed += await restore_source(caster, host, source, live_sources, apply)
    for rover in rovers:
        count, stop = await restore_rover(caster, host, rover, live_users, blocked, apply)
        failed += count
        if stop:
            break
    print(f'Kết thúc; {failed} mục chưa xử lý được.')
    return 1 if failed else 0


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', required=True, help='Caster đã cấu hình trong backend')
    parser.add_argument('--apply', action='store_true', help='Tạo các mục còn thiếu')
    args = parser.parse_args()
    sys.exit(asyncio.run(restore(args.host, args.apply)))
