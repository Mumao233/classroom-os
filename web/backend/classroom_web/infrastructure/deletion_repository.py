"""Deletion persistence: the owner-scoped repository and two narrow system identities.

PgDeletionRepository runs inside the existing owner unit of work. PgDeletionQueue and
PgRestoreOperator connect as separate restricted logins that can only execute the
fixed functions of migration 0010; neither can read a private table.
"""
from contextlib import contextmanager
from dataclasses import dataclass
import json
from uuid import UUID, uuid4

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError, SQLAlchemyError

from ..domain.data import Gone, NotFound, Resource
from ..domain.deletion import (CATALOG_SCOPES, MOVED_CLASS_SESSIONS_LIMIT, MOVED_SCOPES, DeletionIntent, LedgerConflict,
                               MovedListTooLong, ScopeExpanded, SettleWindowOpen, StaleDeletionFence)
from .auth_deadlines import remaining

_LIVE = "('staging','verified','committed')"
_ROW = '''SELECT d.id,d.created_at,d.scope_type,d.scope_id,d.state,d.access_revoked_at,d.completed_at,d.last_error_code,
    coalesce(x.revision,1) AS revision,coalesce(x.updated_at,d.created_at) AS updated_at,x.ledger_generation,x.intent_id,
    m.class_session_ids AS moved
  FROM deletion_requests d LEFT JOIN deletion_executions x ON x.owner_id=d.owner_id AND x.request_id=d.id
  LEFT JOIN deletion_moved_snapshots m ON m.owner_id=d.owner_id AND m.request_id=d.id
  WHERE d.owner_id=:owner AND d.id=:id'''


def _payload(intent: DeletionIntent, generation, settle_seconds):
    record = intent.record()
    del record['members'], record['courses']  # ledger evidence; apply() checks them against the rows
    record.pop('moved', None)  # kept by apply() as the request's snapshot
    return json.dumps(dict(record, generation=generation, settle_seconds=settle_seconds))


class PgDeletionRepository:
    def __init__(self, tx, owner_id):
        self.tx, self.connection, self.owner_id = tx, tx.connection, owner_id

    def execute(self, sql, **parameters):
        return self.connection.execute(text(sql), dict(owner=self.owner_id, **parameters))

    def request(self, request_id):
        return self.execute(_ROW, id=request_id).mappings().one_or_none()

    def lock(self, intent: DeletionIntent):
        """Serialize every application of one intent for the rest of the transaction."""
        self.execute('SELECT pg_advisory_xact_lock(hashtextextended(CAST(:name AS text),0))', name=f'deletion:{intent.intent_id}')

    def lock_root(self, scope_type, scope_id):
        """Freeze a cascade's membership for the rest of the transaction.

        Creating a child under a course or semester, or moving one into or out of it,
        takes FOR SHARE on that row; FOR UPDATE here makes all of them wait. The parent
        is locked first, in the catalog's ancestor-before-target order. A root this
        database does not hold has no children that could change.
        """
        if scope_type == 'course':
            parent = self.execute('SELECT semester_id FROM courses WHERE owner_id=:owner AND id=:scope',
                                  scope=scope_id).scalar_one_or_none()
            if parent is not None:
                self.execute('SELECT 1 FROM semesters WHERE owner_id=:owner AND id=:parent FOR SHARE', parent=parent)
            self.execute('SELECT 1 FROM courses WHERE owner_id=:owner AND id=:scope FOR UPDATE', scope=scope_id)
        elif scope_type == 'semester':
            self.execute('SELECT 1 FROM semesters WHERE owner_id=:owner AND id=:scope FOR UPDATE', scope=scope_id)

    def descendants(self, scope_type, scope_id):
        """(courses, classrooms) a cascade covers. Works on a tombstoned root, whose children cannot move."""
        if scope_type == 'course':
            courses, where = (), 's.course_id=:scope'
        elif scope_type == 'semester':
            courses = tuple(self.execute('SELECT c.id FROM courses c WHERE c.owner_id=:owner AND c.semester_id=:scope ORDER BY c.id',
                                         scope=scope_id).scalars())
            where = 's.course_id IN (SELECT c.id FROM courses c WHERE c.owner_id=:owner AND c.semester_id=:scope)'
        else:
            return (), ()
        return courses, tuple(self.execute(
            f'SELECT s.id FROM class_sessions s WHERE s.owner_id=:owner AND {where} ORDER BY s.id', scope=scope_id).scalars())

    def confirm_account(self, proof):
        return self.execute('SELECT classroom_web_confirm_account_erasure(CAST(:proof AS jsonb))',
                            proof=json.dumps(proof)).scalar_one()

    def impact(self, scope_type, scope_id, *, lock=False, session_hash=None):
        """Current version and extent of a deletion; raises NotFound or Gone like any read.

        With ``lock`` the target, its descendants and their media stay locked until the
        transaction ends, so the confirmed version and extent are what gets revoked:
        an edit, a move, a new classroom or a new upload has to wait.
        """
        if scope_type == 'account':
            if scope_id != self.owner_id:
                raise NotFound()
            revision = self.execute("SELECT (classroom_web_catalog_me(:token)->>'revision')::bigint",
                                    token=session_hash).scalar_one()
            if revision is None:
                raise NotFound()
            return dict(self.execute(f'''WITH scope AS (
                SELECT 'semester' AS kind,id,0 AS bytes FROM semesters WHERE owner_id=:owner AND deleted_at IS NULL
                UNION ALL SELECT 'course',id,0 FROM courses WHERE owner_id=:owner AND deleted_at IS NULL
                UNION ALL SELECT 'session',id,0 FROM class_sessions WHERE owner_id=:owner AND deleted_at IS NULL
                UNION ALL SELECT 'media',id,size_bytes FROM media_assets WHERE owner_id=:owner AND status IN {_LIVE})
                SELECT count(*) FILTER(WHERE kind='session') AS class_session_count,
                  coalesce(sum(bytes),0)::bigint AS media_bytes,
                  encode(sha256(convert_to(coalesce(string_agg(kind||id::text||':'||bytes::text,',' ORDER BY kind,id),''),'UTF8')),'hex') AS extent FROM scope''').mappings().one(),
                        revision=revision, moved_class_sessions=())
        if scope_type == 'semester':
            resource = Resource.SEMESTER
            sessions = '''s.course_id IN (SELECT c.id FROM courses c WHERE c.owner_id=:owner AND c.semester_id=:scope)'''
        elif scope_type == 'course':
            resource = Resource.COURSE
            sessions = 's.course_id=:scope'
        elif scope_type in ('class_session', 'audio'):
            resource = Resource.CLASS_SESSION
            sessions = 's.id=:scope'
        else:
            raise ValueError('scope has no preview')
        target = self.tx.catalog._load(resource, scope_id, write=lock)
        if lock:
            # Ancestors before descendants, each level in identifier order.
            if scope_type == 'semester':
                self.execute('SELECT 1 FROM courses c WHERE c.owner_id=:owner AND c.semester_id=:scope ORDER BY c.id FOR UPDATE',
                             scope=scope_id)
            self.execute(f'SELECT 1 FROM class_sessions s WHERE s.owner_id=:owner AND {sessions} ORDER BY s.id FOR UPDATE',
                         scope=scope_id)
            self.execute(f'''SELECT 1 FROM media_assets a WHERE a.owner_id=:owner AND a.class_session_id IN
                (SELECT s.id FROM class_sessions s WHERE s.owner_id=:owner AND {sessions}) ORDER BY a.id FOR UPDATE''',
                scope=scope_id)
        if scope_type in MOVED_SCOPES:
            return dict(self._cascade_impact(scope_type, scope_id, sessions), revision=target.revision,
                        moved_class_sessions=self.moved(scope_type, scope_id))
        count = 0 if scope_type == 'audio' else self.execute(
            f'SELECT count(*) FROM class_sessions s WHERE s.owner_id=:owner AND s.deleted_at IS NULL AND {sessions}',
            scope=scope_id).scalar_one()
        audio = "AND a.kind='audio_chunk'" if scope_type == 'audio' else ''
        size = self.execute(f'''SELECT coalesce(sum(a.size_bytes),0) FROM media_assets a
            WHERE a.owner_id=:owner AND a.status IN {_LIVE} {audio} AND a.class_session_id IN
              (SELECT s.id FROM class_sessions s WHERE s.owner_id=:owner AND {sessions})''', scope=scope_id).scalar_one()
        return dict(revision=target.revision, class_session_count=count, media_bytes=int(size),
                    moved_class_sessions=self.moved(scope_type, scope_id))

    def _cascade_impact(self, scope_type, scope_id, sessions):
        """Bind the preview to the exact descendants and their catalog change history.

        A classroom can enter a listing and leave again between preview and submit.
        Its ID is absent at both ends. 0014 records every course/classroom write
        transactionally but does not record the previous parent. Conservatively
        invalidate on edits of those kinds by this owner, even outside the scope.
        """
        # One statement snapshot for membership, visible totals and the committed
        # owner clock. Include empty courses, archived courses and equal-size swaps.
        row = self.execute(f'''WITH rooms AS (
              SELECT s.id,s.course_id,s.revision,s.deleted_at FROM class_sessions s
              WHERE s.owner_id=:owner AND {sessions}
            ), members AS (
              SELECT 'course' AS kind,c.id,c.semester_id AS parent,c.revision FROM courses c
              WHERE :semester AND c.owner_id=:owner AND c.semester_id=:scope
              UNION ALL SELECT 'class',id,course_id,revision FROM rooms
            ), clock AS (
              SELECT coalesce((SELECT next_sequence-1 FROM owner_event_counters WHERE owner_id=:owner),0) AS head
            )
            SELECT (SELECT count(*) FROM rooms WHERE deleted_at IS NULL) AS sessions,
              (SELECT coalesce(sum(size_bytes),0) FROM media_assets
               WHERE owner_id=:owner AND status IN {_LIVE} AND class_session_id IN (SELECT id FROM rooms)) AS bytes,
              (SELECT encode(sha256(convert_to(coalesce(string_agg(
                kind||id::text||':'||parent::text||':'||revision::text,',' ORDER BY kind,id),''),'UTF8')),'hex')
               FROM members) AS digest,
              head, ARRAY(SELECT event_sequence FROM outbox_events
                WHERE owner_id=:owner AND event_sequence > head-512 AND event_sequence <= head
                  AND NOT (event_type='object.changed' AND
                           (aggregate_type='class_session' OR (:semester AND aggregate_type='course')))
                ORDER BY event_sequence DESC) AS unrelated
            FROM clock''', scope=scope_id, semester=scope_type == 'semester').mappings().one()
        # Skip only a contiguous, bounded suffix of unrelated events. A missing
        # row (including pruning), a catalog change or a long burst stops the scan.
        # Unlike max(event_sequence) over retained catalog rows, this cannot go
        # backwards or forget a visit to the scope if a later event disappears.
        version = row['head']
        for sequence in row['unrelated']:
            if sequence != version:
                break
            version -= 1
        return dict(class_session_count=row['sessions'], media_bytes=int(row['bytes']),
                    extent=[row['digest'], version])

    def _moved_from(self, scope_type):
        if scope_type == 'course':
            owners, outside = 'm.course_id=:scope', 's.course_id<>:scope'
        elif scope_type == 'semester':
            inner = 'SELECT c.id FROM courses c WHERE c.owner_id=:owner AND c.semester_id=:scope'
            owners, outside = f'm.course_id IN ({inner})', f's.course_id NOT IN ({inner})'
        else:
            raise ValueError('scope has no moved classrooms')
        return f'''FROM class_sessions s JOIN course_material_versions m
                ON (m.owner_id,m.id)=(s.owner_id,s.course_material_version_id)
            WHERE s.owner_id=:owner AND {owners} AND {outside} AND s.deleted_at IS NULL
              AND classroom_web_qa_class_live(s.id)'''

    def _has_unexpected_moved(self, scope_type, scope_id, intent):
        return self.execute(f'''SELECT 1 {self._moved_from(scope_type)}
            AND NOT (s.id = ANY(CAST(:authorized AS uuid[]))) LIMIT 1''',
            scope=scope_id, authorized=[str(room) for room in intent.moved + intent.members]).scalar() is not None

    def moved(self, scope_type, scope_id):
        """Readable classrooms outside the scope that are bound to material inside it.

        A move keeps a classroom's material binding, so deleting the material's course
        closes it too; its files stay until the classroom itself is deleted. Moving a
        classroom into or out of a course locks that course, and the material's course,
        FOR SHARE. A locked deletion holds those FOR UPDATE, so this list cannot change.
        """
        if scope_type not in MOVED_SCOPES:
            return ()
        # One past the contract limit: a longer list is refused, never cut short.
        rows = self.execute(
            f'SELECT s.id,s.title,s.course_id {self._moved_from(scope_type)} ORDER BY s.id LIMIT :cap',
            scope=scope_id, cap=MOVED_CLASS_SESSIONS_LIMIT + 1).mappings().all()
        if len(rows) > MOVED_CLASS_SESSIONS_LIMIT:
            raise MovedListTooLong()
        return tuple(dict(id=row['id'], title=row['title'], course_id=row['course_id']) for row in rows)

    def apply(self, intent: DeletionIntent, generation, settle_seconds):
        """Idempotently revoke access for one intent; all effects commit together.

        ``generation`` is the independent ledger position, or None when the ledger could
        not accept the request: access is then revoked locally and nothing is physically
        processed until a later call supplies the position.
        """
        if intent.owner_id != self.owner_id:
            raise ValueError('deletion intent belongs to another owner')
        # Concurrent applications of one intent wait here and then observe the first.
        self.lock(intent)
        account = intent.scope_type == 'account'
        fresh = self.request(intent.request_id) is None
        if fresh and intent.scope_type in ('course', 'semester'):
            # The accepted deletion covered exactly the recorded descendants. A copy that
            # holds more under this root (restored from before one of them moved away)
            # must not have them deleted on the strength of this intent. The root stays
            # locked until commit, so what is checked here is what gets revoked below.
            self.lock_root(intent.scope_type, intent.scope_id)
            courses, rooms = self.descendants(intent.scope_type, intent.scope_id)
            if set(courses) - set(intent.courses) or set(rooms) - set(intent.members):
                raise ScopeExpanded()
            if intent.moved is not None and self._has_unexpected_moved(intent.scope_type, intent.scope_id, intent):
                raise ScopeExpanded()
        if fresh and (account or intent.scope_type in CATALOG_SCOPES):
            sequence = self.execute('SELECT coalesce(max(ledger_sequence),0)+1 FROM deletion_tombstones WHERE owner_id=:owner').scalar_one()
            if account:
                self.execute('''INSERT INTO deletion_requests(id,owner_id,scope_type,scope_id,state,access_revoked_at)
                    VALUES(:id,:owner,'account',:owner,'access_revoked',clock_timestamp())''', id=intent.request_id)
                self.execute('''INSERT INTO deletion_tombstones(id,owner_id,request_id,resource_type,resource_id,erasure_epoch,ledger_sequence)
                    VALUES(:id,:owner,:request,'account',:owner,1,:sequence)''', id=uuid4(), request=intent.request_id, sequence=sequence)
            else:
                resource = Resource(intent.scope_type)
                try:
                    current = self.tx.catalog._load(resource, intent.scope_id, write=True)
                except (NotFound, Gone):
                    # Replayed intent whose target is already unreachable or was never
                    # restored: there is nothing to tombstone, manifests are still marked.
                    current = None
                if current is not None:
                    self.tx.tombstones.revoke(resource, intent.scope_id, current.revision, sequence,
                                              request_id=intent.request_id)
        self.execute('SELECT classroom_web_owner_revoke_media(CAST(:intent AS jsonb))',
                     intent=_payload(intent, generation, settle_seconds))
        if intent.scope_type in MOVED_SCOPES and intent.moved is not None:
            self.keep_moved(intent.request_id, intent.moved)
        if fresh:
            # A course or classroom the accepted cascade covered but this copy holds outside
            # the tombstoned root (restored from before a move, or the root is not in the
            # copy at all) is still readable here. Revoke it as its own request; it has no
            # ledger position yet, so nothing opens until reconciliation records one.
            for course in intent.courses:
                try:
                    self.tx.catalog._load(Resource.COURSE, course, write=True)
                except (NotFound, Gone):
                    continue
                self.lock_root('course', course)
                rooms = self.descendants('course', course)[1]
                if set(rooms) - set(intent.members):
                    raise ScopeExpanded()
                if intent.moved is not None and self._has_unexpected_moved('course', course, intent):
                    raise ScopeExpanded()
                try:
                    moved = tuple(room['id'] for room in self.moved('course', course))
                except MovedListTooLong:
                    # An authorized cascade can exceed the child receipt limit; never store a partial list.
                    moved = None
                self.apply(DeletionIntent.for_scope(self.owner_id, 'course', course, members=rooms, moved=moved),
                           None, settle_seconds)
            for member in intent.members:
                try:
                    self.tx.catalog._load(Resource.CLASS_SESSION, member, write=True)
                except (NotFound, Gone):
                    continue
                self.apply(DeletionIntent.for_scope(self.owner_id, 'class_session', member), None, settle_seconds)
        row = self.request(intent.request_id)
        if account and fresh:
            # Last statement: the owner context loses all access from here on.
            self.execute('SELECT classroom_web_seal_account(:request)', request=intent.request_id)
        return row

    def keep_moved(self, request_id, moved):
        """Keep the first moved list accepted with this request; a different one is refused."""
        kept = self.execute('''INSERT INTO deletion_moved_snapshots(owner_id,request_id,class_session_ids)
            VALUES(:owner,:request,CAST(:ids AS uuid[])) ON CONFLICT (owner_id,request_id) DO NOTHING
            RETURNING request_id''', request=request_id, ids=[str(room) for room in moved]).scalar_one_or_none()
        if kept is None:
            first = self.execute('''SELECT class_session_ids FROM deletion_moved_snapshots
                WHERE owner_id=:owner AND request_id=:request''', request=request_id).scalar_one()
            if sorted(first, key=str) != list(moved):
                raise LedgerConflict('deletion recorded with another moved list')

    def remember(self, operation, key, fingerprint, request_id, status=202):
        """Bind the idempotency key to this request. 503 marks a binding made while the
        ledger had not accepted the request; the same key may still complete it."""
        self.execute('''INSERT INTO operation_receipts
            (id,owner_id,operation,op_id,request_hash,resource_type,resource_id,response_status,response_body)
            VALUES(:id,:owner,:operation,:key,:hash,'deletion_request',:resource,:status,CAST(:body AS jsonb))''',
            id=uuid4(), operation=operation, key=key, hash=fingerprint, resource=request_id, status=status,
            body=json.dumps({'deletion_id': str(request_id)}))


@dataclass(frozen=True)
class DeletionClaim:
    request_id: UUID
    owner_id: UUID
    scope_type: str
    lease_token: int
    attempt: int


class _SystemIdentity:
    GROUP = ''

    def __init__(self, url):
        if make_url(url).drivername != 'postgresql+psycopg':
            raise ValueError('explicit PostgreSQL URL required')
        self.engine = create_engine(url, pool_size=2, max_overflow=0, pool_pre_ping=True, hide_parameters=True)

    def _check(self, connection):
        safe = connection.scalar(text("""
            SELECT NOT r.rolsuper AND NOT r.rolbypassrls
              AND pg_has_role(current_user, :role, 'USAGE')
              AND NOT pg_has_role(current_user,'classroom_web_runtime','USAGE')
              AND NOT pg_has_role(current_user,'classroom_web_eraser','USAGE')
              AND NOT has_table_privilege(current_user,'public.media_assets','SELECT')
              AND NOT has_table_privilege(current_user,'public.deletion_requests','SELECT')
            FROM pg_roles r WHERE r.rolname=current_user"""), {'role': self.GROUP})
        if safe is not True:
            raise PermissionError('a separate restricted deletion identity is required')

    @contextmanager
    def _session(self):
        with self.engine.begin() as connection:
            self._check(connection)
            connection.execute(text("SET LOCAL search_path = public, pg_temp"))
            connection.execute(text("SET LOCAL lock_timeout = '5s'"))
            connection.execute(text("SET LOCAL statement_timeout = '30s'"))
            yield connection

    def _call(self, sql, **parameters):
        with self._session() as connection:
            try:
                return connection.execute(text(sql), parameters).mappings().all()
            except DBAPIError as error:
                state = getattr(error.orig, 'sqlstate', None)
                if state == 'CWD01':
                    raise StaleDeletionFence() from None
                if state == 'CWD02':
                    raise SettleWindowOpen() from None
                raise

    def ledger_state(self):
        return self._call('SELECT * FROM classroom_web_deletion_ledger_state()')

    def audit(self):
        return self._call('SELECT classroom_web_deletion_audit() AS audit')[0]['audit']

    def dispose(self):
        self.engine.dispose()


class AccountGuardCommitUncertain(Exception):
    """The separate guard transaction could have committed before its connection failed."""


class PgDeletionQueue(_SystemIdentity):
    """Lease-fenced physical deletion queue; sees identifiers and object keys only."""
    GROUP = 'classroom_web_deletion_worker'

    def __init__(self, url):
        super().__init__(url)
        # A guard connection is reserved before acquiring the owner's lock. Keeping
        # this small pool separate leaves admission and reconciliation slots free.
        self.guard_engine = create_engine(url, pool_size=2, max_overflow=0, pool_timeout=0.5,
            pool_pre_ping=True, hide_parameters=True, connect_args={'connect_timeout': 2,
            'options': '-c statement_timeout=500 -c lock_timeout=250'})

    def dispose(self):
        self.guard_engine.dispose()
        super().dispose()

    @contextmanager
    def account_append_guard(self):
        """Reserve a connection now; each marker change commits independently."""
        with self.guard_engine.connect() as connection:
            with connection.begin():
                self._check(connection)
            def mark(intent, submitting_xid, *, armed):
                left = remaining()
                ms = 500 if left is None else max(1, min(500, int(left * 1000)))
                connection.execute(text("""SELECT set_config('statement_timeout',:statement,true),
                    set_config('lock_timeout',:lock,true)"""), {'statement': str(ms), 'lock': str(min(ms, 250))})
                connection.execute(text('''SELECT public.classroom_web_guard_account_append(
                    :owner,:request,CAST(:xid AS xid8),:armed)'''),
                    dict(owner=intent.owner_id, request=intent.request_id, xid=submitting_xid, armed=armed))
                try:
                    connection.commit()
                except SQLAlchemyError:
                    raise AccountGuardCommitUncertain('account append guard commit was not confirmed') from None
            yield mark

    def unsealed_account_append(self):
        return self._call('SELECT public.classroom_web_unsealed_account_append() AS pending')[0]['pending']

    def close_admission(self):
        with self._session() as connection:
            return connection.scalar(text('SELECT public.classroom_web_close_deletion_gate()::text'))

    def open_admission(self, verification):
        with self._session() as connection:
            return connection.scalar(text('SELECT public.classroom_web_open_deletion_gate(CAST(:id AS xid8))'),
                                     {'id': verification}) is True

    def admission(self):
        """The verification that is open now, or None; a reopened gate has another one."""
        with self._session() as connection:
            return connection.scalar(text('SELECT public.classroom_web_deletion_admission()'))

    def witness(self, stated=None):
        """Record the head an operator states, or return the last one they stated."""
        if stated is not None:
            self._call('SELECT public.classroom_web_state_ledger_witness(:generation,:hash)',
                       generation=stated[0], hash=stated[1])
            return stated
        rows = self._call('SELECT * FROM public.classroom_web_ledger_witness()')
        return (rows[0]['generation'], rows[0]['entry_hash']) if rows else None

    def unaccepted(self, limit=50, after=None):
        """Local revocations that the ledger has not recorded yet, in a circle that starts behind ``after``."""
        return self._call('''SELECT * FROM classroom_web_deletion_ledger_state() WHERE ledger_generation IS NULL
                             ORDER BY request_id <= CAST(:after AS uuid), request_id LIMIT :limit''',
                          limit=limit, after=after)

    def portable_maintenance(self):
        return dict(self._call('SELECT * FROM classroom_web_portable_gate()')[0])

    def sweep_cache_keys(self, batch=100):
        return self._call('SELECT public.classroom_web_sweep_cache_keys(:batch) AS processed',
                          batch=batch)[0]['processed']

    def expire_recordings(self, batch=100):
        return self._call('SELECT public.classroom_web_expire_recordings(:batch) AS processed',
                          batch=batch)[0]['processed']

    def portable_import_cleanup(self, settle_seconds):
        return self._call('SELECT * FROM classroom_web_portable_import_cleanup(100,:settle)',
                          settle=settle_seconds)

    @contextmanager
    def portable_erasing(self, asset_id, settle_seconds):
        with self._session() as connection:
            key = connection.scalar(text('SELECT classroom_web_portable_import_lock(:asset,:settle)'),
                                    {'asset': asset_id, 'settle': settle_seconds})
            def confirm():
                return connection.scalar(text('SELECT classroom_web_portable_import_erased(:asset)'),
                                         {'asset': asset_id})
            yield key, confirm

    def claim(self, worker, lease_seconds):
        rows = self._call('SELECT * FROM classroom_web_claim_deletion(:worker,:seconds)', worker=worker, seconds=lease_seconds)
        return DeletionClaim(**rows[0]) if rows else None

    def inventory(self, claim):
        return [(row['asset_row'], row['object_key']) for row in self._call(
            'SELECT * FROM classroom_web_deletion_inventory(:request,:token)', request=claim.request_id, token=claim.lease_token)]

    def record(self, claim, asset_row, outcome, code=None):
        self._call('SELECT classroom_web_record_deletion(:request,:token,:asset,:outcome,:code)',
                   request=claim.request_id, token=claim.lease_token, asset=asset_row, outcome=outcome, code=code)

    def finish(self, claim, backoff_seconds):
        return self._call('SELECT classroom_web_finish_deletion(:request,:token,:backoff) AS state',
                          request=claim.request_id, token=claim.lease_token, backoff=backoff_seconds)[0]['state']

    def expired(self, batch=50):
        return [(row['owner_id'], row['asset_id']) for row in self._call(
            'SELECT * FROM classroom_web_expired_media(:batch)', batch=batch)]

    def expire(self, intent, generation, settle_seconds):
        self._call('SELECT classroom_web_expire_media(CAST(:intent AS jsonb))',
                   intent=_payload(intent, generation, settle_seconds))

    @contextmanager
    def expiring(self, owner_id, asset_id):
        """Lock one asset and recheck its deadline; yields (eligible, expire).

        Lock, the caller's ledger append and ``expire`` share one transaction, so the
        asset cannot leave its expired state between the check and the revocation.
        """
        with self._session() as connection:
            eligible = connection.execute(text('SELECT classroom_web_lock_expiry(:owner,:asset)'),
                                          dict(owner=owner_id, asset=asset_id)).scalar_one()

            def expire(intent, generation, settle_seconds):
                if intent.owner_id != owner_id or intent.scope_id != asset_id:
                    raise ValueError('expiry intent does not match the locked asset')
                connection.execute(text('SELECT classroom_web_expire_media(CAST(:intent AS jsonb))'),
                                   dict(intent=_payload(intent, generation, settle_seconds)))
            yield eligible, expire

    def accept_covered(self, intent, generation, settle_seconds):
        self._call('SELECT classroom_web_accept_covered(CAST(:intent AS jsonb))',
                   intent=_payload(intent, generation, settle_seconds))

    def owner_state(self, owner_id):
        return self._call('SELECT classroom_web_owner_state(:owner) AS state', owner=owner_id)[0]['state']

    def key_state(self, key):
        return self._call('SELECT classroom_web_object_key_state(:key) AS state', key=key)[0]['state']


class PgRestoreOperator(_SystemIdentity):
    """Used only by the restore procedure, on a database that is not serving requests."""
    GROUP = 'classroom_web_restore_operator'

    def seal(self):
        with self._session() as connection:
            connection.execute(text('SELECT public.classroom_web_close_deletion_gate()::text'))
            return connection.scalar(text('SELECT classroom_web_restore_seal()'))

    def block(self, owners):
        return self._call('SELECT classroom_web_restore_block(CAST(:owners AS uuid[])) AS blocked',
                          owners=[UUID(str(owner)) for owner in owners])[0]['blocked']
