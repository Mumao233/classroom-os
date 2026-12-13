"""Offline, one-shot issuance for the dedicated text beta. No HTTP or mail entrypoint.

Install as migrator before enabling the bootstrap login. Run initialize once with
only the temporary login, the auth key pair, an approved local password list and
the recipient's *public* key. Disable that login after use. A delivery is valid
only if its digest matches the committed private authorization record.
"""
from base64 import b64encode
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
from uuid import uuid4

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import pyotp
import sqlalchemy as sa

from ..infrastructure.auth_crypto import Credentials, LocalPasswordPolicy


SCHEMA = 'classroom-text-beta-v1'
SITE = 'https://class.mumao.cc'

# This deployment-specific extension leaves the ordinary admission, recovery
# and owner-only paths untouched. The names below are administrative aliases
# issued in our own namespace, with no mailbox or third-party email assertion.
DDL = r"""
DO $guard$
BEGIN
  IF current_database()<>'classroom_text'
     OR public.classroom_web_schema_revision() IS DISTINCT FROM '0029_admin_seat'
     OR EXISTS (SELECT FROM public.users)
     OR NOT EXISTS (SELECT FROM public.identity_capacity WHERE id=1 AND max_active_users=10
                    AND activated_count=0 AND NOT registration_enabled) THEN
    RAISE EXCEPTION 'text beta installation unavailable';
  END IF;
END $guard$;

CREATE ROLE classroom_beta_bootstrap NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 1;
CREATE ROLE classroom_beta_bootstrap_writer NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER ROLE classroom_beta_bootstrap SET log_parameter_max_length=0;
ALTER ROLE classroom_beta_bootstrap SET log_parameter_max_length_on_error=0;

CREATE TABLE identity_control.beta_bootstrap_authorization (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  recipient_sha256 bytea NOT NULL CHECK(octet_length(recipient_sha256)=32),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  package_sha256 bytea CHECK(octet_length(package_sha256)=32),
  CHECK(expires_at>issued_at AND expires_at<=issued_at+interval '15 minutes'),
  CHECK((consumed_at IS NULL)=(package_sha256 IS NULL))
);
CREATE TABLE identity_control.beta_issuance (
  user_id uuid PRIMARY KEY REFERENCES public.users(id),
  issued_at timestamptz NOT NULL,
  changed_at timestamptz
);
REVOKE ALL ON identity_control.beta_bootstrap_authorization,identity_control.beta_issuance FROM PUBLIC;
GRANT USAGE ON SCHEMA public,identity_control,identity_api TO classroom_beta_bootstrap_writer;
GRANT SELECT,UPDATE(consumed_at,package_sha256) ON identity_control.beta_bootstrap_authorization
  TO classroom_beta_bootstrap_writer;
GRANT SELECT,INSERT(user_id,issued_at),UPDATE(changed_at) ON identity_control.beta_issuance
  TO classroom_beta_bootstrap_writer;
GRANT SELECT(id,max_active_users,activated_count,registration_enabled,revision),
      UPDATE(activated_count,revision,updated_at) ON public.identity_capacity TO classroom_beta_bootstrap_writer;
CREATE POLICY beta_capacity ON public.identity_capacity TO classroom_beta_bootstrap_writer
  USING (id=1) WITH CHECK (id=1 AND max_active_users=10 AND activated_count=10 AND NOT registration_enabled);
GRANT SELECT(id),INSERT(id,created_at,updated_at,normalized_email,password_hash,role,state,email_verified_at)
  ON public.users TO classroom_beta_bootstrap_writer;
CREATE POLICY beta_users ON public.users TO classroom_beta_bootstrap_writer
  USING (true) WITH CHECK (state='active' AND email_verified_at IS NOT NULL AND
    ((role='admin' AND normalized_email='admin@class.mumao.cc') OR
     (role='student' AND normalized_email~'^student(0[1-9]|10)@class\.mumao\.cc$')));
GRANT INSERT(id,owner_id,state,encrypted_seed,confirmed_at,last_accepted_step)
  ON public.mfa_credentials TO classroom_beta_bootstrap_writer;
CREATE POLICY beta_factor ON public.mfa_credentials FOR INSERT TO classroom_beta_bootstrap_writer
  WITH CHECK (state='active' AND confirmed_at IS NOT NULL AND last_accepted_step>=0);
GRANT INSERT(id,created_at,actor_id,subject_id,action,target_id)
  ON identity_control.identity_control_audit TO classroom_beta_bootstrap_writer;
CREATE POLICY beta_admin ON identity_control.identity_control_audit FOR INSERT TO classroom_beta_bootstrap_writer
  WITH CHECK (action='bootstrap_admin' AND actor_id=subject_id AND actor_id=target_id);
GRANT INSERT(id,created_at,subject_user_id,action) ON public.identity_audit TO classroom_beta_bootstrap_writer;
CREATE POLICY beta_audit ON public.identity_audit FOR INSERT TO classroom_beta_bootstrap_writer
  WITH CHECK (action='account_activated' AND subject_user_id IS NOT NULL);
GRANT INSERT(id,created_at,user_id,kind) ON public.identity_events TO classroom_beta_bootstrap_writer;
CREATE POLICY beta_event ON public.identity_events FOR INSERT TO classroom_beta_bootstrap_writer
  WITH CHECK (kind='account_activated');

GRANT CREATE ON SCHEMA public,identity_api TO classroom_beta_bootstrap_writer;
CREATE FUNCTION identity_api.bootstrap_beta(ids uuid[],phcs text[],factor uuid,sealed text,step bigint,
                                            recipient bytea,package bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $setup$
DECLARE at_time timestamptz; alias_name text; account_role text;
BEGIN
  IF session_user<>'classroom_beta_bootstrap'
      OR NOT EXISTS (SELECT FROM pg_roles r WHERE rolname=session_user AND rolcanlogin
          AND NOT (rolsuper OR rolbypassrls OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication)
          AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid))
      OR array_dims(ids) IS DISTINCT FROM '[1:11]' OR array_dims(phcs) IS DISTINCT FROM '[1:11]'
      OR (SELECT count(DISTINCT id) FROM unnest(ids) AS u(id))<>11
      OR (SELECT count(DISTINCT phc) FROM unnest(phcs) AS h(phc)
          WHERE phc~'^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$')<>11
      OR factor IS NULL OR factor=ANY(ids) OR step IS NULL
      OR sealed IS NULL OR sealed!~'^[A-Za-z0-9+/]{80}$'
      OR octet_length(package) IS DISTINCT FROM 32 THEN RETURN false; END IF;

  PERFORM id FROM public.identity_capacity WHERE id=1 AND max_active_users=10
    AND activated_count=0 AND NOT registration_enabled FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT id FROM public.users) THEN RETURN false; END IF;
  PERFORM singleton FROM identity_control.beta_bootstrap_authorization
    WHERE singleton AND consumed_at IS NULL AND recipient_sha256=recipient FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  at_time:=clock_timestamp();
  IF step NOT BETWEEN floor(extract(epoch FROM at_time)/30)-1
                  AND floor(extract(epoch FROM at_time)/30)+1 THEN RETURN false; END IF;
  UPDATE identity_control.beta_bootstrap_authorization SET consumed_at=at_time,package_sha256=package
    WHERE singleton AND issued_at<=at_time AND at_time<expires_at AND consumed_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;

  FOR i IN 1..11 LOOP
    IF i=1 THEN
      alias_name:='admin@class.mumao.cc';
      account_role:='admin';
    ELSE
      alias_name:='student'||lpad((i-1)::text,2,'0')||'@class.mumao.cc';
      account_role:='student';
    END IF;
    INSERT INTO public.users(id,created_at,updated_at,normalized_email,password_hash,role,state,email_verified_at)
      VALUES(ids[i],at_time,at_time,alias_name,phcs[i],account_role,'active',at_time);
    INSERT INTO identity_control.beta_issuance(user_id,issued_at) VALUES(ids[i],at_time);
    IF i=1 THEN
      INSERT INTO public.mfa_credentials(id,owner_id,state,encrypted_seed,confirmed_at,last_accepted_step)
        VALUES(factor,ids[i],'active',sealed,at_time,step);
      INSERT INTO identity_control.identity_control_audit(id,created_at,actor_id,subject_id,action,target_id)
        VALUES(gen_random_uuid(),at_time,ids[i],ids[i],'bootstrap_admin',ids[i]);
      -- 0029 requires the sole admin audit to precede every other account.
      -- Transaction timestamps (the table defaults) would tie all 11 rows.
      at_time:=greatest(clock_timestamp(),at_time+interval '1 microsecond');
    ELSE
      INSERT INTO public.identity_audit(id,created_at,subject_user_id,action)
        VALUES(gen_random_uuid(),at_time,ids[i],'account_activated');
      INSERT INTO public.identity_events(id,created_at,user_id,kind)
        VALUES(gen_random_uuid(),at_time,ids[i],'account_activated');
    END IF;
  END LOOP;
  UPDATE public.identity_capacity SET activated_count=10,revision=revision+1,updated_at=at_time WHERE id=1;
  IF NOT FOUND THEN RAISE EXCEPTION 'beta capacity unavailable'; END IF;
  RETURN true;
END $setup$;
ALTER FUNCTION identity_api.bootstrap_beta(uuid[],text[],uuid,text,bigint,bytea,bytea)
  OWNER TO classroom_beta_bootstrap_writer;
REVOKE ALL ON FUNCTION identity_api.bootstrap_beta(uuid[],text[],uuid,text,bigint,bytea,bytea) FROM PUBLIC;
GRANT USAGE ON SCHEMA identity_api TO classroom_beta_bootstrap;
GRANT EXECUTE ON FUNCTION identity_api.bootstrap_beta(uuid[],text[],uuid,text,bigint,bytea,bytea)
  TO classroom_beta_bootstrap;

-- The text service rejects reuse of the current password before hashing.
-- Mark first change atomically with the existing changePassword transaction.
CREATE FUNCTION identity_api.beta_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $changed$
BEGIN
  UPDATE identity_control.beta_issuance SET changed_at=clock_timestamp()
    WHERE user_id=NEW.id AND changed_at IS NULL;
  RETURN NEW;
END $changed$;
ALTER FUNCTION identity_api.beta_changed() OWNER TO classroom_beta_bootstrap_writer;
REVOKE ALL ON FUNCTION identity_api.beta_changed() FROM PUBLIC;
CREATE TRIGGER beta_changed AFTER UPDATE OF password_hash ON public.users
  FOR EACH ROW WHEN (NEW.password_hash IS DISTINCT FROM OLD.password_hash AND
    NEW.password_hash LIKE '$argon2id$%' AND NEW.security_epoch>OLD.security_epoch)
  EXECUTE FUNCTION identity_api.beta_changed();

CREATE FUNCTION public.classroom_web_beta_password_pending() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $pending$
  SELECT NOT EXISTS (SELECT FROM identity_control.beta_issuance
    WHERE user_id=nullif(current_setting('app.owner_id',true),'')::uuid AND changed_at IS NOT NULL)
$pending$;
ALTER FUNCTION public.classroom_web_beta_password_pending() OWNER TO classroom_beta_bootstrap_writer;
REVOKE ALL ON FUNCTION public.classroom_web_beta_password_pending() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_beta_password_pending() TO classroom_web_runtime;
REVOKE CREATE ON SCHEMA public,identity_api FROM classroom_beta_bootstrap_writer;
"""


class BootstrapUnconfirmed(RuntimeError):
    """Check the authorization row before any further action."""


def _recipient(public_der: bytes) -> rsa.RSAPublicKey:
    if type(public_der) is not bytes or not 384 < len(public_der) <= 1024:
        raise ValueError('invalid delivery key')
    key = serialization.load_der_public_key(public_der)
    if (not isinstance(key, rsa.RSAPublicKey) or key.key_size not in (3072, 4096)
            or key.public_numbers().e != 65537
            or key.public_bytes(serialization.Encoding.DER,
                                serialization.PublicFormat.SubjectPublicKeyInfo) != public_der):
        raise ValueError('invalid delivery key')
    return key


def install(db: sa.Connection, public_der: bytes) -> None:
    """Trusted migrator only. Caller owns a single transaction with the service stopped."""
    _recipient(public_der)
    if not db.in_transaction() or db.connection.driver_connection.autocommit:
        raise ValueError('transaction required')
    db.exec_driver_sql(DDL, execution_options={'no_parameters': True})
    db.execute(sa.text("""INSERT INTO identity_control.beta_bootstrap_authorization
        (recipient_sha256,expires_at) VALUES(:digest,clock_timestamp()+interval '10 minutes')"""),
        dict(digest=sha256(public_der).digest()))


def _encrypt(key, accounts) -> bytes:
    def b64(value):
        return b64encode(value).decode('ascii')

    payload = json.dumps(dict(schema=SCHEMA, site=SITE, accounts=accounts)).encode('utf8')
    aes = AESGCM.generate_key(bit_length=256)
    nonce = secrets.token_bytes(12)
    ciphertext = AESGCM(aes).encrypt(nonce, payload, SCHEMA.encode('ascii'))
    wrapped = key.encrypt(aes, padding.OAEP(mgf=padding.MGF1(hashes.SHA256()),
                                           algorithm=hashes.SHA256(), label=None))
    return json.dumps(dict(schema=SCHEMA, key=b64(wrapped), nonce=b64(nonce),
                           data=b64(ciphertext))).encode('ascii')


def _save_once(path: Path, package: bytes) -> None:
    def private(name, flags):
        return os.open(name, flags, 0o600)

    with open(path, 'xb', opener=private) as stream:
        stream.write(package)
        stream.flush()
        os.fsync(stream.fileno())
    if os.name == 'posix':
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


def _issue(engine, crypto, policy, public_der, output):
    recipient = _recipient(public_der)
    if (not engine.hide_parameters or engine.echo or not isinstance(engine.pool, sa.pool.NullPool)
            or engine.url.drivername != 'postgresql+psycopg' or output.exists()):
        raise ValueError('private issuance required')
    ids = [uuid4() for _ in range(11)]
    seed = crypto.new_seed()
    factor = uuid4()
    sealed = crypto.seal(str(ids[0]), str(factor), seed)
    accounts = []
    phcs = []
    for i in range(11):
        role = 'student' if i else 'admin'
        login = (f'student{i:02}' if i else 'admin') + '@class.mumao.cc'
        password = secrets.token_urlsafe(32)
        approval = policy.validate(password, role)
        phcs.append(crypto.hash(password))
        accounts.append(dict(role=role, login=login, password=password, totp=None if i else seed))
    if len({row['password'] for row in accounts}) != 11:
        raise ValueError('independent credentials required')
    package = _encrypt(recipient, accounts)
    with engine.begin() as db:
        if db.connection.driver_connection.autocommit:
            raise ValueError('transaction required')
        db.exec_driver_sql("SET LOCAL statement_timeout='8s'")
        db.exec_driver_sql("SET LOCAL lock_timeout='3s'")
        now = db.scalar(sa.text("""SELECT clock_timestamp()
            WHERE current_user=session_user AND current_setting('log_parameter_max_length')='0'
              AND current_setting('log_parameter_max_length_on_error')='0'"""))
        if now is None:
            raise ValueError('private connection required')
        # Confirm that the provisioned factor round-trips and reserve its current
        # step. First human use still needs an independent, fresh TOTP at sign-in.
        opened = crypto.open(str(ids[0]), str(factor), sealed)
        step = crypto.totp_step(opened, pyotp.TOTP(seed).at(now), now)
        accepted = db.scalar(sa.text("""SELECT identity_api.bootstrap_beta(
            CAST(:ids AS uuid[]),CAST(:phcs AS text[]),:factor,:sealed,:step,:recipient,:package)"""),
            dict(ids=ids, phcs=phcs, factor=factor, sealed=sealed, step=step,
                 recipient=sha256(public_der).digest(), package=sha256(package).digest()))
        if accepted is not True:
            raise ValueError('authorization missing')
        # Durable ciphertext precedes COMMIT. In the ambiguous-commit case
        # preserve it and compare with package_sha256 using the migrator.
        _save_once(output, package)
        policy.current(approval)


def initialize(*, engine: sa.Engine, crypto: Credentials, policy: LocalPasswordPolicy,
               public_der: bytes, output: Path) -> None:
    """No retries or plaintext return values, even on commit/connection failure."""
    try:
        _issue(engine, crypto, policy, public_der, output)
        return
    except (Exception, KeyboardInterrupt):
        pass
    raise BootstrapUnconfirmed('Check the private authorization and package digest before proceeding.')
