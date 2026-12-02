"""Classroom slides, on-demand explanations, explicit AI retries and admin reads."""
from pathlib import Path

from alembic import context, op

revision = '0021_classroom'
down_revision = '0019_search_operations'
branch_labels = None
depends_on = None


def upgrade():
    for filename in ('0021_classroom.sql', '0021_explanation.sql', '0021_ai_retry.sql',
                     '0021_admin_reads.sql'):
        sql = Path(__file__).with_name(filename).read_text(encoding='utf8')
        if context.is_offline_mode():
            op.execute(sql.replace(':', r'\:'))
        else:
            op.get_bind().execution_options(no_parameters=True).exec_driver_sql(sql)


def downgrade():
    raise RuntimeError('preserve slide revisions, frozen inputs and retry accounting; use forward repair')
