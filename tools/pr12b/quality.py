"""PR-12b evidence verifier. Offline accounting and scoring only. No provider, microphone or network code."""
import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import sys

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parents[1]
sys.path.insert(0, str(TOOLS))
from asr_metrics import (CATEGORIES, LANGUAGES, PROFILE, align, fields, fingerprint, integer, latency,
                         require, sequence, summarize, validate_clip)

PRIMARY = ("windows_chrome", "windows_edge", "mac_chrome")
OTHER = ("mac_safari", "desktop_firefox", "ipados_safari", "ios_safari", "android_chrome")
CHECKS = {"https", "permission", "codec", "upload_playback", "indexeddb", "themes", "accessibility"}
LAYOUT = {"desktop_1920", "desktop_1366", "tablet_portrait", "tablet_landscape", "phone_360_430",
          "reflow_320", "zoom_200", "contrast", "reduced_motion", "keyboard", "screen_reader", "safe_area"}
FAULTS = {"client_offline", "provider_disconnect", "server_restart", "duplicate_frame",
          "timeout", "refresh", "cross_user", "audio_expiry"}
SHANGHAI = timezone(timedelta(hours=8))
REQUIRED_PROOFS = {"owner", "materials", "physical_devices", "microphone", "paid_calls", "budget", "privacy"}
TARGET = "qwen-audio-3.1-asr-flash-streaming"


def index(rows, name):
    require(type(rows) is list)
    result = {row[name]: row for row in rows}
    require(len(result) == len(rows))
    return result


def stamp(value):
    require(type(value) is str and "T" in value)
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(dt.tzinfo is not None)
    return dt


def unique(pairs):
    require(len(pairs) == len(dict(pairs)))
    return dict(pairs)


def load(path):
    require(path.resolve(strict=True) == path and path.is_file() and path.stat().st_size <= 40_000_000)
    raw = path.read_bytes()
    return json.loads(raw, object_pairs_hook=unique, parse_constant=lambda _: require(False)), sha256(raw).hexdigest()


def write(path, value):
    require(path.resolve() == path)
    with path.open("x", encoding="utf8", newline="\n") as stream:
        if isinstance(value, str):
            stream.write(value)
        else:
            json.dump(value, stream, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2)
            stream.write("\n")


def plan_check(plan):
    fields(plan, "sha kind profile stream filetrans glossary stable_majors clips")
    require(re.fullmatch("[a-f0-9]{40}", plan["sha"]) and plan["kind"] in ("synthetic", "real")
            and plan["profile"] == PROFILE and type(plan["stream"]) is dict)
    modes = {"baseline"}
    if plan["glossary"] is not None:
        fingerprint(plan["glossary"])
        modes.add("hotwords")
    if plan["filetrans"] is not None:
        modes.add("filetrans")
    for slot in ("stream", "filetrans"):
        config = plan[slot]
        if config is None:
            continue
        fields(config, "model region protocol parameters price tariff_at workspace meter")
        require(config["region"] == "cn-beijing" and config["meter"] in ("tokens", "duration_ms"))
        require(config["model"] == (TARGET if slot == "stream" else "qwen-audio-3.1-asr-flash-filetrans"))
        if slot == "stream":
            require(config["meter"] == "tokens")
        stamp(config["tariff_at"])
        for name in ("protocol", "parameters", "price", "workspace"):
            fingerprint(config[name])
    require(set(plan["stable_majors"]) == set(PRIMARY))
    for versions in plan["stable_majors"].values():
        require(type(versions) is list and len(versions) == 2
                and integer(versions[0], 1) < integer(versions[1], 1))
    clips = index(plan["clips"], "id")
    require(Counter(row["group"] for row in clips.values()) == CATEGORIES)
    require(len(index(plan["clips"], "pcm")) == 30)
    for clip in clips.values():
        validate_clip(clip)
    require(sum(len(c["terms"]) for c in clips.values()) > 0)
    return modes, clips


def scope_check(plan, digest, approval, sealed_at):
    fields(approval, "scope plan kind granted expires proofs max_requests max_samples budget_micro")
    require(approval["scope"] == "PR-12b" and approval["plan"] == digest and approval["kind"] == plan["kind"])
    require(stamp(approval["granted"]) <= sealed_at < stamp(approval["expires"]))
    for config in (plan["stream"], plan["filetrans"]):
        if config:
            require(stamp(config["tariff_at"]) <= sealed_at)
    needed = REQUIRED_PROOFS | ({"filetrans"} if plan["filetrans"] else set())
    require(type(approval["proofs"]) is dict
            and set(approval["proofs"]) == (needed if plan["kind"] == "real" else set()))
    for reference in approval["proofs"].values():
        fingerprint(reference)
    for key in ("max_requests", "max_samples", "budget_micro"):
        integer(approval[key], 1)


def usage(row, meter):
    actual = row["usage"]
    fields(actual, "input_tokens output_tokens" if meter == "tokens" else "duration_ms")
    return Counter({k: integer(v) for k, v in actual.items()})


class Bills:
    def __init__(self):
        self.requests = {}
        self.indices = {k: set() for k in ("attempt", "reservation", "permit", "provider_request")}
        self.exposure = self.submitted = self.gross = self.net = self.discount = 0
        self.issues = set()
        self.periods = Counter()
        self.meters = {"stream": Counter(), "filetrans": Counter()}

    def request(self, call, slot, config, start, stop, cap):
        fields(call, "id attempt reservation permit provider_request start end submitted_at final usage "
                     "gross_micro exposure_micro accounting_sha")
        key = fingerprint(call["id"])
        require(key not in self.requests)
        for k, seen in self.indices.items():
            if k == "provider_request" and call[k] is None and call["final"] is False:
                self.issues.add("request_identity_unknown")
                continue
            fingerprint(call[k])
            require(call[k] not in seen)
            seen.add(call[k])
        fingerprint(call["accounting_sha"])
        at = stamp(call["submitted_at"])
        require(start <= at <= stop)
        a = integer(call["start"], 0, cap - 1)
        b = integer(call["end"], a + 1, cap)
        self.submitted += b - a
        require(type(call["final"]) is bool)
        exposure = integer(call["exposure_micro"])
        self.exposure += exposure
        if not call["final"] or exposure:
            self.issues.add("unsettled_provider_usage")
        if call["usage"] is None or call["gross_micro"] is None:
            require(not call["final"])
            self.issues.add("missing_usage_or_amount")
        if not call["final"]:
            require(exposure > 0)
        if call["usage"] is not None:
            self.meters[slot].update(usage(call, config["meter"]))
        if call["gross_micro"] is not None:
            self.gross += integer(call["gross_micro"])
        self.requests[key] = (slot, call)
        self.periods[at.astimezone(SHANGHAI).strftime("%Y-%m")] += 1
        return a, b

    def reconcile(self, rows, plan):
        assigned = set()
        # Preserve risk for all requests, even those missing from the statement.
        # Only overlap exposure with an amount from that same invoice group.
        risk = self.gross + self.exposure
        for identifier, invoice in index(rows, "line").items():
            fingerprint(identifier)
            fields(invoice, "line requests slot workspace price period usage gross_micro discount_micro net_micro verified")
            slot = invoice["slot"]
            require(slot in ("stream", "filetrans") and plan[slot] is not None)
            config = plan[slot]
            require(invoice["workspace"] == config["workspace"] and invoice["price"] == config["price"]
                    and re.fullmatch(r"20[0-9]{2}-(0[1-9]|1[0-2])", invoice["period"]))
            gross = integer(invoice["gross_micro"])
            net = integer(invoice["net_micro"])
            require(integer(invoice["discount_micro"]) + net == gross)
            self.net += net
            self.discount += invoice["discount_micro"]
            require(type(invoice["verified"]) is bool and type(invoice["requests"]) is list and invoice["requests"])
            totals, amount, exposure = Counter(), 0, 0
            for key in invoice["requests"]:
                require(key in self.requests and key not in assigned)
                assigned.add(key)
                provider, call = self.requests[key]
                require(provider == slot)
                exposure += call["exposure_micro"]
                if call["usage"] is not None:
                    totals.update(usage(call, config["meter"]))
                if call["gross_micro"] is not None:
                    amount += call["gross_micro"]
            risk += max(0, gross - amount - exposure)
            billed = usage(invoice, config["meter"])
            if not invoice["verified"] or billed != totals or gross != amount:
                self.issues.add("invoice_difference")
        if set(self.requests) != assigned or not assigned:
            self.issues.add("missing_statement")
        return dict(requests=len(self.requests), submitted_samples=self.submitted, usage_months=self.periods,
                    invoice_months=sorted({row["period"] for row in rows}), known_usage=self.meters,
                    known_gross_micro=self.gross, unresolved_micro=self.exposure, reported_risk_micro=risk,
                    observed_net_micro=self.net,
                    observed_discount_micro=self.discount, observed_gross_micro=self.net + self.discount,
                    reconciled_net_micro=self.net if not self.issues else None, issues=sorted(self.issues))


def observe(row, plan, slot, bounds, bills, issues):
    start, stop = stamp(row["start"]), stamp(row["stop"])
    require(bounds[0] <= start < stop <= bounds[1])
    fingerprint(row["proof"])
    require(row["network"] in ("wifi", "wired", "cellular", "impaired"))
    n = row["samples"]
    require(type(row["requests"]) is list and type(row["terminal"]) is bool)
    intervals = [bills.request(call, slot, plan[slot], start, stop, n) for call in row["requests"]]
    cursor = sent = 0
    for a, b in sorted(intervals):
        require(a >= cursor)
        cursor = b
        sent += b - a
    if not row["terminal"] or sent != n:
        issues.add("incomplete_delivery")
    if slot == "stream":
        require((stop - start) >= timedelta(microseconds=(n * 1_000_000) // 16_000))
    return (start, stop), sent


COMMON = "samples pcm network start stop proof terminal requests"


def benchmark(plan, modes, clips, rows, bounds, bills, issues):
    cases = {}
    for r in rows:
        fields(r, COMMON + " id mode glossary reference_sha prediction first_ms stable_ms config_sha")
        mode = r["mode"]
        require(mode in modes and r["id"] in clips)
        case = r["id"], mode
        require(case not in cases)
        cases[case] = r
    if len(cases) != len(clips) * len(modes):
        issues.add("missing_clip_or_condition")
    result = {}
    for mode in sorted(modes):
        slot = "filetrans" if mode == "filetrans" else "stream"
        counts = {lang: Counter() for lang in LANGUAGES}
        first, finals, completed, networks = [], [], [], Counter()
        for key, clip in clips.items():
            row = cases.get((key, mode))
            if row is None:
                continue
            require(row["pcm"] == clip["pcm"] and integer(row["samples"]) == clip["samples"]
                    and row["reference_sha"] == clip["human_reference"]
                    and row["glossary"] == (plan["glossary"] if mode == "hotwords" else None)
                    and row["config_sha"] == plan[slot]["parameters"])
            (start, end), sent = observe(row, plan, slot, bounds, bills, issues)
            networks[row["network"]] += 1
            sequence(row["prediction"])
            if not row["prediction"] or not row["terminal"]:
                issues.add("missing_final_text")
                continue
            if sent != clip["samples"]:
                continue
            scores = align(clip["reference"], row["prediction"], clip["terms"])
            counts[clip["lang"]].update(scores)
            if slot == "stream":
                if row["first_ms"] is None or row["stable_ms"] is None:
                    issues.add("missing_latency")
                else:
                    initial, stable = latency(clip, row["first_ms"], row["stable_ms"])
                    require(timedelta(milliseconds=max(row["stable_ms"])) <= end - start)
                    first.append(initial)
                    finals.extend(stable)
            else:
                require(row["first_ms"] is None and row["stable_ms"] is None)
            completed.append(dict(id=key, group=clip["group"], language=clip["lang"], sent=sent,
                                  samples=clip["samples"], **scores))
        excluded = sorted(set(clips) - {c["id"] for c in completed})
        result[mode] = dict(n=len(completed), excluded=excluded, networks=networks,
                            clips=sorted(completed, key=lambda c: c["id"]),
                            **summarize(counts, first, finals))
    return result


def devices(rows, plan, bounds):
    # Track cross-device coverage separately from the evidence for each recording.
    seen = {k: set() for k in PRIMARY + OTHER}
    pending = []
    targets = index(rows, "id")
    for key, row in targets.items():
        fields(row, "id hardware os_build platform version physical checked_at proof checked capabilities")
        fingerprint(key)
        fingerprint(row["hardware"])
        fingerprint(row["os_build"])
        fingerprint(row["proof"])
        require(bounds[0] <= stamp(row["checked_at"]) <= bounds[1])
        platform = row["platform"]
        require(platform in seen and re.fullmatch(r"[1-9][0-9]{0,3}(?:\.[0-9]{1,6}){1,3}", row["version"]))
        require(type(row["physical"]) is bool and type(row["checked"]) is list)
        require(plan["kind"] == "real" or not row["physical"])
        require(set(row["checked"]) <= CHECKS and len(set(row["checked"])) == len(row["checked"]))
        needed = ({"classroom", "sync", "review"} if platform in PRIMARY else
                  {"course", "notes"} if platform == "desktop_firefox" else
                  {"permission_format"} if platform == "mac_safari" else {"reading", "management", "review", "foreground"})
        require(type(row["capabilities"]) is list and set(row["capabilities"]) <= needed
                and len(set(row["capabilities"])) == len(row["capabilities"]))
        if row["physical"]:
            seen[platform].add(int(row["version"].split(".")[0]))
            missing = (CHECKS - set(row["checked"])) | (needed - set(row["capabilities"]))
            if missing:
                pending.append(dict(platform=platform, version=row["version"], missing=sorted(missing)))
    for platform, versions in seen.items():
        if platform in PRIMARY:
            for major in sorted(set(plan["stable_majors"][platform]) - versions):
                pending.append(dict(platform=platform, version=str(major), missing=["physical_test"]))
        elif not versions:
            pending.append(dict(platform=platform, version=None, missing=["physical_test"]))
    return targets, dict(status="待小组实测" if pending else "材料已列，待复核", pending=pending)


def captures(rows, devices_by_id, bounds, plan, bills, issues):
    sessions = index(rows, "epoch")
    require(len(index(rows, "pcm")) == len(sessions))
    passed, observations, intervals = [], [], []
    for epoch, row in sessions.items():
        fields(row, COMMON + " epoch microphone device owner durable_samples disconnects recovered gaps "
                             "peak_memory_bytes peak_buffer_bytes")
        fingerprint(epoch)
        fingerprint(row["pcm"])
        require(row["device"] in devices_by_id and type(row["microphone"]) is bool)
        require(plan["kind"] == "real" or not row["microphone"])
        fingerprint(row["owner"])
        n = integer(row["samples"], 1)
        durable = integer(row["durable_samples"], 0, n)
        require(integer(row["recovered"]) <= integer(row["disconnects"]))
        gaps = row["gaps"]
        if gaps is None:
            issues.add("unknown_gap_samples")
        else:
            integer(gaps, 0, n)
        peak = integer(row["peak_memory_bytes"], 1)
        buffer = integer(row["peak_buffer_bytes"])
        interval, sent = observe(row, plan, "stream", bounds, bills, issues)
        start, stop = interval
        device = devices_by_id[row["device"]]
        hardware = device["hardware"]
        for previous, end, owner, previous_hardware in intervals:
            if owner == row["owner"] or previous_hardware == hardware:
                require(start >= end or stop <= previous)
        intervals.append((start, stop, row["owner"], hardware))
        ok = (5400 * 16000 <= n <= 7200 * 16000 and row["terminal"] and n == durable == sent
              and row["microphone"] and device["physical"] and gaps == 0
              and {"https", "permission", "codec", "upload_playback"} <= set(device["checked"])
              and row["recovered"] == row["disconnects"])
        if ok:
            passed.append(epoch)
        else:
            issues.add("long_capture_needs_review")
        observations.append(dict(seconds=n / 16000, elapsed=(stop-start).total_seconds(), network=row["network"],
                                 platform=device["platform"], connections=len(row["requests"]),
                                 disconnects=row["disconnects"], recoveries=row["recovered"], uncovered=n - sent,
                                 pending_durable=n - durable, gap_samples=gaps,
                                 peak_memory_bytes=peak, peak_buffer_bytes=buffer, complete=ok))
    if len(passed) < 3:
        issues.add("three_long_captures_missing")
    return observations


def report(plan, approval, data, sealed, seal_hash, now):
    modes, clips = plan_check(plan)
    fields(data, "seal observed_end clips captures devices invoices ledger_count ledger_sha "
                 "layouts faults reviews accounts")
    require(data["seal"] == seal_hash and type(data["clips"]) is list and type(data["captures"]) is list)
    stop = stamp(data["observed_end"])
    require(sealed < stop <= now)
    bounds = sealed, min(stop, stamp(approval["expires"]))
    issues = set()
    if plan["kind"] != "real":
        issues.add("synthetic_only")
    if "hotwords" not in modes:
        issues.add("vocabulary_ab_unverified")
    if "filetrans" not in modes:
        issues.add("separate_filetrans_unverified")
    all_runs = data["clips"] + data["captures"]
    require(len(index(all_runs, "proof")) == len(all_runs))
    require(len(index(data["devices"], "proof")) == len(data["devices"]))
    bills = Bills()
    scores = benchmark(plan, modes, clips, data["clips"], bounds, bills, issues)
    matrix, compatibility = devices(data["devices"], plan, bounds)
    sessions = captures(data["captures"], matrix, bounds, plan, bills, issues)
    fingerprint(data["ledger_sha"])
    if integer(data["ledger_count"]) != len(bills.requests):
        bills.issues.add("ledger_count_mismatch")
    billing = bills.reconcile(data["invoices"], plan)
    issues.update(billing["issues"])
    if (max(len(bills.requests), data["ledger_count"]) > approval["max_requests"]
            or bills.submitted > approval["max_samples"]
            or billing["reported_risk_micro"] > approval["budget_micro"]):
        issues.add("authorization_limit_exceeded")
    if (not 2 <= integer(data["accounts"]) <= 3
            or len({row["owner"] for row in data["captures"]}) > data["accounts"]):
        issues.add("internal_accounts_missing")
    for key, required in (("layouts", LAYOUT), ("faults", FAULTS),
                          ("reviews", {"source_alignment", "no_reference_leak", "file_demo", "live_stream",
                                       "core_networks", "quota_and_concurrency", "performance", "semantic_check", "error_examples",
                                       "confirmed_bill", "privacy_review", "browser_version_review"})):
        checks = data[key]
        require(type(checks) is dict and set(checks) <= required)
        for proof in checks.values():
            fingerprint(proof)
        if set(checks) != required:
            issues.add(key + "_incomplete")
    return dict(package="PR-12b", requirement="ASR-02/QA-01/QA-02/QA-03/A8/A9", candidate=plan["sha"],
                kind=plan["kind"], tokenization=PROFILE, distinct_sources=len(clips), scores=scores,
                captures=sessions, devices=sorted((r["platform"], r["version"], r["physical"]) for r in matrix.values()),
                compatibility=compatibility, billing=billing, issues=sorted(issues),
                release_authorized=False, quality_approved=False)


def thresholds(report, rubric, report_sha, created, now):
    fields(rubric, "report signed_at signed_thresholds_sha tbd09_sha tbd11_sha limits")
    require(rubric["report"] == report_sha and created <= stamp(rubric["signed_at"]) <= now)
    for k in ("signed_thresholds_sha", "tbd09_sha", "tbd11_sha"):
        fingerprint(rubric[k])
    failed = []
    require(set(rubric["limits"]) == set(report["scores"]))
    for mode, limits in rubric["limits"].items():
        fields(limits, "WER_max_ppm CER_max_ppm MER_max_ppm terms_min_ppm")
        score = report["scores"][mode]
        if score["n"] != 30:
            failed.append(mode + "_incomplete")
        for key, values in score["languages"].items():
            upper = integer(limits[key + "_max_ppm"])
            if not values["reference"] or values["errors"] * 1_000_000 > upper * values["reference"]:
                failed.append(mode + "_" + key)
        lower = integer(limits["terms_min_ppm"], 0, 1_000_000)
        if not score["terms"] or score["hits"] * 1_000_000 < lower * score["terms"]:
            failed.append(mode + "_terms")
    return failed


def summary(r):
    def ratio(n):
        return "缺项" if n is None else f"{n:.2%}"

    def delays(row):
        return "缺项" if not row["n"] else f'{row["p50_ms"]:.1f} / {row["p95_ms"]:.1f} ({row["n"]})'

    lines = ["# PR-12b 基准核对", "", "负责人林珈诚。ASR 接口关联 PR-06a 的真实接口验证。",
             f'候选 {r["candidate"]}，数据类型 {r["kind"]}。本结果不签署质量、不授权发布。', "",
             "| 条件 | 完整计分片段 | WER | CER | MER | 术语命中 | 首字幕 P50 / P95 (n) | 句末稳定 P50 / P95 (n) |",
             "|---|---:|---:|---:|---:|---:|---:|---:|"]
    for mode, result in r["scores"].items():
        rates = [ratio(result["languages"][k]["error_rate"]) for k in ("WER", "CER", "MER")]
        cells = [mode, f'{result["n"]}/30', *rates, ratio(result["term_accuracy"]),
                 delays(result["first"]), delays(result["stable"])]
        lines.append("| " + " | ".join(cells) + " |")
    for mode, result in r["scores"].items():
        if result["excluded"]:
            lines += ["", f'{mode} 未纳入计分的片段为 ' + "、".join(result["excluded"]) + "。"]
    lines += ["", "错误率按各语种参考单位总数加权。延迟以毫秒计，3 秒仅为首字幕优化目标。"
              "缺项不补零，Filetrans 另列。只有全部条件完整时才能比较组间结果。", "",
              "| 长时轮次 | 录音秒数 | 实际经过秒数 | 平台 | 网络 | 连接数 | 恢复 / 断流 | 未覆盖采样 | 未持久采样 | 采集缺口 | 完整 |",
              "|---|---:|---:|---|---|---:|---:|---:|---:|---:|---|"]
    for i, item in enumerate(r["captures"], 1):
        gaps = "未知，待核" if item["gap_samples"] is None else item["gap_samples"]
        lines.append(f'| {i} | {item["seconds"]:.3f} | {item["elapsed"]:.3f} | {item["platform"]} | '
                     f'{item["network"]} | {item["connections"]} | {item["recoveries"]} / {item["disconnects"]} | '
                     f'{item["uncovered"]} | {item["pending_durable"]} | {gaps} | {item["complete"]} |')
    billing = r["billing"]
    net = billing["reconciled_net_micro"]
    lines += ["", f'请求 {billing["requests"]} 次，已知原价 {billing["known_gross_micro"]} 微元，'
              f'待核预留 {billing["unresolved_micro"]} 微元，逐行核算风险 {billing["reported_risk_micro"]} 微元。',
              "净额待核。" if net is None else f"核对净额 {net} 微元。",
              "", "## 待核事项", "", *["- " + code for code in r["issues"]],
              "- TBD-07 的数值阈值需在正式基准报告后另签。TBD-09、TBD-11 及原件真实性须人工核查。",
             "- 不能用本报告代替真实采集、质量、账单或应用发布授权。"]
    followup = r["compatibility"]
    lines += ["", "## 跨设备兼容性", "", followup["status"] + "。未测覆盖不影响上线条件，不计为通过。"]
    for item in followup["pending"]:
        version = item["version"] or "版本待定"
        lines.append(f'- {item["platform"]} {version}（待小组实测） · ' + "、".join(item["missing"]))
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("seal", "score", "review"))
    parser.add_argument("campaign")
    parser.add_argument("--candidate", required=True)
    args = parser.parse_args()
    require(re.fullmatch("q-[a-f0-9]{16}", args.campaign))
    source = ROOT / "work/pr12b/quality-input" / args.campaign
    out = ROOT / "outputs/pr12b/quality" / args.campaign
    require(source.resolve(strict=True) == source and out.resolve() == out)
    now = datetime.now(timezone.utc)
    plan, plan_hash = load(source / "plan.json")
    require(plan["sha"] == args.candidate)
    plan_check(plan)
    permission, approval_hash = load(source / "approval.json")
    if args.operation == "seal":
        scope_check(plan, plan_hash, permission, now)
        out.mkdir(parents=True)
        write(out / "seal.json", dict(plan=plan_hash, approval=approval_hash, candidate=plan["sha"],
                                      time=now.isoformat(), campaign=args.campaign, execution_authorized=False))
        print("Inventory recorded. No permission granted.")
        return 0
    seal, seal_hash = load(out / "seal.json")
    fields(seal, "plan approval candidate time campaign execution_authorized")
    sealed = stamp(seal["time"])
    require(seal["plan"] == plan_hash and seal["approval"] == approval_hash and seal["candidate"] == plan["sha"]
            and seal["campaign"] == args.campaign and seal["execution_authorized"] is False and sealed <= now)
    scope_check(plan, plan_hash, permission, sealed)
    # Never open measured data if the authorization or inventory has changed.
    data, data_hash = load(source / "observations.json")
    result = report(plan, permission, data, sealed, seal_hash, now)
    result.update(seal=seal_hash, observations=data_hash)
    if args.operation == "score":
        write(out / "report.json", dict(result, created=now.isoformat()))
        write(out / "report.md", summary(result))
        print("Baseline recorded. Thresholds and independent evidence review pending.")
        return 2 if result["issues"] else 0
    recorded, report_sha = load(out / "report.json")
    created = stamp(recorded.pop("created"))
    require(stamp(data["observed_end"]) <= created <= now
            and json.dumps(recorded, sort_keys=True) == json.dumps(result, sort_keys=True))
    rubric, rubric_hash = load(source / "rubric.json")
    failed = thresholds(result, rubric, report_sha, created, now)
    write(out / "threshold-review.json", dict(report_sha256=report_sha, rubric_sha256=rubric_hash,
          issues=result["issues"], compatibility=result["compatibility"], threshold_misses=failed,
          manual_evidence_check_required=True,
          quality_approved=False, release_authorized=False))
    print("Numerical check only. Manual authentication of records required.")
    return 2 if failed or result["issues"] else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, TypeError, KeyError, OSError, OverflowError, RecursionError) as exc:
        # Exception messages and file names can contain private input.
        sys.exit("PR-12b evidence rejected: " + type(exc).__name__)
