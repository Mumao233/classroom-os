"""INT-7b physical upgrade and database privilege boundaries (guest PostgreSQL)."""
import hashlib
import json
import secrets
from datetime import datetime
from uuid import uuid4

from alembic import command
import pytest
import sqlalchemy as sa

from classroom_web.infrastructure.cache_key_crypto import CacheKeyCrypto
from conftest import migration_config
from test_task_migrations import previous_schema, upgrade, version


PREVIOUS = '0025_int7_offline'
CURRENT = '0026_int7b_cache_recovery'
DEFINERS = ('classroom_web_cache_destroyer', 'classroom_web_cache_recovery_writer',
            'classroom_web_cache_rewrapper', 'classroom_web_cache_mail_writer',
            'classroom_web_session_writer')


def seed_key(connection, owner, device, key_version=1):
    metadata = dict(id=uuid4(), owner_id=owner, device_id=device, purpose='draft',
                    class_session_id=None, key_version=key_version)
    crypto = CacheKeyCrypto({'synthetic-v1': secrets.token_bytes(32)}, active_version='synthetic-v1')
    values = {**metadata, **crypto.create(metadata)}
    connection.execute(sa.text("""
        INSERT INTO cache_keys(id,owner_id,device_id,purpose,class_session_id,key_version,kek_version,wrapped_dek)
        VALUES(:id,:owner_id,:device_id,:purpose,:class_session_id,:key_version,:kek_version,:wrapped_dek)
    """), values)
    return metadata['id'], crypto


def test_0027_upgrade_preserves_existing_envelopes_and_refuses_ambiguous_recordings(previous_schema):
    db = previous_schema
    upgrade(db, '0026_int7b_cache_recovery')
    device, ambiguous = uuid4(), uuid4()
    with db.engine.begin() as c:
        c.execute(sa.text("INSERT INTO devices(id,owner_id,device_name) VALUES(:d,:u,'Synthetic source')"),
                  dict(d=device, u=db.owner_id))
        key, crypto = seed_key(c, db.owner_id, device)
        query = sa.text('SELECT * FROM cache_keys WHERE id=:id')
        before = dict(c.execute(query, dict(id=key)).mappings().one())
        c.execute(sa.text("""INSERT INTO cache_keys(id,owner_id,device_id,purpose,class_session_id,key_version,
            wrapped_dek,kek_version) VALUES(:id,:owner,:device,'recording',:classroom,1,:envelope,'synthetic')"""),
            dict(id=ambiguous, owner=db.owner_id, device=device, classroom=db.classroom_id, envelope=secrets.token_bytes(61)))
    with pytest.raises(sa.exc.DBAPIError) as failed:
        upgrade(db, '0027_int7b_recording')
    assert 'unscoped recording envelope' in failed.value.orig.diag.message_primary
    assert version(db) == '0026_int7b_cache_recovery'
    with db.engine.begin() as c:
        c.execute(sa.text("UPDATE cache_keys SET wrapped_dek=NULL,destroyed_at=now() WHERE id=:id"), dict(id=ambiguous))
    upgrade(db, '0027_int7b_recording')
    assert version(db) == '0027_int7b_recording'
    with db.engine.begin() as c:
        after = c.execute(query, dict(id=key)).mappings().one()
        assert after['capture_epoch_id'] is None and all(after[k] == v for k, v in before.items())
        assert secrets.compare_digest(crypto.unwrap(before), crypto.unwrap(after))
        assert not c.scalar(sa.text('SELECT classroom_web_cache_history_enabled()'))
        assert not c.scalar(sa.text("""SELECT has_function_privilege('classroom_web_runtime',
                                     'public.classroom_web_expire_recordings(integer)','EXECUTE')"""))


def test_0028_reconsiders_unresolved_zero_without_changing_key_or_deadline(previous_schema):
    db = previous_schema
    upgrade(db, '0027_int7b_recording')
    row = sa.text('SELECT * FROM cache_keys WHERE id=:id')
    sweep = sa.text('SELECT public.classroom_web_sweep_cache_keys(10)')
    with db.engine.begin() as c:
        c.exec_driver_sql("""UPDATE identity_control.cache_policy SET enabled=true,history_enabled=true,
            policy_revision='synthetic-upgrade',reauth_window_seconds=120""")
        c.execute(sa.text("UPDATE users SET email_verified_at=now(),normalized_email=:email WHERE id=:owner"),
                  dict(owner=db.owner_id, email=f'{db.owner_id}@example.test'))
        _, device, token = legacy_login(c, db.owner_id)
        key, _ = seed_key(c, db.owner_id, device)
        c.execute(sa.text("UPDATE cache_keys SET reported_pending=0,reported_at=clock_timestamp() WHERE id=:id"),
                  dict(id=key))
        assert c.scalar(sa.text('SELECT identity_api.revoke_session(CAST(:p AS jsonb))'),
                        dict(p=json.dumps(dict(token_hash=token, audit_id=str(uuid4()))))) == {}
        c.execute(sa.text('SELECT public.classroom_web_mark_cache_device(:owner,:device,:key)'),
                  dict(owner=db.owner_id, device=device, key=key))
        assert c.scalar(sweep) == 0  # 0027 incorrectly treats the advisory count as final.
        before = dict(c.execute(row, dict(id=key)).mappings().one())
        assert before['destroy_at'] and before['wrapped_dek'] and before['last_reminder_day'] is None

    cfg = migration_config(db.url.render_as_string(hide_password=False))
    with pytest.raises(sa.exc.DBAPIError) as caught, db.engine.begin() as c:
        c.exec_driver_sql('ALTER ROLE classroom_web_cache_mail_writer LOGIN')
        cfg.attributes['connection'] = c
        command.upgrade(cfg, '0028_draft_reminders')
    assert 'isolated NOLOGIN role' in caught.value.orig.diag.message_primary
    assert version(db) == '0027_int7b_recording'

    upgrade(db, '0028_draft_reminders')
    assert version(db) == '0028_draft_reminders'
    with db.engine.begin() as c:
        assert dict(c.execute(row, dict(id=key)).mappings().one()) == before
        columns = c.scalars(sa.text("""SELECT attname FROM pg_attribute
            WHERE attrelid='public.cache_keys'::regclass AND attnum>0 AND NOT attisdropped
              AND has_column_privilege('classroom_web_cache_mail_writer',attrelid,attnum,'SELECT')"""))
        assert set(columns) == {'owner_id', 'id', 'resolved_at', 'revoked_at', 'destroyed_at', 'destroy_at',
                                'reported_pending', 'last_reminder_day', 'purpose'}
        c.exec_driver_sql('SET LOCAL ROLE classroom_web_deletion_worker')
        assert c.scalar(sweep) == 1
        assert c.scalar(sweep) == 0
    with db.engine.connect() as c:
        assert dict(c.execute(row, dict(id=key)).mappings().one()) == dict(before, last_reminder_day=0)
        assert c.execute(sa.text('SELECT message_code,dedupe_key FROM notifications WHERE object_id=:id'),
                         dict(id=key)).one() == ('CACHE_KEY_RECOVERY_DUE', f'cache-key:{key}:0')


def test_0025_upgrade_keeps_existing_key_and_policy_closed(previous_schema):
    database = previous_schema
    upgrade(database, PREVIOUS)
    device = uuid4()
    with database.engine.begin() as c:
        c.execute(sa.text("INSERT INTO devices(id,owner_id,device_name) VALUES(:d,:u,'Synthetic source')"),
                  dict(d=device, u=database.owner_id))
        key, crypto = seed_key(c, database.owner_id, device)
        row = sa.text('SELECT * FROM cache_keys WHERE id=:k')
        before = dict(c.execute(row, dict(k=key)).mappings().one())
        fingerprint = hashlib.sha256(crypto.unwrap(before).encode('ascii')).digest()
    upgrade(database, CURRENT)
    assert version(database) == CURRENT
    with database.engine.begin() as c:
        after = c.execute(row, dict(k=key)).mappings().one()
        assert {k: after[k] for k in before} == before
        assert after['superseded_at'] is after['destroy_at'] is after['destroyed_at'] is None
        assert after['reported_pending'] is after['resolved_at'] is after['last_reminder_day'] is None
        assert hashlib.sha256(crypto.unwrap(after).encode('ascii')).digest() == fingerprint
        c.exec_driver_sql('SET LOCAL ROLE classroom_web_runtime')
        assert c.scalar(sa.text('SELECT classroom_web_cache_history_enabled()')) is False
        for op in ('list', 'recover', 'resolve', 'report'):
            assert c.scalar(sa.text(f"SELECT classroom_web_cache_history_{op}('{{}}'::jsonb)")) == {'error': 'SERVICE_DISABLED'}



def legacy_login(c, owner):
    """0025's complete-login DB function with a synthetic verified challenge."""
    uid, device, session = owner, uuid4(), uuid4()
    token, preauth, verification = (secrets.token_hex(32) for _ in range(3))
    c.execute(sa.text("""INSERT INTO auth_challenges(id,kind,token_hash,expires_at)
        VALUES(gen_random_uuid(),'preauth',:hash,now()+interval '5 minutes')"""), dict(hash=preauth))
    c.execute(sa.text("""INSERT INTO auth_challenges(id,kind,owner_id,token_hash,security_epoch,scope,expires_at)
        SELECT gen_random_uuid(),'verified',id,:hash,security_epoch,
          jsonb_build_object('mode','login','password_hash',password_hash),now()+interval '5 minutes'
        FROM users WHERE id=:owner"""), dict(owner=uid, hash=verification))
    payload = dict(session_hash=token, proof_hash=verification, preauth_hash=preauth, device_id=device,
                   session_id=session, device_name='Synthetic login', audit_id=uuid4())
    value = c.scalar(sa.text('SELECT identity_api.establish_session(CAST(:p AS jsonb))'),
                     dict(p=json.dumps(payload, default=str)))
    assert value['state'] == 'authenticated'
    return session, device, token


def test_0025_logout_then_device_revoke_preserves_middle_login_eligibility(previous_schema):
    db = previous_schema
    upgrade(db, PREVIOUS)
    owner = db.owner_id
    with db.engine.begin() as c:
        c.execute(sa.text("UPDATE users SET email_verified_at=now(),normalized_email=:email WHERE id=:owner"),
                  dict(owner=owner, email=f'{owner}@example.test'))
        old, source, old_token = legacy_login(c, owner)
        key, _ = seed_key(c, owner, source)
        revoked_key, _ = seed_key(c, owner, source, key_version=2)
        c.execute(sa.text('UPDATE cache_keys SET revoked_at=clock_timestamp() WHERE id=:key'), dict(key=revoked_key))
        logout_id = uuid4()
        result = c.scalar(sa.text('SELECT identity_api.revoke_session(CAST(:p AS jsonb))'),
                          dict(p=json.dumps(dict(token_hash=old_token,audit_id=str(logout_id)))))
        assert result == {}
        actual_end = c.scalar(sa.text('SELECT revoked_at FROM auth_sessions WHERE id=:old'),dict(old=old))
        recorded_end = c.scalar(sa.text('SELECT created_at FROM identity_control.identity_control_audit WHERE id=:id'),
                                dict(id=logout_id))
    with db.engine.begin() as c:
        sid, device, token = legacy_login(c, owner)
        middle = c.scalar(sa.text('SELECT established_at FROM auth_sessions WHERE id=:s'),dict(s=sid))
        idem, commitment, proof = uuid4(), secrets.token_hex(32), secrets.token_hex(32)
        c.execute(sa.text("""INSERT INTO reauth_proofs(id,owner_id,session_id,device_id,security_epoch,token_hash,purpose,
            target_id,commitment,operation_key,verified_at,expires_at)
            VALUES(gen_random_uuid(),:owner,:sid,:did,1,:proof,'revokeDevice',:target,:binding,:idem,now(),now()+interval '2 minutes')
        """),dict(owner=owner,sid=sid,did=device,proof=proof,target=source,binding=commitment,idem=idem))
        change = dict(token_hash=token,operation_key=idem,commitment=commitment,reauth_hash=proof,
                      action='revokeDevice',target_id=source,audit_id=uuid4())
        assert c.scalar(sa.text('SELECT identity_api.apply_account_change(CAST(:p AS jsonb))'),
                        dict(p=json.dumps(change,default=str))) == {}
        overwritten = c.scalar(sa.text('SELECT revoked_at FROM auth_sessions WHERE id=:old'),dict(old=old))
        assert actual_end <= recorded_end < middle < overwritten
    upgrade(db, CURRENT)
    with db.engine.begin() as c:
        c.exec_driver_sql("""UPDATE identity_control.cache_policy SET enabled=true,history_enabled=true,
            policy_revision='synthetic-upgrade',reauth_window_seconds=120""")
        recover_id, recover_hash, binding = uuid4(), secrets.token_hex(32), secrets.token_hex(32)
        c.execute(sa.text("""INSERT INTO reauth_proofs(id,owner_id,session_id,device_id,security_epoch,token_hash,purpose,
            target_id,commitment,operation_key,verified_at,expires_at)
            VALUES(gen_random_uuid(),:owner,:sid,:did,1,:proof,'recoverCache',:did,:binding,:idem,now(),now()+interval '2 minutes')
        """), dict(owner=owner, sid=sid, did=device, proof=recover_hash, binding=binding, idem=recover_id))
        c.exec_driver_sql('SET LOCAL ROLE classroom_web_runtime')
        c.execute(sa.text("SELECT set_config('app.owner_id',:owner,true)"),dict(owner=str(owner)))
        principal = dict(owner_id=owner,session_id=sid,device_id=device,security_epoch=1,role='student')
        page = c.scalar(sa.text('SELECT public.classroom_web_cache_history_list(CAST(:p AS jsonb))'),
                        dict(p=json.dumps(dict(principal,limit=10),default=str)))
        item, = page['items']
        assert item['key_id'] == str(key) and item['requires_new_login'] is False
        # This synthetic owner has no password, so RLS hides the row itself from the runtime role.
        assert datetime.fromisoformat(item['superseded_at']) == recorded_end
        release = sa.text('SELECT public.classroom_web_cache_history_recover(CAST(:p AS jsonb))')
        request = dict(principal, key_epoch=1, key_id=key, source_device_id=source, scope='drafts',
                       class_session_id=None, recovery_confirmed=True, purpose='recoverCache',
                       reauth_hash=recover_hash, commitment=binding, operation_key=recover_id)
        assert c.scalar(release, dict(p=json.dumps(request, default=str)))['policy_revision'] == 'synthetic-upgrade'
        request['key_id'] = revoked_key
        assert c.scalar(release, dict(p=json.dumps(request, default=str))) == {'error': 'FORBIDDEN'}


def test_lifecycle_function_owners_and_runtime_direct_writes(pg, owners):
    owner, device = owners.a.owner_id, uuid4()
    with pg.admin.begin() as c:
        c.execute(sa.text("INSERT INTO devices(id,owner_id,device_name) VALUES(:d,:u,'Synthetic')"), dict(d=device, u=owner))
        key, _ = seed_key(c, owner, device)
        functions = (
            ('public.classroom_web_cache_history_recover(jsonb)', 'classroom_web_cache_recovery_writer', True),
            ('public.classroom_web_cache_history_resolve(jsonb)', 'classroom_web_cache_recovery_writer', True),
            ('public.classroom_web_cache_history_report(jsonb)', 'classroom_web_cache_recovery_writer', True),
            ('public.classroom_web_mark_cache_device(uuid,uuid,uuid)', 'classroom_web_cache_destroyer', False),
            ('public.classroom_web_sweep_cache_keys(integer)', 'classroom_web_cache_destroyer', False),
            ('public.classroom_web_cache_rewrap_cas(uuid,text,bytea,text,bytea)', 'classroom_web_cache_rewrapper', False),
        )
        for signature, role, runtime_execute in functions:
            actual = c.execute(sa.text("""
                SELECT r.rolname,p.prosecdef,p.proconfig,r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolinherit
                    OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
                    OR EXISTS (SELECT FROM pg_auth_members m WHERE r.oid IN (m.roleid,m.member)),
                  EXISTS(SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                    WHERE a.grantee=0 AND a.privilege_type='EXECUTE'),
                  has_function_privilege('classroom_web_runtime',p.oid,'EXECUTE')
                  FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.oid=to_regprocedure(:sig)
            """), dict(sig=signature)).one()
            assert actual[0:2] == (role, True)
            assert [setting.replace(' ', '') for setting in actual[2]] in (
                ['search_path=pg_catalog,pg_temp'], ['search_path=pg_catalog'])
            assert actual[3:] == (False, False, runtime_execute)
    for statement in (
        'UPDATE cache_keys SET wrapped_dek=NULL,destroyed_at=now() WHERE id=:k',
        "UPDATE cache_keys SET wrapped_dek=wrapped_dek,kek_version='synthetic-v2' WHERE id=:k",
        "UPDATE cache_keys SET destroy_at=now()+interval '181 days' WHERE id=:k",
        'UPDATE cache_keys SET superseded_at=now() WHERE id=:k',
        'UPDATE cache_keys SET reported_pending=0,reported_at=now() WHERE id=:k',
        'DELETE FROM cache_keys WHERE id=:k',
        'INSERT INTO identity_control.cache_recovery_releases(owner_id,key_id,session_id) VALUES(:u,:k,:s)',
        "INSERT INTO cache_keys(id,owner_id,device_id,purpose,key_version,kek_version,destroyed_at) "
        "VALUES(:s,:u,:d,'draft',2,'synthetic',now())",
    ):
        with pytest.raises(sa.exc.DBAPIError) as caught, pg.db.engine.begin() as c:
            c.execute(sa.text("SELECT set_config('app.owner_id',:owner,true)"), dict(owner=str(owner)))
            c.execute(sa.text(statement), dict(k=key, u=owner, s=uuid4(), d=device))
        assert caught.value.orig.sqlstate == '42501'
    with pg.admin.begin() as c:
        c.execute(sa.text("""
            UPDATE cache_keys SET superseded_at=now()-interval '4320 hours',destroy_at=now(),
              wrapped_dek=NULL,destroyed_at=now() WHERE id=:k
        """), dict(k=key))
    # Even a privileged SQL writer cannot clear the tombstone and restore an envelope.
    for set_clause in ("wrapped_dek=:wrapped,destroyed_at=NULL", "destroy_at=destroy_at+interval '1 hour'",
                       "superseded_at=superseded_at+interval '1 second'"):
        with pytest.raises(sa.exc.IntegrityError) as caught, pg.admin.begin() as c:
            c.execute(sa.text(f'UPDATE cache_keys SET {set_clause} WHERE id=:k'), dict(k=key, wrapped=b'x'*61))
        assert caught.value.orig.sqlstate == '23514'
    with pg.admin.begin() as c:
        assert c.execute(sa.text("""
            SELECT id,device_id,kek_version,wrapped_dek,destroyed_at IS NOT NULL FROM cache_keys WHERE id=:k
        """), dict(k=key)).one() == (key,device,'synthetic-v1',None,True)
    with pytest.raises(sa.exc.IntegrityError) as caught, pg.admin.begin() as c:
        c.execute(sa.text('DELETE FROM cache_keys WHERE id=:k'), dict(k=key))
    assert caught.value.orig.sqlstate == '23514'


def test_0026_rejects_unsafe_preexisting_definer_owners(previous_schema):
    database = previous_schema
    upgrade(database, PREVIOUS)
    # pg already installed head in the guarded fixture cluster. Roll back each
    # role mutation with the failed upgrade so no other database observes it.
    member = 'pr02a_int7b_' + uuid4().hex
    cases = [(role, f'ALTER ROLE {role} LOGIN') for role in DEFINERS]
    role = 'classroom_web_cache_destroyer'
    cases.extend((role, f'ALTER ROLE {role} {attribute}') for attribute in
                 ('INHERIT','SUPERUSER','BYPASSRLS','CREATEDB','CREATEROLE','REPLICATION'))
    cases += [(role, f'GRANT {member} TO {role}'), (role, f'GRANT {role} TO {member}')]
    for role, statement in cases:
        cfg = migration_config(database.url.render_as_string(hide_password=False))
        with pytest.raises(sa.exc.DBAPIError) as caught, database.engine.begin() as c:
            c.exec_driver_sql(f'CREATE ROLE {member} NOLOGIN NOINHERIT')
            c.exec_driver_sql(statement)
            cfg.attributes['connection'] = c
            command.upgrade(cfg, CURRENT)
        assert 'isolated NOLOGIN role' in caught.value.orig.diag.message_primary
        assert version(database) == PREVIOUS
    # The operator is an execution group. An existing independent deployment
    # login may already be provisioned in this cluster for another database.
    cfg = migration_config(database.url.render_as_string(hide_password=False))
    with database.engine.connect() as c, c.begin() as transaction:
        c.exec_driver_sql(f'CREATE ROLE {member} LOGIN NOINHERIT')
        c.exec_driver_sql(f'GRANT classroom_web_cache_operator TO {member}')
        cfg.attributes['connection'] = c
        command.upgrade(cfg, CURRENT)
        assert c.scalar(sa.text('SELECT version_num FROM alembic_version')) == CURRENT
        transaction.rollback()

