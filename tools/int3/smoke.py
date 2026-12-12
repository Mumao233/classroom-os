"""Real TLS, real WSS, a persistent login and course, and the verified production build."""
import json
import re
import ssl
from uuid import uuid4

import httpx
from websockets.sync.client import connect


BASE = '/api/web/v1'


class SmokeFailure(Exception):
    """Only a fixed check label or integer HTTP status. No credential or response body."""


def require(value, label):
    if not value:
        raise SmokeFailure(label)


def smoke(state, origin, restart, report):
    accounts = json.loads((state/'accounts.json').read_text(encoding='utf8'))
    student, course = accounts['student'], accounts['course_id']
    tls = ssl.create_default_context(cafile=str(state/'test-ca.pem'))
    with httpx.Client(base_url=origin, verify=tls, trust_env=False, timeout=10) as client:
        def get(path, code=200):
            response = client.get(path)
            require(response.status_code == code, f'GET status {response.status_code}')
            return response

        def post(path, body, csrf, code):
            reply = client.post(BASE+path, json=body, headers={'Origin': origin, 'Sec-Fetch-Site': 'same-origin',
                'X-CSRF-Token': csrf, 'Idempotency-Key': str(uuid4())})
            require(reply.status_code == code, f'{path} status {reply.status_code}')
            return reply.json()

        page = get('/')
        require('no-store' in page.headers.get('cache-control','') or
                'no-cache' in page.headers.get('cache-control',''), 'shell cache')
        require('content-security-policy' in page.headers, 'shell CSP')
        require(get('/settings/security').content == page.content, 'deep link refresh')
        require(get('/index.html').content == page.content, 'explicit shell')
        bundle = re.search(r'<script[^>]+src="(/assets/[^"]+\.js)"', page.text)
        require(bundle, 'production module')
        script = get(bundle.group(1))
        require('immutable' in script.headers.get('cache-control',''), 'hashed asset cache')
        for path in ('/api/web/v1/int3-unknown','/assets/missing-int3.js'):
            require(get(path,404).content != page.content, 'unexpected SPA fallback')
        report('static-and-routing')

        csrf = get(BASE+'/auth/csrf').json()['csrf_token']
        session = post('/auth/login', dict(email=student['email'], password=student['password'],
                       remember_me=False, device_name='INT3 synthetic browser'), csrf, 200)
        require(session['state']=='authenticated', 'student login')
        require(get(BASE+'/auth/session').json()['user']['id']==student['id'], 'session owner')
        require(get(BASE+'/courses/'+course).json()['id']==course, 'owner-scoped course')
        report('login-session-course')
        meta = get(BASE+'/meta').json()
        require(meta['contract_version']=='0.6.0' and meta['features']['asr'] and meta['features']['ai'], 'deployment metadata')
        require(set(meta['capture_consents'] or ())=={'microphone','recovery','asr'}, 'synthetic consent texts')

        watermark = get(BASE+'/sync/bootstrap').json()['watermark']
        ticket = post('/ws-tickets', dict(channel='events',class_session_id=None,capture_epoch_id=None,
                                          fence_token=None), session['csrf_token'], 201)['ticket']
        cookie = client.cookies.get('__Host-classroom_session')
        require(cookie, 'session cookie')
        with connect(origin.replace('https://','wss://') + BASE+'/ws/events', ssl=tls, proxy=None,
                     origin=origin, additional_headers={'Cookie': '__Host-classroom_session='+cookie},
                     subprotocols=['classroom.v1'], open_timeout=10, close_timeout=3) as ws:
            require(ws.subprotocol=='classroom.v1', 'events handshake')
            ws.send(json.dumps(dict(type='authenticate',ticket=ticket)))
            ws.send(json.dumps(dict(type='resume.after',cursor=watermark)))
            require(json.loads(ws.recv(timeout=10))['type']=='replay.complete', 'authenticated event replay')
        report('authenticated-wss')

        restart()
        require(get(BASE+'/auth/session').json()['user']['id']==student['id'], 'restored session')
        require(get(BASE+'/courses/'+course).json()['id']==course, 'restored course')
        report('restart-session-course')
        post('/auth/logout', {}, session['csrf_token'], 200)
