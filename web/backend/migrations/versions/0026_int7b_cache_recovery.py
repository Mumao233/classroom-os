"""Historical cache key recovery, retirement, reminders and KEK rotation."""
from pathlib import Path

from alembic import context, op

revision = '0026_int7b_cache_recovery'
down_revision = '0025_int7_offline'
branch_labels = None
depends_on = None


def upgrade():
    for filename in ('0026_int7b_cache_recovery.sql', '0026_cache_sweeper.sql'):
        sql = Path(__file__).with_name(filename).read_text(encoding='utf8')
        if context.is_offline_mode():
            op.execute(sql.replace(':', r'\:'))
        else:
            op.get_bind().execution_options(no_parameters=True).exec_driver_sql(sql)


def downgrade():
    raise RuntimeError('forward repair only')
