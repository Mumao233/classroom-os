"""Upgrade a real SQL-5 installation in a disposable, guarded PostgreSQL database."""
from hashlib import sha256
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.infrastructure.billing_schema import candidate_ddl, integration_ddl
from conftest import ROOT
from test_task_migrations import previous_schema, upgrade, version


PATCH = ROOT / 'tools/pr12c/owner/sql5-to-sql6.sql'
OLD = 'classroom-admin-0.4.0-sql-5'
NEW = 'classroom-admin-0.4.0-sql-6'
ADJUST = 'billing_api.adjust_quota(uuid,uuid,uuid,bigint,text)'
APPLY = 'billing_api.apply_admin(jsonb)'
STATE = 'billing_api.admin_user_state(uuid,jsonb)'
ADMISSION = 'identity_api.admission_used(integer)'
GUARD = """-- Refuse an incomplete install before the admin gateway can mount.
DO $guard$
BEGIN
  IF to_regprocedure('identity_api.admission_used(integer)') IS NULL THEN
    RAISE EXCEPTION 'billing integration requires 0029_admin_seat';
  END IF;
END $guard$;"""


def _replace_once(text, old, new):
    assert text.count(old) == 1
    return text.replace(old, new)


def _sql5():
    # Exact Git blobs from 7b98e274e66c8014c826b00f923abd2466a61e19. No Git
    # checkout is needed in the guest. Fail before installing any changed DDL.
    schema = _replace_once(candidate_ddl().replace('\r\n', '\n'), NEW, OLD)
    integration = _replace_once(integration_ddl().replace('\r\n', '\n'), NEW, OLD)
    integration = _replace_once(integration, GUARD, '-- Coordinator assigns the formal revision and 04a predecessor.')
    integration = _replace_once(integration, 'IF identity_api.admission_used(capacity) >= capacity THEN',
        "IF (SELECT count(*) FROM public.users WHERE state='active' AND deleted_at IS NULL) >= capacity THEN")
    assert sha256(schema.encode()).hexdigest() == '64421209e97540ba66f1b2a959915a534495d4d2d67265b032608c837473969a'
    assert sha256(integration.encode()).hexdigest() == '102c7cce2800f06c8660321e1d90862d4a13ea2c8b3a43f021852b8153cd8693'
    return schema, integration


def _script(db, sql):
    # SQL bodies include literal percent signs and multiple statements.
    db.exec_driver_sql(sql, execution_options={'no_parameters': True})


def _adjust(db, ids):
    db.execute(sa.text("SELECT set_config('app.owner_id',:owner,true)"), {'owner': str(ids['owner'])})
    db.execute(sa.text("SELECT billing_api.adjust_quota(:actor,:op,:qid,3,'Synthetic adjustment')"), ids)
    assert db.scalar(sa.text('SELECT limit_value FROM public.quota_periods WHERE id=:qid'), ids) == 23


def _seed(db, ids):
    db.execute(sa.text("""INSERT INTO public.users(id,role,state,normalized_email,password_hash,email_verified_at)
        VALUES(:actor,'admin','active','admin@example.test','$argon2id$synthetic',clock_timestamp()),
              (:disabled,'student','disabled','student@example.test','$argon2id$synthetic',clock_timestamp())"""), ids)
    db.execute(sa.text("""INSERT INTO public.mfa_credentials(id,owner_id,state,encrypted_seed,confirmed_at,last_accepted_step)
        VALUES(gen_random_uuid(),:actor,'active','synthetic',clock_timestamp(),1)"""), ids)
    db.execute(sa.text('UPDATE public.identity_capacity SET activated_count=10 WHERE id=1'))
    db.execute(sa.text("""INSERT INTO public.invitations(id,token_hash,status,created_by,activated_user_id,expires_at)
        VALUES(gen_random_uuid(),decode(repeat('ab',32),'hex'),'consumed',:actor,:disabled,now()+interval '1 day')"""), ids)
    db.execute(sa.text("""INSERT INTO identity_control.identity_control_audit(id,actor_id,subject_id,action,target_id,reason)
        VALUES(gen_random_uuid(),:actor,:disabled,'adminUpdateUser',:disabled,'Synthetic suspension')"""), ids)
    db.execute(sa.text("""INSERT INTO public.preauth_receipts(context_hash,operation,operation_key,commitment,result)
        VALUES(CAST(:actor AS text),'adminUpdateUser',gen_random_uuid(),repeat('c',64),
               jsonb_build_object('id',CAST(:disabled AS uuid)))"""), ids)
    db.execute(sa.text('SELECT billing_api.maintain_period(:actor)'), ids)
    db.execute(sa.text("""INSERT INTO public.quota_periods(id,owner_id,resource,period_start,period_end,limit_value)
        SELECT :qid,:owner,'interactive_month_count',period_start,period_end,20 FROM billing_control.platform_budgets"""), ids)
    _adjust(db, ids)

    # Preserve an unresolved charge with no receipt. No worker or provider is involved.
    db.execute(sa.text("""INSERT INTO public.price_catalog(id,provider,model,region,revision,currency,rates,
            minimum_microyuan,synthetic,effective_at)
        VALUES(:price,'mock','mock','test','synthetic','CNY','{}',0,true,now())"""), ids)
    db.execute(sa.text("""INSERT INTO public.tasks(id,owner_id,kind,state,input_ref,may_have_charged)
        VALUES(:task,:owner,'ai_question','unknown','{}',true)"""), ids)
    db.execute(sa.text("""INSERT INTO public.task_attempts(id,owner_id,task_id,attempt_number,state,
            provider,submitted_at,provider_outcome)
        VALUES(:attempt,:owner,:task,1,'unknown','mock',now(),'unknown')"""), ids)
    db.execute(sa.text("""INSERT INTO public.quota_reservations(id,owner_id,task_id,attempt_id,period_start,
            purpose,state,pool,reserved_microyuan,maximum_units,price_id,expires_at)
        SELECT :reservation,:owner,:task,:attempt,period_start,'ai_question','unknown','ai',42,'{}',:price,period_end
        FROM billing_control.platform_budgets"""), ids)
    db.execute(sa.text('SELECT billing_api.sync_exposure(:reservation)'), ids)
    assert db.scalar(sa.text('SELECT unknown FROM billing_control.exposures')) == 42


def _history(db):
    # Hash complete, ordered records so assertion diffs cannot print credential fields.
    result = {}
    for table in ('public.users', 'public.identity_capacity', 'public.mfa_credentials', 'public.invitations',
                  'identity_control.identity_control_audit', 'public.preauth_receipts', 'public.quota_periods',
                  'public.quota_adjustments', 'billing_control.platform_budgets', 'billing_control.switches',
                  'billing_control.audit', 'public.price_catalog', 'public.tasks', 'public.task_attempts',
                  'public.quota_reservations', 'billing_control.exposures'):
        result[table] = db.scalar(sa.text(f"""
            SELECT sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text,'UTF8')) FROM {table} t"""))
        assert result[table] is not None, table
    assert db.scalar(sa.text('SELECT count(*) FROM public.usage_receipts')) == 0
    result['installation'] = db.scalar(sa.text('SELECT billing_api.installation_id()'))
    assert result['installation'] is not None
    return result


def _functions(db):
    query = sa.text("""SELECT oid,proacl::text,proowner,prosecdef,proconfig,obj_description(oid,'pg_proc') AS tag,
        encode(sha256(convert_to(replace(prosrc,chr(13)||chr(10),chr(10)),'UTF8')),'hex') AS body
        FROM pg_proc WHERE oid=to_regprocedure(:name)""")
    return {name: dict(db.execute(query, {'name': name}).mappings().one())
            for name in (ADJUST, APPLY, STATE, ADMISSION)}


def _reject(db, message):
    with pytest.raises(sa.exc.DBAPIError) as caught:
        with db.begin_nested():
            _script(db, PATCH.read_text(encoding='utf-8'))
    assert caught.value.orig.sqlstate == 'P0001'
    assert message in caught.value.orig.diag.message_primary


@pytest.fixture
def legacy(previous_schema):
    database = previous_schema
    ids = dict(owner=database.owner_id, actor=uuid4(), disabled=uuid4(), qid=uuid4(), op=uuid4(),
               price=uuid4(), task=uuid4(), attempt=uuid4(), reservation=uuid4())
    upgrade(database, '0028_draft_reminders')
    assert version(database) == '0028_draft_reminders'
    with database.engine.begin() as db:
        for sql in _sql5():
            _script(db, sql)
        _seed(db, ids)
        history = _history(db)
        _reject(db, 'Unexpected schema')
    upgrade(database, '0029_admin_seat')
    assert version(database) == '0029_admin_seat'
    with database.engine.connect() as db:
        assert _history(db) == history
        before = _functions(db)
        assert before[ADJUST]['tag'] == before[APPLY]['tag'] == OLD
        assert before[STATE]['body'] == 'df1c05985396457cbb443ed112c951b62c698c41063c668069ed53a92ecdd87a'
    return database, ids, history, before


def test_sql5_upgrade_preserves_installation_and_history_and_refuses_replay(legacy):
    database, ids, history, before = legacy
    with database.engine.begin() as db:
        _script(db, PATCH.read_text(encoding='utf-8'))
    expected = {name: values.copy() for name, values in before.items()}
    expected[ADJUST]['tag'] = expected[APPLY]['tag'] = NEW
    expected[STATE]['body'] = 'a3991119af031168ffbf135df8f17c1ba4b9094b5f9b3f06f4446c1d02a70944'
    with database.engine.begin() as db:
        assert _functions(db) == expected
        assert _history(db) == history
        _reject(db, 'Unexpected schema')
        _adjust(db, ids)  # same operator key must not consume quota twice
        assert _history(db) == history
        assert _functions(db) == expected
        # The original student and the legacy administrator both count.
        assert db.scalar(sa.text('SELECT identity_api.admission_used(10)')) == 2
        with db.begin_nested() as probe:
            _script(db, 'SET LOCAL ROLE classroom_web_session_writer')
            restored = db.scalar(sa.text("""SELECT billing_api.admin_user_state(:disabled,
                jsonb_build_object('base_revision',1,'status','active'))"""), ids)
            assert restored['status'] == 'active'
            assert db.scalar(sa.text('SELECT identity_api.admission_used(10)')) == 3
            _script(db, 'RESET ROLE')
            assert db.scalar(sa.text('SELECT activated_count FROM public.identity_capacity')) == 10
            probe.rollback()
        assert _history(db) == history


def test_sql5_upgrade_rejects_source_drift_and_rolls_back_ddl(legacy):
    database, ids, history, before = legacy
    with database.engine.begin() as db:
        for name in (STATE, ADJUST, APPLY, ADMISSION):
            with db.begin_nested() as probe:
                ddl, src = db.execute(sa.text("""SELECT pg_get_functiondef(oid),prosrc FROM pg_proc
                    WHERE oid=to_regprocedure(:name)"""), {'name': name}).one()
                _script(db, _replace_once(ddl, src, src + '\n-- synthetic drift\n'))
                changed = _functions(db)
                assert changed[name]['body'] != before[name]['body']
                assert changed[ADJUST]['tag'] == changed[APPLY]['tag'] == OLD
                _reject(db, 'Unverified billing or admission function')
                assert _functions(db) == changed
                probe.rollback()
        with db.begin_nested() as probe:
            db.execute(sa.text("""INSERT INTO identity_control.identity_control_audit(id,actor_id,subject_id,action,target_id)
                VALUES(gen_random_uuid(),:actor,:actor,'bootstrap_admin',:actor)"""), ids)
            _reject(db, 'historical owner marker')
            probe.rollback()
        assert _functions(db) == before
        assert _history(db) == history

    with pytest.raises(sa.exc.DBAPIError) as caught:
        with database.engine.begin() as db:
            _script(db, PATCH.read_text(encoding='utf-8'))
            changed = _functions(db)
            assert changed[ADJUST]['tag'] == changed[APPLY]['tag'] == NEW
            assert changed[STATE]['body'] != before[STATE]['body']
            db.execute(sa.text('SELECT 1/0'))
    assert caught.value.orig.sqlstate == '22012'
    with database.engine.connect() as db:
        assert _functions(db) == before
        assert _history(db) == history
