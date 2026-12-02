/*!
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AxiosProgressEvent, AxiosResponse } from 'axios'
import type { ConflictsCallback } from './UploadFileTree.ts'

import axios from '@nextcloud/axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Folder } from '../../node/folder.ts'
import { UploadStatus } from './Upload.ts'
import { Uploader, UploaderStatus } from './Uploader.ts'
import { fileWithPath, mockRequests, requestedUrls } from '~/__tests__/helpers.ts'

// The uploader needs the current user to set up its default destination.
// `getCurrentUser()` caches its result, so this can not be toggled through the page state.
const authMock = vi.hoisted(() => ({
	getCurrentUser: vi.fn<() => ({ uid: string }) | null>(() => ({ uid: 'tester' })),
}))
vi.mock('@nextcloud/auth', async (original) => ({ ...await original(), ...authMock }))

/** The destination of the uploader used in the tests */
const root = 'https://localhost/remote.php/dav/files/tester'

beforeEach(() => {
	vi.restoreAllMocks()
	authMock.getCurrentUser.mockReturnValue({ uid: 'tester' })
	mockRequests()
})

describe('Uploader', () => {
	it('publishes the known outcomes after a later directory page or a file handle becomes unreadable', async () => {
		const failure = new DOMException('device disconnected', 'NotReadableError')
		const bad = {
			isDirectory: false,
			isFile: true,
			name: 'bad.txt',
			fullPath: '/incoming/bad.txt',
			file: vi.fn((_accept: FileCallback, reject: ErrorCallback) => reject(failure)),
		}
		const readEntries = vi.fn()
			.mockImplementationOnce((resolve) => resolve([new File(['ok'], 'known.txt'), bad]))
			.mockImplementationOnce((_resolve, reject) => reject(failure))
		const folder = {
			isDirectory: true,
			isFile: false,
			name: 'incoming',
			fullPath: '/incoming',
			createReader: () => ({ readEntries }),
		} as unknown as FileSystemDirectoryEntry
		const uploader = createUploader()
		const states = new Map<string, number>()
		uploader.addEventListener('uploadFinished', ({ detail }) => states.set(detail.source, detail.status))
		await expect(uploader.batchUpload('/dest', [folder, new File(['ok'], 'sibling.txt')])).rejects.toThrow()
		expect(requestedUrls('PUT').sort()).toEqual([root + '/dest/incoming/known.txt', root + '/dest/sibling.txt'])
		expect(states.get(root + '/dest/incoming/known.txt')).toBe(UploadStatus.FINISHED)
		expect(states.get(root + '/dest/incoming/bad.txt')).toBe(UploadStatus.FAILED)
		expect(states.get(root + '/dest/incoming')).toBe(UploadStatus.FAILED)
		expect(bad.file).toHaveBeenCalledTimes(2)
		expect(readEntries).toHaveBeenCalledTimes(2)
	})

	it('constructs with default destination and exposes status/destination', () => {
		const uploader = new Uploader()
		expect(uploader.status).toBe(UploaderStatus.IDLE)
		expect(uploader.destination).toBeInstanceOf(Folder)
		expect(uploader.destination.owner).toBe('tester')
	})

	it('throws when no user and not public', () => {
		authMock.getCurrentUser.mockReturnValue(null)
		expect(() => new Uploader(false)).toThrow()
	})

	it('allows public mode with anonymous owner', () => {
		authMock.getCurrentUser.mockReturnValue(null)
		const uploader = new Uploader(true)
		expect(uploader.destination.owner).toBe('anonymous')
	})

	it('manages custom headers and exposes a cloned map', () => {
		const uploader = new Uploader()
		uploader.setCustomHeader('X-Test', '1')
		const headers = uploader.customHeaders
		expect(headers.get('X-Test')).toBe('1')
		uploader.deleteCustomerHeader('X-Test')
		expect(uploader.customHeaders.get('X-Test')).toBeUndefined()
	})

	it('can pause, start and reset', async () => {
		const uploader = new Uploader()
		const paused = new Promise<void>((res) => uploader.addEventListener('paused', () => res()))
		const resumed = new Promise<void>((res) => uploader.addEventListener('resumed', () => res()))

		await uploader.pause()
		expect(uploader.status).toBe(UploaderStatus.PAUSED)
		await paused

		uploader.start()
		// The status is derived from the job queue: with no queued/running jobs
		// a started (not paused) uploader is IDLE, not UPLOADING.
		expect(uploader.status).toBe(UploaderStatus.IDLE)
		await resumed

		// reset should clear queue and set IDLE
		uploader.reset()
		expect(uploader.status).toBe(UploaderStatus.IDLE)
		expect(uploader.queue).toEqual([])
	})

	it('returns to IDLE when reset while paused', async () => {
		const uploader = new Uploader()

		await uploader.pause()
		expect(uploader.status).toBe(UploaderStatus.PAUSED)

		// resetting must un-pause so the uploader is usable again afterwards
		uploader.reset()
		expect(uploader.status).toBe(UploaderStatus.IDLE)
	})

	describe('status', () => {
		it('is UPLOADING while an upload is running', async () => {
			// the upload request only finishes when the test resolves it
			const { promise, resolve } = Promise.withResolvers<AxiosResponse>()
			vi.mocked(axios.request).mockReturnValueOnce(promise)

			const uploader = createUploader()
			const finished = whenFinished(uploader)
			const transfer = uploader.upload('/hello.txt', new File(['hello'], 'hello.txt'))
			await vi.waitFor(() => expect(axios.request).toHaveBeenCalledOnce())
			expect(uploader.status).toBe(UploaderStatus.UPLOADING)

			resolve({} as AxiosResponse)
			await Promise.all([transfer, finished])
			expect(uploader.status).toBe(UploaderStatus.IDLE)
		})

		it('is PAUSED even if already started uploads are still running', async () => {
			const { promise, resolve } = Promise.withResolvers<AxiosResponse>()
			vi.mocked(axios.request).mockReturnValueOnce(promise)

			const uploader = createUploader()
			const finished = whenFinished(uploader)
			const transfer = uploader.upload('/hello.txt', new File(['hello'], 'hello.txt'))
			await vi.waitFor(() => expect(axios.request).toHaveBeenCalledOnce())
			// pausing waits for the running upload, so it can not be awaited here
			const paused = uploader.pause()
			expect(uploader.status).toBe(UploaderStatus.PAUSED)

			resolve({} as AxiosResponse)
			await paused
			await Promise.all([transfer, finished])
		})
	})

	it.each(['explicit', 'automatic'])('handles an %s reset while the browser is enumerating a dropped directory', async (kind) => {
		const entered = Promise.withResolvers<void>()
		const listing = Promise.withResolvers<FileSystemEntry[]>()
		const directory = {
			isDirectory: true,
			isFile: false,
			fullPath: '/incoming',
			name: 'incoming',
			createReader: () => ({
				readEntries: (accept: FileSystemEntriesCallback) => {
					entered.resolve()
					void listing.promise.then(accept)
				},
			}),
		} as FileSystemDirectoryEntry
		const uploader = createUploader()
		const scan = uploader.batchUpload('/dir', [directory])
		await entered.promise
		if (kind === 'explicit') {
			uploader.reset()
			listing.resolve([])
			await expect(scan).rejects.toThrow('cancelled')
			expect(axios.request).not.toHaveBeenCalled()
		} else {
			const completed = whenFinished(uploader)
			await uploader.upload('/old.txt', new File(['old'], 'old.txt'))
			await completed
			listing.resolve([])
			const uploads = await scan
			expect(uploads.every((upload) => upload.status === UploadStatus.FINISHED)).toBe(true)
			expect(requestedUrls('MKCOL')).toContain(root + '/dir/incoming')
		}
	})

	it('keeps new work queued by a finished listener', async () => {
		const uploader = createUploader()
		const nextTransfer = Promise.withResolvers<void>()
		uploader.addEventListener('finished', () => {
			void uploader.upload('/next.txt', new File(['next'], 'next.txt')).then(() => nextTransfer.resolve(), nextTransfer.reject)
		}, { once: true })
		await uploader.upload('/first.txt', new File(['first'], 'first.txt'))
		await nextTransfer.promise
		expect(requestedUrls('PUT')).toEqual([root + '/first.txt', root + '/next.txt'])
	})

	it('uploads a file and emits progress and finished events', async () => {
		const uploader = createUploader()
		const started = vi.fn()
		const progress = vi.fn()
		const finished = vi.fn()
		uploader.addEventListener('uploadStarted', started)
		uploader.addEventListener('uploadProgress', progress)
		uploader.addEventListener('uploadFinished', finished)

		const allFinished = whenFinished(uploader)
		const upload = await uploader.upload('/hello.txt', new File(['hello'], 'hello.txt'))
		await allFinished

		expect(upload.status).toBe(UploadStatus.FINISHED)
		expect(started).toHaveBeenCalledOnce()
		expect(progress).toHaveBeenCalled()
		expect(finished).toHaveBeenCalledOnce()
		expect(axios.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT', url: `${root}/hello.txt` }))
	})

	it('uploads the files of a batch upload and creates their directories', async () => {
		const uploader = createUploader()
		const finished = whenFinished(uploader)
		const uploads = await uploader.batchUpload('/dir', [
			new File(['a'], 'a.txt'),
			fileWithPath('b', 'sub/b.txt'),
		])
		await finished

		// the child uploads followed by the upload of the batch itself
		expect(uploads.map((upload) => upload.source)).toEqual([
			`${root}/dir/a.txt`,
			`${root}/dir/sub`,
			`${root}/dir/sub/b.txt`,
			`${root}/dir`,
		])
		expect(uploads.every((upload) => upload.status === UploadStatus.FINISHED)).toBe(true)
		expect(axios.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'MKCOL', url: `${root}/dir` }))
		expect(axios.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'MKCOL', url: `${root}/dir/sub` }))
		expect(axios.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT', url: `${root}/dir/a.txt` }))
		expect(axios.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT', url: `${root}/dir/sub/b.txt` }))
	})

	describe('abort signal', () => {
		it.each(['file', 'batch'])('cancels a queued %s upload when the signal is aborted', async (kind) => {
			const controller = new AbortController()
			const uploader = createUploader()
			await uploader.pause()
			const file = new File(['a'], 'hello.txt')
			const options = { signal: controller.signal }
			const pending = kind === 'file' ? uploader.upload('/hello.txt', file, options) : uploader.batchUpload('/dir', [file], options)
			await vi.waitFor(() => expect(uploader.queue.length).toBeGreaterThan(0))
			const uploads = [...uploader.queue]
			controller.abort()
			await expect(pending).rejects.toThrow()
			expect(uploads.every((upload) => upload.status === UploadStatus.CANCELLED)).toBe(true)
			expect(axios.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT' }))
		})

		it('cancels a single upload when the signal is already aborted', async () => {
			const controller = new AbortController()
			controller.abort()

			const upload = await createUploader().upload('/hello.txt', new File(['a'], 'hello.txt'), { signal: controller.signal })
			expect(upload.signal.aborted).toBe(true)
			expect(upload.status).toBe(UploadStatus.CANCELLED)
		})

		it('cancels a batch upload when the signal is already aborted', async () => {
			const controller = new AbortController()
			controller.abort()

			const uploads = await createUploader().batchUpload('/dir', [new File(['a'], 'a.txt')], { signal: controller.signal })
			expect(uploads.at(-1)!.signal.aborted).toBe(true)
			expect(uploads.at(-1)!.status).toBe(UploadStatus.CANCELLED)
		})
	})

	describe('upload target resolution', () => {
		const otherRoot = `${root}/subfolder`

		it('uploads relative to the uploader destination by default', async () => {
			const upload = await createUploader().upload('/hello.txt', new File(['a'], 'hello.txt'))
			expect(upload.source).toBe(`${root}/hello.txt`)
		})

		it('honours the root override for a single upload', async () => {
			const uploader = createUploader()
			const upload = await uploader.upload('/hello.txt', new File(['a'], 'hello.txt'), { root: otherRoot })
			expect(upload.source).toBe(`${otherRoot}/hello.txt`)
			// the override must not leak into the uploader state
			expect(uploader.destination.source).toBe(root)
		})

		it('honours the root override for a batch upload', async () => {
			const uploader = createUploader()
			const uploads = await uploader.batchUpload('/dir', [new File(['a'], 'a.txt')], { root: otherRoot })
			expect(uploads.map((upload) => upload.source)).toEqual([`${otherRoot}/dir/a.txt`, `${otherRoot}/dir`])
			expect(uploader.destination.source).toBe(root)
		})

		it('normalizes slashes between the root override and the destination', async () => {
			const upload = await createUploader().upload('hello.txt', new File(['a'], 'hello.txt'), { root: `${otherRoot}/` })
			expect(upload.source).toBe(`${otherRoot}/hello.txt`)
		})

		it('makes the batch upload conflicts callback relative to the overridden root', async () => {
			// the directories already exist, so conflicts need to be resolved
			vi.mocked(axios.head).mockResolvedValue({})
			const callback = vi.fn<ConflictsCallback>(async (nodes) => Object.fromEntries(nodes.map((node) => [node, node])))

			await createUploader().batchUpload('/dir', [fileWithPath('a', 'sub/file.txt')], { root: otherRoot, callback })
			expect(callback).toHaveBeenCalledWith(['sub'], '')
			expect(callback).toHaveBeenCalledWith(['file.txt'], 'sub')
		})
	})

	describe('batchUpload conflicts callback', () => {
		beforeEach(() => {
			// all directories already exist, so conflicts need to be resolved on every level
			vi.mocked(axios.head).mockResolvedValue({})
		})

		it('uploads everything without resolving conflicts if no callback was given', async () => {
			const uploader = createUploader()
			const finished = whenFinished(uploader)
			const uploads = await uploader.batchUpload('/dir', [new File(['a'], 'a.txt')])
			await finished

			expect(uploads.map((upload) => upload.status)).toEqual([UploadStatus.FINISHED, UploadStatus.FINISHED])
		})

		it('calls the callback with the path relative to the upload destination', async () => {
			const callback = vi.fn<ConflictsCallback>(async (nodes) => Object.fromEntries(nodes.map((node) => [node, node])))

			await createUploader().batchUpload('/dir', [
				new File(['a'], 'a.txt'),
				fileWithPath('b', 'sub/b.txt'),
				fileWithPath('c', 'sub/deep/c.txt'),
			], { callback })

			// the root of the batch upload maps to an empty relative path
			expect(callback).toHaveBeenCalledWith(['a.txt', 'sub'], '')
			// nested folder: the absolute upload prefix is stripped, no leading slash
			expect(callback).toHaveBeenCalledWith(['b.txt', 'deep'], 'sub')
			// deeper nesting keeps the inner separators
			expect(callback).toHaveBeenCalledWith(['c.txt'], 'sub/deep')
		})

		it('renames the uploads as resolved by the callback', async () => {
			const callback = vi.fn<ConflictsCallback>(async () => ({ 'a.txt': 'b.txt' }))

			const uploads = await createUploader().batchUpload('/dir', [new File(['a'], 'a.txt')], { callback })
			expect(uploads[0].source).toBe(`${root}/dir/b.txt`)
		})

		it('cancels the upload if the callback returns false', async () => {
			const callback = vi.fn<ConflictsCallback>(async () => false)

			const uploads = await createUploader().batchUpload('/dir', [new File(['a'], 'a.txt')], { callback })
			expect(uploads.map((upload) => upload.status)).toEqual([UploadStatus.CANCELLED, UploadStatus.CANCELLED])
			expect(axios.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT' }))
		})
	})

	describe('statistics', () => {
		const defaults = {
			eta: Infinity,
			progress: 0,
			speed: -1,
			speedReadable: '',
		}

		it('exposes default statistics before any upload', () => {
			expect(createUploader().statistics).toEqual(defaults)
		})

		it('reflects the upload progress in the statistics', async () => {
			// the request reports half of the file as sent before it finishes
			vi.mocked(axios.request).mockImplementationOnce(async (config) => {
				config.onUploadProgress!({ bytes: (config.data as Blob).size / 2 } as AxiosProgressEvent)
				return {} as AxiosResponse
			})

			const uploader = createUploader()
			const observedProgress: number[] = []
			uploader.addEventListener('uploadProgress', () => {
				observedProgress.push(uploader.statistics.progress)
			})

			const finished = whenFinished(uploader)
			await uploader.upload('/hello.txt', new File(['x'.repeat(100)], 'hello.txt'))
			await finished

			// the progress is reported while uploading, not only once the upload is finished
			expect(observedProgress.some((progress) => progress > 0 && progress < 100)).toBe(true)
			expect(observedProgress.at(-1)).toBe(100)
		})

		it('resets the statistics once all uploads are finished', async () => {
			const uploader = createUploader()
			const finished = whenFinished(uploader)
			await uploader.upload('/hello.txt', new File(['hello'], 'hello.txt'))
			await finished

			expect(uploader.statistics).toEqual(defaults)
		})

		it('does not track the progress of running uploads while paused', async () => {
			// the first upload keeps running until the test finishes it
			const { promise, resolve } = Promise.withResolvers<AxiosResponse>()
			vi.mocked(axios.request).mockReturnValueOnce(promise)

			const uploader = createUploader()
			const finished = whenFinished(uploader)
			const first = uploader.upload('/a.txt', new File(['x'.repeat(100)], 'a.txt'))
			await vi.waitFor(() => expect(axios.request).toHaveBeenCalledOnce())
			// pausing waits for the running upload, so it can not be awaited here
			const paused = uploader.pause()
			// queuing another upload while paused must not resume the statistics
			const second = uploader.upload('/b.txt', new File(['x'.repeat(100)], 'b.txt'))

			const { onUploadProgress } = vi.mocked(axios.request).mock.calls[0][0]
			onUploadProgress!({ bytes: 50 } as AxiosProgressEvent)
			expect(uploader.statistics.progress).toBe(0)

			resolve({} as AxiosResponse)
			await paused
			uploader.start()
			await Promise.all([first, second, finished])
		})
	})
})

/**
 * Create an uploader with a fixed destination folder.
 */
function createUploader(): Uploader {
	return new Uploader(false, new Folder({ owner: 'tester', root: '/files/tester', source: root }))
}

/**
 * Get a promise that resolves once the uploader finished all of its uploads.
 * It needs to be created before the upload is started, as small uploads finish immediately.
 *
 * @param uploader - The uploader to wait for
 */
function whenFinished(uploader: Uploader): Promise<void> {
	return new Promise((resolve) => uploader.addEventListener('finished', () => resolve(), { once: true }))
}
