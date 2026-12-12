export interface paths {
    "/meta": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getMeta
         * @description 匿名、只读、no-store。返回服务端时钟、实际部署版本、有效能力与限额，供客户端检查最低构建。服务端按当前 capture_policy 的三项版本一次发布配套文案，文案变化必须换版。capture_consents=null 时准备页禁用开始采集。读取不创建授权记录。
         */
        get: operations["getMeta"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/csrf": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getCsrf
         * @description Creates/refreshes random preauth-session cookie and bound CSRF token; same-origin no-store; Origin/Fetch-Metadata checked. Authenticated callers obtain token bound to current session. Secret-bearing response is never stored in operation_receipts. Recheck identity, authorization, epochs and expiry before reissuing; never replay old key/cookie/ticket. A valid automatic recovery cookie selects only its own restricted CSRF/receiver challenge; ordinary session, preauth and recovery material cannot substitute. Expired/consumed recovery cookie is not a terminal-status credential.
         */
        get: operations["getCsrf"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/register": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * register
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. New password uses Student min 6/Admin min 12 from trusted server role and Unicode code-point rules; local approved list mandatory. If none valid, 503 SERVICE_DISABLED retryable true without reset/reauth consumption or success receipt; do not disable normal login or send password plaintext to a provider.
         */
        post: operations["register"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/verify-email": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * verifyEmail
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["verifyEmail"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/resend-verification": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * resendVerification
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["resendVerification"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/login": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * login
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret-bearing response is never stored in operation_receipts. Recheck identity, authorization, epochs and expiry before reissuing; never replay old key/cookie/ticket. Local password-list failure does not block normal existing-password login. Admin MFA is mandatory; Student MFA is required when enrolled. Only authenticated establishes full cookie/user/device/CSRF; mfa_required and recovery_required are strictly disjoint restricted results. remember_me only changes Student cookie persistence.
         */
        post: operations["login"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/session": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getSessionContext
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret-bearing response is never stored in operation_receipts. Recheck identity, authorization, epochs and expiry before reissuing; never replay old key/cookie/ticket. Full session only; recovery/preauth cookies return no User or normal context. Use current PG user/session/device/epoch, server role/factor and strict idle/absolute deadlines; no cached Principal fallback.
         */
        get: operations["getSessionContext"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/login/mfa": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * completeLoginMfa
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret-bearing response is never stored in operation_receipts. Recheck identity, authorization, epochs and expiry before reissuing; never replay old key/cookie/ticket. factor_type is mandatory. totp can complete full authentication; recovery_code must verify receiver PoP, consume one code and return recovery_required only. Its password challenge, account/credential epoch and budgets must remain valid; if a consumed recovery-code request loses its secret response, never blindly consume another code or replay a cap; require separately reviewed fresh authorization.
         */
        post: operations["completeLoginMfa"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/logout": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * logout
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Current-session logout never requires additional reauth; revoke the server session (or, with the recovery-scoped CSRF token, abandon the automatic recovery flow). The answer sets no cookie and never expires one: the revoked cookie stays in the browser, inert, until a later sign-in overwrites it.
         */
        post: operations["logout"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/logout-all": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * logoutAll
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. S2 route-mapping candidate: Student 600s/Admin 300s, exact account/body/key binding.
         */
        post: operations["logoutAll"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/reauth": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * reauthenticate
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret-bearing response is never stored in operation_receipts. Recheck identity, authorization, epochs and expiry before reissuing; never replay old key/cookie/ticket. Strict operation binding is mandatory; server derives risk and authorization, verifies current factors, computes an internal keyed canonical-parameter commitment, and never returns or logs low-entropy password SHA/candidate body. Student recovery purposes merely bridge a proof to an independently authorized local broker, never execute public issue/complete/status. The raw-body S2 candidate is 32 KiB here only because current and candidate passwords can both be present. Administrator writes use their exact operationId as purpose and require current password and TOTP. A valid admin session receives 503 SERVICE_DISABLED before proof issuance for an unmounted write.
         */
        post: operations["reauthenticate"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/password/forgot": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * forgotPassword
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["forgotPassword"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/password/reset": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * resetPassword
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. New password uses Student min 6/Admin min 12 from trusted server role and Unicode code-point rules; local approved list mandatory. If none valid, 503 SERVICE_DISABLED retryable true without reset/reauth consumption or success receipt; do not disable normal login or send password plaintext to a provider. Password change/reset never clears MFA or logs in; atomically increase security_epoch and revoke old derived authorizations.
         */
        post: operations["resetPassword"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/password/change": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * changePassword
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Maximum 300s; server role and local list rechecked before consuming proof or success receipt; atomic password/epoch/full revocation. New password uses Student min 6/Admin min 12 from trusted server role and Unicode code-point rules; local approved list mandatory. If none valid, 503 SERVICE_DISABLED retryable true without reset/reauth consumption or success receipt; do not disable normal login or send password plaintext to a provider. Password change/reset never clears MFA or logs in; atomically increase security_epoch and revoke old derived authorizations.
         */
        post: operations["changePassword"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/email/change": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * requestEmailChange
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Maximum 300s; binds exact new email; verified new-email proof required before login identity changes.
         */
        post: operations["requestEmailChange"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/email/confirm": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * confirmEmailChange
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["confirmEmailChange"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/mfa/enroll": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * enrollMfa
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret-bearing response is never stored in operation_receipts. Recheck identity, authorization, epochs and expiry before reissuing; never replay old key/cookie/ticket. First optional Student factor: R2; replacing an existing factor: R3. No ordinary Admin session without MFA and no public first-Admin bootstrap.
         */
        post: operations["enrollMfa"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/mfa/confirm": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * confirmMfa
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret is displayed only in first response, never saved in generic receipts. Lost-response retry returns 409 SECRET_ALREADY_ISSUED; reauthenticate then explicitly rotate/reissue with new operation, invalidating old secret. Separate proof bound to enrollment and code/body; first Student enrollment R2, existing-factor replacement R3. Ordinary enrollment only; never manual/automatic recovery final. Its existing RecoveryCodes first-response contract applies to ordinary enrollment only; it must reject recovery cookies and manual receiver contexts rather than act as recovery finalize.
         */
        post: operations["confirmMfa"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/mfa/disable": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * disableMfa
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Single-use maximum 120s; Admin disable is forbidden, regardless of a valid proof; Student current factor required if enrolled.
         */
        post: operations["disableMfa"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/mfa/recovery-codes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * rotateRecoveryCodes
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret is displayed only in first response, never saved in generic receipts. Lost-response retry returns 409 SECRET_ALREADY_ISSUED; reauthenticate then explicitly rotate/reissue with new operation, invalidating old secret. S2 route-mapping candidate: single-use maximum 120s; full login plus current factor required; explicit first generation or whole-group rotation, one display only. Keep operationId rotateRecoveryCodes. After full password/new-MFA login this is also the explicit first-group generation when recovery final left no group. No flow cookie, old cap, CLI or status may call it; same-key lost-response retry remains 409 SECRET_ALREADY_ISSUED.
         */
        post: operations["rotateRecoveryCodes"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getMe
         * @description 从当前有效会话读取本人 User。未登录或会话已失效返回 401 UNAUTHENTICATED。
         */
        get: operations["getMe"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * updateProfile
         * @description 只更新当前会话本人的昵称、学校和专业，空字符串用于清空。base_revision 须等于修改对象的当前 revision，冲突返回 409 REVISION_CONFLICT 和 current_revision。写入原子提交并推进一个修订号，省略的字段保留。按声明的 CSRF 与 Idempotency-Key 请求头写入。重新鉴权后，同操作、同键、同目标和正文重放收据，同键异体返回 409 IDEMPOTENCY_MISMATCH。输入无效返回 422 VALIDATION_FAILED。至少提交一项可修改字段，仅有 base_revision 返回 422 VALIDATION_FAILED。
         */
        patch: operations["updateProfile"];
        trace?: never;
    };
    "/me/preferences": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getPreferences
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getPreferences"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * updatePreferences
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        patch: operations["updatePreferences"];
        trace?: never;
    };
    "/me/quota": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getQuota
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getQuota"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/sessions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listSessions
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["listSessions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/security-events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listSecurityEvents
         * @description Alpha 延后此操作。客户端隐藏入口、跳过预取和重试。保留路径供后续版本使用，当前服务可不挂载。
         */
        get: operations["listSecurityEvents"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/sessions/{session_id}/revoke": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * revokeSession
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Owned other session only; use logout for the current session without extra reauth. Student 600s/Admin 300s.
         */
        post: operations["revokeSession"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/devices": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listDevices
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["listDevices"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/devices/trust": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * trustDevice
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. S2 route-mapping candidate; binds current device and exact consent/body. Existing PR-05a trust/cache security POC gate remains; no recording consent coercion.
         */
        post: operations["trustDevice"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/devices/{device_id}/revoke": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * revokeDevice
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Owned device and derived sessions/grants; Student 600s/Admin 300s, exact target/body/key.
         */
        post: operations["revokeDevice"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/cache-unlock": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * unlockCache
         * @description Online reauthentication and active device/key-epoch checks. TLS no-store response; key held in page memory only. Feature disabled until PR-05a security POC approval. Secret-bearing response is never stored in operation_receipts. Recheck identity, authorization, epochs and expiry before reissuing; never replay old key/cookie/ticket. Recording keys require separate consent for this class and capture epoch. Only the encrypt capability may continue beyond 30 minutes, bounded by the active capture lease.
         */
        post: operations["unlockCache"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/cache-pending": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * reportCachePending
         * @description The current device reports how many unsynced items it holds under its own current trusted drafts or consented recording key. Advisory: used only to avoid reminders about empty keys. It never shortens or extends retention.
         */
        post: operations["reportCachePending"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/cache-recovery": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listRecoverableCacheKeys
         * @description Historical draft and recording keys of this account whose source device has no valid session left, oldest deadline first. Excludes destroyed and resolved keys and every learning key. Returns 503 SERVICE_DISABLED while cache recovery is off.
         */
        get: operations["listRecoverableCacheKeys"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/cache-recover": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * recoverCache
         * @description Releases one historical key to the current device for reading. Requires a session established by a complete login after superseded_at, a recent recoverCache proof and the explicit confirmation, all bound to the owner, session, source device, current device, key_id and Idempotency-Key. The current device need not be trusted. Another owner, or a device, scope or classroom that does not match the key, is NOT_FOUND. A destroyed or resolved key is GONE. Secret-bearing response is never stored in operation_receipts.
         */
        post: operations["recoverCache"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/cache-recovery/{key_id}/resolve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * resolveRecoverableCacheKey
         * @description Records that everything left under a historical key was synced, exported or abandoned. Accepted only from the session that recovered this key, so the recoverCache proof already covers it; otherwise REAUTH_REQUIRED. The wrapped key is destroyed 24 hours later. The same Idempotency-Key and body return the original result; a different outcome after resolution is IDEMPOTENCY_MISMATCH for the same key and GONE for a new one.
         */
        post: operations["resolveRecoverableCacheKey"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/deletion-preview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * previewAccountDeletion
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["previewAccountDeletion"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/me/delete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * deleteAccount
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Single-use maximum 120s and exact confirmation/body/key; preserve tombstones/receipts/raw/unknown charge risk and existing deletion semantics.
         */
        post: operations["deleteAccount"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/semesters": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listSemesters
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。列出本人所有存续学期，含已归档，按 created_at DESC、id ASC。逐页鉴权并过滤墓碑后分页。每个查询参数至多一次，默认 20 项，上限 100，末页 next_cursor=null。游标绑定主体、操作、父级、筛选与排序。非法、篡改或跨作用域返回 422 VALIDATION_FAILED，过期返回 409 CURSOR_EXPIRED，须从首页重新读取。
         */
        get: operations["listSemesters"];
        put?: never;
        /**
         * createSemester
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。创建未归档学期，允许同名；未填学年或日期为 null。两日期均有值时起日不得晚于止日。按声明的 CSRF 与 Idempotency-Key 请求头写入。重新鉴权后，同操作、同键、同目标和正文重放收据，同键异体返回 409 IDEMPOTENCY_MISMATCH。输入无效返回 422 VALIDATION_FAILED。
         */
        post: operations["createSemester"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/semesters/{semester_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getSemester
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。省略 revision 读取最新投影；指定时只返回该修订。精确修订不可读时返回 409 REVISION_CONFLICT。归档后仍可凭 ID 读取。
         */
        get: operations["getSemester"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * updateSemester
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。按变更后的完整日期检查起止顺序。可空字段传 null 才清空。archived 只改变该学期标记，保留子孙的独立归档值和内容。base_revision 须等于修改对象的当前 revision，冲突返回 409 REVISION_CONFLICT 和 current_revision。写入原子提交并推进一个修订号，省略的字段保留。按声明的 CSRF 与 Idempotency-Key 请求头写入。重新鉴权后，同操作、同键、同目标和正文重放收据，同键异体返回 409 IDEMPOTENCY_MISMATCH。输入无效返回 422 VALIDATION_FAILED。至少提交一项可修改字段，仅有 base_revision 返回 422 VALIDATION_FAILED。
         */
        patch: operations["updateSemester"];
        trace?: never;
    };
    "/semesters/{semester_id}/deletion-preview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * previewSemesterDeletion
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["previewSemesterDeletion"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/semesters/{semester_id}/delete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * deleteSemester
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["deleteSemester"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/courses": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listCourses
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。semester_id 可选；archived 省略或 false 仅未归档课程，true 仅已归档课程。q 去首尾空白后对中英文课程名做忽略大小写的字面子串匹配。recent 按 last_class_session_at DESC NULLS LAST、updated_at DESC、id ASC；name 按中文（zh-CN）名称升序、id ASC。课程计数含所有存续课堂，最近上课时间取其中最大的非空 started_at，无则 null。逐页鉴权并过滤墓碑后分页。每个查询参数至多一次，默认 20 项，上限 100，末页 next_cursor=null。游标绑定主体、操作、父级、筛选与排序。非法、篡改或跨作用域返回 422 VALIDATION_FAILED，过期返回 409 CURSOR_EXPIRED，须从首页重新读取。 课程中每节课堂的 started_at 与 getClassSession 一致：有采集 epoch 时取最早 wall_started_at，否则取课堂记录的 started_at。
         */
        get: operations["listCourses"];
        put?: never;
        /**
         * createCourse
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。在本人指定学期创建未归档课程，允许同名，语言默认 auto，颜色 blue、图标 book，未填英文名、教师、教室投影为空字符串。同时创建 syllabus 为空串、glossary 为空数组、语言相同的不可变资料 v1。按声明的 CSRF 与 Idempotency-Key 请求头写入。重新鉴权后，同操作、同键、同目标和正文重放收据，同键异体返回 409 IDEMPOTENCY_MISMATCH。输入无效返回 422 VALIDATION_FAILED。
         */
        post: operations["createCourse"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/courses/{course_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getCourse
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。省略 revision 读取最新投影；指定时只返回该修订。精确修订不可读时返回 409 REVISION_CONFLICT。归档后仍可凭 ID 读取。
         */
        get: operations["getCourse"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * updateCourse
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。可改归属到本人存续学期。archived 切换活动列表可见性，保留历史和访问权。语言是后续新课堂的默认值；单独更新课程语言不会重写已有材料版本或课堂。base_revision 须等于修改对象的当前 revision，冲突返回 409 REVISION_CONFLICT 和 current_revision。写入原子提交并推进一个修订号，省略的字段保留。按声明的 CSRF 与 Idempotency-Key 请求头写入。重新鉴权后，同操作、同键、同目标和正文重放收据，同键异体返回 409 IDEMPOTENCY_MISMATCH。输入无效返回 422 VALIDATION_FAILED。至少提交一项可修改字段，仅有 base_revision 返回 422 VALIDATION_FAILED。
         */
        patch: operations["updateCourse"];
        trace?: never;
    };
    "/courses/{course_id}/deletion-preview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * previewCourseDeletion
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["previewCourseDeletion"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/courses/{course_id}/delete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * deleteCourse
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["deleteCourse"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/courses/{course_id}/materials": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listCourseMaterials
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。按 revision DESC、id ASC 返回本课程所有仍可读的材料版本，第一页首项是当前版本。逐页鉴权并过滤墓碑后分页。每个查询参数至多一次，默认 20 项，上限 100，末页 next_cursor=null。游标绑定主体、操作、父级、筛选与排序。非法、篡改或跨作用域返回 422 VALIDATION_FAILED，过期返回 409 CURSOR_EXPIRED，须从首页重新读取。
         */
        get: operations["listCourseMaterials"];
        put?: never;
        /**
         * writeCourseMaterial
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。base_revision 针对本课程当前材料版本，冲突返回 409 REVISION_CONFLICT 及当前材料修订号。完整提交 syllabus、glossary、language，创建新不可变 ID，材料修订号加一；同一事务推进课程指针、课程 revision 及语言默认值。已有课堂保留原材料与语言。按声明的 CSRF 与 Idempotency-Key 请求头写入。重新鉴权后，同操作、同键、同目标和正文重放收据，同键异体返回 409 IDEMPOTENCY_MISMATCH。输入无效返回 422 VALIDATION_FAILED。
         */
        post: operations["writeCourseMaterial"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listClassSessions
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。course_id 可选；不限制父级归档状态。按 COALESCE(started_at,created_at) DESC、id ASC 跨页返回最近课堂。逐页鉴权并过滤墓碑后分页。每个查询参数至多一次，默认 20 项，上限 100，末页 next_cursor=null。游标绑定主体、操作、父级、筛选与排序。非法、篡改或跨作用域返回 422 VALIDATION_FAILED，过期返回 409 CURSOR_EXPIRED，须从首页重新读取。 排序使用 getClassSession 的同一有效 started_at。
         */
        get: operations["listClassSessions"];
        put?: never;
        /**
         * createClassSession
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。以显式 language 或创建事务中所属课程当前语言创建课堂，同时绑定当前材料版本。创建时处于准备状态，不申请租约、启动 ASR 或计费。按声明的 CSRF 与 Idempotency-Key 请求头写入。重新鉴权后，同操作、同键、同目标和正文重放收据，同键异体返回 409 IDEMPOTENCY_MISMATCH。输入无效返回 422 VALIDATION_FAILED。
         */
        post: operations["createClassSession"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getClassSession
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。省略 revision 读取最新投影；指定时只返回该修订。精确修订不可读时返回 409 REVISION_CONFLICT。归档后仍可凭 ID 读取。
         */
        get: operations["getClassSession"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * updateClassSession
         * @description 按当前有效会话、本人及父级归属授权。未认证返回 401 UNAUTHENTICATED，未知或非本人资源返回 404 NOT_FOUND，本人资源或祖先已撤销访问返回 410 GONE。移到本人存续课程保留课堂 ID、绑定材料、课堂语言以及历史来源/计时。先校验 CAS。更改到不同语言只允许在准备阶段；出现任一持久采集 epoch、开始/结束时间、实时流、历史转写（含导入）或已冻结重转写计划后，整笔返回 409 CLASS_LANGUAGE_LOCKED，retryable=false。首次采集与 PATCH 序列化。带当前语言但只改其他字段可成功。base_revision 须等于修改对象的当前 revision，冲突返回 409 REVISION_CONFLICT 和 current_revision。写入原子提交并推进一个修订号，省略的字段保留。按声明的 CSRF 与 Idempotency-Key 请求头写入。重新鉴权后，同操作、同键、同目标和正文重放收据，同键异体返回 409 IDEMPOTENCY_MISMATCH。输入无效返回 422 VALIDATION_FAILED。至少提交一项可修改字段，仅有 base_revision 返回 422 VALIDATION_FAILED。
         */
        patch: operations["updateClassSession"];
        trace?: never;
    };
    "/class-sessions/{class_session_id}/deletion-preview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * previewClassSessionDeletion
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["previewClassSessionDeletion"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/delete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * deleteClassSession
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["deleteClassSession"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/audio-deletion-preview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * previewAudioDeletion
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["previewAudioDeletion"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/audio/delete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * deleteAudio
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["deleteAudio"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/capture/acquire": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * acquireCapture
         * @description When new_capture_enabled is false, a new acquisition returns 503 SERVICE_DISABLED. An explicit takeover of the owner's current, unreleased, unexpired lease in this class session remains available with confirm_takeover and a matching expected_lease_id. Starting another class session, restarting after expiry or stop, and first acquisition are disabled. A valid idempotent replay preserves its existing lease checks. 客户端从 getMeta.capture_consents 展示三个对应版本的原文，用户确认后分别回传版本。服务端在事务内逐项核对当前策略。任一不匹配返回 403 CONSENT_REQUIRED，客户端刷新并重新取得明确同意。
         */
        post: operations["acquireCapture"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/capture/renew": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * renewCapture
         * @description The current device can renew its valid lease in this class session while new_capture_enabled is false. An expired lease or stale fence still returns 409 STALE_FENCE.
         */
        post: operations["renewCapture"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/capture/pause": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * pauseCapture
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["pauseCapture"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/capture/resume": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * resumeCapture
         * @description The current device can resume a paused epoch with its valid lease in this class session while new_capture_enabled is false. Resume creates the successor epoch in the same transaction. An expired lease or stale fence still returns 409 STALE_FENCE.
         */
        post: operations["resumeCapture"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/capture/stop": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * stopCapture
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["stopCapture"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/capture/recovery-authorize": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * authorizeRecovery
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["authorizeRecovery"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/capture/recording-export": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Revalidate a local recording immediately before export
         * @description Read-only check for exactly one ended or expired-lease capture epoch. Requires current classroom and audio access, the original per-epoch opt-in and valid consents, an active recording key on its source device or an unexpired historical key release in the requesting session, and an unexpired local recovery window. Cloud audio expiry alone permits this check. No key, upload or ASR authority is issued. The browser must still enforce its local read window and revocation state. Missing, malformed, repeated or unexpected query parameters fail validation.
         */
        get: operations["checkRecordingExport"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/audio-manifest": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getAudioManifest
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Exactly one capture_epoch_id UUID is required, including when only one epoch exists. Omitted, malformed, repeated or unknown query parameters return 422 VALIDATION_FAILED.
         */
        get: operations["getAudioManifest"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/audio-chunks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * prepareAudioChunk
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["prepareAudioChunk"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/audio-chunks/{chunk_id}/content": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * putAudioChunk
         * @description Body SHA-256 and sample count must equal prepared immutable descriptor; first persistent object + metadata commit returns durable, retries return same receipt. Retired epoch requires separate recovery authorization; no ASR dispatch implied.
         */
        put: operations["putAudioChunk"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/asr-streams": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * createAsrStream
         * @description 使用当前授权、课堂、epoch 和 fence 核验已有采集与 ASR 同意。ASR 使用已冻结的 ClassSession.language，consent_version 失配返回 403 CONSENT_REQUIRED。
         */
        post: operations["createAsrStream"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/asr-streams/{stream_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getAsrStream
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getAsrStream"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/asr-streams/{stream_id}/finish": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * finishAsrStream
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["finishAsrStream"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/transcript-versions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listTranscriptVersions
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["listTranscriptVersions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/transcript-versions/{version_id}/segments": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listTranscriptSegments
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["listTranscriptSegments"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/transcript-segments/{segment_id}/corrections": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * correctTranscript
         * @description Alpha 延后此操作。客户端隐藏入口、跳过预取和重试。保留路径供后续版本使用，当前服务可不挂载。
         */
        post: operations["correctTranscript"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/transcript-segments/{segment_id}/adopt": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * adoptTranscriptCorrection
         * @description Alpha 延后此操作。客户端隐藏入口、跳过预取和重试。保留路径供后续版本使用，当前服务可不挂载。
         */
        post: operations["adoptTranscriptCorrection"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/adopt-transcript": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * adoptTranscriptVersion
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["adoptTranscriptVersion"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/media/uploads": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * createMediaUpload
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["createMediaUpload"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/media/uploads/{upload_id}/content": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * putMediaUpload
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        put: operations["putMediaUpload"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/media/uploads/{upload_id}/complete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * completeMediaUpload
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["completeMediaUpload"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/media/{asset_id}/access": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * issueMediaAccess
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret-bearing response is never stored in operation_receipts. Recheck identity, authorization, epochs and expiry before reissuing; never replay old key/cookie/ticket.
         */
        post: operations["issueMediaAccess"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/media/{asset_id}/content": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * downloadMedia
         * @description Opaque short-lived ticket + current session + live owner/expiry/tombstone checked on every request and range. Actual response is binary, never a public bucket URL.
         */
        get: operations["downloadMedia"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/slides": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listSlides
         * @description 授权课堂下每张课件的最新版本，含 removed=true 的逻辑移除记录。按 start_ms ASC、id ASC 排列。游标绑定 owner、课堂与操作，过期返回 409 CURSOR_EXPIRED，错用、损坏、重复或未知参数返回 422 VALIDATION_FAILED。空页 items=[]、next_cursor=null。
         */
        get: operations["listSlides"];
        put?: never;
        /**
         * createSlide
         * @description 仅可绑定同 owner、同课堂的 available 课件图片。不可见目标返回 404 NOT_FOUND，未完成校验返回 409 SOURCE_UNAVAILABLE。首版 revision=1、rotation="0"、removed=false，分配不可变 version_id。end_ms 可空，有值时须大于或等于 start_ms，否则 422 VALIDATION_FAILED。上传和挂载图片均不发送模型。写入须有当前会话、CSRF、精确 Origin 和操作声明的 Idempotency-Key。重放先重新授权，同键同目标同体返回原成功回执，同键异目标或异体返回 409 IDEMPOTENCY_MISMATCH。
         */
        post: operations["createSlide"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/slides/{slide_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * updateSlide
         * @description 更新最新元数据，至少提交一个变更字段。校验合并后的时间区间与 createSlide 相同。left/right 相对现方向转动 90 度。成功产生下一 revision 和新 version_id，旧版本可精确定位。removed 控制逻辑移除，恢复仍需有效图片及授权，墓碑优先。在一次事务中检查 base_revision、提交更新与回执。版本过期返回 409 REVISION_CONFLICT 和 current_revision。写入须有当前会话、CSRF、精确 Origin 和操作声明的 Idempotency-Key。重放先重新授权，同键同目标同体返回原成功回执，同键异目标或异体返回 409 IDEMPOTENCY_MISMATCH。
         */
        patch: operations["updateSlide"];
        trace?: never;
    };
    "/class-sessions/{class_session_id}/marks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listMarks
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["listMarks"];
        put?: never;
        /**
         * createMark
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["createMark"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/marks/{mark_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getMark
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getMark"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * updateMark
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        patch: operations["updateMark"];
        trace?: never;
    };
    "/class-sessions/{class_session_id}/generation-plans": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * prepareGeneration
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. 解释准备不调用模型。意群须来自可核对的同课堂正式片段，无分组依据返回 409 SOURCE_UNAVAILABLE。课件按选定版本预览图片、目的地、范围和费用。处理器无法受理时返回 422 UNSUPPORTED_SCOPE，不静默扩大范围。 课件的 source_ref 与 SlideSourceItem 使用相同的源/版本标识与图像字节哈希，方向单独按冻结版本展示。
         */
        post: operations["prepareGeneration"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/generation-plans/{plan_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getGenerationPlan
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getGenerationPlan"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/generation-plans/{plan_id}/execute": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * executeGeneration
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. ai_explanation 在确认原计划、目的地、来源、发送及图片同意后创建任务。每次解释按 ai_interaction / interactive_month_count 预留一次，同计划只准入一次。
         */
        post: operations["executeGeneration"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/automatic-explanation": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * setAutomaticExplanation
         * @description Alpha 延后此操作。客户端隐藏入口、跳过预取和重试。保留路径供后续版本使用，当前服务可不挂载。
         */
        post: operations["setAutomaticExplanation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listTasks
         * @description 仅列出会话 owner 当前仍可读取的任务，逐项应用 getTask 的课堂、来源和删除守卫。无筛选时包含本人的无课堂任务。可同时按 class_session_id、state 等值筛选。显式指定不可见课堂返回 404 NOT_FOUND。按 created_at DESC、id DESC 排列。游标绑定 owner、操作和完整筛选，过期返回 409 CURSOR_EXPIRED，损坏、错用、未知或重复参数返回 422 VALIDATION_FAILED。
         */
        get: operations["listTasks"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{task_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getTask
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getTask"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{task_id}/raw-output": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getRawProviderOutput
         * @description Owner-only bounded raw model output for explicit inspection; render as inert text, no automatic repair call; not provider headers or logs.
         */
        get: operations["getRawProviderOutput"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{task_id}/reconcile": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * reconcileTask
         * @description Read/query existing provider execution when supported. This operation never submits a new paid request; unsupported querying preserves unknown.
         */
        post: operations["reconcileTask"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{task_id}/retry": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * retryTask
         * @description Creates a distinct attempt/task linkage and reservation. unknown requires explicit duplicate-billing acknowledgement. Existing attempt is immutable; source/consent/expiry checked again. 问答、按需解释和总结仅允许用户显式重试 failed 或 unknown 且有匹配 attempt 的任务。原尝试已收费、可能收费或为 unknown 时须确认重复费用。保留原尝试和预留，新 attempt、关联任务和独立费用预留原子创建。同一原 attempt 最多一个直接后继。核验冻结快照、目的地、同意和有效期。总结通过根任务协调，只重试失败或未知批次，保留已成功批次及同次总结的额度根。 202 返回关联的新问答/解释任务或新的总结根任务，parent_task_id 指向原请求路径任务。新总结批次清单可引用原成功批次的实际 task_id 与原始输出。
         */
        post: operations["retryTask"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{task_id}/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * cancelTask
         * @description Pre-submit may cancel and release. After dispatch returns cancel_requested or unknown until confirmed; never promises vendor cancellation/refund.
         */
        post: operations["cancelTask"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/source-snapshots/{snapshot_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getSourceSnapshot
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. items 由授权的不可变版本投影，别名限本快照。没有时间定位返回 null；无法重建冻结项返回 SOURCE_UNAVAILABLE。
         */
        get: operations["getSourceSnapshot"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/questions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listQuestions
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. 含授权范围内的问答及按需解释，task_id 关联 Task.kind。按 created_at ASC、id ASC 分页。
         */
        get: operations["listQuestions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/questions/{question_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read an authorized question and its validated source aliases
         * @description 按 Question.id 读取问答或按需解释。每次核对会话 owner、课堂、冻结来源和墓碑；不可见返回 404，不披露正文或资源归属。历史来源无法完整投影时返回 409 SOURCE_UNAVAILABLE。
         */
        get: operations["getQuestion"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * updateQuestion
         * @description 仅修改本人可读取问题的 understood，true/false 均由用户明确设置。生成、读取、重试均不改变理解状态。成功返回更新的 Question，prompt、正文、引用及冻结快照不可改。在一次事务中检查 base_revision、提交更新与回执。版本过期返回 409 REVISION_CONFLICT 和 current_revision。写入须有当前会话、CSRF、精确 Origin 和操作声明的 Idempotency-Key。重放先重新授权，同键同目标同体返回原成功回执，同键异目标或异体返回 409 IDEMPOTENCY_MISMATCH。
         */
        patch: operations["updateQuestion"];
        trace?: never;
    };
    "/review-documents": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listReviewDocuments
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["listReviewDocuments"];
        put?: never;
        /**
         * createPersonalNote
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["createPersonalNote"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/review-documents/{document_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getReviewDocument
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getReviewDocument"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * updateReviewDocument
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        patch: operations["updateReviewDocument"];
        trace?: never;
    };
    "/review-documents/{document_id}/revisions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listReviewRevisions
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["listReviewRevisions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/review-documents/{document_id}/personal-revisions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * writePersonalRevision
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["writePersonalRevision"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/review-documents/{document_id}/adopt": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * adoptReviewRevision
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["adoptReviewRevision"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/sync/operations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * syncOperations
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["syncOperations"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/sync/changes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getChanges
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getChanges"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/sync/bootstrap": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * bootstrapSync
         * @description Bounded metadata snapshot + committed owner event clock in the same REPEATABLE READ transaction. No body text. Return CAPACITY_EXCEEDED instead of truncation. Retain unsynced drafts separately; hydrate content by exact revision, then replay changes after watermark.
         */
        get: operations["bootstrapSync"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/operations/{op_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getOperationReceipt
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getOperationReceipt"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/sync/conflicts/{conflict_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getConflict
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getConflict"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/sync/conflicts/{conflict_id}/resolve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * resolveConflict
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["resolveConflict"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/exports": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * createExport
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["createExport"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/imports/preview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * previewImport
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["previewImport"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/imports/commit": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * commitImport
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["commitImport"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/deletions/{deletion_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getDeletion
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getDeletion"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/search": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * search
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["search"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/notifications": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * listNotifications
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["listNotifications"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/notifications/{notification_id}/read": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * readNotification
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["readNotification"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/feedback": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * submitFeedback
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        post: operations["submitFeedback"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admin/users": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * adminListUsers
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["adminListUsers"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admin/users/{user_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * adminUpdateUser
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Use a single-use proof for adminUpdateUser. The user_id path parameter of the future write. Bind the future write key and exact request body, including the reason.
         */
        patch: operations["adminUpdateUser"];
        trace?: never;
    };
    "/admin/users/{user_id}/quota": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * adminGetUserQuota
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["adminGetUserQuota"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admin/invitations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * adminListInvitations
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["adminListInvitations"];
        put?: never;
        /**
         * adminCreateInvitation
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret is displayed only in first response, never saved in generic receipts. Lost-response retry returns 409 SECRET_ALREADY_ISSUED; reauthenticate then explicitly rotate/reissue with new operation, invalidating old secret. Use a single-use proof for adminCreateInvitation. The authenticated administrator creating the invitation. Bind the future write key and exact request body, including the reason. After an authorized same-key replay, error.conflict_id identifies the invitation created by that operation. A legacy receipt without an invitation ID returns null.
         */
        post: operations["adminCreateInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admin/invitations/{invitation_id}/revoke": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * adminRevokeInvitation
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Use a single-use proof for adminRevokeInvitation. The invitation_id path parameter of the future write. Bind the future write key and exact request body, including the reason.
         */
        post: operations["adminRevokeInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admin/invitations/{invitation_id}/reissue": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * adminReissueInvitation
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret is displayed only in first response, never saved in generic receipts. Lost-response retry returns 409 SECRET_ALREADY_ISSUED; reauthenticate then explicitly rotate/reissue with new operation, invalidating old secret. Use a single-use proof for adminReissueInvitation. The invitation_id path parameter of the future write. Bind the future write key and exact request body, including the reason. After an authorized same-key replay, error.conflict_id identifies the invitation whose token was reissued.
         */
        post: operations["adminReissueInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admin/quota-adjustments": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * adminAdjustQuota
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Use a single-use proof for adminAdjustQuota. The authenticated administrator. The quota recipient is body.user_id. Bind the future write key and exact request body, including the reason.
         */
        post: operations["adminAdjustQuota"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admin/usage": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * adminGetUsage
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["adminGetUsage"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admin/health": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * adminGetHealth
         * @description 每次读取均要求当前有效的 Admin + TOTP 会话。未认证 401 UNAUTHENTICATED，角色或 MFA 不符 403 FORBIDDEN。GET 无需写入幂等键、CSRF 或二次认证凭证。仅返回运行汇总。checked_at 为本次观测时间，队列年龄取最早 queued 任务整秒数，空队列为 0；unknown_task_count 统计 unknown 任务；pending_delete_count 统计 access_revoked/pending，failed_delete_count 统计 failed；active_asr_streams 统计 idle/streaming/catching_up/draining 的未终结流。心跳取最近持久报告，备份取最近确认成功时间。无记录为 null。无法取得必需统计时返回 503 SERVICE_DISABLED，不以 0 或 healthy 填充。 database、objects 各按服务端探测显示 healthy/degraded/unavailable。读取不执行外部付费探测。
         */
        get: operations["adminGetHealth"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admin/switches": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * adminGetSwitches
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["adminGetSwitches"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * adminUpdateSwitches
         * @description The authenticated administrator updates platform switches using a single-use proof bound to the write key and exact body, including the reason. Changing new_capture_enabled uses the same revision check, audit and idempotent receipt as other switch updates. Capture admission observes the change at commit.
         */
        patch: operations["adminUpdateSwitches"];
        trace?: never;
    };
    "/admin/audit": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * adminListAudit
         * @description 每次读取均要求当前有效的 Admin + TOTP 会话。未认证 401 UNAUTHENTICATED，角色或 MFA 不符 403 FORBIDDEN。GET 无需写入幂等键、CSRF 或二次认证凭证。只投影平台六种管理员 HTTP 写入的持久审计。operation 为 operationId，target_type/target_id 为 user/用户 UUID、invitation/邀请 UUID 或 platform/null。返回原操作者理由及时间。不返回请求体、凭证、审计 detail 或学习内容。按 created_at DESC、id ASC；Alpha 没有操作、用户或时间筛选。逐页鉴权并过滤墓碑后分页。每个查询参数至多一次，默认 20 项，上限 100，末页 next_cursor=null。游标绑定主体、操作、父级、筛选与排序。非法、篡改或跨作用域返回 422 VALIDATION_FAILED，过期返回 409 CURSOR_EXPIRED，须从首页重新读取。 账本记录按主体、操作及操作键关联已提交的 HTTP 回执。额度目标为获调整用户 UUID。独立运维写入不作为 HTTP 管理操作返回。
         */
        get: operations["adminListAudit"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/ws-tickets": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * createWsTicket
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics. Secret-bearing response is never stored in operation_receipts. Recheck identity, authorization, epochs and expiry before reissuing; never replay old key/cookie/ticket. Full current session only, CSRF and exact Origin; recovery context is rejected. Ticket is purpose/owner/session/device/security_epoch/channel/class/fence bound and single-use. TLS upgrade independently checks Cookie+Origin; first authenticate frame must meet BOTH ticket expiry and a distinct upgrade-relative deadline. S1 experimental inputs 30s ticket/5s first frame are not frozen production values. No ticket in URL/subprotocol/log; authenticated messages recheck PG revocation. events 是账号级通道，三个范围字段显式为 null。capture 必须提交课堂、epoch 和 fence。认证首帧为 {type:"authenticate",ticket}，重连使用新票并发送 {type:"resume.after",cursor}。
         */
        post: operations["createWsTicket"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/review-revisions/{revision_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * getReviewRevision
         * @description Resource ownership, tombstones and active account checked on the server. See 04-CONTRACTS-FLOWS.md for transaction semantics.
         */
        get: operations["getReviewRevision"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/recovery/enroll": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * enrollRecoveryMfa
         * @description Valid automatic flow cookie + its bound CSRF + exact Origin + current password + fresh receiver P-256 PoP. Enroll/reissue each record actual server verified_at and fix an exact operation deadline at most 120s later, intersecting current flow/qualification expiry; recheck clock_timestamp after all locks. Create or independently reissue a pending new seed to that receiver; never change the active factor, extend original flow expiry or replay old seed from a receipt. Fresh challenge may be obtained as protocol material from getCsrf while the flow remains valid; reissue rotates pending generation and invalidates the old pending seed. No normal session/device/user or manual control authority; reject manual flows.
         */
        post: operations["enrollRecoveryMfa"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/recovery/confirm": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * confirmRecoveryMfa
         * @description Automatic recovery only: reverify current password, fresh receiver PoP and current pending new TOTP; record actual server verified_at and fix operation deadline at most 120s later, intersecting flow/current qualification expiry. Recheck clock_timestamp, target epoch, flow, credential versions and all deadlines after all locks; atomically consume cap/challenge, activate new factor, invalidate old factor and old recovery-code group, increment sole security_epoch, revoke all old sessions/derived grants, and write mandatory audit/independent identity notification. Return completion fact only; the consumed recovery cookie is not expired by the answer and stays inert; never issue normal session or new recovery codes. Full password+new-MFA login then an explicit rotateRecoveryCodes operation is required. PG/KEK/audit failure rolls back. Unknown COMMIT outcome is not a retry grant: old cap/old target epoch cannot query terminal status or blindly repeat final; use full login or separately reviewed fresh authorization. No public manual finalize/status.
         */
        post: operations["confirmRecoveryMfa"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/class-sessions/{class_session_id}/audio-manifests": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List audio manifests for a classroom
         * @description List every epoch of the authorized classroom, including recording, paused, retired and ended epochs, regardless of the requesting device or its lease. Order by immutable timeline_offset_ms, fence_token and epoch UUID ascending. Pagination fixes epoch membership at the first page, not the contents of a manifest. Each page rechecks access, consent, expiry and deletion as for getAudioManifest. If a requested page cannot disclose an epoch, fail the page without returning or silently skipping it. Empty classroom: items=[], next_cursor=null. A non-null cursor continues after the last emitted epoch. New epochs appear on a fresh traversal. Do not truncate ranges within a manifest.
         */
        get: operations["listAudioManifests"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        Empty: Record<string, never>;
        Acknowledged: {
            accepted: boolean;
            /** Format: uuid */
            request_id: string;
        };
        Error: {
            error: {
                /**
                 * @description Clients branch on the code. The message is display text. Filetrans-specific codes apply only to a verified audio or quota cause in asr_retranscribe.
                 * @enum {string}
                 */
                code: "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "GONE" | "VALIDATION_FAILED" | "RATE_LIMITED" | "REVISION_CONFLICT" | "IDEMPOTENCY_MISMATCH" | "LEASE_CONFLICT" | "STALE_FENCE" | "SOURCE_CHANGED" | "SOURCE_UNAVAILABLE" | "CONSENT_REQUIRED" | "PLAN_EXPIRED" | "QUOTA_EXCEEDED" | "BUDGET_BLOCKED" | "SERVICE_DISABLED" | "RESULT_UNKNOWN" | "OUTPUT_INVALID" | "STORAGE_UNAVAILABLE" | "CAPACITY_EXCEEDED" | "CURSOR_EXPIRED" | "INCOMPATIBLE_CLIENT" | "MFA_REQUIRED" | "REAUTH_REQUIRED" | "INVITATION_UNAVAILABLE" | "SECRET_ALREADY_ISSUED" | "AUDIO_EXPIRED" | "AUDIO_DELETED" | "QUOTA_SESSION_EXCEEDED" | "QUOTA_MONTH_EXCEEDED" | "CLASS_LANGUAGE_LOCKED" | "BILLING_UNAVAILABLE" | "CONFIRMATION_REQUIRED" | "CONTEXT_BUDGET_EXCEEDED" | "CONTEXT_EMPTY" | "CONTEXT_INSUFFICIENT" | "CONTEXT_LIMIT" | "INVALID_CONTEXT_BUDGET" | "INVALID_QUESTION" | "INVALID_REVIEW_REQUEST" | "INVALID_SCOPE" | "PLAN_CHANGED" | "RESULT_UNAVAILABLE" | "SOURCE_LIMIT" | "SOURCE_TIME_UNALIGNED" | "SOURCE_TIME_UNAVAILABLE" | "TASK_CONFLICT" | "UNSUPPORTED_SCOPE";
                message: string;
                /** Format: uuid */
                request_id: string;
                retryable: boolean;
                retry_after_seconds: number | null;
                current_revision: number | null;
                conflict_id: string | null;
                task_id: string | null;
            };
        };
        Meta: {
            product_version: string;
            /** @constant */
            api_version: "web/v1";
            schema_revision: string;
            minimum_client_build: string;
            /** @constant */
            contract_version: "0.7.0";
            /** Format: date-time */
            server_time: string;
            features: {
                registration: boolean;
                asr: boolean;
                ai: boolean;
                persistent_recovery: boolean;
                trusted_cache: boolean;
                /** @description Recovery of encrypted drafts written under an earlier device record of this account. Default false. */
                cache_recovery: boolean;
            };
            limits: {
                max_upload_bytes: number;
                max_archive_entries: number;
                max_audio_chunk_bytes: number;
                /** @description 当前可发布的服务端租约时长。未启用或未配置时可以为 null。 */
                capture_lease_seconds: number | null;
                /** @description 部署配置的事件连接心跳周期；没有可发布的值时为 null。采集续租周期以具体租约响应为准。 */
                heartbeat_seconds: number | null;
            };
            /** @description 当前 capture_policy 的三项版本及各自的不可变授权原文。策略未启用、未配置或任何文本缺失时整体为 null。 */
            capture_consents: components["schemas"]["CaptureConsentNotices"] | null;
        };
        /** @description Invitation-only Student registration; no client role field. Local password policy/list and PR-03a capacity/invitation atomicity remain server-authoritative. */
        RegisterRequest: {
            /** Format: email */
            email: string;
            /** @description New password: 6-1024 Unicode code points for Student; server-derived Admin role requires at least 12. No composition requirement, trimming, normalization or truncation. Local approved password list required. Public schema minimum 6 never authorizes an Admin short password. */
            password: string;
            invitation_token: string;
            nickname?: string;
        };
        EmailRequest: {
            /** Format: email */
            email: string;
        };
        TokenRequest: {
            token: string;
        };
        /** @description Protocol defense material only. With a valid automatic recovery cookie, csrf_token belongs only to that flow and receiver_challenge is present; no full-session or terminal-status grant. Ordinary/preauth responses omit receiver_challenge. Refreshing protocol material never extends session/proof/flow deadlines or performs recovery business changes. */
        CsrfBootstrap: {
            csrf_token: string;
            /** Format: date-time */
            expires_at: string;
            receiver_challenge?: string;
        };
        LoginRequest: {
            /** Format: email */
            email: string;
            /** @description Verify existing PHC; do not apply new-password minimum. Local-list unavailability does not disable normal login. */
            password: string;
            /** @description Student: true persistent cookie, false session cookie; both retain server 14-day idle/30-day absolute. Admin: always non-persistent and server 15-minute idle/8-hour absolute. */
            remember_me: boolean;
            device_name: string;
        };
        /** @description Disjoint strict results. mfa_required/recovery_required cannot carry a User, device or ordinary CSRF. Only authenticated establishes a normal session. Unknown states fail closed in all clients. */
        LoginResult: {
            /** @constant */
            state: "authenticated";
            challenge_id: null;
            user: components["schemas"]["User"];
            /** Format: uuid */
            device_id: string;
            csrf_token: string;
        } | {
            /** @constant */
            state: "mfa_required";
            /** Format: uuid */
            challenge_id: string;
            user: null;
            device_id: null;
            csrf_token: null;
            receiver_challenge: string;
        } | {
            /** @constant */
            state: "recovery_required";
            challenge_id: null;
            user: null;
            device_id: null;
            csrf_token: null;
            recovery: components["schemas"]["AutomaticRecoveryContext"];
        };
        SessionContext: {
            user: components["schemas"]["User"];
            /** Format: uuid */
            device_id: string;
            /** Format: uuid */
            session_id: string;
            csrf_token: string;
        };
        MfaChallengeRequest: {
            /** @constant */
            factor_type: "totp";
            /** Format: uuid */
            challenge_id: string;
            code: string;
        } | {
            /** @constant */
            factor_type: "recovery_code";
            /** Format: uuid */
            challenge_id: string;
            code: string;
            receiver_public_key: components["schemas"]["ReceiverPublicKey"];
            receiver_proof: components["schemas"]["ReceiverProof"];
        };
        /** @description Password is always current verification, not a new-password policy check. mfa_code may be omitted only by a Student without an enrolled factor; Admin/enrolled Student must prove current TOTP. Recovery code is not an ordinary reauth factor. Candidate new password is TLS input for server commitment only and must not enter logs/receipts. */
        ReauthRequest: {
            password: string;
            mfa_code?: string;
            operation: components["schemas"]["ReauthOperation"];
        };
        /** @description Opaque proof plus fixed server expiry only; no plaintext candidate parameters or public password fingerprint. R1 max Student 600s/Admin 300s; R2 max 300s; R3 and Student-recovery bridge max 120s from actual factor verified_at, then intersect proof/session/device/permission deadlines. R3 and recovery writes single-use; recovery_status read-only proof reusable only while valid, never consumes recovery nonce/cap. Token encoding is canonical unpadded base64url from at least 32 random bytes, 43..256 characters, identical to X-Reauth-Token and the control bridge; decoder enforces canonical encoding and byte minimum. */
        ReauthResult: {
            reauth_token: string;
            /** Format: date-time */
            expires_at: string;
        };
        /** @description Server derives role from the valid one-time token; no valid local list means safe pause without consuming token. Reset revokes sessions/derived grants and increases the sole security_epoch, never clears MFA or logs in. */
        PasswordResetRequest: {
            token: string;
            /** @description New password: 6-1024 Unicode code points for Student; server-derived Admin role requires at least 12. No composition requirement, trimming, normalization or truncation. Local approved password list required. Public schema minimum 6 never authorizes an Admin short password. */
            new_password: string;
        };
        /** @description Server derives role from current validated account. Candidate password must match the server-keyed reauth commitment; no valid local list pauses before proof consumption or success receipt. */
        PasswordChangeRequest: {
            /** @description New password: 6-1024 Unicode code points for Student; server-derived Admin role requires at least 12. No composition requirement, trimming, normalization or truncation. Local approved password list required. Public schema minimum 6 never authorizes an Admin short password. */
            new_password: string;
        };
        EmailChangeRequest: {
            /** Format: email */
            new_email: string;
        };
        MfaEnrollment: {
            /** Format: uuid */
            enrollment_id: string;
            otpauth_uri: string;
            /** Format: date-time */
            expires_at: string;
        };
        MfaEnrollmentConfirm: {
            /** Format: uuid */
            enrollment_id: string;
            code: string;
        };
        /** @description One display, no-store, digest storage only. Existing rotateRecoveryCodes route explicitly creates a first group after full login or rotates an existing group; manual/automatic recovery final and status never return this model. Lost first response: 409 SECRET_ALREADY_ISSUED; fresh reauth and a new explicit operation rotate/invalidate the old group, never replay plaintext. */
        RecoveryCodes: {
            codes: string[];
            /** @constant */
            shown_once: true;
        };
        User: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: email */
            email: string;
            nickname: string;
            school: string;
            major: string;
            /** @enum {string} */
            role: "student" | "admin";
            /** @enum {string} */
            status: "pending" | "active" | "disabled" | "deleting";
            mfa_enabled: boolean;
        };
        ProfilePatch: {
            base_revision: number;
            nickname?: string;
            school?: string;
            major?: string;
        };
        Preferences: {
            revision: number;
            /** @enum {string} */
            theme: "system" | "day" | "night";
            reduced_effects: boolean;
            reading_font_px: number;
            /** @enum {string} */
            explanation_language: "auto" | "zh" | "en";
            automatic_explanation: boolean;
        };
        PreferencesPatch: {
            base_revision: number;
            /** @enum {string} */
            theme?: "system" | "day" | "night";
            reduced_effects?: boolean;
            reading_font_px?: number;
            /** @enum {string} */
            explanation_language?: "auto" | "zh" | "en";
            automatic_explanation?: boolean;
        };
        DeviceSession: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            device_id: string;
            device_name: string;
            /** Format: date-time */
            last_active_at: string;
            /** Format: date-time */
            expires_at: string;
            is_current: boolean;
            revoked_at: string | null;
        };
        TrustedDevice: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            device_name: string;
            trusted: boolean;
            revoked_at: string | null;
            key_epoch: number;
        };
        TrustDeviceRequest: {
            device_name: string;
            consent_version: string;
            /** @constant */
            trust_confirmed: true;
        };
        CacheUnlockRequest: {
            device_id: components["schemas"]["CacheDeviceId"];
            key_epoch: number;
            /** @enum {string} */
            scope: "learning" | "drafts" | "recording_recovery";
            class_session_id: string | null;
            capture_epoch_id?: components["schemas"]["CanonicalUuidV4"];
        };
        CacheUnlockResult: {
            /** Format: uuid */
            key_id: string;
            key_epoch: number;
            key_material_b64: string;
            /** Format: date-time */
            expires_at: string;
            /** @enum {string} */
            scope: "learning" | "drafts" | "recording_recovery";
            cache_policy_revision: string;
            capture_epoch_id?: components["schemas"]["CanonicalUuidV4"];
            /** @description Server deadline for this recording. Null while the epoch is active. The read grant never exceeds the deadline. */
            recording_destroy_at?: string | null;
        };
        Semester: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            name: string;
            academic_year: string | null;
            starts_on: string | null;
            ends_on: string | null;
            archived: boolean;
        };
        SemesterCreate: {
            name: string;
            academic_year?: string | null;
            starts_on?: string | null;
            ends_on?: string | null;
        };
        SemesterPatch: {
            base_revision: number;
            name?: string;
            academic_year?: string | null;
            starts_on?: string | null;
            ends_on?: string | null;
            archived?: boolean;
        };
        Course: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            semester_id: string;
            name: string;
            english_name: string;
            /** @enum {string} */
            language: "auto" | "zh" | "en" | "mixed";
            teacher: string;
            room: string;
            color_token: string;
            icon_token: string;
            archived: boolean;
            class_session_count: number;
            last_class_session_at: string | null;
        };
        CourseCreate: {
            /** Format: uuid */
            semester_id: string;
            name: string;
            english_name?: string;
            /**
             * @default auto
             * @enum {string}
             */
            language?: "auto" | "zh" | "en" | "mixed";
            teacher?: string;
            room?: string;
            color_token?: string;
            icon_token?: string;
        };
        CoursePatch: {
            base_revision: number;
            /** Format: uuid */
            semester_id?: string;
            /** @description 至少含一个非空白字符，由服务端逐项判定。updateCourse 返回 422；同步批次只拒绝该条操作，其余操作照常处理。 */
            name?: string;
            english_name?: string;
            /** @enum {string} */
            language?: "auto" | "zh" | "en" | "mixed";
            teacher?: string;
            room?: string;
            color_token?: string;
            icon_token?: string;
            archived?: boolean;
        };
        DeleteScopeRequest: {
            base_revision: number;
            /** @enum {string} */
            mode: "cascade" | "move_children";
            destination_id?: string | null;
            confirmation_token: string;
        };
        DeletionPreview: {
            /** @enum {string} */
            scope_type: "semester" | "course" | "class_session" | "audio" | "account";
            /** Format: uuid */
            scope_id: string;
            revision: number;
            class_session_count: number;
            media_bytes: number;
            confirmation_token: string;
            /** Format: date-time */
            expires_at: string;
            /** @description 仅课程和学期预览、且列表非空时返回。范围外仍可读、但绑定本范围教材的课堂（曾被移出），按 id 排序。删除后它们与教材一同关闭，不计入 class_session_count 与 media_bytes，文件保留到该课堂被单独删除。确认令牌绑定每条记录的 id、title 与 course_id，任一变化都须重新预览。超过 5000 条时预览和提交返回 422 CAPACITY_EXCEEDED，不截断。 */
            moved_class_sessions?: {
                /** Format: uuid */
                id: string;
                title: string;
                /** Format: uuid */
                course_id: string;
            }[];
        };
        GlossaryTerm: {
            term: string;
            meaning: string;
            /** @enum {string} */
            language: "auto" | "zh" | "en" | "mixed";
        };
        CourseMaterial: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            course_id: string;
            syllabus: string;
            glossary: components["schemas"]["GlossaryTerm"][];
            /**
             * @description 本不可变材料版本的语言，写入时同步为后续新课堂的课程默认语言。
             * @enum {string}
             */
            language: "auto" | "zh" | "en" | "mixed";
            content_sha256: string;
        };
        CourseMaterialWrite: {
            base_revision: number;
            syllabus: string;
            glossary: components["schemas"]["GlossaryTerm"][];
            /** @enum {string} */
            language: "auto" | "zh" | "en" | "mixed";
        };
        FlowStates: {
            /** @enum {string} */
            capture: "idle" | "recording" | "paused" | "local_only" | "failed" | "ended";
            /** @enum {string} */
            upload: "pending" | "uploading" | "durable" | "failed";
            /** @enum {string} */
            asr: "idle" | "streaming" | "catching_up" | "draining" | "succeeded" | "failed" | "unknown";
            /** @enum {string} */
            ai: "idle" | "queued" | "running" | "succeeded" | "failed" | "unknown" | "cancel_requested" | "cancelled";
            /** @enum {string} */
            sync: "synced" | "local_only" | "syncing" | "failed" | "conflict";
        };
        ClassSession: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            course_id: string;
            title: string;
            /**
             * @description 课堂独立识别语言 auto/zh/en/mixed；采集和转写工作使用此值。历史行按创建时绑定的材料版本语言回填。
             * @enum {string}
             */
            language: "auto" | "zh" | "en" | "mixed";
            started_at: string | null;
            capture_ended_at: string | null;
            audio_expires_at: string | null;
            adopted_transcript_version_id: string | null;
            flows: components["schemas"]["FlowStates"];
            effective_capture_ms: number;
            known_gap_count: number;
            unknown_gap_count: number;
            deleted_at: string | null;
        };
        ClassSessionCreate: {
            /** Format: uuid */
            course_id: string;
            title: string;
            /**
             * @description 省略时复制创建事务中所属 Course.language；显式 auto 保留 auto。
             * @enum {string}
             */
            language?: "auto" | "zh" | "en" | "mixed";
        };
        ClassSessionPatch: {
            base_revision: number;
            /** Format: uuid */
            course_id?: string;
            title?: string;
            /**
             * @description 仅准备阶段可更改。存在采集或转写历史后修改到不同值返回 409 CLASS_LANGUAGE_LOCKED。
             * @enum {string}
             */
            language?: "auto" | "zh" | "en" | "mixed";
        };
        CaptureAcquire: {
            /** Format: uuid */
            device_id: string;
            /** @description 用户确认的 getMeta.capture_consents.microphone.version。 */
            microphone_consent_version: string;
            /** @description 用户确认的 getMeta.capture_consents.recovery.version。 */
            recovery_consent_version: string;
            /** @description 用户确认的 getMeta.capture_consents.asr.version。 */
            asr_consent_version: string;
            confirm_takeover: boolean;
            expected_lease_id?: string | null;
            /**
             * @description 本次采集额外选择加密保留未上传音频。仅在 persistent_recovery 开启时可选，与设备信任无关。
             * @default false
             */
            persistent_recovery?: boolean;
        };
        CaptureLease: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            class_session_id: string;
            /** Format: uuid */
            capture_epoch_id: string;
            fence_token: number;
            /** Format: date-time */
            expires_at: string;
            renew_after_seconds: number;
            timeline_offset_ms: number;
            /** @constant */
            sample_rate: 16000;
            /** @constant */
            channel_count: 1;
            /** @constant */
            encoding: "pcm_s16le";
        };
        CaptureCommand: {
            /** Format: uuid */
            capture_epoch_id: string;
            fence_token: number;
            last_local_seq: number;
            last_sample: number;
            client_monotonic_ms: number;
        };
        CaptureStop: {
            /** Format: uuid */
            capture_epoch_id: string;
            fence_token: number;
            last_local_seq: number;
            last_sample: number;
            client_monotonic_ms: number;
            manifest_sha256: string;
            known_gaps: {
                start_sample: number;
                end_sample: number;
                /** @enum {string} */
                reason: "paused" | "device_lost" | "storage_failed" | "unknown";
            }[];
        };
        AudioChunkDescriptor: {
            /** Format: uuid */
            class_session_id: string;
            /** Format: uuid */
            capture_epoch_id: string;
            seq: number;
            start_sample: number;
            end_sample: number;
            byte_length: number;
            sha256: string;
            /** @constant */
            encoding: "pcm_s16le";
            /** @constant */
            sample_rate: 16000;
            /** @constant */
            channels: 1;
        };
        AudioChunkPrepare: {
            /** Format: uuid */
            capture_epoch_id: string;
            fence_token: number;
            seq: number;
            start_sample: number;
            end_sample: number;
            byte_length: number;
            sha256: string;
        };
        AudioChunkReceipt: {
            /** Format: uuid */
            id: string;
            descriptor: components["schemas"]["AudioChunkDescriptor"];
            /** @enum {string} */
            state: "pending" | "durable" | "failed";
            durable_at: string | null;
            /** @enum {string} */
            asr_submission: "not_submitted" | "submitted" | "unknown" | "completed";
            /** Format: uuid */
            receipt_id: string;
        };
        RecordingExportCheck: {
            /** Format: uuid */
            class_session_id: string;
            capture_epoch_id: components["schemas"]["CanonicalUuidV4"];
            /**
             * Format: date-time
             * @description Server deadline for the recording key. This check does not extend the deadline or renew the local 30-minute read window.
             */
            recording_destroy_at: string;
        };
        AudioManifest: {
            /** Format: uuid */
            class_session_id: string;
            /** Format: uuid */
            capture_epoch_id: string;
            sealed: boolean;
            expected_last_seq: number | null;
            durable_ranges: {
                first_seq: number;
                last_seq: number;
            }[];
            missing_ranges: {
                first_seq: number;
                last_seq: number;
            }[];
            unknown_provider_ranges: {
                start_sample: number;
                end_sample: number;
            }[];
            audio_expires_at: string | null;
        };
        RecoveryAuthorization: {
            /** Format: uuid */
            capture_epoch_id: string;
            manifest_sha256: string;
            known_last_seq: number;
            known_last_sample: number;
            confirm_retired_epoch: boolean;
        };
        RecoveryAuthorizationResult: {
            manifest: components["schemas"]["AudioManifest"];
            recovery_upload_token: string;
            /** Format: date-time */
            expires_at: string;
            /** @constant */
            asr_authorized: false;
        };
        AsrStreamCreate: {
            /** Format: uuid */
            capture_epoch_id: string;
            fence_token: number;
            /** @description 用户已确认且仍匹配现行 capture_policy 的 asr 授权版本。 */
            consent_version: string;
            source_chunk_ids: string[];
            /** @enum {string} */
            mode: "live" | "catch_up";
        };
        AsrStream: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            class_session_id: string;
            /** Format: uuid */
            capture_epoch_id: string;
            /** Format: uuid */
            task_id: string;
            /** @enum {string} */
            state: "idle" | "streaming" | "catching_up" | "draining" | "succeeded" | "failed" | "unknown";
            /** @constant */
            provider: "aliyun";
            /** @constant */
            model: "qwen-audio-3.1-asr-flash-streaming";
            provider_request_id: string | null;
            submitted_end_sample: number;
            confirmed_end_sample: number;
        };
        TranscriptVersion: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            class_session_id: string;
            /** @enum {string} */
            kind: "realtime" | "retranscription" | "imported";
            /** @enum {string} */
            state: "open" | "sealed";
            source_task_id: string | null;
            adopted: boolean;
        };
        TranscriptSegment: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            class_session_id: string;
            /** Format: uuid */
            transcript_version_id: string;
            stream_id: string | null;
            /** Format: uuid */
            segment_revision_id: string;
            /** @enum {string} */
            kind: "machine" | "personal";
            /** @enum {string} */
            origin: "live_asr" | "retranscription" | "import" | "manual";
            /** @constant */
            status: "final";
            text: string;
            start_ms: number | null;
            end_ms: number | null;
            /** @enum {string} */
            timestamp_source: "provider_segment" | "capture_mapping" | "import_declared" | "user_declared" | "legacy_fragment" | "unknown";
            provider_request_id: string | null;
            source_chunk_ids: string[];
            adopted_revision_id: string | null;
        };
        TranscriptCorrection: {
            base_revision: number;
            text: string;
        };
        AdoptRequest: {
            base_revision: number;
            /** Format: uuid */
            revision_id: string;
        };
        AdoptTranscriptRequest: {
            base_revision: number;
            /** Format: uuid */
            transcript_version_id: string;
        };
        SourceRef: {
            /** @enum {string} */
            kind: "transcript_segment" | "slide_version" | "mark" | "course_material_version";
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            revision_id: string;
            content_sha256: string;
        };
        SourceSnapshot: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            class_session_id: string;
            snapshot_sha256: string;
            source_refs: components["schemas"]["SourceRef"][];
            start_ms: number | null;
            end_ms: number | null;
            scope_complete: boolean;
            missing_reasons: string[];
            /** Format: date-time */
            created_at: string;
            items: (components["schemas"]["QaSourceItem"] | components["schemas"]["SlideSourceItem"])[];
        };
        MediaUploadCreate: {
            /** @enum {string} */
            purpose: "slide" | "import_package";
            class_session_id: string | null;
            /** @enum {string} */
            mime_type: "image/png" | "image/jpeg" | "image/webp" | "application/zip" | "application/json";
            byte_length: number;
            sha256: string;
            filename: string;
        };
        MediaUpload: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            asset_id: string;
            upload_path: string;
            /** @enum {string} */
            state: "staging" | "uploaded" | "verified" | "rejected";
            /** Format: date-time */
            expires_at: string;
        };
        MediaAsset: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            class_session_id: string | null;
            /** @enum {string} */
            kind: "slide" | "audio_chunk" | "export" | "import_package";
            sha256: string;
            byte_length: number;
            mime_type: string;
            /** @enum {string} */
            state: "staging" | "available" | "access_revoked" | "pending_delete" | "delete_failed" | "deleted";
            expires_at: string | null;
        };
        MediaAccess: {
            download_path: string;
            /** Format: date-time */
            expires_at: string;
            /** @constant */
            requires_session: true;
        };
        MediaVerify: {
            sha256: string;
            byte_length: number;
        };
        Slide: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            class_session_id: string;
            /** Format: uuid */
            asset_id: string;
            /** Format: uuid */
            version_id: string;
            title: string;
            start_ms: number;
            end_ms: number | null;
            /** @enum {string} */
            rotation: "0" | "90" | "180" | "270";
            removed: boolean;
        };
        SlideCreate: {
            /** Format: uuid */
            asset_id: string;
            title: string;
            start_ms: number;
            end_ms: number | null;
        };
        SlidePatch: {
            base_revision: number;
            title?: string;
            start_ms?: number;
            end_ms?: number | null;
            /** @enum {string} */
            rotate?: "left" | "right";
            removed?: boolean;
        };
        MarkAnchor: {
            /** @constant */
            kind: "source";
            source_ref: components["schemas"]["SourceRef"];
        } | {
            /** @constant */
            kind: "review_revision";
            /** Format: uuid */
            document_id: string;
            /** Format: uuid */
            revision_id: string;
            content_sha256: string;
        } | {
            /** @constant */
            kind: "timepoint";
            /** Format: uuid */
            capture_epoch_id: string;
            sample_offset: number;
        };
        Mark: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            class_session_id: string;
            /** @enum {string} */
            kind: "important" | "unclear";
            anchor: components["schemas"]["MarkAnchor"];
            note: string;
            understood: boolean;
        };
        MarkCreate: {
            /** @enum {string} */
            kind: "important" | "unclear";
            anchor: components["schemas"]["MarkAnchor"];
            note: string;
        };
        MarkPatch: {
            base_revision: number;
            note?: string;
            understood?: boolean;
        };
        /** @description ai_explanation 为单次按需解释，省略 question。服务端冻结显示用问题、prompt 版本、实际来源和额度。课件模式须显式包含图片。 */
        GenerationPlanRequest: {
            /** @enum {string} */
            kind: "ai_question" | "ai_explanation" | "review_summary" | "asr_retranscribe";
            /** @enum {string} */
            scope: "recent30" | "recent120" | "thought_group" | "slides" | "all" | "marked" | "range";
            anchor_ms?: number;
            start_ms?: number;
            end_ms?: number;
            seen_sources: components["schemas"]["SourceRef"][];
            question?: string;
            include_images: boolean;
            card_types?: ("concept" | "derivation" | "example" | "pitfall")[];
            english_answer?: boolean;
            accept_partial_scope: boolean;
            /** Format: uuid */
            target_document_id?: string;
            base_revision?: number;
            /** @enum {string} */
            granularity?: "concise" | "standard" | "detailed";
        } & (unknown & unknown & unknown);
        Destination: {
            provider: string;
            model: string;
            region: string;
            configuration_revision: string;
        };
        GenerationPlan: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            class_session_id: string;
            /** @enum {string} */
            kind: "ai_question" | "ai_explanation" | "review_summary" | "asr_retranscribe";
            plan_sha256: string;
            source_snapshot: components["schemas"]["SourceSnapshot"] | null;
            audio_manifest_sha256: string | null;
            audio_chunk_ids: string[];
            destination: components["schemas"]["Destination"];
            prompt_version: string;
            output_schema_version: string;
            price_version: string;
            estimated_batches: number;
            /** @description CNY microyuan (10^-6 yuan); decimal integer string, no floating point. */
            maximum_cost_microyuan: string;
            quota_units: number;
            /** Format: date-time */
            expires_at: string;
            /** @enum {string} */
            source_status: "unchanged" | "changed" | "unavailable";
            contains_images: boolean;
        };
        ExecutePlan: {
            plan_sha256: string;
            confirmed_destination_revision: string;
            /** @constant */
            confirm_send: true;
            confirm_images: boolean;
            confirm_original_snapshot: boolean;
            confirm_partial_scope: boolean;
        };
        AutomaticExplanationConsent: {
            enabled: boolean;
            max_operations: number;
            /** @description CNY microyuan (10^-6 yuan); decimal integer string, no floating point. */
            max_cost_microyuan: string;
            destination_revision: string;
            consent_version: string;
            /** @enum {string} */
            source_scope: "recent30" | "recent120" | "thought_group";
        };
        Task: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            class_session_id: string | null;
            /** @enum {string} */
            kind: "asr_live" | "asr_retranscribe" | "ai_question" | "ai_explanation" | "review_summary" | "export" | "import" | "delete";
            /** @enum {string} */
            state: "queued" | "running" | "succeeded" | "failed" | "unknown" | "cancel_requested" | "cancelled";
            attempt_id: string | null;
            parent_task_id: string | null;
            completed_units: number;
            total_units: number | null;
            error_code: string | null;
            /** @description ai_question 与 ai_explanation 成功时指向同课堂 Question.id；review_summary 根任务成功时指向总结 ReviewDocument.id。结果读取需重新授权。 */
            result_id: string | null;
            source_snapshot_id: string | null;
            /** @enum {string} */
            provider_outcome: "not_submitted" | "succeeded" | "failed" | "unknown";
            /** @description CNY microyuan (10^-6 yuan); decimal integer string, no floating point. */
            maximum_cost_microyuan: string;
            settled_cost_microyuan: string | null;
            may_have_charged: boolean;
            batch_tasks?: {
                batch_index: number;
                task_id: string | null;
                /** @enum {string} */
                state: "planned" | "queued" | "running" | "succeeded" | "failed" | "unknown" | "cancel_requested" | "cancelled";
                source_ids: string[];
            }[];
        } & (unknown & unknown);
        RawProviderOutput: {
            /** Format: uuid */
            task_id: string;
            /** Format: uuid */
            attempt_id: string;
            raw_text: string;
            /** @enum {string} */
            validation_status: "valid" | "invalid" | "not_validated";
            error_code: string | null;
            /** Format: date-time */
            created_at: string;
        };
        RetryTask: {
            reason: string;
            /** @description 原尝试已收费、可能收费或结果未知时须明确确认为 true，缺少必要确认返回 422 VALIDATION_FAILED。 */
            confirm_duplicate_billing: boolean;
            /**
             * Format: uuid
             * @description 拟重试的确切 attempt UUID。多批总结对根任务发请求，使用失败/未知批次的 attempt_id（从该批任务 GET 取得）。
             */
            original_attempt_id: string;
        };
        TaskReconcile: {
            /** @enum {string} */
            state: "queued" | "running" | "succeeded" | "failed" | "unknown" | "cancel_requested" | "cancelled";
            provider_query_supported: boolean;
            /** Format: date-time */
            checked_at: string;
            /** @constant */
            new_submission: false;
        };
        ReviewCard: {
            /** @enum {string} */
            type: "concept" | "derivation" | "example" | "pitfall";
            title: string;
            front: string;
            back: string;
            supplement: string;
            english: string;
            english_meaning: string;
            source_ids: string[];
            missing: string[];
        };
        ReviewNoteSection: {
            /** @enum {string} */
            section: "structure" | "focus" | "questions" | "slides";
            title: string;
            body: string;
            supplement: string;
            source_ids: string[];
            missing: string[];
        };
        ReviewModelOutput: {
            /** @constant */
            schema_version: 1;
            cards: components["schemas"]["ReviewCard"][];
            notes: components["schemas"]["ReviewNoteSection"][];
        };
        ReviewDocument: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            class_session_id: string;
            /** @enum {string} */
            kind: "summary" | "card" | "note";
            title: string;
            adopted_revision_id: string | null;
            latest_personal_revision_id: string | null;
            candidate_revision_ids: string[];
            understood: boolean;
            /** @enum {string} */
            source_status: "unchanged" | "changed" | "unavailable" | "new_material_not_included";
        };
        ReviewRevision: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            document_id: string;
            /** @enum {string} */
            kind: "ai_candidate" | "personal";
            parent_revision_id: string | null;
            source_snapshot_id: string | null;
            raw_output_ref: string | null;
            body_markdown: string;
            structured_content: components["schemas"]["ReviewModelOutput"] | null;
            personal_note: string;
            /** @description Root generation task for GET /tasks/{task_id}/raw-output. Personal revisions expose null. */
            generation_task_id?: string | null;
        } & unknown;
        PersonalRevisionWrite: {
            base_revision: number;
            base_content_revision_id: string | null;
            /** Format: uuid */
            draft_id: string;
            body_markdown: string;
            personal_note: string;
        };
        ReviewDocumentCreate: {
            /** Format: uuid */
            class_session_id: string;
            title: string;
            body_markdown: string;
            /** Format: uuid */
            draft_id: string;
        };
        ReviewDocumentPatch: {
            base_revision: number;
            title?: string;
            understood?: boolean;
        };
        Question: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** Format: uuid */
            class_session_id: string;
            /** Format: uuid */
            task_id: string;
            /** Format: uuid */
            source_snapshot_id: string;
            question: string;
            answer_markdown: string | null;
            /** @enum {string} */
            state: "queued" | "running" | "succeeded" | "failed" | "unknown" | "cancel_requested" | "cancelled";
            understood: boolean;
            /** @description 同一 source_snapshot_id 中已验证的 S1–S12 别名。历史数据没有引用证据时返回空数组。 */
            cited_source_ids: string[];
        } & unknown;
        QuestionPatch: {
            base_revision: number;
            understood: boolean;
        };
        SyncOperation: {
            /** Format: uuid */
            op_id: string;
            /** @constant */
            object_type: "personal_revision";
            /** Format: uuid */
            object_id: string;
            /** Format: uuid */
            draft_id: string;
            base_revision: number;
            payload: components["schemas"]["PersonalRevisionWrite"];
        } | {
            /** Format: uuid */
            op_id: string;
            /** @constant */
            object_type: "mark";
            /** Format: uuid */
            object_id: string;
            /** Format: uuid */
            draft_id: string;
            base_revision: number;
            payload: components["schemas"]["MarkPatch"];
        } | {
            /** Format: uuid */
            op_id: string;
            /** @constant */
            object_type: "preferences";
            /** Format: uuid */
            object_id: string;
            /** Format: uuid */
            draft_id: string;
            base_revision: number;
            payload: components["schemas"]["PreferencesPatch"];
        } | {
            /** Format: uuid */
            op_id: string;
            /** @constant */
            object_type: "course";
            /** Format: uuid */
            object_id: string;
            /** Format: uuid */
            draft_id: string;
            base_revision: number;
            payload: components["schemas"]["CoursePatch"];
        };
        SyncBatch: {
            operations: components["schemas"]["SyncOperation"][];
        };
        OperationReceipt: {
            /** Format: uuid */
            op_id: string;
            operation: string;
            request_sha256: string;
            /** @enum {string} */
            status: "applied" | "conflict" | "deleted" | "rejected" | "pending";
            object_id: string | null;
            revision: number | null;
            conflict_id: string | null;
            task_id: string | null;
            /** Format: date-time */
            created_at: string;
        };
        SyncResult: {
            receipts: components["schemas"]["OperationReceipt"][];
            cursor: string;
        };
        Change: {
            /** Format: uuid */
            event_id: string;
            /** @enum {string} */
            object_type: "semester" | "course" | "class_session" | "transcript" | "slide" | "question" | "review_document" | "mark" | "preferences" | "task" | "deletion" | "notification";
            /** Format: uuid */
            object_id: string;
            revision: number;
            deleted: boolean;
        };
        Changes: {
            items: components["schemas"]["Change"][];
            next_cursor: string;
            has_more: boolean;
        };
        Conflict: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            object_id: string;
            base_revision: number;
            server_revision: number;
            local_operation: components["schemas"]["SyncOperation"];
            server_content: components["schemas"]["ReviewRevision"] | components["schemas"]["Mark"] | components["schemas"]["Preferences"] | components["schemas"]["Course"];
            resolved: boolean;
        };
        ResolveConflict: {
            base_revision: number;
            /** @enum {string} */
            resolution: "edited_merge" | "copy_to_new_note" | "use_server";
            merged_operation?: components["schemas"]["SyncOperation"];
            /** Format: uuid */
            destination_class_session_id?: string;
        };
        BootstrapProjection: {
            /** @enum {string} */
            object_type: "semester" | "course" | "class_session" | "review_document" | "mark" | "preferences";
            /** Format: uuid */
            object_id: string;
            revision: number;
            parent_id: string | null;
            adopted_revision_id: string | null;
            /** Format: date-time */
            updated_at: string;
        };
        SyncBootstrap: {
            watermark: string;
            /** Format: date-time */
            generated_at: string;
            /** @constant */
            projection_complete: true;
            projections: components["schemas"]["BootstrapProjection"][];
            maximum_projection_count: number;
        };
        ExportRequest: {
            /** @enum {string} */
            scope: "account" | "course" | "class_session";
            /** Format: uuid */
            scope_id: string;
            /** @enum {string} */
            format: "json" | "markdown" | "zip";
            include_audio: boolean;
            allow_missing: boolean;
            confirmed_audio_privacy: boolean;
        };
        ImportPreviewRequest: {
            /** Format: uuid */
            upload_id: string;
            /** Format: uuid */
            destination_course_id: string;
        };
        ImportPreview: {
            /** Format: uuid */
            id: string;
            archive_sha256: string;
            class_session_count: number;
            media_bytes: number;
            warnings: string[];
            unsupported_fields: string[];
            /** Format: date-time */
            expires_at: string;
        };
        ImportCommit: {
            /** Format: uuid */
            preview_id: string;
            archive_sha256: string;
            /** @constant */
            confirm_independent_copy: true;
            allow_missing: boolean;
        };
        Deletion: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** @enum {string} */
            scope_type: "audio" | "class_session" | "course" | "semester" | "account" | "media_asset";
            /** Format: uuid */
            scope_id: string;
            /** @enum {string} */
            state: "access_revoked" | "pending_delete" | "delete_failed" | "deleted";
            /** Format: date-time */
            access_revoked_at: string;
            physical_completed_at: string | null;
            failure_code: string | null;
            /** @description 服务端第一次接受这次删除时一并关闭的移出课堂（范围外、绑定本范围教材），按 ID 升序。课程和学期级联删除时，追认、重试和详情都返回这同一份名单；其他范围和没有移出课堂时为空数组。这些课堂只关闭访问，不计入物理清理。 */
            moved_class_session_ids: string[];
        };
        DeletionSubmit: {
            confirmation_token: string;
            base_revision: number;
        };
        QuotaBucket: {
            /** @enum {string} */
            kind: "asr_month_ms" | "asr_day_ms" | "retranscribe_month_ms" | "interactive_month_count" | "summary_month_count";
            /** Format: date-time */
            period_start: string;
            /** Format: date-time */
            period_end: string;
            limit: number;
            reserved: number;
            submitted: number;
            settled: number;
            unknown: number;
            remaining: number;
        };
        QuotaView: {
            buckets: components["schemas"]["QuotaBucket"][];
            /** @enum {string} */
            platform_billing_state: "normal" | "warning60" | "warning80" | "blocked100" | "paused";
            /** @description True when the billing master and at least one member of the group are enabled. Each service still checks its own switch and other admission rules. */
            asr_enabled: boolean;
            /** @description True when the billing master and at least one member of the group are enabled. Each service still checks its own switch and other admission rules. */
            ai_enabled: boolean;
        };
        SearchResult: {
            /** @enum {string} */
            object_type: "course" | "class_session" | "transcript_segment" | "review_document" | "card";
            /** Format: uuid */
            object_id: string;
            class_session_id: string | null;
            title: string;
            snippet: string;
            revision_id: string | null;
            locator: string;
        };
        Notification: {
            /** Format: uuid */
            id: string;
            /** @enum {string} */
            kind: "task_completed" | "conflict" | "audio_expiry" | "capture_failure" | "save_failure" | "security";
            /** @enum {string} */
            severity: "info" | "warning" | "critical";
            object_id: string | null;
            read_at: string | null;
            resolved_at: string | null;
            /** Format: date-time */
            created_at: string;
            message_code: string;
        };
        NotificationRead: {
            /** @constant */
            read: true;
        };
        Feedback: {
            /** @enum {string} */
            category: "bug" | "asr" | "ai_content" | "ui" | "sync" | "security" | "other";
            build_id: string;
            description: string;
            request_id: string | null;
            confirmed_excerpt: string | null;
            confirm_send_excerpt: boolean;
        };
        Invitation: {
            /** Format: uuid */
            id: string;
            revision: number;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            /** @enum {string} */
            kind: "email_bound" | "single_use";
            email_hint: string | null;
            /** @enum {string} */
            state: "issued" | "consumed" | "revoked" | "expired";
            /** Format: date-time */
            expires_at: string;
        };
        InvitationCreate: {
            /** @constant */
            kind: "email_bound";
            /** Format: email */
            email: string;
            reason: components["schemas"]["AdminWriteReason"];
        } | {
            /** @constant */
            kind: "single_use";
            email?: never;
            reason: components["schemas"]["AdminWriteReason"];
        };
        InvitationAction: {
            reason: components["schemas"]["AdminWriteReason"];
        };
        InvitationCreated: {
            invitation: components["schemas"]["Invitation"];
            one_time_token: string;
        };
        AdminUserPatch: {
            base_revision: number;
            /** @enum {string} */
            status: "active" | "disabled";
            reason: components["schemas"]["AdminWriteReason"];
        };
        QuotaAdjustment: {
            /** Format: uuid */
            user_id: string;
            /** @enum {string} */
            bucket_kind: "asr_month_ms" | "asr_day_ms" | "retranscribe_month_ms" | "interactive_month_count" | "summary_month_count";
            /** Format: date-time */
            period_start: string;
            /** @description The locked current bucket limit plus this increment must not exceed 9007199254740991. */
            additional_units: number;
            reason: components["schemas"]["AdminWriteReason"];
        };
        /** @description Configured switches at the returned revision. The billing master and the individual service switch must both permit new billable work; ordinary quota and budget admission also apply. */
        AdminSwitches: {
            revision: number;
            registration_enabled: boolean;
            /** @description True when either member is configured on: asr_streaming_enabled and asr_filetrans_enabled. Independent of billing_enabled. */
            asr_enabled: boolean;
            /** @description True when either member is configured on: ai_interaction_enabled and ai_summary_enabled. Independent of billing_enabled. */
            ai_enabled: boolean;
            /** @enum {string} */
            max_active_users: "10" | "30";
            /** @description Master switch for new billable work. */
            billing_enabled: boolean;
            /** @description Allows new capture. When false, only renewal, explicit takeover and resume of a valid lease in the same class session can continue capture. */
            new_capture_enabled: boolean;
            /** @description Live ASR configuration. */
            asr_streaming_enabled: boolean;
            /** @description File retranscription configuration. */
            asr_filetrans_enabled: boolean;
            /** @description AI questions and explanations configuration. */
            ai_interaction_enabled: boolean;
            /** @description Review summary configuration. */
            ai_summary_enabled: boolean;
        } & (unknown & unknown);
        /** @description Apply the supplied changes atomically against base_revision. Omitted switches keep their values. A group field sets both members; a group and its member cannot appear in the same PATCH. Requires a reason and at least one setting. */
        AdminSwitchesPatch: {
            base_revision: number;
            registration_enabled?: boolean;
            /** @description Set both asr_streaming_enabled and asr_filetrans_enabled to the supplied value. */
            asr_enabled?: boolean;
            /** @description Set both ai_interaction_enabled and ai_summary_enabled to the supplied value. */
            ai_enabled?: boolean;
            /** @enum {string} */
            max_active_users?: "10" | "30";
            reason: components["schemas"]["AdminWriteReason"];
            /** @description Master switch for new billable work. */
            billing_enabled?: boolean;
            /** @description Set false to block new capture, including cross-class takeover and restart after expiry or stop. Renewal, explicit takeover and resume of a valid lease in the same class session remain available. */
            new_capture_enabled?: boolean;
            /** @description Live ASR configuration. */
            asr_streaming_enabled?: boolean;
            /** @description File retranscription configuration. */
            asr_filetrans_enabled?: boolean;
            /** @description AI questions and explanations configuration. */
            ai_interaction_enabled?: boolean;
            /** @description Review summary configuration. */
            ai_summary_enabled?: boolean;
        } & (unknown & unknown & unknown & unknown);
        /** @description Platform ledger totals for one budget period. Amounts are nonnegative decimal integer strings in microyuan (1 CNY = 1000000 microyuan). Risk = fixed_and_accrued_microyuan + settled_microyuan + reserved_microyuan + unknown_microyuan. Compare risk to the gross budget for thresholds. Ordinary admission also enforces the budget less the safety reserve and the individual pool limit. */
        AdminUsage: {
            /** Format: date-time */
            period_start: string;
            /** Format: date-time */
            period_end: string;
            /** @description Gross platform budget for the period, including the safety reserve. Denominator for the 60%, 80% and 100% risk alerts. */
            budget_microyuan: string;
            /** @description Period fixed infrastructure allocation from platform_budgets.fixed_microyuan. Excludes settled, held and unknown charges from exposures. */
            fixed_and_accrued_microyuan: string;
            /** @description Sum of known charges posted to exposures, including partial settlement on an open reservation. */
            settled_microyuan: string;
            /** @description Sum of the remaining held amount on reserved or submitted work after deducting known settlement (floor zero). */
            reserved_microyuan: string;
            /** @description Sum of the unresolved remainder on work marked unknown after deducting known settlement (floor zero). */
            unknown_microyuan: string;
            /** @description Budget withheld from ordinary admission. Deduct it from the gross spending limit. It contributes zero to the displayed risk total. */
            safety_reserve_microyuan: string;
            price_version: string;
            ledger_reconciled_at: string | null;
        };
        AdminHealth: {
            /** Format: date-time */
            checked_at: string;
            /** @enum {string} */
            database: "healthy" | "degraded" | "unavailable";
            /** @enum {string} */
            objects: "healthy" | "degraded" | "unavailable";
            worker_heartbeat_at: string | null;
            oldest_queued_seconds: number;
            unknown_task_count: number;
            pending_delete_count: number;
            failed_delete_count: number;
            active_asr_streams: number;
            last_backup_at: string | null;
        };
        AuditRecord: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            actor_id: string;
            operation: string;
            target_type: string;
            target_id: string | null;
            reason: string;
            /** Format: date-time */
            created_at: string;
        };
        SecurityEvent: {
            /** Format: uuid */
            id: string;
            /** @enum {string} */
            kind: "login" | "login_failed" | "password_changed" | "password_reset" | "email_changed" | "mfa_changed" | "session_revoked" | "device_revoked";
            device_name: string;
            /** Format: date-time */
            created_at: string;
        };
        WsTicketRequest: {
            /** @enum {string} */
            channel: "events" | "capture";
            class_session_id: string | null;
            capture_epoch_id: string | null;
            fence_token: number | null;
        } & unknown;
        WsTicket: {
            ticket: string;
            /** Format: date-time */
            expires_at: string;
            /** @enum {string} */
            path: "/api/web/v1/ws/events" | "/api/web/v1/ws/capture";
            /** @constant */
            subprotocol: "classroom.v1";
        };
        DeviceSessionPage: {
            items: components["schemas"]["DeviceSession"][];
            next_cursor: string | null;
        };
        SecurityEventPage: {
            items: components["schemas"]["SecurityEvent"][];
            next_cursor: string | null;
        };
        TrustedDevicePage: {
            items: components["schemas"]["TrustedDevice"][];
            next_cursor: string | null;
        };
        SemesterPage: {
            items: components["schemas"]["Semester"][];
            next_cursor: string | null;
        };
        CoursePage: {
            items: components["schemas"]["Course"][];
            next_cursor: string | null;
        };
        CourseMaterialPage: {
            items: components["schemas"]["CourseMaterial"][];
            next_cursor: string | null;
        };
        ClassSessionPage: {
            items: components["schemas"]["ClassSession"][];
            next_cursor: string | null;
        };
        TranscriptVersionPage: {
            items: components["schemas"]["TranscriptVersion"][];
            next_cursor: string | null;
        };
        TranscriptSegmentPage: {
            items: components["schemas"]["TranscriptSegment"][];
            next_cursor: string | null;
        };
        SlidePage: {
            items: components["schemas"]["Slide"][];
            next_cursor: string | null;
        };
        MarkPage: {
            items: components["schemas"]["Mark"][];
            next_cursor: string | null;
        };
        TaskPage: {
            items: components["schemas"]["Task"][];
            next_cursor: string | null;
        };
        QuestionPage: {
            items: components["schemas"]["Question"][];
            next_cursor: string | null;
        };
        ReviewDocumentPage: {
            items: components["schemas"]["ReviewDocument"][];
            next_cursor: string | null;
        };
        ReviewRevisionPage: {
            items: components["schemas"]["ReviewRevision"][];
            next_cursor: string | null;
        };
        SearchResultPage: {
            items: components["schemas"]["SearchResult"][];
            next_cursor: string | null;
        };
        NotificationPage: {
            items: components["schemas"]["Notification"][];
            next_cursor: string | null;
        };
        UserPage: {
            items: components["schemas"]["User"][];
            next_cursor: string | null;
        };
        InvitationPage: {
            items: components["schemas"]["Invitation"][];
            next_cursor: string | null;
        };
        AuditRecordPage: {
            items: components["schemas"]["AuditRecord"][];
            next_cursor: string | null;
        };
        /** @description Public JWK only. Reject private/extra fields; mature crypto must verify canonical base64url coordinates and an on-curve public point. No hardware quantity is mandated. */
        ReceiverPublicKey: {
            /** @constant */
            kty: "EC";
            /** @constant */
            crv: "P-256";
            x: string;
            y: string;
        };
        /** @description P-256 ECDSA SHA-256 with 64-byte IEEE-P1363 r||s signature encoded as canonical unpadded base64url. Sign the domain-separated method/path/Idempotency-Key/flow-or-login-challenge/receiver-thumbprint/challenge/body commitment defined in HTTP-SESSION-CONTRACT.md; all request fields except receiver_proof are covered. Challenge is server-issued, current, bound to the login/recovery receiver context and single-use; the signature binds the exact action/path. Client time is not authority. */
        ReceiverProof: {
            challenge: string;
            signature: string;
        };
        /** @description Only the automatic recovery receiver context: distinct CSRF/key proof and cookie, no ordinary user/device/session authority. Flow expiry is bounded and never extended by challenge refresh. */
        AutomaticRecoveryContext: {
            /** Format: uuid */
            flow_id: string;
            /** @constant */
            scope: "mfa_rebind";
            /** @constant */
            state: "pending";
            /** Format: date-time */
            expires_at: string;
            csrf_token: string;
            receiver_challenge: string;
        };
        /** @description Closed set of purpose-specific proofs. The server binds the exact validated operation by keyed commitment and checks the current actor, session, device, security epoch and factors. Each admin purpose requires an active administrator with current password and TOTP. Issue a proof only when its protected write is supported. Keep candidate bodies and commitments out of responses and ordinary logs. */
        ReauthOperation: {
            /** @constant */
            purpose: "logoutAll";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["Empty"];
            };
        } | {
            /** @constant */
            purpose: "revokeSession";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "session";
                /** Format: uuid */
                id: string;
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["Empty"];
            };
        } | {
            /** @constant */
            purpose: "revokeDevice";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "device";
                /** Format: uuid */
                id: string;
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["Empty"];
            };
        } | {
            /** @constant */
            purpose: "trustDevice";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "device";
                /** Format: uuid */
                id: string;
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["TrustDeviceRequest"];
            };
        } | {
            /** @constant */
            purpose: "changePassword";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["PasswordChangeRequest"];
            };
        } | {
            /** @constant */
            purpose: "requestEmailChange";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["EmailChangeRequest"];
            };
        } | {
            /** @constant */
            purpose: "enrollMfa";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["Empty"];
            };
        } | {
            /** @constant */
            purpose: "confirmMfa";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "mfa_enrollment";
                /** Format: uuid */
                id: string;
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["MfaEnrollmentConfirm"];
            };
        } | {
            /** @constant */
            purpose: "disableMfa";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["Empty"];
            };
        } | {
            /** @constant */
            purpose: "rotateRecoveryCodes";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["Empty"];
            };
        } | {
            /** @constant */
            purpose: "deleteAccount";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["DeletionSubmit"];
            };
        } | {
            /** @constant */
            purpose: "student_recovery_issue";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "recovery_case";
                /** Format: uuid */
                id: string;
            };
            candidate_parameters: {
                /** Format: uuid */
                op_id: string;
                plan_hash: string;
            };
        } | {
            /** @constant */
            purpose: "student_recovery_reissue";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "recovery_case";
                /** Format: uuid */
                id: string;
            };
            candidate_parameters: {
                /** Format: uuid */
                op_id: string;
                plan_hash: string;
            };
        } | {
            /** @constant */
            purpose: "student_recovery_complete";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "recovery_case";
                /** Format: uuid */
                id: string;
            };
            candidate_parameters: {
                /** Format: uuid */
                op_id: string;
                plan_hash: string;
            };
        } | {
            /** @constant */
            purpose: "student_recovery_status";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "recovery_case";
                /** Format: uuid */
                id: string;
            };
            candidate_parameters: {
                /** Format: uuid */
                op_id: string;
                plan_hash: string;
            };
        } | {
            /** @constant */
            purpose: "unlockCache";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "device";
                id: components["schemas"]["CacheDeviceId"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalUuidV4"];
                body: components["schemas"]["CacheUnlockRequest"];
            };
        } | {
            /** @constant */
            purpose: "recoverCache";
            /** @description Locator only; server verifies current ownership and required role. An account target must equal the authenticated user. */
            target: {
                /** @constant */
                kind: "device";
                id: components["schemas"]["CacheDeviceId"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalUuidV4"];
                body: components["schemas"]["CacheRecoverRequest"];
            };
        } | {
            /** @constant */
            purpose: "adminUpdateUser";
            /** @description The user_id path parameter of the future write. */
            target: {
                /** @constant */
                kind: "user";
                /** Format: uuid */
                id: string;
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["AdminUserPatch"];
            };
        } | {
            /** @constant */
            purpose: "adminCreateInvitation";
            /** @description The authenticated administrator creating the invitation. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["InvitationCreate"];
            };
        } | {
            /** @constant */
            purpose: "adminRevokeInvitation";
            /** @description The invitation_id path parameter of the future write. */
            target: {
                /** @constant */
                kind: "invitation";
                /** Format: uuid */
                id: string;
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["InvitationAction"];
            };
        } | {
            /** @constant */
            purpose: "adminReissueInvitation";
            /** @description The invitation_id path parameter of the future write. */
            target: {
                /** @constant */
                kind: "invitation";
                /** Format: uuid */
                id: string;
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["InvitationAction"];
            };
        } | {
            /** @constant */
            purpose: "adminAdjustQuota";
            /** @description The authenticated administrator. The quota recipient is body.user_id. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["QuotaAdjustment"];
            };
        } | {
            /** @constant */
            purpose: "adminUpdateSwitches";
            /** @description The authenticated administrator updating the platform switches. */
            target: {
                /** @constant */
                kind: "account";
                id: components["schemas"]["CanonicalUuid"];
            };
            /** @description Future write Idempotency-Key and exact strict body, not the reauth request key. Server computes and stores a purpose-separated keyed commitment; no raw secret/ordinary SHA is persisted or returned. */
            candidate_parameters: {
                idempotency_key: components["schemas"]["CanonicalIdempotencyKey"];
                body: components["schemas"]["AdminSwitchesPatch"];
            };
        };
        /** @description Only automatic flow. Valid restricted cookie, its CSRF, exact Origin, current target epoch/flow, current password verification and fresh receiver-key PoP are all required. Server records actual verified_at and an operation-specific deadline at most verified_at+120s, intersecting flow/current qualification expiry; recheck after all locks. No new-password minimum, lost old MFA, second recovery-code consumption or flow-TTL extension. Not a manual receiver protocol. */
        RecoveryReceiverRequest: {
            /** Format: uuid */
            flow_id: string;
            password: string;
            receiver_proof: components["schemas"]["ReceiverProof"];
        };
        /** @description Pending seed to the bound automatic receiver once, no-store. Old factor remains active. A separately authorized fresh PoP reissue rotates pending seed/generation without extending original flow expiry; never replay old URI from generic receipt. */
        RecoveryReceiverEnrollment: {
            /** Format: uuid */
            flow_id: string;
            /** Format: uuid */
            enrollment_id: string;
            otpauth_uri: string;
            /** Format: date-time */
            expires_at: string;
            receiver_challenge: string;
        };
        /** @description Reverify current password, fresh receiver PoP and new TOTP for the currently bound automatic flow/enrollment. Record actual verified_at and a fixed operation deadline at most verified_at+120s, intersect flow/current qualification expiry and recheck clock_timestamp after all locks. Consume challenge/cap atomically with final switch; no lost old MFA, second recovery-code consumption or flow-TTL extension. Manual cases are rejected even if identifiers resemble a flow. */
        RecoveryReceiverConfirm: {
            /** Format: uuid */
            flow_id: string;
            /** Format: uuid */
            enrollment_id: string;
            password: string;
            code: string;
            receiver_proof: components["schemas"]["ReceiverProof"];
        };
        /** @description Non-secret completion fact only. Atomic factor replacement, old code-group invalidation, sole epoch increment and full derived-authorization revocation; no session, seed, codes or terminal-status capability. The answer sets no cookie; the consumed recovery cookie stays inert. Full password plus new MFA login is required. */
        RecoveryCompleted: {
            /** @constant */
            state: "completed";
            /** Format: uuid */
            flow_id: string;
            /** @constant */
            requires_full_login: true;
            /** @constant */
            new_recovery_codes_issued: false;
        };
        AudioManifestPage: {
            items: components["schemas"]["AudioManifest"][];
            next_cursor: string | null;
        };
        /** @description Lowercase hyphenated UUID, in the representation required by the write endpoint. */
        CanonicalIdempotencyKey: components["schemas"]["CanonicalUuid"];
        /** @description Operator-supplied audit reason, 1 to 500 Unicode code points. Include a character outside Unicode White_Space, U+001C through U+001F and U+FEFF. Bind the exact submitted text. U+0000 is forbidden anywhere. */
        AdminWriteReason: string;
        /** Format: uuid */
        CanonicalUuid: string;
        /** @description Canonical lowercase UUIDv4 of the current device. Cache proof targets and the device_id in the bound write use the same value. */
        CacheDeviceId: components["schemas"]["CanonicalUuidV4"];
        /** Format: uuid */
        CanonicalUuidV4: string;
        QaSourceItem: {
            alias: string;
            /** @enum {string} */
            kind: "transcript_segment" | "course_material_version";
            /** Format: uuid */
            source_id: string;
            /** Format: uuid */
            fragment_id: string;
            /** Format: uuid */
            object_id: string;
            /** Format: uuid */
            revision_id: string;
            /** Format: uuid */
            class_session_id: string;
            content_sha256: string;
            excerpt_sha256: string;
            excerpt: string;
            excerpt_start: number;
            excerpt_end: number;
            start_ms: number | null;
            end_ms: number | null;
            /** Format: date-time */
            visible_at: string;
            origin: string;
        } & unknown;
        CaptureConsentNotice: {
            version: string;
            /** @description 服务端发布的对应版本授权纯文本，按原文展示。 */
            text: string;
        };
        CaptureConsentNotices: {
            microphone: components["schemas"]["CaptureConsentNotice"];
            recovery: components["schemas"]["CaptureConsentNotice"];
            asr: components["schemas"]["CaptureConsentNotice"];
        };
        /** @description 按需解释中冻结的课件图片。source_id 为 Slide.id，revision_id 为不可变 Slide.version_id；asset_id、方向、时间及图像字节 SHA-256 取该版本。取图须重新授权。 */
        SlideSourceItem: {
            alias: string;
            /** Format: uuid */
            class_session_id: string;
            /** Format: uuid */
            source_id: string;
            /** Format: uuid */
            revision_id: string;
            content_sha256: string;
            start_ms: number;
            end_ms: number | null;
            /** @constant */
            kind: "slide_version";
            /** Format: uuid */
            asset_id: string;
            /** @enum {string} */
            rotation: "0" | "90" | "180" | "270";
        };
        /**
         * @description Only purposes that can hold content the server never received. Learning copies can be downloaded again and are never recoverable.
         * @enum {string}
         */
        RecoverableCacheScope: "drafts" | "recording_recovery";
        /** @description Metadata of a historical wrapped key. Never key material, draft titles or content. reported_pending is the last advisory count sent by the source device (null: never reported); it only affects reminders, never destruction. */
        RecoverableCacheKey: {
            key_id: components["schemas"]["CanonicalUuidV4"];
            source_device_id: components["schemas"]["CanonicalUuidV4"];
            source_device_name: string;
            scope: components["schemas"]["RecoverableCacheScope"];
            class_session_id: string | null;
            key_version: number;
            /** Format: date-time */
            created_at: string;
            /**
             * @description Why the source device can no longer unlock this key itself. A password reset ends its sessions.
             * @enum {string}
             */
            reason: "session_ended" | "device_revoked";
            /**
             * Format: date-time
             * @description When the last session of the source device ended. Never moves later.
             */
            superseded_at: string;
            /**
             * Format: date-time
             * @description Latest server destruction deadline. Drafts expire 180 days after supersession. Recordings expire 7 days after capture stops or its lease expires, independent of login.
             */
            destroy_at: string;
            reported_pending: number | null;
            /** @description This session was established before superseded_at. Recovery needs a complete new login first. */
            requires_new_login: boolean;
            capture_epoch_id?: components["schemas"]["CanonicalUuidV4"];
        };
        RecoverableCacheKeyPage: {
            items: components["schemas"]["RecoverableCacheKey"][];
            next_cursor: string | null;
        };
        /** @description device_id and key_epoch are the current device; source_device_id, key_id, scope and class_session_id name the historical key exactly as listed. recovery_confirmed records the explicit confirmation and is part of the bound body. For recordings, capture_epoch_id must also match. */
        CacheRecoverRequest: {
            device_id: components["schemas"]["CacheDeviceId"];
            key_epoch: number;
            source_device_id: components["schemas"]["CanonicalUuidV4"];
            key_id: components["schemas"]["CanonicalUuidV4"];
            scope: components["schemas"]["RecoverableCacheScope"];
            class_session_id: string | null;
            /** @constant */
            recovery_confirmed: true;
            capture_epoch_id?: components["schemas"]["CanonicalUuidV4"];
        };
        /** @description Historical key for reading only: at most 30 minutes, bounded by the session. Clients import it without the encrypt usage and never store it. */
        CacheRecoverResult: {
            /** Format: uuid */
            key_id: string;
            key_epoch: number;
            key_material_b64: string;
            /** Format: date-time */
            expires_at: string;
            scope: components["schemas"]["RecoverableCacheScope"];
            cache_policy_revision: string;
            source_device_id: components["schemas"]["CanonicalUuidV4"];
            key_version: number;
            capture_epoch_id?: components["schemas"]["CanonicalUuidV4"];
            /** @description Server deadline for this recording. Null while the epoch is active. The read grant never exceeds the deadline. */
            recording_destroy_at?: string | null;
        };
        /** @description What the user did with everything left under this key. Sent only after the local ciphertext of this key was handled. */
        CacheKeyResolution: {
            /** @enum {string} */
            outcome: "synced" | "exported" | "abandoned";
            /** @constant */
            resolution_confirmed: true;
        };
        CacheKeyResolutionResult: {
            key_id: components["schemas"]["CanonicalUuidV4"];
            /** @enum {string} */
            outcome: "synced" | "exported" | "abandoned";
            /** Format: date-time */
            resolved_at: string;
            /**
             * Format: date-time
             * @description 24 hours after resolved_at, or the 180-day deadline if earlier.
             */
            destroy_at: string;
        };
        /** @description Advisory count of unsynced items the current device holds under its own current key. Content, titles and object IDs are never sent. */
        CachePendingReport: {
            device_id: components["schemas"]["CacheDeviceId"];
            key_id: components["schemas"]["CanonicalUuidV4"];
            pending_items: number;
        };
        CachePendingResult: {
            key_id: components["schemas"]["CanonicalUuidV4"];
            pending_items: number;
            /** Format: date-time */
            reported_at: string;
        };
    };
    responses: never;
    parameters: {
        IdempotencyKey: components["schemas"]["CanonicalIdempotencyKey"];
        /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
        CsrfToken: string;
        /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
        ReauthToken: string;
        CacheIdempotencyKey: components["schemas"]["CanonicalUuidV4"];
        IdempotencyKeyV4: components["schemas"]["CanonicalUuidV4"];
    };
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    getMeta: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Meta"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getCsrf: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CsrfBootstrap"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    register: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RegisterRequest"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    verifyEmail: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TokenRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    resendVerification: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["EmailRequest"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    login: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["LoginRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LoginResult"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getSessionContext: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SessionContext"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    completeLoginMfa: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MfaChallengeRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LoginResult"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    logout: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    logoutAll: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    reauthenticate: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ReauthRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReauthResult"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    forgotPassword: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["EmailRequest"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    resetPassword: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PasswordResetRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    changePassword: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PasswordChangeRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    requestEmailChange: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["EmailChangeRequest"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    confirmEmailChange: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TokenRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    enrollMfa: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MfaEnrollment"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    confirmMfa: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MfaEnrollmentConfirm"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RecoveryCodes"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    disableMfa: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    rotateRecoveryCodes: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RecoveryCodes"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getMe: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["User"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    updateProfile: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProfilePatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["User"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getPreferences: {
        parameters: {
            query?: {
                revision?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Preferences"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    updatePreferences: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PreferencesPatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Preferences"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getQuota: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["QuotaView"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listSessions: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DeviceSessionPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listSecurityEvents: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SecurityEventPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    revokeSession: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path: {
                session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listDevices: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TrustedDevicePage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    trustDevice: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TrustDeviceRequest"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TrustedDevice"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    revokeDevice: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path: {
                device_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    unlockCache: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["CacheIdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CacheUnlockRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CacheUnlockResult"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    reportCachePending: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["CacheIdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CachePendingReport"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CachePendingResult"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listRecoverableCacheKeys: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RecoverableCacheKeyPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    recoverCache: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["CacheIdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CacheRecoverRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CacheRecoverResult"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    resolveRecoverableCacheKey: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["CacheIdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                key_id: components["schemas"]["CanonicalUuidV4"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CacheKeyResolution"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CacheKeyResolutionResult"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    previewAccountDeletion: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DeletionPreview"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    deleteAccount: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeletionSubmit"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Deletion"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listSemesters: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SemesterPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createSemester: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SemesterCreate"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Semester"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getSemester: {
        parameters: {
            query?: {
                /** @description Exact committed revision for bootstrap hydration; absent returns latest. Tombstone/authorization still checked. Missing historical revision returns 409, never substitutes newer content. */
                revision?: number;
            };
            header?: never;
            path: {
                semester_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Semester"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    updateSemester: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                semester_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SemesterPatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Semester"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    previewSemesterDeletion: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                semester_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DeletionPreview"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    deleteSemester: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                semester_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeleteScopeRequest"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Deletion"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listCourses: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
                semester_id?: string;
                archived?: boolean;
                q?: string;
                sort?: "recent" | "name";
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CoursePage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createCourse: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CourseCreate"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Course"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getCourse: {
        parameters: {
            query?: {
                /** @description Exact committed revision for bootstrap hydration; absent returns latest. Tombstone/authorization still checked. Missing historical revision returns 409, never substitutes newer content. */
                revision?: number;
            };
            header?: never;
            path: {
                course_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Course"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    updateCourse: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                course_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CoursePatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Course"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    previewCourseDeletion: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                course_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DeletionPreview"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    deleteCourse: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                course_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeleteScopeRequest"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Deletion"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listCourseMaterials: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path: {
                course_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CourseMaterialPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    writeCourseMaterial: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                course_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CourseMaterialWrite"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CourseMaterial"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listClassSessions: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
                course_id?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ClassSessionPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createClassSession: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ClassSessionCreate"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ClassSession"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getClassSession: {
        parameters: {
            query?: {
                /** @description Exact committed revision for bootstrap hydration; absent returns latest. Tombstone/authorization still checked. Missing historical revision returns 409, never substitutes newer content. */
                revision?: number;
            };
            header?: never;
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ClassSession"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    updateClassSession: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ClassSessionPatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ClassSession"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    previewClassSessionDeletion: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DeletionPreview"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    deleteClassSession: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeletionSubmit"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Deletion"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    previewAudioDeletion: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DeletionPreview"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    deleteAudio: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeletionSubmit"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Deletion"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    acquireCapture: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CaptureAcquire"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CaptureLease"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    renewCapture: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CaptureCommand"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CaptureLease"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    pauseCapture: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CaptureCommand"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CaptureLease"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    resumeCapture: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CaptureCommand"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CaptureLease"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    stopCapture: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CaptureStop"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AudioManifest"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    authorizeRecovery: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RecoveryAuthorization"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RecoveryAuthorizationResult"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    checkRecordingExport: {
        parameters: {
            query: {
                capture_epoch_id: string;
            };
            header?: never;
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RecordingExportCheck"];
                };
            };
            /** @description CONSENT_REQUIRED or FORBIDDEN. Consent, key or session-bound release unavailable. */
            403: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description NOT_FOUND. Unknown or inaccessible classroom or epoch. */
            404: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description LEASE_CONFLICT. Recording is still active or paused. */
            409: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description GONE. Classroom or audio deleted, or the local recording recovery period expired. */
            410: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description VALIDATION_FAILED. Supply exactly one valid capture_epoch_id. */
            422: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description SERVICE_DISABLED or STORAGE_UNAVAILABLE. Recovery is disabled or cannot be checked safely. */
            503: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getAudioManifest: {
        parameters: {
            query: {
                capture_epoch_id: string;
            };
            header?: never;
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AudioManifest"];
                };
            };
            /** @description VALIDATION_FAILED. Supply exactly one valid capture_epoch_id. */
            422: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    prepareAudioChunk: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Required for a fenced/retired epoch; authorization binds owner/epoch/manifest/range and is upload-only. */
                "X-Recovery-Upload-Token"?: string;
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AudioChunkPrepare"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AudioChunkReceipt"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    putAudioChunk: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                "Content-Digest": string;
            };
            path: {
                chunk_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/octet-stream": string;
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AudioChunkReceipt"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createAsrStream: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AsrStreamCreate"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AsrStream"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getAsrStream: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                stream_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AsrStream"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    finishAsrStream: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                stream_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AsrStream"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listTranscriptVersions: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TranscriptVersionPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listTranscriptSegments: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path: {
                version_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TranscriptSegmentPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    correctTranscript: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                segment_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TranscriptCorrection"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TranscriptSegment"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adoptTranscriptCorrection: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                segment_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AdoptRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TranscriptSegment"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adoptTranscriptVersion: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AdoptTranscriptRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ClassSession"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createMediaUpload: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MediaUploadCreate"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MediaUpload"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    putMediaUpload: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                upload_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/octet-stream": string;
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MediaUpload"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    completeMediaUpload: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                upload_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MediaVerify"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MediaAsset"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    issueMediaAccess: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                asset_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MediaAccess"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    downloadMedia: {
        parameters: {
            query: {
                ticket: string;
            };
            header?: never;
            path: {
                asset_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/octet-stream": string;
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listSlides: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SlidePage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createSlide: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SlideCreate"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Slide"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    updateSlide: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                slide_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SlidePatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Slide"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listMarks: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MarkPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createMark: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MarkCreate"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Mark"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getMark: {
        parameters: {
            query?: {
                revision?: number;
            };
            header?: never;
            path: {
                mark_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Mark"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    updateMark: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                mark_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MarkPatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Mark"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    prepareGeneration: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["GenerationPlanRequest"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GenerationPlan"];
                };
            };
            /** @description For asr_retranscribe, AUDIO_EXPIRED or AUDIO_DELETED for verified original-audio loss. GONE remains valid for a different resource. Check authorization before disclosing the cause. */
            410: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getGenerationPlan: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                plan_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GenerationPlan"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    executeGeneration: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                plan_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ExecutePlan"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description For asr_retranscribe admission, QUOTA_SESSION_EXCEEDED means another class operation needs approval. QUOTA_MONTH_EXCEEDED means insufficient monthly retranscription duration. Other conflicts and budget codes retain their existing meanings. Do not automatically resubmit. */
            409: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description For asr_retranscribe, AUDIO_EXPIRED or AUDIO_DELETED for verified original-audio loss. GONE remains valid for a different resource. Check authorization before disclosing the cause. */
            410: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    setAutomaticExplanation: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AutomaticExplanationConsent"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listTasks: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
                class_session_id?: string;
                state?: "queued" | "running" | "succeeded" | "failed" | "unknown" | "cancel_requested" | "cancelled";
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TaskPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getTask: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                task_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getRawProviderOutput: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                task_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RawProviderOutput"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    reconcileTask: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                task_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TaskReconcile"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    retryTask: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                task_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RetryTask"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description For asr_retranscribe admission, QUOTA_SESSION_EXCEEDED means another class operation needs approval. QUOTA_MONTH_EXCEEDED means insufficient monthly retranscription duration. Other conflicts and budget codes retain their existing meanings. Do not automatically resubmit. AI 任务状态不允许重试、有并发后继或原 attempt 已被替换时返回 REVISION_CONFLICT。来源或同意失效、额度或预算不足按对应错误返回。 */
            409: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description For asr_retranscribe, AUDIO_EXPIRED or AUDIO_DELETED for verified original-audio loss. GONE remains valid for a different resource. Check authorization before disclosing the cause. */
            410: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    cancelTask: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                task_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Empty"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getSourceSnapshot: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                snapshot_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SourceSnapshot"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listQuestions: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
                class_session_id?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["QuestionPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getQuestion: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                question_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Question"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    updateQuestion: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                question_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["QuestionPatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Question"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listReviewDocuments: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
                semester_id?: string;
                course_id?: string;
                class_session_id?: string;
                kind?: "summary" | "card" | "note";
                understood?: boolean;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReviewDocumentPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createPersonalNote: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ReviewDocumentCreate"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReviewDocument"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getReviewDocument: {
        parameters: {
            query?: {
                /** @description Exact committed revision for bootstrap hydration; absent returns latest. Tombstone/authorization still checked. Missing historical revision returns 409, never substitutes newer content. */
                revision?: number;
            };
            header?: never;
            path: {
                document_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReviewDocument"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    updateReviewDocument: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                document_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ReviewDocumentPatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReviewDocument"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listReviewRevisions: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path: {
                document_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReviewRevisionPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    writePersonalRevision: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                document_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PersonalRevisionWrite"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReviewRevision"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adoptReviewRevision: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                document_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AdoptRequest"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReviewDocument"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    syncOperations: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SyncBatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SyncResult"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getChanges: {
        parameters: {
            query?: {
                after?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Changes"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    bootstrapSync: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SyncBootstrap"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getOperationReceipt: {
        parameters: {
            query: {
                operation: string;
            };
            header?: never;
            path: {
                op_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OperationReceipt"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getConflict: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                conflict_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Conflict"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    resolveConflict: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                conflict_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ResolveConflict"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OperationReceipt"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createExport: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ExportRequest"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    previewImport: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ImportPreviewRequest"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ImportPreview"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    commitImport: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKeyV4"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ImportCommit"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getDeletion: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                deletion_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Deletion"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    search: {
        parameters: {
            query: {
                cursor?: string;
                limit?: number;
                q: string;
                course_id?: string;
                class_session_id?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SearchResultPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listNotifications: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["NotificationPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    readNotification: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path: {
                notification_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["NotificationRead"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Notification"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    submitFeedback: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Feedback"];
            };
        };
        responses: {
            /** @description Success */
            202: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Acknowledged"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminListUsers: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["UserPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminUpdateUser: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AdminUserPatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["User"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminGetUserQuota: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["QuotaView"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminListInvitations: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InvitationPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminCreateInvitation: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["InvitationCreate"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InvitationCreated"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminRevokeInvitation: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path: {
                invitation_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["InvitationAction"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Invitation"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminReissueInvitation: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path: {
                invitation_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["InvitationAction"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InvitationCreated"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminAdjustQuota: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["QuotaAdjustment"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["QuotaView"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminGetUsage: {
        parameters: {
            query?: {
                period_start?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminUsage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminGetHealth: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminHealth"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminGetSwitches: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminSwitches"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminUpdateSwitches: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
                /** @description Existing X-Reauth-Token header, carrying an opaque server-issued proof for the exact purpose, target, candidate parameters and future Idempotency-Key. R3 at most 120 seconds from real verified_at and single-use; R1/R2 use the documented role window. Recheck current session/device/epoch and deadline after all locks. This header cannot grant ordinary admin permissions or authorize an unreviewed operation. Producer generates at least 32 random bytes, canonical unpadded base64url, 43..256 characters; parser decodes/re-encodes and rejects noncanonical or insufficient-byte values. Same token is accepted by control StudentExecutorEvidence via its Secret envelope; shape alone does not prove entropy or authorization. */
                "X-Reauth-Token": components["parameters"]["ReauthToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AdminSwitchesPatch"];
            };
        };
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminSwitches"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    adminListAudit: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuditRecordPage"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    createWsTicket: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["WsTicketRequest"];
            };
        };
        responses: {
            /** @description Success */
            201: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WsTicket"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getReviewRevision: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                revision_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReviewRevision"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    enrollRecoveryMfa: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RecoveryReceiverRequest"];
            };
        };
        responses: {
            /** @description Automatic restricted recovery only; never ordinary authentication. */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RecoveryReceiverEnrollment"];
                };
            };
            /** @description Typed generic failure; no private data or secrets; consumed cookie never authorizes terminal-status read. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    confirmRecoveryMfa: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": components["parameters"]["IdempotencyKey"];
                /** @description Bound to the specific full session, public preauth or restricted recovery context selected by the route; these contexts cannot substitute for one another. Browser writes also require exact configured Origin/Fetch Metadata. */
                "X-CSRF-Token": components["parameters"]["CsrfToken"];
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RecoveryReceiverConfirm"];
            };
        };
        responses: {
            /** @description Automatic restricted recovery only; never ordinary authentication. */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RecoveryCompleted"];
                };
            };
            /** @description Typed generic failure; no private data or secrets; consumed cookie never authorizes terminal-status read. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    listAudioManifests: {
        parameters: {
            query?: {
                /** @description Opaque continuation bound to the owner, classroom and this ordered listing. Omit on the first request. */
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path: {
                class_session_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Success */
            200: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AudioManifestPage"];
                };
            };
            /** @description CURSOR_EXPIRED. Restart from the first page and replace the previous traversal. */
            409: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description VALIDATION_FAILED. Unknown or repeated parameters, limit outside 1..100, malformed cursor, or cursor from another owner or classroom. Do not disclose the issuing scope. */
            422: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
            /** @description Typed failure; no private content in error messages. */
            default: {
                headers: {
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
}
