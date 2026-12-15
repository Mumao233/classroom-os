"""Run with python -I -B tools/test_web_version.py against synthetic Web manifests."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import web_version as web  # noqa: E402


def manifest(number="0.1.0"):
    return {
        web.FRONT: '{\r\n  "version": "' + number + '",\r\n  "private": true\r\n}\r\n',
        web.BACK: '[project]\nversion = "' + number + '"\n',
        web.README: "# 课间\n\n**Web 源码 " + number + "**　[打开课间](https://class.mumao.cc/)\n"
                    "Web 版从 0.1.0 开始，Windows 本地版 1.3.0。\n",
    }


class Versions(unittest.TestCase):
    def test_level_and_lower_digits(self):
        base = manifest("0.9.19")
        for level, target in (("major", "1.0.0"), ("minor", "0.10.0"), ("patch", "0.9.20")):
            with self.subTest(level=level):
                self.assertEqual(web.bump(base, base, level), manifest(target))

    def test_repeated_update_preserves_other_changes(self):
        current = manifest()
        current[web.README] += "新增说明\n"
        updated = web.bump(manifest(), current, "patch")
        self.assertEqual(web.bump(manifest(), updated, "patch"), updated)
        self.assertTrue(updated[web.README].endswith("新增说明\n"))

    def test_first_release_heading(self):
        first = manifest()
        first[web.README] = first[web.README].replace("Web 源码 ", "Web ")
        self.assertIn("patch", web.check(first, manifest("0.1.1"), manifest("0.1.1")))

    def test_missing_duplicate_and_invalid_values(self):
        for value in ("", "0.1.01", "v0.1.0", "0.1.1a1", "0.1", "０.1.1", "1.1.1.0"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                web.version(manifest(value))
        for path in web.FIELDS:
            for copies in (0, 2):
                files = manifest()
                files[path] *= copies
                with self.subTest(path=path, copies=copies), self.assertRaises(ValueError):
                    web.version(files)

    def test_manifest_drift_is_not_overwritten(self):
        for path in web.FIELDS:
            files = manifest()
            files[path] = manifest("0.1.1")[path]
            with self.subTest(path=path), self.assertRaises(ValueError):
                web.bump(manifest(), files, "patch")

    def test_reject_stale_skipped_and_decreasing_numbers(self):
        for value in ("0.1.1", "0.1.3", "0.1.0", "1.1.0", "0.2.1", "0.3.0"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                web.check(manifest("0.1.1"), manifest(value))
        with self.assertRaises(ValueError):
            web.bump(manifest("0.1.1"), manifest("0.1.0"), "patch")

    def test_check_both_head_and_merge(self):
        with self.assertRaises(ValueError):
            web.check(manifest(), manifest(), manifest("0.1.1"))
        with self.assertRaises(ValueError):
            web.check(manifest(), manifest("0.1.1"), manifest("0.2.0"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
