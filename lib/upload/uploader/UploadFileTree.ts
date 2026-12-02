/*!
 * SPDX-FileCopyrightText: 2022 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type PQueue from 'p-queue'
import type { IUpload, IUploadOptions } from './Upload.ts'

import axios, { isAxiosError } from '@nextcloud/axios'
import { basename } from '@nextcloud/paths'
import { UploadCancelledError } from '../errors/UploadCancelledError.ts'
import { Directory as FileTree } from '../utils/fileTree.ts'
import { getMtimeHeader } from '../utils/requests.ts'
import { concatUrl, encodeUrl } from '../utils/url.ts'
import { Upload, UploadStatus } from './Upload.ts'
import { UploadFile } from './UploadFile.ts'

/**
 * Callback type for conflict resolution when uploading a folder tree.
 *
 * The callback receives the nodes in the current folder and the current path to upload to,
 * it should return a mapping of nodes that should be uploaded (e.g. after resolving conflicts by renaming or selecting which files to upload).
 * In case the upload should be cancelled, it should return `false`.
 * The returned mapping allowes to resolve conflicts by renaming files or folders before upload,
 * the key is the original name of the node and the value is the name to upload it as.
 *
 * @param nodes - The nodes to upload (list of filenames)
 * @param currentPath - The current path to upload to
 * @return A promise that resolves to a map of nodes that should be uploaded or false if the upload should be cancelled
 */
export type ConflictsCallback = (nodes: string[], currentPath: string) => Promise<false | Record<string, string>>

interface IUploadFileTreeOptions {
	/** The callback to handle conflicts */
	callback?: ConflictsCallback
}

/**
 * A class representing a single file to be uploaded
 */
export class UploadFileTree extends Upload<IUploadFileTreeOptions> implements IUpload {
	/** The current file tree to upload */
	#directory: FileTree
	/** Children uploads of this parent folder upload */
	#children: (Upload & IUpload)[] = []

	/** Whether we need to check for conflicts or not (newly created parent folders = no conflict resolution needed) */
	protected needConflictResolution = true

	public source: string

	constructor(
		destination: string,
		directory: FileTree,
		options: Partial<IUploadOptions & IUploadFileTreeOptions> = {},
	) {
		super(options)

		// exposed state
		this.source = destination
		this.#directory = directory

		this.signal.addEventListener('abort', () => {
			for (const child of this.#children) {
				child.cancel(this.blocked ? this.error : undefined)
			}
		})
	}

	get isDirectory(): boolean {
		return true
	}

	get children(): IUpload[] {
		return [...this.#children]
	}

	/**
	 * Move this upload - and all already initialized descendants - to a new destination.
	 *
	 * The whole tree is initialized upfront, so renaming a directory while resolving
	 * conflicts also needs to re-base all of its children.
	 *
	 * @param source - The new destination of this upload
	 */
	public rebase(source: string): void {
		for (const child of this.#children) {
			// read the name before the parent source is updated
			child.rebase(concatUrl(source, basename(child.source)))
		}
		super.rebase(source)
	}

	/**
	 * Set up all child uploads for this upload tree.
	 */
	initialize(): (Upload & IUpload)[] {
		const grandchildren: (Upload & IUpload)[] = []
		for (const child of [...this.#directory.children, ...this.#directory.unreadableFiles]) {
			if (child instanceof FileTree) {
				const upload = new UploadFileTree(
					concatUrl(this.source, child.originalName),
					child,
					this.options,
				)
				this.#children.push(upload)
				grandchildren.push(...upload.initialize())
			} else {
				const upload = new UploadFile(
					concatUrl(this.source, child.name),
					child,
					this.options,
				)
				this.#children.push(upload)
			}
		}
		return [...this.#children, ...grandchildren]
	}

	async start(queue: PQueue): Promise<void> {
		if (this.status !== UploadStatus.INITIALIZED) {
			throw new Error('Upload already started')
		}
		this.status = UploadStatus.SCHEDULED
		this.startTime = Date.now()
		this.uploadedBytes = 0

		this.status = UploadStatus.UPLOADING
		try {
			if (this.#directory.readError && this.#children.length === 0) {
				throw this.#directory.readError
			}
			await this.#createDirectory(queue)
			this.signal.throwIfAborted()

			if (this.needConflictResolution && this.options.callback) {
				const nodes = await this.options.callback(
					this.#children.map((child) => basename(child.source)),
					this.source,
				)
				if (nodes === false) {
					this.cancel()
					return
				}

				for (const childUpload of this.#children) {
					const originalName = basename(childUpload.source)
					const newName = Object.hasOwn(nodes, originalName) ? nodes[originalName] : undefined
					if (newName === undefined) {
						childUpload.cancel()
					} else if (newName !== originalName) {
						// for directories this also re-bases all of their children
						childUpload.rebase(concatUrl(this.source, newName))
					}
				}
			}

			const uploads: Promise<void>[] = []
			for (const upload of this.#children) {
				if (upload.signal.aborted) {
					continue
				}

				// for folder tree uploads store the conflict resolution state to prevent useless requests
				if (upload instanceof UploadFileTree) {
					upload.needConflictResolution = this.needConflictResolution
				}

				uploads.push(upload.start(queue))
			}
			const results = await Promise.allSettled(uploads)
			const failed = results.find((result) => result.status === 'rejected')
			if (failed) {
				throw failed.reason
			}
			this.signal.throwIfAborted()
			if (this.#directory.readError) {
				throw this.#directory.readError
			}
			this.status = UploadStatus.FINISHED
		} catch (cause) {
			const error = this.recordFailure(cause)
			for (const child of this.#children) {
				if (child.status === UploadStatus.INITIALIZED) {
					child.cancel(error instanceof UploadCancelledError ? undefined : error)
				}
			}
			throw error
		} finally {
			this.dispatchTypedEvent('finished', new CustomEvent('finished', { detail: this }))
		}
	}

	/**
	 * Helper to create the directory for this tree.
	 *
	 * @param queue - The job queue
	 */
	async #createDirectory(queue: PQueue): Promise<void> {
		await queue.add(async () => {
			try {
				await axios.head(encodeUrl(this.source), {
					signal: this.signal,
					headers: {
						...this.options.headers,
					},
				})
				if (!await this.#isCollection()) {
					throw new Error('The upload destination is not a directory')
				}
				return
			} catch (error) {
				if (!isAxiosError(error) || error.response?.status !== 404) {
					throw error
				}
			}

			// directory does not exist, we need to create it
			try {
				await axios.request({
					method: 'MKCOL',
					url: encodeUrl(this.source),
					headers: {
						...this.options.headers,
						...getMtimeHeader(this.#directory),
					},
					signal: this.signal,
				})
				// MKCOL worked so this is a new directory, no conflict resolution needed
				this.needConflictResolution = false
			} catch (error) {
				// Another request can create the directory after our HEAD. A 405 alone
				// also occurs when a regular file occupies the target.
				if (isAxiosError(error) && error.response?.status === 405 && await this.#isCollection()) {
					this.needConflictResolution = true
					return
				}
				throw error
			}
		}, { signal: this.signal })
	}

	async #isCollection(): Promise<boolean> {
		const response = await axios.request<string>({
			method: 'PROPFIND',
			url: encodeUrl(this.source),
			signal: this.signal,
			headers: { ...this.options.headers, Depth: '0', 'Content-Type': 'application/xml' },
			data: '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
		})
		if (response.status !== 207 || typeof response.data !== 'string') {
			return false
		}
		const document = new DOMParser().parseFromString(response.data, 'application/xml')
		const items = document.getElementsByTagNameNS('DAV:', 'response')
		return items.length === 1 && Array.from(items[0].getElementsByTagNameNS('DAV:', 'propstat')).some((properties) => {
			const status = properties.getElementsByTagNameNS('DAV:', 'status')[0]?.textContent
			const type = properties.getElementsByTagNameNS('DAV:', 'resourcetype')[0]
			return /\s2\d\d(?:\s|$)/.test(status ?? '') && !!type?.getElementsByTagNameNS('DAV:', 'collection').length
		})
	}
}
