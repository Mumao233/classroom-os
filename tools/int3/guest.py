"""Lifecycle of the guest-only synthetic INT-3 instance. Call through guest.ps1."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import time
from uuid import uuid4
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
WORK = ROOT/'work/int3'
STATE = WORK/'guest'
FRONTEND = ROOT/'web/frontend'
STOP = STATE/'stop'
BOOT = STATE/'runtime.json'


class StageError(Exception):
    """Contains a controller-owned label, never subprocess output or SQL."""


@contextmanager
def instance():
    import msvcrt
    with (WORK/'instance.lock').open('a+b') as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            yield False
        else:
            try:
                yield True
            finally:
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def refuse_links(directory):
    for path in [directory, *directory.parents]:
        if path.is_symlink() or path.is_junction():
            raise StageError('unexpected reparse point')
    for parent, dirs, files in os.walk(directory, followlinks=False):
        for name in dirs + files:
            entry = Path(parent)/name
            if entry.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                raise StageError('unexpected reparse point in owned directory')


def check_owned():
    if STATE.resolve() != WORK.resolve()/'guest' or (STATE/'int3-owned').read_text(encoding='ascii').strip() != 'INT3_SYNTHETIC_V1':
        raise StageError('unrecognized guest directory')


def control(action):
    check_owned()
    if action=='clean':
        with instance() as available:
            if not available:
                raise StageError('stop the running instance first')
            refuse_links(STATE)
            dist = FRONTEND/'dist'
            if dist.exists() and (dist/'.int3-dist').is_file():
                if dist.resolve() != FRONTEND.resolve()/'dist':
                    raise StageError('unexpected served directory')
                refuse_links(dist)
                shutil.rmtree(dist)
            shutil.rmtree(STATE)
        return
    with instance() as available:
        if available:
            return
        STOP.touch()
    for _ in range(300):
        time.sleep(.5)
        with instance() as available:
            if available:
                return
    raise StageError('stop deadline exceeded')


def build_frontend(call):
    node = os.environ['INT3_NODE']
    modules = WORK/'node_modules'
    dist = FRONTEND/'dist'
    if dist.exists():
        if not (dist/'.int3-dist').is_file() or dist.resolve() != FRONTEND.resolve()/'dist':
            raise StageError('existing frontend dist has no INT-3 ownership marker')
        refuse_links(dist)
    # Preserve Vite and verify-build's matching relative path, inside this run's scratch tree.
    with tempfile.TemporaryDirectory(dir=WORK, prefix='build-') as folder:
        scratch = Path(folder)
        source = scratch/'web/frontend'
        source.mkdir(parents=True)
        shutil.copytree(FRONTEND/'src', source/'src')
        for name in ('package.json','index.html','tsconfig.json','vite.config.ts'):
            shutil.copyfile(FRONTEND/name, source/name)
        (source/'scripts').mkdir()
        shutil.copyfile(FRONTEND/'scripts/verify-build.mjs', source/'scripts/verify-build.mjs')
        contract_dir = Path('docs/web-alpha/architecture/contracts')
        shutil.copytree(ROOT/contract_dir, scratch/contract_dir)
        (scratch/'static').mkdir()
        shutil.copyfile(ROOT/'static/pcm-worklet.js',scratch/'static/pcm-worklet.js')
        call('production-typecheck', [node, modules/'typescript/bin/tsc', '-b', '--pretty', 'false'], cwd=source)
        call('production-build', [node, modules/'vite/bin/vite.js', 'build', '--mode', 'production'], cwd=source)
        call('verify-build', [node, source/'scripts/verify-build.mjs'], cwd=source)
        output = scratch/'work/pr09a/dist'
        refuse_links(output)
        (output/'.int3-dist').touch()
        if dist.exists():
            shutil.rmtree(dist)
        output.rename(dist)


def run_guest(action, acceptance):
    from botocore.config import Config
    from botocore.exceptions import BotoCoreError, ClientError
    import boto3
    import httpx
    from provision import generated, migration, save
    from smoke import SmokeFailure, smoke
    from classroom_web.entrypoints.runtime_diagnostics import parse_request_error
    from tools.overnight.executor import _WindowsJob

    check_owned()
    STOP.unlink(missing_ok=True)
    (STATE/'worker.ready').unlink(missing_ok=True)
    run_id = os.environ.get('INT3_JOB_ID') or 'int3-'+datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-'+uuid4().hex[:8]
    if not re.fullmatch(r'int3-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}',run_id):
        raise StageError('invalid guest evidence ID')
    evidence = ROOT/'outputs/int3'/run_id
    evidence.mkdir(parents=True)
    # Present only when submit.ps1 delivered this tree. A hand-copied one is reported as unidentified.
    delivered = ROOT/'INT3-SOURCE.json'
    source = json.loads(delivered.read_text(encoding='utf8')) if delivered.is_file() else None
    identity = acceptance is not None and acceptance.resolve() == ROOT/'tools/pr12a/identity.mjs'
    active_boot = BOOT
    job = _WindowsJob()
    processes = {}
    readers = []
    pg = Path(os.environ['INT3_PG_BIN'])
    pg_started = False
    failure = None
    phase = 'configure'
    def report(step, **fields):
        record = dict(time=datetime.now(timezone.utc).isoformat(), step=step, **fields)
        with (evidence/'stages.jsonl').open('a',encoding='utf8') as stream:
            stream.write(json.dumps(record)+'\n')

    def spawn(name, args, cwd=STATE):
        # The job owns even a suspended or crashed service before it can create any children.
        diagnostics = name in ('http','worker')
        proc = subprocess.Popen([str(a) for a in args], cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.PIPE if diagnostics else subprocess.DEVNULL,
                                creationflags=subprocess.CREATE_NO_WINDOW | 0x00000004)
        try:
            job.attach_and_resume(proc)
        except BaseException:
            proc.kill()
            proc.wait(timeout=10)
            raise
        processes[name] = proc
        if diagnostics:
            def record_failure():
                # Only labels from the two sanitized CLI error protocols are retained. Never record request/SQL text.
                with proc.stderr as lines:
                    for raw in lines:
                        line = raw.decode('utf8','replace').strip()
                        setting = re.match(r'^(config|features|database|keys|prices|paths|capture_consents|password_policy|media|ledger)'
                                           r'(\.[a-z_]+)?(?:\.| )',line)
                        error = re.fullmatch(r'(?:INT-3 HTTPS startup failed|worker startup or execution failed|'
                                             r'[a-z_-]+ startup check failed) \(([A-Za-z_][A-Za-z0-9_]*)\)',line)
                        request = parse_request_error(line)
                        if request:
                            report(name+'-request-error', **request)
                        elif setting:
                            report(name+'-configuration',setting=setting[1]+(setting[2] or ''))
                        elif error:
                            report(name+'-error',kind=error[1])
            reader = threading.Thread(target=record_failure,daemon=True)
            readers.append(reader)
            reader.start()
        return proc

    def call(name, args, cwd=ROOT, timeout=240):
        nonlocal phase
        phase = name
        proc = spawn(name, args, cwd)
        deadline = time.monotonic()+timeout
        while proc.poll() is None:
            if STOP.exists() and name != 'postgres-stop':
                proc.terminate()
                raise StageError('stop requested')
            if time.monotonic() >= deadline:
                proc.terminate()
                raise StageError(name+' timeout')
            time.sleep(.2)
        code = proc.returncode
        report(name, exit_code=code)
        if code:
            raise StageError(name)
        del processes[name]

    def alive():
        if STOP.exists():
            raise StageError('stop requested')
        for name, proc in processes.items():
            if proc.poll() is not None:
                raise StageError(name+' stopped')

    def until(label, probe, seconds=90):
        stop = time.monotonic()+seconds
        while time.monotonic()<stop:
            alive()
            if probe():
                report(label)
                return
            time.sleep(.3)
        raise StageError(label+' timeout')

    def start_objects(name, info, settings):
        directory = STATE/name
        # Written once the bucket exists. From then on a missing bucket means lost data, never a first start.
        established = STATE/(name+'.established')
        master, volume, filer, s3 = info['objects'][name]
        spawn(name, [os.environ['INT3_WEED'],'server','-ip=127.0.0.1','-ip.bind=127.0.0.1','-dir='+str(directory/'data'),
            f'-master.port={master}',f'-volume.port={volume}','-filer',f'-filer.port={filer}','-s3',f'-s3.port={s3}',
            '-s3.config='+str(directory/'s3.json'),'-volume.max=64','-master.volumeSizeLimitMB=64','-master.telemetry=false',
            '-s3.port.iceberg=0','-s3.port.lance=0','-s3.iam=false'], cwd=directory)
        s3client = boto3.client('s3',endpoint_url=settings['endpoint'],region_name=settings['region'],
            aws_access_key_id=(STATE/settings['access_key']['file']).read_text(encoding='ascii'),
            aws_secret_access_key=(STATE/settings['secret_key']['file']).read_text(encoding='ascii'),
            config=Config(connect_timeout=1,read_timeout=3,retries={'total_max_attempts':1},s3={'addressing_style':'path'},
                          request_checksum_calculation='when_required',response_checksum_validation='when_required'))
        bucket = settings['bucket']
        def ready():
            try:
                buckets = {entry['Name'] for entry in s3client.list_buckets()['Buckets']}
                if bucket not in buckets:
                    if established.exists():
                        raise StageError(name+' bucket is missing from an established instance')
                    s3client.create_bucket(Bucket=bucket)
                if name=='media' and s3client.get_bucket_versioning(Bucket=bucket).get('Status')!='Enabled':
                    s3client.put_bucket_versioning(Bucket=bucket,VersioningConfiguration={'Status':'Enabled'})
                    return False
                s3client.head_bucket(Bucket=bucket)
                # A separate readiness bucket keeps the immutable ledger and user media namespaces pristine.
                if 'int3-readiness' not in buckets:
                    s3client.create_bucket(Bucket='int3-readiness')
                s3client.put_object(Bucket='int3-readiness',Key='ready',Body=b'ready')
                established.touch()
                return True
            except (BotoCoreError, ClientError):
                return False
        try:
            until(name+'-private-bucket', ready)
        finally:
            s3client.close()

    def start_apps():
        app_stop = STATE/'apps.stop'
        app_stop.unlink(missing_ok=True)
        ready = STATE/'worker.ready'
        ready.unlink(missing_ok=True)
        spawn('http',[sys.executable,'-B','-m','classroom_web.entrypoints.runtime_http','--config',active_boot,
            '--certfile',STATE/'localhost.pem','--keyfile',STATE/'localhost-key.pem','--stop-file',app_stop])
        tls = ssl.create_default_context(cafile=str(STATE/'test-ca.pem'))
        with httpx.Client(verify=tls,trust_env=False,timeout=3) as client:
            def ready_http():
                try:
                    return client.get(config['origin']+'/api/web/v1/auth/csrf').status_code == 200
                except httpx.TransportError:
                    return False
            until('https-ready',ready_http)
            spawn('worker',[sys.executable,'-B','-m','classroom_web.entrypoints.worker','--config',active_boot,
                '--stop-file',app_stop,'--ready-file',ready])
            until('worker-ready',ready.is_file)
            until('stack-ready',ready_http)

    def stop_apps():
        (STATE/'apps.stop').touch()
        for name in ('worker','http'):
            if name in processes:
                code = processes[name].wait(timeout=60)
                del processes[name]
                report(name+'-stop', exit_code=code)
                if code:
                    raise StageError(name+'-stop')

    def restart():
        stop_apps()
        start_apps()

    try:
        # The PR-12a account lifecycle is confined to a new, single-use synthetic delivery.
        if identity:
            if (action != 'once' or not source or ROOT.name != run_id or (STATE/'inventory.json').exists()
                    or BOOT.exists() or (STATE/'pg').exists() or os.environ.get('VITE_CAPTURE_SOURCE') != 'synthetic'):
                raise StageError('fresh synthetic delivery required for PR-12a')
            os.environ['VITE_ACCOUNT_DELETION'] = 'enabled'
            os.environ.pop('VITE_OFFLINE', None)
        build_frontend(call)
        phase = 'synthetic-inventory'
        info = generated(STATE)
        config = json.loads(BOOT.read_text(encoding='utf8'))
        if identity:
            if config['environment'] != 'synthetic' or config['features']['account_deletion']:
                raise StageError('expected the default synthetic configuration')
            config['features']['account_deletion'] = True
            active_boot = STATE/'pr12a-identity.json'
            save(active_boot, config)
            report('pr12a-identity', account_deletion=True, source='synthetic')
        data = STATE/'pg'
        # Written once the database is migrated and seeded. From then on a missing cluster means lost data.
        established = STATE/'database.established'
        if not (data/'PG_VERSION').is_file():
            if established.exists():
                raise StageError('database cluster is missing from an established instance')
            call('initdb',[pg/'initdb.exe','-D',data,'-U',info['admin_login'],'-A','scram-sha-256',
                 '--pwfile',STATE/'bootstrap.pw','--encoding=UTF8','--locale=C'])
        phase = 'postgres-start'
        # pg_ctl starts postgres with a restricted Windows token even for a guest administrator.
        pg_options = (f"-h 127.0.0.1 -p {info['pg_port']} -c max_connections=120 -c logging_collector=off "
                      "-c log_statement=none -c log_min_error_statement=panic -c log_min_messages=panic "
                      "-c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0")
        call('postgres-start',[pg/'pg_ctl.exe','-D',data,'-o',pg_options,'-l',STATE/'postgres.log','-w','-t','30','start'])
        pg_started = True
        phase = 'migrate-and-seed'
        migration(STATE,info,established.exists())
        established.touch()
        report(phase)
        for name in ('media','ledger'):
            phase = name+'-start'
            start_objects(name,info,config[name])
        phase = 'start-application'
        start_apps()
        print(f"INT-3 {config['origin']}\nprivate accounts: {STATE/'accounts.json'}\nevidence: {evidence}", flush=True)
        if action=='once':
            phase = 'tls-smoke'
            smoke(STATE, config['origin'], restart, report)
            os.environ.update(INT3_RUNTIME_CONFIG=str(active_boot), INT3_ORIGIN=config['origin'], INT3_ACCOUNTS_FILE=str(STATE/'accounts.json'),
                INT3_MAILBOX=str(STATE/'runtime/mailbox'), INT3_TEST_CA=str(STATE/'test-ca.pem'),
                INT3_EVIDENCE_DIR=str(evidence), INT3_NODE_MODULES=str(WORK/'node_modules'),
                NODE_EXTRA_CA_CERTS=str(STATE/'test-ca.pem'), PYTEST_DISABLE_PLUGIN_AUTOLOAD='1')
            drill = acceptance is not None and acceptance.resolve() == ROOT/'tools/pr12c/drill.py'
            probe = [os.environ['INT3_NODE'], ROOT/'tools/int3/browser.mjs', STATE/'localhost.pem']
            if drill:
                probe.append(STATE/'runtime/ws-total')
            call('chromium-login-refresh', probe, timeout=90)
            os.environ['PYTHONPATH'] = os.pathsep.join((str(Path(__file__).parent),os.environ['PYTHONPATH']))
            call('composition-pytest',[sys.executable,'-B','-m','pytest','tests/integration/test_int3_composition.py',
                 '-q','-p','no:cacheprovider','-p','composition_report','--tb=no','--show-capture=no',
                 '--basetemp='+str(STATE/('pytest-'+run_id))],cwd=ROOT/'web/backend',timeout=600)
            if acceptance:
                if identity:
                    call('pr12a-list-tests', [os.environ['INT3_NODE'], '--test', ROOT/'tools/int6/pages.test.mjs'])
                tools = {'.mjs':[os.environ['INT3_NODE']],'.js':[os.environ['INT3_NODE']],
                         '.py':[sys.executable,'-B'],'.ps1':['powershell.exe','-NoProfile','-File']}
                if drill:
                    call('pr12c-policy', [sys.executable,'-B',ROOT/'tools/pr12c/test_packet.py'])
                call('provided-acceptance', [*tools[acceptance.suffix.lower()],acceptance], timeout=2400)
                if drill:
                    restart()
                    call('pr12c-after-restart', [sys.executable,'-B',acceptance,'--after-restart'])
            alive()
        else:
            while not STOP.exists():
                for name, proc in processes.items():
                    if proc.poll() is not None:
                        raise StageError(name+' stopped')
                time.sleep(.4)
    except Exception as exc:
        failure = {'stage':phase,'error':str(exc) if isinstance(exc,(StageError,SmokeFailure)) else type(exc).__name__}
    finally:
        def stop_postgres():
            if pg_started and (STATE/'pg/postmaster.pid').exists():
                call('postgres-stop',[pg/'pg_ctl.exe','-D',STATE/'pg','-m','fast','-w','-t','30','stop'], timeout=40)
        try:
            # An application that failed to stop must not cost the database its clean shutdown.
            for stop in (stop_apps, stop_postgres):
                try:
                    stop()
                except Exception as exc:
                    failure = failure or {'stage':stop.__name__,'error':type(exc).__name__}
        finally:
            job.close()
            for reader in readers:
                reader.join(timeout=2)
        save(evidence/'results.json', dict(synthetic=True,passed=failure is None,run=run_id,action=action,
              source=source,error=failure,python=sys.version.split()[0],provided_acceptance=acceptance.name if acceptance else None))
        with ZipFile(evidence/'evidence.zip','x') as archive:
            for name in ('results.json','stages.jsonl','composition.json','browser.json','acceptance.json'):
                if (evidence/name).exists():
                    archive.write(evidence/name, name)
            for picture in sorted(evidence.glob('acceptance-*.png')):
                archive.write(picture, picture.name)
        if identity:
            digest = hashlib.sha256((evidence/'evidence.zip').read_bytes()).hexdigest()
            print('PR12A-IDENTITY-SHA256=' + digest, flush=True)
    if failure:
        print(f"INT-3 failed {failure['stage']} ({failure['error']}); evidence: {evidence}",file=sys.stderr)
    return int(failure is not None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['start','once','stop','clean'])
    parser.add_argument('--acceptance',type=Path)
    args = parser.parse_args()
    if os.name!='nt' or os.environ.get('INT3_VMWARE_GUEST')!='1':
        parser.error('use guest.ps1 inside VMware TEST')
    if args.action in ('stop','clean'):
        control(args.action)
        return 0
    if args.acceptance and (args.action!='once' or not args.acceptance.is_file()
                            or args.acceptance.suffix.lower() not in ('.mjs','.js','.py','.ps1')):
        parser.error('a local .mjs/.js/.py/.ps1 file is required for Once')
    for name in tuple(os.environ):
        key = name.upper()
        if (key.startswith(('PG','AWS','CLASSROOM_','INT3_DB_','INT3_KEY_'))
                or any(part in key for part in ('API_KEY','APIKEY','TOKEN','SECRET','PASSWORD'))
                or key in {'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NODE_OPTIONS','SQLALCHEMY_WARN_20','SSLKEYLOGFILE',
                           'DEBUG','NODE_DEBUG','PWDEBUG','PW_TEST_HTML_REPORT_OPEN',
                           'PYTEST_PLUGINS','PYTEST_ADDOPTS','INT3_ORIGIN'}):
            del os.environ[name]
    os.environ['VITE_CAPTURE_SOURCE'] = 'synthetic'  # This guest has no microphone and must not open one.
    os.environ.update(AWS_EC2_METADATA_DISABLED='true', AWS_CONFIG_FILE=str(STATE/'no-aws-config'),
                      AWS_SHARED_CREDENTIALS_FILE=str(STATE/'no-aws-credentials'), BOTO_CONFIG=str(STATE/'no-boto-config'))
    sys.path[:0] = [str(ROOT),str(ROOT/'web/backend/tests/integration')]
    with instance() as available:
        if not available:
            raise StageError('INT-3 already running')
        return run_guest(args.action,args.acceptance)


if __name__=='__main__':
    try:
        sys.exit(main())
    except StageError as error:
        sys.exit(str(error))
