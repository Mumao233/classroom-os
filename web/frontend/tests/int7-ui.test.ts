// @vitest-environment jsdom
import {createElement} from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {act,render,screen,fireEvent,cleanup} from '@testing-library/react';

const csrf='c'.repeat(43);
const user={id:crypto.randomUUID(),revision:1,created_at:'2026-12-10T00:00:00Z',updated_at:'2026-12-10T00:00:00Z',email:'synthetic@example.test',nickname:'',school:'',major:'',role:'student',status:'active',mfa_enabled:false};
const session={user,session_id:crypto.randomUUID(),device_id:crypto.randomUUID(),csrf_token:csrf};
const device=(trusted:boolean)=>({id:session.device_id,revision:1,created_at:'2026-12-10T00:00:00Z',updated_at:'2026-12-10T00:00:00Z',device_name:'synthetic laptop',trusted,revoked_at:null,key_epoch:1});
const enter=(label:string,value:string)=>fireEvent.change(screen.getByLabelText(label,{exact:true}),{target:{value}});
type Call={path:string;body:Record<string,unknown>;headers:Headers};

/** The INT-7 switches are read when the module loads, so each test imports a fresh copy. */
async function workbench(flags:Record<string,string>) {
  for(const [name,value] of Object.entries(flags))vi.stubEnv(name,value);
  vi.resetModules();
  return (await import('../src/app/AuthWorkbench')).default;
}
beforeEach(()=>{vi.stubGlobal('crypto',webcrypto);vi.stubGlobal('indexedDB',{databases:async()=>[]});});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.unstubAllEnvs();});

describe('INT-7 account page',()=>{
  it('shows neither trust nor account deletion while the switches are off',async()=>{
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return Response.json(session);
      if(path.endsWith('/me/devices'))return Response.json({items:[device(false)],next_cursor:null});
      throw new Error('unexpected route '+path);
    }));
    const AuthWorkbench=await workbench({});
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    fireEvent.click(screen.getByRole('button',{name:'查看设备'}));await screen.findByText(/synthetic laptop/);
    expect(screen.queryByRole('button',{name:'信任本设备'})).toBeNull();
    expect(screen.queryByRole('heading',{name:'注销账户'})).toBeNull();
  });

  it('trusts the current device with a proof bound to that device and the exact request body',async()=>{
    const calls:Call[]=[];let trusted=false;
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,options?:RequestInit)=>{
      const path=String(url);const body=options?.body?JSON.parse(String(options.body)):{};
      calls.push({path,body,headers:new Headers(options?.headers)});
      if(path.endsWith('/auth/session'))return Response.json(session);
      if(path.endsWith('/me/devices'))return Response.json({items:[device(trusted)],next_cursor:null});
      if(path.endsWith('/auth/reauth'))return Response.json({reauth_token:'r'.repeat(43),expires_at:'2026-12-10T00:10:00Z'});
      if(path.endsWith('/me/devices/trust')){trusted=true;return Response.json(device(true));}
      throw new Error('unexpected route '+path);
    }));
    const AuthWorkbench=await workbench({VITE_OFFLINE:'enabled'});
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    fireEvent.click(screen.getByRole('button',{name:'查看设备'}));await screen.findByText(/未信任/);
    enter('当前密码','synthetic-password');
    fireEvent.click(screen.getByRole('button',{name:'信任本设备'}));
    await screen.findByText('已信任本设备。');
    const reauth=calls.find(call=>call.path.endsWith('/auth/reauth'))!;
    const write=calls.find(call=>call.path.endsWith('/me/devices/trust'))!;
    const operation=reauth.body.operation as {purpose:string;target:{kind:string;id:string};candidate_parameters:{idempotency_key:string;body:unknown}};
    expect(operation.purpose).toBe('trustDevice');
    expect(operation.target).toEqual({kind:'device',id:session.device_id});
    expect(write.body).toEqual({device_name:'synthetic laptop',consent_version:'tbd03-20261209',trust_confirmed:true});
    expect(operation.candidate_parameters.body).toEqual(write.body);
    expect(write.headers.get('Idempotency-Key')).toBe(operation.candidate_parameters.idempotency_key);
  });

  it('erases the account only after the preview and acknowledgement, and keeps the session when the service is unavailable',async()=>{
    const calls:Call[]=[];let deletes=0;
    const preview={scope_type:'account',scope_id:user.id,revision:7,class_session_count:3,media_bytes:2_500_000,confirmation_token:'t'.repeat(43),expires_at:'2026-12-10T00:10:00Z',moved_class_sessions:[]};
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,options?:RequestInit)=>{
      const path=String(url);const body=options?.body?JSON.parse(String(options.body)):{};
      calls.push({path,body,headers:new Headers(options?.headers)});
      if(path.endsWith('/auth/session'))return Response.json(session);
      if(path.endsWith('/me/deletion-preview'))return Response.json(preview);
      if(path.endsWith('/auth/reauth'))return Response.json({reauth_token:'r'.repeat(43),expires_at:'2026-12-10T00:02:00Z'});
      if(path.endsWith('/me/delete')){deletes++;return Response.json({error:{code:'STORAGE_UNAVAILABLE'}},{status:503});}
      throw new Error('unexpected route '+path);
    }));
    const AuthWorkbench=await workbench({VITE_ACCOUNT_DELETION:'enabled'});
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    fireEvent.click(screen.getByRole('button',{name:'查看注销影响'}));
    await screen.findByText(/将停用 3 节课堂，删除 2.5 MB 媒体文件/);
    enter('当前密码','synthetic-password');
    const erase=screen.getByRole('button',{name:'注销账户'}) as HTMLButtonElement;
    expect(erase.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('我了解注销后无法恢复'));
    expect(erase.disabled).toBe(false);
    fireEvent.click(erase);
    await vi.waitFor(()=>expect(deletes).toBe(1));
    const reauth=calls.find(call=>call.path.endsWith('/auth/reauth'))!;
    const operation=reauth.body.operation as {purpose:string;target:{kind:string;id:string}};
    expect(operation.purpose).toBe('deleteAccount');
    expect(operation.target).toEqual({kind:'account',id:user.id});
    expect(calls.find(call=>call.path.endsWith('/me/delete'))!.body).toEqual({confirmation_token:preview.confirmation_token,base_revision:7});
    // Nothing was erased: the account stays signed in and the preview stays for another try.
    expect(screen.getByRole('heading',{name:user.email})).toBeDefined();
    expect(screen.getByRole('button',{name:'注销账户'})).toBeDefined();
  });
});

describe('INT-7 lost erasure answer',()=>{
  it('asks the server whether the session survived when the erasure answer is lost',async()=>{
    let sessionReads=0,deletes=0;
    const preview={scope_type:'account',scope_id:user.id,revision:7,class_session_count:0,media_bytes:0,confirmation_token:'t'.repeat(43),expires_at:'2026-12-10T00:10:00Z',moved_class_sessions:[]};
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      // The erasure committed: after it the cookie no longer names a session.
      if(path.endsWith('/auth/session'))return ++sessionReads===1||!deletes?Response.json(session):Response.json({error:{code:'UNAUTHENTICATED'}},{status:401});
      if(path.endsWith('/auth/csrf'))return Response.json({csrf_token:'e'.repeat(43),expires_at:'2026-12-11T00:00:00Z'});
      if(path.endsWith('/me/deletion-preview'))return Response.json(preview);
      if(path.endsWith('/auth/reauth'))return Response.json({reauth_token:'r'.repeat(43),expires_at:'2026-12-10T00:02:00Z'});
      if(path.endsWith('/me/delete')){deletes++;throw new TypeError('connection reset');}
      throw new Error('unexpected route '+path);
    }));
    const AuthWorkbench=await workbench({VITE_ACCOUNT_DELETION:'enabled'});
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    fireEvent.click(screen.getByRole('button',{name:'查看注销影响'}));await screen.findByText(/将停用 0 节课堂/);
    enter('当前密码','synthetic-password');fireEvent.click(screen.getByLabelText('我了解注销后无法恢复'));
    fireEvent.click(screen.getByRole('button',{name:'注销账户'}));
    await screen.findByRole('heading',{name:'登录课间'});
    expect(screen.queryByRole('heading',{name:user.email})).toBeNull();
    expect(sessionReads).toBeGreaterThan(1);
  });
});

describe('INT-7 offline windows',()=>{
  class FakeRuntime extends EventTarget {
    open:Array<{scope:'drafts'|'learning';expiresAt:number}>=[];
    unlocked:string[]=[];
    flushed=0;
    pending:Array<{reference:{objectId:string;operationId:string;objectType:string;generation:number};state:string;conflictId:null;error:null}>=[];
    windows(){return this.open;}
    snapshot(){return {unlocked:this.open.some(w=>w.scope==='drafts'),unlockedScopes:this.open.map(w=>w.scope),cursor:null,pending:this.pending};}
    async flush(){this.flushed++;this.pending=[];this.dispatchEvent(new Event('change'));}
    async unlock(){this.unlocked.push('drafts');this.open=[{scope:'drafts',expiresAt:Date.parse('2026-12-10T08:30:00')}];this.dispatchEvent(new Event('change'));}
    async unlockLearning(){this.unlocked.push('learning');}
    async listConflictDraftSources(){return [];}
  }
  it('unlocks one purpose, shows its own deadline, and warns before and after it closes',async()=>{
    const {OfflinePanel,OfflineNotice}=await import('../src/app/OfflinePanel');
    const {MemoryRouter}=await import('react-router');
    const runtime=new FakeRuntime();
    const view=(online:boolean)=>createElement(MemoryRouter,null,
      createElement(OfflineNotice,{runtime:runtime as never,accountPath:'/account/security'}),
      createElement(OfflinePanel,{runtime:runtime as never,online}));
    const {rerender}=render(view(false));
    enter('当前密码','synthetic-password');
    expect((screen.getByRole('button',{name:'解锁草稿'}) as HTMLButtonElement).disabled).toBe(true);
    rerender(view(true));
    fireEvent.click(screen.getByRole('button',{name:'解锁草稿'}));
    await screen.findByText('草稿已解锁。');
    expect(runtime.unlocked).toEqual(['drafts']);
    expect(screen.getByText(/08:30.*到期/)).toBeDefined();
    // The typed password does not stay in the field after use.
    expect((screen.getByLabelText('当前密码',{exact:true}) as HTMLInputElement).value).toBe('');
    runtime.dispatchEvent(new CustomEvent('expiring',{detail:{scope:'drafts'}}));
    await screen.findByText(/草稿的离线使用即将到期/);
    runtime.dispatchEvent(new CustomEvent('expired',{detail:{scope:'learning'}}));
    expect((await screen.findByRole('alert')).textContent).toMatch(/学习缓存的离线使用已到期/);
  });

  it('does not describe a revoked window as a successful reconnection',async()=>{
    const {OfflineNotice}=await import('../src/app/OfflinePanel');
    const {MemoryRouter}=await import('react-router');
    const runtime=new FakeRuntime();
    render(createElement(MemoryRouter,null,createElement(OfflineNotice,{runtime:runtime as never,accountPath:'/account/security'})));
    act(()=>{
      runtime.dispatchEvent(new Event('locked'));
      runtime.dispatchEvent(new CustomEvent('authority-changed',{detail:{hadAccess:true}}));
    });
    expect(screen.getByRole('alert').textContent).toContain('内容访问权限有变化');
    expect(screen.getByRole('alert').textContent).not.toContain('已重新联网');
  });

  it('sends what was saved offline right after drafts are unlocked, and says so when reconnecting locked it',async()=>{
    const {OfflinePanel,OfflineNotice}=await import('../src/app/OfflinePanel');
    const {MemoryRouter}=await import('react-router');
    const runtime=new FakeRuntime();
    runtime.pending=[{reference:{objectId:crypto.randomUUID(),operationId:crypto.randomUUID(),objectType:'personal_revision',generation:1},state:'local_only',conflictId:null,error:null}];
    render(createElement(MemoryRouter,null,
      createElement(OfflineNotice,{runtime:runtime as never,accountPath:'/account/security'}),
      createElement(OfflinePanel,{runtime:runtime as never,online:true})));
    // Reconnecting locks every window while a draft waits.
    runtime.dispatchEvent(new Event('change'));runtime.dispatchEvent(new Event('locked'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/离线保存的修改仍加密保留/);
    enter('当前密码','synthetic-password');
    fireEvent.click(screen.getByRole('button',{name:'解锁草稿'}));
    await screen.findByText(/离线保存的修改：1 条已提交。/);
    expect(runtime.flushed).toBe(1);
    // The acknowledged draft has left the queue, so the list is gone.
    expect(screen.queryByText(/个人稿 ·/)).toBeNull();
  });
});

describe('INT-7 review reader port',()=>{
  const documentId=crypto.randomUUID(),revisionId=crypto.randomUUID();
  const doc={id:documentId,revision:3,created_at:'2026-12-10T00:00:00Z',updated_at:'2026-12-10T00:00:00Z',class_session_id:crypto.randomUUID(),kind:'note',title:'Synthetic note',
    adopted_revision_id:revisionId,latest_personal_revision_id:null,candidate_revision_ids:[],understood:false,source_status:'unchanged'};
  const revision={id:revisionId,document_id:documentId,revision:1,kind:'personal',created_at:'2026-12-10T00:00:00Z',updated_at:'2026-12-10T00:00:00Z',
    parent_revision_id:null,source_snapshot_id:null,raw_output_ref:null,body_markdown:'SYNTHETIC BODY',structured_content:null,personal_note:''};
  class FakeRuntime extends EventTarget {
    stored=new Map<string,Uint8Array>();learning=true;
    snapshot(){return {unlocked:false,unlockedScopes:this.learning?['learning']:[],cursor:null,pending:[]};}
    reviewReference(id:string,content?:string|null){return this.learning?{scope:'learning',objectType:'review_document',objectId:id,revision:3,generation:1,contentRevisionId:content??revisionId,ancestry:{semesterId:null,courseId:null,classSessionId:null}}:null;}
    async cacheLearning(reference:{contentRevisionId:string},hydrate:()=>Promise<{bytes:Uint8Array}>){this.stored.set(reference.contentRevisionId,new Uint8Array((await hydrate()).bytes));}
    async readLearning(reference:{contentRevisionId:string}){const value=this.stored.get(reference.contentRevisionId);return value?new Uint8Array(value):null;}
  }
  it('keeps the shown revision while reachable and reads it back when the server is away',async()=>{
    const {useOfflineReview}=await import('../src/features/offline-review');
    const runtime=new FakeRuntime();
    function Probe(props:{reachable:boolean;loaded:boolean}){
      const copy=useOfflineReview(runtime as never,{documentId,document:props.loaded?doc as never:undefined,shown:props.loaded?revision as never:null,reachable:props.reachable,linkedRevision:null,missing:!props.loaded,listed:null} as never);
      return createElement('p',null,copy?`copy:${copy.revision.body_markdown}`:'no copy');
    }
    const {rerender}=render(createElement(Probe,{reachable:true,loaded:true}));
    await vi.waitFor(()=>expect(runtime.stored.has(revisionId)).toBe(true));
    expect(screen.getByText('no copy')).toBeDefined();
    rerender(createElement(Probe,{reachable:false,loaded:false}));
    await screen.findByText('copy:SYNTHETIC BODY');
    // A closed learning window takes the text off the screen.
    runtime.learning=false;runtime.dispatchEvent(new Event('change'));
    await screen.findByText('no copy');
  });
});

describe('INT-7 flush summary',()=>{
  it('counts only acknowledged rows as submitted',async()=>{
    const {flushSummary}=await import('../src/app/OfflinePanel');
    const row=(objectId:string,state='local_only',error:string|null=null)=>({reference:{objectId,operationId:objectId},state,error});
    const before={unlocked:true,pending:[row('a'),row('b'),row('c'),row('d')]};
    // 'a' was acknowledged and left the queue; the others report their own state.
    expect(flushSummary(before,{unlocked:true,pending:[row('b','conflict'),row('c','failed','VALIDATION_FAILED'),row('d')]})).toBe('离线保存的修改：1 条已提交；1 条有冲突，请在下方处理；1 条未被接受，内容仍加密保留；1 条尚未确认，内容仍加密保留，稍后会再试。');
    expect(flushSummary({unlocked:true,pending:[row('c')]},{unlocked:true,pending:[row('c','failed','VALIDATION_FAILED')]})).not.toMatch(/已提交/);
    // A lost answer or an unavailable receipt lookup says nothing about the server: the write awaits confirmation.
    for (const error of [null,'RESULT_UNKNOWN','STORAGE_UNAVAILABLE','PENDING'])
      expect(flushSummary({unlocked:true,pending:[row('e')]},{unlocked:true,pending:[row('e','failed',error)]})).toBe('离线保存的修改：1 条尚未确认，内容仍加密保留，稍后会再试。');
    // Rows cleared because drafts locked are not submissions.
    expect(flushSummary(before,{unlocked:false,pending:[]})).toMatch(/提交结果尚未确认/);
  });
});

describe('INT-7 reader refusal',()=>{
  it('drops the document grants and shows no cached copy after the server refuses it',async()=>{
    const {useOfflineReview}=await import('../src/features/offline-review');
    const revoked:string[]=[];
    const runtime=Object.assign(new EventTarget(),{
      snapshot:()=>({unlocked:false,unlockedScopes:['learning'],cursor:null,pending:[]}),
      reviewReference:()=>({scope:'learning',objectType:'review_document',objectId:'d',revision:1,generation:2,contentRevisionId:'r',ancestry:{semesterId:null,courseId:null,classSessionId:null}}),
      readLearning:async()=>new TextEncoder().encode(JSON.stringify({document:{id:'d'},revision:{id:'r',body_markdown:'SECRET'}})),
      revokeDocument:(id:string)=>{revoked.push(id);},
      rememberDefaultRevision:()=>undefined,cacheLearning:async()=>undefined,
    });
    function Probe(){const copy=useOfflineReview(runtime as never,{documentId:'d',document:undefined,shown:null,reachable:false,denied:true,linkedRevision:null,openingRevisionId:null,missing:true,listed:null});return createElement('p',null,copy?'copy':'no copy');}
    render(createElement(Probe));
    await vi.waitFor(()=>expect(revoked).toEqual(['d']));
    expect(screen.getByText('no copy')).toBeDefined();
  });
});

describe('INT-7b displayed copy after a restore refusal',()=>{
  it('leaves the screen in the same render as the refusal, and comes back only if it can be read again',async()=>{
    const {useOfflineReview}=await import('../src/features/offline-review');
    let revocations:Record<string,number>={},readable=true;
    const runtime=Object.assign(new EventTarget(),{
      snapshot:()=>({unlocked:false,unlockedScopes:['learning'],cursor:null,pending:[],revocations}),
      reviewReference:()=>({scope:'learning',objectType:'review_document',objectId:'d',revision:1,generation:2,contentRevisionId:'r',ancestry:{semesterId:null,courseId:null,classSessionId:null}}),
      readLearning:async()=>{if(!readable)throw new Error('AUTHORITY_UNAVAILABLE');return new TextEncoder().encode(JSON.stringify({document:{id:'d'},revision:{id:'r',body_markdown:'SECRET'}}));},
      revokeDocument:()=>undefined,rememberDefaultRevision:()=>undefined,cacheLearning:async()=>undefined,listedRevisions:()=>undefined,
    });
    const shown:string[]=[];
    function Probe(){const copy=useOfflineReview(runtime as never,{documentId:'d',document:undefined,shown:null,reachable:false,denied:false,linkedRevision:null,openingRevisionId:null,missing:true,listed:null});
      const text=copy?`copy@${revocations.d??0}`:'no copy';shown.push(text);return createElement('p',null,text);}
    render(createElement(Probe));
    await screen.findByText('copy@0');
    // A refusal of another document changes nothing here.
    revocations={other:1};act(()=>{runtime.dispatchEvent(new Event('change'));});
    expect(screen.getByText('copy@0')).toBeDefined();
    readable=false;revocations={other:1,d:1};act(()=>{runtime.dispatchEvent(new Event('change'));});
    expect(screen.getByText('no copy')).toBeDefined();
    await new Promise(resolve=>setTimeout(resolve,0));
    expect(screen.getByText('no copy')).toBeDefined();
    // No render ever paired the old copy with the new count.
    expect(shown).not.toContain('copy@1');
  });
});

describe('INT-7 reader decisions',()=>{
  it('withholds the cached copy when either read is refused, but not after a transport failure',async()=>{
    const {readerDenied}=await import('../src/features/offline-review');
    const network={kind:'network'},refused={kind:'http',status:403};
    const transport=(error:unknown)=>(error as {kind?:string}).kind==='network';
    const ok={isError:false,error:null},down={isError:true,error:network},no={isError:true,error:refused};
    expect(readerDenied([down,down],transport)).toBe(false);
    expect(readerDenied([down,no],transport)).toBe(true);
    expect(readerDenied([no,ok],transport)).toBe(true);
    expect(readerDenied([ok,ok],transport)).toBe(false);
  });
  it('saves only a changed draft on the user\'s behalf, and on the offline copy also before learning closes',async()=>{
    const {autoQueueOn}=await import('../src/features/offline-review');
    const draft={fromCopy:false,canQueue:true,body:'edited',untouched:false,pending:false};
    expect(autoQueueOn('drafts',draft)).toBe(true);
    expect(autoQueueOn('learning',draft)).toBe(false);
    expect(autoQueueOn('learning',{...draft,fromCopy:true})).toBe(true);
    expect(autoQueueOn('drafts',{...draft,untouched:true})).toBe(false);
    expect(autoQueueOn('drafts',{...draft,body:'  '})).toBe(false);
    expect(autoQueueOn('drafts',{...draft,canQueue:false})).toBe(false);
    expect(autoQueueOn('drafts',{...draft,pending:true})).toBe(false);
  });
  it('reads the cached copy through any spelling of the document UUID',async()=>{
    const {useOfflineReview}=await import('../src/features/offline-review');
    const lower='abcdef00-0000-4000-8000-000000000001',revisionId='abcdef00-0000-4000-8000-000000000002';
    const revoked:string[]=[];
    const runtime=Object.assign(new EventTarget(),{
      snapshot:()=>({unlocked:false,unlockedScopes:['learning'],cursor:null,pending:[]}),
      reviewReference:(id:string)=>({scope:'learning',objectType:'review_document',objectId:id,revision:1,generation:2,contentRevisionId:revisionId,ancestry:{semesterId:null,courseId:null,classSessionId:null}}),
      readLearning:async()=>new TextEncoder().encode(JSON.stringify({document:{id:lower,kind:'note'},revision:{id:revisionId,body_markdown:'BODY'}})),
      revokeDocument:(id:string)=>{revoked.push(id);},
      rememberDefaultRevision:()=>undefined,cacheLearning:async()=>undefined,
    });
    function Probe(props:{denied:boolean}){const copy=useOfflineReview(runtime as never,{documentId:lower.toUpperCase(),document:undefined,shown:null,reachable:false,denied:props.denied,linkedRevision:null,openingRevisionId:null,missing:true,listed:null});return createElement('p',null,copy?'copy':'no copy');}
    const {rerender}=render(createElement(Probe,{denied:false}));
    await screen.findByText('copy');
    rerender(createElement(Probe,{denied:true}));
    await vi.waitFor(()=>expect(revoked).toEqual([lower]));
    expect(screen.getByText('no copy')).toBeDefined();
  });
});
