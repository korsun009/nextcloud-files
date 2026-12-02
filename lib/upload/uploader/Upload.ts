/*!
 * SPDX-FileCopyrightText: 2022 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type PQueue from 'p-queue'

import { TypedEventTarget } from 'typescript-event-target'
import { UploadCancelledError } from '../errors/UploadCancelledError.ts'
import { UploadFailedError } from '../errors/UploadFailedError.ts'
import { isRequestAborted } from '../utils/requests.ts'

export const UploadStatus = Object.freeze({
	/** The upload was initialized */
	INITIALIZED: 0,
	/** The upload was scheduled but is not yet uploading */
	SCHEDULED: 1,
	/** The upload itself is running */
	UPLOADING: 2,
	/** Chunks are being assembled */
	ASSEMBLING: 3,
	/** The upload finished successfully */
	FINISHED: 4,
	/** The upload was cancelled by the user */
	CANCELLED: 5,
	/** The upload failed */
	FAILED: 6,
})

export type TUploadStatus = typeof UploadStatus[keyof typeof UploadStatus]

interface UploadEvents {
	finished: CustomEvent<IUpload>
	progress: CustomEvent<IUpload>
}

export interface IUpload extends TypedEventTarget<UploadEvents> {
	/**
	 * The source of the upload
	 */
	readonly source: string
	/**
	 * Whether the upload is chunked or not
	 */
	readonly isChunked: boolean
	/** Whether the upload represents a directory. */
	readonly isDirectory?: boolean
	/** The cause of a terminal error, if available. */
	readonly error?: Error
	/** Whether a parent folder prevented this item from starting. */
	readonly blocked?: boolean
	/**
	 * The total size of the upload in bytes
	 */
	readonly totalBytes: number
	/**
	 * Timestamp of when the upload started.
	 * Will return `undefined` if the upload has not started yet.
	 */
	readonly startTime?: number
	/**
	 * The number of bytes that have been uploaded so far
	 */
	readonly uploadedBytes: number
	/**
	 * The current status of the upload
	 */
	readonly status: TUploadStatus
	/**
	 * The internal abort signal
	 */
	readonly signal: AbortSignal

	/**
	 * The children of this upload.
	 * - For a file upload, this will be an empty array.
	 * - For a folder upload, this will be the uploads of the children files and folders.
	 */
	readonly children: IUpload[]

	/**
	 * Cancels the upload
	 */
	cancel(): void
}

export interface IUploadOptions {
	headers: Record<string, string>
	noChunking: boolean
	retries: number
}

export abstract class Upload<CustomOpts = object> extends TypedEventTarget<UploadEvents> implements IUpload {
	#abortController = new AbortController()
	public status: TUploadStatus = UploadStatus.INITIALIZED
	public startTime?: number
	public totalBytes = 0
	public uploadedBytes = -1
	public error?: Error
	public blocked = false

	public get isDirectory(): boolean {
		return false
	}

	public get isChunked(): boolean {
		return false
	}

	protected readonly options: IUploadOptions & CustomOpts

	protected constructor(options: Partial<IUploadOptions> & CustomOpts) {
		super()
		this.options = {
			headers: {},
			noChunking: false,
			retries: 5,
			...options,
		}
	}

	/**
	 * The destination of this upload.
	 * This is *not* URL encoded, it is encoded when the upload requests are made.
	 */
	public abstract source: string

	get signal(): AbortSignal {
		return this.#abortController.signal
	}

	/**
	 * Move this upload to a new destination.
	 *
	 * This is needed when a parent folder is renamed while resolving conflicts,
	 * as the child uploads are already initialized with the previous destination.
	 *
	 * @param source - The new destination of this upload
	 */
	public rebase(source: string): void {
		this.source = source
	}

	/**
	 * Cancels the upload.
	 *
	 * @param blockedBy - The error from a parent directory that prevented this upload from starting.
	 */
	public cancel(blockedBy?: Error): void {
		if (this.status >= UploadStatus.ASSEMBLING) {
			return
		}
		const waiting = this.status === UploadStatus.INITIALIZED
		this.blocked = blockedBy !== undefined
		this.error = blockedBy ?? new UploadCancelledError()
		this.status = UploadStatus.CANCELLED
		this.#abortController.abort()
		if (waiting) {
			this.dispatchTypedEvent('finished', new CustomEvent('finished', { detail: this }))
		}
	}

	protected recordFailure(cause: unknown): Error {
		const cancelled = this.signal.aborted || isRequestAborted(cause) || cause instanceof UploadCancelledError
		this.status = cancelled ? UploadStatus.CANCELLED : UploadStatus.FAILED
		this.error = cause instanceof UploadCancelledError || cause instanceof UploadFailedError
			? cause
			: cancelled ? new UploadCancelledError(cause) : new UploadFailedError(cause)
		return this.error
	}

	/**
	 * Get the children of this upload.
	 * For a file upload, this will be an empty array, for a folder upload, this will be the uploads of the children files and folders.
	 */
	public get children(): IUpload[] {
		return []
	}

	/**
	 * Start the upload
	 *
	 * @param queue - The job queue. It is used to limit the number of concurrent upload jobs.
	 */
	public abstract start(queue: PQueue): Promise<void>
}
