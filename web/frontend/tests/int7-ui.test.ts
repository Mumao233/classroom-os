// @vitest-environment jsdom
import {createElement} from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {render,screen,fireEvent,cleanup} from '@testing-library/react';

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
beforeEach(()=>{vi.stubGlobal('crypto',webcrypto);});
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
    await screen.findByText(/将删除 3 节课堂和 2.5 MB 媒体文件/);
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

describe('INT-7 offline windows',()=>{
  class FakeRuntime extends EventTarget {
    open:Array<{scope:'drafts'|'learning';expiresAt:number}>=[];
    unlocked:string[]=[];
    windows(){return this.open;}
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
});
