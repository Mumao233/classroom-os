"""Account and catalog operations under the current browser session."""
import sqlalchemy as sa

from ..domain.auth import AuthRejected, AuthReply
from ..domain.data import Gone, InactiveOwner, NotFound, RevisionConflict
from ..domain.identity import AuthorizationDenied
from ..domain.tasks import IdempotencyMismatch
from ..infrastructure.auth_crypto import digest
from .catalog_reads import read_catalog
from .catalog_writes import read_profile, write_catalog


WRITES = frozenset((
    'updateProfile', 'createSemester', 'updateSemester', 'createCourse',
    'updateCourse', 'writeCourseMaterial', 'createClassSession', 'updateClassSession',
))


class CatalogService:
    def __init__(self, *, auth, database, deployment_meta):
        if not callable(deployment_meta) or database.cursor_secret is None:
            raise ValueError('catalog requires deployment metadata and a stable database cursor secret')
        self.auth, self.database, self.deployment_meta = auth, database, deployment_meta

    def meta(self):
        settings = self.deployment_meta()
        # One statement sees one policy and the corresponding immutable text for every kind.
        with self.database._runtime_connection() as connection:
            policy = connection.execute(sa.text("""
                SELECT clock_timestamp() AS now, p.enabled, p.lease_seconds,
                    p.microphone_consent_version AS microphone_version, mic.body AS microphone_text,
                    p.recovery_consent_version AS recovery_version, rec.body AS recovery_text,
                    p.asr_consent_version AS asr_version, asr.body AS asr_text
                FROM (SELECT true AS id) singleton LEFT JOIN capture_policy p USING (id)
                LEFT JOIN capture_consent_texts mic
                  ON mic.kind='microphone' AND mic.version=p.microphone_consent_version
                LEFT JOIN capture_consent_texts rec
                  ON rec.kind='recovery' AND rec.version=p.recovery_consent_version
                LEFT JOIN capture_consent_texts asr
                  ON asr.kind='asr' AND asr.version=p.asr_consent_version
            """)).mappings().one()
        kinds = ('microphone', 'recovery', 'asr')
        notices = None
        if policy['enabled'] and all(policy[kind + '_text'] for kind in kinds):
            notices = {kind: dict(version=policy[kind + '_version'], text=policy[kind + '_text'])
                       for kind in kinds}
        limits = dict(settings['limits'], capture_lease_seconds=policy['lease_seconds'] if policy['enabled'] else None)
        heartbeat = limits.get('heartbeat_seconds')
        if type(heartbeat) is not int or heartbeat <= 0:
            limits['heartbeat_seconds'] = None
        return AuthReply(dict(product_version=settings['product_version'], api_version='web/v1',
                              schema_revision=settings['schema_revision'], contract_version='0.6.0',
                              minimum_client_build=settings['minimum_client_build'], features=settings['features'],
                              server_time=policy['now'].isoformat(), limits=limits, capture_consents=notices))

    def dispatch(self, operation, ctx, body, key, params):
        if operation == 'getMeta':
            return self.meta()
        committing = False
        try:
            principal = self.auth.principal(ctx)
            if operation in WRITES:
                self.auth.require_csrf(ctx, 'session')
            with self.database.authorized_transaction(principal, activity=True,
                    profile_write=operation == 'updateProfile') as tx:
                if tx.connection.scalar(sa.text("SELECT classroom_web_tombstoned('account', :owner)"),
                                        {'owner': principal.user_id}):
                    raise Gone()
                if operation == 'getMe':
                    value = read_profile(tx, digest('session', ctx.session))
                elif operation in WRITES:
                    value = write_catalog(operation, tx, body, key, params, digest('session', ctx.session))
                else:
                    value = read_catalog(operation, tx, params)
                committing = operation in WRITES
            return AuthReply(value)
        except sa.exc.DBAPIError as error:
            state = getattr(error.orig, 'sqlstate', None)
            if committing and (error.connection_invalidated or state is None or state.startswith('08')):
                # The write and its receipt may exist. The same operation key settles which it was.
                raise AuthRejected('RESULT_UNKNOWN', 503) from None
            raise
        except (AuthorizationDenied, InactiveOwner):
            raise AuthRejected() from None
        except NotFound:
            raise AuthRejected('NOT_FOUND', 404) from None
        except Gone:
            raise AuthRejected('GONE', 410) from None
        except RevisionConflict as conflict:
            error = AuthRejected('REVISION_CONFLICT', 409)
            error.current_revision = conflict.current_revision
            raise error from None
        except IdempotencyMismatch:
            raise AuthRejected('IDEMPOTENCY_MISMATCH', 409) from None
        except ValueError:
            raise AuthRejected('VALIDATION_FAILED', 422) from None
