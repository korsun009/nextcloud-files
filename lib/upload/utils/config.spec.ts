/*!
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { getMaxChunksSize } from './config.ts'

describe('chunk size', () => {
	afterEach(() => vi.unstubAllGlobals())

	test.each([undefined, 'invalid'])('fits a large file within 10000 parts when max_chunk_size is %s', (value) => {
		vi.stubGlobal('OC', { appConfig: { files: { max_chunk_size: value } } })
		const fileSize = 10001 * 10 * 1024 * 1024
		const chunkSize = getMaxChunksSize(fileSize)
		const parts = Math.ceil(fileSize / chunkSize)
		expect(parts).toBeLessThanOrEqual(10000)
		expect(chunkSize).toBe(Math.ceil(fileSize / 10000))
	})
})
