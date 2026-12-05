"""Freeze classroom recognition language and enable the owner catalog."""
from pathlib import Path

from alembic import context, op

revision = '0020_catalog'
down_revision = '0019_search_operations'
branch_labels = None
depends_on = None


def upgrade():
    sql = Path(__file__).with_suffix('.sql').read_text(encoding='utf8')
    if context.is_offline_mode():
        op.execute(sql.replace(':', r'\:'))
    else:
        op.get_bind().execution_options(no_parameters=True).exec_driver_sql(sql)


def downgrade():
    raise RuntimeError('retain frozen classroom language and consent versions; restore a pre-upgrade backup or repair forward')
