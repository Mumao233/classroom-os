// Two real Chromium tabs sharing one cookie jar against the test-owned HTTPS server
// (web/backend/tests/integration/test_auth_cookie_order_browser.py). The server holds one
// armed answer; this script releases it only after the same browser context has read the
// other account's session with an independent request. Responses are never intercepted or
// rewritten here. No cookie values, passwords, seeds or recovery codes are exported, and no
// screenshot is taken: a failing run may have recovery codes on screen.
import { createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const cfg=JSON.parse(await new Promise(resolve=>{let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',v=>s+=v);process.stdin.on('end',()=>resolve(s));}));
const {chromium}=await import(pathToFileURL(cfg.playwrightModule).href);
const API='/api/web/v1';
let stage='launch',browser,context,control;const steps=[],scenarios={},pageErrors=[];
const mark=name=>{stage=name;steps.push(name);};

function totp(uri) {
  const secret=new URL(uri).searchParams.get('secret').replace(/=+$/,'').toUpperCase();
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';let bits='';
  for(const ch of secret){const v=alphabet.indexOf(ch);if(v<0)throw new Error('otpauth_secret');bits+=v.toString(2).padStart(5,'0');}
  const key=Buffer.from(bits.match(/.{8}/g).map(b=>parseInt(b,2)));
  const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
  const h=createHmac('sha1',key).update(counter).digest();const o=h[h.length-1]&15;
  return String((h.readUInt32BE(o)&0x7fffffff)%1000000).padStart(6,'0');
}
// Control calls run from a blank same-origin page that never loads the application.
const arm=path=>control.evaluate(async path=>{const r=await fetch('/__test/arm',{method:'POST',body:JSON.stringify({path})});if(r.status!==204)throw new Error('arm');},path);
const release=()=>control.evaluate(async()=>{const r=await fetch('/__test/release',{method:'POST'});if(r.status!==204)throw new Error('release');});
const holdState=()=>control.evaluate(async()=>(await fetch('/__test/state',{cache:'no-store'})).json());
async function until(check,name,ms=20000) {
  const end=Date.now()+ms;
  while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,50));}
  throw new Error(name);
}
const holding=()=>until(async()=>(await holdState())?.state==='holding','hold_not_reached');
const delivered=()=>until(async()=>(await holdState())?.delivered===true,'hold_not_delivered',30000);
// Who the jar's session cookie belongs to now, asked from a tab that runs no application code.
async function whoAmI(page) {
  return page.evaluate(async api=>{const r=await fetch(api+'/auth/session',{cache:'no-store'});
    if(!r.ok)return {status:r.status,email:null,session_id:null};const v=await r.json();return {status:r.status,email:v.user.email,session_id:v.session_id};},API);
}
// The browser has the newer session in its jar: only now may the held answer arrive.
async function releaseAfterReading(email,result) {
  const seen=await whoAmI(control);result.before_release=seen;
  if(seen.status!==200||seen.email!==email)throw new Error('newer_session_not_in_jar');
  await release();
  return seen;
}
// Signs in from a tab without the application: nothing is announced to other tabs.
async function quietSignIn(page,email,password) {
  return page.evaluate(async({api,email,password})=>{
    const csrf=await (await fetch(api+'/auth/csrf',{cache:'no-store'})).json();
    const r=await fetch(api+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf.csrf_token,'Idempotency-Key':crypto.randomUUID()},
      body:JSON.stringify({email,password,remember_me:false,device_name:'Second tab'})});
    return {status:r.status,state:r.ok?(await r.json()).state:null};
  },{api:API,email,password});
}
async function quietSignOut(page) {
  await page.evaluate(async api=>{
    const r=await fetch(api+'/auth/session',{cache:'no-store'});if(!r.ok)return;
    const {csrf_token}=await r.json();
    await fetch(api+'/auth/logout',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf_token,'Idempotency-Key':crypto.randomUUID()},body:'{}'});
  },API);
}
const sessionCookie=async()=>(await context.cookies()).some(c=>c.name==='__Host-classroom_session');
async function openSecurity(page,email,timeout=15000) {
  await page.getByRole('link',{name:'账号与安全',exact:true}).click({timeout});
  await page.getByRole('heading',{name:email,exact:true}).waitFor({timeout});
}
async function uiSignIn(page,email) {
  await page.goto(cfg.origin+'/');
  await page.getByRole('heading',{name:'登录课间',exact:true}).waitFor();
  await page.getByLabel('邮箱',{exact:true}).fill(email);await page.getByLabel('密码',{exact:true}).fill(cfg.password);
  await page.getByRole('button',{name:'继续',exact:true}).click();
  await openSecurity(page,email);
}
// Where a tab ended up: the other account's application, or still a sign-in form.
async function finalState(page,email) {
  try{await openSecurity(page,email,10000);return 'newer_account';}
  catch{return await page.getByRole('heading',{name:'登录课间',exact:true}).isVisible()?'sign_in_form':'other';}
}
// Keep the observation in the browser. Neither code values nor a screenshot leave this page.
async function watchCodes(page) {
  await page.evaluate(()=>{
    window.__codesSeen=false;window.__heldSeen=false;
    const watch=node=>{
      if(node.nodeType!==Node.ELEMENT_NODE)return;
      for(const h of [node,...node.querySelectorAll('h2')]){
        if(h.tagName!=='H2')continue;
        if(h.textContent==='恢复码只展示这一次')window.__codesSeen=true;
        if(h.textContent==='恢复码已暂时隐藏')window.__heldSeen=true;
      }
    };
    watch(document.body);
    new MutationObserver(records=>{
      for(const r of records)for(const node of r.addedNodes)watch(node);
      watch(document.body);
    }).observe(document.body,{childList:true,subtree:true,characterData:true});
  });
}

async function enrollAndReturn(page,email) {
  await uiSignIn(page,email);
  await page.getByLabel('当前密码',{exact:true}).fill(cfg.password);
  await page.getByRole('button',{name:'启用验证器',exact:true}).click();
  const uri=(await page.locator('code').filter({hasText:'otpauth://'}).first().textContent())?.trim();
  if(!uri?.startsWith('otpauth://'))throw new Error('enrollment_uri');
  await watchCodes(page);
  const code=totp(uri),step=Math.floor(Date.now()/30000);
  await page.getByLabel('新验证器验证码',{exact:true}).fill(code);
  await page.getByLabel('当前密码',{exact:true}).fill(cfg.password);
  await page.getByRole('button',{name:'确认新验证器',exact:true}).click();
  await page.getByRole('heading',{name:'登录课间',exact:true}).waitFor();
  await page.getByRole('heading',{name:'恢复码已暂时隐藏',exact:true}).waitFor();
  if(await page.evaluate(()=>window.__codesSeen))throw new Error('codes_before_login');
  return {uri,step};
}

async function scenario(name,body) {
  const result=scenarios[name]={passed:false};
  try{await body(result);}
  catch(error){result.error_kind=error.name;result.error_frame=String(error.stack).match(/cookie_order_browser\.mjs:\d+:\d+/)?.[0];result.hold=await holdState().catch(()=>null);}
  // Leave no application tab behind: it could announce or verify during the next scenario.
  for(const page of context.pages())if(page!==control)await page.close().catch(()=>{});
  await quietSignOut(control).catch(()=>{});
  mark(name+(result.passed?'_passed':'_failed'));
}
async function newTab() {
  const page=await context.newPage();page.on('pageerror',e=>pageErrors.push({kind:e.name}));return page;
}

try {
  if(!/^[A-Za-z0-9+/]{43}=$/.test(cfg.spki??''))throw new Error('pinned_key_required');
  browser=await chromium.launch({headless:true,timeout:20000,
    args:['--disable-gpu','--disable-background-networking','--disable-sync','--no-first-run','--no-sandbox','--ignore-certificate-errors-spki-list='+cfg.spki]});
  context=await browser.newContext({viewport:{width:1280,height:900},serviceWorkers:'block',acceptDownloads:false});
  await context.route('**/*',route=>route.request().url().startsWith(cfg.origin+'/')?route.continue():route.abort());
  control=await newTab();await control.goto(cfg.origin+'/__test/blank');mark('browser_ready');

  // 1. Late logout. Tab 1 signs out through the application; its answer is held. Tab 2 opens
  // the application, finds no session and signs in the other account through the UI.
  await scenario('late_logout',async result=>{
    const first=await newTab();await uiSignIn(first,cfg.first);mark('late_logout_first_signed_in');
    await arm(API+'/auth/logout');
    const answered=first.waitForResponse(r=>new URL(r.url()).pathname===API+'/auth/logout',{timeout:60000});
    await first.getByRole('button',{name:'退出当前会话',exact:true}).click();
    await holding();mark('late_logout_answer_held');
    const second=await newTab();await uiSignIn(second,cfg.second);mark('late_logout_second_signed_in_through_UI');
    await releaseAfterReading(cfg.second,result);
    result.logout_status=(await answered).status();await delivered();result.hold=await holdState();
    await new Promise(r=>setTimeout(r,500));
    result.jar=await whoAmI(control);result.cookie_present=await sessionCookie();
    // The second tab keeps working as its own account after the first tab's answer arrived.
    result.second_tab=await finalState(second,cfg.second);
    result.first_tab=await finalState(first,cfg.second);
    result.passed=result.jar.status===200&&result.jar.email===cfg.second&&result.cookie_present
      &&result.second_tab==='newer_account'&&result.first_tab==='newer_account';
  });

  // 2. Late MFA confirmation. Tab 1 enables an authenticator; the confirmation answer (which
  // carries the recovery codes and ends the session) is held. The other account signs in from
  // a tab that runs no application code, so no sign-in is announced to tab 1.
  await scenario('late_confirm_mfa',async result=>{
    const first=await newTab();await uiSignIn(first,cfg.first);mark('late_confirm_first_signed_in');
    await first.getByLabel('当前密码',{exact:true}).fill(cfg.password);
    await first.getByRole('button',{name:'启用验证器',exact:true}).click();
    const uri=(await first.locator('code').filter({hasText:'otpauth://'}).first().textContent())?.trim();
    if(!uri?.startsWith('otpauth://'))throw new Error('enrollment_uri');
    await first.getByLabel('新验证器验证码',{exact:true}).fill(totp(uri));
    await first.getByLabel('当前密码',{exact:true}).fill(cfg.password);
    const probes=[];
    first.on('response',r=>{if(new URL(r.url()).pathname===API+'/auth/session')probes.push(r.status());});
    await arm(API+'/auth/mfa/confirm');
    const answered=first.waitForResponse(r=>new URL(r.url()).pathname===API+'/auth/mfa/confirm',{timeout:60000});
    await first.getByRole('button',{name:'确认新验证器',exact:true}).click();
    await holding();mark('late_confirm_answer_held');
    const signIn=await quietSignIn(control,cfg.second,cfg.password);
    if(signIn.status!==200||signIn.state!=='authenticated')throw new Error('quiet_sign_in');
    mark('late_confirm_second_signed_in_quietly');
    const seen=probes.length;
    // Watch the page from before the release, so codes shown even for a moment are caught; only
    // booleans leave the page, never the codes.
    await watchCodes(first);
    await releaseAfterReading(cfg.second,result);
    result.confirm_status=(await answered).status();await delivered();result.hold=await holdState();
    // Tab 1 reads who owns the cookie after the answer (GET /auth/session) before it decides about the codes.
    await until(async()=>probes.length>seen,'session_read_missing',15000);
    result.session_read_status=probes[seen];
    // The codes are hidden from the moment they arrive; wait until the page has decided.
    await until(async()=>await first.getByRole('heading',{name:'恢复码已暂时隐藏',exact:true}).count()===0,'codes_still_held',15000).catch(()=>{});
    result.first_tab=await finalState(first,cfg.second);
    result.codes_held=await first.getByRole('heading',{name:'恢复码已暂时隐藏',exact:true}).count()>0;
    result.codes_shown=await first.getByRole('heading',{name:'恢复码只展示这一次',exact:true}).count()>0;
    result.codes_ever_shown=await first.evaluate(()=>window.__codesSeen);result.codes_held_seen=await first.evaluate(()=>window.__heldSeen);
    result.jar=await whoAmI(control);result.cookie_present=await sessionCookie();
    result.passed=!result.codes_ever_shown&&!result.codes_shown&&!result.codes_held&&result.session_read_status===200&&result.jar.status===200
      &&result.jar.email===cfg.second&&result.cookie_present&&result.first_tab==='newer_account';
  });

  // 3. Positive control: the same hold on a synthetic answer that expires the session cookie
  // the way the HTTP layer used to. The newer sign-in must be gone from the jar after it arrives.
  await scenario('control',async result=>{
    await arm('/__test/expire');
    await control.evaluate(()=>{window.__expire=fetch('/__test/expire',{method:'POST'}).then(r=>r.status);});
    await holding();
    const signIn=await quietSignIn(control,cfg.second,cfg.password);
    if(signIn.status!==200||signIn.state!=='authenticated')throw new Error('control_sign_in');
    const seen=await releaseAfterReading(cfg.second,result);result.newer_session_id=seen.session_id;
    result.expire_status=await control.evaluate(()=>window.__expire);
    await delivered();result.hold=await holdState();
    result.jar=await whoAmI(control);result.cookie_present=await sessionCookie();
    result.passed=result.expire_status===204&&result.jar.status===401&&!result.cookie_present;
  });

  // 4. The server has already answered a foreground ownership check with 401.
  // Sign in B without broadcasting before that answer reaches A.
  await scenario('late_code_probe',async result=>{
    const first=await newTab();await enrollAndReturn(first,cfg.third);
    await first.bringToFront();
    await arm(API+'/auth/session');
    const answered=first.waitForResponse(r=>new URL(r.url()).pathname===API+'/auth/session'&&r.status()===401,{timeout:60000});
    await first.evaluate(()=>{window.dispatchEvent(new Event('focus'));});
    await holding();mark('anonymous_probe_held');
    const signIn=await quietSignIn(control,cfg.second,cfg.password);
    if(signIn.status!==200||signIn.state!=='authenticated')throw new Error('quiet_sign_in');
    const newer=await releaseAfterReading(cfg.second,result);
    const reply=await answered;await reply.finished();await delivered();result.hold=await holdState();
    await first.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))));
    const current=await whoAmI(control);
    result.same_newer_session=newer.session_id===current.session_id&&current.email===cfg.second;
    result.codes_ever_shown=await first.evaluate(()=>window.__codesSeen);
    result.passed=result.hold.status===401&&result.same_newer_session&&!result.codes_ever_shown;
  });

  // 5. A full, local password + TOTP sign-in by the issuer must still unlock the
  // original codes. The server never serves them twice or rotates automatically.
  await scenario('owner_relogin',async result=>{
    const first=await newTab();
    let issued=0,rotated=0;
    first.on('request',r=>{
      const path=new URL(r.url()).pathname;
      if(path===API+'/auth/mfa/confirm')issued++;
      if(path===API+'/auth/mfa/recovery-codes')rotated++;
    });
    const {uri,step}=await enrollAndReturn(first,cfg.fourth);
    await first.getByLabel('邮箱',{exact:true}).fill(cfg.fourth);
    await first.getByLabel('密码',{exact:true}).fill(cfg.password);
    await first.getByRole('button',{name:'继续',exact:true}).click();
    await first.getByRole('heading',{name:'验证登录',exact:true}).waitFor();
    await until(()=>Math.floor(Date.now()/30000)>step,'next_code',35000);
    result.shown_before_mfa=await first.evaluate(()=>window.__codesSeen);
    await first.getByLabel('验证器验证码',{exact:true}).fill(totp(uri));
    await first.getByRole('button',{name:'验证',exact:true}).click();
    await first.getByRole('heading',{name:'恢复码只展示这一次',exact:true}).waitFor();
    result.count=await first.locator('aside code').count();
    result.signed_in=(await whoAmI(control)).email===cfg.fourth;
    await first.getByRole('button',{name:'我已妥善保存',exact:true}).click();
    await first.getByRole('heading',{name:'恢复码只展示这一次',exact:true}).waitFor({state:'detached'});
    result.passed=!result.shown_before_mfa&&result.count===10&&result.signed_in&&issued===1&&rotated===0;
  });

  const passed=Object.values(scenarios).every(s=>s.passed);
  await context.close();
  console.log(JSON.stringify({passed,steps,scenarios,pageErrors,secret_values_exported:false,external_web_requests_allowed:false}));
  if(!passed)process.exitCode=1;
}catch(error){
  console.log(JSON.stringify({passed:false,stage,steps,scenarios,error_kind:error.name,error_frame:String(error.stack).match(/cookie_order_browser\.mjs:\d+:\d+/)?.[0],pageErrors,secret_values_exported:false,external_web_requests_allowed:false}));
  process.exitCode=1;
}finally{if(browser)await browser.close();}
