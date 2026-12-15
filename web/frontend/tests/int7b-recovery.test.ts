// @vitest-environment jsdom
import {createElement} from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router';

const user={id:crypto.randomUUID(),revision:1,created_at:'2026-12-11T00:00:00Z',updated_at:'2026-12-11T00:00:00Z',email:'synthetic@example.test',nickname:'',school:'',major:'',role:'student',status:'active',mfa_enabled:false};
const session={user,session_id:crypto.randomUUID(),device_id:crypto.randomUUID(),csrf_token:'c'.repeat(43)} as never;
const key=(over:Record<string,unknown>={})=>({key_id:crypto.randomUUID(),source_device_id:crypto.randomUUID(),source_device_name:'旧笔记本',scope:'drafts',class_session_id:null,key_version:1,
  created_at:'2026-12-01T00:00:00Z',reason:'session_ended',superseded_at:'2026-12-10T00:00:00Z',destroy_at:'2027-06-08T00:00:00Z',reported_pending:null,requires_new_login:false,...over});
const leftover=(source:ReturnType<typeof key>,items=2)=>({deviceId:source.source_device_id,keyId:source.key_id,scope:source.scope,items,lastUsedAt:Date.parse('2026-12-10T00:00:00Z')});

const port=vi.hoisted(()=>({keys:[] as unknown[],local:[] as unknown[],disabled:false,opened:[] as unknown[],removed:[] as unknown[],next:{} as Record<string,unknown>}));
vi.mock('../src/sync/historical-recovery',()=>{
  class HistoricalRecovery extends EventTarget {
    state={unlocked:false,unlockedScopes:[] as string[],cursor:null,pending:[] as Array<{reference:Record<string,unknown>;state:string;error:null;conflictId:null}>};
    calls:unknown[][]=[];left=2;exportedAll=false;closed=false;
    constructor(_auth:unknown,readonly source:unknown){super();port.opened.push(this);Object.assign(this,port.next);}
    snapshot(){return structuredClone(this.state);}
    async unlock(...args:unknown[]){this.calls.push(['unlock',...args]);this.state.unlocked=true;
      this.state.pending=['a','b'].map(id=>({reference:{objectId:id,operationId:id,objectType:undefined,generation:1},state:'local_only',error:null,conflictId:null}));}
    async confirmOnly(...args:unknown[]){this.calls.push(['confirmOnly',...args]);}
    async flush(){this.calls.push(['flush']);this.state.pending=this.state.pending.slice(1).map(row=>({...row,state:'conflict'}));this.left=1;this.dispatchEvent(new Event('change'));}
    async exportText(){this.calls.push(['export']);this.exportedAll=true;return {items:[{id:'b',title:'个人稿',text:'正文'}],withheld:0};}
    async remaining(){return {items:this.left,unexported:this.exportedAll?0:this.left};}
    async moveDraft(...args:unknown[]){this.calls.push(['move',...args]);this.state.pending=[];this.left=0;this.dispatchEvent(new Event('change'));}
    async finish(outcome:string){this.calls.push(['finish',outcome]);port.keys=[];port.local=[];this.dispatchEvent(new Event('locked'));}
    lockNow(){this.state.unlocked=false;this.dispatchEvent(new Event('locked'));}
    close(){this.closed=true;}
  }
  return {HistoricalRecovery,
    listRecoverableKeys:async()=>{if(port.disabled)throw Object.assign(new Error(),{code:'SERVICE_DISABLED'});return port.keys;},
    listLeftovers:async()=>port.local,
    removeLeftover:async(...args:unknown[])=>{port.removed.push(args);port.local=[];}};
});
class Offline extends EventTarget {
  unlocked=false;flushed=0;
  snapshot(){return {unlocked:this.unlocked,unlockedScopes:[],cursor:null,pending:[]};}
  async flush(){this.flushed++;}
}
type Fake={calls:unknown[][];closed:boolean;lockNow():void};
const opened=()=>port.opened.at(-1) as unknown as Fake;
async function panel(offline=new Offline(),online=true) {
  const {RecoveryPanel}=await import('../src/app/RecoveryPanel');
  render(createElement(MemoryRouter,null,createElement(RecoveryPanel,{client:{} as never,session,offline:offline as never,online,recordingRevision:0})));
  return offline;
}
const button=(name:string)=>screen.getByRole('button',{name}) as HTMLButtonElement;
const identify=()=>{fireEvent.change(screen.getByLabelText('取回内容用的当前密码'),{target:{value:'synthetic-password'}});
  fireEvent.click(screen.getByLabelText('我确认处理自己之前登录留下的内容'));};

beforeEach(()=>{vi.stubGlobal('crypto',webcrypto);Object.assign(port,{keys:[],local:[],disabled:false,opened:[],removed:[],next:{}});
  vi.stubGlobal('URL',Object.assign(URL,{createObjectURL:()=>'blob:synthetic',revokeObjectURL:()=>undefined}));});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

describe('INT-7b recovery of earlier sign-ins',()=>{
  it('offers only same-browser drafts in Alpha and requires confirmation, password and configured MFA',async()=>{
    const {RecoveryPanel}=await import('../src/app/RecoveryPanel');
    const here=key(),away=key({source_device_name:'其他浏览器'}),audio=key({scope:'recording_recovery',source_device_name:'历史录音'}),
      learning=key({scope:'learning',source_device_name:'历史学习'}),mismatch=key({source_device_name:'错误来源'});
    port.keys=[here,away,audio,learning,mismatch];
    port.local=[leftover(here),leftover(audio),leftover(learning),{...leftover(mismatch),deviceId:crypto.randomUUID()}];
    const mfaSession={user:{...user,mfa_enabled:true},device_id:crypto.randomUUID()};
    render(createElement(MemoryRouter,null,createElement(RecoveryPanel,{client:{} as never,session:mfaSession as never,
      offline:new Offline() as never,online:true,localDraftsOnly:true,recordingRevision:0})));
    await screen.findByText(/这里只能取回此账号/);
    expect(document.body.textContent).not.toMatch(/其他浏览器|历史录音|历史学习|错误来源|待上传录音|从本浏览器删除/);
    expect(button('打开').disabled).toBe(true);
    identify();
    expect(button('打开').disabled).toBe(true);
    const code=screen.getByLabelText('取回内容用的验证码（如已开启）');
    fireEvent.change(code,{target:{value:'12345'}});
    expect(button('打开').disabled).toBe(true);
    expect(port.opened).toEqual([]);
    fireEvent.change(code,{target:{value:'123456'}});
    fireEvent.click(button('打开'));
    await screen.findByText('已打开，最多可查看 30 分钟。');
    expect(opened().calls).toEqual([['unlock','synthetic-password','123456']]);
  });

  it('counts only local drafts in the Alpha reminder',async()=>{
    const {LeftoverNotice}=await import('../src/app/RecoveryPanel');
    port.local=[leftover(key(),1),leftover(key({scope:'recording_recovery'}),4),leftover(key({scope:'learning'}),3)];
    render(createElement(MemoryRouter,null,createElement(LeftoverNotice,{session,accountPath:'/account/security',localDraftsOnly:true})));
    await screen.findByText(/1 条未提交的草稿/);
    expect(document.body.textContent).not.toMatch(/录音|7 天/);
  });

  it('opens only after the password and the confirmation, submits on request, and keeps content until the user decides',async()=>{
    const source=key();port.keys=[source];port.local=[leftover(source)];
    await panel();
    await screen.findByText(/本浏览器 2 条/);
    expect(button('打开').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('取回内容用的当前密码'),{target:{value:'synthetic-password'}});
    expect(button('打开').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('我确认处理自己之前登录留下的内容'));
    fireEvent.click(button('打开'));
    await screen.findByText('已打开，最多可查看 30 分钟。');
    // Opening sends nothing.
    expect(opened().calls).toEqual([['unlock','synthetic-password',undefined]]);
    fireEvent.click(button('提交全部'));
    await screen.findByText('离线保存的修改：1 条已提交；1 条有冲突，请在下方处理。');
    expect(screen.queryByRole('button',{name:'完成'})).toBeNull();
    expect(opened().calls.some(call=>call[0]==='finish')).toBe(false);
  });

  it('clears the browser after an export only once the user confirmed the file',async()=>{
    const source=key();port.keys=[source];port.local=[leftover(source)];
    await panel();await screen.findByText(/本浏览器 2 条/);identify();fireEvent.click(button('打开'));
    await screen.findByText('已打开，最多可查看 30 分钟。');
    fireEvent.click(button('导出为文件'));
    await screen.findByText(/已生成包含 1 条内容的文件/);
    expect(button('清除本浏览器里的旧内容').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('我已打开导出的文件，确认内容完整'));
    fireEvent.click(button('清除本浏览器里的旧内容'));
    await screen.findByText('已记录为导出，本浏览器里的旧内容已清除。');
    expect(opened().calls.at(-1)).toEqual(['finish','exported']);
  });

  it('asks twice before giving content up, also for content in another browser',async()=>{
    const here=key(),away=key({source_device_name:'图书馆电脑'});port.keys=[here,away];port.local=[leftover(here)];
    await panel();await screen.findByText(/内容不在这个浏览器里/);identify();
    fireEvent.click(button('放弃'));
    expect(port.opened).toEqual([]);
    fireEvent.click(button('确认放弃，无法找回'));
    await screen.findByText('已放弃，不会再提醒。');
    expect(opened().calls).toEqual([['confirmOnly','synthetic-password',undefined],['finish','abandoned']]);
    expect(opened().closed).toBe(true);
  });

  it('moves a conflict into this device only while its drafts are unlocked',async()=>{
    const source=key();port.keys=[source];port.local=[leftover(source)];
    const offline=await panel();await screen.findByText(/本浏览器 2 条/);identify();fireEvent.click(button('打开'));
    await screen.findByText('已打开，最多可查看 30 分钟。');fireEvent.click(button('提交全部'));
    await screen.findByText(/处理冲突需要先信任本设备并解锁草稿/);
    act(()=>{offline.unlocked=true;offline.dispatchEvent(new Event('change'));});
    fireEvent.click(await screen.findByRole('button',{name:'移到本设备处理冲突'}));
    await screen.findByText('已移到本设备，请在“离线使用”里继续处理。');
    expect(offline.flushed).toBe(1);
    fireEvent.click(await screen.findByRole('button',{name:'完成'}));
    await screen.findByText('已处理完毕，本浏览器里的旧内容已清除。');
    expect(opened().calls.at(-1)).toEqual(['finish','synced']);
  });

  it('says why a key cannot be opened: a login from before the end, recordings, a closed window, a disabled service',async()=>{
    const early=key({requires_new_login:true}),recording=key({scope:'recording_recovery',class_session_id:crypto.randomUUID(),capture_epoch_id:crypto.randomUUID()});
    port.keys=[early,recording];port.local=[leftover(early),leftover(recording)];
    await panel();await screen.findByText(/需要先退出并重新登录一次/);
    expect(screen.getByText(/请在“待上传录音”中单独验证/)).toBeDefined();
    expect(screen.queryByRole('button',{name:'打开'})).toBeNull();
    cleanup();
    const source=key();port.keys=[source];port.local=[leftover(source)];
    await panel();await screen.findByText(/本浏览器 2 条/);identify();fireEvent.click(button('打开'));
    await screen.findByText('已打开，最多可查看 30 分钟。');
    act(()=>opened().lockNow());
    await screen.findByRole('button',{name:'打开'});
    expect(screen.queryByRole('button',{name:'提交全部'})).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('恢复窗口已关闭，内容仍加密保留在本浏览器。');
    cleanup();
    port.disabled=true;
    await panel();await screen.findByText('此部署未开启恢复，下面的内容暂时无法打开。');
    // The server was not asked about the key, so nothing suggests deleting the ciphertext.
    expect(screen.queryByRole('button',{name:'从本浏览器删除'})).toBeNull();
  });

  it('does not show a window as open when it closed before the page could listen',async()=>{
    const source=key();port.keys=[source];port.local=[leftover(source)];
    // Unlocked, then locked again (a reconnect) before React has run the panel's effects.
    port.next={unlock:async()=>undefined};
    await panel();await screen.findByText(/本浏览器 2 条/);identify();fireEvent.click(button('打开'));
    await screen.findByText('恢复窗口已关闭，内容仍加密保留在本浏览器。');
    await screen.findByRole('button',{name:'打开'});
    expect(screen.queryByRole('button',{name:'提交全部'})).toBeNull();
  });

  it('closes the window when the service comes back, also without a browser online event',async()=>{
    const {RecoveryPanel}=await import('../src/app/RecoveryPanel');
    const source=key();port.keys=[source];port.local=[leftover(source)];
    const offline=new Offline();
    const view=(online:boolean)=>createElement(MemoryRouter,null,createElement(RecoveryPanel,{client:{} as never,session,offline:offline as never,online,recordingRevision:0}));
    const {rerender}=render(view(true));await screen.findByText(/本浏览器 2 条/);identify();fireEvent.click(button('打开'));
    await screen.findByText('已打开，最多可查看 30 分钟。');
    rerender(view(false));
    expect(button('导出为文件')).toBeDefined();
    rerender(view(true));
    await screen.findByText('恢复窗口已关闭，内容仍加密保留在本浏览器。');
    expect(screen.queryByRole('button',{name:'导出为文件'})).toBeNull();
    expect((opened() as unknown as {state:{unlocked:boolean}}).state.unlocked).toBe(false);
  });

  it('closes historical access on a workspace revocation and refuses a stale export',async()=>{
    const source=key();port.keys=[source];port.local=[leftover(source)];
    const offline=await panel();
    const save=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>undefined);
    try{
      port.next={exportText:async()=>{
        offline.dispatchEvent(new Event('authority-changed'));
        return {items:[{id:'b',title:'个人稿',text:'正文'}],withheld:0};
      }};
      await screen.findByText(/本浏览器 2 条/);identify();fireEvent.click(button('打开'));
      await screen.findByText('已打开，最多可查看 30 分钟。');
      await act(async()=>{fireEvent.click(button('导出为文件'));});
      await screen.findByRole('button',{name:'打开'});
      expect(save).not.toHaveBeenCalled();
      expect(opened().closed).toBe(true);
      expect(port.removed).toEqual([]);
    }finally{save.mockRestore();}
  });

  it('invalidates a historical unlock still pending on workspace revocation',async()=>{
    const source=key();port.keys=[source];port.local=[leftover(source)];
    port.next={unlock:()=>new Promise<void>(()=>undefined)};
    const offline=await panel();await screen.findByText(/本浏览器 2 条/);identify();fireEvent.click(button('打开'));
    const locked=vi.fn();(opened() as unknown as EventTarget).addEventListener('locked',locked);
    act(()=>{offline.dispatchEvent(new Event('authority-changed'));});
    expect(locked).toHaveBeenCalledTimes(1);
  });

  it('locks a recovery whose unlock spans an outage',async()=>{
    const {RecoveryPanel}=await import('../src/app/RecoveryPanel');
    const source=key();port.keys=[source];port.local=[leftover(source)];
    port.next={unlock:()=>new Promise<void>(()=>undefined)};
    const offline=new Offline();
    const view=(online:boolean)=>createElement(MemoryRouter,null,createElement(RecoveryPanel,{client:{} as never,session,offline:offline as never,online,recordingRevision:0}));
    const {rerender}=render(view(true));await screen.findByText(/本浏览器 2 条/);identify();fireEvent.click(button('打开'));
    const locked=vi.fn();(opened() as unknown as EventTarget).addEventListener('locked',locked);
    rerender(view(false));expect(locked).not.toHaveBeenCalled();
    rerender(view(true));expect(locked).toHaveBeenCalledTimes(1);
  });

  it('closes a recovery that is still unlocking when the page goes away',async()=>{
    const source=key();port.keys=[source];port.local=[leftover(source)];
    let answer=()=>undefined as void;
    port.next={unlock:()=>new Promise<void>(resolve=>{answer=resolve;})};
    await panel();await screen.findByText(/本浏览器 2 条/);identify();fireEvent.click(button('打开'));
    expect(opened().closed).toBe(false);
    cleanup();
    expect(opened().closed).toBe(true);
    await act(async()=>{answer();await Promise.resolve();});
    expect(opened().closed).toBe(true);
  });

  it('deletes unlisted ciphertext only after a second confirmation, and shows nothing when nothing was left',async()=>{
    const gone=key();port.local=[leftover(gone,3)];
    await panel();await screen.findByText(/服务端没有列出它的密钥/);
    fireEvent.click(button('从本浏览器删除'));expect(port.removed).toEqual([]);
    fireEvent.click(button('确认删除，无法找回'));
    await screen.findByText('已从本浏览器删除。');
    expect(port.removed).toHaveLength(1);
    expect(screen.queryByRole('heading',{name:'上次登录留下的内容'})).toBeNull();
  });

  it('mentions leftover content on every page but the account page',async()=>{
    const source=key();port.local=[leftover(source)];
    const {LeftoverNotice}=await import('../src/app/RecoveryPanel');
    const at=(path:string)=>render(createElement(MemoryRouter,{initialEntries:[path]},createElement(LeftoverNotice,{session,accountPath:'/account/security'})));
    at('/');await screen.findByText(/留下 2 条未提交的内容/);cleanup();
    at('/account/security');await act(async()=>{await Promise.resolve();});
    expect(screen.queryByText(/未提交的内容/)).toBeNull();
  });
});

describe('INT-7b pending report',()=>{
  it('reports an empty queue when drafts are unlocked, and reports again only after a change',async()=>{
    const {AuthenticatedOfflineSync}=await import('../src/sync/authenticated-sync');
    const {OfflineSyncRuntime}=await import('../src/sync/runtime');
    const sent:unknown[]=[];const keyId=crypto.randomUUID();let stored:unknown[]=[];
    const auth={subscribeSession:(listener:(value:unknown)=>void)=>{listener(session);return ()=>undefined;},bootstrap:async()=>session,
      request:async(path:string,body:unknown)=>{sent.push([path,body]);return body;}};
    const runtime=new AuthenticatedOfflineSync(auth as never,{enabled:true});
    // An empty queue restores nothing, so the runtime itself announces no change here.
    const unlock=vi.spyOn(OfflineSyncRuntime.prototype,'unlock').mockImplementation(async function(this:unknown){(this as {unlocked:boolean}).unlocked=true;});
    Object.assign((runtime as unknown as {cache:object}).cache,{openKeyId:()=>keyId,pendingDraftReferences:async()=>stored});
    const body=(pending_items:number)=>['/me/cache-pending',{device_id:(session as {device_id:string}).device_id,key_id:keyId,pending_items}];
    try {
      await runtime.unlock('synthetic-password');
      await vi.waitFor(()=>expect(sent).toEqual([body(0)]));
      runtime.dispatchEvent(new Event('change'));
      await new Promise(resolve=>setTimeout(resolve,0));
      expect(sent).toEqual([body(0)]);
      stored=[{}];runtime.dispatchEvent(new Event('change'));
      await vi.waitFor(()=>expect(sent).toEqual([body(0),body(1)]));
    } finally {unlock.mockRestore();runtime.close();}
  });
});

describe('INT-7b recoverable key list',()=>{
  it('reads every page once',async()=>{
    const {listRecoverableKeys}=await vi.importActual<typeof import('../src/sync/historical-recovery')>('../src/sync/historical-recovery');
    const first=key(),second=key();const paths:string[]=[];
    const request=async(path:string)=>{paths.push(path);return path.includes('cursor=')?{items:[first,second],next_cursor:null}:{items:[first],next_cursor:'n&1'};};
    expect((await listRecoverableKeys({request} as never)).map(value=>value.key_id)).toEqual([first.key_id,second.key_id]);
    expect(paths).toEqual(['/me/cache-recovery?limit=100','/me/cache-recovery?limit=100&cursor=n%261']);
  });
});
