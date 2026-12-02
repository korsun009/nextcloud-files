/*!
 * SPDX-FileCopyrightText: 2022 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type PQueue from 'p-queue'
import type { IUpload, IUploadOptions } from './Upload.ts'

import axios from '@nextcloud/axios'
import { join } from '@nextcloud/paths'
import { isPublicShare } from '@nextcloud/sharing/public'
import logger from '../../utils/logger.ts'
import { getMaxChunksSize, supportsPublicChunking } from '../utils/config.ts'
import { getMtimeHeader } from '../utils/requests.ts'
import { getChunk, initChunkWorkspace, uploadData } from '../utils/upload.ts'
import { encodeUrl } from '../utils/url.ts'
import { Upload, UploadStatus } from './Upload.ts'

/**
 * A class representing a single file to be uploaded
 */
export class UploadFile extends Upload implements IUpload {
	#fileHandle: File | FileSystemFileEntry
	#file?: File

	public source: string
	public numberOfChunks: number = 1

	constructor(
		destination: string,
		fileHandle: File | FileSystemFileEntry,
		options: Partial<IUploadOptions> = {},
	) {
		super(options)

		// exposed state
		this.source = destination
		this.totalBytes = 'size' in fileHandle ? fileHandle.size : -1

		// private state
		this.#fileHandle = fileHandle
	}

	get isChunked(): boolean {
		const maxChunkSize = getMaxChunksSize('size' in this.#fileHandle ? this.#fileHandle.size : undefined)
		return !this.options.noChunking
			&& maxChunkSize > 0
			&& this.totalBytes > maxChunkSize
			&& (!isPublicShare() || supportsPublicChunking())
	}

	async start(queue: PQueue): Promise<void> {
		if (this.status !== UploadStatus.INITIALIZED) {
			throw new Error('Upload already started')
		}

		this.startTime = Date.now()
		this.status = UploadStatus.SCHEDULED
		try {
			this.#file = await getFile(this.#fileHandle)
			this.totalBytes = this.#file.size
			this.uploadedBytes = 0
			this.signal.throwIfAborted()

			if (this.isChunked) {
				this.numberOfChunks = Math.ceil(this.totalBytes / getMaxChunksSize(this.totalBytes))
				await this.#uploadChunked(queue)
			} else {
				await queue.add(() => this.#upload(), { signal: this.signal })
			}
			this.status = UploadStatus.FINISHED
		} catch (error) {
			throw this.recordFailure(error)
		} finally {
			this.dispatchTypedEvent('finished', new CustomEvent('finished', { detail: this }))
		}
	}

	/**
	 * Internal implementation of the upload process for non-chunked uploads.
	 */
	async #upload() {
		this.signal.throwIfAborted()
		this.status = UploadStatus.UPLOADING
		const chunk = await getChunk(this.#file!, 0, this.#file!.size)
		await this.#uploadChunk(chunk, encodeUrl(this.source))
		this.uploadedBytes = this.totalBytes
	}

	/**
	 * Internal implementation of the upload process for chunked uploads.
	 *
	 * @param queue - The job queue to throttle number of concurrent chunk uploads
	 */
	async #uploadChunked(queue: PQueue) {
		this.status = UploadStatus.UPLOADING
		// The `Destination` header must be a URI, so the source has to be encoded here
		const destination = encodeUrl(this.source)
		const temporaryUrl = await enqueueRequest(
			queue,
			this.signal,
			() => initChunkWorkspace(destination, this.options.retries, isPublicShare(), this.options.headers, this.signal),
		)
		let assembling = false
		try {
			await this.#putChunks(queue, temporaryUrl, destination)
			await enqueueRequest(queue, this.signal, async () => {
				assembling = true
				this.status = UploadStatus.ASSEMBLING
				await axios.request({
					method: 'MOVE',
					url: `${temporaryUrl}/.file`,
					headers: {
						...this.options.headers,
						...getMtimeHeader(this.#file!),
						'OC-Total-Length': this.totalBytes,
						Destination: destination,
					},
				})
			})
		} catch (error) {
			if (!assembling) {
				try {
					await axios.request({ method: 'DELETE', url: temporaryUrl, headers: this.options.headers })
				} catch (cleanupError) {
					logger.debug('Could not remove the temporary upload workspace', { error: cleanupError })
				}
			}
			throw error
		}
	}

	/**
	 * Stop dispatching this file's parts on the first terminal failure.
	 *
	 * @param queue - Shared request queue
	 * @param temporaryUrl - Workspace created for this file
	 * @param destination - Encoded final URL
	 */
	async #putChunks(queue: PQueue, temporaryUrl: string, destination: string) {
		const failure = new AbortController()
		const signal = AbortSignal.any([this.signal, failure.signal])
		const chunkSize = getMaxChunksSize(this.totalBytes)
		signal.throwIfAborted()
		const chunks = Array.from({ length: this.numberOfChunks }, (_, index) => enqueueRequest(queue, signal, async () => {
			try {
				const offset = index * chunkSize
				const length = Math.min(chunkSize, this.totalBytes - offset)
				const chunk = await getChunk(this.#file!, offset, length)
				signal.throwIfAborted()
				await this.#uploadChunk(chunk, join(temporaryUrl, String(index + 1)), destination, signal)
			} catch (error) {
				failure.abort(error)
				throw error
			}
		}))
		const results = await Promise.allSettled(chunks)
		signal.throwIfAborted()
		const failed = results.find((result) => result.status === 'rejected')
		if (failed) {
			throw failed.reason
		}
	}

	/**
	 * Internal helper to share logic for uploading a chunk of data for both chunked and non-chunked uploads.
	 *
	 * @param chunk - The chunk to upload
	 * @param url - The target URL
	 * @param destinationFile - Encoded final URL required by chunked DAV requests
	 * @param signal - Aborts the active transfer when cancelled or a sibling part failed
	 */
	async #uploadChunk(chunk: Blob, url: string, destinationFile?: string, signal = this.signal) {
		// Bytes of this chunk that are already accounted for in `this.uploadedBytes`.
		// This is tracked per chunk as other chunks might be uploaded in parallel.
		let accountedBytes = 0
		// Bytes of this chunk reported as sent by the current try
		let sentBytes = 0

		await uploadData(
			url,
			chunk,
			{
				signal,
				retries: this.options.retries,
				destinationFile,
				onUploadProgress: ({ bytes }) => {
					sentBytes += bytes
					// As this is only the sent bytes not the processed ones we only count 90%.
					// When the chunk is uploaded (server acknowledged the upload) the remaining 10% will be correctly set.
					// Rounding keeps `uploadedBytes` an integer so the accounting stays exact.
					const accounted = Math.min(Math.round(sentBytes * 0.9), chunk.size)
					this.uploadedBytes += accounted - accountedBytes
					accountedBytes = accounted
					this.dispatchTypedEvent('progress', new CustomEvent('progress', { detail: this }))
				},
				onUploadRetry: () => {
					// Only discard the progress of this chunk, any other chunk is not affected by this retry
					this.uploadedBytes -= accountedBytes
					accountedBytes = 0
					sentBytes = 0
				},
				headers: {
					...this.options.headers,
					...getMtimeHeader(this.#file!),
					'Content-Type': destinationFile ? 'application/octet-stream' : this.#file!.type,
					...(destinationFile && { 'OC-Total-Length': this.totalBytes }),
				},
			},
		)

		// The server acknowledged this chunk, so account the remaining 10% of it
		this.uploadedBytes += chunk.size - accountedBytes
		this.dispatchTypedEvent('progress', new CustomEvent('progress', { detail: this }))
	}
}

/**
 * Converts a FileSystemFileEntry to a File if needed and returns it.
 *
 * @param fileHandle - The file handle
 */
async function getFile(fileHandle: File | FileSystemFileEntry): Promise<File> {
	if (fileHandle instanceof File) {
		return fileHandle
	}

	return await new Promise((resolve, reject) => fileHandle.file(resolve, reject))
}

/**
 * Cancel queued requests immediately and wait for active network requests to settle.
 * Once the callback starts it handles cancellation through the upload signal itself.
 *
 * @param queue - Shared request queue
 * @param signal - Signal for the upload or its parts
 * @param request - HTTP request to start when a slot is available
 */
function enqueueRequest<T>(queue: PQueue, signal: AbortSignal, request: () => Promise<T>) {
	signal.throwIfAborted()
	const queued = new AbortController()
	const cancelQueued = () => queued.abort(signal.reason)
	const detach = () => signal.removeEventListener('abort', cancelQueued)
	signal.addEventListener('abort', cancelQueued, { once: true })
	return queue.add(() => {
		detach()
		signal.throwIfAborted()
		return request()
	}, { signal: queued.signal }).finally(detach)
}
