"""Database function grants checked before serving authenticated traffic."""
from sqlalchemy import text

from ..infrastructure.auth_repository import SESSION, TRUST_SESSION, VERIFIER
from .runtime_config import ConfigurationError, checking


def check_authentication_grants(repository, *, trust_device):
    # Verifier and session are separate NOINHERIT logins. Existing session logins may
    # have been provisioned before 0025, or may retain the grant during a rollback.
    for name, required in [('verifier', VERIFIER), ('session', SESSION)]:
        permitted = SESSION | TRUST_SESSION if name == 'session' else VERIFIER
        if name == 'session' and trust_device:
            required = permitted
        with checking('database.' + name), repository.transaction(verifier=name == 'verifier') as connection:
            allowed = set(connection.scalars(text("""
                SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                 WHERE n.nspname='identity_api' AND p.proname = ANY(:names)
                   AND p.pronargs=1 AND p.proargtypes[0]='jsonb'::regtype
                   AND has_schema_privilege(current_user,n.oid,'USAGE')
                   AND has_function_privilege(current_user,p.oid,'EXECUTE')
            """), {'names': list(SESSION | TRUST_SESSION | VERIFIER)}))
            if not required <= allowed <= permitted:
                raise ConfigurationError(f'database.{name} has incorrect authentication function grants')
