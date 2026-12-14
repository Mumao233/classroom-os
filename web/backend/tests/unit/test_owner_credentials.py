"""Synthetic Linux ACL encodings only. No Linux runtime, real credentials or mounts."""
import stat
from types import SimpleNamespace
import unittest

from classroom_web.entrypoints import owner_credentials as creds


_UID = 1001
# Synthetic kernel xattrs in canonical tag order. These are independent of
# the encoder in the predicate and deliberately use an asymmetric UID.
_DIR_ACL = bytes.fromhex(
    '02000000 01000500ffffffff 02000500e9030000 04000000ffffffff '
    '10000500ffffffff 20000000ffffffff')
_FILE_ACL = bytes.fromhex(
    '02000000 01000400ffffffff 02000400e9030000 04000000ffffffff '
    '10000400ffffffff 20000000ffffffff')


def metadata(mode, owner=0, links=1):
    return SimpleNamespace(st_mode=mode, st_uid=owner, st_nlink=links)


class OwnerCredentialsTest(unittest.TestCase):
    def test_only_the_exact_unit_and_input_set(self):
        for unit, names in ((creds.HTTP_UNIT, creds.HTTP_NAMES),
                            (creds.BOOTSTRAP_UNIT, creds.BOOTSTRAP_NAMES)):
            path = '/run/credentials/' + unit
            self.assertEqual(creds._profile(unit, sorted(names), path), path)
            for supplied in (None, path + '/', path + '/.', path.replace('/run/', '/tmp/')):
                with self.subTest(unit=unit, supplied=supplied), self.assertRaises(ValueError):
                    creds._profile(unit, names, supplied)
            for invalid in (names - {'deployment'}, names | {'password-list'}, [*names, 'deployment']):
                with self.subTest(unit=unit, invalid=invalid), self.assertRaises(ValueError):
                    creds._profile(unit, invalid, path)
        self.assertEqual(len(creds.HTTP_NAMES), 13)
        self.assertNotIn('db-bootstrap', creds.HTTP_NAMES)
        self.assertEqual(creds.BOOTSTRAP_NAMES,
                         {'deployment', 'db-bootstrap', 'key-encryption', 'key-commitment'})
        with self.assertRaises(ValueError):
            creds._profile(creds.HTTP_UNIT, creds.BOOTSTRAP_NAMES, '/run/credentials/' + creds.HTTP_UNIT)
        with self.assertRaises(ValueError):
            creds._profile('other.service', creds.HTTP_NAMES, '/run/credentials/other.service')

    def test_named_user_and_owner_only_modes(self):
        for directory, kind, acl, owner_mode, acl_mode in (
                (True, stat.S_IFDIR, _DIR_ACL, 0o500, 0o550),
                (False, stat.S_IFREG, _FILE_ACL, 0o400, 0o440)):
            with self.subTest(directory=directory):
                self.assertTrue(creds._valid_entry(metadata(kind | acl_mode), _UID, acl,
                                                   directory=directory))
                self.assertTrue(creds._valid_entry(metadata(kind | owner_mode, _UID), _UID, None,
                                                   directory=directory))
                for owner, mode, value in (
                        (0, acl_mode, None), (0, owner_mode, None), (0, owner_mode, acl),
                        (_UID, owner_mode, acl), (_UID, acl_mode, None), (_UID + 1, owner_mode, None),
                        (0, acl_mode | 0o200, acl), (0, acl_mode | 0o020, acl),
                        (0, acl_mode | 0o004, acl), (0, acl_mode | stat.S_ISUID, acl)):
                    self.assertFalse(creds._valid_entry(metadata(kind | mode, owner), _UID, value,
                                                        directory=directory))

    def test_exact_named_uid_no_extra_entries_or_group_access(self):
        for directory, mode, acl in ((True, stat.S_IFDIR | 0o550, _DIR_ACL),
                                     (False, stat.S_IFREG | 0o440, _FILE_ACL)):
            info = metadata(mode)
            self.assertFalse(creds._valid_entry(info, _UID + 1, acl, directory=directory))
            self.assertFalse(creds._valid_entry(info, 0, acl, directory=directory))
            # A different ACL version, UID, tag, owner, group, mask or other
            # permission must be rejected even if stat reports the same mode.
            for offset in (0, 6, 12, 14, 16, 22, 30, 38):
                altered = bytearray(acl)
                altered[offset] ^= 4
                with self.subTest(directory=directory, offset=offset):
                    self.assertFalse(creds._valid_entry(info, _UID, bytes(altered), directory=directory))
            for invalid in (b'', acl[:-1], acl + acl[12:20], acl[:20] + acl[12:20] + acl[20:]):
                self.assertFalse(creds._valid_entry(info, _UID, invalid, directory=directory))

    def test_credential_types_and_directory_listing_rights(self):
        for kind in (stat.S_IFDIR, stat.S_IFLNK, stat.S_IFIFO, stat.S_IFSOCK, stat.S_IFCHR):
            self.assertFalse(creds._valid_entry(metadata(kind | 0o440), _UID, _FILE_ACL, directory=False))
        self.assertFalse(creds._valid_entry(metadata(stat.S_IFREG | 0o440, links=2),
                                            _UID, _FILE_ACL, directory=False))
        self.assertFalse(creds._valid_entry(metadata(stat.S_IFREG | 0o550), _UID, _DIR_ACL,
                                            directory=True))
        self.assertFalse(creds._valid_entry(metadata(stat.S_IFDIR | 0o100, _UID), _UID, None,
                                            directory=True))
