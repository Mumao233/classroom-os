"""PR-12c production boundary for systemd system-service credentials on Linux."""
from collections.abc import Iterable
import errno
import os
from pathlib import Path
import stat
import struct
import sys


HTTP_UNIT = 'classroom-os-owner.service'
BOOTSTRAP_UNIT = 'classroom-os-owner-bootstrap.service'
HTTP_NAMES = frozenset({
    'deployment', 'db-runtime', 'db-session', 'db-verifier', 'db-deletion',
    'key-encryption', 'key-commitment', 'key-cursor', 'key-confirmation',
    'media-access', 'media-secret', 'ledger-access', 'ledger-secret',
})
BOOTSTRAP_NAMES = frozenset({'deployment', 'db-bootstrap', 'key-encryption', 'key-commitment'})
_PROFILES = {HTTP_UNIT: HTTP_NAMES, BOOTSTRAP_UNIT: BOOTSTRAP_NAMES}
_ERROR = 'invalid owner credential mount'


def _require(valid: bool) -> None:
    if not valid:
        raise ValueError(_ERROR)


def _profile(unit: str, names: Iterable[str], supplied: str | None) -> str:
    expected = _PROFILES.get(unit)
    requested = tuple(names)
    _require(expected is not None and len(requested) == len(expected) and set(requested) == expected)
    path = '/run/credentials/' + unit
    _require(supplied == path)
    return path


def _valid_entry(info: os.stat_result, uid: int, acl: bytes | None, *, directory: bool) -> bool:
    """Validate v259's two representations without accepting a genuinely readable group."""
    if not 0 < uid < 0xFFFFFFFF:
        return False
    if directory:
        if not stat.S_ISDIR(info.st_mode):
            return False
    elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        return False

    # systemd v259 src/core/exec-credential.c: write_credential() and
    # credentials_dir_finalize_permissions(). The service needs r-x to list the mount.
    perm = 5 if directory else 4
    mode = stat.S_IMODE(info.st_mode)
    if info.st_uid == uid:
        # Filesystems without POSIX ACL support may use chown on a read-only mount.
        return mode == perm << 6 and acl is None
    if info.st_uid != 0 or mode != (perm << 6 | perm << 3):
        return False

    # Linux UAPI posix_acl_xattr.h v2. With an extended ACL the stat group
    # field is the mask. Only the named service uid may use those bits.
    undefined = 0xFFFFFFFF
    entries = (
        (0x01, perm, undefined),  # user::
        (0x02, perm, uid),        # user:<service uid>:
        (0x04, 0, undefined),     # group::
        (0x10, perm, undefined),  # mask::
        (0x20, 0, undefined),     # other::
    )
    return acl == struct.pack('<I', 2) + b''.join(struct.pack('<HHI', *entry) for entry in entries)


def _acl(path: Path, attribute: str) -> bytes | None:
    try:
        return os.getxattr(path, attribute, follow_symlinks=False)
    except OSError as error:
        if error.errno in (errno.ENODATA, errno.EOPNOTSUPP):
            return None
        raise


def credential_directory(unit: str, names: Iterable[str]) -> Path:
    """Return the exact read-only mount before any credential content is opened."""
    try:
        directory = Path(_profile(unit, names, os.environ.get('CREDENTIALS_DIRECTORY')))
        _require(sys.platform == 'linux')
        uid = os.geteuid()
        _require(uid != 0 and uid == os.getuid())
        _require(directory.resolve(strict=True) == directory)
        parent = directory.parent.lstat()
        for ancestor in (directory.parent.parent.lstat(), parent):
            _require(stat.S_ISDIR(ancestor.st_mode) and ancestor.st_uid == 0
                     and not ancestor.st_mode & 0o022)

        # v259 normally mounts a separate tmpfs or ramfs here. A plain
        # directory fallback is intentionally unsupported on the deployment host.
        root = directory.lstat()
        _require(root.st_dev != parent.st_dev and bool(os.statvfs(directory).f_flag & os.ST_RDONLY))
        _require(_valid_entry(root, uid, _acl(directory, 'system.posix_acl_access'), directory=True))
        _require(_acl(directory, 'system.posix_acl_default') is None)
        expected = _PROFILES[unit]
        _require(set(os.listdir(directory)) == expected)
        for name in expected:
            path = directory / name
            info = path.lstat()
            _require(info.st_dev == root.st_dev and stat.S_ISREG(info.st_mode))
            _require(_valid_entry(info, uid, _acl(path, 'system.posix_acl_access'), directory=False))
            _require(0 < info.st_size <= (1024 * 1024 if name == 'deployment' else 4096))
        return directory
    except (OSError, RuntimeError, ValueError, TypeError):
        # Never forward a path, a credential name, an ACL or a provider exception.
        raise ValueError(_ERROR) from None
