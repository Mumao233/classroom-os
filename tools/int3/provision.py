"""Provision only a newly owned loopback TEST cluster and its two independent S3 services."""
from datetime import datetime, timedelta, timezone
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import secrets
import socket
from uuid import UUID, uuid4

from alembic import command
from alembic.config import Config
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
import psycopg
import sqlalchemy as sa

from classroom_web.application.identity import token_digest
from classroom_web.domain.data import OwnerContext
from classroom_web.domain.filetrans import DESTINATION
from classroom_web.infrastructure.auth_crypto import Credentials
from classroom_web.infrastructure.auth_repository import SESSION, TRUST_SESSION, VERIFIER
from classroom_web.infrastructure.billing_schema import candidate_ddl, integration_ddl
from classroom_web.infrastructure.cache_recovery_mail import CACHE_DIGEST_CALLS
from classroom_web.infrastructure.database import Database
from classroom_web.test_support import synthetic_connect_args, validate_test_database_target


ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / 'web/backend'
GROUPS = dict(runtime='classroom_web_runtime', identity='classroom_web_identity',
              deletion='classroom_web_deletion_worker', scheduler='classroom_web_scheduler',
              billing_operator='classroom_billing_operator', billing_reconciler='classroom_billing_reconciler')
FUNCTIONS = {
    'verifier': ('identity_api', [f'{name}(jsonb)' for name in sorted(VERIFIER)]),
    'session': ('identity_api', [f'{name}(jsonb)' for name in sorted(SESSION)]),
    'auth_mail': ('identity_api', ['claim_auth_mail(jsonb)', 'read_auth_mail_delivery(jsonb)', 'finish_auth_mail(jsonb)']),
    'billing_gateway': ('billing_api', ['issue_admin_proof(jsonb)', 'apply_admin(jsonb)', 'read_admin(jsonb)', 'installation_id()']),
}


def save(path, value):
    temp = path.with_suffix('.new')
    temp.write_text(json.dumps(value, indent=2) + '\n', encoding='utf8')
    os.replace(temp, path)


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    return port if port != 5432 else free_port()


def test_certificate(state):
    now = datetime.now(timezone.utc)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'INT-3 synthetic localhost')])
    issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'INT-3 private guest CA')])
    signer = ec.generate_private_key(ec.SECP256R1())
    authority = x509.SubjectKeyIdentifier.from_public_key(signer.public_key())
    ca = (x509.CertificateBuilder().subject_name(issuer).issuer_name(issuer).public_key(signer.public_key())
          .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=1))
          .not_valid_after(now+timedelta(days=30)).add_extension(x509.BasicConstraints(True,0), True)
          .add_extension(authority, False)
          .add_extension(x509.KeyUsage(False,False,False,False,False,True,True,False,False), True)
          .sign(signer,hashes.SHA256()))
    key = ec.generate_private_key(ec.SECP256R1())
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(issuer).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=1))
            .not_valid_after(now + timedelta(days=30))
            .add_extension(x509.BasicConstraints(False,None), True)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(authority),False)
            .add_extension(x509.KeyUsage(True,False,False,False,False,False,False,False,False),True)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]), False)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
            .sign(signer, hashes.SHA256()))
    (state/'test-ca.pem').write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    (state/'localhost.pem').write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (state/'localhost-key.pem').write_bytes(key.private_bytes(serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))


def generated(state):
    """Passwords are created before the seed transaction. A restart reuses their original files."""
    inventory = state / 'inventory.json'
    if inventory.exists():
        return json.loads(inventory.read_text(encoding='utf8'))
    if (state/'pg').exists():
        raise RuntimeError('Private deployment inventory missing')
    from object_service import _ports

    media, ledger = _ports(), _ports()
    ports = lambda values: set(values) | {p + 10000 for p in values}
    while ports(media) & ports(ledger):
        ledger = _ports()
    pg, https = free_port(), free_port()
    while pg == https or {pg, https} & (ports(media) | ports(ledger)):
        pg, https = free_port(), free_port()
    info = dict(pg_port=pg, https_port=https, database='pr02a_int3_' + uuid4().hex[:12],
                admin_login='pr02a_int3_boot_' + uuid4().hex[:12], objects={})
    (state/'bootstrap.pw').write_text(secrets.token_urlsafe(32), encoding='ascii')

    def secret_file(name, value):
        (state/name).write_text(value, encoding='ascii')
        return {'file': name}

    consent_text = {k: '仅供 VMware 合成数据联调（'+k+'）。' for k in ('microphone','recovery','asr')}
    config = dict(environment='synthetic', origin=f'https://127.0.0.1:{https}', database={}, keys={},
                  minimum_client_build='web-alpha-0.1.0-pr09a',
                  paths=dict(contract=str(ROOT/'docs/web-alpha/architecture/contracts/openapi.json'),
                             frontend=str(ROOT/'web/frontend/dist'), private_dir=str(state/'runtime'),
                             password_list=str(state/'password-list.txt')),
                  features={**dict.fromkeys(('qa','review','sync','capture','asr','filetrans'), True),
                            'trust_device': False, 'account_deletion': False, 'cache_recovery': False},
                  billing_actor=str(uuid4()), prices={k: str(uuid4()) for k in ('qa','review','asr','filetrans')},
                  capture_consents={k: {'version': hashlib.sha256(text.encode('utf8')).hexdigest(), 'text':text}
                                    for k,text in consent_text.items()})
    (state/'runtime/mailbox').mkdir(parents=True, exist_ok=True)
    for role in (*GROUPS, *FUNCTIONS):
        login = 'pr02a_int3_' + role
        password = secrets.token_urlsafe(32)
        url = f'postgresql+psycopg://{login}:{password}@127.0.0.1:{pg}/{info["database"]}'
        config['database'][role] = secret_file(role + '.dsn', url)
    for key in ('encryption','commitment','cursor','confirmation','cache','mail'):
        config['keys'][key] = secret_file(key + '.key', secrets.token_hex(32))
    for name, values in (('media', media), ('ledger', ledger)):
        directory = state / name
        (directory/'data').mkdir(parents=True, exist_ok=True)
        access, secret = secrets.token_urlsafe(16), secrets.token_urlsafe(32)
        save(directory/'s3.json', {'identities': [{'name': 'int3-synthetic',
             'credentials': [{'accessKey': access, 'secretKey': secret}],
             'actions': ['Admin','Read','Write','List','Tagging']}]})
        info['objects'][name] = values
        config[name] = dict(endpoint=f'http://127.0.0.1:{values[3]}', bucket='int3-'+name, region='us-east-1',
                            access_key=secret_file(name+'.access', access), secret_key=secret_file(name+'.secret', secret))
    blocked = (hashlib.sha256(b'int3-synthetic-blocked-password').hexdigest() + '\n').encode('ascii')
    (state/'password-list.txt').write_bytes(blocked)
    config['password_policy'] = dict(sha256=hashlib.sha256(blocked).hexdigest(),
        expires_at=(datetime.now(timezone.utc) + timedelta(days=30)).isoformat())
    accounts = {role: dict(id=config['billing_actor'] if role=='admin' else str(uuid4()),
                           email=role+'@int3.example.test', password=secrets.token_urlsafe(24)) for role in ('admin','student')}
    accounts['admin']['totp_seed'] = Credentials.new_seed()
    accounts['invitation'] = secrets.token_urlsafe(32)
    save(state/'accounts.json', accounts)
    test_certificate(state)
    save(state/'runtime.json', config)
    save(inventory, info)
    return info


def migration(state, info, established):
    port, login, db = info['pg_port'], info['admin_login'], info['database']
    password = (state/'bootstrap.pw').read_text(encoding='ascii').strip()
    url = validate_test_database_target(f'postgresql+psycopg://{login}:{password}@127.0.0.1:{port}/{db}')
    with psycopg.connect(host=url.host, port=port, user=login, password=password,
                         dbname='postgres', autocommit=True, **synthetic_connect_args()) as control:
        directory, address = control.execute("SELECT current_setting('data_directory'),current_setting('listen_addresses')").fetchone()
        if not Path(directory).samefile(state/'pg') or address != '127.0.0.1':
            raise RuntimeError('PostgreSQL directory or bind address mismatch')
        if not control.execute('SELECT 1 FROM pg_database WHERE datname=%s', (db,)).fetchone():
            if established:
                raise RuntimeError('the database is missing from an established instance')
            control.execute(psycopg.sql.SQL('CREATE DATABASE {} TEMPLATE template0').format(psycopg.sql.Identifier(db)))
    engine = sa.create_engine(url, hide_parameters=True, poolclass=sa.pool.NullPool)
    config = json.loads((state/'runtime.json').read_text(encoding='utf8'))
    accounts = json.loads((state/'accounts.json').read_text(encoding='utf8'))
    try:
        with engine.connect() as c:
            cfg = Config(str(BACKEND/'alembic.ini'))
            cfg.set_main_option('script_location', str(BACKEND/'migrations'))
            cfg.attributes['connection'] = c
            command.upgrade(cfg, 'head')
        with engine.begin() as c:
            if not c.scalar(sa.text('SELECT EXISTS(SELECT FROM users WHERE id=:id)'), {'id': UUID(config['billing_actor'])}):
                if established:
                    raise RuntimeError('the accounts are missing from an established instance')
                c.exec_driver_sql(candidate_ddl() + integration_ddl(), execution_options={'no_parameters': True})
                for role in config['database']:
                    dsn = validate_test_database_target((state/config['database'][role]['file']).read_text(encoding='ascii'))
                    # Role names and function signatures are internal constants. Use libpq literal escaping for the password.
                    who = psycopg.sql.Identifier(dsn.username)
                    inheritance = psycopg.sql.SQL('INHERIT' if role in GROUPS else 'NOINHERIT')
                    query = psycopg.sql.SQL('CREATE ROLE {} LOGIN {} NOSUPERUSER NOCREATEDB NOCREATEROLE '
                        'NOREPLICATION NOBYPASSRLS PASSWORD {}').format(who, inheritance, psycopg.sql.Literal(dsn.password))
                    c.exec_driver_sql(query.as_string(c.connection.driver_connection))
                    if role in GROUPS:
                        c.exec_driver_sql(f'GRANT {GROUPS[role]} TO "{dsn.username}"')
                    else:
                        schema, functions = FUNCTIONS[role]
                        c.exec_driver_sql(f'GRANT USAGE ON SCHEMA {schema} TO "{dsn.username}"')
                        for function in functions:
                            c.exec_driver_sql(f'GRANT EXECUTE ON FUNCTION {schema}.{function} TO "{dsn.username}"')
                seed(c, state, config, accounts)
            # These inputs may be enabled after an existing synthetic instance was seeded.
            if config['features'].get('trust_device') is True:
                session_dsn = validate_test_database_target(
                    (state/config['database']['session']['file']).read_text(encoding='ascii'))
                if session_dsn.username != 'pr02a_int3_session':
                    raise RuntimeError('unexpected synthetic session login')
                for name in sorted(TRUST_SESSION):
                    c.exec_driver_sql(f'GRANT EXECUTE ON FUNCTION identity_api.{name}(jsonb) TO pr02a_int3_session')
                c.execute(sa.text("""UPDATE identity_control.cache_policy SET enabled=true,
                    policy_revision='tbd03-20261209',reauth_window_seconds=120 WHERE singleton"""))
                if config['features'].get('cache_recovery') is True:
                    c.execute(sa.text('UPDATE identity_control.cache_policy SET history_enabled=true WHERE singleton'))
            if config['features'].get('cache_recovery') is True:
                mail_dsn = validate_test_database_target(
                    (state/config['database']['auth_mail']['file']).read_text(encoding='ascii'))
                if mail_dsn.username != 'pr02a_int3_auth_mail':
                    raise RuntimeError('unexpected synthetic mail login')
                for name in CACHE_DIGEST_CALLS:
                    c.exec_driver_sql(f'GRANT EXECUTE ON FUNCTION identity_api.{name}(jsonb) TO pr02a_int3_auth_mail')
    finally:
        engine.dispose()
    if 'course_id' in accounts:
        return
    runtime = Database((state/'runtime.dsn').read_text(encoding='ascii'))
    try:
        with runtime.transaction(OwnerContext(UUID(accounts['student']['id']))) as tx:
            # Atomic data bootstrap; recover IDs after a crash between commit and account file write.
            course = tx.connection.execute(sa.text(
                "SELECT id FROM courses WHERE owner_id=:owner AND name='INT3 synthetic course' ORDER BY id LIMIT 1"),
                {'owner': UUID(accounts['student']['id'])}).scalar()
            if course is None:
                semester = tx.catalog.create_semester('INT3 synthetic semester')
                course = tx.catalog.create_course(semester.id, 'INT3 synthetic course').id
                tx.catalog.create_class_session(course, 'INT3 synthetic classroom')
        accounts['course_id'] = str(course)
        save(state/'accounts.json', accounts)
    finally:
        runtime.dispose()


def seed(c, state, config, accounts):
    keys = {k: bytes.fromhex((state/config['keys'][k]['file']).read_text(encoding='ascii')) for k in ('encryption','commitment')}
    crypto = Credentials(encryption_key=keys['encryption'], commitment_key=keys['commitment'])
    admin = UUID(accounts['admin']['id'])
    for role in ('admin','student'):
        account = accounts[role]
        c.execute(sa.text("""INSERT INTO users(id,normalized_email,password_hash,role,state,email_verified_at)
            VALUES(:id,:email,:hash,:role,'active',clock_timestamp())"""), dict(id=UUID(account['id']),
                      email=account['email'], hash=crypto.hash(account['password']), role=role))
    factor = uuid4()
    c.execute(sa.text("""INSERT INTO mfa_credentials(id,owner_id,state,encrypted_seed,confirmed_at)
            VALUES(:id,:admin,'active',:seed,clock_timestamp())"""),
            dict(id=factor, admin=admin, seed=crypto.seal(str(admin), str(factor), accounts['admin']['totp_seed'])))
    c.execute(sa.text("""INSERT INTO invitations(id,created_by,token_hash,status,expires_at)
            VALUES(:id,:admin,:digest,'open',clock_timestamp()+interval '7 days')"""),
            dict(id=uuid4(), admin=admin, digest=token_digest(accounts['invitation'])))
    c.execute(sa.text("""INSERT INTO retention_policies(version,media_kind,max_lifetime,approval_reference,synthetic)
            VALUES('int3-synthetic','audio_chunk',interval '7 days','VMware synthetic only',true)"""))
    c.execute(sa.text('INSERT INTO capture_consent_texts(kind,version,body) VALUES(:kind,:version,:text)'),
              [dict(kind=kind, **consent) for kind, consent in config['capture_consents'].items()])
    c.execute(sa.text("""UPDATE capture_policy SET enabled=true,lease_seconds=30,recovery_seconds=30,
            max_epoch_samples=115200000,max_chunks=50000,microphone_consent_version=:microphone,
            recovery_consent_version=:recovery,asr_consent_version=:asr,retention_policy_version='int3-synthetic'"""),
            {k: consent['version'] for k,consent in config['capture_consents'].items()})
    flags = dict.fromkeys(('billing','registration','new_capture','asr_streaming','asr_filetrans','ai_interaction','ai_summary'), True)
    revision = c.scalar(sa.text('SELECT revision FROM billing_control.switches'))
    c.execute(sa.text("""SELECT billing_api.update_switches(:admin,:op,:rev,CAST(:flags AS jsonb),'INT3 synthetic only')"""),
              dict(admin=admin, op=uuid4(), rev=revision, flags=json.dumps(flags)))
    c.execute(sa.text('SELECT billing_api.maintain_period(:admin)'), {'admin': admin})
    destinations = {'qa': ('fake','qa-deterministic-v1','synthetic',['input_tokens','output_tokens']),
                    'review': ('fake','review-deterministic-v1','synthetic',['input_tokens','output_tokens']),
                    'asr': ('aliyun','qwen-audio-3.1-asr-flash-streaming','cn-beijing',['audio_duration_ms','input_tokens','output_tokens']),
                    'filetrans': (DESTINATION['provider'],DESTINATION['model'],DESTINATION['region'],['audio_duration_ms'])}
    for key, (provider, model, region, meters) in destinations.items():
        rates = {m: {'microyuan': 0 if key == 'asr' and m=='audio_duration_ms' else 1, 'units': 1} for m in meters}
        c.execute(sa.text("""INSERT INTO price_catalog(id,provider,model,region,revision,currency,rates,
                minimum_microyuan,synthetic,effective_at) VALUES(:id,:p,:m,:r,:rev,'CNY',CAST(:rates AS jsonb),
                0,true,'2020-01-01T00:00:00Z')"""), dict(id=UUID(config['prices'][key]),p=provider,m=model,
                r=region,rev=config['prices'][key],rates=json.dumps(rates)))
