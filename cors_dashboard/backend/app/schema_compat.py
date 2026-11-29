import logging

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

logger = logging.getLogger(__name__)


DEVICE_SCHEMA_STATEMENTS = (
    "ALTER TABLE devices ADD COLUMN IF NOT EXISTS device_token VARCHAR",
    "ALTER TABLE devices ADD COLUMN IF NOT EXISTS pending_device_token VARCHAR",
    "ALTER TABLE devices ADD COLUMN IF NOT EXISTS is_provisioned BOOLEAN DEFAULT FALSE",
    "ALTER TABLE devices ADD COLUMN IF NOT EXISTS system_info JSONB",
    "ALTER TABLE devices ADD COLUMN IF NOT EXISTS offline_since BIGINT",
    "ALTER TABLE devices ADD COLUMN IF NOT EXISTS rtk_fix_status VARCHAR DEFAULT 'NO_FIX'",
    "ALTER TABLE devices ADD COLUMN IF NOT EXISTS base_mode_active BOOLEAN DEFAULT FALSE",
    "ALTER TABLE devices ADD COLUMN IF NOT EXISTS version VARCHAR",
    "ALTER TABLE devices ADD COLUMN IF NOT EXISTS is_synced BOOLEAN NOT NULL DEFAULT TRUE",
    "DROP INDEX IF EXISTS ix_devices_device_token",
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_devices_secure_device_token ON devices (device_token) WHERE left(device_token, 3) = 'dt_'",
)


ANALYTICS_SCHEMA_STATEMENTS = (
    """CREATE TABLE IF NOT EXISTS analytics_page_views (
        view_id VARCHAR(36) PRIMARY KEY, visitor_id VARCHAR(36) NOT NULL,
        path VARCHAR(300) NOT NULL, device VARCHAR(30) NOT NULL,
        os VARCHAR(60) NOT NULL, browser VARCHAR(30) NOT NULL,
        created_at BIGINT NOT NULL, last_seen_at BIGINT NOT NULL
    )""",
    "CREATE INDEX IF NOT EXISTS ix_analytics_page_views_visitor_id ON analytics_page_views(visitor_id)",
    "CREATE INDEX IF NOT EXISTS ix_analytics_page_views_created_at ON analytics_page_views(created_at)",
    "CREATE INDEX IF NOT EXISTS ix_analytics_page_views_last_seen_at ON analytics_page_views(last_seen_at)",
)

AUTH_ZALO_SCHEMA_STATEMENTS = ANALYTICS_SCHEMA_STATEMENTS + (
    "ALTER TABLE IF EXISTS api_keys ADD COLUMN IF NOT EXISTS token_encrypted TEXT",
    "ALTER TABLE rover_accounts ADD COLUMN IF NOT EXISTS auto_save_sessions BOOLEAN NOT NULL DEFAULT TRUE",
    "ALTER TABLE rover_accounts ALTER COLUMN auto_save_sessions SET DEFAULT TRUE",
    "ALTER TABLE rover_accounts ADD COLUMN IF NOT EXISTS auto_save_fixed_points BOOLEAN NOT NULL DEFAULT FALSE",
    "ALTER TABLE rover_accounts ALTER COLUMN auto_save_fixed_points SET DEFAULT FALSE",
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS view_only_bases VARCHAR",
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_rovers BOOLEAN NOT NULL DEFAULT FALSE",
    "UPDATE users SET can_view_rovers = TRUE WHERE can_create_rovers = TRUE",
    "ALTER TABLE users ALTER COLUMN can_view_rovers DROP DEFAULT",
    "ALTER TABLE zalo_chat_bindings ADD COLUMN IF NOT EXISTS station_scope_mode VARCHAR NOT NULL DEFAULT 'all'",
    "ALTER TABLE zalo_chat_bindings ADD COLUMN IF NOT EXISTS allowed_bases JSON NOT NULL DEFAULT '[]'::json",
    "ALTER TABLE zalo_link_codes ADD COLUMN IF NOT EXISTS link_type VARCHAR NOT NULL DEFAULT 'private'",
    "ALTER TABLE zalo_link_codes ADD COLUMN IF NOT EXISTS station_scope_mode VARCHAR NOT NULL DEFAULT 'all'",
    "ALTER TABLE zalo_link_codes ADD COLUMN IF NOT EXISTS allowed_bases JSON NOT NULL DEFAULT '[]'::json",
    "CREATE INDEX IF NOT EXISTS ix_zalo_link_codes_link_type ON zalo_link_codes (link_type)",
    """CREATE TABLE IF NOT EXISTS rover_session_history (
        id SERIAL PRIMARY KEY,
        username VARCHAR NOT NULL,
        server VARCHAR NOT NULL,
        mountpoint VARCHAR NOT NULL DEFAULT '',
        base_name VARCHAR NULL,
        client_id VARCHAR NOT NULL DEFAULT '',
        receiver_id VARCHAR NOT NULL DEFAULT '',
        started_at BIGINT NULL,
        last_seen_at BIGINT NOT NULL,
        ended_at BIGINT NULL,
        uptime_seconds INTEGER NULL,
        latitude DOUBLE PRECISION NULL,
        longitude DOUBLE PRECISION NULL,
        position_fix_quality SMALLINT NULL,
        position_updated_at BIGINT NULL
    )""",
    "ALTER TABLE rover_session_history ADD COLUMN IF NOT EXISTS position_fix_quality SMALLINT",
    "ALTER TABLE rover_session_history ADD COLUMN IF NOT EXISTS base_name VARCHAR",
    "ALTER TABLE rover_session_history ADD COLUMN IF NOT EXISTS position_satellite_count INTEGER",
    "ALTER TABLE rover_session_history ADD COLUMN IF NOT EXISTS latest_fix_quality SMALLINT",
    "ALTER TABLE rover_session_history ADD COLUMN IF NOT EXISTS satellite_count INTEGER",
    "CREATE INDEX IF NOT EXISTS ix_rover_session_history_username ON rover_session_history (username)",
    "CREATE INDEX IF NOT EXISTS ix_rover_session_history_server ON rover_session_history (server)",
    "CREATE INDEX IF NOT EXISTS ix_rover_session_history_last_seen_at ON rover_session_history (last_seen_at)",
    "CREATE INDEX IF NOT EXISTS ix_rover_session_history_ended_at ON rover_session_history (ended_at)",
    "CREATE INDEX IF NOT EXISTS ix_rover_session_history_lookup ON rover_session_history (username, server, last_seen_at)",
    """CREATE TABLE IF NOT EXISTS rover_fixed_points (
        id SERIAL PRIMARY KEY,
        session_id INTEGER NOT NULL REFERENCES rover_session_history(id) ON DELETE CASCADE,
        label VARCHAR(80) NOT NULL DEFAULT 'Điểm đo',
        latitude DOUBLE PRECISION NOT NULL,
        longitude DOUBLE PRECISION NOT NULL,
        fix_quality SMALLINT NOT NULL DEFAULT 4,
        satellite_count INTEGER NULL,
        recorded_at BIGINT NOT NULL,
        saved_at BIGINT NOT NULL,
        created_by VARCHAR NOT NULL
    )""",
    "CREATE INDEX IF NOT EXISTS ix_rover_fixed_points_session_recorded ON rover_fixed_points (session_id, recorded_at)",
    """CREATE TABLE IF NOT EXISTS user_sessions (
        id SERIAL PRIMARY KEY,
        session_id VARCHAR(64) UNIQUE NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        username VARCHAR NOT NULL,
        role VARCHAR NOT NULL,
        ip_address VARCHAR NOT NULL,
        local_ip VARCHAR NULL,
        device_id VARCHAR(64) NOT NULL,
        device_name VARCHAR NULL,
        user_agent TEXT NULL,
        created_at BIGINT NOT NULL,
        last_active_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
        revoked_at BIGINT NULL,
        revoked_by VARCHAR NULL
    )""",
    "CREATE INDEX IF NOT EXISTS ix_user_sessions_session_id ON user_sessions(session_id)",
    "CREATE INDEX IF NOT EXISTS ix_user_sessions_user_id ON user_sessions(user_id)",
    "CREATE INDEX IF NOT EXISTS ix_user_sessions_username ON user_sessions(username)",
    "CREATE INDEX IF NOT EXISTS ix_user_sessions_device_id ON user_sessions(device_id)",
    "CREATE INDEX IF NOT EXISTS ix_user_sessions_is_revoked ON user_sessions(is_revoked)",
    "CREATE INDEX IF NOT EXISTS ix_user_sessions_last_active ON user_sessions(last_active_at)",
    "CREATE INDEX IF NOT EXISTS ix_user_sessions_active_lookup ON user_sessions(is_revoked, expires_at, last_active_at)",
    """CREATE TABLE IF NOT EXISTS blocked_devices (
        id SERIAL PRIMARY KEY,
        device_id VARCHAR(64) UNIQUE NOT NULL,
        device_name VARCHAR NULL,
        local_ip VARCHAR NULL,
        last_ip VARCHAR NULL,
        username VARCHAR NULL,
        blocked_at BIGINT NOT NULL,
        blocked_by VARCHAR NOT NULL,
        reason VARCHAR NULL
    )""",
    "CREATE INDEX IF NOT EXISTS ix_blocked_devices_device_id ON blocked_devices(device_id)",
)


async def ensure_device_runtime_columns(engine: AsyncEngine) -> None:
    async with engine.begin() as conn:
        for statement in DEVICE_SCHEMA_STATEMENTS:
            await conn.execute(text(statement))
    logger.info("Device schema compatibility check completed")


async def ensure_auth_zalo_runtime_columns(engine: AsyncEngine) -> None:
    """Keep Zalo authorization usable when code is deployed before Alembic."""
    async with engine.begin() as conn:
        for statement in AUTH_ZALO_SCHEMA_STATEMENTS:
            await conn.execute(text(statement))
    logger.info("Auth Zalo schema compatibility check completed")
