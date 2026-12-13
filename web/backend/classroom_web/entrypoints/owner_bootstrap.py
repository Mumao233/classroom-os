"""Interactive, local, one-shot first owner. Never imported by the HTTP service."""
from dataclasses import dataclass
from datetime import datetime, timezone
import getpass
import os
from pathlib import Path
import re
import sys
from uuid import UUID, uuid4
import warnings

import sqlalchemy as sa
from sqlalchemy.engine import make_url

from ..domain.identity import normalize_email
from ..infrastructure.auth_crypto import Credentials, ListApproval, LocalPasswordPolicy
from . import owner_config
from .owner_config import DIGEST, checked_file, checking, read_json, require


@dataclass(frozen=True, repr=False)
class Bootstrap:
    user_id: UUID
    url: sa.engine.URL
    crypto: Credentials
    policy: LocalPasswordPolicy

    @classmethod
    def load(cls, directory):
        """Use only the bootstrap unit's credentials, never the service's database logins."""
        with checking('bootstrap'):
            def private(name):
                path = directory / name
                require(path.is_file() and not path.is_symlink() and path.stat().st_nlink == 1, name)
                if os.name == 'posix':
                    require(path.stat().st_uid in (0, os.geteuid()) and not path.stat().st_mode & 0o077, name)
                return path

            def value(name):
                path = private(name)
                require(path.stat().st_size <= 4096, name)
                token = path.read_text('ascii').removesuffix('\n')
                require(token and token.isprintable() and token == token.strip(), name)
                return token

            settings = read_json(private('deployment'))
            uid = UUID(settings['user_id'])
            require(settings['environment'] == 'owner-only' and str(uid) == settings['user_id']
                    and uid.version == 4, 'owner identity')
            approval = ListApproval(settings['password_sha256'], datetime.fromisoformat(settings['password_expires']))
            require(approval.expires_at > datetime.now(timezone.utc)
                    and owner_config.PASSWORD_LIST.stat().st_size <= 64*1024*1024, 'password policy')
            checked_file(owner_config.PASSWORD_LIST, approval.digest)
            policy = LocalPasswordPolicy(owner_config.PASSWORD_LIST, approval)
            policy.current(approval)

            encryption, commitment = value('key-encryption'), value('key-commitment')
            require(all(DIGEST.fullmatch(k) and int(k, 16) for k in (encryption, commitment)), 'key material')
            crypto = Credentials(encryption_key=bytes.fromhex(encryption), commitment_key=bytes.fromhex(commitment))
            raw = value('db-bootstrap')
            url = make_url(raw)
            require(url.drivername == 'postgresql+psycopg' and url.host == '127.0.0.1'
                    and url.port == 5432 and url.database == 'classroom_alpha' and not url.query
                    and url.username == 'classroom_alpha_bootstrap' and url.password
                    and url.password not in (encryption, commitment)
                    and url.render_as_string(hide_password=False) == raw, 'bootstrap database')
            return cls(uid, url, crypto, policy)


def _secret(prompt):
    # getpass normally warns and falls back to plaintext when echo cannot be
    # disabled. The warning must stop the read, even on an apparent TTY.
    with warnings.catch_warnings():
        warnings.simplefilter('error', getpass.GetPassWarning)
        return getpass.getpass(prompt)


def initialize(config, engine):
    """Input is complete before opening a transaction or obtaining any locks."""
    email = normalize_email(_secret('Independently verified owner email: '))
    require(email == normalize_email(_secret('Confirm verified email: ')), 'email confirmation')
    password = _secret('New private administrator password: ')
    require(password == _secret('Confirm password: '), 'password confirmation')
    approval = config.policy.validate(password, 'admin')
    password_hash = config.crypto.hash(password)
    # The owner generates a fresh 160-bit secret in an offline password manager
    # and enrolls it in the authenticator before this prompt. No seed display.
    seed = _secret('New authenticator secret (32 uppercase Base32 characters): ')
    require(re.fullmatch('[A-Z2-7]{32}', seed) and seed != password, 'authenticator')
    code = _secret('Current 6-digit authenticator code: ')
    factor = uuid4()
    sealed = config.crypto.seal(str(config.user_id), str(factor), seed)
    with engine.begin() as db:
        db.exec_driver_sql("SET LOCAL statement_timeout='8s'")
        db.exec_driver_sql("SET LOCAL lock_timeout='3s'")
        now = db.scalar(sa.text("""SELECT clock_timestamp()
            WHERE current_user=session_user AND current_setting('log_parameter_max_length')='0'
              AND current_setting('log_parameter_max_length_on_error')='0'"""))
        require(now is not None, 'private connection')
        step = config.crypto.totp_step(seed, code, now)
        accepted = db.scalar(sa.text("""SELECT identity_api.bootstrap_owner(
                :uid,:address,:phc,:factor,:sealed,:step)"""),
            dict(uid=config.user_id, address=email, phc=password_hash, factor=factor, sealed=sealed, step=step))
        require(accepted is True, 'owner authorization')
        config.policy.current(approval)


def main():
    try:
        require(len(sys.argv) == 1 and sys.platform == 'linux' and sys.version_info[:2] == (3, 12)
                and os.geteuid() != 0 and all(os.isatty(i) for i in (0, 1, 2)), 'private terminal')
        require(not any(name.upper().startswith(('PG', 'AWS_', 'INT3_')) for name in os.environ), 'environment')
        directory = Path(os.environ['CREDENTIALS_DIRECTORY'])
        require(directory.parent == Path('/run/credentials') and directory.resolve(strict=True) == directory
                and directory.is_dir() and not directory.stat().st_mode & 0o077, 'private credentials')
        config = Bootstrap.load(directory)
        engine = sa.create_engine(config.url, poolclass=sa.pool.NullPool, hide_parameters=True,
                                  connect_args={'connect_timeout': 5})
        try:
            initialize(config, engine)
        finally:
            engine.dispose()
    except (Exception, KeyboardInterrupt):
        # A lost commit response cannot be interpreted as failure or retried.
        sys.exit('Owner setup unconfirmed. Check the private audit before any new attempt.')
    print('First administrator confirmed. Close the bootstrap login. Use the next TOTP for sign-in.')


if __name__ == '__main__':
    main()
