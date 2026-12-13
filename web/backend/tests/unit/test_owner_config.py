"""Private owner environment checks use only generated data and no sockets."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import secrets
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from starlette.responses import JSONResponse

from classroom_web.entrypoints import owner_config
from classroom_web.entrypoints.owner_config import OwnerConfig, DB_ROLES, KEYS
from classroom_web.entrypoints.owner_http import OwnerProxy
from classroom_web.entrypoints.runtime_config import ConfigurationError, RuntimeConfig


@pytest.fixture
def bundle(tmp_path, monkeypatch):
    creds = tmp_path / 'creds'
    creds.mkdir()
    release = tmp_path / 'release'
    frontend = release / 'frontend'
    (frontend / 'assets').mkdir(parents=True)
    policy = tmp_path / 'password-list'
    monkeypatch.setattr(owner_config, 'PASSWORD_LIST', policy)

    def write(path, value):
        path.write_bytes(value.encode())
        return sha256(path.read_bytes()).hexdigest()

    files = {'index.html': write(frontend / 'index.html', '<meta name="classroom-access" content="owner-only">'),
             'assets/index-12345678.js': write(frontend / 'assets/index-12345678.js', 'void 0')}
    raw = dict(environment='owner-only', origin='https://class.example.org', user_id=str(uuid4()),
               client_serial='1234567890ABCDEF', build='web-v1', frontend=files,
               contract_sha256=write(release / 'openapi.json', '{"info":{"version":"0.7.0"}}'),
               password_sha256=write(policy, 'b' * 64),
               password_expires=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
               witness=[0, '0' * 64])
    for role in DB_ROLES:
        write(creds / ('db-' + role), 'postgresql+psycopg://classroom_alpha_' + role
              + ':' + secrets.token_hex(24) + '@127.0.0.1:5432/classroom_alpha')
    for name in KEYS:
        write(creds / ('key-' + name), secrets.token_hex(32))
    for name in ('media', 'ledger'):
        raw[name] = dict(endpoint=f'https://{name}.example.org', region='cn-beijing', bucket='private-' + name)
        for part in ('-access', '-secret'):
            write(creds / (name + part), secrets.token_hex(24))

    def load():
        write(creds / 'deployment', json.dumps(raw))
        return OwnerConfig.load(creds, release)

    return raw, creds, frontend, load


def test_reject_ordinary_build_even_with_matching_manifest(bundle):
    raw, _, frontend, load = bundle
    (frontend / 'index.html').write_bytes(b'<html></html>')
    raw['frontend']['index.html'] = sha256(b'<html></html>').hexdigest()
    with pytest.raises(ConfigurationError, match='owner frontend build'):
        load()


def test_disjoint_configuration(bundle):
    raw, creds, _, load = bundle
    config = load()
    assert set(config.database) == set(DB_ROLES)
    assert config.origin == raw['origin'] and config.ledger.bucket != config.media.bucket
    assert all(p.read_text() not in repr(config) for p in creds.iterdir())
    with pytest.raises(ConfigurationError):
        RuntimeConfig.load(creds / 'deployment')


@pytest.mark.parametrize('change', [
    {'environment': 'synthetic'}, {'origin': 'https://127.0.0.1:8443'}, {'origin': 'https://class.example.org/x'},
    {'origin': 'https://class.example.org@external.test'}, {'origin': 'https://class.localhost'},
    {'client_serial': ''}, {'password_expires': '2020-01-01T00:00:00+00:00'},
    {'witness': [True, 'b' * 64]}, {'witness': [2, '0' * 64]}, {'witness': [0, 'b' * 64]},
    {'features': {'registration': True}}, {'contract_sha256': '0' * 64}
])
def test_reject_unsafe_deployment(bundle, change):
    raw, _, _, load = bundle
    raw.update(change)
    with pytest.raises(ConfigurationError):
        load()


@pytest.mark.parametrize('case', ['endpoint', 'shared', 'loopback', 'roles', 'testdb', 'options', 'duplicate',
                                  'missing', 'extra', 'tamper', 'mock', 'mic', 'synthetic'])
def test_credentials_and_exact_release(bundle, case):
    raw, creds, frontend, load = bundle
    login = creds / 'db-session'
    value = login.read_text()
    module = frontend / 'assets/index-12345678.js'
    if case == 'endpoint':
        raw['ledger']['endpoint'] = raw['media']['endpoint']
    elif case == 'shared':
        raw['ledger']['bucket'] = raw['media']['bucket']
    elif case == 'loopback':
        raw['media']['endpoint'] = 'http://127.0.0.1:9999'
    elif case == 'roles':
        login.write_text((creds / 'db-verifier').read_text())
    elif case == 'testdb':
        login.write_text(value.replace('/classroom_alpha', '/pr02a_test'))
    elif case == 'options':
        login.write_text(value + '?host=somewhere.invalid')
    elif case == 'duplicate':
        (creds / 'key-cursor').write_text((creds / 'key-confirmation').read_text())
    elif case == 'missing':
        module.unlink()
    elif case == 'extra':
        (frontend / 'secret.txt').write_text('marker')
    elif case == 'tamper':
        module.write_text('other')
    else:
        module.write_bytes(dict(mock=b'mockServiceWorker', mic=b'getUserMedia',
                                synthetic='此构建使用合成音频'.encode())[case])
        raw['frontend']['assets/index-12345678.js'] = sha256(module.read_bytes()).hexdigest()
    with pytest.raises(ConfigurationError) as failure:
        load()
    assert value not in str(failure.value)


async def echo(scope, receive, send):
    await JSONResponse(dict(scheme=scope['scheme'], source=scope['client'][0],
                            names=[k.decode() for k, _ in scope['headers']]))(scope, receive, send)


def test_only_local_proxy_may_attest_unique_certificate_and_source():
    proxy = OwnerProxy(echo, '1234567890ABCDEF')
    client = TestClient(proxy, client=None)
    proof = [('X-Classroom-Verify', 'SUCCESS'), ('X-Classroom-Serial', '1234567890ABCDEF'),
             ('X-Classroom-Source', '192.0.2.1')]
    assert TestClient(proxy).get('/', headers=proof).status_code == 403
    for bad in ([], proof[:-1], proof + [proof[1]], proof + [proof[-1]], proof[:2] + [('X-Classroom-Source', 'x')],
                [proof[0], ('X-Classroom-Serial', '1234567890ABCDE0'), proof[2]]):
        assert client.get('/', headers=bad).status_code == 403
    good = client.get('/', headers=proof + [('X-Forwarded-For', '192.0.2.2'), ('Forwarded', 'bad')]).json()
    assert good['scheme'] == 'https' and good['source'] == '192.0.2.1'
    assert not any(k.startswith(('x-classroom', 'x-forwarded', 'forwarded')) for k in good['names'])
