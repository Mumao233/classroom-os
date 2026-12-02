"""Mount only the catalog operations from the approved HTTP contract."""
from decimal import Decimal


REVISION_WRITES = {'updateProfile', 'updateSemester', 'updateCourse', 'writeCourseMaterial', 'updateClassSession',
                   'updateSlide', 'updateQuestion'}


def normalize_revision(body):
    value = body.get('base_revision') if isinstance(body, dict) else None
    if isinstance(value, Decimal):
        if value < 1 or value != value.to_integral_value():
            raise ValueError('expected a positive integral revision')
        # Above a PostgreSQL bigint every revision is stale. Bound exponent expansion.
        body['base_revision'] = int(min(value, 2**63))


ROUTES = {
    '/meta': {'get': 'getMeta'},
    '/me': {'get': 'getMe', 'patch': 'updateProfile'},
    '/semesters': {'get': 'listSemesters', 'post': 'createSemester'},
    '/semesters/{semester_id}': {'get': 'getSemester', 'patch': 'updateSemester'},
    '/courses': {'get': 'listCourses', 'post': 'createCourse'},
    '/courses/{course_id}': {'get': 'getCourse', 'patch': 'updateCourse'},
    '/courses/{course_id}/materials': {'get': 'listCourseMaterials', 'post': 'writeCourseMaterial'},
    '/class-sessions': {'get': 'listClassSessions', 'post': 'createClassSession'},
    '/class-sessions/{class_session_id}': {'get': 'getClassSession', 'patch': 'updateClassSession'},
}


def register_catalog(app, prefix, endpoint, *, service, auth, deletion, contract):
    if (service.auth is not auth or deletion is None or deletion.auth is not auth
            or deletion.database is not service.database):
        raise ValueError('catalog requires the shared authentication, database and deletion gate')
    for path, methods in ROUTES.items():
        for method, operation_id in methods.items():
            operation = contract['paths'][path][method]
            if operation['operationId'] != operation_id:
                raise ValueError('catalog operation differs from the approved contract')
            app.add_api_route(prefix + path, endpoint(path, method, operation, service),
                              methods=[method.upper()], operation_id=operation_id)
