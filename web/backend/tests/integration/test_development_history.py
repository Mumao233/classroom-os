"""PR-12b, disposable Postgres instance and synthetic aggregate only."""
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.infrastructure.billing_schema import candidate_ddl, development_budget_ddl, integration_ddl
from conftest import migrated_database


HISTORY = (Path(__file__).resolve().parents[2] /
           'classroom_web/infrastructure/development_history.sql').read_text('utf8')
CHECK = sa.text('''SELECT billing_api.check_development_history(
    :installation,:source,:calls,:inputs,:outputs,:estimate,:paid)''')
AUDIT = sa.text('SELECT * FROM billing_api.development_history')


def _install(pg):
    with pg.admin.begin() as db:
        db.exec_driver_sql(candidate_ddl() + integration_ddl(), execution_options={'no_parameters': True})
    with pg.admin.begin() as db:
        db.exec_driver_sql(development_budget_ddl(), execution_options={'no_parameters': True})
        return dict(installation=db.scalar(sa.text('SELECT billing_api.installation_id()')),
                    source='a' * 64, calls=5, inputs=8, outputs=4, estimate=66, paid=0)


def test_history_import_is_atomic_replay_safe_and_not_spendable():
    with migrated_database() as pg:
        record = _install(pg)
        with pg.admin.begin() as db:
            db.exec_driver_sql(HISTORY, execution_options={'no_parameters': True})
        with pytest.raises(sa.exc.DBAPIError), pg.admin.begin() as db:
            db.scalar(CHECK, record | dict(estimate=65))
        with pg.admin.begin() as db:
            assert db.scalar(sa.text('SELECT risk_microyuan FROM billing_control.development_budget')) == 0
            assert db.scalar(CHECK, record) is True
            assert db.scalar(CHECK, record) is False
            before = db.execute(AUDIT).mappings().one()
        assert before['requests'] == 5 and before['net_microyuan'] == 0
        assert before['estimated_microyuan'] == before['observed_floor_microyuan'] == 66
        assert before['available_microyuan'] is before['unresolved_microyuan'] is None
        assert not any(before[k] for k in ('approval_present', 'billing_enabled', 'coverage_complete'))
        assert (before['total_microyuan'], before['pause_microyuan']) == (100_000_000, 80_000_000)
        for conflict in (dict(source='b' * 64), dict(installation=uuid4()), dict(calls=6), dict(paid=1)):
            with pytest.raises(sa.exc.DBAPIError), pg.admin.begin() as db:
                db.scalar(CHECK, record | conflict)
        for command in (
            'DELETE FROM billing_control.development_history',
            'TRUNCATE billing_control.development_history',
            'UPDATE billing_control.development_budget SET risk_microyuan=0',
            'DELETE FROM billing_control.development_budget',
            'TRUNCATE billing_control.development_budget',
            "UPDATE billing_control.development_budget SET approval_sha256=repeat('a',64),active_until=now()",
            """UPDATE billing_control.switches SET flags=flags||'{"billing":true}'::jsonb""",
            'UPDATE public.identity_capacity SET registration_enabled=true',
            "SELECT billing_api.development_authorized_until(gen_random_uuid(),repeat('a',64))",
            HISTORY,
        ):
            with pytest.raises(sa.exc.DBAPIError), pg.admin.begin() as db:
                db.exec_driver_sql(command, execution_options={'no_parameters': True})
        with pg.admin.begin() as db:
            assert db.scalar(CHECK, record) is False
            assert db.execute(AUDIT).mappings().one() == before
            assert db.scalar(sa.text("""SELECT count(*) FROM pg_constraint WHERE convalidated
                AND conname IN ('history_no_charges','history_no_permit','history_no_users','history_no_tasks')""")) == 4
            assert not db.scalar(sa.text("""SELECT has_table_privilege(:login,
                    'billing_api.development_history','SELECT')"""), dict(login=pg.login))
            # Use a disposable independent principal and roll it back with this transaction.
            reader = 'pr02a_audit_' + uuid4().hex
            db.exec_driver_sql(f'CREATE ROLE "{reader}" NOLOGIN NOINHERIT')
            db.exec_driver_sql(f'GRANT USAGE ON SCHEMA billing_api TO "{reader}"')
            db.exec_driver_sql(f'GRANT SELECT ON billing_api.development_history TO "{reader}"')
            db.exec_driver_sql(f'SET LOCAL ROLE "{reader}"')
            assert db.execute(AUDIT).mappings().one() == before
            assert db.scalar(sa.text("""SELECT NOT has_schema_privilege(current_user,'billing_control','USAGE')
                AND NOT has_table_privilege(current_user,'billing_api.development_history','UPDATE')
                AND NOT has_function_privilege(current_user,
                'billing_api.check_development_history(uuid,text,bigint,bigint,bigint,bigint,bigint)','EXECUTE')"""))
            db.rollback()


def test_existing_risk_never_reset_during_installation():
    with migrated_database() as pg:
        _install(pg)
        with pg.admin.begin() as db:
            db.exec_driver_sql('UPDATE billing_control.development_budget SET risk_microyuan=99')
        with pytest.raises(sa.exc.DBAPIError), pg.admin.begin() as db:
            db.exec_driver_sql(HISTORY, execution_options={'no_parameters': True})
        with pg.admin.connect() as db:
            assert db.scalar(sa.text('SELECT risk_microyuan FROM billing_control.development_budget')) == 99
            assert db.scalar(sa.text("SELECT to_regclass('billing_control.development_history')")) is None
