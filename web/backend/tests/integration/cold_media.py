"""PR-12a cold image of the dedicated, stopped SeaweedFS media fixture.

Copy storage files, not S3 PUTs: re-uploading gives a committed asset a new
version ID, which the immutable database identity deliberately cannot follow.
"""
import hashlib
import os
from pathlib import Path
import re
import shutil
from types import SimpleNamespace

from deletion_support import object_store
from object_service import ObjectService


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def inventory(root):
    files = {}

    def visit(parent):
        if parent.is_symlink() or parent.is_junction() or not parent.is_dir():
            raise ValueError('unsafe media directory')
        for entry in sorted(parent.iterdir()):
            if entry.is_symlink() or entry.is_junction():
                raise ValueError('unsafe media entry')
            if parent == root and re.fullmatch(r's3\.json|pid|seaweed-[0-9]+\.log', entry.name):
                continue  # credentials, PID and process logs never enter the image
            name = entry.relative_to(root).as_posix()
            if entry.is_dir():
                files[name] = None
                visit(entry)
            elif entry.is_file():
                files[name] = (entry.stat().st_size, digest(entry))
            else:
                raise ValueError('unexpected media entry')

    visit(root)
    if not any(files.values()):
        raise ValueError('empty media image')
    return files


def verified_copy(source, target, expected):
    # Never use paths from a supplied manifest. Only copy locally enumerated entries.
    if target.is_symlink() or target.is_junction() or not target.is_dir() or target.samefile(source):
        raise ValueError('unsafe restore root')
    entries = inventory(source)
    if entries != expected:
        raise ValueError('media image integrity mismatch')
    for name, fingerprint in entries.items():
        destination = target / name
        if fingerprint is None:
            if destination.is_symlink() or destination.is_junction():
                raise ValueError('unsafe restore directory')
            destination.mkdir(exist_ok=True)  # ObjectService pre-creates its empty data/ directory
        else:
            with (source / name).open('rb') as src, destination.open('xb') as out:
                shutil.copyfileobj(src, out)
    if inventory(target) != expected:
        raise ValueError('restored media failed verification')


class ColdMedia:
    """One module-private fixture, plus two sibling directories owned by this job."""
    def __init__(self, deployment):
        self.source = source = deployment.services.media
        root = source.root.parent
        if (root.parent.resolve(strict=True) != Path(os.environ['PR04B_OBJECT_ROOT']).resolve(strict=True)
                or not re.fullmatch(r'[0-9a-f]{32}', root.name) or source.root.name != 'media'
                or root.is_symlink() or root.is_junction() or not source.running()):
            raise ValueError('expected the module-owned synthetic media service')
        self.image = root / 'image'
        self.image.mkdir()
        self.bucket = deployment.media_bucket
        # Allocate a fresh S3 endpoint while the original is still listening.
        self.target = target = ObjectService(root, 'rebuilt')
        assert target.endpoint not in (source.endpoint, deployment.services.ledger.endpoint)
        # Keep the original internal addresses for persisted single-node raft
        # membership. Only the replacement may run on them during restoration.
        target.ports[:3] = source.ports[:3]
        target.args = [arg.replace(str(source.root), str(target.root))
                       if not arg.startswith('-s3.port=') else f'-s3.port={target.ports[3]}'
                       for arg in source.args]

    def snapshot(self):
        self.source.stop()
        self.manifest = inventory(self.source.root)
        verified_copy(self.source.root, self.image, self.manifest)
        self.source.start()

    def __enter__(self):
        self.source.stop()
        self.original = inventory(self.source.root)
        verified_copy(self.image, self.target.root, self.manifest)
        try:
            self.target.start()
            assert self.target.running() and not self.source.running()
            return object_store(SimpleNamespace(media=self.target), self.bucket)
        except BaseException:
            self.target.stop()
            raise

    def __exit__(self, *_):
        self.target.stop()
        assert not self.source.running()
        assert inventory(self.source.root) == self.original
        assert inventory(self.image) == self.manifest
