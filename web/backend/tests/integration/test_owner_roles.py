"""PR-12c new-database grants, with disposable names and no operator credentials."""
from contextlib import ExitStack
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.entrypoints.auth_grants import check_authentication_grants
from classroom_web.entrypoints.owner_http import check_policy, guard_parameters
from classroom_web.entrypoints.runtime_config import ConfigurationError
from classroom_web.infrastructure.auth_repository import PgAuthRepository
from classroom_web.infrastructure.billing_schema import candidate_ddl, integration_ddl
from classroom_web.infrastructure.database import Database
from classroom_web.infrastructure.deletion_repository import PgDeletionQueue
from classroom_web.test_support import SYNTHETIC_PASSWORD
from conftest import ROOT, migrated_database


def test_private_roles_separate_maintenance_from_http(pg):
    prefix = 'pr02a_roles_' + uuid4().hex[:12] + '_'
    roles = ['runtime', 'session', 'verifier', 'deletion', 'period', 'checkpoint']
    try:
        with migrated_database() as database, ExitStack() as stack:
            ddl = (ROOT / 'tools/pr12c/owner/roles.sql').read_text(encoding='utf8')
            ddl = ddl.replace('classroom_alpha_', prefix)
            with database.admin.begin() as db:
                db.exec_driver_sql(candidate_ddl() + integration_ddl(), execution_options={'no_parameters': True})
                db.exec_driver_sql('UPDATE public.identity_capacity SET registration_enabled=false WHERE id=1')
                with pytest.raises(sa.exc.DBAPIError, match='owner role provisioning refused'), db.begin_nested():
                    db.exec_driver_sql(ddl, execution_options={'no_parameters': True})
                ddl = ddl.replace("'classroom_alpha'", f"'{database.name}'")
                db.exec_driver_sql(ddl, execution_options={'no_parameters': True})
                for role in roles:
                    name = prefix + role
                    assert db.scalar(sa.text("""SELECT NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole
                        OR rolreplication OR rolbypassrls) FROM pg_roles WHERE rolname=:name"""), {'name': name})
                    db.exec_driver_sql(f'ALTER ROLE "{name}" LOGIN')
                uid = uuid4()
                db.execute(sa.text("INSERT INTO public.users(id,role,state) VALUES(:uid,'admin','active')"), {'uid': uid})

            def url(role):
                return database.runtime_url.set(username=prefix + role, password=SYNTHETIC_PASSWORD)

            def private(role):
                engine = sa.create_engine(url(role), hide_parameters=True)
                stack.callback(engine.dispose)
                return engine

            def own(obj):
                stack.callback(obj.dispose)
                return obj

            with private('period').begin() as db:
                policy = db.scalar(sa.text("SELECT billing_api.maintain_period(:id)"), {'id': uid})
                assert policy['opened'] and policy['stage'] == 10
                assert not db.scalar(sa.text("""SELECT has_function_privilege(current_user,
                    'public.classroom_web_state_ledger_witness(bigint,text)','EXECUTE')"""))
            with private('checkpoint').begin() as db:
                db.exec_driver_sql("SELECT public.classroom_web_state_ledger_witness(0,repeat('0',64))")
                assert not db.scalar(sa.text("SELECT has_schema_privilege(current_user,'billing_api','USAGE')"))

            auth = own(PgAuthRepository(verifier_url=url('verifier'), session_url=url('session')))
            runtime = own(Database(url('runtime')))
            queue = own(PgDeletionQueue(url('deletion')))
            for engine in [*auth.engines.values(), runtime.engine, queue.engine, queue.guard_engine]:
                guard_parameters(engine)
            check_authentication_grants(auth, trust_device=False)
            check_policy(runtime)
            assert queue.witness() == (0, '0' * 64)
            assert queue.open_admission(queue.close_admission())
            with pytest.raises(sa.exc.DBAPIError):
                queue.witness((1, 'a' * 64))
            assert queue.witness() == (0, '0' * 64)
            # A mistaken direct grant must prevent even a newly opened connection.
            with database.admin.begin() as db:
                db.exec_driver_sql(f'GRANT EXECUTE ON FUNCTION public.classroom_web_state_ledger_witness(bigint,text) '
                                   f'TO "{prefix}deletion"')
            queue.dispose()
            with pytest.raises(ConfigurationError):
                queue.witness()
    finally:
        with pg.admin.begin() as db:
            for role in roles:
                db.exec_driver_sql(f'DROP ROLE IF EXISTS "{prefix}{role}"')
