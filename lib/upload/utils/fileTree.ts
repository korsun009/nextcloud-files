/*!
 * SPDX-FileCopyrightText: 2024 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
/**
 * Helpers to generate a file tree when the File and Directory API is used (e.g. Drag and Drop or <input type="file" webkitdirectory>)
 */

import { basename } from '@nextcloud/paths'
import { isFileSystemDirectoryEntry, isFileSystemFileEntry } from './filesystem.ts'

/**
 * This is a helper class to allow building a file tree for uploading
 * It allows to create virtual directories
 */
export class Directory extends File {
	/** A partial directory still contains every entry returned before the reader failed. */
	readError?: Error
	readonly unreadableFiles: FileSystemFileEntry[] = []

	private _originalName: string
	private _path: string
	private _children: Map<string, File | this>

	constructor(path: string) {
		super([], basename(path), { type: 'httpd/unix-directory', lastModified: 0 })
		this._children = new Map()
		this._originalName = basename(path)
		this._path = path
	}

	get size(): number {
		return this.children.reduce((sum, file) => sum + file.size, 0)
	}

	get lastModified(): number {
		return this.children.reduce((latest, file) => Math.max(latest, file.lastModified), 0)
	}

	// We need this to keep track of renamed files
	get originalName(): string {
		return this._originalName
	}

	get children(): Array<File | Directory> {
		return Array.from(this._children.values())
	}

	get webkitRelativePath(): string {
		return this._path
	}

	getChild(name: string): File | Directory | null {
		return this._children.get(name) ?? null
	}

	/**
	 * Add multiple children at once
	 *
	 * @param files The files to add
	 * @param keepPartial Keep discovered siblings and retry unreadable file handles at transfer time
	 */
	async addChildren(files: Array<File | FileSystemEntry>, keepPartial = false): Promise<void> {
		for (const file of files) {
			await this.addChild(file, keepPartial)
		}
	}

	/**
	 * Add a child to the directory.
	 * If it is a nested child the parents will be created if not already exist.
	 *
	 * @param file The child to add
	 * @param keepPartial Keep entries found before a directory read error
	 */
	async addChild(file: File | FileSystemEntry, keepPartial = false) {
		const rootPath = this._path && `${this._path}/`
		if (isFileSystemFileEntry(file)) {
			const entry = file
			try {
				file = await new Promise<File>((resolve, reject) => entry.file(resolve, reject))
			} catch (error) {
				if (!keepPartial) {
					throw error
				}
				this.unreadableFiles.push(entry)
				return
			}
		} else if (isFileSystemDirectoryEntry(file)) {
			const child = new Directory(`${rootPath}${file.name}`)
			try {
				const reader = file.createReader()
				for (;;) {
					// Chromium can deliver one directory in several pages.
					const page = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
					if (page.length === 0) {
						break
					}
					await child.addChildren(page, keepPartial)
				}
			} catch (error) {
				if (!keepPartial) {
					throw error
				}
				child.readError = error instanceof Error ? error : new Error(String(error))
			}
			this._children.set(file.name, child)
			return
		}

		// Make Typescript calm - we ensured it is not a file system entry above.
		file = file as File

		const filePath = file.webkitRelativePath ?? file.name
		// Handle plain files
		if (!filePath.includes('/')) {
			// Direct child of the directory
			this._children.set(file.name, file)
		} else {
			// Check if file is a child
			if (!filePath.startsWith(rootPath)) {
				throw new Error(`File ${filePath} is not a child of ${this._path}`)
			}

			// If file is a child check if we need to nest it
			const relPath = filePath.slice(rootPath.length)
			const name = basename(relPath)

			if (name === relPath) {
				// It is a direct child so we can add it
				this._children.set(name, file)
			} else {
				// It is not a direct child so we need to create intermediate nodes
				const base = relPath.slice(0, relPath.indexOf('/'))
				if (this._children.has(base)) {
					// It is a grandchild so we can add it directly
					await (this._children.get(base) as Directory).addChild(file, keepPartial)
				} else {
					// We do not know any parent of that child
					// so we need to add a new child on the current level
					const child = new Directory(`${rootPath}${base}`)
					await child.addChild(file, keepPartial)
					this._children.set(base, child)
				}
			}
		}
	}
}

/**
 * Interface of the internal Directory class
 */
export type IDirectory = Pick<Directory, keyof Directory>
