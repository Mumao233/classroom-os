"""Bump or verify the Web source version for a single pull request (Python 3.12)."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import tomllib

ROOT = Path(__file__).resolve().parents[1]
FRONT = "web/frontend/package.json"
BACK = "web/backend/pyproject.toml"
README = "README.md"
FIELDS = {
    FRONT: re.compile(r'^  "version": "([^"]+)",\s*$', re.M),
    BACK: re.compile(r'^version = "([^"]+)"\s*$', re.M),
    README: re.compile(r"^\*\*Web (?:源码 )?([^\s*]+)\*\*", re.M),
}
VERSION = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}")
LEVELS = ("major", "minor", "patch")


def read(ref=None):
    if ref is None:
        return {path: (ROOT / path).read_bytes().decode("utf-8") for path in FIELDS}

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=ROOT).decode("utf-8")

    commit = git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").strip()
    return {path: git("show", commit + ":" + path) for path in FIELDS}


def version(files):
    values = {}
    for path, field in FIELDS.items():
        matches = field.findall(files[path])
        if len(matches) != 1 or not VERSION.fullmatch(matches[0]):
            raise ValueError(f"{path} 需要一个标准的 Web 版本号 X.Y.Z")
        values[path] = matches[0]
    number = values[FRONT]
    if (len(set(values.values())) != 1 or json.loads(files[FRONT]).get("version") != number
            or tomllib.loads(files[BACK]).get("project", {}).get("version") != number):
        raise ValueError(f"前端、后端与 README 版本不一致，请核对 {values}")
    return number


def successor(base, level):
    parts = list(map(int, base.split(".")))
    index = LEVELS.index(level)
    parts[index] += 1
    return ".".join(str(part if i <= index else 0) for i, part in enumerate(parts))


def check(base, head, merge=None):
    before, after = version(base), version(head)
    valid = {successor(before, level): level for level in LEVELS}
    if after not in valid:
        raise ValueError(f"目标分支为 {before}，PR 为 {after}。请选择 {', '.join(valid)}")
    if merge is not None and version(merge) != after:
        raise ValueError("合并预览与 PR 版本不同，请同步目标分支后重新核对")
    return f"Web {before} -> {after} ({valid[after]})"


def bump(base, current, level):
    before, actual = version(base), version(current)
    target = successor(before, level)
    if actual not in (before, target):
        raise ValueError(f"当前版本 {actual} 不等于基准 {before} 或目标 {target}，请先核对分支与改动")
    updated = {}
    for path, text in current.items():
        match = FIELDS[path].search(text)
        updated[path] = text[:match.start(1)] + target + text[match.end(1):]
    check(base, updated)
    return updated


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    update = commands.add_parser("bump", help="按目标分支版本更新工作区三处版本字段")
    update.add_argument("level", choices=LEVELS)
    verify = commands.add_parser("check", help="只读核对版本，默认检查工作区")
    verify.add_argument("--head", help="PR 提交，如 HEAD")
    verify.add_argument("--merge", help="可选，核对合并预览与 PR 一致")
    for command in (update, verify):
        command.add_argument("--base", default="origin/main", help="已更新的目标分支或提交")
    args = parser.parse_args()
    try:
        base = read(args.base)
        if args.command == "check":
            print(check(base, read(args.head), read(args.merge) if args.merge else None))
            return
        current = read()
        updated = bump(base, current, args.level)
        for path in FIELDS:
            if current[path] != updated[path]:
                (ROOT / path).write_bytes(updated[path].encode("utf-8"))
        print(check(base, read()))
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
