"""VMware-only synthetic regression of PR-12a's accounting, never a scored campaign."""
from base64 import b64decode
from contextlib import redirect_stdout
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import warnings
from xml.etree import ElementTree as ET
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
COMMIT = "f" * 40
CHROMIUM, CHROME, EDGE = "10.0.0.1", "11.0.0.2", "12.0.0.3"
VERSION = "0.0.7"
RUN = "20260101T030405-01234567"
PG = "pr11a/" + RUN + "/"
PNG = b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
DRIVER = {
    "recovery": ("int7-workspace/abcde1234567",
                 "test_int7_workspace_browser::test_production_workspace_offline_and_account_deletion"),
    "stable": ("tbd03/chrome", "tbd03_stable_browser::test_stable_recovery"),
    "extra": ("pr12a-workspace", "pr12a_browser::test_pr12a_workspace"),
}
REPEATS = {"recording_relogin", "recovery_export", "shared_exit", "draft_expiry"}


def stamp(minute):
    return f"2026-01-01T03:{minute:02d}:00.0000000Z"


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True).encode()


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def write(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(encode(obj))


def read(path):
    return json.loads(path.read_bytes())


class LedgerSandbox(unittest.TestCase):
    def setUp(self):
        # Every path used by the CLI resolves below a unique test root. No actual Git/broker calls.
        base = HERE.parents[1] / "work"
        base.mkdir(exist_ok=True)
        temp = TemporaryDirectory(prefix="p12a-", dir=base)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        script = self.root / "tools/pr12a/first_run.py"
        script.parent.mkdir(parents=True)
        script.write_bytes((HERE / script.name).read_bytes())
        self.inventory = script.with_name("cases.json")
        self.inventory.write_bytes((HERE / self.inventory.name).read_bytes())
        self.cases = read(self.inventory)
        write(self.root / "docs/web-alpha/architecture/contracts/openapi.json", {"info": {"version": VERSION}})
        for name in ("tools/int7/workspace-pr12a.mjs", "web/backend/tests/integration/pr12a_browser.py"):
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.touch()
        migration = self.root / "web/backend/migrations/versions/0001_demo.py"
        migration.parent.mkdir(parents=True)
        migration.write_text("revision = '0001_demo'\ndown_revision = None\n", encoding="utf8")

        spec = spec_from_file_location("synthetic_first_run", script)
        self.ledger = module_from_spec(spec)
        spec.loader.exec_module(self.ledger)
        self.assertEqual(self.ledger.ROOT, self.root)
        self.out = self.root / "outputs"
        self.records = self.out / "pr12a" / COMMIT
        self.assertEqual(self.ledger.OUTPUT, self.out)
        self.head, self.dirty = COMMIT, ""
        self.ledger.git = self.git
        self.ledger.utc = lambda: stamp(0)
        self.serial = 0

    def git(self, *args):
        if args[:3] == ("ls-files", "--error-unmatch", "--"):
            self.assertEqual(len(args[3:]), 4)
            for name in args[3:]:
                self.assertTrue((self.root / name).is_file(), name)
            return ""
        if args == ("status", "--porcelain"):
            return self.dirty
        self.assertEqual(args, ("rev-parse", "HEAD"))
        return self.head

    def cli(self, *args):
        output = StringIO()
        with patch.object(sys, "argv", ["first_run.py", *args]), redirect_stdout(output):
            result = self.ledger.main()
        return result, json.loads(output.getvalue()) if output.getvalue() else None

    def freeze(self, version=CHROME, migration="0001_demo"):
        self.assertEqual(self.cli("freeze", "--chromium", CHROMIUM, "--chrome", version,
                                  "--edge", EDGE, "--migration", migration), (0, None))

    def prepare(self, suite, *, commit=COMMIT, dirty=False):
        self.serial += 1
        is_int = suite in ("int4", "int6")
        if is_int:
            job = f"int3-20260101T030000Z-{self.serial:08x}"
            work = self.root / "transfer" / job
        else:
            job = f"b11b-r1-{self.serial:010x}"
            work = self.root / "work/pr11b-backend" / job
        folder = self.out / ("int3" if is_int else "pr11b-backend") / job
        work.mkdir(parents=True)
        folder.mkdir(parents=True)
        archive = work / "source.zip"
        with ZipFile(archive, "x") as z:
            z.comment = commit.encode("ascii") if is_int else b""
            z.write(self.inventory, "tools/pr12a/cases.json")
        manifest = work / "SOURCE.json"
        if not is_int:
            write(manifest, dict(base_sha=commit, source_zip_sha256=digest(archive),
                                 changed=["changed.py"] if dirty else [], utc=stamp(0)))
            write(folder / "submission.json", dict(id=job, hashes={p.name: digest(p) for p in (archive, manifest)}))
        return SimpleNamespace(job=job, archive=archive, folder=folder, manifest=manifest, is_int=is_int)

    def reserve(self, suite, package=None):
        package = package or self.prepare(suite)
        flags = ["--archive", str(package.archive)] if package.is_int else []
        self.ledger.utc = lambda: stamp(1)
        self.assertEqual(self.cli("reserve", suite, package.job, *flags), (0, None))
        self.ledger.utc = lambda: stamp(9)
        return package

    def entries(self, package, *suites, outcomes=None):
        outcomes = outcomes or {}
        if package.is_int:
            milestone = 1 if suites == ("int4",) else 2
            steps = ("register verify-mail classroom second-browser search other-student" if milestone == 1 else
                     "capture partial-subtitle final-subtitle question adopt export second-device")
            return {
                "results.json": dict(run=package.job, source=dict(commit=COMMIT, archive_sha256=digest(package.archive)),
                                     synthetic=True, action="once", provided_acceptance="acceptance.mjs", passed=True),
                "browser.json": dict(passed=True, stage="logout"),
                "acceptance.json": dict(passed=True, milestone=milestone, stage="problems",
                                        steps=steps.split(), problems=[]),
            }
        data = f"C:/j/class-assistant/worktrees/{package.job}/work/pr11a/{RUN}/data"
        entries = {
            "SOURCE.json": package.manifest.read_bytes(),
            PG + "results.json": dict(run=RUN, synthetic_only=True, real_provider_calls=0, passed=True,
                                      cluster_identity=dict(data_directory=data), test_exit=0, stop_exit=0),
        }
        tests = ET.Element("testsuite")
        for suite in suites:
            selectors = [c["selector"] for c in self.cases if c["suite"] == suite]
            if suite in DRIVER:
                parent, node = DRIVER[suite]
                scenarios = dict.fromkeys(selectors, True)
                report = dict(chromium=CHROMIUM, synthetic=True, commit=COMMIT, passed=True, scenarios=scenarios)
                if suite == "stable":
                    scenarios.update(dict.fromkeys(REPEATS, True))
                    report.update(channel="chrome", version=CHROME, executableSha256="a" * 64)
                    entries["stable-versions.json"] = dict(chrome=dict(version=CHROME, sha256="A" * 64),
                                                          edge=dict(version=EDGE, sha256="B" * 64))
                entries[parent + "/result.json"] = report
                for name in scenarios:
                    entries[parent + "/" + name + "/final.png"] = PNG
                selectors = [node]
            if suite == "identity_media":
                entries["cache/formal-browser.json"] = dict(
                    phase="complete", browser=CHROMIUM, public_contract=VERSION,
                    actual_device_revocation=True, actual_postgres_key=True, native_crypto_indexeddb=True,
                    actual_authclient_login_reauth_unlock=True)
                entries["capture/capture-browser.json"] = dict(passed=True, realMicrophone=False, paidApi=False,
                                                               externalRequestsAllowed=False)
            if suite == "learning":
                entries["sync/formal-browser.json"] = dict(
                    phase="complete", browser=CHROMIUM, public_contract=VERSION, actual_http_postgres=True,
                    two_authenticated_devices=True, cas_conflict_preserved=True, explicit_resolution=True,
                    deletion_blocks_replay=True, unconfirmed_merge_denied_after_source_revocation=True,
                    partial_source_revocation_survives_reopen=True)
            for key in selectors:
                module, name = key.split("::")
                status = outcomes.get(key)
                if status == "missing":
                    continue
                for _ in range(2 if status == "duplicate" else 1):
                    case = ET.SubElement(tests, "testcase", classname="tests.integration." + module, name=name)
                    if status in ("failure", "error", "skipped"):
                        ET.SubElement(case, status)
        entries[PG + "pytest.xml"] = ET.tostring(tests)
        return entries

    def collect(self, package, entries, *, code=0, complete=True, duplicate=None, encoding="utf8", offset=0):
        folder, job = package.folder, package.job
        archive = folder / "evidence.zip"
        with ZipFile(archive, "w") as z:
            for name, value in entries.items():
                data = value if isinstance(value, bytes) else encode(value)
                z.writestr(name, data)
                if duplicate == name:
                    with warnings.catch_warnings():
                        warnings.filterwarnings("ignore", message="Duplicate name:", category=UserWarning)
                        z.writestr(name, data)
        copied = job + ("-copy" if package.is_int else "-evidence")
        guest = folder / (job + ".result.json")
        copy = folder / (copied + ".result.json")
        write(guest, dict(Id=job, BeganUtc=stamp(offset + 2), EndedUtc=stamp(offset + 4), BrokerError=None,
                          Result=dict(Action="Run", TransportSucceeded=True, GuestExitCode=code, Succeeded=code == 0,
                                      VmxPath="synthetic.vmx")))
        write(copy, dict(Id=copied, BeganUtc=stamp(offset + 5), EndedUtc=stamp(offset + 6), BrokerError=None,
                         Result=dict(Action="CopyFromGuest", Succeeded=True, ExitCode=0, VmxPath="synthetic.vmx",
                                     HostPath=rf"J:\example\incoming\{copied}\evidence.zip")))
        if package.is_int:
            log = "INT3-SHA256=" + digest(archive)
        else:
            log = (rf"evidence=C:\j\class-assistant\worktrees\{job}\work\pr11b-backend\evidence.zip "
                   f"sha256={digest(archive)} exit={code}")
            hashes = {p.name: digest(p) for p in (guest, copy, archive, package.manifest, package.archive)}
            write(folder / "verification.json", dict(id=job, hashes=hashes, guest_exit=code, complete=complete,
                                                    unrun=[], source_manifest_verified=True))
        (folder / "guest.stdout.log").write_text(log + "\n", encoding=encoding)
        (folder / "guest.stderr.log").write_bytes(b"")

    def seal(self, suite, code=0):
        self.assertEqual(self.cli("seal", suite), (code, None))
        return read(self.records / (suite + ".first.json"))


class CampaignTests(LedgerSandbox):
    def test_require_clean_commit_valid_migration_and_observed_versions(self):
        self.dirty = "M inventory"
        with self.assertRaisesRegex(ValueError, "Commit the source"):
            self.freeze()
        self.dirty = ""
        with self.assertRaisesRegex(ValueError, "four-part"):
            self.freeze(version="Beta")
        with self.assertRaisesRegex(ValueError, "migration"):
            self.freeze(migration="unknown")
        self.assertFalse(self.out.exists())

    def test_unique_predeclared_journeys_and_no_cross_browser_double_credit(self):
        short = self.cases[:-1]
        second = self.cases[1]
        variants = [
            short,
            [*short, {**self.cases[-1], "id": second["id"]}],
            [*short, {**self.cases[-1], "scenario": second["scenario"]}],
            [*short, {**self.cases[-1], "selector": short[-1]["selector"]}],
            [*short, {**self.cases[-1], "suite": "stable", "selector": "recording_relogin"}],
            [*short, {**self.cases[-1], "selector": "offline_save"}],
        ]
        for index, inventory in enumerate(variants):
            with self.subTest(index=index), self.assertRaises(ValueError):
                write(self.inventory, inventory)
                self.freeze()
            self.assertFalse(self.out.exists())

    def test_exclusive_campaign_even_after_commit_change(self):
        self.freeze()
        campaign = self.records.parent / "campaign.json"
        before = campaign.read_bytes()
        with self.assertRaises((FileExistsError, ValueError)):
            self.freeze()
        self.head = "c" * 40
        with self.assertRaises(FileExistsError):
            self.freeze()
        self.assertEqual(before, campaign.read_bytes())
        self.assertFalse((self.records.parent / self.head).exists())

    def test_inventory_and_environment_frozen_before_first_reservation(self):
        self.freeze()
        version = self.records / "freeze.json"
        for path in (self.inventory, self.records / "cases.json", version):
            original = path.read_bytes()
            with self.subTest(path=path), self.assertRaises(ValueError):
                if path == version:
                    write(path, {**read(path), "chrome": "55.0.0.0"})
                else:
                    path.write_bytes(original + b" ")
                self.cli("score")
            path.write_bytes(original)

    def test_permission_denial_does_not_create_a_ticket(self):
        self.freeze()
        package = self.prepare("stable")
        ticket = self.records / "stable.ticket.json"
        original = Path.open

        def blocked(path, *args, **kwargs):
            if path == ticket:
                raise PermissionError("synthetic denial")
            return original(path, *args, **kwargs)

        with patch.object(Path, "open", blocked), self.assertRaises(PermissionError):
            self.reserve("stable", package)
        self.assertFalse(ticket.exists())

    def test_started_job_and_wrong_job_type_never_get_a_reservation(self):
        self.freeze()
        package = self.prepare("recovery")
        (package.folder / "submit.log").touch()
        with self.assertRaisesRegex(ValueError, "already started"):
            self.reserve("recovery", package)
        for bad in ("../outside", "b11b-r1-f", "int3-20260101T030000Z-11111111"):
            with self.subTest(job=bad), self.assertRaisesRegex(ValueError, "suite/job"):
                self.cli("reserve", "recovery", bad)
        self.assertFalse((self.records / "recovery.ticket.json").exists())

    def test_wrong_source_or_dirty_tree(self):
        self.freeze()
        for suite, options in (("int4", {"commit": "a" * 40}), ("learning", {"commit": "b" * 40}),
                               ("stable", {"dirty": True})):
            package = self.prepare(suite, **options)
            with self.subTest(suite=suite), self.assertRaises(ValueError):
                self.reserve(suite, package)
            self.assertFalse((self.records / (suite + ".ticket.json")).exists())

    def test_second_job_cannot_replace_the_reserved_job(self):
        self.freeze()
        first = self.reserve("int4")
        with self.assertRaises(FileExistsError):
            self.reserve("int4")
        self.assertEqual(read(self.records / "int4.ticket.json")["job"], first.job)

    def test_failed_first_seal_is_immutable(self):
        self.freeze()
        p = self.reserve("int4")
        evidence = self.entries(p, "int4")
        evidence["browser.json"]["passed"] = False
        self.collect(p, evidence, code=1)
        first = self.seal("int4", code=1)
        self.assertEqual(first["scored"], {"E2E-01": "failed", "E2E-02": "unverified"})
        self.assertEqual(first["observations"]["E2E-02"], "passed")
        self.collect(p, self.entries(p, "int4"))
        with self.assertRaises(FileExistsError):
            self.cli("seal", "int4")
        self.assertEqual(read(self.records / "int4.first.json"), first)
        with self.assertRaisesRegex(ValueError, "changed after sealing"):
            self.cli("score")


class ReassessmentTests(LedgerSandbox):
    candidate = "b" * 40

    def setUp(self):
        super().setUp()
        self.freeze()
        self.second = self.records.parent / "reassessment" / self.candidate

    def complete_first(self, no_browser=False):
        for suite in self.ledger.SUITES:
            p = self.reserve(suite)
            failed = int(suite == "identity_media")
            if no_browser and suite == "extra":
                failed = 1
                files = self.entries(p, suite, outcomes={DRIVER[suite][1]: "failure"})
                files[PG + "results.json"].update(passed=False, test_exit=1)
                del files[DRIVER[suite][0] + "/result.json"]
            else:
                files = self.entries(p, suite)
            self.collect(p, files, code=failed, complete=not failed)
            self.seal(suite, code=failed)
        self.assertEqual(self.cli("score")[1]["passed"], 24 if no_browser else 35)
        self.head = self.candidate

    def reassess(self):
        return self.cli("--reassessment", "freeze", "--chromium", CHROMIUM, "--chrome", CHROME,
                        "--edge", EDGE, "--migration", "0001_demo")

    def test_requires_new_commit_and_seven_original_seals(self):
        with self.assertRaisesRegex(ValueError, "different candidate"):
            self.reassess()
        self.head = self.candidate
        with self.assertRaises(FileNotFoundError):
            self.reassess()
        self.assertFalse(self.second.parent.exists())

    def test_original_early_failure_stays_missing_during_reassessment(self):
        self.complete_first(no_browser=True)
        self.assertEqual(self.reassess(), (0, None))
        report = self.cli("--reassessment", "score")[1]
        self.assertEqual(report["counts"], {"not_sealed": 40})
        self.assertEqual(report["reassessment_of"]["seals"]["extra"], digest(self.records / "extra.first.json"))
        self.head = COMMIT
        self.assertEqual(self.cli("score")[1]["counts"]["missing"], 11)

    def test_unchanged_inventory_and_immutable_original_evidence(self):
        self.complete_first()
        write(self.inventory, list(reversed(self.cases)))
        with self.assertRaisesRegex(ValueError, "inventory"):
            self.reassess()
        self.inventory.write_bytes((self.records / "cases.json").read_bytes())
        self.assertEqual(self.reassess(), (0, None))
        seal = self.records / "recovery.first.json"
        seal.write_bytes(seal.read_bytes() + b" ")
        with self.assertRaisesRegex(ValueError, "Previous campaign"):
            self.cli("--reassessment", "score")
        write(seal, {})
        with self.assertRaisesRegex(ValueError, "Original evidence"):
            self.cli("--reassessment", "score")

    def test_new_ledger_starts_at_zero_and_cannot_replace_either_attempt(self):
        self.complete_first()
        old = {p: digest(p) for p in self.records.parent.rglob("*.json")}
        self.assertEqual(self.reassess(), (0, None))
        self.assertEqual(read(self.second / "freeze.json")["reassessment_of"]["commit"], COMMIT)
        self.assertEqual(self.cli("--reassessment", "score")[1]["counts"], {"not_sealed": 40})
        with self.assertRaisesRegex(ValueError, "Source mismatch"):
            self.cli("--reassessment", "reserve", "learning", self.prepare("learning").job)
        package = self.prepare("learning", commit=self.candidate)
        self.assertEqual(self.cli("--reassessment", "reserve", "learning", package.job), (0, None))
        self.collect(package, self.entries(package, "learning"), offset=10)
        self.ledger.utc = lambda: stamp(19)
        self.assertEqual(self.cli("--reassessment", "seal", "learning"), (0, None))
        code, report = self.cli("--reassessment", "score")
        self.assertEqual((code, report["passed"]), (1, 1))
        self.assertEqual(report["reassessment_of"]["campaign"], digest(self.records.parent / "campaign.json"))
        with self.assertRaises(FileExistsError):
            self.cli("--reassessment", "seal", "learning")
        self.head = "c" * 40
        with self.assertRaises(FileExistsError):
            self.reassess()
        self.assertFalse((self.second.parent / self.head).exists())
        self.head = COMMIT
        self.assertEqual(self.cli("score")[1]["passed"], 35)
        self.assertTrue(all(digest(p) == before for p, before in old.items()))


class EvidenceTests(LedgerSandbox):
    def setUp(self):
        super().setUp()
        self.freeze()

    def test_no_seals_preserves_the_full_denominator(self):
        code, report = self.cli("score")
        self.assertEqual((code, report["total"], report["passed"], report["incomplete"]), (1, 40, 0, 40))
        self.assertEqual(report["counts"], {"not_sealed": 40})
        self.assertEqual(len(report["unsealed"]), 7)
        self.assertFalse(report["release_authorized"])

    def test_all_suites_including_same_backend_job_and_utf16_guest_receipt(self):
        for suites in (("learning", "recovery"), ("identity_media",), ("int4",), ("int6",), ("extra",), ("stable",)):
            p = self.reserve(suites[0])
            for suite in suites[1:]:
                self.reserve(suite, p)
            self.collect(p, self.entries(p, *suites), encoding="utf-16" if p.is_int else "utf8")
            for suite in suites:
                self.seal(suite)
        code, report = self.cli("score")
        self.assertEqual((code, report["passed"], report["total"], report["percent"]), (0, 40, 40, 100))
        self.assertEqual(report["mandatory_blockers"], {})
        self.assertTrue(report["numeric_target_met"])
        self.assertFalse(report["release_authorized"])
        self.assertIn("P0/P1", report["separate_review_required"])

    def score_with_missing_selectors(self, missing):
        absent = {c["selector"]: "missing" for c in self.cases if c["id"] in missing}
        for suite in sorted({c["suite"] for c in self.cases}):
            p = self.reserve(suite)
            self.collect(p, self.entries(p, suite, outcomes=absent))
            self.seal(suite, code=int(suite == "identity_media"))
        code, report = self.cli("score")
        self.assertEqual(code, 1)
        self.assertEqual(report["total"], 40)
        self.assertEqual(set(report["mandatory_blockers"]), set(missing))
        self.assertEqual(report["incomplete"], len(missing))
        self.assertFalse(report["release_authorized"])
        return report

    def test_38_of_40_meets_number_but_security_and_cost_still_block(self):
        report = self.score_with_missing_selectors(["E2E-24", "E2E-27"])
        self.assertEqual((report["passed"], report["percent"]), (38, 95))
        self.assertTrue(report["numeric_target_met"])
        self.assertIn("cost", report["mandatory_blockers"]["E2E-27"])

    def test_37_of_40_below_target(self):
        report = self.score_with_missing_selectors(["E2E-24", "E2E-25", "E2E-26"])
        self.assertEqual((report["passed"], report["percent"]), (37, 92.5))
        self.assertFalse(report["numeric_target_met"])

    def test_skipped_error_failure_and_aggregate_failure_preserve_distinct_results(self):
        suite = "identity_media"
        keys = [c["selector"] for c in self.cases if c["suite"] == suite]
        p = self.reserve(suite)
        entries = self.entries(p, suite, outcomes=dict(zip(keys, ("skipped", "error", "failure", "missing"))))
        entries[PG + "results.json"].update(passed=False, test_exit=1)
        self.collect(p, entries, code=1, complete=False)
        first = self.seal(suite, code=1)
        self.assertEqual(first["scored"], {"E2E-24": "skipped", "E2E-25": "failed", "E2E-26": "failed",
                                          "E2E-27": "missing", "E2E-28": "unverified"})
        self.assertEqual(first["observations"]["E2E-28"], "passed")
        self.assertFalse(first["verified"])

    def test_failed_browser_setup_without_report_is_sealed_without_credit(self):
        for suite, (folder, node) in DRIVER.items():
            with self.subTest(suite=suite):
                p = self.reserve(suite)
                files = self.entries(p, suite, outcomes={node: "error"})
                files = {k: v for k, v in files.items() if not k.startswith(folder + "/")}
                files[PG + "results.json"].update(passed=False, test_exit=1)
                self.collect(p, files, code=1, complete=False)
                first = self.seal(suite, code=1)
                expected = {c["id"]: "missing" for c in self.cases if c["suite"] == suite}
                self.assertEqual(first["observations"], expected)
                self.assertEqual(first["scored"], expected)
                self.assertFalse(first["verified"])
                with self.assertRaises(FileExistsError):
                    self.cli("seal", suite)
        code, report = self.cli("score")
        self.assertEqual((code, report["passed"], report["counts"]["missing"]), (1, 0, 31))

    def test_missing_report_with_success_or_two_reports_still_block_sealing(self):
        p = self.reserve("recovery")
        folder, node = DRIVER["recovery"]
        key = folder + "/result.json"
        for exit_code, status in ((0, "error"), (1, "passed")):
            files = self.entries(p, "recovery", outcomes={node: status})
            del files[key]
            self.collect(p, files, code=exit_code, complete=False)
            with self.assertRaisesRegex(ValueError, "single browser report"):
                self.cli("seal", "recovery")
        files = self.entries(p, "recovery", outcomes={node: "failure"})
        files["int7-workspace/0123456789ab/result.json"] = files[key]
        self.collect(p, files, code=1, complete=False)
        with self.assertRaisesRegex(ValueError, "single browser report"):
            self.cli("seal", "recovery")
        self.assertFalse((self.records / "recovery.first.json").exists())

    def test_missing_browser_journey_disqualifies_aggregate_success(self):
        p = self.reserve("extra")
        files = self.entries(p, "extra")
        del files["pr12a-workspace/result.json"]["scenarios"]["compare_versions"]
        self.collect(p, files)
        first = self.seal("extra", code=1)
        self.assertEqual(first["scored"]["E2E-36"], "missing")
        self.assertEqual(first["scored"]["E2E-37"], "unverified")

    def test_failed_compatibility_repeat_cannot_be_ignored_or_earn_points(self):
        p = self.reserve("stable")
        files = self.entries(p, "stable")
        files["tbd03/chrome/result.json"]["scenarios"]["shared_exit"] = False
        self.collect(p, files)
        first = self.seal("stable", code=1)
        self.assertEqual(len(first["scored"]), 5)
        self.assertEqual(set(first["scored"].values()), {"unverified"})

    def test_postcondition_failure_after_screenshots_prevents_all_driver_passes(self):
        p = self.reserve("recovery")
        self.collect(p, self.entries(p, "recovery", outcomes={DRIVER["recovery"][1]: "failure"}))
        first = self.seal("recovery", code=1)
        self.assertEqual(len(first["observations"]), 15)
        self.assertEqual(set(first["observations"].values()), {"passed"})
        self.assertEqual(set(first["scored"].values()), {"unverified"})

    def test_duplicate_archive_paths_or_junit_nodes_block_sealing(self):
        p = self.reserve("learning")
        self.collect(p, self.entries(p, "learning"), duplicate=PG + "pytest.xml")
        with self.assertRaisesRegex(ValueError, "Duplicate archive"):
            self.cli("seal", "learning")
        key = next(c["selector"] for c in self.cases if c["id"] == "E2E-29")
        self.collect(p, self.entries(p, "learning", outcomes={key: "duplicate"}))
        with self.assertRaisesRegex(ValueError, "Repeated JUnit"):
            self.cli("seal", "learning")
        self.assertFalse((self.records / "learning.first.json").exists())

    def test_duplicate_json_outcomes_cannot_overwrite_a_failed_first_attempt(self):
        p = self.reserve("extra")
        files = self.entries(p, "extra")
        name = "pr12a-workspace/result.json"
        files[name] = encode(files[name]).replace(b'"logout_all": true', b'"logout_all": false, "logout_all": true')
        self.assertEqual(files[name].count(b'"logout_all"'), 2)
        self.collect(p, files)
        with self.assertRaisesRegex(ValueError, "Duplicate JSON"):
            self.cli("seal", "extra")

    def test_mixed_manifest_or_database_run_or_unsuccessful_teardown(self):
        p = self.reserve("recovery")
        mixed = self.entries(p, "recovery")
        mixed["SOURCE.json"] = encode({**read(p.manifest), "base_sha": "a" * 40})
        self.collect(p, mixed)
        with self.assertRaisesRegex(ValueError, "Wrong returned source"):
            self.cli("seal", "recovery")
        for changes in (dict(cluster_identity={"data_directory": "/another-job/data"}), dict(stop_exit=1),
                        dict(test_exit=1), dict(synthetic_only=False), dict(real_provider_calls=1)):
            files = self.entries(p, "recovery")
            files[PG + "results.json"].update(changes)
            self.collect(p, files)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.cli("seal", "recovery")

    def test_broker_ticks_preserve_order_against_python_ledger_times(self):
        instant = self.ledger.instant
        self.assertEqual(instant("2026-01-01T04:02:00+01:00"), instant(stamp(2)))
        self.assertEqual(instant("2026-01-01T03:02:00.123Z"), instant("2026-01-01T03:02:00.1230000+00:00"))
        self.assertLess(instant("2026-01-01T03:02:00.123456+00:00"), instant("2026-01-01T03:02:00.1234561Z"))
        for invalid in ("2026-01-01T03:02:00", "2026-01-01T03:02:00.12345678Z"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                instant(invalid)
        p = self.reserve("int6")
        self.collect(p, self.entries(p, "int6"))
        guest = p.folder / (p.job + ".result.json")
        copy = p.folder / (p.job + "-copy.result.json")
        write(guest, {**read(guest), "EndedUtc": "2026-01-01T03:04:00.1234562Z"})
        write(copy, {**read(copy), "BeganUtc": "2026-01-01T03:04:00.1234561Z"})
        with self.assertRaisesRegex(ValueError, "out-of-order"):
            self.cli("seal", "int6")
        write(copy, {**read(copy), "BeganUtc": "2026-01-01T03:04:00.1234563Z"})
        self.seal("int6")

    def test_stale_or_out_of_order_receipts_and_mixed_machine(self):
        p = self.reserve("int6")
        self.collect(p, self.entries(p, "int6"))
        paths = list(p.folder.glob("*.result.json"))
        self.assertEqual(len(paths), 2)
        for path in paths:
            original = read(path)
            for changes in (dict(BeganUtc=stamp(0)), dict(EndedUtc=stamp(10)),
                            dict(BrokerError="synthetic failure"), dict(Id="foreign"),
                            dict(Result={**original["Result"], "VmxPath": "other.vmx"})):
                write(path, {**original, **changes})
                with self.subTest(path=path, changes=changes), self.assertRaises(ValueError):
                    self.cli("seal", "int6")
                write(path, original)
        copy = p.folder / (p.job + "-copy.result.json")
        write(copy, {**read(copy), "BeganUtc": stamp(3)})
        with self.assertRaisesRegex(ValueError, "out-of-order"):
            self.cli("seal", "int6")

    def test_int_milestone_or_run_from_other_task_rejected(self):
        p = self.reserve("int4")
        for key, changes in (("acceptance.json", dict(milestone=2)), ("results.json", dict(run="other")),
                             ("results.json", dict(synthetic=False))):
            files = self.entries(p, "int4")
            files[key].update(changes)
            self.collect(p, files)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.cli("seal", "int4")

    def test_stable_browser_version_source_channels_and_executable_must_match(self):
        p = self.reserve("stable")
        for changes in (dict(version=EDGE), dict(channel="edge"), dict(commit="c" * 40),
                        dict(executableSha256="b" * 64), dict(synthetic=False)):
            files = self.entries(p, "stable")
            files["tbd03/chrome/result.json"].update(changes)
            self.collect(p, files)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.cli("seal", "stable")

    def test_missing_or_truncated_screenshots_including_repeats(self):
        p = self.reserve("stable")
        for name in ("password_reset", "shared_exit"):
            key = "tbd03/chrome/" + name + "/final.png"
            files = self.entries(p, "stable")
            files[key] = PNG[:8]
            self.collect(p, files)
            with self.subTest(truncated=name), self.assertRaisesRegex(ValueError, "Invalid screenshot"):
                self.cli("seal", "stable")
            del files[key]
            self.collect(p, files)
            with self.subTest(missing=name), self.assertRaises(KeyError):
                self.cli("seal", "stable")

    def test_native_client_contract_and_microphone_restrictions(self):
        p = self.reserve("identity_media")
        for path, changes in (("cache/formal-browser.json", dict(public_contract="0.0.0")),
                              ("capture/capture-browser.json", dict(realMicrophone=True)),
                              ("capture/capture-browser.json", dict(paidApi=True))):
            files = self.entries(p, "identity_media")
            files[path].update(changes)
            self.collect(p, files)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.cli("seal", "identity_media")

    def test_missing_collection_and_rewritten_guest_digest(self):
        p = self.reserve("learning")
        self.collect(p, self.entries(p, "learning"))
        (p.folder / "guest.stdout.log").write_bytes(b"evidence=wrong\n")
        with self.assertRaisesRegex(ValueError, "Guest hash"):
            self.cli("seal", "learning")
        self.collect(p, self.entries(p, "learning"))
        (p.folder / "verification.json").unlink()
        with self.assertRaises(FileNotFoundError):
            self.cli("seal", "learning")

    def test_recheck_archive_and_logs_before_rescoring(self):
        p = self.reserve("extra")
        self.collect(p, self.entries(p, "extra"))
        self.seal("extra")
        for name in ("guest.stderr.log", "guest.stdout.log", "evidence.zip", "verification.json"):
            target = p.folder / name
            before = target.read_bytes()
            target.write_bytes(before + b"\n")
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.cli("score")
            target.write_bytes(before)
        self.assertEqual(self.cli("score")[1]["passed"], 11)


if __name__ == "__main__":
    unittest.main(verbosity=2)
