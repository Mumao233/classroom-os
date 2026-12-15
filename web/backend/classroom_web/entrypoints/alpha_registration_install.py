"""Operator-only Alpha migration. Run inside the operator's existing transaction.

A cutback disables registration and invalidates challenges. Never undo the
capacity/activation changes or remove verified students when reverting code.
"""
from contextlib import contextmanager
from pathlib import Path
import re

from sqlalchemy.engine import Connection

from .runtime_config import ConfigurationError
from .text_beta_install import ADMISSION


@contextmanager
def _transaction(db):
    """Use psycopg directly; respect a surrounding operator/SQLAlchemy transaction."""
    if isinstance(db, Connection):
        db.exec_driver_sql('SELECT 1')  # materialize the outer transaction before the savepoint
        db = db.connection.driver_connection
    with db.transaction():
        yield db


def _scalar(db, sql, params=None):
    row = db.execute(sql, params).fetchone()
    if row is None:
        raise ConfigurationError('registration operator query returned no row')
    return row[0]


def _roles(db, gateway):
    name = _scalar(db, 'SELECT current_database()')
    if name == 'classroom_text' and gateway == 'classroom_text_gateway':
        return 'classroom_alpha_signup_writer'
    if name.startswith('pr02a_test_') and re.fullmatch(r'pr02a_observer_[a-f0-9]{32}', gateway):
        return gateway.replace('observer', 'signup')
    raise ConfigurationError('registration requires the isolated Alpha database')


def _check(db, gateway):
    writer = _roles(db, gateway)
    ok = _scalar(db, """
        SELECT n.nspowner=r.oid AND NOT (r.rolsuper OR r.rolinherit OR r.rolcanlogin OR r.rolcreaterole
                 OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
           AND NOT EXISTS(SELECT FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid)
           AND p.proowner=r.oid AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog']
           AND obj_description(p.oid,'pg_proc')='classroom-alpha-registration-2'
           AND NOT has_function_privilege(g.oid,'alpha_registration.manage(jsonb,uuid)','EXECUTE')
           AND EXISTS (SELECT FROM pg_proc m WHERE m.oid=to_regprocedure('alpha_registration.manage(jsonb,uuid)')
                       AND m.proowner=r.oid AND m.prosecdef AND m.proconfig=ARRAY['search_path=pg_catalog']
                       AND has_function_privilege('classroom_web_session_writer',m.oid,'EXECUTE'))
           AND p.proacl IS NOT NULL AND has_function_privilege(g.oid,p.oid,'EXECUTE')
           AND NOT EXISTS (SELECT FROM aclexplode(p.proacl) x WHERE x.grantee<>r.oid
                             AND (x.grantee<>g.oid OR x.is_grantable))
           AND has_schema_privilege(g.oid,n.oid,'USAGE') AND NOT has_schema_privilege(g.oid,n.oid,'CREATE')
           AND (SELECT count(*) FROM pg_class c WHERE c.relnamespace=n.oid AND c.relkind='r'
                    AND c.relowner=r.oid AND c.relname IN ('settings','codes','consents','attempts','revisions'))=5
           AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace=n.oid AND c.relkind IN ('r','p','v','m')
              AND (has_any_column_privilege(g.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
                OR has_table_privilege(g.oid,c.oid,'DELETE,TRUNCATE,TRIGGER')))
           AND NOT (g.rolsuper OR g.rolinherit OR g.rolbypassrls OR g.rolcreaterole OR g.rolcreatedb OR g.rolreplication)
           AND NOT EXISTS(SELECT FROM pg_auth_members m WHERE m.member=g.oid)
           AND NOT has_function_privilege(g.oid,'alpha_registration.lock_admission()','EXECUTE')
           AND EXISTS (SELECT FROM pg_proc gate WHERE gate.oid='alpha_registration.lock_admission()'::regprocedure
                       AND gate.proowner='classroom_web_eraser'::regrole
                       AND gate.prosecdef AND gate.proconfig=ARRAY['search_path=pg_catalog'])
           AND EXISTS(SELECT FROM alpha_registration.settings WHERE singleton AND site_total>0 AND sent_total>=0)
           AND EXISTS(SELECT FROM public.identity_capacity WHERE id=1 AND NOT registration_enabled
                       AND max_active_users=10 AND activated_count>=10)
           AND EXISTS(SELECT FROM pg_constraint WHERE conrelid='public.identity_capacity'::regclass
                       AND conname='text_only_identity_capacity' AND convalidated)
        FROM pg_namespace n, pg_roles r, pg_roles g, pg_proc p
        WHERE n.nspname='alpha_registration' AND r.rolname=%(writer)s AND g.rolname=%(gateway)s
          AND p.oid=to_regprocedure('alpha_registration.access(jsonb)')
    """, dict(writer=writer, gateway=gateway))
    if ok is not True:
        raise ConfigurationError('registration installation verification failed')


def install(db, *, gateway='classroom_text_gateway'):
    """Repeatable installation, never implicitly changes the switch."""
    with _transaction(db) as connection:
        _install(connection, gateway)


def _install(db, gateway):
    writer = _roles(db, gateway)
    db.execute("SELECT pg_advisory_xact_lock(hashtextextended('alpha-registration-install', 0))")
    fresh = _scalar(db, "SELECT to_regnamespace('alpha_registration') IS NULL")
    if fresh:
        ready = _scalar(db, """
            SELECT public.classroom_web_schema_revision()='0029_admin_seat'
                AND to_regclass('identity_control.beta_issuance') IS NOT NULL
                AND to_regprocedure('alpha_cloud.access(jsonb)') IS NOT NULL
                AND EXISTS (SELECT FROM public.identity_capacity WHERE id=1 AND max_active_users=10
                            AND NOT registration_enabled AND activated_count=10)
                AND EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.identity_capacity'::regclass
                            AND conname='text_only_identity_capacity' AND convalidated)
        """)
        if ready is not True:
            raise ConfigurationError('registration requires an initialized Alpha installation')
        source = Path(__file__).with_name('alpha_registration.sql').read_text(encoding='utf8')
        statement = source.replace('classroom_text_gateway', gateway).replace('classroom_alpha_signup_writer', writer)
        db.execute(statement.replace('/*ADMISSION*/', ADMISSION.text))
    if fresh or _scalar(db, """
        SELECT EXISTS (SELECT FROM pg_proc p WHERE p.oid=to_regprocedure('alpha_registration.access(jsonb)')
           AND p.proowner=%s::regrole AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog']
           AND obj_description(p.oid,'pg_proc')='classroom-alpha-registration-1')
    """, (writer,)):
        source = Path(__file__).with_name('alpha_site.sql').read_text(encoding='utf8')
        db.execute(source.replace('classroom_text_gateway', gateway).replace('classroom_alpha_signup_writer', writer))
    _check(db, gateway)


def set_enabled(db, enabled, *, email_day=None, ip_hour=None, site_day=None, site_total=None, gateway='classroom_text_gateway'):
    """One transaction also invalidates outstanding codes on shutdown.

    The disable path intentionally does not require a healthy mailer or gateway.
    """
    with _transaction(db) as connection:
        _switch(connection, enabled, email_day, ip_hour, site_day, site_total, gateway)


def _switch(db, enabled, email_day, ip_hour, site_day, site_total, gateway):
    _roles(db, gateway)
    if type(enabled) is not bool:
        raise ValueError('explicit registration switch required')
    if enabled:
        _check(db, gateway)
        for value, maximum in ((email_day, 100), (ip_hour, 1000), (site_day, 10000), (site_total, 1000000000)):
            if value is not None and (type(value) is not int or not 1 <= value <= maximum):
                raise ValueError('invalid registration sending limits')
        _scalar(db, """
            UPDATE alpha_registration.settings SET enabled=true,email_day=coalesce(%s,email_day),
              ip_hour=coalesce(%s,ip_hour), site_day=coalesce(%s,site_day),
              site_total=coalesce(%s,site_total),revision=revision+1 WHERE singleton RETURNING singleton
        """, (email_day, ip_hour, site_day, site_total))
    else:
        _scalar(db, """
            UPDATE alpha_registration.settings SET enabled=false,revision=revision+1 WHERE singleton RETURNING singleton
        """)
        db.execute("UPDATE alpha_registration.codes SET state='closed' WHERE state<>'closed'")
