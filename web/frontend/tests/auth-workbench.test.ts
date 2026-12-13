// @vitest-environment jsdom
import {createElement} from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {render,screen,fireEvent,waitFor,cleanup} from '@testing-library/react';
import AuthWorkbench from '../src/app/AuthWorkbench';

const csrf='c'.repeat(43), anonymous='e'.repeat(43);
const user={id:crypto.randomUUID(),revision:1,created_at:'2026-11-10T00:00:00Z',updated_at:'2026-11-10T00:00:00Z',email:'synthetic@example.test',nickname:'',school:'',major:'',role:'student',status:'active',mfa_enabled:false};
const session={user,session_id:crypto.randomUUID(),device_id:crypto.randomUUID(),csrf_token:csrf};
const unauthenticated=()=>Response.json({error:{code:'UNAUTHENTICATED'}},{status:401});
const bootstrap=(value=anonymous)=>Response.json({csrf_token:value,expires_at:'2026-11-12T00:00:00Z'});
const enter=(label:string,value:string)=>fireEvent.change(screen.getByLabelText(label,{exact:true}),{target:{value}});
beforeEach(()=>{vi.stubGlobal('indexedDB',{databases:async()=>[]});});
afterEach(()=>{cleanup();vi.unstubAllGlobals();history.replaceState(null,'','/');});

describe('authentication UI context recovery',()=>{
  it.each([false,true])('checks a sensitive 403, cookie missing=%s',async(missing)=>{
    let sessionReads=0,writes=0,probes=0;
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return ++sessionReads===1||!missing?Response.json(session):unauthenticated();
      if(path.endsWith('/auth/csrf')){probes++;return bootstrap(missing?anonymous:csrf);}
      writes++;return Response.json({error:{code:'FORBIDDEN'}},{status:403});
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    enter('当前密码','synthetic-password');enter('新密码','synthetic-new-password');
    fireEvent.click(screen.getByRole('button',{name:'更改密码',exact:true}));
    if(missing){await screen.findByRole('heading',{name:'登录课间'});expect(screen.queryByRole('heading',{name:user.email})).toBeNull();}
    else {await screen.findByText('当前操作未获授权，请刷新页面后重试。');expect(screen.getByRole('heading',{name:user.email})).toBeDefined();}
    expect(writes).toBe(1);expect(probes).toBe(missing?2:1);
  });
  it('offers to abandon a recovery flow whose receiver key was lost on reload',async()=>{
    const recoveryCsrf='r'.repeat(43);const abandoned:string[]=[];let logins=0;
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,options?:RequestInit)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return unauthenticated();
      // A fresh page: the HttpOnly recovery cookie survives, the memory-only key does not.
      if(path.endsWith('/auth/csrf'))return abandoned.length?bootstrap():Response.json({csrf_token:recoveryCsrf,expires_at:'2026-11-12T00:00:00Z',receiver_challenge:'b'.repeat(43)});
      if(path.endsWith('/auth/logout')){abandoned.push(new Headers(options?.headers).get('X-CSRF-Token')??'');return Response.json({});}
      if(path.endsWith('/auth/login')){logins++;return Response.json({error:{code:'FORBIDDEN'}},{status:403});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:'有未完成的验证器更换'});
    // No login form is offered while every login would be refused, and nothing is abandoned unasked.
    expect(screen.queryByLabelText('密码')).toBeNull();expect(abandoned).toEqual([]);
    fireEvent.click(screen.getByRole('button',{name:'放弃并重新登录'}));
    await screen.findByRole('heading',{name:'登录课间'});
    expect(abandoned).toEqual([recoveryCsrf]);expect(logins).toBe(0);expect(screen.getByLabelText('密码')).toBeDefined();
  });
  it.each(['mfa','recovery'] as const)('can explicitly restart a rejected %s flow even when preauth CSRF stays valid',async(mode)=>{
    vi.stubGlobal('crypto',webcrypto);
    let logins=0,mfaWrites=0;const first=crypto.randomUUID(),second=crypto.randomUUID();
    const challenges:string[]=[];const abandoned:string[]=[];const recoveryCsrf='r'.repeat(43);
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,options?:RequestInit)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return unauthenticated();
      // Until the server abandons the flow, the HttpOnly recovery cookie keeps bootstrap in recovery scope.
      if(path.endsWith('/auth/csrf'))return bootstrap(mode==='recovery'&&mfaWrites>0&&!abandoned.length?recoveryCsrf:anonymous);
      if(path.endsWith('/auth/logout')){abandoned.push(new Headers(options?.headers).get('X-CSRF-Token')??'');return Response.json({});}
      if(path.endsWith('/auth/login')){logins++;return Response.json({state:'mfa_required',challenge_id:logins===1?first:second,user:null,device_id:null,csrf_token:null,receiver_challenge:'b'.repeat(43)});}
      if(path.endsWith('/auth/login/mfa')){
        mfaWrites++;challenges.push(JSON.parse(String(options?.body)).challenge_id);
        if(mode==='mfa')return unauthenticated();
        return Response.json({state:'recovery_required',challenge_id:null,user:null,device_id:null,csrf_token:null,recovery:{flow_id:crypto.randomUUID(),scope:'mfa_rebind',state:'pending',expires_at:'2026-11-12T00:00:00Z',csrf_token:recoveryCsrf,receiver_challenge:'b'.repeat(43)}});
      }
      if(path.endsWith('/auth/recovery/enroll'))return unauthenticated();
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:'登录课间'});
    const login=async()=>{enter('邮箱',user.email);enter('密码','synthetic-password');fireEvent.click(screen.getByRole('button',{name:'继续',exact:true}));await screen.findByRole('heading',{name:'验证登录'});};
    await login();
    if(mode==='recovery')fireEvent.click(screen.getByLabelText('使用恢复码'));
    enter(mode==='recovery'?'恢复码':'验证器验证码',mode==='recovery'?'synthetic-recovery':'123456');
    fireEvent.click(screen.getByRole('button',{name:'验证',exact:true}));
    if(mode==='recovery'){
      await screen.findByRole('heading',{name:'更换验证器'});enter('再次验证当前密码','synthetic-password');
      fireEvent.click(screen.getByRole('button',{name:'生成新验证器'}));
    }
    await screen.findByText(/凭据无效或已过期/);
    expect(mfaWrites).toBe(1);expect(challenges).toEqual([first]);
    fireEvent.click(screen.getByRole('button',{name:'重新开始登录'}));
    await screen.findByRole('heading',{name:'登录课间'});expect((screen.getByLabelText('密码') as HTMLInputElement).value).toBe('');
    // Leaving recovery must end the server-side flow with the recovery-scoped CSRF; plain MFA has nothing to abandon.
    expect(abandoned).toEqual(mode==='recovery'?[recoveryCsrf]:[]);
    await login();expect(logins).toBe(2);expect(mfaWrites).toBe(1);
    expect(screen.queryByRole('heading',{name:'更换验证器'})).toBeNull();
    // A second explicit submission must use the newly issued challenge.
    enter('验证器验证码','234567');fireEvent.click(screen.getByRole('button',{name:'验证',exact:true}));
    await waitFor(()=>expect(challenges).toEqual([first,second]));
  });
});

describe('authentication UI outcomes that must not be lost or misreported',()=>{
  const reauth=()=>Response.json({reauth_token:'p'.repeat(43),expires_at:'2026-11-12T00:00:00Z'});
  it('keeps once-only recovery codes hidden across a failed bootstrap, reconnect and MFA retry',async()=>{
    const fresh={...session,user:{...user,mfa_enabled:true},session_id:crypto.randomUUID(),device_id:crypto.randomUUID(),csrf_token:'f'.repeat(43)};
    let online=false,verified=false,attempts=0,issues=0;
    const codes=['k'.repeat(43),'m'.repeat(43)];const enrollment=crypto.randomUUID();let confirmed=false;
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      // The server has committed and ended the session; the next request never arrives.
      if(confirmed&&!online&&(path.endsWith('/auth/session')||path.endsWith('/auth/csrf')))throw new TypeError('synthetic network failure');
      if(confirmed&&path.endsWith('/auth/session'))return verified?Response.json(fresh):unauthenticated();
      if(path.endsWith('/auth/csrf'))return bootstrap(verified?fresh.csrf_token:anonymous);
      if(path.endsWith('/auth/login'))return Response.json({state:'mfa_required',challenge_id:crypto.randomUUID(),user:null,device_id:null,csrf_token:null,receiver_challenge:'v'.repeat(43)});
      if(path.endsWith('/auth/login/mfa')){
        if(++attempts===1)return unauthenticated();
        verified=true;
        return Response.json({state:'authenticated',challenge_id:null,user:fresh.user,device_id:fresh.device_id,csrf_token:fresh.csrf_token});
      }
      if(path.endsWith('/auth/session'))return Response.json(session);
      if(path.endsWith('/auth/reauth'))return reauth();
      if(path.endsWith('/auth/mfa/enroll'))return Response.json({enrollment_id:enrollment,expires_at:'2026-11-12T00:00:00Z',otpauth_uri:'otpauth://totp/synthetic'});
      if(path.endsWith('/auth/mfa/confirm')){issues++;confirmed=true;return Response.json({codes,shown_once:true});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    enter('当前密码','synthetic-password');fireEvent.click(screen.getByRole('button',{name:'启用验证器'}));
    await screen.findByLabelText('新验证器验证码');
    enter('当前密码','synthetic-password');enter('新验证器验证码','123456');
    fireEvent.click(screen.getByRole('button',{name:'确认新验证器'}));
    await screen.findByRole('heading',{name:'服务暂不可用'});
    for(const value of codes)expect(screen.queryByText(value)).toBeNull();
    expect(screen.getByRole('heading',{name:'恢复码已暂时隐藏'})).toBeDefined();
    online=true;
    fireEvent.click(screen.getByRole('button',{name:'重新连接'}));
    await screen.findByRole('heading',{name:'登录课间'});
    enter('邮箱',user.email);enter('密码','synthetic-password');
    fireEvent.click(screen.getByRole('button',{name:'继续'}));
    await screen.findByRole('heading',{name:'验证登录'});
    for(const value of codes)expect(screen.queryByText(value)).toBeNull();
    enter('验证器验证码','123456');fireEvent.click(screen.getByRole('button',{name:'验证'}));
    await screen.findByText(/凭据无效或已过期/);
    for(const value of codes)expect(screen.queryByText(value)).toBeNull();
    enter('验证器验证码','234567');fireEvent.click(screen.getByRole('button',{name:'验证',exact:true}));
    await screen.findByRole('heading',{name:'恢复码只展示这一次'});
    for(const value of codes)expect(screen.getByText(value)).toBeDefined();
    expect(issues).toBe(1);expect(attempts).toBe(2);
  });
  it('adopts the account another tab signed in before a session-ending answer arrived, without the codes of the account before it',async()=>{
    // The server no longer expires the cookie in that answer, so the jar keeps the newer session.
    const codes=['k'.repeat(43),'m'.repeat(43)];const enrollment=crypto.randomUUID();let confirmed=false;const logins:string[]=[];
    const other={...session,user:{...user,id:crypto.randomUUID(),email:'other@example.test'},session_id:crypto.randomUUID(),csrf_token:'o'.repeat(43)};
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return Response.json(confirmed?other:session);
      if(path.endsWith('/auth/csrf'))return bootstrap(confirmed?other.csrf_token:csrf);
      if(path.endsWith('/auth/reauth'))return reauth();
      if(path.endsWith('/auth/mfa/enroll'))return Response.json({enrollment_id:enrollment,expires_at:'2026-11-12T00:00:00Z',otpauth_uri:'otpauth://totp/synthetic'});
      if(path.endsWith('/auth/mfa/confirm')){confirmed=true;return Response.json({codes,shown_once:true});}
      if(path.endsWith('/auth/login')){logins.push(path);return Response.json({error:{code:'FORBIDDEN'}},{status:403});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    enter('当前密码','synthetic-password');fireEvent.click(screen.getByRole('button',{name:'启用验证器'}));
    await screen.findByLabelText('新验证器验证码');
    enter('当前密码','synthetic-password');enter('新验证器验证码','123456');
    fireEvent.click(screen.getByRole('button',{name:'确认新验证器'}));
    await screen.findByRole('heading',{name:other.user.email});
    for(const value of codes)expect(screen.queryByText(value)).toBeNull();
    expect(screen.queryByRole('heading',{name:'恢复码只展示这一次'})).toBeNull();
    expect(screen.queryByText(/验证器已启用/)).toBeNull();
    // Not stranded on a sign-in form that would send the other session's CSRF token to /auth/login.
    expect(screen.queryByRole('heading',{name:'登录课间'})).toBeNull();expect(logins).toEqual([]);
  });
  it('adopts a session another tab signed in between the reads that follow a sign-out',async()=>{
    // The other tab's sign-in lands after the first read that follows the sign-out, whichever read that is.
    const other={...session,user:{...user,id:crypto.randomUUID(),email:'other@example.test'},session_id:crypto.randomUUID(),csrf_token:'o'.repeat(43)};
    let out=false,reads=0;const logins:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);const signedIn=out&&reads++>0;
      if(path.endsWith('/auth/session'))return !out?Response.json(session):signedIn?Response.json(other):unauthenticated();
      if(path.endsWith('/auth/csrf'))return bootstrap(signedIn?other.csrf_token:anonymous);
      if(path.endsWith('/auth/logout')){out=true;return Response.json({});}
      if(path.endsWith('/auth/login')){logins.push(path);return Response.json({error:{code:'FORBIDDEN'}},{status:403});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    fireEvent.click(screen.getByRole('button',{name:'退出当前会话'}));
    await screen.findByRole('heading',{name:other.user.email});
    expect(screen.queryByRole('heading',{name:'登录课间'})).toBeNull();expect(logins).toEqual([]);
  });
  it('reads the CSRF context again when a session seen after a sign-out has ended before the session read',async()=>{
    // First read: another tab's session (its token). It signs out before the session read, which answers 401.
    let out=false,csrfReads=0;const sent:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,options?:RequestInit)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return out?unauthenticated():Response.json(session);
      if(path.endsWith('/auth/csrf'))return bootstrap(out&&++csrfReads===1?'o'.repeat(43):anonymous);
      if(path.endsWith('/auth/logout')){out=true;return Response.json({});}
      if(path.endsWith('/auth/login')){sent.push(new Headers(options?.headers).get('X-CSRF-Token')??'');return Response.json({error:{code:'FORBIDDEN'}},{status:403});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    fireEvent.click(screen.getByRole('button',{name:'退出当前会话'}));
    await screen.findByRole('heading',{name:'登录课间'});
    enter('邮箱',user.email);enter('密码','synthetic-password');fireEvent.click(screen.getByRole('button',{name:'继续',exact:true}));
    await waitFor(()=>expect(sent.length).toBe(1));
    expect(sent).toEqual([anonymous]);
  });
  it('does not ask to sign in again when the same account signed in elsewhere before the password change answered',async()=>{
    let changed=false;const again={...session,session_id:crypto.randomUUID(),csrf_token:'s'.repeat(43)};
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return Response.json(changed?again:session);
      if(path.endsWith('/auth/csrf'))return bootstrap(changed?again.csrf_token:csrf);
      if(path.endsWith('/auth/reauth'))return reauth();
      if(path.endsWith('/auth/password/change')){changed=true;return Response.json({});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    enter('当前密码','synthetic-password');enter('新密码','synthetic-new-password');
    fireEvent.click(screen.getByRole('button',{name:'更改密码',exact:true}));
    await screen.findByText('密码已更改。');
    expect(screen.queryByText(/请重新登录/)).toBeNull();expect(screen.getByRole('heading',{name:user.email})).toBeDefined();
  });
  it('adopts a session another tab signed in while an email-link action was answered',async()=>{
    const link='t'.repeat(43);let reset=false;
    const other={...session,user:{...user,id:crypto.randomUUID(),email:'other@example.test'},session_id:crypto.randomUUID(),csrf_token:'o'.repeat(43)};
    history.replaceState(null,'','/reset-password#token='+link);
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return reset?Response.json(other):unauthenticated();
      if(path.endsWith('/auth/csrf'))return bootstrap(reset?other.csrf_token:anonymous);
      if(path.endsWith('/auth/password/reset')){reset=true;return Response.json({accepted:true,request_id:crypto.randomUUID()},{status:202});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:'重置密码'});
    enter('新密码','synthetic-new-password');fireEvent.click(screen.getByRole('button',{name:'继续',exact:true}));
    await screen.findByRole('heading',{name:other.user.email});
    expect(screen.queryByRole('heading',{name:'登录课间'})).toBeNull();
  });
  it('shows the pending recovery flow, not the sign-in form, when one is still in the jar after a sign-out',async()=>{
    let out=false;
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return out?unauthenticated():Response.json(session);
      if(path.endsWith('/auth/csrf'))return Response.json({csrf_token:'r'.repeat(43),expires_at:'2026-11-12T00:00:00Z',receiver_challenge:'b'.repeat(43)});
      if(path.endsWith('/auth/logout')){out=true;return Response.json({});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    fireEvent.click(screen.getByRole('button',{name:'退出当前会话'}));
    await screen.findByRole('heading',{name:'有未完成的验证器更换'});
    expect(screen.queryByRole('heading',{name:'登录课间'})).toBeNull();
  });
  it('offers to reconnect when the reads after a sign-out fail',async()=>{
    let out=false;
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      if(out&&(path.endsWith('/auth/session')||path.endsWith('/auth/csrf')))throw new TypeError('synthetic network failure');
      if(path.endsWith('/auth/session'))return Response.json(session);
      if(path.endsWith('/auth/logout')){out=true;return Response.json({});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    fireEvent.click(screen.getByRole('button',{name:'退出当前会话'}));
    await screen.findByRole('heading',{name:'服务暂不可用'});
    expect(screen.getByRole('button',{name:'重新连接'})).toBeDefined();
    expect(screen.queryByRole('heading',{name:user.email})).toBeNull();
  });
  it.each(['lost','truncated'] as const)('reports a %s write response as an unknown outcome, not a retry',async(kind)=>{
    let changes=0;
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return Response.json(session);
      if(path.endsWith('/auth/reauth'))return reauth();
      if(path.endsWith('/auth/password/change')){changes++;if(kind==='lost')throw new TypeError('synthetic network failure');return new Response('{"accep',{status:200});}
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    enter('当前密码','synthetic-password');enter('新密码','synthetic-new-password');
    fireEvent.click(screen.getByRole('button',{name:'更改密码',exact:true}));
    await screen.findByText(/提交结果暂不确定/);
    expect(screen.queryByText(/服务暂不可用/)).toBeNull();expect(changes).toBe(1);
  });
  it('loads further pages of sessions through the server cursor',async()=>{
    const cursor='1.1794500000000000.'+crypto.randomUUID();const asked:string[]=[];
    const item=(name:string,current:boolean)=>({id:crypto.randomUUID(),revision:1,created_at:'2026-11-10T00:00:00Z',updated_at:'2026-11-10T00:00:00Z',device_id:crypto.randomUUID(),
      device_name:name,last_active_at:'2026-11-10T00:00:00Z',expires_at:'2026-11-12T00:00:00Z',is_current:current,revoked_at:null});
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return Response.json(session);
      if(path.includes('/me/sessions')){
        asked.push(path.split('/me/sessions')[1]);
        return Response.json(asked.length===1?{items:[item('first page device',true)],next_cursor:cursor}:{items:[item('second page device',false)],next_cursor:null});
      }
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:user.email});
    fireEvent.click(screen.getByRole('button',{name:'查看登录会话'}));await screen.findByText(/first page device/);
    fireEvent.click(screen.getByRole('button',{name:'加载更多会话'}));await screen.findByText(/second page device/);
    expect(screen.getByText(/first page device/)).toBeDefined();expect(screen.queryByRole('button',{name:'加载更多会话'})).toBeNull();
    expect(asked).toEqual(['','?cursor='+encodeURIComponent(cursor)]);
  });
  it('keeps the email-link token after a rejected new password so it can be corrected',async()=>{
    const link='t'.repeat(43);const sent:{token:string;new_password:string}[]=[];
    history.replaceState(null,'','/reset-password#token='+link);
    vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,options?:RequestInit)=>{
      const path=String(url);
      if(path.endsWith('/auth/session'))return unauthenticated();
      if(path.endsWith('/auth/csrf'))return bootstrap();
      if(path.endsWith('/auth/password/reset')){
        sent.push(JSON.parse(String(options?.body)));
        return sent.length===1?Response.json({error:{code:'VALIDATION_FAILED'}},{status:422}):Response.json({accepted:true,request_id:crypto.randomUUID()},{status:202});
      }
      throw new Error('unexpected route');
    }));
    render(createElement(AuthWorkbench));await screen.findByRole('heading',{name:'重置密码'});
    expect(location.hash).toBe('');
    enter('新密码','weak');fireEvent.click(screen.getByRole('button',{name:'继续',exact:true}));
    await screen.findByText(/请检查输入内容/);
    expect((screen.getByLabelText('邮件令牌') as HTMLInputElement).value).toBe(link);
    expect((screen.getByLabelText('新密码') as HTMLInputElement).value).toBe('');
    enter('新密码','synthetic-new-password');fireEvent.click(screen.getByRole('button',{name:'继续',exact:true}));
    await screen.findByRole('heading',{name:'登录课间'});
    expect(sent).toEqual([{token:link,new_password:'weak'},{token:link,new_password:'synthetic-new-password'}]);
  });
});
