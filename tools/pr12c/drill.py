"""RELEASE-01. Only as the paired INT-3 acceptance script on a fresh VMware TEST job."""
from contextlib import ExitStack
from hashlib import sha256
from importlib.metadata import version
import json
import os
from pathlib import Path
import re
import ssl
import sys
import time
import tomllib
import traceback
from uuid import UUID, uuid4

from alembic.script import ScriptDirectory
import httpx
import pyotp
from sqlalchemy import text

from classroom_web.application.asr_worker import ASR_SCHEMA
from classroom_web.application.identity import token_digest
from classroom_web.domain import filetrans, qa, review
from classroom_web.domain.data import OwnerContext
from classroom_web.entrypoints.http import PREFIX
from classroom_web.entrypoints.runtime_config import ConfigurationError, RuntimeConfig
from classroom_web.entrypoints.runtime_services import check_database_settings
from classroom_web.entrypoints.runtime_static import FrontendFiles
from classroom_web.infrastructure.database import Database
from classroom_web.infrastructure.identity_repository import PgIdentityRepository
from classroom_web.infrastructure.qa_repository import PgQaRepository
from classroom_web.infrastructure.review_generation import PgReviewGenerationRepository, PgReviewBatchRepository

from packet import JOB, FLAGS, require, read, write_new

ROOT = Path(__file__).resolve().parents[2]
STATE = ROOT / "work/int3/guest"
CONTRACTS = ROOT / "docs/web-alpha/architecture/contracts"
BACKEND = ROOT / "web/backend"
CHECKPOINT = STATE / "pr12c-private.json"


def guest():
    job = os.environ["INT3_JOB_ID"]
    require(os.name == "nt" and os.environ["INT3_VMWARE_GUEST"] == "1" and re.fullmatch(JOB, job)
            and ROOT.name == job and os.environ["VITE_CAPTURE_SOURCE"] == "synthetic")
    require(all(os.environ.get(k) != "enabled" for k in ("VITE_OFFLINE", "VITE_ACCOUNT_DELETION")))
    output = ROOT / "outputs/int3" / job
    for name, expected in (("INT3_EVIDENCE_DIR", output), ("INT3_RUNTIME_CONFIG", STATE / "runtime.json"),
                           ("INT3_ACCOUNTS_FILE", STATE / "accounts.json"), ("INT3_TEST_CA", STATE / "test-ca.pem")):
        require(Path(os.environ[name]).resolve(strict=True) == expected)
    require((STATE / "int3-owned").read_text(encoding="ascii").strip() == "INT3_SYNTHETIC_V1")
    config = RuntimeConfig.load(STATE / "runtime.json")
    require(config.environment == "synthetic" and config.contract == CONTRACTS / "openapi.json"
            and config.frontend == ROOT / "web/frontend/dist" and (config.frontend / ".int3-dist").is_file()
            and not any((config.features.account_deletion, config.features.cache_recovery, config.features.trust_device)))
    accounts = read(STATE / "accounts.json")
    require(all(accounts[k]["email"] == k + "@int3.example.test" for k in ("student", "admin")))
    return config, accounts, output


def inventory(db, config, client):
    meta = client.get(PREFIX + "/meta").raise_for_status().json()
    schema = ScriptDirectory(str(BACKEND / "migrations")).get_current_head()
    http = read(config.contract)["info"]["version"]
    events = read(CONTRACTS / "events.schema.json")["$defs"]["Hello"]["properties"]["protocol_version"]["const"]
    require(schema and meta["schema_revision"] == schema and meta["contract_version"] == http
            and meta["minimum_client_build"] == config.minimum_client_build)
    require(all(meta["features"][k] is False for k in ("trusted_cache", "cache_recovery", "persistent_recovery")))
    # A mismatched build must be refused before serving any page. Never switch to it.
    try:
        FrontendFiles(config.frontend, "pr12c-incompatible-" + uuid4().hex)
    except ConfigurationError:
        pass
    else:
        raise ValueError
    check_database_settings(config, db)
    models = {}
    with db._runtime_connection() as conn:
        require(conn.scalar(text("SELECT public.classroom_web_schema_revision()")) == schema)
        postgres = conn.scalar(text("SHOW server_version_num"))
        for key, price in config.prices.items():
            row = conn.execute(text("""SELECT provider,model,region,revision,rates,minimum_microyuan
                FROM price_catalog WHERE id=:price AND synthetic AND effective_at<=clock_timestamp()"""),
                {"price": price}).mappings().one()
            require(row["revision"] == str(price))
            models[key] = dict(row)
    dist = {}
    for p in config.frontend.rglob("*"):
        require(not p.is_junction() and not p.is_symlink())
        if p.is_file() and p.name != ".int3-dist":
            filename = p.relative_to(config.frontend).as_posix()
            require(re.fullmatch(r"index\.html|assets/[A-Za-z0-9_.-]+", filename))
            contents = p.read_bytes()
            require(client.get("/" + filename).raise_for_status().content == contents)
            dist[filename] = sha256(contents).hexdigest()
    require("index.html" in dist and any(k.endswith(".js") for k in dist))
    prompts = {"qa": qa.SYSTEM_PROMPT, "summary": review.system_prompt_for("review_summary"),
               "cards": review.system_prompt_for("review_cards")}
    pinned = [config.contract, CONTRACTS / "events.schema.json", ROOT / "web/frontend/pnpm-lock.yaml",
              BACKEND / "requirements.lock", *sorted((BACKEND / "migrations/versions").glob("*.py")),
              *sorted((BACKEND / "migrations/versions").glob("*.sql")),
              *sorted((BACKEND / "classroom_web/entrypoints").glob("runtime*.py")),
              *sorted((BACKEND / "classroom_web/infrastructure").glob("billing*.sql"))]
    return dict(product=meta["product_version"], frontend_package=read(ROOT / "web/frontend/package.json")["version"],
                backend_package=tomllib.loads((BACKEND / "pyproject.toml").read_text(encoding="utf8"))["project"]["version"],
                minimum_client_build=config.minimum_client_build, schema=schema, postgres=postgres, http=http,
                dependencies={k: version(k) for k in ("fastapi", "psycopg", "sqlalchemy", "alembic")},
                events=events, dist=dist, synthetic_prices=models,
                source_files={p.relative_to(ROOT).as_posix(): sha256(p.read_bytes()).hexdigest() for p in pinned},
                prompt_sha256={k: sha256(v.encode()).hexdigest() for k, v in prompts.items()},
                task_schemas=dict(qa=PgQaRepository.schema_version, review=PgReviewGenerationRepository.schema_version,
                    batch=PgReviewBatchRepository.schema_version, asr=ASR_SCHEMA, filetrans=filetrans.SCHEMA),
                review_output=review.OUTPUT_SCHEMA_VERSION,
                consent_sha256={k: v["version"] for k, v in config.capture_consents.items()})


def headers(client, csrf, key=None):
    return {"Origin": str(client.base_url).rstrip("/"), "Sec-Fetch-Site": "same-origin",
            "X-CSRF-Token": csrf, "Idempotency-Key": str(key or uuid4())}


def post(client, path, csrf, body, status=200):
    result = client.post(PREFIX + path, json=body, headers=headers(client, csrf))
    require(result.status_code == status)
    return result.json()


def next_code(account):
    # Composition already used this admin. Both login and the bound proof need a fresh step.
    time.sleep(31 - time.time() % 30)
    return pyotp.TOTP(account["totp_seed"]).now()


def login(client, account):
    code = next_code(account) if "totp_seed" in account else None
    csrf = client.get(PREFIX + "/auth/csrf").raise_for_status().json()["csrf_token"]
    session = post(client, "/auth/login", csrf, dict(email=account["email"], password=account["password"],
                                                   remember_me=False, device_name="PR12c VMware synthetic"))
    if code:
        require(session["state"] == "mfa_required")
        session = post(client, "/auth/login/mfa", csrf, dict(factor_type="totp", code=code,
                                                            challenge_id=session["challenge_id"]))
    require(session["state"] == "authenticated" and session["user"]["id"] == account["id"])
    return session["csrf_token"]


def close_switches(client, account):
    path = PREFIX + "/admin/switches"
    csrf = login(client, account)
    before = client.get(path).raise_for_status().json()
    fields = {key + "_enabled": False for key in FLAGS}
    require(all(before[k] is True for k in fields))
    body = dict(base_revision=before["revision"], reason="PR-12c synthetic emergency stop", **fields)
    key = str(uuid4())
    operation = dict(purpose="adminUpdateSwitches", target=dict(kind="account", id=account["id"]),
                     candidate_parameters=dict(idempotency_key=key, body=body))
    proof = post(client, "/auth/reauth", csrf,
                 dict(password=account["password"], mfa_code=next_code(account), operation=operation))
    bound = {**headers(client, csrf, key), "X-Reauth-Token": proof["reauth_token"]}
    expected = {**before, **fields, "revision": before["revision"] + 1, "ai_enabled": False, "asr_enabled": False}
    for _ in range(2):
        result = client.patch(path, headers=bound, json=body).raise_for_status().json()
        require(result == expected)
    require(client.get(path).raise_for_status().json() == expected)
    return expected["revision"]


def paused(client, db, revision):
    with db._runtime_connection() as conn:
        switches = conn.scalar(text("SELECT billing_api.lock_switches()"))
        require(switches["revision"] == revision and set(switches["flags"]) == set(FLAGS)
                and all(v is False for v in switches["flags"].values()))
        require(conn.scalar(text("SELECT billing_api.new_capture_enabled()")) is False)
    deadline = time.monotonic() + 12  # Deployment metadata caches switch reads for up to five seconds.
    while time.monotonic() < deadline:
        features = client.get(PREFIX + "/meta").raise_for_status().json()["features"]
        if all(features[k] is False for k in ("asr", "ai", "registration")):
            return
        time.sleep(.5)
    raise ValueError


def prepare(student, admin, accounts, db, csrf):
    owner = OwnerContext(UUID(accounts["student"]["id"]))
    with db.transaction(owner) as tx:
        classroom = tx.catalog.create_class_session(UUID(accounts["course_id"]), "PR12c " + uuid4().hex).id
        PgQaRepository(tx).add_source(classroom, kind="transcript_segment", object_id=uuid4(),
                                     text="Synthetic lesson on momentum.", start_ms=1000, end_ms=3000)
    classroom = str(classroom)
    note = post(student, "/review-documents", csrf, dict(class_session_id=classroom, title="PR-12c",
                draft_id=str(uuid4()), body_markdown="Keep during pause"), 201)
    plan = post(student, "/class-sessions/" + classroom + "/generation-plans", csrf,
                dict(kind="ai_question", question="Explain momentum.", scope="all",
                     seen_sources=[], include_images=False, accept_partial_scope=True), 201)
    require(admin.get(PREFIX + "/admin/switches").status_code == 401)
    require(student.get(PREFIX + "/admin/switches").status_code == 403)
    public = student.get(PREFIX + "/meta").raise_for_status().json()
    require(all(public["features"][k] is True for k in ("registration", "asr", "ai")))
    revision = close_switches(admin, accounts["admin"])
    # The stale prepared plan must hit real PG admission. A generic 409/503 is insufficient.
    refused = post(student, "/generation-plans/" + plan["id"] + "/execute", csrf,
                   dict(plan_sha256=plan["plan_sha256"], confirmed_destination_revision=plan["destination"]["configuration_revision"],
                        confirm_send=True, confirm_images=False, confirm_original_snapshot=False,
                        confirm_partial_scope=True), 409)
    require(refused["error"]["code"] == "BUDGET_BLOCKED")
    with db.transaction(owner) as tx:
        require(not tx.connection.scalar(text("SELECT EXISTS(SELECT FROM tasks WHERE plan_id=:p)"),
                                         {"p": UUID(plan["id"])}))
    return dict(revision=revision, classroom=classroom, note=note["id"], note_revision=note["revision"])


def check_registration(config, invitation, email):
    # An invalid invite or an existing account would also return the public 422.
    # Verify the real identity switch, eligibility and lack of a pending write.
    identity = PgIdentityRepository(config.database["identity"])
    try:
        with identity._transaction() as conn:
            require(conn.scalar(text("""SELECT NOT registration_enabled
                AND EXISTS (SELECT FROM invitations WHERE token_hash=:token AND status='open'
                            AND email_binding IS NULL AND expires_at>clock_timestamp())
                AND NOT EXISTS (SELECT id FROM users WHERE normalized_email=:email)
                AND NOT EXISTS (SELECT FROM pending_registrations WHERE normalized_email=:email)
                FROM identity_capacity WHERE id=1"""),
                {"token": token_digest(invitation), "email": email}) is True)
    finally:
        identity.dispose()


def run(after):
    config, accounts, output = guest()
    with ExitStack() as stack:
        db = Database(config.database["runtime"])
        stack.callback(db.dispose)
        tls = ssl.create_default_context(cafile=str(STATE / "test-ca.pem"))

        def client():
            return stack.enter_context(httpx.Client(base_url=config.origin, verify=tls, trust_env=False, timeout=15))

        student = client()
        build = inventory(db, config, student)
        csrf = login(student, accounts["student"])
        if after:
            saved = read(CHECKPOINT)
            require(saved["inventory"] == build)
        else:
            saved = prepare(student, client(), accounts, db, csrf)
            saved["inventory"] = build
        paused(student, db, saved["revision"])
        note_path = PREFIX + "/review-documents/" + saved["note"]
        note = student.get(note_path).raise_for_status().json()
        require(note["revision"] == saved["note_revision"])
        detail = PREFIX + "/review-revisions/" + note["latest_personal_revision_id"]
        require(student.get(detail).raise_for_status().json()["body_markdown"] == "Keep during pause")
        require(student.get(PREFIX + "/courses/" + accounts["course_id"]).raise_for_status().json()["id"]
                == accounts["course_id"])
        if not after:
            write_new(CHECKPOINT, saved)
            return
        visitor = client()
        proof = visitor.get(PREFIX + "/auth/csrf").raise_for_status().json()["csrf_token"]
        email = "paused@int3.example.test"
        check_registration(config, accounts["invitation"], email)
        blocked = post(visitor, "/auth/register", proof, dict(email=email,
                       password=uuid4().hex, invitation_token=accounts["invitation"]), 422)
        require(blocked["error"]["code"] == "VALIDATION_FAILED")
        check_registration(config, accounts["invitation"], email)
        target = "/class-sessions/" + saved["classroom"]
        preview = student.get(PREFIX + target + "/deletion-preview").raise_for_status().json()
        post(student, target + "/delete", csrf, dict(confirmation_token=preview["confirmation_token"],
                                                     base_revision=preview["revision"]), 202)
        require(student.get(note_path).status_code == 404 and student.get(detail).status_code == 404)
        write_new(output / "acceptance.json", dict(package="PR-12c", job=ROOT.name, source=read(ROOT / "INT3-SOURCE.json"),
                  passed=True, synthetic=True, open_invite_blocked=True, inventory=build,
                  switches=dict.fromkeys(FLAGS, False), revision=saved["revision"],
                  rejection="BUDGET_BLOCKED", checked_after_restart=True, deleted_note_status=404,
                  incompatible_build_rejected=True, scope="same-build", release_authorized=False))


if __name__ == "__main__":
    try:
        require(sys.argv[1:] in ([], ["--after-restart"]))
        run(bool(sys.argv[1:]))
    except Exception as exc:
        # Never include credentials, raw request/response data or a DSN in diagnostics.
        if re.fullmatch(JOB, ROOT.name) and os.environ.get("INT3_VMWARE_GUEST") == "1":
            out = ROOT / "outputs/int3" / ROOT.name
            if out.is_dir() and out.resolve() == out and not (out / "acceptance.json").exists():
                lines = [frame.lineno for frame in traceback.extract_tb(exc.__traceback__)
                         if frame.filename == __file__]
                write_new(out / "acceptance.json", dict(package="PR-12c", passed=False, lines=lines,
                          error=type(exc).__name__, release_authorized=False))
        sys.exit("PR-12c synthetic drill blocked: " + type(exc).__name__)
