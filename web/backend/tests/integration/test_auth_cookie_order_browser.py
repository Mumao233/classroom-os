"""Two real Chromium tabs, one cookie jar: a late answer to a session-ending command must not
touch the session another tab signed in meanwhile.

The formal app runs under uvicorn with TLS on literal loopback, as in test_auth_browser.py.
A test-only ASGI layer holds one armed answer on the server, response start included: the
application has already produced it and committed its transaction. The browser script releases
it only after the same browser context has read the other account's session with an
independent request, so the newer cookie is known to be in the jar before the old answer
arrives. Nothing is intercepted or rewritten in the browser.

A positive control holds a synthetic answer that expires the session cookie exactly as the
HTTP layer used to (same Starlette call and attributes). After it is released, the newer
session must be gone. That shows a held answer still reaches the browser with its
Set-Cookie applied, so the other scenarios do not pass merely because the hold lost headers;
the test also checks that the server still accepts that newer session, so the 401 the browser
then gets comes from the removed cookie alone.
"""
import asyncio,json,os,shutil,subprocess,threading,time
from pathlib import Path
from uuid import uuid4

import sqlalchemy as sa
from starlette.responses import JSONResponse,Response

from test_auth_browser import _certificate,_port
from test_authentication import auth,PASSWORD

ROOT=Path(__file__).resolve().parents[4]


class ResponseHold:
    """Holds the next answer to one armed path until the browser script releases it."""

    def __init__(self,app):
        self.app=app;self.lock=threading.Lock();self.rule=None

    async def __call__(self,scope,receive,send):
        if scope['type']!='http':return await self.app(scope,receive,send)
        path,method=scope['path'],scope['method']
        if path in ('/__test/arm','/__test/release','/__test/state','/__test/blank'):return await self.control(scope,receive,send,path)
        with self.lock:
            allowed=method=='POST' or (method=='GET' and path=='/api/web/v1/auth/session')
            rule=self.rule if allowed and self.rule and self.rule['state']=='armed' and self.rule['path']==path else None
            if rule:rule['state']='taken'
        if rule is not None:return await self.hold(rule,scope,receive,send)
        return await self.inner(scope,receive,send)

    async def inner(self,scope,receive,send):
        if scope['path']=='/__test/expire':
            # The removed product behaviour, verbatim: entrypoints/http.py used this call.
            response=Response(status_code=204,headers={'Cache-Control':'no-store'})
            response.delete_cookie('__Host-classroom_session',path='/',secure=True,httponly=True,samesite='lax')
            return await response(scope,receive,send)
        return await self.app(scope,receive,send)

    async def hold(self,rule,scope,receive,send):
        messages=[]
        async def keep(message):messages.append(message)
        await self.inner(scope,receive,keep)
        rule['status']=next((m['status'] for m in messages if m['type']=='http.response.start'),None)
        cookies=[value.lower() for m in messages if m['type']=='http.response.start' for name,value in m.get('headers',[]) if name==b'set-cookie']
        rule['expires_cookie']=any(b'max-age=0' in value for value in cookies)
        rule['writes_auth_cookie']=any(value.startswith((b'__host-classroom_session=',b'__host-classroom_recovery=')) for value in cookies)
        with self.lock:rule['state']='holding'
        deadline=time.monotonic()+90
        while rule['state']=='holding' and time.monotonic()<deadline:await asyncio.sleep(.02)
        with self.lock:
            if rule['state']=='holding':rule['state']='released';rule['released_by']='timeout'
        for message in messages:await send(message)
        rule['delivered']=True

    async def control(self,scope,receive,send,path):
        if path=='/__test/blank':
            return await Response('<!doctype html><title>blank</title>',media_type='text/html',headers={'Cache-Control':'no-store'})(scope,receive,send)
        if path=='/__test/arm':
            body=b''
            while True:
                message=await receive();body+=message.get('body',b'')
                if not message.get('more_body'):break
            with self.lock:self.rule=dict(path=json.loads(body)['path'],state='armed',released_by=None,status=None,expires_cookie=None,writes_auth_cookie=None,delivered=False)
            return await Response(status_code=204)(scope,receive,send)
        if path=='/__test/release':
            with self.lock:
                released=bool(self.rule and self.rule['state']=='holding')
                if released:self.rule['state']='released';self.rule['released_by']='browser_read_newer_session'
            return await Response(status_code=204 if released else 409)(scope,receive,send)
        with self.lock:state=dict(self.rule) if self.rule else None
        return await JSONResponse(state,headers={'Cache-Control':'no-store'})(scope,receive,send)


def test_late_session_ending_answers_keep_the_newer_session_of_another_tab(auth,tmp_path):
    import uvicorn
    from starlette.staticfiles import StaticFiles
    from classroom_web.application.course_read import CourseReader
    from classroom_web.entrypoints.http import create_app
    a=auth;tag=uuid4().hex[:12]
    dist=ROOT/'work/pr09a/dist';module=ROOT/'web/frontend/node_modules/@playwright/test/index.mjs'
    node=shutil.which('node') or str(ROOT/'work/pr03b/vmware-broker/payload/node/node.exe')
    browsers=os.environ.get('PLAYWRIGHT_BROWSERS_PATH') or str(ROOT/'work/pr03b/vmware-broker/payload/ms-playwright')
    assert (dist/'index.html').is_file(),'build the frontend first (run the frontend checks)'
    assert module.is_file() and Path(node).is_file() and Path(browsers).is_dir(),'prepare node, Playwright and its Chromium first'
    other,third,fourth=(a.email.replace('@','-'+suffix+'@') for suffix in ('b','c','d'))
    with a.pg.admin.begin() as c:
        c.execute(sa.text("INSERT INTO users(id,normalized_email,password_hash,role,state,email_verified_at) VALUES(:id,:email,:phc,'student','active',clock_timestamp())"),
                  [dict(id=uuid4(),email=email,phc=a.crypto.hash(PASSWORD)) for email in (other,third,fourth)])

    port=_port();origin=f'https://127.0.0.1:{port}'
    cert,key,pin=_certificate(tmp_path,'leaf',tag)
    contract=json.loads((ROOT/'docs/web-alpha/architecture/contracts/openapi.json').read_text(encoding='utf8'))
    app=create_app(auth=a.service,contract=contract,origin=origin,websocket_admission=a.ws_admission,business=CourseReader(auth=a.service,database=a.pg.db))
    app.mount('/',StaticFiles(directory=dist,html=True))
    served=ResponseHold(app)
    server=uvicorn.Server(uvicorn.Config(served,host='127.0.0.1',port=port,ssl_certfile=str(cert),ssl_keyfile=str(key),proxy_headers=False,access_log=False,
        log_level='warning',ws='websockets-sansio',ws_max_size=4096,timeout_graceful_shutdown=3))
    thread=threading.Thread(target=server.run,daemon=True)
    config=dict(playwrightModule=str(module),spki=pin,origin=origin,first=a.email,second=other,third=third,fourth=fourth,password=PASSWORD)
    thread.start()
    try:
        until=time.monotonic()+15
        while not server.started and thread.is_alive() and time.monotonic()<until:time.sleep(.02)
        assert server.started,'owned HTTPS server did not start'
        environment={**os.environ,'PLAYWRIGHT_BROWSERS_PATH':browsers}
        run=subprocess.run([node,str(ROOT/'tools/pr03b/product/cookie_order_browser.mjs')],input=json.dumps(config),capture_output=True,text=True,encoding='utf8',
            timeout=240,env=environment,cwd=str(ROOT/'web/frontend'),creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
    finally:
        server.should_exit=True;thread.join(15)
    rows=[json.loads(line) for line in run.stdout.splitlines() if line.startswith('{')]
    browser=rows[-1] if rows else None
    assert browser is not None,dict(exit_code=run.returncode,stderr=run.stderr[-2000:])
    print(json.dumps(browser,ensure_ascii=False,indent=1))  # no secrets: statuses, emails of synthetic accounts, step names
    scenarios=browser.get('scenarios',{})
    # Every hold was released after the browser had read the newer session, never by the timeout, and then delivered.
    for name in ('control','late_logout','late_confirm_mfa','late_code_probe'):
        hold=scenarios.get(name,{}).get('hold') or {}
        assert hold.get('released_by')=='browser_read_newer_session' and hold.get('delivered') is True,(name,hold)
    control=scenarios['control']
    assert control['hold']['expires_cookie'] is True and control['passed'],control
    # The browser's 401 after the control came from the removed cookie: the server still accepts that session.
    with a.pg.admin.connect() as c:
        assert c.scalar(sa.text('SELECT revoked_at IS NULL FROM auth_sessions WHERE id=:id'),dict(id=control['newer_session_id'])) is True
    for name in ('late_logout','late_confirm_mfa'):
        assert scenarios[name]['hold']['status']==200 and scenarios[name]['hold']['writes_auth_cookie'] is False,(name,scenarios[name])
    assert scenarios['late_logout']['passed'],browser
    assert scenarios['late_confirm_mfa']['passed'],browser
    assert scenarios['late_code_probe']['hold']['status']==401 and scenarios['late_code_probe']['passed'],browser
    assert scenarios['owner_relogin']['passed'],browser
    assert run.returncode==0 and browser['passed'],browser
    assert browser['secret_values_exported'] is False and browser['external_web_requests_allowed'] is False
    assert not thread.is_alive()
