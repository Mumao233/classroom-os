"""Build/recheck an offline RELEASE-01 review packet. There is deliberately no release operation."""
import argparse
from collections import Counter
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys
from zipfile import BadZipFile, ZipFile

ROOT = Path(__file__).resolve().parents[2]
JOB = r"int3-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}"
FLAGS = ("billing", "registration", "new_capture", "asr_streaming", "asr_filetrans",
         "ai_interaction", "ai_summary")
GATES = (
    ("baseline-contracts", "isolated-integration", "review-0"),
    ("pr12a", "pr12b", "zero-critical", "restore-replay", "compatible-build", "versions-browsers",
     "cost-and-privacy", *(f"TBD-{n:02}" for n in range(1, 12)), "review-1"),
    ("ten-users", "ten-cost", "review-2"),
    ("thirty-followup", "beta-decision", "review-3"),
)
FILES = {"acceptance.json", "results.json", "composition.json", "browser.json", "stages.jsonl"}


def require(ok):
    if not ok:
        raise ValueError("incomplete, mismatched or unsafe evidence")


def unique(pairs):
    require(len(pairs) == len(dict(pairs)))
    return dict(pairs)


def parse(data):
    return json.loads(data, object_pairs_hook=unique, parse_constant=lambda _: require(False))


def read(path):
    return parse(path.read_bytes())


def rendered(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False) + "\n").encode()


def write_new(path, value):
    with path.open("xb") as f:
        f.write(rendered(value))


def digest(path):
    with path.open("rb") as f:
        h = sha256()
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
        return h.hexdigest()


def instant(value):
    # Windows broker receipts include 100 ns ticks. Python 3.10 accepts only
    # three or six fractional digits. Preserve the last digit for ordering.
    parts = re.fullmatch(r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})"
                         r"(?:\.([0-9]{1,7}))?(Z|[+-][0-9]{2}:[0-5][0-9])", value)
    require(parts)
    seconds, fraction, zone = parts.groups()
    ticks = (fraction or "").ljust(7, "0")
    dt = datetime.fromisoformat(seconds + "." + ticks[:6] + zone.replace("Z", "+00:00"))
    stamp = (dt, int(ticks[-1]))
    require(stamp <= (datetime.now(timezone.utc), 0))
    return stamp


def require_zero(code):
    require(type(code) is int and code == 0)


def receipts(folder, job):
    last = (datetime.min.replace(tzinfo=timezone.utc), 0)
    hashes = {}
    for name, action in ((job, "Run"), (job + "-copy", "CopyFromGuest")):
        path = folder / (name + ".result.json")
        record = read(path)
        result = record["Result"]
        require(record["Id"] == name and record["BrokerError"] is None and result["Action"] == action
                and result["Succeeded"] is True and last <= instant(record["BeganUtc"]) <= instant(record["EndedUtc"]))
        last = instant(record["EndedUtc"])
        if action == "Run":
            require(result["TransportSucceeded"] is True)
            require_zero(result["GuestExitCode"])
            machine = result["VmxPath"]
        else:
            copied = Path(result["HostPath"])
            require(result["VmxPath"] == machine and machine and copied.parent.name == name and copied.name == "evidence.zip")
            require_zero(result["ExitCode"])
        hashes[path.name] = digest(path)
    for key in ("guest.stdout.log", "guest.stderr.log", "evidence.zip"):
        hashes[key] = digest(folder / key)
    marker = "INT3-SHA256=" + hashes["evidence.zip"]
    output = (folder / "guest.stdout.log").read_bytes()
    require(sum(output.count(marker.encode(enc)) for enc in ("utf8", "utf-16-le")) == 1
            and sum(output.count("INT3-SHA256=".encode(enc)) for enc in ("utf8", "utf-16-le")) == 1)
    return hashes


def check_stages(rows):
    # Require the controller's actual sequence, including a second app restart after the switches close.
    required = iter(("production-typecheck", "production-build", "verify-build", "postgres-start",
                     "migrate-and-seed", "media-private-bucket", "ledger-private-bucket",
                     "authenticated-wss", "restart-session-course", "chromium-login-refresh",
                     "composition-pytest", "pr12c-policy", "provided-acceptance", "worker-stop",
                     "http-stop", "https-ready", "worker-ready", "stack-ready",
                     "pr12c-after-restart", "worker-stop", "http-stop", "postgres-stop"))
    expected = next(required)
    for row in rows:
        # INT-3 emits sanitized request, worker and configuration diagnostics
        # independently of process exit codes.
        require(not row["step"].endswith(("-error", "-configuration")))
        if "exit_code" in row:
            require_zero(row["exit_code"])
        if row["step"] == expected:
            if expected not in ("migrate-and-seed", "media-private-bucket", "ledger-private-bucket", "authenticated-wss",
                                "restart-session-course", "https-ready", "worker-ready", "stack-ready"):
                require_zero(row["exit_code"])
            expected = next(required, None)
    require(expected is None)


# The INT-3 reporter omits parameters. Require the existing cases by name
# and minimum multiplicity, allowing additional coverage.
COMPOSITION = Counter({
    "test_guest_rejections_retain_the_original_error_without_private_detail": 1,
    "test_meta_offers_only_what_the_operator_allows_now": 6,
    "test_a_configured_consent_text_must_be_the_one_the_database_shows": 1,
    "test_frontend_rejects_source_tree_and_incomplete_build": 2,
    "test_inconsistent_config_reports_the_field_without_opening_services": 8,
    "test_every_formal_operation_is_mounted_once_or_explicitly_pending": 1,
    "test_deployed_offline_features_use_the_configured_gates": 1,
    "test_catalog_and_classroom_routes_serve_the_deployed_configuration": 1,
    "test_two_sessions_cas_replay_cursor_and_revoked_review_over_https": 1,
})


def check_composition(composition):
    require_zero(composition["exit_code"])
    n, tests = composition["collected"], composition["tests"]
    require(type(n) is int and n == len(tests) and composition["counts"] == {"passed": n}
            and all(x["outcome"] == "passed" and x["phase"] == "call" for x in tests)
            and Counter(x["name"] for x in tests) >= COMPOSITION)
    return n


def validate(drill, job, source):
    require(drill["job"] == job and drill["source"] == source and drill["package"] == "PR-12c"
            and drill["passed"] is True and drill["synthetic"] is True and drill["release_authorized"] is False
            and drill["open_invite_blocked"] is True
            and drill["scope"] == "same-build" and drill["checked_after_restart"] is True
            and drill["incompatible_build_rejected"] is True and drill["rejection"] == "BUDGET_BLOCKED"
            and drill["deleted_note_status"] == 404 and type(drill["revision"]) is int and drill["revision"] > 1
            and set(drill["switches"]) == set(FLAGS) and all(v is False for v in drill["switches"].values()))
    build = drill["inventory"]
    require(all(build[k] for k in ("schema", "minimum_client_build", "http", "events", "postgres", "frontend_package",
                                   "backend_package", "product", "review_output")))
    require(build["source_files"] and set(build["synthetic_prices"]) == {"qa", "review", "asr", "filetrans"}
            and set(build["dependencies"]) == {"fastapi", "psycopg", "sqlalchemy", "alembic"}
            and set(build["task_schemas"]) == {"qa", "review", "batch", "asr", "filetrans"}
            and set(build["prompt_sha256"]) == {"qa", "summary", "cards"}
            and set(build["consent_sha256"]) == {"microphone", "recovery", "asr"}
            and "index.html" in build["dist"] and any(k.endswith(".js") for k in build["dist"]))
    for row in build["synthetic_prices"].values():
        require(all(row[k] for k in ("provider", "model", "region", "revision", "rates")))
    for group in ("prompt_sha256", "consent_sha256", "source_files", "dist"):
        require(all(re.fullmatch("[a-f0-9]{64}", h) for h in build[group].values()))
    return build


def check_browser(browser):
    logout = browser["logout"]
    require(browser["passed"] is True and browser["stage"] == "logout"
            and re.fullmatch(r"[0-9]+(?:\.[0-9]+){3}", browser["chromium"])
            and re.fullmatch(r"[0-9]+(?:\.[0-9]+){2}", browser["node"])
            and logout["active"] is True and logout["drained"] is True
            and logout["status"] == 200 and logout["session"] == 401)


def packet(job, archive):
    require(re.fullmatch(JOB, job) and archive.name == "source.zip" and archive.parent.name == job)
    folder = ROOT / "outputs/int3" / job
    require(folder.resolve(strict=True) == folder and all(not p.is_symlink() for p in folder.iterdir()))
    hashes = receipts(folder, job)
    source = dict(commit=subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
                  archive_sha256=digest(archive))
    require(re.fullmatch("[a-f0-9]{40}", source["commit"])
            and not subprocess.check_output(["git", "--no-optional-locks", "status", "--porcelain"], cwd=ROOT))
    with ZipFile(folder / "evidence.zip") as z:
        require(set(z.namelist()) == FILES and len(z.namelist()) == len(FILES)
                and all(item.file_size < 10_000_000 for item in z.infolist()))
        run = parse(z.read("results.json"))
        require(run["run"] == job and run["source"] == source and run["passed"] is True
                and run["synthetic"] is True and run["action"] == "once" and run["error"] is None
                and run["provided_acceptance"] == "drill.py")
        check_stages([parse(line) for line in z.read("stages.jsonl").splitlines()])
        n = check_composition(parse(z.read("composition.json")))
        browser = parse(z.read("browser.json"))
        check_browser(browser)
        inventory = validate(parse(z.read("acceptance.json")), job, source)
    with ZipFile(archive) as z:
        require(z.comment == source["commit"].encode() and len(set(z.namelist())) == len(z.namelist()))
        names = {"web/frontend/pnpm-lock.yaml", "web/backend/requirements.lock",
                 "docs/web-alpha/architecture/contracts/openapi.json",
                 "docs/web-alpha/architecture/contracts/events.schema.json"}
        names.update(k for k in z.namelist() if re.fullmatch(
            r"web/backend/(migrations/versions/[^/]+\.(?:py|sql)|classroom_web/infrastructure/billing[^/]*\.sql"
            r"|classroom_web/entrypoints/runtime[^/]*\.py)", k))
        require(inventory["source_files"] == {k: sha256(z.read(k)).hexdigest() for k in names})
    return dict(package="PR-12c", requirement="RELEASE-01", source=source, job=job, files=hashes,
                composition=n, python=run["python"], chromium=browser["chromium"], node=browser["node"],
                inventory=inventory, scope="VMware synthetic same-build pause",
                requirements=GATES, gate_signatures=None, release_authorized=False)


def count(value, lo, hi):
    require(type(value) is int and lo <= value <= hi)


def metrics(key, m):
    # Numerical minima never waive a failed independent security, cost, loss or privacy review.
    if key == "pr12a":
        total = m["frozen"]
        count(total, 40, sys.maxsize)
        count(m["first_pass"], 0, total)
        require(m["first_pass"] * 100 >= 95 * total)
        require_zero(m["unverified"])
    elif key == "pr12b":
        count(m["accounts"], 2, 3)
        count(m["reference_clips"], 30, sys.maxsize)
        require(len(m["capture_seconds"]) >= 3)
        for seconds in m["capture_seconds"]:
            count(seconds, 5400, 7200)
        for label in ("authorized_microphone", "real_invoice", "quality_review"):
            require(m[label] is True)
        # Earlier records had one device flag. Never infer matrix coverage from it.
        if "real_devices" in m:
            require(m["real_devices"] is True and "capture_on_physical_device" not in m and "compatibility" not in m)
        else:
            require(m.get("capture_on_physical_device") is True)
            require(m.get("compatibility") in ("待小组实测", "已附实测记录"))
    elif key == "zero-critical":
        for label in ("P0", "P1", "leaks", "auth_bypasses", "lost_saves", "uncontrolled_charges"):
            require_zero(m[label])
    elif key == "ten-users":
        count(m["two_classes_and_review"], 10, 10)
        count(m["unaided"], 8, 10)
        count(m["opportunities"], 6, 10)
        count(m["voluntary_returns"], 6, m["opportunities"])
    elif key == "thirty-followup":
        count(m["participants"], 30, 30)
    else:
        require(m == {})


def audit(root, gate, packet_hash):
    # Reviewers supply signed records separately. Only index their redacted, hash-bound review notes here.
    missing = []
    for step in range(gate + 1):
        for key in GATES[step]:
            summary, note = root / (key + ".json"), root / (key + ".md")
            if not summary.is_file() or not note.is_file():
                missing.append(key)
                continue
            require(summary.resolve() == summary and note.resolve() == note)
            record = read(summary)
            require(set(record) == {"topic", "packet_sha256", "note_sha256", "reviewer", "reviewed_at", "result", "metrics"}
                    and record["topic"] == key and record["packet_sha256"] == packet_hash
                    and note.stat().st_size and record["note_sha256"] == digest(note)
                    and isinstance(record["reviewer"], str) and record["reviewer"].strip())
            instant(record["reviewed_at"])
            if record["result"] != "accepted":
                missing.append(key)
                continue
            metrics(key, record["metrics"])
    return missing


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("job")
    ap.add_argument("--source", required=True, type=Path)
    ap.add_argument("--gate", choices=range(4), type=int)
    args = ap.parse_args()
    report = packet(args.job, args.source)
    root = ROOT / "outputs/pr12c" / args.job
    require(root.resolve() == root)
    target = root / "packet.json"
    if args.gate is None:
        root.mkdir(parents=True)
        write_new(target, report)
        (root / "reviews").mkdir()
        print("Draft evidence only. No Gate signed. packet_sha256=" + digest(target))
        return 0
    require(target.resolve() == target and target.read_bytes() == rendered(report))
    missing = audit(root / "reviews", args.gate, digest(target))
    print(json.dumps(dict(missing=missing, gate=args.gate, manual_signature_check_required=True,
                          gate_approved=False, release_authorized=False)))
    return 2 if missing else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, TypeError, ValueError, KeyError, BadZipFile, subprocess.CalledProcessError) as exc:
        sys.exit("PR-12c evidence blocked: " + type(exc).__name__)
