"""Catalog commands executed in an authorized owner transaction."""
from datetime import date
from hashlib import sha256
import json
from uuid import uuid4

from sqlalchemy import text

from ..domain.data import Resource, RevisionConflict
from ..domain.identity import AuthorizationDenied
from ..domain.policies import base_revision, bounded_text
from ..infrastructure.catalog_projection import catalog_detail
from ..infrastructure.task_schema import operation_receipts
from .catalog_reads import resource_id
from .media import identifier


def request_digest(params, body):
    """The receipt's request_sha256, reproducible by the client that sent the request.

    UTF-8 JSON of {"body": <body>, "target": <path parameters>} with sorted keys, no
    whitespace and unescaped Unicode. Revisions stay JSON integers of any size. Path
    identifiers are compared as UUIDs, so the target holds their lowercase hyphenated form.
    """
    target = {name: str(resource_id(value)) for name, value in params.items()}
    return sha256(json.dumps({"body": body, "target": target}, sort_keys=True, separators=(",", ":"),
                             ensure_ascii=False, allow_nan=False).encode()).hexdigest()


def read_profile(tx, session_hash):
    profile = tx.connection.scalar(text("SELECT classroom_web_catalog_me(:session)"), {"session": session_hash})
    if profile is None:
        raise AuthorizationDenied()
    return profile


def _semester_fields(body):
    fields = dict(body)
    for wire, column in (("starts_on", "start_date"), ("ends_on", "end_date")):
        if wire in fields:
            value = fields.pop(wire)
            fields[column] = date.fromisoformat(value) if value is not None else None
    return fields


def _course_fields(body):
    fields = dict(body)
    if "semester_id" in fields:
        fields["semester_id"] = resource_id(fields["semester_id"])
    if "icon_token" in fields:
        fields["icon_key"] = fields.pop("icon_token")
    return fields


def _update_profile(tx, fields, session_hash):
    expected = fields.pop("base_revision")
    if expected > 2**63 - 1:
        raise RevisionConflict(read_profile(tx, session_hash)["revision"])
    for field, value in fields.items():
        bounded_text(value, {"nickname": 100, "school": 200, "major": 200}[field])
    applied = tx.connection.scalar(text(
        "SELECT classroom_web_catalog_profile(:session, :expected, CAST(:patch AS jsonb))"
    ), {"session": session_hash, "expected": expected, "patch": json.dumps(fields)})
    if not applied:
        raise RevisionConflict(read_profile(tx, session_hash)["revision"])
    return "user", tx.catalog.owner_id


def _apply(tx, operation, body, params, session_hash):
    catalog = tx.catalog
    fields = dict(body)
    if operation == "updateProfile":
        return _update_profile(tx, fields, session_hash)
    if operation == "createSemester":
        return "semester", catalog.create_semester(**_semester_fields(fields)).id
    if operation == "updateSemester":
        return "semester", catalog.update_semester(
            resource_id(params["semester_id"]), **_semester_fields(fields)).id
    if operation == "createCourse":
        return "course", catalog.create_course(**_course_fields(fields)).id
    if operation == "updateCourse":
        return "course", catalog.update_course(
            resource_id(params["course_id"]), fields.pop("base_revision"), **_course_fields(fields)).id
    if operation == "writeCourseMaterial":
        material = catalog.update_material(resource_id(params["course_id"]), **fields)
        return "course_material_version", material.id
    if "course_id" in fields:
        fields["course_id"] = resource_id(fields["course_id"])
    if operation == "createClassSession":
        return "class_session", catalog.create_class_session(**fields).id
    if operation == "updateClassSession":
        return "class_session", catalog.update_class_session(
            resource_id(params["class_session_id"]), fields.pop("base_revision"), **fields).id
    raise ValueError("unknown catalog command")


def _parents(tx, semester=None, course=None):
    if course is not None:
        course = resource_id(course)
        semester = tx.catalog._load(Resource.COURSE, course, share=True).semester_id
    return ({str(semester)} if semester else set(), {str(course)} if course else set())


def write_catalog(operation, tx, body, key, params, session_hash):
    if operation.startswith("update") and ("base_revision" not in body or len(body) < 2):
        raise ValueError("patch requires a revision and a mutable field")
    key = identifier(key)
    if "base_revision" in body:
        base_revision(body["base_revision"])
    digest = request_digest(params, body)
    receipt = tx.receipts.lock_and_get(operation, key, digest, require_v4=False)
    if receipt is not None:
        tx.catalog.authorize_catalog_receipt(receipt)
        kind, identity = receipt["resource_type"], receipt["resource_id"]
        return read_profile(tx, session_hash) if kind == "user" else catalog_detail(tx, kind, identity)

    # A move may have changed the parent by the time a caller retries. Bind
    # both ends of the successful move without saving private response data.
    old_semesters, old_courses = set(), set()
    if operation == "updateCourse" and "semester_id" in body:
        tx.catalog._load(Resource.SEMESTER, resource_id(body["semester_id"]), share=True)
        current = tx.catalog._load(Resource.COURSE, resource_id(params["course_id"]), write=True)
        old_semesters.add(str(current.semester_id))
    elif operation == "updateClassSession" and "course_id" in body:
        current = tx.catalog._lock_class_patch(resource_id(params["class_session_id"]), body["base_revision"],
                                               resource_id(body["course_id"]))
        old_semesters, old_courses = _parents(tx, course=current.course_id)

    kind, identity = _apply(tx, operation, body, params, session_hash)
    result = read_profile(tx, session_hash) if kind == "user" else catalog_detail(tx, kind, identity)
    semesters, courses = _parents(tx, semester=result.get("semester_id"), course=result.get("course_id"))
    receipt_data = {"revision": result["revision"]}
    if old_semesters or semesters:
        receipt_data["semesters"] = sorted(old_semesters | semesters)
    if old_courses or courses:
        receipt_data["courses"] = sorted(old_courses | courses)
    status = 200 if operation.startswith("update") else 201
    tx.connection.execute(operation_receipts.insert().values(
        id=uuid4(), owner_id=tx.catalog.owner_id, operation=operation, op_id=key,
        request_hash=digest, resource_type=kind, resource_id=identity,
        response_body=receipt_data, response_status=status))
    return result
