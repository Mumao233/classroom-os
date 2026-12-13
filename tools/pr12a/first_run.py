"""PR-12a first-attempt ledger. Only reads local, already archived VMware results."""
import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path, PureWindowsPath
import re
import subprocess
import sys
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

ROOT = Path(__file__).resolve().parents[2]
CASES = ROOT / "tools/pr12a/cases.json"
OUTPUT = ROOT / "outputs"
INT = {"int4": 1, "int6": 2}
DRIVERS = {
    "recovery": (r"int7-workspace/[0-9a-f]{12}", "test_int7_workspace_browser::test_production_workspace_offline_and_account_deletion"),
    "stable": ("tbd03/chrome", "tbd03_stable_browser::test_stable_recovery"),
    "extra": ("pr12a-workspace", "pr12a_browser::test_pr12a_workspace"),
}
SUITES = sorted({*INT, *DRIVERS, "identity_media", "learning"})
STABLE_REPEATS = {"recording_relogin", "recovery_export", "shared_exit", "draft_expiry"}
NODE_REPORTS = {
    "test_trusted_cache_browser": ("cache/formal-browser.json", ["actual_device_revocation", "actual_postgres_key",
                                    "native_crypto_indexeddb", "actual_authclient_login_reauth_unlock"]),
    "test_pr08b_browser": ("sync/formal-browser.json", ["actual_http_postgres", "two_authenticated_devices",
                            "cas_conflict_preserved", "explicit_resolution", "deletion_blocks_replay",
                            "unconfirmed_merge_denied_after_source_revocation", "partial_source_revocation_survives_reopen"]),
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def utc():
    return datetime.now(timezone.utc).isoformat()


def instant(value):
    # .NET round-trip receipts have seven fractional digits. The host's Python
    # 3.10 accepts only three or six. Keep the last 100 ns tick in comparisons.
    parts = re.fullmatch(r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})"
                         r"(?:\.([0-9]{1,7}))?(Z|[+-][0-9]{2}:[0-5][0-9])", value)
    require(parts, "Invalid timestamp or missing time zone")
    seconds, fraction, zone = parts.groups()
    ticks = (fraction or "").ljust(7, "0")
    dt = datetime.fromisoformat(seconds + "." + ticks[:6] + zone.replace("Z", "+00:00"))
    return dt, int(ticks[-1])


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, encoding="utf8").strip()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def parse(data):
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), "Duplicate JSON keys")
        return obj

    return json.loads(data, object_pairs_hook=unique)


def read(path):
    return parse(path.read_bytes())


def render(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf8")


def put(path, value):
    with path.open("xb") as stream:
        stream.write(render(value))


def preflight():
    required = [CASES, Path(__file__).resolve(), ROOT / "tools/int7/workspace-pr12a.mjs",
                ROOT / "web/backend/tests/integration/pr12a_browser.py"]
    git("ls-files", "--error-unmatch", "--", *(p.relative_to(ROOT).as_posix() for p in required))
    require(not git("status", "--porcelain"), "Commit the source and inventory first")
    commit = git("rev-parse", "HEAD")
    require(re.fullmatch("[a-f0-9]{40}", commit), "Expected full SHA")
    cases = read(CASES)
    require(len(cases) >= 40 and len({c["id"] for c in cases}) == len(cases), "Need 40+ unique IDs")
    require({c["suite"] for c in cases} == set(SUITES), "Suite coverage changed")
    require(len({(c["suite"], c["selector"]) for c in cases}) == len(cases), "Duplicate evidence selectors")
    for case in cases:
        require(re.fullmatch("E2E-[0-9]{2,}", case["id"]) and
                all(case[k].strip() for k in ("requirement", "scenario", "expected", "selector")) and
                set(case["critical"].split()) <= {"security", "loss", "cost"}, "Invalid case")
    require(len({c["scenario"] for c in cases}) == len(cases), "Duplicate journey")
    require(STABLE_REPEATS.isdisjoint(c["selector"] for c in cases if c["suite"] == "stable"),
            "Do not score a compatibility repeat")
    journeys = [c["selector"] for c in cases if c["suite"] in DRIVERS]
    require(len(set(journeys)) == len(journeys), "Repeated browser journey")
    return commit, OUTPUT / "pr12a" / commit, cases


def prior_record(commit, cases):
    # One separately authorized reassessment. The first campaign is still the
    # default, and neither its ledger nor the scoring rules can be replaced.
    base = OUTPUT / "pr12a"
    first = read(base / "campaign.json")
    original = first["first_commit"]
    require(re.fullmatch("[a-f0-9]{40}", original) and original != commit, "Need a different candidate")
    root = base / original
    frozen = read(root / "freeze.json")
    require(first == dict(first_commit=original, inventory=digest(CASES), freeze=digest(root / "freeze.json"))
            and frozen["paid_calls"] == 0 and frozen["real_microphone"] is False and "reassessment_of" not in frozen
            and frozen["commit"] == original and frozen["inventory"] == digest(CASES) == digest(root / "cases.json"),
            "Original inventory changed")
    seals = {}
    for suite in SUITES:
        path = root / (suite + ".first.json")
        require(read(path) == inspect(root, frozen, suite, cases), "Original evidence changed")
        seals[suite] = digest(path)
    return dict(commit=original, campaign=digest(base / "campaign.json"), seals=seals)


def freeze(root, commit, args, prior=None):
    for version in (args.chrome, args.chromium, args.edge):
        require(re.fullmatch(r"\d+\.\d+\.\d+\.\d+", version), "Use observed four-part browser versions")
    contract = read(ROOT / "docs/web-alpha/architecture/contracts/openapi.json")["info"]["version"]
    require(re.fullmatch(r"[a-z0-9_]+", args.migration), "Supply reviewed migration head")
    files = (ROOT / "web/backend/migrations/versions").glob("*.py")
    pattern = rf"""(?m)^revision\s*=\s*['"]{args.migration}['"]"""
    require(any(re.search(pattern, p.read_text(encoding="utf-8-sig")) for p in files), "Unrecognized migration")
    data = CASES.read_bytes()
    frozen = dict(commit=commit, time=utc(), inventory=sha(data), contract=contract,
                  migration=args.migration, chrome=args.chrome, edge=args.edge, chromium=args.chromium,
                  environment="VMware Windows synthetic", paid_calls=0, real_microphone=False)
    if prior is not None:
        frozen["reassessment_of"] = prior
    root.parent.mkdir(parents=True, exist_ok=True)
    require(not root.exists(), "First-run directory already exists")
    put(root.parent / "campaign.json", dict(first_commit=commit, inventory=sha(data), freeze=sha(render(frozen))))
    root.mkdir()
    with (root / "cases.json").open("xb") as output:
        output.write(data)
    put(root / "freeze.json", frozen)


def job_folder(suite, job):
    pattern = r"int3-\d{8}T\d{6}Z-[a-f0-9]{8}" if suite in INT else r"b11b-(?:r1|task[123])-[a-f0-9]{10}"
    require(re.fullmatch(pattern, job), "Invalid suite/job pair")
    return OUTPUT / ("int3" if suite in INT else "pr11b-backend") / job


def reserve(root, frozen, suite, job, archive):
    folder = job_folder(suite, job)
    require(not any(folder.glob("*.result.json")) and not any((folder / name).exists() for name in
            ("submit.log", "guest.stdout.log", "evidence.zip", "verification.json")), "Job has already started")
    if suite in INT:
        require(archive and archive.name == "source.zip" and archive.parent.name == job, "Supply original INT source.zip")
        source = digest(archive)
        with ZipFile(archive) as z:
            require(z.comment == frozen["commit"].encode("ascii"), "Expected git archive of this commit")
        manifest = None
    else:
        work = ROOT / "work/pr11b-backend" / job
        source, manifest = digest(work / "source.zip"), digest(work / "SOURCE.json")
        sub = read(folder / "submission.json")
        info = read(work / "SOURCE.json")
        require(sub["id"] == job and sub["hashes"]["SOURCE.json"] == manifest and
                sub["hashes"]["source.zip"] == source == info["source_zip_sha256"] and
                info["base_sha"] == frozen["commit"] and info["changed"] == [], "Source mismatch")
    put(root / (suite + ".ticket.json"), dict(suite=suite, job=job, commit=frozen["commit"], time=utc(),
        source=source, manifest=manifest, freeze=digest(root / "freeze.json")))


def receipts(folder, ticket):
    job = ticket["job"]
    copied = job + ("-copy" if ticket["suite"] in INT else "-evidence")
    previous = instant(ticket["time"])
    hashes = {}
    for name, action in [(job, "Run"), (copied, "CopyFromGuest")]:
        path = folder / (name + ".result.json")
        record = read(path)
        hashes[path.name] = digest(path)
        info = record["Result"]
        require(record["Id"] == name and record["BrokerError"] is None and info["Action"] == action and
                previous <= instant(record["BeganUtc"]) <= instant(record["EndedUtc"]) <= instant(utc()),
                "Missing or out-of-order broker receipts")
        previous = instant(record["EndedUtc"])
        if action == "Run":
            require(info["TransportSucceeded"] is True and type(info["GuestExitCode"]) is int, "No guest exit")
            machine = info["VmxPath"]
            code = info["GuestExitCode"]
            require(info["Succeeded"] is (code == 0), "Run status mismatch")
        else:
            destination = PureWindowsPath(info["HostPath"])
            require(info["Succeeded"] is True and type(info["ExitCode"]) is int and info["ExitCode"] == 0
                    and machine and info["VmxPath"] == machine and destination.name == "evidence.zip"
                    and destination.parent.name == copied, "Evidence retrieval failed")
    hashes["evidence.zip"] = digest(folder / "evidence.zip")
    log = folder / "guest.stdout.log"
    raw = log.read_bytes()
    encoding = "utf-16-le" if b"\x00" in raw else "utf-8"
    lines = raw.decode(encoding, errors="replace").lstrip("\ufeff").splitlines()
    if ticket["suite"] not in INT:
        markers = [line for line in lines if line.startswith("evidence=")]
        suffix = f"/worktrees/{job}/work/pr11b-backend/evidence.zip sha256={hashes['evidence.zip']} exit={code}"
        require(len(markers) == 1 and markers[0].replace("\\", "/").endswith(suffix), "Guest hash mismatch")
        path = folder / "verification.json"
        v = read(path)
        require(v["id"] == job and v["guest_exit"] == code and v["source_manifest_verified"] is True and
                v["hashes"]["source.zip"] == ticket["source"] and v["hashes"]["SOURCE.json"] == ticket["manifest"]
                and all(v["hashes"][k] == value for k, value in hashes.items()), "Collection hash mismatch")
        hashes[path.name] = digest(path)
        complete = v["complete"] is True and not v["unrun"]
    else:
        markers = [line for line in lines if line.startswith("INT3-SHA256=")]
        require(markers == ["INT3-SHA256=" + hashes["evidence.zip"]], "Guest hash mismatch")
        complete = code == 0
    hashes[log.name] = sha(raw)
    hashes["guest.stderr.log"] = digest(folder / "guest.stderr.log")
    return hashes, code, complete


def load_int(z, ticket, selectors):
    result = parse(z.read("results.json"))
    suite = ticket["suite"]
    require(result["run"] == ticket["job"] and result["source"]["commit"] == ticket["commit"]
            and result["source"]["archive_sha256"] == ticket["source"] and result["synthetic"] is True
            and result["action"].lower() == "once" and result["provided_acceptance"] == "acceptance.mjs",
            "Wrong synthetic INT package")
    required = {"int4": {"register", "verify-mail", "classroom", "second-browser", "search", "other-student"},
                "int6": {"capture", "partial-subtitle", "final-subtitle", "question", "adopt", "export", "second-device"}}
    rows = {}
    for name in selectors:
        if name not in z.namelist():
            rows[name] = "missing"
            continue
        report = parse(z.read(name))
        if name == "browser.json":
            ok = report["stage"] == "logout" and suite == "int4"
        else:
            require(name == "acceptance.json" and report["milestone"] == INT[suite], "Wrong INT milestone")
            ok = report["stage"] == "problems" and report["problems"] == [] and required[suite] <= set(report["steps"])
        rows[name] = "passed" if ok and report["passed"] is True else "failed"
    return rows, result["passed"] is True


def junit(z, job=None, require_success=False):
    tests = {}
    for path in z.namelist():
        if not re.fullmatch(r"pr11a/[^/]+/pytest\.xml", path):
            continue
        meta = parse(z.read(path.removesuffix("pytest.xml") + "results.json"))
        require(meta["run"] == path.split("/")[1] and meta["synthetic_only"] is True
                and meta["real_provider_calls"] == 0, "Unexpected backend environment")
        if job is not None:
            suffix = f"/worktrees/{job}/work/pr11a/{meta['run']}/data"
            require(meta["cluster_identity"]["data_directory"].replace("\\", "/").endswith(suffix),
                    "Database run belongs to another job")
        if require_success:
            require(meta["passed"] is True and meta["test_exit"] == meta["stop_exit"] == 0,
                    "Inconsistent backend success")
        for node in ET.fromstring(z.read(path)).iter("testcase"):
            key = node.get("classname", "").removeprefix("tests.integration.") + "::" + node.get("name", "")
            if not node.get("classname", "").startswith("tests.integration."):
                continue
            failed = node.find("failure") is not None or node.find("error") is not None
            status = "skipped" if node.find("skipped") is not None else "failed" if failed else "passed"
            tests.setdefault(key, []).append(status)
    return tests


def node_status(z, tests, key, frozen):
    matches = tests.get(key, [])
    if not matches:
        return "missing"
    require(len(matches) == 1, "Repeated JUnit node cannot replace its first attempt")
    if matches[0] != "passed":
        return matches[0]
    module = key.split("::")[0]
    if module in NODE_REPORTS:
        path, flags = NODE_REPORTS[module]
        data = parse(z.read(path))
        require(data["phase"] == "complete" and data["browser"] == frozen["chromium"]
                and data["public_contract"] == frozen["contract"] and all(data[flag] is True for flag in flags),
                "Native client evidence incomplete")
    if module == "test_capture_recovery":
        data = parse(z.read("capture/capture-browser.json"))
        require(data["passed"] is True and data["realMicrophone"] is False and data["paidApi"] is False
                and data["externalRequestsAllowed"] is False, "Expected isolated synthetic capture")
    return "passed"


def load_backend(z, ticket, selectors, frozen, verified, guest_exit):
    raw = z.read("SOURCE.json")
    info = parse(raw)
    require(sha(raw) == ticket["manifest"] and info["base_sha"] == frozen["commit"]
            and info["changed"] == [] and info["source_zip_sha256"] == ticket["source"], "Wrong returned source")
    suite = ticket["suite"]
    tests = junit(z, ticket["job"], verified and guest_exit == 0)
    if suite not in DRIVERS:
        return {key: node_status(z, tests, key, frozen) for key in selectors}, True
    pattern, node = DRIVERS[suite]
    status = node_status(z, tests, node, frozen)
    paths = [p for p in z.namelist() if re.fullmatch(pattern + r"/result\.json", p)]
    # Fixture setup or browser launch can fail before any scenario is observed.
    # Seal the failed attempt without inferring individual results or awarding credit.
    if not paths and guest_exit != 0 and status != "passed":
        return dict.fromkeys(selectors, "missing"), False
    require(len(paths) == 1, "Need a single browser report")
    report = parse(z.read(paths[0]))
    if suite == "stable":
        versions = parse(z.read("stable-versions.json"))
        require(report["channel"] == "chrome" and report["version"] == frozen["chrome"]
                and all(versions[k]["version"] == frozen[k] for k in ("chrome", "edge"))
                and re.fullmatch("[0-9a-f]{64}", report["executableSha256"])
                and versions["chrome"]["sha256"].lower() == report["executableSha256"], "Unexpected stable browser")
    else:
        require(report["chromium"] == frozen["chromium"], "Bundled browser version mismatch")
    if suite != "recovery":
        require(report["synthetic"] is True and report["commit"] == frozen["commit"], "Driver source mismatch")
    expected = set(selectors) | (STABLE_REPEATS if suite == "stable" else set())
    results = report["scenarios"]
    require(results.keys() <= expected, "Unexpected scenario in driver")
    for key, passed in results.items():
        if passed is True:
            path = paths[0].removesuffix("result.json") + key + "/final.png"
            shot = z.read(path)  # Read to EOF for ZIP CRC, including compatibility-only scenarios.
            require(shot.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR") and b"IDAT" in shot
                    and shot.endswith(b"\x00\x00\x00\x00IEND\xaeB\x60\x82"), "Invalid screenshot")
    rows = {key: "missing" if key not in results else "passed" if results[key] is True else "failed"
            for key in selectors}
    complete = (status == "passed" and report["passed"] is True and results.keys() == expected
                and all(v is True for v in results.values()))
    return rows, complete


def inspect(root, frozen, suite, cases):
    path = root / (suite + ".ticket.json")
    ticket = read(path)
    require(ticket["suite"] == suite and ticket["commit"] == frozen["commit"]
            and ticket["freeze"] == digest(root / "freeze.json")
            and instant(frozen["time"]) <= instant(ticket["time"]), "Reservation mismatch")
    folder = job_folder(suite, ticket["job"])
    hashes, code, verified = receipts(folder, ticket)
    selected = {c["selector"]: c["id"] for c in cases if c["suite"] == suite}
    with ZipFile(folder / "evidence.zip") as z:
        require(len(z.namelist()) == len(set(z.namelist())), "Duplicate archive paths")
        rows, complete = (load_int(z, ticket, selected) if suite in INT else
                          load_backend(z, ticket, selected, frozen, verified, code))
    # An aggregate postcondition (e.g. a database check) may have failed after a browser screenshot.
    # Preserve the raw observations separately. Never infer confirmed passes for a failed collector.
    accepted = verified and complete and code == 0
    raw = {selected[key]: status for key, status in rows.items()}
    scored = {k: "unverified" if v == "passed" and not accepted else v for k, v in raw.items()}
    return dict(job=ticket["job"], ticket=digest(path), hashes=hashes, exit=code, verified=accepted,
                observations=raw, scored=scored)


def score(root, frozen, cases):
    statuses = {c["id"]: "not_sealed" for c in cases}
    missing = []
    for suite in SUITES:
        path = root / (suite + ".first.json")
        if not path.exists():
            missing.append(suite)
            continue
        result = inspect(root, frozen, suite, cases)
        require(read(path) == result, "First evidence changed after sealing: " + suite)
        statuses.update(result["scored"])
    counts = Counter(statuses.values())
    n = len(cases)
    passed = counts["passed"]
    critical = {c["id"]: c["critical"] for c in cases if c["critical"] and statuses[c["id"]] != "passed"}
    incomplete = n - passed - counts["failed"]
    numeric = passed * 100 >= n * 95
    link = {"reassessment_of": frozen["reassessment_of"]} if "reassessment_of" in frozen else {}
    print(json.dumps(dict(commit=frozen["commit"], total=n, counts=counts, passed=passed, **link,
          percent=round(100 * passed / n, 2), numeric_target_met=numeric, incomplete=incomplete,
          mandatory_blockers=critical, unsealed=missing, cases=statuses, release_authorized=False,
          separate_review_required=["security", "loss", "cost", "P0/P1", "regressions", "CI", "Astra"]),
          ensure_ascii=False, indent=2))
    return 0 if passed == n else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reassessment", action="store_true",
                        help="One separately authorized candidate, after all original results are sealed")
    commands = parser.add_subparsers(dest="command", required=True)
    f = commands.add_parser("freeze")
    for option in ("chromium", "chrome", "edge", "migration"):
        f.add_argument("--" + option, required=True)
    r = commands.add_parser("reserve")
    r.add_argument("suite", choices=SUITES)
    r.add_argument("job")
    r.add_argument("--archive", type=Path)
    commands.add_parser("seal").add_argument("suite", choices=SUITES)
    commands.add_parser("score")
    args = parser.parse_args()
    commit, root, cases = preflight()
    prior = None
    if args.reassessment:
        prior = prior_record(commit, cases)
        root = root.parent / "reassessment" / commit
    if args.command == "freeze":
        freeze(root, commit, args, prior)
        return 0
    frozen = read(root / "freeze.json")
    require(frozen.get("reassessment_of") == prior, "Previous campaign mismatch")
    require(read(root.parent / "campaign.json") == dict(first_commit=commit, inventory=digest(CASES),
                                                      freeze=digest(root / "freeze.json")),
            "Working tree no longer matches the first PR-12a campaign")
    require(frozen["commit"] == commit and frozen["inventory"] == digest(CASES) == digest(root / "cases.json")
            and frozen["paid_calls"] == 0 and frozen["real_microphone"] is False, "Frozen inventory mismatch")
    if args.command == "reserve":
        reserve(root, frozen, args.suite, args.job, args.archive)
        return 0
    if args.command == "seal":
        result = inspect(root, frozen, args.suite, cases)
        put(root / (args.suite + ".first.json"), result)
        return 0 if result["verified"] and set(result["scored"].values()) == {"passed"} else 1
    return score(root, frozen, cases)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, KeyError, TypeError, BadZipFile, ET.ParseError, subprocess.CalledProcessError) as error:
        sys.exit("PR-12a ledger blocked: " + type(error).__name__ + " (check source, ticket and archive)")
