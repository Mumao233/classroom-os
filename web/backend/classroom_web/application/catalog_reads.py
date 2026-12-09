"""Authenticated current catalog reads in the caller's PostgreSQL transaction."""
from datetime import timedelta
from hashlib import sha256
from uuid import UUID

from sqlalchemy import text

from ..domain.auth import AuthRejected
from ..domain.data import Resource
from ..infrastructure.catalog_projection import (
    LIVE_COURSES, PROJECTIONS, catalog_detail, class_rows,
)
from ..infrastructure.page_cursor import PageCursor
from .media import identifier


CURSOR_LIFETIME = timedelta(minutes=15)
# Every entry is checked against the contract, so many short ones cost more than their bytes.
MATERIAL_PAGE_BYTES = 1_000_000
DETAILS = {'getSemester': 'semester', 'getCourse': 'course', 'getClassSession': 'class_session'}
LISTS = {'listSemesters': 'semester', 'listCourses': 'course', 'listClassSessions': 'class_session',
         'listCourseMaterials': 'course_material_version'}


def resource_id(value):
    """A reference the contract already checked as a UUID; its letter case carries no meaning."""
    return UUID(str(value))


def _keyset(order, anchor, bindings):
    """Strict lexicographic continuation, including mixed ASC/DESC components."""
    clauses, equal = [], []
    for i, (column, sql_type, descending) in enumerate(order):
        param = f'CAST(:anchor{i} AS {sql_type})'
        bindings[f'anchor{i}'] = anchor[i]
        clauses.append('(' + ' AND '.join([*equal, f"{column} {'<' if descending else '>'} {param}"]) + ')')
        equal.append(f'{column} = {param}')
    return '(' + ' OR '.join(clauses) + ')'


def read_catalog(operation, tx, params):
    if operation in DETAILS:
        kind = DETAILS[operation]
        return catalog_detail(tx, kind, resource_id(params[kind + '_id']), params.get('revision'))

    kind = LISTS[operation]
    source, project = PROJECTIONS[kind]
    owner = tx.catalog.owner_id
    limit = params.get('limit', 20)
    conditions = []
    bindings = dict(owner=owner, count=limit+1)
    scope = [operation]
    if kind == 'course':
        parent = params.get('semester_id')
        if parent is not None:
            parent = resource_id(parent)
        archived = params.get('archived', False)
        sort = params.get('sort', 'recent')
        query = params.get('q', '').strip()
        if '\0' in query or any(0xD800 <= ord(char) <= 0xDFFF for char in query):
            raise AuthRejected('VALIDATION_FAILED', 422)
        scope.extend([str(parent), archived, sort, query])
        conditions.append('(archived_at IS NOT NULL) = :archived')
        bindings['archived'] = archived
        if query:
            conditions.append("(lower(name) LIKE lower(:pattern) ESCAPE '!' "
                              "OR lower(english_name) LIKE lower(:pattern) ESCAPE '!')")
            bindings['pattern'] = '%' + query.replace('!', '!!').replace('%', '!%').replace('_', '!_') + '%'
        if sort == 'name':
            order = [('name COLLATE public.catalog_zh_cn', 'text', False)]
            fields = ['name']
        else:
            order = [("coalesce(last_class_session_at,'-infinity'::timestamptz)", 'timestamptz', True),
                     ('updated_at', 'timestamptz', True)]
            fields = ['last_class_session_at', 'updated_at']
    elif kind == 'semester':
        parent = None
        order = [('created_at', 'timestamptz', True)]
        fields = ['created_at']
    else:
        parent = params.get('course_id')
        if parent is not None:
            parent = resource_id(parent)
        scope.append(str(parent))
        if kind == 'class_session':
            source = f'SELECT s.*, coalesce(effective_start,created_at) AS sort_stamp FROM ({source}) s'
            order = [('sort_stamp', 'timestamptz', True)]
            fields = ['sort_stamp']
        else:
            order = [('revision', 'bigint', True)]
            fields = ['revision']
    order.append(('id', 'uuid', False))
    fields.append('id')

    pages = PageCursor(tx)
    position = pages.decode(params['cursor'], scope) if 'cursor' in params else None
    if parent is not None:
        if kind == 'course':
            tx.catalog._load(Resource.SEMESTER, parent, share=True)
            conditions.append('semester_id=:parent')
        else:
            tx.catalog._load(Resource.COURSE, parent, share=True)
            conditions.append('course_id=:parent')
        bindings['parent'] = parent

    now = tx.connection.scalar(text('SELECT transaction_timestamp()'))
    expiry = int((now + CURSOR_LIFETIME).timestamp())
    if position is not None:
        deadline, *anchor = position
        expiry = int(deadline)
        if expiry <= now.timestamp():
            raise AuthRejected('CURSOR_EXPIRED', 409)
        if fields[0] == 'name':
            # Even a 160-character CJK name must fit the 512-character cursor.
            # Bind its digest and resolve the current value under owner RLS.
            name = tx.connection.scalar(text(f'SELECT name FROM ({LIVE_COURSES}) c WHERE id=:id'),
                                        dict(owner=owner, id=identifier(anchor[-1])))
            if name is None or sha256(name.encode()).hexdigest() != anchor[0]:
                raise AuthRejected('CURSOR_EXPIRED', 409)
            anchor[0] = name
        conditions.append(_keyset(order, anchor, bindings))
    filters = ' AND '.join(conditions) or 'true'
    ordering = ', '.join(col + (' DESC' if desc else ' ASC') for col, _, desc in order)
    selection = f'SELECT * FROM ({source}) r WHERE {filters} ORDER BY {ordering} LIMIT :count'
    if kind == 'class_session':
        selection = f'{class_rows(selection)} ORDER BY {ordering}'
    elif kind == 'course_material_version':
        # Full versions can be very large. PostgreSQL measures the page from the size stored
        # with each version, so bodies past the budget (and the lookahead row) are neither
        # serialized nor sent to this process. One version always fits.
        bindings.update(page=limit, budget=MATERIAL_PAGE_BYTES)
        selection = f"""SELECT * FROM (
            SELECT q.*, row_number() OVER ordered AS place, count(*) OVER () AS found,
                sum(body_bytes) OVER ordered AS page_bytes
            FROM ({selection}) q WINDOW ordered AS (ORDER BY {ordering} ROWS UNBOUNDED PRECEDING)) p
            WHERE place<=:page AND (place=1 OR page_bytes<=:budget) ORDER BY place"""
    rows = tx.connection.execute(text(selection), bindings).mappings().all()
    more = len(rows) > limit or bool(rows) and rows[0].get('found', 0) > len(rows)
    rows = rows[:limit]
    next_cursor = None
    if more:
        last = rows[-1]
        values = [last[key] if last[key] is not None else '-infinity' for key in fields]
        if fields[0] == 'name':
            values[0] = sha256(values[0].encode()).hexdigest()
        next_cursor = pages.encode(scope, expiry, *values)
    return dict(items=[project(row) for row in rows], next_cursor=next_cursor)
