"""CTB1 and CTB2 fixed-entry streaming envelope. Decryption is an offline operator operation."""
from contextlib import nullcontext
from hashlib import sha256
import hmac
import os
from pathlib import Path
from secrets import token_bytes
import stat
import struct

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes


MAGIC = b'CSTXBKP1'
OFFLINE_MAGIC = b'CSTXBKP2'
HEADER = struct.Struct('>8s32s512s12s')
LENGTH = struct.Struct('>I')
CHUNK = 128 * 1024
MiB = 1024 * 1024
LIMIT = 256 * MiB
# Only these literal filenames are ever created. No archive-supplied paths.
FILES = {
    'roles.sql': (1, 4 * MiB),
    'classroom.dump': (5, LIMIT),
    'key-encryption': (32, 32),
    'key-commitment': (32, 32),
    'key-cursor': (32, 32),
    'passwords': (1, 64 * MiB),
    'passwords-approval': (1, 4096),
    'period-actor': (36, 36),
    'release': (1, MiB),
}
OFFLINE_FILES = {**FILES, 'key-cache': (32, 32)}
OAEP = padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None)


def require(condition):
    if not condition:
        raise ValueError('backup validation failed')


def recipient(der):
    require(512 < len(der) <= 1024)
    key = serialization.load_der_public_key(der)
    require(isinstance(key, rsa.RSAPublicKey) and key.key_size == 4096 and key.public_numbers().e == 65537
            and key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo) == der)
    return key


def exclusive(path):
    return open(path, 'xb', opener=lambda name, flags: os.open(name, flags, 0o600))


def sync_directory(path):
    if os.name == 'posix':
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def pack(path: Path, public_der: bytes, sources: dict, *, limit=LIMIT) -> str:
    """Each source is a context manager yielding a binary stream, including pg_dump pipes."""
    offline = 'key-cache' in sources
    entries = OFFLINE_FILES if offline else FILES
    require(set(sources) == set(entries) and 0 < limit <= LIMIT)
    key, nonce = token_bytes(32), token_bytes(12)
    wrapped = recipient(public_der).encrypt(key, OAEP)
    header = HEADER.pack(OFFLINE_MAGIC if offline else MAGIC, sha256(public_der).digest(), wrapped, nonce)
    cipher = Cipher(algorithms.AES(key), modes.GCM(nonce)).encryptor()
    cipher.authenticate_additional_data(header)
    digest = sha256()
    with exclusive(path) as output:
        def write(data):
            require(output.tell() + len(data) <= limit)
            output.write(data)
            digest.update(data)

        write(header)
        for name, (minimum, maximum) in entries.items():
            size = 0
            with sources[name] as stream:
                while data := stream.read(CHUNK):
                    size += len(data)
                    require(size <= maximum)
                    write(cipher.update(LENGTH.pack(len(data)) + data))
            require(size >= minimum)
            write(cipher.update(LENGTH.pack(0)))
        write(cipher.finalize())
        write(cipher.tag)
        output.flush()
        os.fsync(output.fileno())
    sync_directory(path.parent)
    return digest.hexdigest()


def _read(stream, count):
    data = stream.read(count)
    require(len(data) == count)
    return data


def _consume(stream, expected, secret, header, size, directory=None):
    magic, _, _, nonce = HEADER.unpack(header)
    entries = OFFLINE_FILES if magic == OFFLINE_MAGIC else FILES
    stream.seek(size - 16)
    tag = _read(stream, 16)
    stream.seek(HEADER.size)
    cipher = Cipher(algorithms.AES(secret), modes.GCM(nonce, tag)).decryptor()
    cipher.authenticate_additional_data(header)
    digest = sha256(header)

    def read_plain(count):
        require(stream.tell() + count <= size - 16)
        data = _read(stream, count)
        digest.update(data)
        return cipher.update(data)

    for name, (minimum, maximum) in entries.items():
        total = 0
        with (exclusive(directory / name) if directory else nullcontext()) as target:
            while count := LENGTH.unpack(read_plain(LENGTH.size))[0]:
                require(count <= CHUNK and total + count <= maximum)
                data = read_plain(count)
                total += count
                if target is not None:
                    target.write(data)
            require(total >= minimum)
            if target is not None:
                target.flush()
                os.fsync(target.fileno())
    require(stream.tell() == size - 16 and not cipher.finalize())
    digest.update(tag)
    require(hmac.compare_digest(digest.hexdigest(), expected))


def _open(path, expected_sha256, unwrap, public_der, destination):
    recipient(public_der)
    require(not path.is_symlink() and path.is_file())
    with path.open('rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and HEADER.size + 16 < info.st_size <= LIMIT)
        # The digest must come from the separately retained backup receipt. RSA
        # encryption alone does not authenticate who created an archive.
        digest = sha256()
        while data := stream.read(CHUNK):
            digest.update(data)
        require(hmac.compare_digest(digest.hexdigest(), expected_sha256))
        stream.seek(0)
        header = _read(stream, HEADER.size)
        magic, pin, wrapped, _ = HEADER.unpack(header)
        require(magic in (MAGIC, OFFLINE_MAGIC) and pin == sha256(public_der).digest())
        secret = unwrap(wrapped)
        require(type(secret) is bytes and len(secret) == 32)
        _consume(stream, expected_sha256, secret, header, info.st_size)
        if destination is not None:
            require(destination.is_absolute() and destination.parent.resolve(strict=True) == destination.parent
                    and destination.name not in ('', '.', '..'))
            destination.mkdir(mode=0o700, parents=False, exist_ok=False)
            # Never write a byte of an unverified archive. A failed second pass
            # leaves a private, incomplete directory without the completion file.
            _consume(stream, expected_sha256, secret, header, info.st_size, destination)
            with exclusive(destination / 'verified.sha256') as receipt:
                receipt.write(expected_sha256.encode('ascii'))
                receipt.flush()
                os.fsync(receipt.fileno())
            sync_directory(destination)
            sync_directory(destination.parent)
    return True


def verify(path: Path, expected_sha256: str, unwrap, public_der: bytes):
    return _open(path, expected_sha256, unwrap, public_der, None)


def extract(path: Path, expected_sha256: str, unwrap, public_der: bytes, destination: Path):
    return _open(path, expected_sha256, unwrap, public_der, destination)
