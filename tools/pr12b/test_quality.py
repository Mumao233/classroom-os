"""Synthetic audit shapes. Never send to any service or export as evidence."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from asr_metrics import align, mask, tokens, nearest
import quality as q

BASE = datetime(2001, 1, 1, tzinfo=timezone.utc)
NOW = BASE + timedelta(days=2)


def h(value):
    return sha256(("in-memory-unit-test-" + str(value)).encode()).hexdigest()


def ts(seconds):
    return (BASE + timedelta(seconds=seconds)).isoformat()


def fixture():
    stream = dict(region="cn-beijing", model=q.TARGET, protocol=h("proto"), parameters=h("params"),
                  workspace=h("workspace"), price=h("price"), tariff_at=ts(-20), meter="tokens")
    file = dict(stream, model="qwen-audio-3.1-asr-flash-filetrans", parameters=h("file-params"), meter="duration_ms")
    plan = dict(sha=h("candidate")[:40], kind="synthetic", profile=q.PROFILE, stream=stream, filetrans=file,
                glossary=h("glossary"), stable_majors={k: [100, 101] for k in q.PRIMARY}, clips=[])
    auth = dict(scope="PR-12b", plan=h("plan"), kind="synthetic", granted=ts(-10), expires=ts(86400),
                proofs={}, max_requests=93, max_samples=500_000_000, budget_micro=1000)
    data = dict(seal=h("seal"), observed_end=ts(80000), clips=[], captures=[], devices=[], invoices=[],
                ledger_count=93, ledger_sha=h("ledger"), layouts={k: h(k) for k in q.LAYOUT},
                faults={k: h(k) for k in q.FAULTS}, accounts=2, reviews={k: h(k) for k in (
                    "source_alignment no_reference_leak file_demo live_stream core_networks quota_and_concurrency "
                    "performance semantic_check error_examples confirmed_bill privacy_review browser_version_review"
                ).split()})
    for platform in q.PRIMARY + q.OTHER:
        caps = (["classroom", "sync", "review"] if platform in q.PRIMARY else
                ["course", "notes"] if platform == "desktop_firefox" else
                ["permission_format"] if platform == "mac_safari" else ["reading", "management", "review", "foreground"])
        for major in plan["stable_majors"].get(platform, [99]):
            key = platform + str(major)
            data["devices"].append(dict(id=h(key), hardware=h(platform), os_build=h("os"), platform=platform,
                                  version=str(major) + ".1.2", physical=False, checked_at=ts(10),
                                  proof=h("proof" + key), checked=sorted(q.CHECKS), capabilities=caps))

    def observe(key, slot, start, seconds, pcm):
        samples = seconds * 16000
        usage = dict(input_tokens=23, output_tokens=7) if slot == "stream" else dict(duration_ms=seconds * 1000)
        call = dict(id=h(key), attempt=h("attempt" + key), reservation=h("reservation" + key),
                    permit=h("permit" + key), provider_request=h("provider" + key),
                    start=0, end=samples, submitted_at=ts(start), final=True, usage=usage.copy(),
                    gross_micro=1, exposure_micro=0, accounting_sha=h("ledger" + key))
        data["invoices"].append(dict(line=h("line" + key), requests=[call["id"]], slot=slot,
                 workspace=stream["workspace"], price=stream["price"], period="2001-01", usage=usage,
                 gross_micro=1, discount_micro=0, net_micro=1, verified=True))
        return dict(samples=samples, pcm=pcm, network="wifi", start=ts(start), stop=ts(start+seconds+1),
                    proof=h("proof" + key), terminal=True, requests=[call])

    for group, n in q.CATEGORIES.items():
        for _ in range(n):
            key = "C%02d" % (len(plan["clips"]) + 1)
            lang = "en" if group == "acoustic" else group.split("_")[0]
            reference = mask("Test 中文", lang, bytes.fromhex(h(key)))
            clip = dict(id=key, group=group, lang=lang, samples=960000, pcm=h("pcm" + key), source=h("source" + key),
                        human_reference=h("human" + key), reference=reference, terms=[[0, 1]],
                        speech_start=16000, sentence_ends=[160000, 320000])
            plan["clips"].append(clip)
            for mode in ("baseline", "hotwords", "filetrans"):
                live = mode != "filetrans"
                slot = "stream" if live else "filetrans"
                record = observe(mode + key, slot, 100 + 65 * len(data["clips"]), 60, clip["pcm"])
                data["clips"].append(dict(record, id=key, mode=mode, reference_sha=clip["human_reference"],
                       prediction=list(reference), glossary=plan["glossary"] if mode == "hotwords" else None,
                       first_ms=4500 if live else None, stable_ms=[10800, 21200] if live else None,
                       config_sha=plan[slot]["parameters"]))
    for i, seconds in enumerate((5400, 6100, 7200)):
        trial = observe("long" + str(i), "stream", 7000 + i * 8000, seconds, h("class" + str(i)))
        data["captures"].append(dict(trial, epoch=h("epoch" + str(i)), microphone=False,
                   device=data["devices"][2*i]["id"], owner=h("owner"), durable_samples=trial["samples"],
                   gaps=0, disconnects=0, recovered=0, peak_memory_bytes=1000, peak_buffer_bytes=32))
    return plan, auth, data


def evaluate(plan, auth, data):
    q.scope_check(plan, h("plan"), auth, BASE)
    return q.report(plan, auth, data, BASE, h("seal"), NOW)


class QualityTest(unittest.TestCase):
    def setUp(self):
        self.p, self.a, self.d = fixture()

    def score(self):
        return evaluate(self.p, self.a, self.d)

    def test_token_profile(self):
        self.assertEqual(tokens("Ｃｏｓｔ −3.5% 一项", "mixed"), ["cost", "-", "3", ".", "5", "%", "一", "项"])
        self.assertEqual(tokens("LET’S say 12/3.", "en"), ["let's", "say", "12", "/", "3"])
        self.assertEqual(tokens("中文ABC１２", "zh"), list("中文abc12"))
        self.assertNotEqual(mask("phrase", "en", b"x" * 32), mask("phrase", "en", b"y" * 32))
        self.assertEqual(nearest(list(range(1, 21))), {"p50_ms": 10, "p95_ms": 19})

    def test_alignment_and_repeated_term_occurrences(self):
        score = align("abab", "axb", [(0, 2), (2, 4)])
        self.assertEqual(score["errors"], 2)
        self.assertEqual(score["errors"], sum(score[k] for k in ("insertions", "deletions", "substitutions")))
        self.assertEqual(align("abab", "ab", [(0, 2), (2, 4)])["correct_terms"], 1)
        self.assertEqual(align("ab", "axb", [(0, 2)])["correct_terms"], 0)
        self.assertEqual(align("a", "", [])["deletions"], 1)

    def test_synthetic_never_becomes_acceptance_or_echoes_content(self):
        r = self.score()
        self.assertIn("synthetic_only", r["issues"])
        self.assertIn("three_long_captures_missing", r["issues"])
        self.assertEqual(r["scores"]["baseline"]["n"], 30)
        self.assertEqual(r["scores"]["baseline"]["first"]["p95_ms"], 3500)
        self.assertEqual(r["scores"]["hotwords"]["stable"]["p50_ms"], 800)
        self.assertIsNone(r["scores"]["filetrans"]["first"]["p95_ms"])
        self.assertEqual(r["billing"]["requests"], 93)
        self.assertFalse(r["release_authorized"] or r["quality_approved"])
        for secret in [self.p["clips"][0]["reference"][0], self.d["clips"][0]["requests"][0]["provider_request"]]:
            self.assertNotIn(secret, q.summary(r) + json.dumps(r))

    def test_missing_and_duplicate_clips(self):
        missing = self.d["clips"].pop()
        key = missing["requests"][0]["id"]
        with self.assertRaises(ValueError):
            self.score()  # An orphan invoice cannot silently disappear.
        self.d["invoices"] = [line for line in self.d["invoices"] if key not in line["requests"]]
        r = self.score()
        self.assertIn("missing_clip_or_condition", r["issues"])
        self.assertEqual(r["scores"]["filetrans"]["excluded"], ["C30"])
        self.assertIn("ledger_count_mismatch", r["issues"])
        self.assertIsNone(r["billing"]["reconciled_net_micro"])
        # The missing observation cannot conceal the 93rd ledger request.
        self.a["max_requests"] = 92
        self.assertIn("authorization_limit_exceeded", self.score()["issues"])
        self.d["clips"].append(deepcopy(self.d["clips"][0]))
        with self.assertRaises(ValueError):
            self.score()

    def test_alignment_inputs_must_match_the_frozen_case(self):
        for key, value in (("pcm", h("wrong")), ("reference_sha", h("wrong")), ("glossary", h("wrong")),
                           ("config_sha", h("wrong")), ("first_ms", 200), ("stable_ms", [20000]),
                           ("prediction", ["raw private content"]), ("samples", True)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                row = deepcopy(self.d)
                row["clips"][0][key] = value
                evaluate(self.p, self.a, row)

    def test_no_duplicate_source_pcm_or_overlapping_terms(self):
        self.p["clips"][0]["pcm"] = self.p["clips"][1]["pcm"]
        with self.assertRaises(ValueError):
            q.plan_check(self.p)
        self.p["clips"][0]["pcm"] = h("changed")
        self.p["clips"][0]["terms"] = [[0, 2], [1, 2]]
        with self.assertRaises(ValueError):
            q.plan_check(self.p)

    def test_reject_foreign_scope_unsealed_and_expired(self):
        for key, val in (("scope", "PR-06a"), ("plan", h("other")), ("expires", ts(1)), ("granted", ts(11))):
            with self.subTest(key=key), self.assertRaises(ValueError):
                evaluate(self.p, {**self.a, key: val}, self.d)
        with self.assertRaises(ValueError):
            evaluate(self.p, self.a, dict(self.d, seal=h("other")))

    def test_unknown_is_not_a_free_call(self):
        call = self.d["clips"][0]["requests"][0]
        call.update(final=False, usage=None, gross_micro=None, provider_request=None, exposure_micro=123)
        result = self.score()
        self.assertIn("unsettled_provider_usage", result["issues"])
        self.assertIsNone(result["billing"]["reconciled_net_micro"])
        self.assertEqual(result["billing"]["unresolved_micro"], 123)
        call["exposure_micro"] = 0
        with self.assertRaises(ValueError):
            self.score()

    def test_invoice_discrepancy_and_duplicate_billing(self):
        self.d["invoices"][0]["usage"]["input_tokens"] += 1
        self.assertIn("invoice_difference", self.score()["issues"])
        self.d["invoices"][0]["requests"].append(self.d["invoices"][1]["requests"][0])
        with self.assertRaises(ValueError):
            self.score()

    def test_invoice_overrun_does_not_consume_another_requests_unknown_exposure(self):
        self.a["budget_micro"] = 105
        self.d["invoices"][0].update(gross_micro=11, net_micro=11)
        self.d["invoices"].pop(1)
        self.d["clips"][1]["requests"][0].update(final=False, usage=None, gross_micro=None,
                                                exposure_micro=11, provider_request=None)
        r = self.score()
        self.assertEqual(r["billing"]["known_gross_micro"], 92)
        self.assertEqual(r["billing"]["observed_gross_micro"], 102)
        self.assertEqual(r["billing"]["unresolved_micro"], 11)
        self.assertEqual(r["billing"]["reported_risk_micro"], 113)
        self.assertIn("authorization_limit_exceeded", r["issues"])
        self.assertIn("missing_statement", r["issues"])
        self.assertIsNone(r["billing"]["reconciled_net_micro"])

    def test_same_request_exposure_and_invoice_are_not_counted_twice(self):
        self.a["budget_micro"] = 105
        self.d["clips"][0]["requests"][0].update(final=False, usage=None, gross_micro=None, exposure_micro=13)
        self.d["invoices"][0].update(gross_micro=9, net_micro=9)
        r = self.score()
        self.assertEqual(r["billing"]["reported_risk_micro"], 105)
        self.assertNotIn("authorization_limit_exceeded", r["issues"])
        self.assertIn("unsettled_provider_usage", r["issues"])
        self.d["invoices"][0].update(gross_micro=15, net_micro=15)
        r = self.score()
        self.assertEqual(r["billing"]["reported_risk_micro"], 107)
        self.assertIn("authorization_limit_exceeded", r["issues"])

    def test_opposite_discrepancies_do_not_cancel_between_invoice_lines(self):
        self.a["budget_micro"] = 105
        self.d["invoices"][0].update(gross_micro=11, net_micro=11)
        self.d["clips"][1]["requests"][0]["gross_micro"] = 11
        r = self.score()
        self.assertEqual(r["billing"]["known_gross_micro"], 103)
        self.assertEqual(r["billing"]["observed_gross_micro"], 103)
        self.assertEqual(r["billing"]["reported_risk_micro"], 113)
        self.assertIn("invoice_difference", r["issues"])
        self.assertIn("authorization_limit_exceeded", r["issues"])

    def test_aggregate_invoice_and_missing_statement(self):
        line = self.d["invoices"][0]
        other = self.d["invoices"].pop(1)
        line["requests"].extend(other["requests"])
        for k in line["usage"]:
            line["usage"][k] += other["usage"][k]
        line.update(gross_micro=2, discount_micro=1, net_micro=1)
        result = self.score()["billing"]
        self.assertEqual(result["reconciled_net_micro"], 92)
        self.assertEqual(result["known_gross_micro"], 93)
        self.assertEqual(result["reported_risk_micro"], 93)
        self.assertEqual(result["observed_discount_micro"], 1)
        self.d["invoices"].pop()
        result = self.score()["billing"]
        self.assertIn("missing_statement", result["issues"])
        self.assertIsNone(result["reconciled_net_micro"])

    def test_invalid_provenance_or_duplicate_json_key(self):
        self.p["stream"] = None
        with self.assertRaises(ValueError):
            q.plan_check(self.p)
        with self.assertRaises(ValueError):
            json.loads('{"x":1,"x":2}', object_pairs_hook=q.unique)

    def test_ignored_terminal_or_delivery_never_improves_completeness(self):
        self.d["clips"][0]["terminal"] = False
        self.d["clips"][3]["requests"][0]["end"] -= 1
        r = self.score()
        self.assertEqual(r["scores"]["baseline"]["excluded"], ["C01", "C02"])
        self.assertIn("missing_final_text", r["issues"])
        self.assertIn("incomplete_delivery", r["issues"])
        self.assertEqual(r["billing"]["requests"], 93)

    def test_time_and_identity_overlap(self):
        row = self.d["captures"][1]
        row.update(start=ts(12300), stop=ts(18500))
        row["requests"][0]["submitted_at"] = row["start"]
        with self.assertRaises(ValueError):
            self.score()
        row.update(start=ts(15000), stop=ts(21101))
        row["requests"][0]["submitted_at"] = row["start"]
        row["epoch"] = self.d["captures"][0]["epoch"]
        with self.assertRaises(ValueError):
            self.score()

    def test_duplicate_provider_request_and_incomplete_source(self):
        one, two = [x["requests"][0] for x in self.d["clips"][:2]]
        one["end"] -= 1
        self.assertIn("incomplete_delivery", self.score()["issues"])
        two["provider_request"] = one["provider_request"]
        with self.assertRaises(ValueError):
            self.score()

    def test_accelerated_capture_or_fake_device(self):
        self.d["captures"][0]["stop"] = ts(7002)
        with self.assertRaises(ValueError):
            self.score()
        self.d["captures"][0]["stop"] = ts(12401)
        self.d["devices"][0]["physical"] = True
        with self.assertRaises(ValueError):
            self.score()

    def use_physical_fixture(self):
        # Exercise the real-input branch with in-memory test doubles only.
        self.p["kind"] = self.a["kind"] = "real"
        self.a["proofs"] = {key: h(key) for key in q.REQUIRED_PROOFS | {"filetrans"}}
        for device in self.d["devices"]:
            device["physical"] = True
        for capture in self.d["captures"]:
            capture["microphone"] = True

    def test_only_known_zero_gaps_count_toward_three_long_captures(self):
        self.use_physical_fixture()
        baseline = self.score()
        self.assertEqual(baseline["issues"], [])
        self.assertEqual(baseline["compatibility"]["pending"], [])
        self.assertTrue(all(item["complete"] for item in baseline["captures"]))
        self.assertIn("| 0 | True |", q.summary(baseline))

        row = self.d["captures"][0]
        for gaps in (None, 1, row["samples"]):
            with self.subTest(gaps=gaps):
                row["gaps"] = gaps
                result = self.score()
                expected = {"long_capture_needs_review", "three_long_captures_missing"}
                if gaps is None:
                    expected.add("unknown_gap_samples")
                self.assertEqual(set(result["issues"]), expected)
                self.assertEqual([item["complete"] for item in result["captures"]], [False, True, True])
                self.assertEqual(result["captures"][0]["gap_samples"], gaps)
                label = "未知，待核" if gaps is None else str(gaps)
                self.assertIn(f"| {label} | False |", q.summary(result))
                self.assertEqual(result["billing"], baseline["billing"])

    def test_gaps_must_be_explicit_null_or_bounded_integer(self):
        row = self.d["captures"][0]
        for gaps in (-1, row["samples"] + 1, False, True, "0", 0.0, [], {}):
            with self.subTest(gaps=gaps), self.assertRaises(ValueError):
                row["gaps"] = gaps
                self.score()
        del row["gaps"]
        with self.assertRaises(ValueError):
            self.score()

    def test_missing_stable_version_and_authorization_limits(self):
        self.use_physical_fixture()
        self.d["devices"].pop(1)
        self.a["max_requests"] -= 1
        result = self.score()
        self.assertEqual(result["compatibility"]["pending"], [
            dict(platform="windows_chrome", version="101", missing=["physical_test"])])
        self.assertIn("authorization_limit_exceeded", result["issues"])

    def test_partial_compatibility_is_visible_but_does_not_block_a_valid_capture(self):
        self.use_physical_fixture()
        self.d["devices"] = self.d["devices"][:1]
        device = self.d["devices"][0]
        for row in self.d["captures"]:
            row["device"] = device["id"]
        device["capabilities"].remove("review")
        device["checked"].remove("themes")
        result = self.score()
        self.assertEqual(result["issues"], [])
        self.assertEqual(result["compatibility"]["status"], "待小组实测")
        self.assertEqual(len(result["compatibility"]["pending"]), 11)
        self.assertIn("windows_chrome 100.1.2（待小组实测） · review、themes", q.summary(result))
        self.assertIn("ios_safari", q.summary(result))
        self.assertFalse(result["release_authorized"] or result["quality_approved"])
        self.d["layouts"].pop("screen_reader")
        self.d["reviews"].pop("privacy_review")
        self.d["faults"].pop("cross_user")
        self.assertEqual(set(self.score()["issues"]), {"layouts_incomplete", "reviews_incomplete", "faults_incomplete"})

    def test_capture_security_and_durability_still_require_direct_evidence(self):
        self.use_physical_fixture()
        device = self.d["devices"][0]
        for key in ("https", "permission", "codec", "upload_playback"):
            with self.subTest(missing=key):
                device["checked"].remove(key)
                self.assertIn("three_long_captures_missing", self.score()["issues"])
                device["checked"].append(key)
        device["physical"] = False
        self.assertIn("three_long_captures_missing", self.score()["issues"])
        del self.d["devices"][0]
        with self.assertRaises(ValueError):
            self.score()

    def test_thresholds_are_post_baseline_and_bound(self):
        self.d["clips"][0]["prediction"].pop()
        result = self.score()
        limit = dict(WER_max_ppm=0, CER_max_ppm=0, MER_max_ppm=0, terms_min_ppm=1_000_000)
        rubric = dict(report=h("report"), signed_at=ts(91000), signed_thresholds_sha=h("sign"),
                      tbd09_sha=h("09"), tbd11_sha=h("11"), limits=dict.fromkeys(result["scores"], limit))
        self.assertEqual(q.thresholds(result, rubric, h("report"), BASE, NOW), ["baseline_WER"])
        with self.assertRaises(ValueError):
            q.thresholds(result, rubric, h("other-report"), BASE, NOW)
        with self.assertRaises(ValueError):
            q.thresholds(result, rubric, h("report"), NOW, NOW)

    def test_staged_files_reject_drift_rewrites_and_synthetic_acceptance(self):
        work = q.ROOT / "work"
        work.mkdir(exist_ok=True)
        campaign = "q-0000000000000000"
        with TemporaryDirectory(dir=work, prefix="pr12b-quality-") as folder, patch.object(
                q, "ROOT", Path(folder).resolve()), patch.object(q, "datetime", wraps=datetime) as clock:
            source = q.ROOT / "work/pr12b/quality-input" / campaign
            source.mkdir(parents=True)
            out = q.ROOT / "outputs/pr12b/quality" / campaign

            def run(operation, at):
                clock.now.return_value = at
                command = ["quality.py", operation, campaign, "--candidate", self.p["sha"]]
                with patch.object(sys, "argv", command):
                    return q.main()

            q.write(source / "plan.json", self.p)
            self.a["plan"] = q.load(source / "plan.json")[1]
            q.write(source / "approval.json", self.a)
            self.assertEqual(run("seal", BASE), 0)
            with self.assertRaises(FileExistsError):
                run("seal", BASE)
            self.d["seal"] = q.load(out / "seal.json")[1]
            self.d["captures"][0]["gaps"] = None
            q.write(source / "observations.json", self.d)
            self.assertEqual(run("score", NOW), 2)
            with self.assertRaises(FileExistsError):
                run("score", NOW)
            report, report_sha = q.load(out / "report.json")
            self.assertIsNone(report["captures"][0]["gap_samples"])
            self.assertFalse((out / "threshold-review.json").exists())
            limit = dict(WER_max_ppm=0, CER_max_ppm=0, MER_max_ppm=0, terms_min_ppm=1_000_000)
            q.write(source / "rubric.json", dict(report=report_sha, signed_at=NOW.isoformat(),
                    signed_thresholds_sha=h("sign"), tbd09_sha=h("09"), tbd11_sha=h("11"),
                    limits=dict.fromkeys(report["scores"], limit)))
            self.assertEqual(run("review", NOW), 2)
            final = q.load(out / "threshold-review.json")[0]
            self.assertFalse(final["quality_approved"] or final["release_authorized"])
            self.assertIn("synthetic_only", final["issues"])
            self.assertEqual(final["compatibility"], report["compatibility"])
            self.assertEqual(len(final["compatibility"]["pending"]), 11)
            self.assertIn("unknown_gap_samples", final["issues"])
            with (source / "approval.json").open("a", encoding="utf8") as stream:
                stream.write(" ")
            with self.assertRaises(ValueError):
                run("review", NOW)


if __name__ == "__main__":
    unittest.main()
