import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { IconArrowRight } from '@tabler/icons-react';
import type { components } from '../generated/openapi';
import { AuthClient, AuthError, sessionContext } from '../api/auth-client';
import { Button, Input, Panel } from '../ui';
import { Wordmark } from '../ui/Wordmark';
import type { WorkspaceHost } from './Workspace';
import { discardExitInventory } from '../cache/exit-inventory';
import { ExitReview, type ExitAction, type ExitApproval } from './ExitReview';
import { ALPHA_BETA, OWNER_ONLY, hasOfflineStorage } from './access';
import { AlphaRegistration, RegistrationAccess } from './AlphaRegistration';
import signIn from '../text/text.module.css';
import styles from './AuthWorkbench.module.css';

/** Alpha's same-browser draft recovery is enabled separately by the authenticated workspace. */
const TRUST_ENABLED=!OWNER_ONLY && (ALPHA_BETA ? hasOfflineStorage() : import.meta.env.VITE_OFFLINE==='enabled');
const HISTORICAL_RECOVERY_ENABLED=!ALPHA_BETA && TRUST_ENABLED;
const ACCOUNT_DELETION_ENABLED=!OWNER_ONLY && !ALPHA_BETA && import.meta.env.VITE_ACCOUNT_DELETION==='enabled';
/** Version of the trust notice shown below; the server records it with the device. */
export const TRUST_CONSENT_VERSION='tbd03-20261209';
const bytes=(n:number)=>n<1_000_000?`${Math.ceil(n/1000)} KB`:`${(n/1_000_000).toFixed(1)} MB`;

type S = components['schemas'];
// A confirmation revokes the session that received these codes. Only a fresh MFA
// sign-in on this page can bind them to a session. Rotation already checked both factors.
type CodeDelivery = {owner:string;session:string|null;values:string[];shown:boolean};
function unshown(value:CodeDelivery|null) {
  if(!value||value.shown)return null;
  return value.session?{...value,session:null}:value;
}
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
export default function AuthWorkbench({workspace}:{workspace?:(host:WorkspaceHost)=>ReactNode}) {
  const api=useRef<AuthClient|null>(null);
  const [reload,setReload]=useState(0),[screen,setScreen]=useState<Screen>('loading');
  const [session,setSession]=useState<S['SessionContext']|null>(null),[challenge,setChallenge]=useState<Challenge|null>(null);
  const [executing,setBusy]=useState(false),[message,setMessage]=useState('');
  const [email,setEmail]=useState(''),[password,setPassword]=useState(''),[code,setCode]=useState('');
  const [newPassword,setNewPassword]=useState(''),[remember,setRemember]=useState(false),[recoveryCode,setRecoveryCode]=useState(false);
  const [seed,setSeed]=useState<S['MfaEnrollment']|S['RecoveryReceiverEnrollment']|null>(null),[newCode,setNewCode]=useState('');
  const [codes,setCodes]=useState<CodeDelivery|null>(null),[sessions,setSessions]=useState<S['DeviceSession'][]>([]);
  const [devices,setDevices]=useState<S['TrustedDevice'][]>([]),[newEmail,setNewEmail]=useState('');
  const [more,setMore]=useState<{sessions:string|null;devices:string|null}>({sessions:null,devices:null});
  const [erasure,setErasure]=useState<S['DeletionPreview']|null>(null),[erasureAck,setErasureAck]=useState(false);
  const [exit,setExit]=useState<{action:ExitAction;session:string}|null>(null);
  const busy=executing||exit!==null;
  const [mode,setMode]=useState<'login'|'register'|'forgot'|'reset'|'verify'|'confirm_email'>('login'),[linkToken,setLinkToken]=useState('');
  const [registering,setRegistering]=useState(false),[registered,setRegistered]=useState(false);
  const [resendAt,setResendAt]=useState(0);
  const [verifyOnly,setVerifyOnly]=useState(false);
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
      // A new session cannot inherit permission to view another session's secrets.
      setCodes(previous=>previous?.owner===value.user.id&&value.user.mfa_enabled?unshown(previous):null);
    }
    setSession(value);
  },[]);
  useEffect(()=>{
    if(OWNER_ONLY && (location.pathname!=='/' || location.search || location.hash))history.replaceState(null,'','/');
    if(ALPHA_BETA && (location.pathname in MAIL_PATHS || location.pathname==='/recover-receiver'))history.replaceState(null,'','/');
    const mailMode=OWNER_ONLY||ALPHA_BETA?undefined:MAIL_PATHS[location.pathname as keyof typeof MAIL_PATHS] as 'reset'|'verify'|'confirm_email'|undefined;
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
  const [doubt,setDoubt]=useState<{session:string;failed:boolean;keepDrafts?:boolean}|null>(null);
  // A command of this page may end its own session, and its answer may hold codes that are shown only once.
  // What other requests learn about the session meanwhile waits until that answer was read.
  const working=useRef(false),waiting=useRef<'verify'|'ended'|null>(null);
  const sessionEnded=useCallback(()=>{
    if(!held.current)return;
    if(working.current){waiting.current='ended';setDoubt({session:held.current.session_id,failed:false});return;}
    held.current=null;setExit(null);
    api.current?.clear();setSession(null);setChallenge(null);setSeed(null);setCodes(unshown);setSessions([]);setDevices([]);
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
  const issued=codes!==null;
  const authorized=!!codes&&screen==='account'&&!!session&&session.user.mfa_enabled
    &&session.user.id===codes.owner&&session.session_id===codes.session;
  useEffect(()=>{
    if(!shared||signedIn||!issued||typeof BroadcastChannel==='undefined')return;
    const channel=new BroadcastChannel(SIGN_IN_CHANNEL);
    channel.onmessage=(event:MessageEvent<Announcement>)=>{
      if(!event.data.ended)setCodes(value=>value?.owner===event.data.user?value:null);
    };
    return ()=>channel.close();
  },[shared,signedIn,issued]);
  const [codesHeld,setCodesHeld]=useState(true);
  const codesProbe=useRef(0);
  const pageVisit=useRef(0);
  // Keep drafts mounted but hidden until the cookie still names the same session.
  const dismissCodes=useCallback(()=>{
    codesProbe.current++;
    setCodes(null);setCodesHeld(true);
    const prior=held.current;
    if(prior){
      setDoubt({session:prior.session_id,failed:false,keepDrafts:true});
      void verify();
    }
  },[verify]);
  useEffect(()=>{
    // Back/forward cache may restore this document, including commands still in flight.
    const leave=()=>{
      pageVisit.current++;codesProbe.current++;
      flushSync(()=>{
        setCodes(null);setCodesHeld(true);
        if(authorized&&held.current)setDoubt({session:held.current.session_id,failed:false,keepDrafts:true});
      });
    };
    const restore=(event:PageTransitionEvent)=>{if(event.persisted&&held.current)void verify();};
    window.addEventListener('pagehide',leave);
    window.addEventListener('pageshow',restore);
    return ()=>{window.removeEventListener('pagehide',leave);window.removeEventListener('pageshow',restore);};
  },[authorized,verify]);
  const pendingValues=codes?.values,issuer=codes?.owner,bound=codes?.session;
  const checkCodes=useCallback(async()=>{
    const current=api.current,before=held.current;
    if(!current||!pendingValues)return;
    const probe=++codesProbe.current;
    setCodesHeld(true);
    try{
      const now=sessionContext(await current.request('/auth/session'));
      if(probe!==codesProbe.current||api.current!==current||!now)return;
      if(now.user.id!==issuer){
        setCodes(previous=>previous?.values===pendingValues?null:previous);
        if(before&&held.current?.session_id===before.session_id){
          setDoubt({session:before.session_id,failed:false});
          replaced();
        }
        return;
      }
      if(authorized&&before&&now.user.mfa_enabled&&now.session_id===bound
          &&now.device_id===before.device_id&&now.csrf_token===before.csrf_token
          &&current.holds(before)&&document.visibilityState==='visible'){
        setCodes(previous=>previous?.values===pendingValues&&!previous.shown?{...previous,shown:true}:previous);
        setCodesHeld(false);
      }
    }catch{/* A 401, unreadable answer or lost connection cannot authorize a disclosure. */}
  },[pendingValues,issuer,bound,authorized,replaced]);
  useEffect(()=>{
    if(!issued)return;
    const invalidate=()=>{codesProbe.current++;};
    const cover=()=>{invalidate();setCodesHeld(true);};
    const onReturn=()=>{if(document.visibilityState==='visible')void checkCodes();else cover();};
    if(authorized)void checkCodes();
    window.addEventListener('blur',cover);window.addEventListener('focus',onReturn);
    document.addEventListener('visibilitychange',onReturn);
    return ()=>{
      invalidate();
      window.removeEventListener('blur',cover);window.removeEventListener('focus',onReturn);
      document.removeEventListener('visibilitychange',onReturn);
    };
  },[issued,authorized,checkCodes]);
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
        setSession(null);setChallenge(null);setSeed(null);setCodes(unshown);setSessions([]);setDevices([]);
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
    setSeed(null);
    if(OWNER_ONLY && (screen==='login' ? value.state!=='mfa_required' : value.state!=='authenticated'))throw new AuthError('INCOMPATIBLE_CLIENT');
    if(ALPHA_BETA){
      if(screen==='login'&&value.state==='mfa_required'){setChallenge(value);setScreen('mfa');return;}
      if(value.state!=='authenticated'||(value.user.mfa_enabled&&screen!=='mfa'))throw new AuthError('INCOMPATIBLE_CLIENT');
      const current=await client().bootstrap();
      if(!current||current.user.id!==value.user.id||current.device_id!==value.device_id||current.csrf_token!==value.csrf_token){
        client().clear();setScreen('unavailable');return;
      }
      adopt(current);setScreen('account');setChallenge(null);return;
    }
    if(value.state==='authenticated') {
      // The challenge alone, a sign-in from another tab or a restored cookie
      // supplies no proof that the issuer just authenticated on this page.
      if(!codes){const current=await client().bootstrap();if(current)adopt(current);setScreen('account');setChallenge(null);return;}
      setChallenge(null);
      if(value.user.id!==codes.owner)setCodes(null);
      try {
        const current=await settleAfterChange();
        if(!current){setScreen(client().orphanedRecovery?'orphan':'login');return;}
        adopt(current);
        if(screen==='mfa'&&!recoveryCode&&value.user.mfa_enabled&&current.user.mfa_enabled
            &&codes.owner===value.user.id&&current.user.id===value.user.id
            &&current.device_id===value.device_id&&current.csrf_token===value.csrf_token){
          setCodesHeld(true);
          setCodes(pending=>pending===codes?{...codes,session:current.session_id}:pending);
        }
        setScreen('account');
      }catch{client().clear();setScreen('unavailable');}
    }
    else if(value.state==='mfa_required'){setChallenge(value);setScreen('mfa');}
    else {setChallenge(null);setScreen('recovery');}
  }
  // A sign-in or sign-out announced during either read invalidates the pair.
  // Repeat reads only. The mail action or session-ending command already succeeded.
  async function settleAfterChange(ending?:string) {
    let news=0;
    const listen=shared&&typeof BroadcastChannel!=='undefined'?new BroadcastChannel(SIGN_IN_CHANNEL):null;
    if(listen)listen.onmessage=(event:MessageEvent<Announcement>)=>{
      if(!(ending&&event.data?.ended&&event.data.session===ending))news++;
    };
    try{
      for(let attempt=0;attempt<3;attempt++){
        const seen=news,current=await client().settle();
        if(news===seen)return current;
      }
      throw new AuthError('SERVICE_UNAVAILABLE',503);
    }finally{listen?.close();}
  }
  /**
   * Who holds the browser's session once this page's session has ended: 'none' (the sign-in form is
   * shown), 'same' (this account signed in again elsewhere; adopted, its codes kept) or 'other'
   * (another account; adopted, this page's codes dropped).
   */
  async function loggedOut(issued:string[]=[],preserve=false):Promise<'none'|'same'|'other'> {
    const owner=last.current?.user;
    // Nothing other requests learned about this session concerns the page any more.
    held.current=null;waiting.current=null;
    setCodesHeld(true);
    setCodes(previous=>issued.length&&owner?{owner,values:issued,session:null,shown:false}:preserve?unshown(previous):null);
    client().clear();setSession(null);setExit(null);setChallenge(null);setSeed(null);setSessions([]);setDevices([]);
    // The server never expires the cookie in an answer, so the jar may already hold a session another
    // tab signed in. Ask whose it is: another account is adopted (its CSRF would refuse a sign-in here)
    // and this account's codes are dropped by adopt(); a pending recovery flow gets its own screen; only
    // a jar with neither shows the sign-in form.
    let holder:'none'|'same'|'other'='none';
    try{
      const current=await settleAfterChange(last.current?.session);
      if(current){holder=current.user.id===owner?'same':'other';adopt(current);setScreen('account');}else setScreen(client().orphanedRecovery?'orphan':'login');
    }
    catch(error){
      // The session is gone from this page either way: offer to reconnect rather than an account
      // screen without an account. Once-only recovery codes were already received and the server
      // keeps only their hashes, so a failed follow-up request must not discard them.
      setScreen('unavailable');
      if(!issued.length)throw error;
    }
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
    client().clear();setSession(null);setChallenge(null);setSeed(null);setCodes(unshown);setSessions([]);setDevices([]);
    setPassword('');setCode('');setNewPassword('');setNewCode('');setLinkToken('');setRecoveryCode(false);
    setMailIntent(null);setMode('login');setMessage('请重新输入密码开始登录。');
    setScreen('loading');setReload(value=>value+1);
  }
  function submit(event:FormEvent) {
    event.preventDefault();
    setRegistered(false);
    void run(async()=>{
      if(screen==='login') {
        if(mode==='login')await accept(await client().login({email:ALPHA_BETA?email.trim():email,password,remember_me:remember,device_name:'浏览器'}));
        else {
          const path={register:'/auth/register',forgot:'/auth/password/forgot',reset:'/auth/password/reset',verify:'/auth/verify-email',confirm_email:'/auth/email/confirm'}[mode];
          const body=mode==='register'?{email,password,invitation_token:linkToken}:mode==='forgot'?{email}:mode==='reset'?{token:linkToken,new_password:password}:{token:linkToken};
          await client().request(path,body);setMailIntent(null);setLinkToken('');setMode('login');setMessage('请求已接收。如需邮件验证，请查看对应邮箱后完成验证。');
          // The answer leaves the browser's session alone: another tab may have signed in meanwhile,
          // and the action may have used up this page's pre-authentication context. Read both again;
          // the action itself is never repeated.
          try{
            const current=await settleAfterChange();
            if(current){adopt(current);setMessage('');setScreen('account');}
            else if(client().orphanedRecovery)setScreen('orphan');
          }catch{client().clear();setScreen('unavailable');}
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
    const owner=session.user.id,device=session.device_id,visit=pageVisit.current;
    await run(async()=>{
      let issued:string[]=[];
      if(action==='logout')await client().logout();
      else if(action==='logoutAll')await sensitive(action,{},'/auth/logout-all',undefined,recheck);
      else if(action==='changePassword')await sensitive(action,{new_password:newPassword},'/auth/password/change',undefined,recheck);
      else if(action==='disableMfa')await sensitive(action,{},'/auth/mfa/disable',undefined,recheck);
      else if(action==='revokeDevice')await sensitive(action,{},'/me/devices/'+device+'/revoke',device,recheck);
      else if(action==='confirmMfa'&&seed){
        const value=await sensitive(action,{enrollment_id:seed.enrollment_id,code:newCode},'/auth/mfa/confirm',seed.enrollment_id,recheck) as S['RecoveryCodes'];
        if(visit===pageVisit.current)issued=value.codes;
      }else if(action==='deleteAccount'&&erasure&&erasureAck){
        await sensitive(action,{confirmation_token:erasure.confirmation_token,base_revision:erasure.revision},'/me/delete',undefined,recheck);
        setErasure(null);
      }else throw new AuthError('EXIT_CHANGED');
      // Only a confirmed response permits local cleanup. Preserve one-time codes even if storage fails.
      const cleanup=discard?discardExitInventory(owner,device,discard,action==='deleteAccount').then(()=>true,()=>false):true;
      const holder=await loggedOut(issued,action==='logout'||action==='logoutAll'||action==='revokeDevice');
      const cleaned=await cleanup;
      if(holder==='other'||last.current?.user!==owner)return;
      const text=action==='changePassword'?(holder==='none'?'密码已更改，请重新登录。':'密码已更改。')
        :action==='confirmMfa'?'验证器已启用。登录时，请使用验证器下一轮显示的验证码。'
        :action==='deleteAccount'?'注销已受理，账户访问已关闭。':'';
      setMessage(text+(cleaned?'':'本地清理未完成，请勿假定已清除。'));
    });
    setExit(value=>value?.session===session.session_id?null:value);
  }
  const controls=<><Input label="当前密码" type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} maxLength={2048}/>
    {session?.user.mfa_enabled&&<Input label="当前验证器验证码" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={e=>setCode(e.target.value)} maxLength={6}/>}</>;
  const inventory=session&&exit?.session===session.session_id&&<ExitReview session={session} client={client()} action={exit.action} enabled={TRUST_ENABLED}
    historicalRecovery={HISTORICAL_RECOVERY_ENABLED}
    cancel={()=>setExit(null)} verify={()=>void verify()} approve={approval=>endSession(exit.action,approval)}/>;
  const logout=<Button disabled={busy} variant="secondary" onClick={()=>review('logout')}>退出当前会话</Button>;
  const view=OWNER_ONLY&&screen==='account'&&session?<>{inventory}{logout}{message&&<p role="status">{message}</p>}</>:<main className={styles.main} id="main-content"><header className={styles.brand}><Wordmark/><p>Classroom OS · Web Alpha</p></header>
    <Panel className={styles.card}>
      {screen==='loading'?<><h1>正在检查会话…</h1><p role="status">请稍候。</p></>:screen==='unavailable'?<><h1>服务暂不可用</h1><p>无法连接认证服务。请连接可用的服务后重试。</p><Button onClick={()=>{setScreen('loading');setReload(x=>x+1);}}>重新连接</Button></>:
      authorized&&session?<h1>{codesHeld?'核对恢复码':session.user.nickname||session.user.email}</h1>:
      !OWNER_ONLY&&screen==='account'&&session?<>
        {inventory}
        <p className={styles.eyebrow}>账户与安全</p><h1>{session.user.nickname||session.user.email}</h1><p>{session.user.role==='admin'?'管理员':'学生'} · {session.user.mfa_enabled?'已启用双重验证':'尚未启用双重验证'}</p>
        {mailIntent&&<p role="status">检测到邮件验证请求。请先退出当前会话，再继续验证。</p>}
        <div className={styles.actions}>{logout}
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
          {!ALPHA_BETA&&<><Input label="新邮箱" type="email" autoComplete="email" value={newEmail} onChange={e=>setNewEmail(e.target.value)} maxLength={254}/>
          <Button disabled={busy||!password||!newEmail} variant="secondary" onClick={()=>void run(async()=>{await sensitive('requestEmailChange',{new_email:newEmail},'/auth/email/change');setNewEmail('');setMessage('更改请求已接收，请在新邮箱完成确认。');})}>请求更改邮箱</Button></>}
        </div>
        {!ALPHA_BETA&&<div className={styles.section}><h2>验证器与恢复码</h2>{seed?<><p>将以下地址导入你自己的验证器，确认前原验证器仍有效。</p><code className={styles.secret}>{seed.otpauth_uri}</code>
          <Input label="新验证器验证码" autoComplete="one-time-code" inputMode="numeric" value={newCode} onChange={e=>setNewCode(e.target.value)} maxLength={6}/>
          <Button disabled={busy||!password||newCode.length!==6} onClick={()=>review('confirmMfa')}>确认新验证器</Button></>:
          <div className={styles.actions}><Button disabled={busy||!password} variant="secondary" onClick={()=>void run(async()=>setSeed(await sensitive('enrollMfa',{},'/auth/mfa/enroll') as S['MfaEnrollment']))}>{session.user.mfa_enabled?'更换验证器':'启用验证器'}</Button>
            {session.user.mfa_enabled&&<Button disabled={busy||!password} variant="secondary" onClick={()=>void run(async()=>{
              const visit=pageVisit.current;
              const value=await sensitive('rotateRecoveryCodes',{},'/auth/mfa/recovery-codes') as S['RecoveryCodes'];
              if(visit!==pageVisit.current)return;
              setCodesHeld(true);setCodes({owner:session.user.id,session:session.session_id,values:value.codes,shown:false});
            })}>生成或轮换恢复码</Button>}
            {session.user.mfa_enabled&&session.user.role==='student'&&<Button disabled={busy||!password} variant="danger" onClick={()=>review('disableMfa')}>关闭双重验证</Button>}</div>}
          {session.user.mfa_enabled&&<p>未收到或丢失恢复码时，请填写当前密码和新的验证器验证码，再选择“生成或轮换恢复码”。旧码将全部失效。</p>}
        </div>}
        {TRUST_ENABLED&&<div className={styles.section}><h2>信任本设备</h2><p>信任后，草稿和学习缓存可以加密保存在本设备上。每种内容联网验证一次后，断网时最多还能继续使用 30 分钟。到期后需要在本次登录中联网重新验证。只在你自己的设备上信任。信任设备和同意录音是两件事。</p>
          {ALPHA_BETA&&<p>退出前请先同步或导出草稿。若服务器允许恢复，只能在原浏览器中重新验证后取回加密草稿。学习缓存和录音不能取回。</p>}
          <p>在上方“查看设备”里找到当前设备，填写当前密码后选择“信任本设备”。</p></div>}
        {ACCOUNT_DELETION_ENABLED&&<div className={styles.section}><h2>注销账户</h2>
          {!erasure?<><p>注销会立即撤销这个账户的全部登录和设备，此后任何人都无法再访问其中的课程、课堂、录音和笔记，无法撤销。录音等媒体文件和账户身份信息随后删除；课程和笔记的记录保持停用、无法访问，目前不会被物理删除。先查看影响范围。</p>
            <Button disabled={busy} variant="secondary" onClick={()=>void run(async()=>{setErasureAck(false);setErasure(await client().request<S['DeletionPreview']>('/me/deletion-preview'));})}>查看注销影响</Button></>
          :<><p>将停用 {erasure.class_session_count} 节课堂，删除 {bytes(erasure.media_bytes)} 媒体文件。此确认在 {new Date(erasure.expires_at).toLocaleTimeString()} 前有效，过期后请重新查看。</p>
            <label className={styles.check}><input type="checkbox" checked={erasureAck} onChange={e=>setErasureAck(e.target.checked)}/>我了解注销后无法恢复</label>
            <div className={styles.actions}><Button disabled={busy||!password||!erasureAck} variant="danger" onClick={()=>review('deleteAccount')}>注销账户</Button>
              <Button disabled={busy} variant="ghost" onClick={()=>{setErasure(null);setErasureAck(false);}}>取消</Button></div></>}
        </div>}
      </>:OWNER_ONLY?<>
        <h1>{screen==='mfa'?'验证登录':'登录课间'}</h1>
        <p>仅限管理员本人查看。登录需要密码和验证器验证码。</p>
        {screen==='login'||screen==='mfa'?<form className={styles.form} onSubmit={submit}>
          {screen==='login'?<>
            <Input label="邮箱" type="email" autoComplete="username" required value={email} onChange={e=>setEmail(e.target.value)} maxLength={254}/>
            <Input label="密码" type="password" autoComplete="current-password" required value={password} onChange={e=>setPassword(e.target.value)} maxLength={2048}/>
          </>:<Input label="验证器验证码" inputMode="numeric" autoComplete="one-time-code" required value={code} onChange={e=>setCode(e.target.value)} maxLength={6} pattern="[0-9]{6}"/>}
          <Button type="submit" disabled={busy}>{busy?'正在处理…':screen==='mfa'?'验证':'继续'}</Button>
        </form>:<p role="alert">当前登录状态不可用，请重新登录。</p>}
        {screen!=='login'&&<Button variant="ghost" disabled={busy} onClick={()=>void restartLogin()}>重新开始登录</Button>}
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
      {codes&&(!authorized||!codes.shown||codesHeld)&&<aside className={styles.section}><h2>恢复码已暂时隐藏</h2>
        {authorized?<><p role="status">请先核对当前登录。若清除暂存，之后需要重新生成恢复码。</p><Button variant="secondary" disabled={busy} onClick={()=>{void checkCodes();}}>核对后显示</Button>
          <Button variant="ghost" disabled={busy} onClick={dismissCodes}>清除本页暂存并返回</Button></>:
          <p role="status">{session?'请先退出当前会话。':''}请在本页用启用验证器的账号和新验证码完整登录，才能查看本次恢复码。请勿刷新或关闭本页。</p>}
        <p>如果关闭页面或切换账号后丢失了恢复码，请登录后在“账号与安全”页重新生成。原有恢复码将失效。</p>
      </aside>}
      {codes&&authorized&&codes.shown&&!codesHeld&&<aside className={styles.section}><h2>恢复码只展示这一次</h2><p>请保存在你自己的安全位置。关闭页面后无法重新查看。如果你在其他页面更换了验证器或轮换了恢复码，请使用最新一组。</p><div className={styles.codes}>{codes.values.map(value=><code key={value}>{value}</code>)}</div><Button variant="secondary" onClick={dismissCodes}>我已妥善保存</Button></aside>}
      {message&&<p role="status" className={styles.message}>{message}</p>}
    </Panel>
  </main>;
  const checking=session&&doubt?.session===session.session_id?<main className={styles.main} id="main-content"><Panel className={styles.card}><h1>正在核对当前账号</h1>
    <p role="status">{doubt.failed?'暂时无法连接服务。核对完成前不显示任何账号的内容。':'请稍候。'}</p>
    {doubt.failed&&<Button onClick={()=>{setDoubt({...doubt,failed:false});void verify();}}>重新核对</Button>}</Panel></main>:null;
  if(checking&&!doubt?.keepDrafts)return checking;
  if(ALPHA_BETA&&(!session||screen!=='account'||client().requiresPasswordChange(session))){
    if(checking)return checking;
    const first=screen==='account'&&session;
    const minimum=session?.user.role==='admin'?12:6;
    // No learning workspace is mounted until the first password is changed.
    // Its reauthentication proof must still belong to this exact session.
    const recheck=async()=>{
      const current=sessionContext(await client().request('/auth/session'));
      if(!session||!current||!client().holds(session)||current.session_id!==session.session_id
        ||current.user.id!==session.user.id||current.device_id!==session.device_id||current.csrf_token!==session.csrf_token
        ||!client().requiresPasswordChange(current))throw new AuthError('AUTH_CONTEXT_EXPIRED',401);
    };
    const change=(event:FormEvent<HTMLFormElement>)=>{
      event.preventDefault();
      if(busy||working.current)return;
      if(password===newPassword){setMessage('请使用与当前密码不同的新密码。');return;}
      const repeat=event.currentTarget.elements.namedItem('repeat') as HTMLInputElement;
      if(repeat.value!==newPassword){setMessage('两次输入的新密码不一致。');return;}
      repeat.value='';
      void endSession('changePassword',{recheck});
    };
    return <div className={signIn.welcome}>
      <div className={signIn.intro}>
        <div className={signIn.brand}><Wordmark/><span>Classroom OS</span></div>
        <div><h1>课堂与复习</h1><p>整理课程，随时回看笔记和修订记录。</p></div>
        <div className={signIn.paper} aria-hidden><i/><i/><i/><i/></div>
      </div>
      <main id="main-content" className={signIn.center}>
        {screen==='login'&&registering?<AlphaRegistration client={client()} initialEmail={email}
          resendAt={resendAt} setResendAt={setResendAt} verifyOnly={verifyOnly}
          back={(address,completed)=>{setRegistering(false);setEmail(address);setRegistered(completed);}}
          expired={()=>{setRegistering(false);void restartLogin();}}/>:
        <form key={first?first.session_id:screen} className={signIn.form} method="post" onSubmit={first?change:submit}>
          {first?<><h2>首次登录，请修改密码</h2><p>请设置至少 {minimum} 位的新密码。修改后需要重新登录。</p>
            <Input label="当前密码" name="password" type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} maxLength={2048} required/>
            <Input label="新密码" name="next" type="password" autoComplete="new-password" value={newPassword} onChange={e=>setNewPassword(e.target.value)} minLength={minimum} maxLength={2048} required/>
            <Input label="确认新密码" name="repeat" type="password" autoComplete="new-password" minLength={minimum} maxLength={2048} required/>
            {first.user.mfa_enabled&&<p>请等待验证器更新，使用与登录时不同的新验证码。</p>}
          </>:screen==='login'?<><h2>登录课间</h2>{registered?<p role="status">邮箱验证完成。新账号请用刚设置的密码登录，已有账号仍使用原密码。</p>:<p>使用邮箱和密码登录，继续上次的学习。</p>}
            <Input label="邮箱" name="email" type="email" autoComplete="username" value={email} onChange={e=>setEmail(e.target.value)} maxLength={254} required/>
            <Input label="密码" name="password" type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} maxLength={2048} required/>
          </>:screen==='mfa'?<><h2>双重验证</h2><p>在验证器中查看当前账号的动态验证码。</p></>:
            screen==='loading'?<p role="status">正在核对登录状态…</p>:<><h2>重新连接</h2><p>当前登录状态不可用，请重新登录。</p><Button disabled={busy} onClick={()=>void restartLogin()}>重新打开</Button></>}
          {(first&&first.user.mfa_enabled||screen==='mfa')&&<Input label="验证器验证码" name="code" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={e=>setCode(e.target.value)} pattern="[0-9]{6}" maxLength={6} required/>}
          {message&&<p className={signIn.alert} role="alert">{message}</p>}
          {first?<><Button type="submit" disabled={busy}>{busy?'正在确认…':'确认修改'}</Button>
            <Button disabled={busy} variant="ghost" onClick={()=>void endSession('logout',{recheck})}>退出登录</Button></>:
            screen==='login'?<Button type="submit" disabled={busy}>{busy?'正在登录…':'登录'} <IconArrowRight size={19} aria-hidden/></Button>:
              screen==='mfa'?<><Button type="submit" disabled={busy}>验证</Button><Button variant="ghost" disabled={busy} onClick={()=>void restartLogin()}>返回登录</Button></>:null}
          {screen==='login'&&<RegistrationAccess disabled={busy} start={limited=>{
            setVerifyOnly(limited);
            setPassword('');setMessage('');setRegistered(false);setRegistering(true);
          }}/>}
        </form>}
      </main>
    </div>;
  }
  // An email link that needs this account to sign out first keeps the security page in front.
  if(workspace&&screen==='account'&&session&&api.current&&!mailIntent) {
    // A session without proof keeps navigation and ExitWorkspace. During delivery only
    // show the codes panel, not account commands outside the exit inventory provider.
    return <><div style={{display:authorized||checking?'none':'contents'}}>{workspace({client:api.current,session,verified,security:authorized||checking?null:view,
      onLeaveSecurity:()=>{setExit(null);setPassword('');setCode('');setNewPassword('');setNewCode('');setMessage('');},onVerify:()=>{void verify();},onSessionEnded:sessionEnded})}</div>{checking||(authorized&&view)}</>;
  }
  return checking||view;
}
