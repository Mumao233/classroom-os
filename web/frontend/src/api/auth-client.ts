import type { components } from '../generated/openapi';
import { ALPHA_BETA } from '../app/access';
import canonicalize from 'canonicalize';
import { AuthenticatedCache } from '../cache/auth-cache';
import type { CacheOptions } from '../cache/types';
import { AuthenticatedOfflineSync } from '../sync/authenticated-sync';
import type { OfflineSyncOptions } from '../sync/authenticated-sync';

type S = components['schemas'];
type Login = S['LoginResult'];
type Recovery = S['AutomaticRecoveryContext'];
type Reauth = S['ReauthOperation'];
type ChangeInput = [target: Reauth['target'], body: Record<string, unknown>, password: string];
export class AuthError extends Error {
  constructor(readonly code: string, readonly status = 0) { super(code); this.name = 'AuthError'; }
}
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => k in v);
const user = (v: unknown) => object(v) && exact(v,['id','revision','created_at','updated_at','email','nickname','school','major','role','status','mfa_enabled'])
  && uuid(v.id) && Number.isInteger(v.revision) && Number(v.revision)>=1 && ['created_at','updated_at'].every(k=>typeof v[k]==='string'&&Number.isFinite(Date.parse(v[k] as string)))
  && ['email','nickname','school','major'].every(k=>typeof v[k]==='string') && ['student','admin'].includes(String(v.role)) && v.status==='active' && typeof v.mfa_enabled==='boolean';
/** A complete session answer, or null. Reading it changes nothing. */
export function sessionContext(v: unknown): S['SessionContext'] | null {
  return object(v) && exact(v,['user','device_id','session_id','csrf_token']) && user(v.user) && uuid(v.device_id) && uuid(v.session_id) && token(v.csrf_token)
    ? v as S['SessionContext'] : null;
}

export function parseLogin(value: unknown): Login {
  if (!object(value)) throw new AuthError('INCOMPATIBLE_CLIENT');
  const base = ['state', 'challenge_id', 'user', 'device_id', 'csrf_token'];
  if (value.state === 'authenticated' && exact(value, base) && value.challenge_id === null && uuid(value.device_id) && token(value.csrf_token)
    && user(value.user)) return value as Login;
  if (value.state === 'mfa_required' && exact(value, [...base, 'receiver_challenge']) && uuid(value.challenge_id) && token(value.receiver_challenge)
    && value.user === null && value.device_id === null && value.csrf_token === null) return value as Login;
  if (value.state === 'recovery_required' && exact(value, [...base, 'recovery']) && value.challenge_id === null && value.user === null && value.device_id === null
    && value.csrf_token === null && object(value.recovery) && exact(value.recovery, ['flow_id','scope','state','expires_at','csrf_token','receiver_challenge'])
    && uuid(value.recovery.flow_id) && value.recovery.scope === 'mfa_rebind' && value.recovery.state === 'pending' && token(value.recovery.csrf_token)
    && token(value.recovery.receiver_challenge) && typeof value.recovery.expires_at === 'string' && Number.isFinite(Date.parse(value.recovery.expires_at))) return value as Login;
  throw new AuthError('INCOMPATIBLE_CLIENT');
}

const bytes = (s: string) => new TextEncoder().encode(s);
const encode = (raw: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(raw))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
function canonical(value: unknown): string {
  const result=canonicalize(value);
  if (typeof result!=='string') throw new AuthError('VALIDATION_FAILED');
  return result;
}
async function sha(value: string) { return crypto.subtle.digest('SHA-256', bytes(value)); }

/** Cookies remain HttpOnly. CSRF, pending seeds, codes and private keys are memory-only. */
export class SessionClient {
  csrf = '';
  /** The server is still in automatic-recovery scope, but this page no longer holds the
   * memory-only receiver key (for example after a reload), so the flow cannot continue here. */
  orphanedRecovery = false;
  private generation = 0;
  /** Server clock minus this browser's clock as of the latest request's sending, from its answer's Date header (null without one). */
  private clockOffset: number | null = null;
  private receiver?: CryptoKeyPair;
  private recovery?: Recovery;
  private session: S['SessionContext'] | null = null;
  private lastSessionId: string | null = null;
  private sessionListeners = new Set<(session: S['SessionContext'] | null) => void>();
  // Bind the response header to the exact body. A late /session read must
  // never lift the initial-password restriction from another account.
  private readonly passwordChanges = new WeakMap<S['SessionContext'], boolean>();
  requiresPasswordChange(session: S['SessionContext']) {
    return ALPHA_BETA && this.passwordChanges.get(session) !== false;
  }
  constructor(private transport: typeof fetch = fetch) {}
  private publishSession(session: S['SessionContext'] | null) {
    this.session = session;
    for (const listener of this.sessionListeners) listener(session);
  }
  subscribeSession(listener: (session: S['SessionContext'] | null) => void) {
    this.sessionListeners.add(listener);
    listener(this.session);
    return () => { this.sessionListeners.delete(listener); };
  }
  /** Answers to requests already sent no longer reach this page (another account took the cookie). */
  abandonPending() { this.generation++; }
  clear() { this.generation++; this.csrf = ''; this.receiver = undefined; this.recovery = undefined; this.orphanedRecovery = false; this.publishSession(null); }
  private async checkRejectedContext(generation: number, sentCsrf: string) {
    // Probe the cookie/CSRF context only; matching CSRF does not establish that
    // an MFA challenge is still valid. Never replay the rejected write.
    try {
      const current=await this.request<S['CsrfBootstrap']>('/auth/csrf');
      if(generation!==this.generation || this.csrf!==sentCsrf)throw new AuthError('STALE_ACCOUNT');
      if(!token(current.csrf_token))throw new AuthError('OUTPUT_INVALID');
      if(current.csrf_token!==sentCsrf) {
        this.clear(); this.csrf=current.csrf_token;
        throw new AuthError('AUTH_CONTEXT_EXPIRED',401);
      }
      if(this.recovery && current.receiver_challenge)this.recovery={...this.recovery,receiver_challenge:current.receiver_challenge};
    } catch(error) {
      if(error instanceof AuthError && ['STALE_ACCOUNT','AUTH_CONTEXT_EXPIRED'].includes(error.code))throw error;
      if(generation!==this.generation || this.csrf!==sentCsrf)throw new AuthError('STALE_ACCOUNT');
      this.clear(); throw new AuthError('AUTH_CONTEXT_EXPIRED',401);
    }
  }
  /** Server time minus local time as of the latest answer, so a server deadline can be read on this browser's clock. */
  serverClockOffset(): number | null { return this.clockOffset; }

  async request<T>(path: string, body?: unknown, options: { key?: string; reauth?: string; method?: 'POST' | 'PATCH'; signal?: AbortSignal } = {}): Promise<T> {
    const generation = this.generation;
    const sentCsrf = this.csrf;
    const privateRead = ALPHA_BETA && body === undefined && path !== '/auth/session' && path !== '/auth/csrf' && path !== '/meta';
    if (privateRead && (!sentCsrf || !this.session || this.requiresPasswordChange(this.session))) throw new AuthError('STALE_ACCOUNT');
    let response: Response;
    // Taken before sending: the server stamped its Date after this, so date - sent never understates the offset, and a
    // deadline converted with it cannot be pushed later by the time the answer spent on its way back.
    const sent = Date.now();
    try {
      response = await this.transport.call(globalThis, '/api/web/v1' + path, { method: body === undefined ? 'GET' : options.method ?? 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        ...(options.signal ? { signal: options.signal } : {}),
        headers: body === undefined ? (privateRead ? { 'X-CSRF-Token': sentCsrf } : {}) : { 'Content-Type': 'application/json', 'X-CSRF-Token': sentCsrf, 'Idempotency-Key': options.key ?? crypto.randomUUID(), ...(options.reauth ? {'X-Reauth-Token': options.reauth} : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      // A write whose response never arrived may still have committed: recovery codes,
      // proofs and email tokens can already be consumed. Never present that as retryable.
      throw new AuthError(body === undefined ? 'STORAGE_UNAVAILABLE' : 'RESULT_UNKNOWN');
    }
    if (generation !== this.generation) throw new AuthError('STALE_ACCOUNT');
    const date = Date.parse(response.headers?.get?.('Date') ?? '');
    if (Number.isFinite(date)) this.clockOffset = date - sent;
    let value: unknown;
    try { value = await response.json(); } catch {
      // Same for an unreadable body, unless the status is a definitive client rejection.
      const unknown = body !== undefined && (response.ok || response.status >= 500);
      throw new AuthError(unknown ? 'RESULT_UNKNOWN' : 'OUTPUT_INVALID', response.status);
    }
    if (generation !== this.generation) throw new AuthError('STALE_ACCOUNT');
    if (!response.ok) {
      const code = object(value) && object(value.error) && typeof value.error.code === 'string' ? value.error.code : 'STORAGE_UNAVAILABLE';
      if (body!==undefined && [401,403].includes(response.status) && path!=='/auth/csrf') {
        await this.checkRejectedContext(generation,sentCsrf);
      } else if (response.status === 401 && path!=='/auth/session') {
          this.clear(); throw new AuthError('AUTH_CONTEXT_EXPIRED',401);
      }
      throw new AuthError(code, response.status);
    }
    if (ALPHA_BETA && path === '/auth/session') {
      const session = sessionContext(value);
      const flag = response.headers.get('X-Password-Change-Required');
      if (!session || (flag !== '0' && flag !== '1') || (session.user.role === 'admin' && !session.user.mfa_enabled)) {
        throw new AuthError('OUTPUT_INVALID');
      }
      this.passwordChanges.set(session, flag === '1');
    }
    return value as T;
  }
  /** False from the moment a session-ending request is sent until the server confirms the session again. */
  get signedIn() { return this.session !== null; }
  holds(expected: S['SessionContext']) {
    return this.session?.session_id === expected.session_id && this.session.user.id === expected.user.id
      && this.session.device_id === expected.device_id;
  }
  /**
   * The session the cookie belongs to now. `null` is the server's own answer, whatever happens afterwards.
   * A question that `wanted` no longer needs when it is answered changes nothing and gives `undefined`: the
   * answer may already show the effect of a command whose own answer is still being read.
   */
  async currentSession(): Promise<S['SessionContext'] | null>;
  async currentSession(wanted: () => boolean): Promise<S['SessionContext'] | null | undefined>;
  async currentSession(wanted = () => true) {
    try {
      const session = await this.request<S['SessionContext']>('/auth/session');
      if (!wanted()) return undefined;
      if (!sessionContext(session)) throw new AuthError('OUTPUT_INVALID');
      // An answer to the previous session's request never reaches the next one.
      if (this.lastSessionId !== null && this.lastSessionId !== session.session_id) this.generation++;
      this.lastSessionId = session.session_id;
      this.csrf = session.csrf_token; this.publishSession(session); return session;
    } catch (e) { if (!(e instanceof AuthError) || e.status !== 401) throw e; }
    if (!wanted()) return undefined;
    this.clear();
    return null;
  }
  async bootstrap() {
    const session = await this.currentSession();
    if (!session) await this.refreshCsrf();
    return session;
  }
  /**
   * Like bootstrap(), but reads the CSRF context before the session, for a page that has just
   * ended its own session while other tabs may sign in. A sign-in landing between the two reads
   * shows up in the session read and is adopted. When no session answers, the CSRF context is read
   * again (a session seen by the first read may have ended since), so the page never offers a form
   * with another scope's token.
   */
  async settle() {
    await this.refreshCsrf();
    const session = await this.currentSession();
    if (session) this.orphanedRecovery = false;
    else await this.refreshCsrf();
    return session;
  }
  async refreshCsrf() {
    const value = await this.request<S['CsrfBootstrap']>('/auth/csrf');
    if (!token(value.csrf_token)) throw new AuthError('OUTPUT_INVALID');
    this.csrf = value.csrf_token;
    // Only a recovery-scoped context carries a receiver challenge.
    this.orphanedRecovery = !this.recovery && !!value.receiver_challenge;
    if (this.recovery && value.receiver_challenge) this.recovery = {...this.recovery, receiver_challenge: value.receiver_challenge};
    return value;
  }
  private accept(result: Login) {
    if (result.state === 'authenticated') this.csrf = result.csrf_token;
    if (result.state === 'recovery_required') { this.recovery = result.recovery; this.csrf = result.recovery.csrf_token; }
    return result;
  }
  async login(body: S['LoginRequest']) {
    this.generation++; this.publishSession(null);
    return this.accept(parseLogin(await this.request('/auth/login', body)));
  }
  async totp(challenge_id: string, code: string) { return this.accept(parseLogin(await this.request('/auth/login/mfa', {factor_type: 'totp', challenge_id, code}))); }
  private async proof(body: Record<string, unknown>, path: string, key: string, kind: string, context: string, challenge: string, jwk: S['ReceiverPublicKey']) {
    if (!this.receiver || !token(challenge)) throw new AuthError('UNAUTHENTICATED');
    const thumb = encode(await sha(canonical(jwk)));
    const bodyHash = [...new Uint8Array(await sha(canonical(body)))].map(x => x.toString(16).padStart(2,'0')).join('');
    const message = ['ClassroomOS.Web.ReceiverPoP.v1','POST','/api/web/v1'+path,key,kind,context,thumb,challenge,bodyHash].join('\n');
    const signature = await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'}, this.receiver.privateKey, bytes(message));
    if (signature.byteLength !== 64) throw new AuthError('INCOMPATIBLE_CLIENT');
    return {challenge, signature:encode(signature)};
  }
  private async publicKey(): Promise<S['ReceiverPublicKey']> {
    if (!this.receiver) throw new AuthError('UNAUTHENTICATED');
    const jwk = await crypto.subtle.exportKey('jwk', this.receiver.publicKey);
    if (!jwk.x || !jwk.y) throw new AuthError('INCOMPATIBLE_CLIENT');
    return {kty:'EC', crv:'P-256', x:jwk.x, y:jwk.y};
  }
  async recover(challenge: Extract<Login,{state:'mfa_required'}>, code: string) {
    const generation=this.generation;
    const receiver = await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'}, false, ['sign','verify']);
    if(generation!==this.generation)throw new AuthError('STALE_ACCOUNT');
    this.receiver=receiver;
    const jwk = await this.publicKey(), key = crypto.randomUUID(), path = '/auth/login/mfa';
    const body = {factor_type:'recovery_code', challenge_id:challenge.challenge_id, code, receiver_public_key:jwk};
    const receiver_proof = await this.proof(body,path,key,'login_challenge',challenge.challenge_id,challenge.receiver_challenge,jwk);
    if(generation!==this.generation)throw new AuthError('STALE_ACCOUNT');
    return this.accept(parseLogin(await this.request(path,{...body,receiver_proof},{key})));
  }
  async recoveryAction(action:'enroll'|'confirm', password:string, enrollment_id?:string, code?:string) {
    if (!this.recovery) throw new AuthError('UNAUTHENTICATED');
    const generation=this.generation;
    const key = crypto.randomUUID(), path = '/auth/recovery/'+action;
    const body: Record<string,unknown> = {flow_id:this.recovery.flow_id,password,...(action==='confirm'?{enrollment_id,code}:{})};
    const receiver_proof = await this.proof(body,path,key,'automatic_recovery',this.recovery.flow_id,this.recovery.receiver_challenge,await this.publicKey());
    if(generation!==this.generation)throw new AuthError('STALE_ACCOUNT');
    const value = await this.request<S['RecoveryReceiverEnrollment']|S['RecoveryCompleted']>(path,{...body,receiver_proof},{key});
    if ('receiver_challenge' in value) this.recovery = {...this.recovery,receiver_challenge:value.receiver_challenge};
    else this.clear();
    return value;
  }
  /** Admin callers retain the original target, body and write key until the outcome is known.
   * Each explicit call obtains a new proof with its own request key. */
  async change(purpose: Exclude<Reauth['purpose'], `admin${string}`>, ...args: [...ChangeInput, mfa_code?: string, path?: string, beforeEnd?: () => Promise<void>]): Promise<unknown>;
  async change(purpose: Reauth['purpose'], ...args: [...ChangeInput, mfa_code: string | undefined, path: string, writeKey: string]): Promise<unknown>;
  async change(purpose: Reauth['purpose'], target: Reauth['target'], body: Record<string, unknown>, password: string, mfa_code?: string, path?: string, final?: string | (() => Promise<void>)) {
    const writeKey = typeof final === 'string' ? final : undefined;
    const beforeEnd = typeof final === 'function' ? final : undefined;
    const generation = this.generation;
    if (!path || (purpose.startsWith('admin') && !writeKey)) throw new AuthError('VALIDATION_FAILED');
    const ending = ['logoutAll', 'changePassword', 'confirmMfa', 'disableMfa', 'deleteAccount'].includes(purpose)
      || (purpose === 'revokeDevice' && target.id === this.session?.device_id);
    if (ending && !beforeEnd) this.publishSession(null);
    const key = writeKey ?? crypto.randomUUID();
    const writeBody = structuredClone(body);
    const operation={purpose,target,candidate_parameters:{idempotency_key:key,body:writeBody}};
    const proof=await this.request<S['ReauthResult']>('/auth/reauth',{password,...(mfa_code?{mfa_code}:{}),operation});
    // Reauthentication can take long enough for another tab to add work. Inspect it before locking the queue.
    if (ending && beforeEnd) {
      await beforeEnd();
      if (generation !== this.generation) throw new AuthError('STALE_ACCOUNT');
      this.publishSession(null);
    }
    // An explicit retry gets a fresh proof. The write endpoint decides how to replay its receipt.
    const method = purpose === 'adminUpdateUser' || purpose === 'adminUpdateSwitches' ? 'PATCH' : 'POST';
    return this.request<unknown>(path,writeBody,{key,reauth:proof.reauth_token,method});
  }
  async logout() {
    const generation = this.generation;
    this.publishSession(null);
    // Abandoned meanwhile (another account took the cookie): the page may already hold that account's session.
    try { await this.request('/auth/logout',{}); } finally { if (generation === this.generation) this.clear(); }
  }
}

/** Only the full client links the offline stores and recording codecs. */
export class AuthClient extends SessionClient {
  createTrustedCache(options: CacheOptions = {}) { return new AuthenticatedCache(this, options); }
  createOfflineSync(options: OfflineSyncOptions = {}) { return new AuthenticatedOfflineSync(this, options); }
}
