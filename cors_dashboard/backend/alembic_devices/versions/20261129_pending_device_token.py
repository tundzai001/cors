"""Keep the current credential while an agent verifies its replacement."""
from alembic import op

revision = '20261129_pending_device_token'
down_revision = '20261009_station_host_lock'
branch_labels = None
depends_on = None


def upgrade():
    op.execute('ALTER TABLE devices ADD COLUMN IF NOT EXISTS pending_device_token VARCHAR')


def downgrade():
    # Preserve any in-flight credential when rolling back the application.
    pass
