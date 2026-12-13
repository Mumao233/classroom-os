"""Incremental identity upgrades on real isolated PostgreSQL databases."""
from __future__ import annotations

import shutil
from uuid import uuid4

from alembic import command
import pytest
import sqlalchemy as sa

from conftest import BACKEND, ROOT, migration_config
from test_task_migrations import previous_schema, snapshot, upgrade, version
from classroom_web.infrastructure.schema import tables as catalog_tables
from classroom_web.infrastructure.task_schema import tables as task_tables


CURRENT = "0004_identity"
PREVIOUS = "0003_persistent_tasks"


def test_admin_seat_upgrade_preserves_old_admissions_and_does_not_exempt_a_late_admin(previous_schema):
    database = previous_schema
    upgrade(database, '0028_draft_reminders')
    with database.engine.begin() as db:
        # The existing student predates both the migration and the operator account.
        db.execute(sa.text('UPDATE identity_capacity SET activated_count=10 WHERE id=1'))
        before = db.execute(sa.text('SELECT * FROM identity_capacity')).one()
    upgrade(database, '0029_admin_seat')
    upgrade(database, '0029_admin_seat')
    assert version(database) == '0029_admin_seat'
    with database.engine.begin() as db:
        assert db.execute(sa.text('SELECT * FROM identity_capacity')).one() == before
        owner = dict(uid=uuid4())
        db.execute(sa.text("""INSERT INTO users(id,role,state,normalized_email,password_hash,email_verified_at)
            VALUES(:uid,'admin','active','late@example.test','$argon2id$synthetic',clock_timestamp())"""), owner)
        db.execute(sa.text("""INSERT INTO mfa_credentials(id,owner_id,state,encrypted_seed,confirmed_at,last_accepted_step)
            VALUES(gen_random_uuid(),:uid,'active','synthetic',clock_timestamp(),1)"""), owner)
        db.execute(sa.text("""INSERT INTO identity_control.identity_control_audit(id,actor_id,subject_id,action,target_id)
            VALUES(gen_random_uuid(),:uid,:uid,'bootstrap_admin',:uid)"""), owner)
        assert db.scalar(sa.text('SELECT identity_api.admission_used(10)')) == 2
        assert db.execute(sa.text('SELECT * FROM identity_capacity')).one() == before
        assert db.scalar(sa.text("""SELECT NOT has_function_privilege('classroom_web_runtime',
            'identity_api.admission_used(integer)','EXECUTE')"""))


def test_identity_upgrade_preserves_all_accepted_tables_and_repeats(previous_schema):
    database = previous_schema
    upgrade(database, PREVIOUS)
    before = snapshot(database, catalog_tables | task_tables)
    before_names = set(sa.inspect(database.engine).get_table_names())
    upgrade(database, CURRENT)
    assert version(database) == CURRENT
    assert snapshot(database, catalog_tables | task_tables) == before
    from classroom_web.infrastructure.identity_schema import tables as identity_tables
    assert set(sa.inspect(database.engine).get_table_names()) == before_names | set(identity_tables)
    upgrade(database, CURRENT)
    upgrade(database, CURRENT)
    assert snapshot(database, catalog_tables | task_tables) == before


def test_identity_failure_rolls_back_ddl_data_and_alembic_version(previous_schema):
    database = previous_schema
    upgrade(database, PREVIOUS)
    before = snapshot(database, catalog_tables | task_tables)
    scratch = ROOT / "work/pr03a/migration-failure" / uuid4().hex
    scratch.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(BACKEND / "migrations", scratch)
    source = scratch / "versions/0004_identity.sql"
    source.write_text(source.read_text("utf-8") + "\nUPDATE users SET revision=revision+1;\nSELECT 1/0;\n", "utf-8")
    with pytest.raises(sa.exc.DBAPIError) as caught:
        upgrade(database, CURRENT, scratch)
    assert caught.value.orig.sqlstate == "22012"
    assert version(database) == PREVIOUS
    assert snapshot(database, catalog_tables | task_tables) == before
    names = set(sa.inspect(database.engine).get_table_names())
    assert "invitations" not in names
    assert "pending_registrations" not in names
    upgrade(database, CURRENT)
    assert version(database) == CURRENT


def test_identity_downgrade_refuses_to_destroy_identity_ledgers(previous_schema):
    database = previous_schema
    upgrade(database, CURRENT)
    before = snapshot(database, catalog_tables | task_tables)
    names = set(sa.inspect(database.engine).get_table_names())
    cfg = migration_config(database.url.render_as_string(hide_password=False))
    with pytest.raises(RuntimeError):
        with database.engine.connect() as connection:
            cfg.attributes["connection"] = connection
            command.downgrade(cfg, PREVIOUS)
    assert version(database) == CURRENT
    assert snapshot(database, catalog_tables | task_tables) == before
    assert set(sa.inspect(database.engine).get_table_names()) == names
