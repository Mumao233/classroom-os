"""INT-5: native pages restored from a portable archive accept only canonical rotations."""
from types import SimpleNamespace
from uuid import uuid4

import pytest

from classroom_web.application.portable_commit import ImportCopy


class Life:
    def __init__(self):
        self.versions = []

    def rows(self, statement, **params):
        if 'INSERT INTO slide_versions' in statement:
            self.versions.append(params)
        return SimpleNamespace(one=lambda: None)


def archive(rotation):
    older = dict(id='P0001', path='slides/a.png', version=1, title='Synthetic', rotation=0, removed=False, start=0, end=None)
    page = dict(older, path='slides/b.png', version=2, rotation=rotation, start=1, versions=[older])
    media = [dict(kind='image', original_path=path, archive_path='assets/x.png') for path in ('slides/a.png', 'slides/b.png')]
    return dict(slides=[page]), media, {'assets/x.png': (dict(id=uuid4()), None)}


@pytest.mark.parametrize('rotation', [90, 90.0])
def test_integral_rotations_are_stored_canonically(rotation):
    life = Life()
    session, media, assets = archive(rotation)
    assert list(ImportCopy._slides(life, uuid4(), session, media, assets)) == ['P0001']
    assert [row['rotation'] for row in life.versions] == ['0', '90']


@pytest.mark.parametrize('rotation', [True, 90.5, '90', 45])
def test_other_rotations_keep_the_page_archive_only(rotation):
    life = Life()
    session, media, assets = archive(rotation)
    assert ImportCopy._slides(life, uuid4(), session, media, assets) == {}
    assert life.versions == []
