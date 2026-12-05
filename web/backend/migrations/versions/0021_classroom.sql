CREATE TABLE public.slides (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    class_session_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    current_version_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(owner_id,id),
    FOREIGN KEY(owner_id,class_session_id) REFERENCES public.class_sessions(owner_id,id),
    FOREIGN KEY(owner_id,asset_id) REFERENCES public.media_assets(owner_id,id)
);
CREATE TABLE public.slide_versions (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    slide_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision >= 1),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    title text NOT NULL CHECK (char_length(title) <= 160),
    start_ms bigint NOT NULL CHECK (start_ms >= 0),
    end_ms bigint CHECK (end_ms >= start_ms),
    rotation text NOT NULL CHECK (rotation IN ('0','90','180','270')),
    removed boolean NOT NULL,
    UNIQUE(owner_id,slide_id,id),
    UNIQUE(owner_id,slide_id,revision),
    FOREIGN KEY(owner_id,slide_id) REFERENCES public.slides(owner_id,id) ON DELETE CASCADE
);
ALTER TABLE public.slides ADD CONSTRAINT slide_current_version
  FOREIGN KEY(owner_id,id,current_version_id) REFERENCES public.slide_versions(owner_id,slide_id,id)
  DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX slides_classroom ON public.slides(owner_id,class_session_id);
CREATE INDEX slides_media ON public.slides(owner_id,asset_id);

ALTER TABLE public.slides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.slides FORCE ROW LEVEL SECURITY;
CREATE POLICY slide_live ON public.slides TO classroom_web_runtime
 USING (owner_id=nullif(current_setting('app.owner_id',true),'')::uuid
   AND public.classroom_web_qa_class_live(class_session_id)
   AND EXISTS (SELECT FROM public.media_assets a
      WHERE (a.owner_id,a.id,a.class_session_id)=(slides.owner_id,slides.asset_id,slides.class_session_id)
        AND a.kind='slide' AND a.mime_type LIKE 'image/%'
        AND a.status='committed' AND a.access_revoked_at IS NULL AND a.deleted_at IS NULL
        AND (a.expires_at IS NULL OR a.expires_at>clock_timestamp())
        AND (a.hard_expire_at IS NULL OR a.hard_expire_at>clock_timestamp())));
ALTER TABLE public.slide_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.slide_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY slide_version_live ON public.slide_versions TO classroom_web_runtime
 USING (owner_id=nullif(current_setting('app.owner_id',true),'')::uuid
   AND EXISTS (SELECT FROM public.slides s
      WHERE (s.owner_id,s.id)=(slide_versions.owner_id,slide_versions.slide_id)));
REVOKE ALL ON public.slides,public.slide_versions FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE(current_version_id) ON public.slides TO classroom_web_runtime;
GRANT SELECT,INSERT ON public.slide_versions TO classroom_web_runtime;
CREATE TRIGGER slide_version_immutable BEFORE UPDATE ON public.slide_versions FOR EACH ROW
 EXECUTE FUNCTION public.classroom_web_guard_qa_immutable();
CREATE FUNCTION public.classroom_web_advance_slide() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $fn$
BEGIN
    IF NOT EXISTS (SELECT FROM public.slide_versions old_version JOIN public.slide_versions new_version
        ON (new_version.owner_id,new_version.slide_id)=(old_version.owner_id,old_version.slide_id)
        WHERE old_version.id=OLD.current_version_id AND new_version.id=NEW.current_version_id
          AND new_version.revision=old_version.revision+1) THEN
        RAISE EXCEPTION 'slide revision must advance by one' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION public.classroom_web_advance_slide() FROM PUBLIC;
CREATE TRIGGER advance_slide BEFORE UPDATE OF current_version_id ON public.slides FOR EACH ROW
 EXECUTE FUNCTION public.classroom_web_advance_slide();

-- The physical eraser already owns the transition to 'deleted' after it has
-- verified the absence of every stored object version. Delete page metadata
-- on this same transition, including pages hidden by owner RLS since revocation.
GRANT SELECT(owner_id,asset_id),DELETE ON public.slides TO classroom_web_eraser;
CREATE POLICY slide_eraser_read ON public.slides FOR SELECT TO classroom_web_eraser USING (true);
CREATE POLICY slide_eraser_delete ON public.slides FOR DELETE TO classroom_web_eraser USING (true);
CREATE FUNCTION public.classroom_web_erase_slides() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $fn$
BEGIN
    DELETE FROM public.slides WHERE owner_id=NEW.owner_id AND asset_id=NEW.id;
    RETURN NULL;
END
$fn$;
GRANT CREATE ON SCHEMA public TO classroom_web_eraser;
ALTER FUNCTION public.classroom_web_erase_slides() OWNER TO classroom_web_eraser;
REVOKE CREATE ON SCHEMA public FROM classroom_web_eraser;
REVOKE ALL ON FUNCTION public.classroom_web_erase_slides() FROM PUBLIC;
CREATE TRIGGER erase_slide_history AFTER UPDATE OF status ON public.media_assets
 FOR EACH ROW WHEN (NEW.kind='slide' AND NEW.status='deleted' AND OLD.status<>'deleted')
 EXECUTE FUNCTION public.classroom_web_erase_slides();

ALTER TABLE operation_receipts DROP CONSTRAINT ck_operation_receipts_resource_type;
ALTER TABLE operation_receipts ADD CONSTRAINT ck_operation_receipts_resource_type
 CHECK(resource_type IN ('task','semester','course','class_session','course_material_version',
  'media_asset','media_upload','generation_plan','question','review_document','review_revision',
  'review_conflict','deletion_request','mark','sync_operation','sync_batch','notification','feedback_report','user','slide'));

-- A retranscription publishes hundreds of segments in one transaction. Until autovacuum
-- gathers statistics, the row policies of these tables can be planned against every
-- segment, and an immediate explanation preview outlasts its deadline. The publishing
-- transaction refreshes them itself, through an isolated owner that may only maintain them.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='classroom_web_statistics') THEN
    CREATE ROLE classroom_web_statistics NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='classroom_web_statistics' AND
       (rolcanlogin OR rolinherit OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))
     OR EXISTS (SELECT FROM pg_roles g JOIN pg_auth_members m ON g.oid IN (m.roleid,m.member)
                WHERE g.rolname='classroom_web_statistics') THEN
    RAISE EXCEPTION 'statistics function owner must be an isolated NOLOGIN role';
  END IF;
END
$roles$;
GRANT USAGE ON SCHEMA public TO classroom_web_statistics;
GRANT MAINTAIN ON public.qa_sources, public.qa_source_versions TO classroom_web_statistics;
CREATE FUNCTION public.classroom_web_analyze_transcript_sources() RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
    ANALYZE public.qa_sources, public.qa_source_versions;
END
$fn$;
GRANT CREATE ON SCHEMA public TO classroom_web_statistics;
ALTER FUNCTION public.classroom_web_analyze_transcript_sources() OWNER TO classroom_web_statistics;
REVOKE CREATE ON SCHEMA public FROM classroom_web_statistics;
REVOKE ALL ON FUNCTION public.classroom_web_analyze_transcript_sources() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_analyze_transcript_sources() TO classroom_web_runtime;
