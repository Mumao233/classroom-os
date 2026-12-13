"""PR-08a default-closed trust guard on fresh and upgraded PostgreSQL databases."""
from uuid import uuid4

from alembic import command
from alembic.script import ScriptDirectory
import pytest
import sqlalchemy as sa

from classroom_web.entrypoints.runtime_config import ConfigurationError
from classroom_web.entrypoints.runtime_http import check_authentication_grants
from conftest import migration_config
from test_authentication import auth
from test_task_migrations import previous_schema, upgrade, version


def test_trust_guard_is_validated_and_session_writer_cannot_insert_or_update_true(pg, owners):
    scripts = ScriptDirectory.from_config(pg.config)
    assert scripts.get_heads() == ['0029_admin_seat']
    assert scripts.get_revision('0029_admin_seat').down_revision == '0028_draft_reminders'
    assert scripts.get_revision('0028_draft_reminders').down_revision == '0027_int7b_recording'
    assert scripts.get_revision('0027_int7b_recording').down_revision == '0026_int7b_cache_recovery'
    assert scripts.get_revision('0026_int7b_cache_recovery').down_revision == '0025_int7_offline'
    assert scripts.get_revision('0025_int7_offline').down_revision == '0024_deletion_followups'
    assert scripts.get_revision('0024_deletion_followups').down_revision == '0023_session_touch'
    assert scripts.get_revision('0023_session_touch').down_revision == '0022_deletion_admission'
    assert scripts.get_revision('0021_classroom').down_revision == '0020_catalog'
    assert scripts.get_revision('0020_catalog').down_revision == '0019_search_operations'
    assert scripts.get_revision('0019_search_operations').down_revision == '0018_filetrans'
    assert scripts.get_revision('0018_filetrans').down_revision == '0017_realtime_asr'
    assert scripts.get_revision('0017_realtime_asr').down_revision == '0016_portable_jobs'
    assert scripts.get_revision('0016_portable_jobs').down_revision == '0015_portable_lifecycle'
    assert scripts.get_revision('0015_portable_lifecycle').down_revision == '0014_offline_sync'
    assert scripts.get_revision('0013_trusted_device_guard').down_revision == '0012_capture_recovery'


def test_0024_guard_and_0025_writer_permissions(previous_schema):
    database = previous_schema
    upgrade(database, '0024_deletion_followups')
    device = uuid4()
    with database.engine.begin() as connection:
        assert connection.scalar(sa.text("SELECT convalidated FROM pg_constraint WHERE conrelid='public.devices'::regclass AND conname='devices_trusted_check'")) is True
        connection.exec_driver_sql('SET LOCAL ROLE classroom_web_session_writer')
        assert connection.scalar(sa.text('INSERT INTO devices(id,owner_id,device_name) VALUES(:id,:owner,:name) RETURNING trusted'),
                                 {'id': device, 'owner': database.owner_id, 'name': 'synthetic-untrusted'}) is False
    statements = [
        'INSERT INTO devices(id,owner_id,device_name,trusted) VALUES(:new_id,:owner,:name,true)',
        'UPDATE devices SET trusted=true WHERE id=:id',
    ]
    for statement in statements:
        with pytest.raises(sa.exc.IntegrityError) as caught:
            with database.engine.begin() as connection:
                connection.exec_driver_sql('SET LOCAL ROLE classroom_web_session_writer')
                connection.execute(sa.text(statement), {'id': device, 'new_id': uuid4(), 'owner': database.owner_id,
                                                        'name': 'synthetic-must-be-rejected'})
        assert caught.value.orig.sqlstate == '23514'
        assert caught.value.orig.diag.constraint_name == 'devices_trusted_check'

    upgrade(database, '0025_int7_offline')
    with database.engine.begin() as connection:
        assert connection.scalar(sa.text('SELECT trusted FROM devices WHERE id=:id'), {'id': device}) is False
    for statement in statements:
        with pytest.raises(sa.exc.ProgrammingError) as caught:
            with database.engine.begin() as connection:
                connection.exec_driver_sql('SET LOCAL ROLE classroom_web_session_writer')
                connection.execute(sa.text(statement), dict(id=device, new_id=uuid4(), owner=database.owner_id, name='synthetic'))
        assert caught.value.orig.sqlstate == '42501'


def test_trust_guard_forward_upgrade_clears_old_true_and_preserves_wrapped_keys(previous_schema):
    database = previous_schema
    upgrade(database, '0012_capture_recovery')
    device, key = uuid4(), uuid4()
    wrapped = b's' * 61
    with database.engine.begin() as connection:
        connection.execute(sa.text('INSERT INTO devices(id,owner_id,device_name,trusted,key_epoch) VALUES(:id,:owner,:name,true,7)'),
                           {'id': device, 'owner': database.owner_id, 'name': 'synthetic-pre-guard'})
        connection.execute(sa.text("INSERT INTO cache_keys(id,owner_id,device_id,purpose,wrapped_dek,kek_version,key_version) VALUES(:id,:owner,:device,'draft',:wrapped,'synthetic-v1',7)"),
                           {'id': key, 'owner': database.owner_id, 'device': device, 'wrapped': wrapped})
        before = dict(connection.execute(sa.text('SELECT * FROM cache_keys WHERE id=:id'), {'id': key}).mappings().one())
        tombstones = connection.scalar(sa.text('SELECT count(*) FROM deletion_tombstones'))
    upgrade(database, '0013_trusted_device_guard')
    upgrade(database, '0013_trusted_device_guard')
    assert version(database) == '0013_trusted_device_guard'
    with database.engine.connect() as connection:
        assert connection.execute(sa.text('SELECT trusted,key_epoch FROM devices WHERE id=:id'), {'id': device}).one() == (False, 7)
        assert dict(connection.execute(sa.text('SELECT * FROM cache_keys WHERE id=:id'), {'id': key}).mappings().one()) == before
        assert connection.scalar(sa.text('SELECT count(*) FROM deletion_tombstones')) == tombstones
        assert connection.scalar(sa.text("SELECT convalidated FROM pg_constraint WHERE conrelid='public.devices'::regclass AND conname='devices_trusted_check'")) is True


def test_routes_off_by_default(auth):
    paths = {route.path for route in auth.client.app.routes}
    assert all(not any(path.endswith(suffix) for path in paths)
               for suffix in ('/me/devices/trust', '/me/deletion-preview', '/me/delete'))


def test_upgrade_rejects_unsafe_existing_trust_owner(previous_schema):
    database = previous_schema
    upgrade(database, '0024_deletion_followups')
    # The cluster also hosts the pg fixture already upgraded to head. Keep each synthetic
    # role alteration uncommitted so no other database observes it.
    role = 'classroom_web_trust_writer'
    other = 'pr02a_guard_' + uuid4().hex
    attributes = ['LOGIN', 'INHERIT', 'SUPERUSER', 'BYPASSRLS', 'CREATEDB', 'CREATEROLE', 'REPLICATION']
    cases = [f'ALTER ROLE {role} {attribute}' for attribute in attributes]
    cases.extend([f'GRANT {other} TO {role}', f'GRANT {role} TO {other}'])
    for statement in cases:
        cfg = migration_config(database.url.render_as_string(hide_password=False))
        with pytest.raises(sa.exc.DBAPIError) as caught, database.engine.begin() as c:
            c.exec_driver_sql(f'CREATE ROLE {other} NOLOGIN NOINHERIT')
            c.exec_driver_sql(statement)
            cfg.attributes['connection'] = c
            command.upgrade(cfg, '0025_int7_offline')
        assert caught.value.orig.diag.message_primary == 'trust function owner must be an isolated NOLOGIN role'
        assert version(database) == '0024_deletion_followups'
    upgrade(database, '0025_int7_offline')


def test_optional_session_grants_and_erasure_runtime(auth):
    repository = auth.repository
    session = repository.engines['session'].url.username
    verifier = repository.engines['verifier'].url.username
    check_authentication_grants(repository, trust_device=False)
    with pytest.raises(ConfigurationError):
        check_authentication_grants(repository, trust_device=True)

    grant_trust = 'GRANT EXECUTE ON FUNCTION identity_api.trust_current_device(jsonb)'
    with auth.pg.admin.begin() as c:
        c.exec_driver_sql(f'{grant_trust} TO "{session}"')
        for login in (session, verifier):
            assert c.scalar(sa.text("""SELECT has_function_privilege(:login,
                'public.classroom_web_confirm_account_erasure(jsonb)','EXECUTE')"""), {'login': login}) is False
        assert c.scalar(sa.text("""SELECT has_function_privilege(:login,
            'identity_api.trust_current_device(jsonb)','EXECUTE')"""), {'login': auth.pg.login}) is False
    for enabled in (True, False):
        check_authentication_grants(repository, trust_device=enabled)
    with auth.pg.db._runtime_connection() as c:
        assert c.scalar(sa.text("SELECT public.classroom_web_confirm_account_erasure('{}'::jsonb)")) is False
        assert c.scalar(sa.text('SELECT public.classroom_web_trusted_cache_enabled()')) is False
    with auth.pg.admin.begin() as c:
        c.exec_driver_sql(f'{grant_trust} TO "{verifier}"')
    for enabled in (True, False):
        with pytest.raises(ConfigurationError):
            check_authentication_grants(repository, trust_device=enabled)
