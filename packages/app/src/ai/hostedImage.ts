import { MEDIA_UPLOAD_TYPES, matchesUploadSignature } from '../media/upload/mediaUploadTypes';

const maximumImageBytes = 8 * 1024 * 1024;
/** Bounds retained images reopened for one provider continuation. */
export const maximumHostedImageReplayBytes = 2 * maximumImageBytes;
const imageFormats = ['png', 'jpeg', 'webp'] as const;

/** One completed image result with its provider identity and validated bytes. */
export interface HostedAgentImage {
	id: string;
	outputFormat: typeof imageFormats[number];
	bytes: Buffer;
	revisedPrompt?: string;
}

/** Trusted saved context supplied to image storage by the agent runtime. */
export interface HostedImageExecution {
	conversationId: string;
	runId: string;
}

/** Compact identity and metadata used to reopen a completed provider image. */
export interface HostedImageReceipt {
	id: string;
	outputFormat: HostedAgentImage['outputFormat'];
	byteCount: number;
	stored: unknown;
}

/** Reads bounded image metadata without interpreting the storage adapter's private reference. */
export function readHostedImageReceipt(id: string, value: unknown): HostedImageReceipt | null {
	if (!id || id === 'image_generation_call' || id.length > 200 || !value || typeof value !== 'object') return null;
	const { byteCount, stored, outputFormat } = value as Partial<HostedImageReceipt>;
	if (typeof byteCount !== 'number' || !Number.isSafeInteger(byteCount) || byteCount < 1 || byteCount > maximumImageBytes ||
		!outputFormat || !imageFormats.includes(outputFormat) || !stored) return null;
	return { id, outputFormat, byteCount, stored };
}

/** Checks raster identity before retained bytes can be supplied to a provider. */
export function matchesHostedImage(image: HostedImageReceipt, bytes: Buffer): boolean {
	return bytes.length === image.byteCount && matchesUploadSignature(MEDIA_UPLOAD_TYPES[image.outputFormat], bytes.subarray(0, 12));
}

/** Decodes a bounded provider artifact and requires a matching raster signature. */
export function decodeHostedAgentImage(id: string, encoded: unknown, format: unknown, prompt: unknown): HostedAgentImage | null {
	if (!id || id === 'image_generation_call' || id.length > 200 || typeof encoded !== 'string' ||
		encoded.length > Math.ceil(maximumImageBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null;
	const bytes = Buffer.from(encoded, 'base64');
	if (!bytes.length || bytes.length > maximumImageBytes) return null;
	const outputFormat = imageFormats.find(candidate => matchesUploadSignature(MEDIA_UPLOAD_TYPES[candidate], bytes.subarray(0, 12)));
	if (!outputFormat || typeof format === 'string' && format !== outputFormat) return null;
	return { id, outputFormat, bytes, ...(typeof prompt === 'string' ? { revisedPrompt: prompt.slice(0, 8192) } : {}) };
}
