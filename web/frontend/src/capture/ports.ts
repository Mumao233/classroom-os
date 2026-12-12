import type { components } from '../generated/openapi';

export type CaptureSchemas = components['schemas'];
export type Descriptor = CaptureSchemas['AudioChunkDescriptor'];
export type Receipt = CaptureSchemas['AudioChunkReceipt'];
export type Lease = CaptureSchemas['CaptureLease'];
export type Ancestry = { semesterId: string | null; courseId: string | null; classSessionId: string | null };

/** PR-08a owns encryption, access checks, quota and invalidation. Capture state stays opaque there. */
export interface RecordingCachePort {
  putRecording(descriptor: Descriptor, bytes: Uint8Array, ancestry: Ancestry, fenceToken: number): Promise<void>;
  readRecording(descriptor: Descriptor): Promise<Uint8Array<ArrayBuffer> | null>;
  acknowledgeRecording(receipt: Receipt): Promise<void>;
  saveCaptureState(classSessionId: string, epochId: string, state: Uint8Array,
    ancestry: Ancestry, fenceToken: number, generation: number): Promise<void>;
  readCaptureState(classSessionId: string, epochId: string): Promise<Uint8Array<ArrayBuffer> | null>;
}

/** Recovery can read and acknowledge committed audio. It cannot start or write a recording. */
export interface RecordingReader extends Pick<RecordingCachePort, 'readRecording' | 'readCaptureState' | 'acknowledgeRecording'> {
  listRecordingSeqs(classSessionId: string, epochId: string): Promise<number[]>;
}

/** The encrypted path commits a chunk and its exact retry keys/range together. */
export interface RecordingLease extends RecordingReader {
  /** One cache instance per opt-in epoch. Revocation also ends any pending receipt window. */
  close?(): void;
  /** Advisory only. Sent once after the final input flush and all automatic ACKs, never between live chunks. */
  reportDrained?(): void;
  putRecordingWithState(descriptor: Descriptor, bytes: Uint8Array, ancestry: Ancestry, fenceToken: number,
    state: Uint8Array, generation: number): Promise<void>;
  renewRecordingLease(lease: Lease): void;
  endRecordingLease(classSessionId: string, epochId: string): void;
  recordingWritable(classSessionId: string, epochId: string): boolean;
  recordingReadable(classSessionId: string, epochId: string): boolean;
  recordingUploadAllowed(descriptor: Descriptor): boolean;
}

/** A stopped epoch's automatic sender is idle until the recovery panel releases this handle. */
export interface RecordingQueue {
  acknowledged(receipt: Receipt): void;
  discarded(): void;
  release(): void;
}

/** Returning null explicitly selects memory for this epoch. A failed unlock must never silently do that. */
export type AuthorizeRecording = (lease: Lease, signal: AbortSignal) => Promise<RecordingLease | null>;
export type LocalRecording = 'authorizing' | 'encrypted' | 'memory' | 'failed' | 'quota';

export interface PendingChunk {
  descriptor: Descriptor;
  chunkId: string;
  prepareKey: string;
  putKey: string;
}

export interface CaptureTransport {
  acquire(classroom: string, body: CaptureSchemas['CaptureAcquire'], key: string): Promise<Lease>;
  command(classroom: string, action: 'renew' | 'pause' | 'resume', body: CaptureSchemas['CaptureCommand'], key: string): Promise<Lease>;
  stop(classroom: string, body: CaptureSchemas['CaptureStop'], key: string): Promise<CaptureSchemas['AudioManifest']>;
  recover(classroom: string, body: CaptureSchemas['RecoveryAuthorization'], key: string): Promise<CaptureSchemas['RecoveryAuthorizationResult']>;
  upload(chunk: PendingChunk, bytes: Uint8Array<ArrayBuffer>, lease: Lease, recoveryToken?: string): Promise<Receipt>;
}

export class CaptureError extends Error {
  constructor(readonly code: string, readonly conflictId: string | null = null) { super(code); this.name = 'CaptureError'; }
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}

/** The same digest seals an epoch at stop and proves the same range when its remaining audio is recovered. */
export function manifestSha256(epoch: string, lastSeq: number, lastSample: number): Promise<string> {
  return sha256(new TextEncoder().encode(JSON.stringify({ epoch, lastSeq, lastSample })));
}

export function matchesReceipt(expected: Descriptor, receipt: Receipt): boolean {
  return receipt.state === 'durable' && typeof receipt.durable_at === 'string'
    && Number.isFinite(Date.parse(receipt.durable_at)) && typeof receipt.id === 'string' && receipt.id.length > 0
    && typeof receipt.receipt_id === 'string' && receipt.receipt_id.length > 0
    && Object.keys(expected).every(key => expected[key as keyof Descriptor] === receipt.descriptor?.[key as keyof Descriptor]);
}
