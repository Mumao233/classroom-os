"""Read-only AUTH-08 evidence from verified VMware archives of one commit. No first-run ledger writes."""
import argparse
from collections import defaultdict
import json
from pathlib import Path
import re
import sys
from zipfile import ZipFile

# -I excludes the script directory. Reuse only the existing read-only evidence parsers.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from first_run import ROOT, digest, git, job_folder, junit, read, receipts, require, sha


# Exact pytest JUnit selectors. Each parameter variant is required, none earns another E2E point.
NODES = {
    "test_identity": [
        "test_two_verified_pending_accounts_race_one_invite_and_only_one_activates",
        "test_proof_is_single_use_and_resend_invalidates_old_link",
        "test_invitation_always_activates_student_and_student_cannot_manage",
        "test_authorized_owner_boundary_denies_admin_foreign_resources_and_sql_cross_links",
        *(f"test_verification_failures_preserve_invitation_pending_and_capacity[{kind}]" for kind in
          ("expired_invitation", "revoked_invitation", "expired_proof", "wrong_proof")),
    ],
    "test_pr03a_review_regressions": [
        "test_revoke_and_activate_serialize_at_invitation_lock[revoke]",
        "test_revoke_and_activate_serialize_at_invitation_lock[activate]",
        "test_two_student_owners_are_isolated_in_repository_and_direct_sql",
        "test_identity_role_cannot_insert_admin_or_promote_student_by_direct_sql",
    ],
    "test_auth_mail": [
        "test_real_SMTP_reset_is_once_only_policy_guarded_and_preserves_MFA",
        "test_email_change_commits_only_after_real_mail_token_and_revokes_old_session",
    ],
    "test_authentication": [
        "test_protocol_defenses_reject_before_hash_and_never_echo_secrets",
        "test_forbidden_write_can_leave_session_and_csrf_valid",
        "test_real_login_cookie_context_logout_and_revoked_cookie",
        "test_bound_reauth_changes_password_and_revokes_existing_session",
        "test_real_mfa_enrollment_is_once_only_and_requires_full_new_login",
        "test_real_automatic_recovery_requires_bound_key_each_action_and_never_logs_in",
        "test_admin_without_registered_factor_cannot_obtain_a_session",
        "test_real_totp_login_enforces_server_role_cookie_policy[student]",
        "test_real_totp_login_enforces_server_role_cookie_policy[admin]",
    ],
    "test_auth_browser": ["test_real_Chromium_login_and_WSS_revocation"],
    "test_auth_cookie_order_browser": ["test_late_session_ending_answers_keep_the_newer_session_of_another_tab"],
    "test_private_media": [
        "test_cross_owner_and_no_cookie_do_not_get_media",
        "test_tickets_reissue_and_fail_after_session_revocation",
        "test_bad_hash_length_magic_and_csrf",
    ],
    "test_pr08c_jobs": ["test_http_export_range_pins_version_and_rechecks_raw_lineage"],
    "test_int7_account_deletion": [
        "test_preview_then_submit_invalidates_old_session",
        "test_seal_destroys_live_and_historical_envelopes_and_cancels_reminders_with_recovery_off",
        "test_proof_must_be_fresh_and_unused[expired]",
        "test_proof_must_be_fresh_and_unused[consumed]",
        "test_scope_change_requires_new_preview",
    ],
    "test_deletion_lifecycle": ["test_account_erasure_port_seals_revokes_and_scrubs_identity"],
}


def observed(job, commit):
    # Compare the package made before submission, the receipts, and the copy returned by the guest.
    folder = job_folder("auth08", job)
    work = ROOT / "work/pr11b-backend" / job
    info = read(work / "SOURCE.json")
    archived = dict(job=job, suite="auth08", time=info["utc"],
                    source=digest(work / "source.zip"), manifest=digest(work / "SOURCE.json"))
    require(info["base_sha"] == commit and info["changed"] == [] and
            info["source_zip_sha256"] == archived["source"], "Source mismatch")
    sent = read(folder / "submission.json")
    require(sent["id"] == job and sent["hashes"]["SOURCE.json"] == archived["manifest"] and
            sent["hashes"]["source.zip"] == archived["source"], "Submission mismatch")
    hashes, code, complete = receipts(folder, archived)
    verified = code == 0 and complete
    with ZipFile(folder / "evidence.zip") as z:
        require(len(set(z.namelist())) == len(z.namelist()) and sha(z.read("SOURCE.json")) == archived["manifest"],
                "Missing or inconsistent evidence")
        tests = junit(z)
        for path in z.namelist():
            if re.fullmatch(r"pr11a/[^/]+/pytest\.xml", path):
                result = json.loads(z.read(path.removesuffix("pytest.xml") + "results.json"))
                verified &= result["passed"] is True and result["test_exit"] == 0 and result["stop_exit"] == 0
    return hashes["evidence.zip"], tests, verified


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("jobs", nargs="+", help="Non-overlapping b11b batches from the current commit")
    jobs = parser.parse_args().jobs
    require(len(jobs) == len(set(jobs)), "Repeated job")
    require(not git("status", "--porcelain"), "Check out the clean tested commit")
    commit = git("rev-parse", "HEAD")
    expected = [module + "::" + name for module, names in NODES.items() for name in names]
    require(len(expected) == len(set(expected)), "Repeated selector")
    evidence, rows, invalid = {}, defaultdict(list), {}
    for job in jobs:
        require(re.fullmatch(r"b11b-(?:r1|task[123])-[a-f0-9]{10}", job), "Invalid job")
        try:
            checksum, tests, verified = observed(job, commit)
            matches = set(expected).intersection(tests)
            require(matches, "Unrelated evidence")
            evidence[job] = checksum
            if not verified:
                invalid[job] = "failed_or_incomplete_run"
            for key in matches:
                rows[key].extend(dict(job=job, status=status, verified=verified) for status in tests[key])
        except Exception as exc:
            # Exception messages can contain raw archive contents or local paths.
            invalid[job] = type(exc).__name__
    missing = [key for key in expected if key not in rows]
    repeated = [key for key in expected if len(rows.get(key, [])) > 1]
    unsuccessful = [key for key in expected if any(row["status"] != "passed" for row in rows.get(key, []))]
    complete = not (missing or repeated or unsuccessful or invalid)
    print(json.dumps(dict(requirement="AUTH-08", counted=False, commit=commit, expected=len(expected),
          complete=complete, archives=evidence, invalid=invalid, missing=missing, repeated=repeated,
          unsuccessful=unsuccessful, observations=rows, release_authorized=False), sort_keys=True, indent=2))
    return 0 if complete else 1


if __name__ == "__main__":
    sys.exit(main())
