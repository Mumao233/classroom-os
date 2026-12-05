"""Compatibility entry point for deployments mounting the standalone course reader."""
from uuid import UUID

from ..domain.auth import AuthRejected, AuthReply
from ..domain.data import Gone, NotFound, RevisionConflict
from ..domain.identity import AuthorizationDenied
from ..infrastructure.catalog_projection import catalog_detail


class CourseReader:
    def __init__(self, *, auth, database):
        self.auth = auth
        self.database = database

    def course(self, ctx, course_id, revision=None):
        try:
            resource = UUID(course_id)
            if str(resource) != course_id:
                raise ValueError()
            principal = self.auth.principal(ctx)
            with self.database.authorized_transaction(principal, activity=True) as tx:
                return AuthReply(catalog_detail(tx, 'course', resource, revision))
        except (ValueError, NotFound):
            raise AuthRejected('NOT_FOUND', 404) from None
        except Gone:
            raise AuthRejected('GONE', 410) from None
        except RevisionConflict as conflict:
            error = AuthRejected('REVISION_CONFLICT', 409)
            error.current_revision = conflict.current_revision
            raise error from None
        except AuthorizationDenied:
            raise AuthRejected() from None
