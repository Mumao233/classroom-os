"""Run in the INT-3 guest before the live synthetic drill, no network or repository writes."""
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from packet import (COMPOSITION, FLAGS, GATES, audit, check_browser, check_composition, check_stages, digest, instant,
                    metrics, parse, receipts, rendered, validate, write_new)

HASH = "a" * 64


def receipt():
    inventory = dict.fromkeys(("schema", "http", "events", "postgres", "minimum_client_build", "product",
                               "frontend_package", "backend_package", "review_output"), "fixture")
    price = dict.fromkeys(("provider", "model", "region", "revision", "rates"), "synthetic")
    inventory.update(synthetic_prices=dict.fromkeys(("qa", "review", "asr", "filetrans"), price),
                     dependencies=dict.fromkeys(("fastapi", "psycopg", "sqlalchemy", "alembic"), "test"),
                     task_schemas=dict.fromkeys(("qa", "review", "batch", "asr", "filetrans"), "test"),
                     dist={"index.html": HASH, "assets/app.js": HASH}, source_files={"fixture": HASH},
                     prompt_sha256=dict.fromkeys(("qa", "cards", "summary"), HASH),
                     consent_sha256=dict.fromkeys(("microphone", "recovery", "asr"), HASH))
    return dict(job="job", source="fixture", package="PR-12c", synthetic=True, release_authorized=False,
                passed=True, open_invite_blocked=True, scope="same-build", checked_after_restart=True,
                incompatible_build_rejected=True,
                rejection="BUDGET_BLOCKED", deleted_note_status=404, revision=2,
                switches=dict.fromkeys(FLAGS, False), inventory=inventory)


class Checks(unittest.TestCase):
    def test_artifacts_reject_duplicate_keys_and_overwrite(self):
        for content in ('{"passed":false,"passed":true}', '{"amount":NaN}'):
            with self.assertRaises(ValueError):
                parse(content)
        with TemporaryDirectory() as d:
            path = Path(d) / "example.json"
            write_new(path, {})
            with self.assertRaises(FileExistsError):
                write_new(path, {"replaced": True})

    def test_identity_and_pause(self):
        row = receipt()
        self.assertEqual(row["inventory"], validate(row, "job", "fixture"))
        for key, value in (("job", "other"), ("source", "other"), ("release_authorized", True),
                           ("passed", False), ("open_invite_blocked", False),
                           ("synthetic", 1), ("rejection", "PLAN_EXPIRED"), ("deleted_note_status", 200),
                           ("incompatible_build_rejected", False), ("checked_after_restart", False),
                           ("scope", "other"), ("switches", {}), ("switches", {**row["switches"], "billing": 0})):
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate({**row, key: value}, "job", "fixture")
        for field in ("dist", "consent_sha256", "task_schemas", "synthetic_prices", "prompt_sha256"):
            broken = deepcopy(row)
            broken["inventory"][field].clear()
            with self.assertRaises(ValueError):
                validate(broken, "job", "fixture")

    def test_restart_must_follow_switch_pause_and_stop_cleanly(self):
        rows = [dict(step=x, exit_code=0) for x in (
            "production-typecheck production-build verify-build postgres-start migrate-and-seed "
            "media-private-bucket ledger-private-bucket authenticated-wss restart-session-course "
            "chromium-login-refresh composition-pytest pr12c-policy provided-acceptance worker-stop "
            "http-stop https-ready worker-ready stack-ready pr12c-after-restart worker-stop http-stop postgres-stop"
        ).split()]
        check_stages(rows)
        for broken in (rows[:-1], rows[:13] + rows[14:], rows[:18] + rows[19:],
                       [*rows, dict(step="http-request-error")], [*rows, dict(step="worker-configuration")],
                       [*rows, dict(step="extra", exit_code=False)], [*rows, dict(step="extra", exit_code=1)]):
            with self.assertRaises(ValueError):
                check_stages(broken)

    def test_logout_must_drain_active_events_and_verify_the_revoked_session(self):
        logout = dict(active=True, drained=True, status=200, session=401)
        row = dict(passed=True, stage="logout", chromium="156.0.8078.4", node="24.0.0", logout=logout)
        check_browser(row)
        for key, value in (("active", False), ("drained", False), ("drained", 1), ("status", 403), ("session", 200)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                check_browser({**row, "logout": {**logout, key: value}})

    def test_composition_requires_the_baseline_even_with_extra_tests(self):
        items = [dict(name=key, outcome="passed", phase="call") for key in COMPOSITION.elements()]
        self.assertEqual(len(items), 22)
        self.assertIn("test_guest_rejections_retain_the_original_error_without_private_detail", COMPOSITION)
        extra = dict(name="test_additional_case", outcome="passed", phase="call")
        row = dict(exit_code=0, collected=23, counts={"passed": 23}, tests=[*items, extra])
        self.assertEqual(check_composition(row), 23)
        for index, case in enumerate(items):
            with self.subTest(missing=case["name"]), self.assertRaises(ValueError):
                check_composition({**row, "tests": [*items[:index], extra, *items[index + 1:], extra]})

    def test_windows_receipts_preserve_the_last_tick(self):
        self.assertEqual(instant("2026-01-01T03:04:00.123Z"), instant("2026-01-01T04:04:00.1230000+01:00"))
        self.assertLess(instant("2026-01-01T03:04:00.1234561Z"), instant("2026-01-01T03:04:00.1234562Z"))
        for bad in ("2026-01-01T03:04:00", "2026-01-01T03:04:00.12345678Z", "9999-01-01T00:00:00Z"):
            with self.assertRaises(ValueError):
                instant(bad)

    def test_transport_success_is_insufficient(self):
        with TemporaryDirectory() as d:
            path = Path(d)
            run = dict(Action="Run", TransportSucceeded=True, GuestExitCode=0, VmxPath="test", Succeeded=True)
            copy = dict(Action="CopyFromGuest", ExitCode=0, VmxPath="test", Succeeded=True,
                        HostPath=str(path / "x-copy/evidence.zip"))
            now = "2026-01-01T03:04:00.1234562Z"
            for key, result in (("x", run), ("x-copy", copy)):
                write_new(path / (key + ".result.json"), dict(Id=key, BrokerError=None, BeganUtc=now,
                                                              EndedUtc=now, Result=result))
            (path / "guest.stderr.log").touch()
            archive = path / "evidence.zip"
            archive.write_bytes(b"fixture")
            (path / "guest.stdout.log").write_text("INT3-SHA256=" + digest(archive), encoding="utf8")
            receipts(path, "x")
            copy_path = path / "x-copy.result.json"
            original = copy_path.read_bytes()
            for bad in (dict(BeganUtc="2026-01-01T03:04:00.1234561Z"),
                        dict(Result={**copy, "HostPath": str(path / "x-copy/other.zip")})):
                record = {**parse(original), **bad}
                copy_path.write_bytes(rendered(record))
                with self.assertRaises(ValueError):
                    receipts(path, "x")
            copy_path.write_bytes(original)
            with (path / "guest.stdout.log").open("a", encoding="utf8") as log:
                log.write("\nINT3-SHA256=" + HASH)
            with self.assertRaises(ValueError):
                receipts(path, "x")
            (path / "guest.stdout.log").write_text("INT3-SHA256=" + digest(archive), encoding="utf8")
            target = path / "x.result.json"
            text = target.read_text(encoding="utf8")
            target.write_text(text.replace('"GuestExitCode": 0', '"GuestExitCode": 1'), encoding="utf8")
            with self.assertRaises(ValueError):
                receipts(path, "x")
            target.write_text(text, encoding="utf8")
            archive.write_bytes(b"other")
            with self.assertRaises(ValueError):
                receipts(path, "x")

    def test_first_run_and_no_critical_waivers(self):
        first = dict(frozen=40, first_pass=38, unverified=0)
        metrics("pr12a", first)
        for bad in (dict(frozen=39), dict(first_pass=37), dict(unverified=1), dict(first_pass=True)):
            with self.assertRaises(ValueError):
                metrics("pr12a", {**first, **bad})
        issues = dict(P0=0, P1=0, leaks=0, auth_bypasses=0, lost_saves=0, uncontrolled_charges=0)
        metrics("zero-critical", issues)
        for key in issues:
            with self.assertRaises(ValueError):
                metrics("zero-critical", {**issues, key: 1})

    def test_device_matrix_can_follow_release_but_capture_and_cost_cannot(self):
        row = dict(accounts=2, reference_clips=30, capture_seconds=[5400, 5500, 7200],
                   authorized_microphone=True, capture_on_physical_device=True, compatibility="待小组实测",
                   real_invoice=True, quality_review=True)
        metrics("pr12b", row)
        metrics("pr12b", {**row, "compatibility": "已附实测记录"})
        for change in (dict(real_devices=True), dict(capture_on_physical_device=1),
                       dict(capture_on_physical_device=False), dict(compatibility=True),
                       dict(authorized_microphone=False), dict(real_invoice=False), dict(quality_review=False),
                       dict(capture_seconds=[5400, 5399, 7200]), dict(reference_clips=29)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                metrics("pr12b", {**row, **change})
        del row["capture_on_physical_device"]
        with self.assertRaises(ValueError):
            metrics("pr12b", row)

    def test_follow_up_metrics(self):
        actual = dict(accounts=2, reference_clips=30, capture_seconds=[5400, 5500, 7200], authorized_microphone=True,
                      real_devices=True, real_invoice=True, quality_review=True)
        metrics("pr12b", actual)
        for wrong in (dict(reference_clips=29), dict(capture_seconds=[5400, 7200]), dict(real_devices=False),
                      dict(capture_seconds=[5399, 6200, 7200]), dict(real_invoice=False), dict(authorized_microphone=1)):
            with self.assertRaises(ValueError):
                metrics("pr12b", {**actual, **wrong})
        research = dict(two_classes_and_review=10, unaided=8, opportunities=7, voluntary_returns=6)
        metrics("ten-users", research)
        for wrong in (dict(unaided=7), dict(opportunities=5), dict(two_classes_and_review=9), dict(voluntary_returns=5)):
            with self.assertRaises(ValueError):
                metrics("ten-users", {**research, **wrong})

    def test_higher_gates_require_all_earlier_records_bound_to_packet(self):
        with TemporaryDirectory() as d:
            root = Path(d).resolve()
            all_required = {k for gate in GATES for k in gate}
            self.assertEqual(set(audit(root, 3, HASH)), all_required)
            for key in GATES[0]:
                note = root / (key + ".md")
                note.write_text("Synthetic test only", encoding="utf8")
                write_new(root / (key + ".json"), dict(topic=key, packet_sha256=HASH, note_sha256=digest(note),
                    reviewer="fixture", reviewed_at=datetime.now(timezone.utc).isoformat(), result="accepted", metrics={}))
            self.assertFalse(audit(root, 0, HASH))
            self.assertEqual(set(audit(root, 1, HASH)), set(GATES[1]))
            with self.assertRaises(ValueError):
                audit(root, 0, "b" * 64)
            (root / "review-0.md").write_text("changed", encoding="utf8")
            with self.assertRaises(ValueError):
                audit(root, 0, HASH)


if __name__ == "__main__":
    unittest.main()
