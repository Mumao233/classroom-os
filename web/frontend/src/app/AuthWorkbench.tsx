import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { components } from '../generated/openapi';
import { AuthClient, AuthError, sessionContext } from '../api/auth-client';
import { Button, Input, Panel } from '../ui';
import type { WorkspaceHost } from './Workspace';
import { discardExitInventory } from '../cache/exit-inventory';
import { ExitReview, type ExitAction, type ExitApproval } from './ExitReview';
import styles from './AuthWorkbench.module.css';

/** INT-7: both stay off unless the build enables them for a deployment that mounts the matching routes. */
const TRUST_ENABLED=import.meta.env.VITE_OFFLINE==='enabled';
const ACCOUNT_DELETION_ENABLED=import.meta.env.VITE_ACCOUNT_DELETION==='enabled';
/** Version of the trust notice shown below; the server records it with the device. */
export const TRUST_CONSENT_VERSION='tbd03-20261209';
const bytes=(n:number)=>n<1_000_000?`${Math.ceil(n/1000)} KB`:`${(n/1_000_000).toFixed(1)} MB`;

type S = components['schemas'];
type Challenge = Extract<S['LoginResult'], {state:'mfa_required'}>;
type Screen = 'loading'|'unavailable'|'login'|'mfa'|'recovery'|'orphan'|'account';
const messages: Record<string,string> = {
  EXIT_CHANGED:'验证期间待处理内容已变化，操作已停止。请重新检查后再继续。',
  UNAUTHENTICATED:'凭据无效或已过期。验证码使用后不能再次使用，请等待下一组验证码。',
  FORBIDDEN:'当前操作未获授权，请刷新页面后重试。', RATE_LIMITED:'尝试过于频繁，请稍后再试。',
  SERVICE_DISABLED:'这项服务暂未启用，请联系项目负责人。', REAUTH_REQUIRED:'请重新验证当前密码和必要的验证码。',
  VALIDATION_FAILED:'请检查输入内容。学生新密码至少 6 个字符，管理员至少 12 个字符。',
  SECRET_ALREADY_ISSUED:'秘密已展示一次。若未保存，请重新验证身份并明确发起新操作。',
  RESULT_UNKNOWN:'提交结果暂不确定，操作可能已经生效。请先刷新或重新登录核对当前状态，不要直接重复提交。',
  INCOMPATIBLE_CLIENT:'客户端与服务端不兼容，请刷新或更新后重试。',
  AUTH_CONTEXT_EXPIRED:'登录或验证流程已过期，请重新登录。',
};

/** Signed-in tabs of this browser share one cookie: a sign-in or the end of a session is announced to all of them. */
const SIGN_IN_CHANNEL='classroom-os-sign-in';
type Announcement={session:string;user:string;ended:boolean};
const VERIFY_INTERVAL_MS=5000;
const MAIL_PATHS={'/reset-password':'reset','/verify-email':'verify','/confirm-email':'confirm_email'} as const;

/**
 * Sign-in, recovery and account security. With `workspace`, a signed-in account sees the application and
 * the security page becomes one of its routes; without it the security page is shown on its own.
 */
export default function AuthWorkbench({workspace}:{workspace?:(host:WorkspaceHost)=>ReactNode}={}) {
  const api=useRef<AuthClient|null>(null);
  const [reload,setReload]=useState(0),[screen,setScreen]=useState<Screen>('loading');
  const [session,setSession]=useState<S['SessionContext']|null>(null),[challenge,setChallenge]=useState<Challenge|null>(null);
  const [executing,setBusy]=useState(false),[message,setMessage]=useState('');
  const [email,setEmail]=useState(''),[password,setPassword]=useState(''),[code,setCode]=useState('');
  const [newPassword,setNewPassword]=useState(''),[remember,setRemember]=useState(false),[recoveryCode,setRecoveryCode]=useState(false);
  const [seed,setSeed]=useState<S['MfaEnrollment']|S['RecoveryReceiverEnrollment']|null>(null),[newCode,setNewCode]=useState('');
  const [codes,setCodes]=useState<string[]>([]),[sessions,setSessions]=useState<S['DeviceSession'][]>([]);
  const [devices,setDevices]=useState<S['TrustedDevice'][]>([]),[newEmail,setNewEmail]=useState('');
  const [more,setMore]=useState<{sessions:string|null;devices:string|null}>({sessions:null,devices:null});
  const [erasure,setErasure]=useState<S['DeletionPreview']|null>(null),[erasureAck,setErasureAck]=useState(false);
  const [exit,setExit]=useState<{action:ExitAction;session:string}|null>(null);
  const busy=executing||exit!==null;
  const [mode,setMode]=useState<'login'|'register'|'forgot'|'reset'|'verify'|'confirm_email'>('login'),[linkToken,setLinkToken]=useState('');
  const [mailIntent,setMailIntent]=useState<{mode:'reset'|'verify'|'confirm_email';token:string}|null>(null);
  const last=useRef<{user:string;session:string}|null>(null);
  const adopt=useCallback((value:S['SessionContext'])=>{
    const before=last.current;
    last.current={user:value.user.id,session:value.session_id};
    // Another account never starts on a page address of the previous one, and no account on a used email link.
    // This happens before its router mounts.
    if((before&&before.user!==value.user.id)||location.pathname in MAIL_PATHS)history.replaceState(null,'','/');
    if(before&&before.session!==value.session_id){
      setExit(null);
      setSeed(null);setSessions([]);setDevices([]);setErasure(null);setErasureAck(false);setMore({sessions:null,devices:null});setNewEmail('');
      setPassword('');setCode('');setNewPassword('');setNewCode('');setMessage('');
      // Codes shown only once stay in front of their own account, also after it signed in again elsewhere.
      if(before.user!==value.user.id)setCodes([]);
    }
    setSession(value);
  },[]);
  useEffect(()=>{
    const mailMode=MAIL_PATHS[location.pathname as keyof typeof MAIL_PATHS] as 'reset'|'verify'|'confirm_email'|undefined;
    const token=new URLSearchParams(location.hash.slice(1)).get('token');
    if(mailMode&&token){history.replaceState(null,'',location.pathname);if(/^[A-Za-z0-9_-]{43}$/.test(token))setMailIntent({mode:mailMode,token});}
    const client=new AuthClient();api.current=client;let active=true;
    void client.bootstrap().then(value=>{if(active){if(value)adopt(value);else setSession(null);setScreen(value?'account':client.orphanedRecovery?'orphan':'login');}})
      .catch(()=>{if(active)setScreen('unavailable');});
    return ()=>{active=false;client.clear();};
  },[reload,adopt]);
  const held=useRef<S['SessionContext']|null>(null);held.current=session;
  const verifying=useRef(false),verifyAgain=useRef(false),[verified,setVerified]=useState(0);
  // The session another tab says is over or replaced. Nothing of it is shown until the server has answered.
  const [doubt,setDoubt]=useState<{session:string;failed:boolean}|null>(null);
  // A command of this page may end its own session, and its answer may hold codes that are shown only once.
  // What other requests learn about the session meanwhile waits until that answer was read.
  const working=useRef(false),waiting=useRef<'verify'|'ended'|null>(null);
  const sessionEnded=useCallback(()=>{
    if(!held.current)return;
    if(working.current){waiting.current='ended';setDoubt({session:held.current.session_id,failed:false});return;}
    held.current=null;setExit(null);
    api.current?.clear();setSession(null);setChallenge(null);setSeed(null);setCodes([]);setSessions([]);setDevices([]);
    setPassword('');setCode('');setNewPassword('');setNewCode('');
    setMessage('会话已结束，请重新登录。');setScreen('loading');setReload(value=>value+1);
  },[]);
  const verify=useCallback(async()=>{
    const current=api.current,before=held.current;
    if(!current||!before)return;
    if(working.current){waiting.current??='verify';return;}
    // The question already sent may have been answered before whatever asks for another one.
    if(verifying.current){verifyAgain.current=true;return;}
    verifying.current=true;let again=false;
    try {
      do {
        verifyAgain.current=false;
        const now=await current.currentSession(()=>!working.current);
        if(api.current!==current||held.current?.session_id!==before.session_id)return;
        if(now===undefined){waiting.current??='verify';return;}
        if(!now){sessionEnded();return;}
        // Another account owns the cookie now: the old workspace is hidden at once, whatever comes next,
        // until an answer is adopted (or stays hidden as failed if the next question cannot be answered).
        if(now.user?.id!==before.user?.id)setDoubt({session:before.session_id,failed:false});
        // Asked again meanwhile (another tab may have changed the account): only the newer answer counts.
        if(verifyAgain.current)continue;
        adopt(now);setDoubt(null);
        if(now.session_id!==before.session_id)return;
        setVerified(value=>value+1);
      } while(verifyAgain.current);
    } catch {
      // A check asked for meanwhile is still owed (another account may have taken the cookie), whatever
      // happened to the older question: it is asked, and only its own failure is reported as offline.
      if(verifyAgain.current&&api.current===current&&held.current?.session_id===before.session_id)again=true;
      // Unreachable: nothing changes, and the workspace shows that it is offline. A session in doubt stays hidden.
      else setDoubt(value=>value&&{...value,failed:true});
    }
    finally{verifying.current=false;}
    if(again)void verify();
  },[sessionEnded,adopt]);
  /** Another account took the cookie: no answer of this page's session is waited for. */
  const replaced=useCallback(()=>{
    // Answers still on their way, recovery codes included, belong to the account that left: they are dropped.
    working.current=false;waiting.current=null;api.current?.abandonPending();
    if(verifying.current)verifyAgain.current=true;
    void verify();
  },[verify]);
  const signedIn=session?.session_id,owner=session?.user.id,shared=workspace!==undefined;
  useEffect(()=>{
    if(!shared||!signedIn||!owner)return;
    let asked=Date.now(),later:ReturnType<typeof setTimeout>|undefined;
    const onReturn=()=>{
      if(document.visibilityState!=='visible')return;
      const wait=asked+VERIFY_INTERVAL_MS-Date.now();
      clearTimeout(later);
      if(wait>0){later=setTimeout(onReturn,wait);return;}
      asked=Date.now();void verify();
    };
    const channel=typeof BroadcastChannel==='undefined'?null:new BroadcastChannel(SIGN_IN_CHANNEL);
    const announce=(ended:boolean)=>channel?.postMessage({session:signedIn,user:owner,ended} satisfies Announcement);
    if(channel)channel.onmessage=(event:MessageEvent<Announcement>)=>{
      const {session:named,user:who,ended}=event.data;
      // The end of some other session is no news here, and neither is this one being in use.
      if(ended!==(named===signedIn))return;
      setExit(null);setDoubt({session:signedIn,failed:false});
      if(ended||who===owner)void verify();else replaced();
    };
    announce(false);
    window.addEventListener('focus',onReturn);document.addEventListener('visibilitychange',onReturn);
    return ()=>{clearTimeout(later);announce(true);channel?.close();window.removeEventListener('focus',onReturn);document.removeEventListener('visibilitychange',onReturn);};
  },[shared,signedIn,owner,verify,replaced]);
  // Codes issued by a command that also ended the session stay on the sign-in page, for their own account only.
  const issued=codes.length>0;
  useEffect(()=>{
    if(!shared||signedIn||!issued||typeof BroadcastChannel==='undefined')return;
    const channel=new BroadcastChannel(SIGN_IN_CHANNEL);
    channel.onmessage=(event:MessageEvent<Announcement>)=>{if(!event.data.ended&&event.data.user!==last.current?.user)setCodes([]);};
    return ()=>channel.close();
  },[shared,signedIn,issued]);
  const [codesHeld,setCodesHeld]=useState(false);
  // Only the latest check for the codes on screen may show them again: an older answer may predate a sign-in.
  const codesProbe=useRef(0);
  useEffect(()=>{codesProbe.current++;},[codes]);
  const checkCodes=useCallback(async()=>{
    const current=api.current;if(!current)return;
    const probe=++codesProbe.current;
    setCodesHeld(true);
    try{
      const now=sessionContext(await current.request('/auth/session'));
      if(probe!==codesProbe.current)return;
      // Only a complete answer naming another account discards the codes; anything else keeps them hidden.
      if(!now)return;
      if(now.user.id!==last.current?.user)setCodes([]);
      setCodesHeld(false);
    }catch(error){
      // Nobody is signed in: the codes are still their owner's. Any other failure keeps them hidden, not lost.
      if(probe===codesProbe.current&&error instanceof AuthError&&error.status===401)setCodesHeld(false);
    }
  },[]);
  useEffect(()=>{
    if(!shared||signedIn||!issued)return;
    const onReturn=()=>{if(document.visibilityState==='visible')void checkCodes();};
    window.addEventListener('focus',onReturn);document.addEventListener('visibilitychange',onReturn);
    return ()=>{window.removeEventListener('focus',onReturn);document.removeEventListener('visibilitychange',onReturn);};
  },[shared,signedIn,issued,checkCodes]);
  useEffect(()=>{if(!issued)setCodesHeld(false);},[issued]);
  useEffect(()=>{if(screen==='login'&&mailIntent){setMode(mailIntent.mode);setLinkToken(mailIntent.token);}},[screen,mailIntent]);
  const client=()=>{if(!api.current)throw new AuthError('STORAGE_UNAVAILABLE');return api.current;};
  async function run(action:()=>Promise<void>) {
    setBusy(true);setMessage('');working.current=true;
    try{await action().finally(()=>{working.current=false;});}catch(error){
      // The answer belongs to a session this page no longer shows.
      if(error instanceof AuthError && error.code==='STALE_ACCOUNT')return;
      // A refused or lost request that would have ended the session: only the server knows whether it still exists.
      if(held.current&&api.current&&!api.current.signedIn&&!(error instanceof AuthError&&error.code==='AUTH_CONTEXT_EXPIRED'))await verify();
      if(error instanceof AuthError && error.code==='AUTH_CONTEXT_EXPIRED') {
        setSession(null);setChallenge(null);setSeed(null);setCodes([]);setSessions([]);setDevices([]);
        setScreen('loading');setReload(value=>value+1);
      }
      // An email-link token survives a definitive rejection (for example a new password the
      // policy refused): its URL fragment is already gone, so clearing it here would force
      // the user back to the email. It is dropped only when it may have been consumed.
      if(error instanceof AuthError && error.code==='RESULT_UNKNOWN')setLinkToken('');
      setMessage(error instanceof AuthError ? messages[error.code]??'服务暂不可用，请稍后重试。':'服务暂不可用，请稍后重试。');
    }
    finally{
      setPassword('');setCode('');setNewPassword('');setNewCode('');setBusy(false);
      const learned=waiting.current;waiting.current=null;
      if(learned==='ended')sessionEnded();else if(learned==='verify')void verify();
    }
  }
  async function accept(value:S['LoginResult']) {
    setSeed(null);setCodes([]);
    if(value.state==='authenticated') {const current=await client().bootstrap();if(current)adopt(current);setScreen('account');setChallenge(null);}
    else if(value.state==='mfa_required'){setChallenge(value);setScreen('mfa');}
    else {setChallenge(null);setScreen('recovery');}
  }
  /**
   * Who holds the browser's session once this page's session has ended: 'none' (the sign-in form is
   * shown), 'same' (this account signed in again elsewhere; adopted, its codes kept) or 'other'
   * (another account; adopted, this page's codes dropped).
   */
  async function loggedOut(issued:string[]=[]):Promise<'none'|'same'|'other'> {
    const owner=last.current?.user;
    // Nothing other requests learned about this session concerns the page any more.
    held.current=null;waiting.current=null;
    // Another tab may have signed in another account while the answer was on its way: codes
    // issued with the end of the session stay hidden until a check finds no other account.
    const hold=shared&&issued.length>0;
    client().clear();setSession(null);setExit(null);setChallenge(null);setSeed(null);setCodes(issued);setCodesHeld(hold);setSessions([]);setDevices([]);
    // The server never expires the cookie in an answer, so the jar may already hold a session another
    // tab signed in. Ask whose it is: another account is adopted (its CSRF would refuse a sign-in here)
    // and this account's codes are dropped by adopt(); a pending recovery flow gets its own screen; only
    // a jar with neither shows the sign-in form.
    let holder:'none'|'same'|'other'='none';
    // This page no longer listens for sign-in announcements (its session is gone). Another tab may
    // sign in or out while the reads are on their way, and then the browser's cookie is no longer the
    // session they report: any such announcement voids the reads, which are repeated before anything
    // is adopted. Only the end of this page's own session is no news.
    const mine=last.current?.session;let news=0;
    const listen=shared&&typeof BroadcastChannel!=='undefined'?new BroadcastChannel(SIGN_IN_CHANNEL):null;
    if(listen)listen.onmessage=(event:MessageEvent<Announcement>)=>{if(!(event.data?.ended&&event.data.session===mine))news++;};
    try{
      let current:Awaited<ReturnType<AuthClient['settle']>>;
      for(let attempt=1;;attempt++){
        const seen=news;current=await client().settle();
        if(news===seen)break;
        // Still changing after a few reads: offer to reconnect rather than adopt a guess.
        if(attempt===3)throw new AuthError('SERVICE_UNAVAILABLE',503);
      }
      if(current){holder=current.user.id===owner?'same':'other';adopt(current);setScreen('account');}else setScreen(client().orphanedRecovery?'orphan':'login');
    }
    catch(error){
      // The session is gone from this page either way: offer to reconnect rather than an account
      // screen without an account. Once-only recovery codes were already received and the server
      // keeps only their hashes, so a failed follow-up request must not discard them.
      setScreen('unavailable');
      if(!issued.length)throw error;
    }
    finally{listen?.close();}
    if(hold)void checkCodes();
    return holder;
  }
  async function restartLogin() {
    if(screen==='recovery'||screen==='orphan') {
      // The recovery cookie is HttpOnly, so only the server can end the flow. Without this
      // the next bootstrap stays in recovery scope and every login is refused until it expires.
      // It is never done automatically: another tab may still hold the key for this flow.
      setBusy(true);
      try{await client().logout();}catch{/* already expired or unreachable: the bootstrap below decides */}
      finally{setBusy(false);}
    }
    client().clear();setSession(null);setChallenge(null);setSeed(null);setCodes([]);setSessions([]);setDevices([]);
    setPassword('');setCode('');setNewPassword('');setNewCode('');setLinkToken('');setRecoveryCode(false);
    setMailIntent(null);setMode('login');setMessage('请重新输入密码开始登录。');
    setScreen('loading');setReload(value=>value+1);
  }
  function submit(event:FormEvent) {
    event.preventDefault();
    void run(async()=>{
      if(screen==='login') {
        if(mode==='login')await accept(await client().login({email,password,remember_me:remember,device_name:'浏览器'}));
        else {
          const path={register:'/auth/register',forgot:'/auth/password/forgot',reset:'/auth/password/reset',verify:'/auth/verify-email',confirm_email:'/auth/email/confirm'}[mode];
          const body=mode==='register'?{email,password,invitation_token:linkToken}:mode==='forgot'?{email}:mode==='reset'?{token:linkToken,new_password:password}:{token:linkToken};
          await client().request(path,body);setMailIntent(null);setLinkToken('');setMode('login');setMessage('请求已接收。如需邮件验证，请查看对应邮箱后完成验证。');
          // The answer leaves the browser's session alone: another tab may have signed in meanwhile,
          // and the action may have used up this page's pre-authentication context. Read both again;
          // the action itself is never repeated.
          try{const current=await client().settle();if(current){adopt(current);setScreen('account');}else if(client().orphanedRecovery)setScreen('orphan');}
          catch{/* the action succeeded; the next request reconciles the context */}
        }
      } else if(screen==='mfa'&&challenge) {
        await accept(recoveryCode?await client().recover(challenge,code):await client().totp(challenge.challenge_id,code));
      } else if(screen==='recovery') {
        const value=await client().recoveryAction(seed?'confirm':'enroll',password,seed?.enrollment_id,newCode);
        if('otpauth_uri' in value)setSeed(value);
        else {const holder=await loggedOut();if(holder==='none')setMessage('验证器已更换。请使用密码和新的验证码完整登录，再明确生成新的恢复码。');else if(holder==='same')setMessage('验证器已更换。请明确生成新的恢复码。');}
      }
    });
  }
  async function sensitive(purpose:Exclude<S['ReauthOperation']['purpose'], `admin${string}`>,body:Record<string,unknown>,path:string,targetId?:string,beforeEnd?:()=>Promise<void>) {
    if(!session)throw new AuthError('UNAUTHENTICATED');
    const kind=purpose==='confirmMfa'?'mfa_enrollment':purpose==='revokeSession'?'session':purpose==='revokeDevice'||purpose==='trustDevice'?'device':'account';
    return client().change(purpose,{kind,id:targetId??session.user.id},body,password,code||undefined,path,beforeEnd);
  }
  function review(action:ExitAction) {
    if(session&&!busy&&!exit)setExit({action,session:session.session_id});
  }
  async function endSession(action:ExitAction,{recheck,discard}:ExitApproval) {
    if(!session||!client().holds(session)||working.current){setExit(null);return;}
    const owner=session.user.id,device=session.device_id;
    await run(async()=>{
      let issued:string[]=[];
      if(action==='logout')await client().logout();
      else if(action==='logoutAll')await sensitive(action,{},'/auth/logout-all',undefined,recheck);
      else if(action==='changePassword')await sensitive(action,{new_password:newPassword},'/auth/password/change',undefined,recheck);
      else if(action==='disableMfa')await sensitive(action,{},'/auth/mfa/disable',undefined,recheck);
      else if(action==='revokeDevice')await sensitive(action,{},'/me/devices/'+device+'/revoke',device,recheck);
      else if(action==='confirmMfa'&&seed){
        const value=await sensitive(action,{enrollment_id:seed.enrollment_id,code:newCode},'/auth/mfa/confirm',seed.enrollment_id,recheck) as S['RecoveryCodes'];
        issued=value.codes;
      }else if(action==='deleteAccount'&&erasure&&erasureAck){
        await sensitive(action,{confirmation_token:erasure.confirmation_token,base_revision:erasure.revision},'/me/delete',undefined,recheck);
        setErasure(null);
      }else throw new AuthError('EXIT_CHANGED');
      // Only a confirmed response permits local cleanup. Preserve one-time codes even if storage fails.
      const cleanup=discard?discardExitInventory(owner,device,discard,action==='deleteAccount').then(()=>true,()=>false):true;
      const holder=await loggedOut(issued);
      const cleaned=await cleanup;
      if(holder==='other'||last.current?.user!==owner)return;
      const text=action==='changePassword'?(holder==='none'?'密码已更改，请重新登录。':'密码已更改。')
        :action==='confirmMfa'?(holder==='none'?'验证器已启用。请保存下列恢复码，然后重新登录。':'验证器已启用。请保存下列恢复码。')
        :action==='deleteAccount'?'注销已受理，账户访问已关闭。':'';
      setMessage(text+(cleaned?'':'本地清理未完成，请勿假定已清除。'));
    });
    setExit(value=>value?.session===session.session_id?null:value);
  }
  const controls=<><Input label="当前密码" type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} maxLength={2048}/>
    {session?.user.mfa_enabled&&<Input label="当前验证器验证码" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={e=>setCode(e.target.value)} maxLength={6}/>}</>;
  const view=<main className={styles.main} id="main-content"><header className={styles.brand}><span aria-hidden="true">课间</span><p>Classroom OS · Web Alpha</p></header>
    <Panel className={styles.card}>
      {screen==='loading'?<><h1>正在检查会话…</h1><p role="status">请稍候。</p></>:screen==='unavailable'?<><h1>服务暂不可用</h1><p>无法连接认证服务。请连接可用的服务后重试。</p><Button onClick={()=>{setScreen('loading');setReload(x=>x+1);}}>重新连接</Button></>:
      screen==='account'&&session?<>
        {exit?.session===session.session_id&&<ExitReview session={session} client={client()} action={exit.action} enabled={TRUST_ENABLED}
          cancel={()=>setExit(null)} verify={()=>void verify()} approve={approval=>endSession(exit.action,approval)}/>}
        <p className={styles.eyebrow}>账户与安全</p><h1>{session.user.nickname||session.user.email}</h1><p>{session.user.role==='admin'?'管理员':'学生'} · {session.user.mfa_enabled?'已启用双重验证':'尚未启用双重验证'}</p>
        {mailIntent&&<p role="status">检测到邮件验证请求。请先退出当前会话，再继续验证。</p>}
        <div className={styles.actions}><Button disabled={busy} variant="secondary" onClick={()=>review('logout')}>退出当前会话</Button>
          <Button disabled={busy} variant="ghost" onClick={()=>void run(async()=>{const page=await client().request<S['DeviceSessionPage']>('/me/sessions');setSessions(page.items);setMore(m=>({...m,sessions:page.next_cursor}));})}>查看登录会话</Button>
          <Button disabled={busy} variant="ghost" onClick={()=>void run(async()=>{const page=await client().request<S['TrustedDevicePage']>('/me/devices');setDevices(page.items);setMore(m=>({...m,devices:page.next_cursor}));})}>查看设备</Button></div>
        {!!sessions.length&&<ul className={styles.list}>{sessions.map(s=><li key={s.id}><span>{s.device_name} · {s.is_current?'当前会话':s.revoked_at?'已撤销':'其他会话'}</span>{!s.is_current&&!s.revoked_at&&<Button disabled={busy} variant="ghost" onClick={()=>void run(async()=>{await sensitive('revokeSession',{},'/me/sessions/'+s.id+'/revoke',s.id);setSessions([]);setMessage('已撤销该会话。');})}>撤销</Button>}</li>)}</ul>}
        {!!sessions.length&&more.sessions&&<Button disabled={busy} variant="ghost" onClick={()=>void run(async()=>{const page=await client().request<S['DeviceSessionPage']>('/me/sessions?cursor='+encodeURIComponent(more.sessions??''));setSessions(v=>[...v,...page.items.filter(i=>!v.some(o=>o.id===i.id))]);setMore(m=>({...m,sessions:page.next_cursor}));})}>加载更多会话</Button>}
        {!!devices.length&&<ul className={styles.list}>{devices.map(d=><li key={d.id}><span>{d.device_name} · {d.id===session.device_id?'当前设备':d.revoked_at?'已撤销':'其他设备'}{!d.revoked_at&&TRUST_ENABLED?(d.trusted?' · 已信任':' · 未信任'):''}</span>{TRUST_ENABLED&&d.id===session.device_id&&!d.trusted&&!d.revoked_at&&<Button disabled={busy||!password} variant="secondary" onClick={()=>void run(async()=>{await sensitive('trustDevice',{device_name:d.device_name||'本设备',consent_version:TRUST_CONSENT_VERSION,trust_confirmed:true},'/me/devices/trust',session.device_id);setDevices([]);setMessage('已信任本设备。');})}>信任本设备</Button>}{!d.revoked_at&&<Button disabled={busy} variant="ghost" onClick={()=>d.id===session.device_id?review('revokeDevice'):void run(async()=>{await sensitive('revokeDevice',{},'/me/devices/'+d.id+'/revoke',d.id);setDevices([]);setMessage('已撤销该设备。');})}>撤销设备</Button>}</li>)}</ul>}
        {!!devices.length&&more.devices&&<Button disabled={busy} variant="ghost" onClick={()=>void run(async()=>{const page=await client().request<S['TrustedDevicePage']>('/me/devices?cursor='+encodeURIComponent(more.devices??''));setDevices(v=>[...v,...page.items.filter(i=>!v.some(o=>o.id===i.id))]);setMore(m=>({...m,devices:page.next_cursor}));})}>加载更多设备</Button>}
        <div className={styles.section}><h2>验证敏感操作</h2><p>每次操作都绑定本次提交内容。已使用的验证码不能重复用于下一项操作。</p>{controls}
          <Input label="新密码" type="password" autoComplete="new-password" value={newPassword} onChange={e=>setNewPassword(e.target.value)} maxLength={2048}/>
          <div className={styles.actions}><Button disabled={busy||!password||!newPassword} onClick={()=>review('changePassword')}>更改密码</Button>
            <Button disabled={busy||!password} variant="secondary" onClick={()=>review('logoutAll')}>退出全部会话</Button></div>
          <Input label="新邮箱" type="email" autoComplete="email" value={newEmail} onChange={e=>setNewEmail(e.target.value)} maxLength={254}/>
          <Button disabled={busy||!password||!newEmail} variant="secondary" onClick={()=>void run(async()=>{await sensitive('requestEmailChange',{new_email:newEmail},'/auth/email/change');setNewEmail('');setMessage('更改请求已接收，请在新邮箱完成确认。');})}>请求更改邮箱</Button>
        </div>
        <div className={styles.section}><h2>验证器与恢复码</h2>{seed?<><p>将以下地址导入你自己的验证器，确认前原验证器仍有效。</p><code className={styles.secret}>{seed.otpauth_uri}</code>
          <Input label="新验证器验证码" autoComplete="one-time-code" inputMode="numeric" value={newCode} onChange={e=>setNewCode(e.target.value)} maxLength={6}/>
          <Button disabled={busy||!password||newCode.length!==6} onClick={()=>review('confirmMfa')}>确认新验证器</Button></>:
          <div className={styles.actions}><Button disabled={busy||!password} variant="secondary" onClick={()=>void run(async()=>setSeed(await sensitive('enrollMfa',{},'/auth/mfa/enroll') as S['MfaEnrollment']))}>{session.user.mfa_enabled?'更换验证器':'启用验证器'}</Button>
            {session.user.mfa_enabled&&<Button disabled={busy||!password} variant="secondary" onClick={()=>void run(async()=>{const value=await sensitive('rotateRecoveryCodes',{},'/auth/mfa/recovery-codes') as S['RecoveryCodes'];setCodes(value.codes);})}>生成或轮换恢复码</Button>}
            {session.user.mfa_enabled&&session.user.role==='student'&&<Button disabled={busy||!password} variant="danger" onClick={()=>review('disableMfa')}>关闭双重验证</Button>}</div>}
        </div>
        {TRUST_ENABLED&&<div className={styles.section}><h2>信任本设备</h2><p>信任后，草稿和学习缓存可以加密保存在本设备上。每种内容联网验证一次后，断网时最多还能继续使用 30 分钟；到期后内容仍保留在本设备上，但要联网重新验证才能打开。只在你自己的设备上信任。信任设备和同意录音是两件事。</p><p>在上方“查看设备”里找到当前设备，填写当前密码后选择“信任本设备”。</p></div>}
        {ACCOUNT_DELETION_ENABLED&&<div className={styles.section}><h2>注销账户</h2>
          {!erasure?<><p>注销会立即撤销这个账户的全部登录和设备，此后任何人都无法再访问其中的课程、课堂、录音和笔记，无法撤销。录音等媒体文件和账户身份信息随后删除；课程和笔记的记录保持停用、无法访问，目前不会被物理删除。先查看影响范围。</p>
            <Button disabled={busy} variant="secondary" onClick={()=>void run(async()=>{setErasureAck(false);setErasure(await client().request<S['DeletionPreview']>('/me/deletion-preview'));})}>查看注销影响</Button></>
          :<><p>将停用 {erasure.class_session_count} 节课堂，删除 {bytes(erasure.media_bytes)} 媒体文件。此确认在 {new Date(erasure.expires_at).toLocaleTimeString()} 前有效，过期后请重新查看。</p>
            <label className={styles.check}><input type="checkbox" checked={erasureAck} onChange={e=>setErasureAck(e.target.checked)}/>我了解注销后无法恢复</label>
            <div className={styles.actions}><Button disabled={busy||!password||!erasureAck} variant="danger" onClick={()=>review('deleteAccount')}>注销账户</Button>
              <Button disabled={busy} variant="ghost" onClick={()=>{setErasure(null);setErasureAck(false);}}>取消</Button></div></>}
        </div>}
      </>:<>
        <h1>{screen==='orphan'?'有未完成的验证器更换':screen==='mfa'?'验证登录':screen==='recovery'?'更换验证器':mode==='register'?'使用邀请注册':mode==='forgot'?'找回密码':mode==='reset'?'重置密码':mode==='verify'?'验证邮箱':mode==='confirm_email'?'确认新邮箱':'登录课间'}</h1>
        {screen==='orphan'&&<><p>此浏览器有一个未完成的验证器更换流程，但页面已重新加载，无法在这里继续。如果另一个标签页仍在进行，请回到那里完成。放弃后可以重新登录；已使用的恢复码不会恢复。</p>
          <Button disabled={busy} onClick={()=>{void restartLogin();}}>放弃并重新登录</Button></>}
        {screen!=='orphan'&&<form className={styles.form} onSubmit={submit}>
          {screen==='login'&&<>
            {mode!=='reset'&&mode!=='verify'&&mode!=='confirm_email'&&<Input label="邮箱" type="email" autoComplete="username" required value={email} onChange={e=>setEmail(e.target.value)} maxLength={254}/>}
            {mode!=='forgot'&&mode!=='verify'&&mode!=='confirm_email'&&<Input label={mode==='reset'?'新密码':'密码'} type="password" autoComplete={mode==='login'?'current-password':'new-password'} required value={password} onChange={e=>setPassword(e.target.value)} maxLength={2048}/>}
            {['register','reset','verify','confirm_email'].includes(mode)&&<Input label={mode==='register'?'邀请码':'邮件令牌'} type="password" autoComplete="off" required value={linkToken} onChange={e=>setLinkToken(e.target.value)} maxLength={256}/>}
            {mode==='login'&&<label className={styles.check}><input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)}/>在此浏览器保留学生会话</label>}
          </>}
          {screen==='mfa'&&<><p>密码已验证。请输入当前验证码，或使用恢复码更换丢失的验证器。</p><label className={styles.check}><input type="checkbox" checked={recoveryCode} onChange={e=>{setRecoveryCode(e.target.checked);setCode('');}}/>使用恢复码</label>
            <Input label={recoveryCode?'恢复码':'验证器验证码'} type={recoveryCode?'password':'text'} autoComplete={recoveryCode?'off':'one-time-code'} inputMode={recoveryCode?'text':'numeric'} required value={code} onChange={e=>setCode(e.target.value)} maxLength={recoveryCode?128:6}/></>}
          {screen==='recovery'&&<><p>此流程只用于更换验证器。完成后需重新登录。</p><Input label="再次验证当前密码" type="password" autoComplete="current-password" required value={password} onChange={e=>setPassword(e.target.value)} maxLength={2048}/>
            {seed&&<><code className={styles.secret}>{seed.otpauth_uri}</code><Input label="新验证器验证码" autoComplete="one-time-code" required value={newCode} onChange={e=>setNewCode(e.target.value)} maxLength={6}/></>}</>}
          <Button type="submit" disabled={busy}>{busy?'正在处理…':screen==='recovery'?(seed?'确认更换':'生成新验证器'):screen==='mfa'?'验证':'继续'}</Button>
        </form>}
        {(screen==='mfa'||screen==='recovery')&&<><p>验证码输错后可以重试。若流程已过期或账户发生更改，请重新开始登录；当前验证器和恢复码不会因此重置。</p>
          <Button variant="ghost" disabled={busy} onClick={()=>{void restartLogin();}}>重新开始登录</Button></>}
        {screen==='login'&&<nav className={styles.links} aria-label="账户入口">{([['login','登录'],['register','邀请注册'],['forgot','忘记密码'],['reset','重置密码'],['verify','验证邮箱']] as const).filter(([value])=>value!==mode).map(([value,label])=><Button variant="ghost" key={value} disabled={busy} onClick={()=>{setMailIntent(null);setMode(value);setPassword('');setLinkToken('');setMessage('');}}>{label}</Button>)}</nav>}
      </>}
      {!!codes.length&&codesHeld&&<aside className={styles.section}><h2>恢复码已暂时隐藏</h2><p role="status">回到本页后，先核对没有其他账号登录，再显示恢复码。</p><Button variant="secondary" onClick={()=>{void checkCodes();}}>核对后显示</Button></aside>}
      {!!codes.length&&!codesHeld&&<aside className={styles.section}><h2>恢复码只展示这一次</h2><p>请保存在你自己的安全位置。关闭页面后无法重新查看，下一次轮换会废弃旧码。</p><div className={styles.codes}>{codes.map(value=><code key={value}>{value}</code>)}</div><Button variant="secondary" onClick={()=>setCodes([])}>我已妥善保存</Button></aside>}
      {message&&<p role="status" className={styles.message}>{message}</p>}
    </Panel>
  </main>;
  if(session&&doubt?.session===session.session_id)return <main className={styles.main} id="main-content"><Panel className={styles.card}><h1>正在核对当前账号</h1>
    <p role="status">{doubt.failed?'暂时无法连接服务。核对完成前不显示任何账号的内容。':'另一个标签页登录或退出了账号，请稍候。'}</p>
    {doubt.failed&&<Button onClick={()=>{setDoubt({...doubt,failed:false});void verify();}}>重新核对</Button>}</Panel></main>;
  // An email link that needs this account to sign out first keeps the security page in front.
  if(workspace&&screen==='account'&&session&&api.current&&!mailIntent) {
    // So do recovery codes shown only once. The application stays mounted behind them, with its unsent drafts.
    return <><div style={{display:issued?'none':'contents'}}>{workspace({client:api.current,session,verified,security:issued?null:view,
      onLeaveSecurity:()=>{setExit(null);setPassword('');setCode('');setNewPassword('');setNewCode('');setMessage('');},onVerify:()=>{void verify();},onSessionEnded:sessionEnded})}</div>{issued&&view}</>;
  }
  return view;
}
