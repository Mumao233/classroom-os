import type { components } from '../generated/openapi';
import { sha256Hex } from './sha256';

/** Frozen inputs of one snapshot (HTTP 0.5.0): each item is found by its alias, never by a resource id. */
type S = components['schemas'];
/** Image bytes of the one synthetic slide. */
export const MOCK_SLIDE_SHA256 = sha256Hex('mock-slide');
type Item = S['SourceSnapshot']['items'][number];
type Draft = (alias: string) => Item;

export const textSource = (classId: string, ref: S['SourceRef'], text: string, startMs: number | null, endMs: number | null, visibleAt: string): Draft => alias => ({
  alias, kind: 'transcript_segment', source_id: ref.id, fragment_id: ref.id, object_id: ref.id, revision_id: ref.revision_id, class_session_id: classId,
  content_sha256: ref.content_sha256, excerpt_sha256: sha256Hex(text), excerpt: text, excerpt_start: 0, excerpt_end: [...text].length,
  start_ms: startMs, end_ms: startMs === null ? null : endMs ?? startMs, visible_at: visibleAt, origin: 'transcript' });

export const slideSource = (classId: string, ref: S['SourceRef'], slide: Pick<S['Slide'], 'asset_id' | 'rotation' | 'start_ms' | 'end_ms'>): Draft => alias => ({
  alias, kind: 'slide_version', source_id: ref.id, revision_id: ref.revision_id, class_session_id: classId, content_sha256: ref.content_sha256,
  asset_id: slide.asset_id, rotation: slide.rotation, start_ms: slide.start_ms, end_ms: slide.end_ms });

/** Text and slides share one numbering, S1 onwards. */
export const numbered = (drafts: readonly Draft[]): Item[] => drafts.map((draft, index) => draft(`S${index + 1}`));
