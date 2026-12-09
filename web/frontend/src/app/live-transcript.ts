import type { LiveSegmentInput } from '../domain/classroom';
import type { TranscriptFinal, TranscriptPartial } from '../generated/events';

/** Subtitles of this account's event stream. A page that only reads along needs them as much as one that records. */
export function createLiveTranscript(changed: () => void) {
  const segments = new Map<string, LiveSegmentInput>();
  return {
    apply(event: TranscriptPartial | TranscriptFinal) {
      const { data } = event;
      const known = segments.get(data.segment_id);
      const final = event.type === 'transcript.final';
      if (known && (known.revision > data.revision || (known.revision === data.revision && known.status === 'final'))) return;
      // A partial whose window ended without a final never gets one: drop it when the next window speaks.
      for (const [key, item] of segments) if (item.status === 'partial' && item.classroomId === data.class_session_id && item.streamId !== data.stream_id) segments.delete(key);
      segments.set(data.segment_id, { classroomId: data.class_session_id, streamId: data.stream_id, segmentId: data.segment_id, sequence: data.sequence, revision: data.revision, text: data.text,
        status: data.status, startMs: data.audio_offset_ms, endMs: final ? event.data.end_ms : null, segmentRevisionId: final ? event.data.segment_revision_id : null,
        versionId: final ? event.data.transcript_version_id : null });
      changed();
    },
    of: (classId: string) => [...segments.values()].filter(item => item.classroomId === classId),
    /** One class, or everything when the session ends. */
    forget(classId?: string) { for (const [key, item] of segments) if (classId === undefined || item.classroomId === classId) segments.delete(key); changed(); },
  };
}
