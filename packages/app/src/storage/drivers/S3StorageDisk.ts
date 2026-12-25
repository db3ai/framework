import { createRequire } from 'node:module';
import type { S3Client, CompleteMultipartUploadCommandInput, CompleteMultipartUploadCommandOutput, CopyObjectCommandOutput, S3ClientConfig } from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import { FileStorage } from '@flystorage/file-storage';

import { normalizeStoragePath } from '../path';
import type { S3StorageDiskConfig, StorageByteRange } from '../types';
import { FlystorageDisk } from './FlystorageDisk';

const loadStorageProvider = createRequire(import.meta.url);

/**
 * S3-compatible object storage disk.
 *
 * This driver supports AWS S3 plus providers that implement the S3 protocol,
 * such as DigitalOcean Spaces, by using a custom endpoint.
 */
export class S3StorageDisk extends FlystorageDisk {
	readonly #client: S3Client;
	readonly #bucket: string;
	readonly #prefix: string;

	/**
	 * Creates an S3-compatible disk backed by Flystorage's AWS S3 adapter.
	 *
	 * @param name - Configured disk name.
	 * @param config - S3 disk configuration.
	 */
	constructor(name: string, config: S3StorageDiskConfig) {
		const bucket = requiredS3Option(config.bucket, 'bucket');
		const options = s3ClientConfig(config);
		const { S3Client, AbortMultipartUploadCommand } = loadStorageProvider('@aws-sdk/client-s3') as typeof import('@aws-sdk/client-s3');
		const { AwsS3StorageAdapter } = loadStorageProvider('@flystorage/aws-s3') as typeof import('@flystorage/aws-s3');
		const client = new S3Client(options);

		client.middlewareStack.add((next, context) => async args => {
			const result = await next(args);
			if (context.commandName === 'CopyObjectCommand') {
				requireCompletedCopy(result.output as CopyObjectCommandOutput);
			}
			return result;
		}, { name: 'db3ConfirmS3Copy', step: 'initialize' });

		client.middlewareStack.add((next, context) => async args => {
			if (context.commandName !== 'CompleteMultipartUploadCommand') return next(args);
			try {
				const result = await next(args);
				if (!(result.output as CompleteMultipartUploadCommandOutput).ETag?.trim()) {
					throw new Error('S3 did not confirm a completed multipart upload.');
				}
				return result;
			} catch (error) {
				// The uploader handles part failures. Completion needs the same cleanup.
				const { Bucket, Key, UploadId } = args.input as CompleteMultipartUploadCommandInput;
				try {
					await client.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }), {
						abortSignal: AbortSignal.timeout(5_000),
					});
				} catch (cleanup) {
					if (!(cleanup instanceof Error) || cleanup.name !== 'NoSuchUpload') {
						throw new AggregateError([error, cleanup], 'S3 multipart upload and cleanup failed.', { cause: error });
					}
				}
				throw error;
			}
		}, { name: 'db3ConfirmS3Upload', step: 'initialize' });

		super(name, new FileStorage(new AwsS3StorageAdapter(client, {
			bucket,
			prefix: trimSlashes(config.prefix),
			region: config.region,
			publicUrlOptions: {
				baseUrl: publicUrlBase(config.url),
				forcePathStyle: config.url?.includes('{uri}') ? false : config.forcePathStyle,
				region: config.region,
			} as Record<string, unknown>,
		})));
		this.#client = client;
		this.#bucket = bucket;
		this.#prefix = trimSlashes(config.prefix) ?? '';
	}

	/**
	 * Reads a file, or only `range` of it, which S3 sends without the rest.
	 *
	 * @param path - Relative storage path to read.
	 * @param range - First and last byte, both included.
	 * @returns Readable stream for the stored file.
	 */
	override async readStream(path: string, range?: StorageByteRange): Promise<Readable> {
		if (!range) return super.readStream(path);
		const key = [this.#prefix, normalizeStoragePath(path)].filter(Boolean).join('/');
		const { GetObjectCommand } = loadStorageProvider('@aws-sdk/client-s3') as typeof import('@aws-sdk/client-s3');
		const object = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key: key, Range: `bytes=${range.start}-${range.end}` }));
		return object.Body as Readable;
	}
}

/**
 * Requires a positive copy acknowledgement before Flystorage can remove the source.
 * @param output - Response deserialized and checked for embedded errors by the AWS SDK.
 */
function requireCompletedCopy(output: CopyObjectCommandOutput): void {
	const copy = output.CopyObjectResult;
	if (!copy?.ETag?.trim() || !Number.isFinite(copy.LastModified?.getTime())) {
		throw new Error('S3 did not confirm a completed copy.');
	}
}

/**
 * Builds AWS SDK S3 client config from a storage disk config.
 *
 * @param config - S3 disk configuration.
 * @returns AWS SDK S3 client config.
 */
function s3ClientConfig(config: S3StorageDiskConfig): S3ClientConfig {
	return {
		region: config.region ?? 'us-east-1',
		endpoint: config.endpoint,
		forcePathStyle: config.forcePathStyle,
		credentials: credentials(config),
	};
}

/**
 * Resolves optional static S3 credentials from disk config.
 *
 * @param config - S3 disk configuration.
 * @returns AWS SDK credentials or undefined for default provider resolution.
 */
function credentials(config: S3StorageDiskConfig): S3ClientConfig['credentials'] {
	const accessKeyId = config.accessKeyId ?? config.key;
	const secretAccessKey = config.secretAccessKey ?? config.secret;

	if (!accessKeyId && !secretAccessKey) return undefined;

	if (!accessKeyId || !secretAccessKey) {
		throw new Error('S3 storage disk requires both accessKeyId and secretAccessKey when either credential is configured.');
	}

	return {
		accessKeyId,
		secretAccessKey,
		sessionToken: config.sessionToken,
	};
}

/**
 * Returns a required S3 string option.
 *
 * @param value - Option value.
 * @param name - Option name used in error messages.
 * @returns Required non-empty string.
 */
function requiredS3Option(value: string | undefined, name: string): string {
	if (!value?.trim()) {
		throw new Error(`S3 storage disk requires a ${name}.`);
	}

	return value;
}

/**
 * Removes leading and trailing slashes from a configured prefix.
 *
 * @param value - Prefix value to normalize.
 * @returns Normalized prefix or undefined.
 */
function trimSlashes(value: string | undefined): string | undefined {
	const normalized = value?.replace(/^\/+|\/+$/g, '');

	return normalized ? normalized : undefined;
}

/**
 * Converts a configured public base URL into Flystorage's URL template shape.
 *
 * @param value - Configured public URL or template.
 * @returns URL template with a path placeholder.
 */
function publicUrlBase(value: string | undefined): string | undefined {
	if (!value) return undefined;
	if (value.includes('{uri}')) return value;

	return `${value.replace(/\/+$/, '')}/{uri}`;
}
