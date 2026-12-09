import {describe,it,expect,vi} from 'vitest';
import {AuthClient,AuthError,parseLogin} from '../src/api/auth-client';

const user={id:crypto.randomUUID(),revision:1,created_at:'2026-11-10T00:00:00Z',updated_at:'2026-11-10T00:00:00Z',email:'synthetic@example.test',nickname:'',school:'',major:'',role:'student',status:'active',mfa_enabled:false};
const authenticated={state:'authenticated',challenge_id:null,user,device_id:crypto.randomUUID(),csrf_token:'a'.repeat(43)};
const reauthToken = Buffer.alloc(32, 0xfb).toString('base64url');
describe('formal authentication consumer',()=>{
  it('accepts only the three disjoint complete login states',()=>{
    expect(parseLogin(authenticated).state).toBe('authenticated');
    expect(parseLogin({state:'mfa_required',challenge_id:crypto.randomUUID(),user:null,device_id:null,csrf_token:null,receiver_challenge:'b'.repeat(43)}).state).toBe('mfa_required');
    const recovery={flow_id:crypto.randomUUID(),scope:'mfa_rebind',state:'pending',expires_at:'2026-11-10T00:10:00Z',csrf_token:'a'.repeat(43),receiver_challenge:'b'.repeat(43)};
    expect(parseLogin({state:'recovery_required',challenge_id:null,user:null,device_id:null,csrf_token:null,recovery}).state).toBe('recovery_required');
    for(const bad of [{...authenticated,state:'future_state'},{...authenticated,user:{id:user.id,role:'student',status:'active'}},{...authenticated,extra:true},
      {state:'mfa_required',challenge_id:crypto.randomUUID(),user,device_id:null,csrf_token:null,receiver_challenge:'b'.repeat(43)}])expect(()=>parseLogin(bad)).toThrow(AuthError);
  });
  it('never accepts a delayed authenticated response after local account teardown',async()=>{
    let resolve!:(response:Response)=>void;
    const fetcher=vi.fn(()=>new Promise<Response>(done=>{resolve=done;})) as unknown as typeof fetch;
    const client=new AuthClient(fetcher);client.csrf='a'.repeat(43);
    const pending=client.login({email:user.email,password:'synthetic-password',remember_me:false,device_name:'test'});
    client.clear();resolve(Response.json(authenticated));
    await expect(pending).rejects.toMatchObject({code:'STALE_ACCOUNT'});expect(client.csrf).toBe('');
  });
  it('does not automatically retry a secret operation or an unknown commit',async()=>{
    const fetcher=vi.fn(async()=>Response.json({error:{code:'RESULT_UNKNOWN'}},{status:503}));
    const client=new AuthClient(fetcher);
    await expect(client.request('/auth/mfa/recovery-codes',{})).rejects.toMatchObject({code:'RESULT_UNKNOWN'});
    expect(fetcher).toHaveBeenCalledTimes(1);
    const options=fetcher.mock.calls[0]?.[1] as RequestInit|undefined;
    expect(options?.credentials).toBe('same-origin');expect(options?.cache).toBe('no-store');expect(options?.redirect).toBe('error');
  });
  it('only a 401 session response leads to anonymous protocol bootstrap',async()=>{
    const fetcher=vi.fn(async(path:RequestInfo|URL)=>String(path).endsWith('/auth/session')?Response.json({error:{code:'UNAUTHENTICATED'}},{status:401}):Response.json({csrf_token:'a'.repeat(43),expires_at:'2026-11-10T00:10:00Z'}));
    const client=new AuthClient(fetcher);expect(await client.bootstrap()).toBe(null);expect(client.csrf).toBe('a'.repeat(43));
    const unavailable=new AuthClient(vi.fn(async()=>new Response('',{status:503})));
    await expect(unavailable.bootstrap()).rejects.toBeInstanceOf(AuthError);
  });
  it('an answer about the session that is no longer wanted changes nothing',async()=>{
    const gone=new AuthClient(vi.fn(async()=>Response.json({error:{code:'UNAUTHENTICATED'}},{status:401})));
    gone.csrf='a'.repeat(43);
    expect(await gone.currentSession(()=>false)).toBe(undefined);expect(gone.csrf).toBe('a'.repeat(43));
    expect(await gone.currentSession()).toBe(null);expect(gone.csrf).toBe('');
  });
  it('calls the browser fetch with the global receiver',async()=>{
    const client=new AuthClient(function(this:unknown){expect(this).toBe(globalThis);return Promise.resolve(Response.json({accepted:true}));} as typeof fetch);
    await expect(client.request('/auth/logout',{})).resolves.toEqual({accepted:true});
  });
});

describe('purpose-bound write transport', () => {
  const targetId = '00000000-0000-4000-8000-000000000001';
  const recipient = '00000000-0000-4000-8000-000000000002';
  const reason = 'Synthetic operator action';
  it.each([
    ['adminUpdateUser', 'user', '/admin/users/' + targetId, 'PATCH', { base_revision: 1, status: 'disabled', reason }],
    ['adminUpdateSwitches', 'account', '/admin/switches', 'PATCH', { base_revision: 1, asr_enabled: false, reason }],
    ['adminCreateInvitation', 'account', '/admin/invitations', 'POST', { kind: 'single_use', reason }],
    ['adminRevokeInvitation', 'invitation', '/admin/invitations/' + targetId + '/revoke', 'POST', { reason }],
    ['adminReissueInvitation', 'invitation', '/admin/invitations/' + targetId + '/reissue', 'POST', { reason }],
    ['adminAdjustQuota', 'account', '/admin/quota-adjustments', 'POST', {
      user_id: recipient, bucket_kind: 'summary_month_count', period_start: '2026-11-01T00:00:00Z', additional_units: 1, reason,
    }],
    ['logoutAll', 'account', '/auth/logout-all', 'POST', {}],
  ] as const)('%s posts the proof request and sends the bound write with %s target', async (purpose, kind, path, method, body) => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ reauth_token: reauthToken, expires_at: '2026-11-24T12:05:00Z' }))
      .mockResolvedValueOnce(Response.json({ accepted: true }));
    const client = new AuthClient(fetcher);
    client.csrf = 'c'.repeat(43);
    const target = { kind, id: targetId };
    const key = crypto.randomUUID();
    await client.change(purpose, target, body, 'synthetic-password', '123456', path, key);

    expect(fetcher).toHaveBeenCalledTimes(2);
    const [[proofPath, proof], [writePath, write]] = fetcher.mock.calls;
    expect([proofPath, proof?.method]).toEqual(['/api/web/v1/auth/reauth', 'POST']);
    expect([writePath, write?.method]).toEqual(['/api/web/v1' + path, method]);
    const writeHeaders = new Headers(write?.headers);
    const writeKey = writeHeaders.get('Idempotency-Key');
    expect(writeKey).toBe(key);
    expect(new Headers(proof?.headers).get('Idempotency-Key')).not.toBe(writeKey);
    expect(JSON.parse(String(proof?.body)).operation).toEqual({ purpose, target, candidate_parameters: { idempotency_key: writeKey, body } });
    expect(writeHeaders.get('X-Reauth-Token')).toBe(reauthToken);
    expect(writeHeaders.get('X-CSRF-Token')).toBe(client.csrf);
    expect(JSON.parse(String(write?.body))).toEqual(body);
  });

  it('reuses the original adjustment only on explicit retry and requests a fresh proof', async () => {
    const key = crypto.randomUUID();
    const body = { user_id: recipient, bucket_kind: 'summary_month_count', period_start: '2026-11-01T00:00:00Z', additional_units: 1, reason };
    const target = { kind: 'account', id: targetId } as const;
    const proof = (value: string) => Response.json({ reauth_token: value, expires_at: '2026-11-24T12:05:00Z' });
    const freshToken = Buffer.alloc(32, 0xfa).toString('base64url');
    const receipt = { platform_billing_state: 'normal', asr_enabled: true, ai_enabled: true, buckets: [] };
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(proof(reauthToken))
      .mockRejectedValueOnce(new TypeError('Write response lost'))
      .mockResolvedValueOnce(proof(freshToken))
      .mockResolvedValueOnce(Response.json(receipt));
    const client = new AuthClient(fetcher);
    const send = (mfaCode: string) => client.change('adminAdjustQuota', target, body, 'synthetic-password', mfaCode, '/admin/quota-adjustments', key);

    await expect(send('123456')).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await expect(send('123457')).resolves.toEqual(receipt);
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/web/v1/auth/reauth', '/api/web/v1/admin/quota-adjustments',
      '/api/web/v1/auth/reauth', '/api/web/v1/admin/quota-adjustments',
    ]);
    const headers = fetcher.mock.calls.map(([, request]) => new Headers(request?.headers));
    const requestBodies = fetcher.mock.calls.map(([, request]) => JSON.parse(String(request?.body)));
    expect(requestBodies[0].operation).toEqual({ purpose: 'adminAdjustQuota', target, candidate_parameters: { idempotency_key: key, body } });
    expect(requestBodies[2].operation).toEqual(requestBodies[0].operation);
    expect(requestBodies[2].mfa_code).toBe('123457');
    expect(new Set([key, headers[0].get('Idempotency-Key'), headers[2].get('Idempotency-Key')]).size).toBe(3);
    for (const [index, token] of [[1, reauthToken], [3, freshToken]] as const) {
      expect(headers[index].get('Idempotency-Key')).toBe(key);
      expect(headers[index].get('X-Reauth-Token')).toBe(token);
      expect(requestBodies[index]).toEqual(body);
    }
  });

  it('requires an admin caller to supply the write key before requesting a proof', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = new AuthClient(fetcher);
    // @ts-expect-error JavaScript callers can omit the required admin write key.
    const missingKey = client.change('adminAdjustQuota', { kind: 'account', id: targetId }, {}, 'synthetic-password', '123456', '/admin/quota-adjustments');
    await expect(missingKey).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('credential rejection keeps only a live authentication context',()=>{
  const csrf='c'.repeat(43), nextCsrf='e'.repeat(43);
  const invalid=()=>Response.json({error:{code:'UNAUTHENTICATED'}},{status:401});
  const bootstrap=(value=csrf,receiver_challenge?:string)=>Response.json({csrf_token:value,expires_at:'2026-11-10T23:59:00Z',...(receiver_challenge?{receiver_challenge}:{})});
  it.each(['password','totp','reauth'] as const)('allows explicit corrected %s input after one rejection',async(kind)=>{
    let posts=0;const seen:string[]=[];
    const fetcher=vi.fn(async(path:RequestInfo|URL,options?:RequestInit)=>{
      if(String(path).endsWith('/auth/csrf'))return bootstrap();
      seen.push(new Headers(options?.headers).get('X-CSRF-Token')??'');posts++;
      if(seen.at(-1)!==csrf)return Response.json({error:{code:'FORBIDDEN'}},{status:403});
      return posts===1?invalid():Response.json(kind==='reauth'?{reauth_token:reauthToken}:authenticated);
    });
    const client=new AuthClient(fetcher);client.csrf=csrf;const challenge=crypto.randomUUID();
    const submit=(good:boolean)=>kind==='password'?client.login({email:user.email,password:good?'correct-password':'wrong-password',remember_me:false,device_name:'test'}):kind==='totp'?client.totp(challenge,good?'123457':'123456'):client.request('/auth/reauth',{password:'correct-password',mfa_code:good?'123457':'123456'});
    await expect(submit(false)).rejects.toMatchObject({code:'UNAUTHENTICATED',status:401});
    expect(posts).toBe(1);expect(client.csrf).toBe(csrf);
    await expect(submit(true)).resolves.toBeDefined();
    expect(posts).toBe(2);expect(seen).toEqual([csrf,csrf]);
    expect(fetcher.mock.calls.filter(([path])=>String(path).endsWith('/auth/csrf'))).toHaveLength(1);
  });
  it('preserves the bound recovery key and flow after an incorrect current password',async()=>{
    const flow=crypto.randomUUID(),challenge=crypto.randomUUID();let enrolls=0;
    const fetcher=vi.fn(async(path:RequestInfo|URL,options?:RequestInit)=>{
      const url=String(path);
      if(url.endsWith('/auth/csrf'))return bootstrap(csrf,'b'.repeat(43));
      if(url.endsWith('/auth/login/mfa'))return Response.json({state:'recovery_required',challenge_id:null,user:null,device_id:null,csrf_token:null,recovery:{flow_id:flow,scope:'mfa_rebind',state:'pending',expires_at:'2026-11-10T23:59:00Z',csrf_token:csrf,receiver_challenge:'b'.repeat(43)}});
      const body=JSON.parse(String(options?.body));expect(body.flow_id).toBe(flow);expect(body.receiver_proof.signature).toHaveLength(86);
      expect(new Headers(options?.headers).get('X-CSRF-Token')).toBe(csrf);enrolls++;
      return enrolls===1?invalid():Response.json({enrollment_id:crypto.randomUUID(),receiver_challenge:'d'.repeat(43),otpauth_uri:'synthetic-not-a-seed'});
    });
    const client=new AuthClient(fetcher);client.csrf=csrf;
    await client.recover({state:'mfa_required',challenge_id:challenge,user:null,device_id:null,csrf_token:null,receiver_challenge:'b'.repeat(43)},'r'.repeat(43));
    await expect(client.recoveryAction('enroll','wrong-password')).rejects.toMatchObject({code:'UNAUTHENTICATED'});
    expect(enrolls).toBe(1);await expect(client.recoveryAction('enroll','correct-password')).resolves.toHaveProperty('enrollment_id');expect(enrolls).toBe(2);
  });
  it.each(['/auth/login','/auth/login/mfa','/auth/reauth','/auth/recovery/enroll'])('invalidates an expired context on %s without replaying the write',async(path)=>{
    const fetcher=vi.fn(async(url:RequestInfo|URL)=>String(url).endsWith('/auth/csrf')?bootstrap(nextCsrf):invalid());
    const client=new AuthClient(fetcher);client.csrf=csrf;
    await expect(client.request(path,{password:'synthetic'})).rejects.toMatchObject({code:'AUTH_CONTEXT_EXPIRED',status:401});
    expect(client.csrf).toBe(nextCsrf);expect(fetcher).toHaveBeenCalledTimes(2);
    await expect(client.recoveryAction('enroll','synthetic')).rejects.toMatchObject({code:'UNAUTHENTICATED'});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('clears a genuinely invalid session read',async()=>{
    const client=new AuthClient(vi.fn(async()=>invalid()));client.csrf=csrf;
    await expect(client.request('/me/sessions')).rejects.toMatchObject({code:'AUTH_CONTEXT_EXPIRED'});expect(client.csrf).toBe('');
  });
  it.each(['/auth/reauth','/auth/recovery/enroll','/auth/login/mfa'])('probes a missing-cookie 403 on %s without replaying it',async(path)=>{
    const fetcher=vi.fn(async(url:RequestInfo|URL)=>String(url).endsWith('/auth/csrf')?bootstrap(nextCsrf):Response.json({error:{code:'FORBIDDEN'}},{status:403}));
    const client=new AuthClient(fetcher);client.csrf=csrf;
    await expect(client.request(path,{})).rejects.toMatchObject({code:'AUTH_CONTEXT_EXPIRED'});
    expect(client.csrf).toBe(nextCsrf);expect(fetcher.mock.calls.map(([url])=>String(url))).toEqual(['/api/web/v1'+path,'/api/web/v1/auth/csrf']);
  });
  it('keeps a live context when a write is forbidden for another reason',async()=>{
    const fetcher=vi.fn(async(url:RequestInfo|URL)=>String(url).endsWith('/auth/csrf')?bootstrap():Response.json({error:{code:'FORBIDDEN'}},{status:403}));
    const client=new AuthClient(fetcher);client.csrf=csrf;
    await expect(client.request('/auth/reauth',{})).rejects.toMatchObject({code:'FORBIDDEN',status:403});
    expect(client.csrf).toBe(csrf);expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('fails closed when a forbidden write cannot be checked',async()=>{
    const fetcher=vi.fn(async(url:RequestInfo|URL)=>String(url).endsWith('/auth/csrf')?Response.json({error:{code:'SERVICE_DISABLED'}},{status:503}):Response.json({error:{code:'FORBIDDEN'}},{status:403}));
    const client=new AuthClient(fetcher);client.csrf=csrf;
    await expect(client.request('/auth/reauth',{})).rejects.toMatchObject({code:'AUTH_CONTEXT_EXPIRED'});expect(client.csrf).toBe('');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('does not let a late 403 probe clear a newer scope',async()=>{
    let resolve!:(r:Response)=>void;
    const fetcher=vi.fn(async(url:RequestInfo|URL)=>String(url).endsWith('/auth/csrf')?new Promise<Response>(r=>{resolve=r;}):Response.json({error:{code:'FORBIDDEN'}},{status:403}));
    const client=new AuthClient(fetcher);client.csrf=csrf;const pending=client.request('/auth/reauth',{});
    await vi.waitFor(()=>expect(resolve).toBeTypeOf('function'));client.clear();client.csrf=nextCsrf;resolve(bootstrap());
    await expect(pending).rejects.toMatchObject({code:'STALE_ACCOUNT'});expect(client.csrf).toBe(nextCsrf);
  });
  it('does not tear down a newer context when the read-only probe completes late',async()=>{
    let resolve!:(r:Response)=>void;
    const fetcher=vi.fn(async(path:RequestInfo|URL)=>String(path).endsWith('/auth/csrf')?new Promise<Response>(r=>{resolve=r;}):invalid());
    const client=new AuthClient(fetcher);client.csrf=csrf;
    const pending=client.login({email:user.email,password:'wrong-password',remember_me:false,device_name:'test'});
    await vi.waitFor(()=>expect(resolve).toBeTypeOf('function'));
    client.clear();client.csrf=nextCsrf;resolve(bootstrap());
    await expect(pending).rejects.toMatchObject({code:'STALE_ACCOUNT'});expect(client.csrf).toBe(nextCsrf);
  });
});
