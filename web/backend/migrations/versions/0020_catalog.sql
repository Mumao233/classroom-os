-- Run as the trusted migration principal. Fail if RLS could omit legacy rows.
SET LOCAL row_security = off;
ALTER TABLE public.class_sessions ADD COLUMN language text;
-- This is a projection backfill, including tombstoned classrooms. Preserve
-- revisions, timestamps and sync history. The DDL lock lasts until commit.
ALTER TABLE public.class_sessions DISABLE TRIGGER guard_class;
ALTER TABLE public.class_sessions DISABLE TRIGGER check_deleted_class;
ALTER TABLE public.class_sessions DISABLE TRIGGER sync_catalog_event;
UPDATE public.class_sessions AS c
   SET language = m.language
  FROM public.course_material_versions AS m
 WHERE (m.owner_id,m.id)=(c.owner_id,c.course_material_version_id);
ALTER TABLE public.class_sessions ENABLE TRIGGER sync_catalog_event;
ALTER TABLE public.class_sessions ENABLE TRIGGER check_deleted_class;
ALTER TABLE public.class_sessions ENABLE TRIGGER guard_class;
ALTER TABLE public.class_sessions ALTER COLUMN language SET NOT NULL;
ALTER TABLE public.class_sessions ADD CONSTRAINT ck_class_sessions_language CHECK (language IN ('auto','en','zh','mixed'));

CREATE COLLATION public.catalog_zh_cn (provider=icu, locale='zh-CN');
CREATE INDEX catalog_semester_page ON public.semesters(owner_id,created_at DESC,id) WHERE deleted_at IS NULL;
CREATE INDEX catalog_course_name_page ON public.courses(owner_id,(archived_at IS NOT NULL),name COLLATE public.catalog_zh_cn,id)
    WHERE deleted_at IS NULL;
CREATE INDEX catalog_course_updated ON public.courses(owner_id,(archived_at IS NOT NULL),updated_at DESC,id)
    WHERE deleted_at IS NULL;
CREATE INDEX catalog_course_english_name ON public.courses USING gin (lower(english_name) public.gin_trgm_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX catalog_class_by_course ON public.class_sessions(owner_id,course_id,(coalesce(started_at,created_at)) DESC,id)
    WHERE deleted_at IS NULL;
CREATE INDEX catalog_class_first_epoch ON public.capture_epochs(owner_id,class_session_id,wall_started_at);

ALTER TABLE public.operation_receipts DROP CONSTRAINT ck_operation_receipts_resource_type;
ALTER TABLE public.operation_receipts ADD CONSTRAINT ck_operation_receipts_resource_type
 CHECK(resource_type IN ('task','semester','course','class_session','course_material_version',
  'media_asset','media_upload','generation_plan','question','review_document','review_revision',
  'review_conflict','deletion_request','mark','sync_operation','sync_batch','notification','feedback_report','user'));

CREATE TABLE public.capture_consent_texts (
    kind text NOT NULL CHECK (kind IN ('microphone','recovery','asr')),
    version text NOT NULL CHECK (char_length(version) BETWEEN 1 AND 64),
    body text NOT NULL CHECK (body ~ '[^[:space:]]'),
    PRIMARY KEY(kind,version)
);
REVOKE ALL ON public.capture_consent_texts FROM PUBLIC;
GRANT SELECT ON public.capture_consent_texts TO classroom_web_runtime;
CREATE TRIGGER catalog_consent_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON public.capture_consent_texts
    FOR EACH STATEMENT EXECUTE FUNCTION public.classroom_web_guard_qa_immutable();

DO $roles$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['classroom_web_profile_writer','classroom_web_catalog_history'] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION',r);
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname=r AND
         (rolcanlogin OR rolinherit OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))
       OR EXISTS (SELECT FROM pg_roles g JOIN pg_auth_members m ON g.oid IN (m.roleid,m.member) WHERE g.rolname=r) THEN
      RAISE EXCEPTION 'catalog function owners must be isolated NOLOGIN roles';
    END IF;
  END LOOP;
END
$roles$;
GRANT USAGE ON SCHEMA public TO classroom_web_profile_writer,classroom_web_catalog_history;

GRANT SELECT(id,revision,created_at,updated_at,normalized_email,profile,role,state,deleted_at),
      UPDATE(profile,revision,updated_at) ON public.users TO classroom_web_profile_writer;
CREATE POLICY catalog_profile_self ON public.users TO classroom_web_profile_writer
  USING (id=nullif(current_setting('app.owner_id',true),'')::uuid AND state='active' AND deleted_at IS NULL)
  WITH CHECK (id=nullif(current_setting('app.owner_id',true),'')::uuid AND state='active' AND deleted_at IS NULL);
GRANT SELECT(owner_id,state) ON public.mfa_credentials TO classroom_web_profile_writer;
CREATE POLICY catalog_profile_factor ON public.mfa_credentials FOR SELECT TO classroom_web_profile_writer
  USING (owner_id=nullif(current_setting('app.owner_id',true),'')::uuid AND state='active');

CREATE FUNCTION public.classroom_web_catalog_me()
RETURNS TABLE(id uuid,revision bigint,created_at timestamptz,updated_at timestamptz,email text,
              nickname text,school text,major text,role text,status text,mfa_enabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $me$
  SELECT u.id,u.revision,u.created_at,u.updated_at,u.normalized_email,
         coalesce(u.profile->>'nickname',''),coalesce(u.profile->>'school',''),coalesce(u.profile->>'major',''),
         u.role,u.state,EXISTS(SELECT FROM public.mfa_credentials m WHERE m.owner_id=u.id AND m.state='active')
    FROM public.users u WHERE u.id=nullif(current_setting('app.owner_id',true),'')::uuid
      AND u.state='active' AND u.deleted_at IS NULL
$me$;

-- Take this as the transaction's FIRST owner lock for a profile mutation.
-- Two concurrent profile requests must not both start with a shared row lock.
CREATE FUNCTION public.classroom_web_catalog_lock_profile() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $lock$
BEGIN
  PERFORM 1 FROM public.users WHERE id=nullif(current_setting('app.owner_id',true),'')::uuid
    AND state='active' AND deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'owner unavailable' USING ERRCODE='42501';
  END IF;
END
$lock$;

CREATE FUNCTION public.classroom_web_catalog_profile(expected bigint,patch jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $patch$
BEGIN
  IF expected IS NULL OR expected<1 OR patch IS NULL OR jsonb_typeof(patch)<>'object' OR patch='{}'::jsonb
     OR patch-ARRAY['nickname','school','major']<>'{}'::jsonb THEN
    RAISE EXCEPTION 'invalid profile patch' USING ERRCODE='22023';
  END IF;
  IF EXISTS (SELECT FROM jsonb_each(patch) f WHERE jsonb_typeof(f.value)<>'string'
          OR length(patch->>f.key)>CASE WHEN f.key='nickname' THEN 100 ELSE 200 END) THEN
    RAISE EXCEPTION 'invalid profile value' USING ERRCODE='22023';
  END IF;
  UPDATE public.users u SET profile=u.profile || patch,revision=u.revision+1,updated_at=clock_timestamp()
    WHERE u.id=nullif(current_setting('app.owner_id',true),'')::uuid AND u.state='active'
      AND u.deleted_at IS NULL AND u.revision=expected;
  RETURN FOUND;
END
$patch$;
ALTER FUNCTION public.classroom_web_catalog_me() OWNER TO classroom_web_profile_writer;
ALTER FUNCTION public.classroom_web_catalog_lock_profile() OWNER TO classroom_web_profile_writer;
ALTER FUNCTION public.classroom_web_catalog_profile(bigint,jsonb) OWNER TO classroom_web_profile_writer;
REVOKE ALL ON FUNCTION public.classroom_web_catalog_me(),public.classroom_web_catalog_lock_profile(),
    public.classroom_web_catalog_profile(bigint,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_catalog_me(),public.classroom_web_catalog_lock_profile(),
    public.classroom_web_catalog_profile(bigint,jsonb) TO classroom_web_runtime;

-- Content visibility can change after transcription or plan preparation. A
-- language change only needs existence of same-owner historical evidence.
DO $history$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['capture_epochs','asr_streams','filetrans_versions','qa_sources','generation_plans'] LOOP
    EXECUTE format('GRANT SELECT(owner_id,class_session_id) ON public.%I TO classroom_web_catalog_history',relation);
    EXECUTE format('CREATE POLICY catalog_own_history ON public.%I FOR SELECT TO classroom_web_catalog_history
        USING (owner_id=nullif(current_setting(''app.owner_id'',true),'''')::uuid)',relation);
  END LOOP;
END
$history$;
GRANT SELECT(kind) ON public.qa_sources,public.generation_plans TO classroom_web_catalog_history;
GRANT EXECUTE ON FUNCTION public.classroom_web_owner_active() TO classroom_web_catalog_history;
CREATE FUNCTION public.classroom_web_catalog_has_history(class_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $history$
  SELECT public.classroom_web_owner_active() AND (
         EXISTS(SELECT FROM public.capture_epochs WHERE class_session_id=class_id)
      OR EXISTS(SELECT FROM public.asr_streams WHERE class_session_id=class_id)
      OR EXISTS(SELECT FROM public.filetrans_versions WHERE class_session_id=class_id)
      OR EXISTS(SELECT FROM public.qa_sources WHERE class_session_id=class_id AND kind='transcript_segment')
      OR EXISTS(SELECT FROM public.generation_plans WHERE class_session_id=class_id AND kind='asr_retranscribe'))
$history$;
ALTER FUNCTION public.classroom_web_catalog_has_history(uuid) OWNER TO classroom_web_catalog_history;
REVOKE ALL ON FUNCTION public.classroom_web_catalog_has_history(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_catalog_has_history(uuid) TO classroom_web_runtime;
