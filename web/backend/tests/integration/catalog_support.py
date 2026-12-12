"""Explicit deployment values for synthetic catalog HTTP fixtures."""
from classroom_web.application.catalog import CatalogService


def catalog_for(m, *, asr=False):
    config = dict(product_version='synthetic-int2', schema_revision='0020_catalog',
                  minimum_client_build='synthetic-client-050',
                  features=dict(registration=False, asr=asr, ai=False, persistent_recovery=False,
                                trusted_cache=False, cache_recovery=False),
                  limits=dict(max_upload_bytes=2000000, max_archive_entries=64, max_audio_chunk_bytes=32000))
    return CatalogService(auth=m.a.service, database=m.pg.db, deployment_meta=lambda: config)
