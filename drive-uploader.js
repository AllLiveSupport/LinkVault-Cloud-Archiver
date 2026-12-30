// Google Drive OAuth 2.0 & Resumable Streaming Uploader (Chrome & Firefox MV3)

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

const driveFolderCache = new Map();
const activeDriveAbortControllers = new Map();

function getDriveRedirectUrl() {
	if (typeof chrome !== 'undefined' && chrome.identity && chrome.identity.getRedirectURL) {
		return chrome.identity.getRedirectURL();
	}
	return '';
}

function escapeDriveQueryValue(str) {
	return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function getStoredDriveAuth() {
	if (typeof chrome === 'undefined' || !chrome.storage) return null;
	try {
		const res = await chrome.storage.local.get(DRIVE_AUTH_STORAGE_KEY);
		return res ? res[DRIVE_AUTH_STORAGE_KEY] || null : null;
	} catch (e) {
		return null;
	}
}

async function setStoredDriveAuth(authObj) {
	if (typeof chrome === 'undefined' || !chrome.storage) return;
	if (!authObj) {
		await chrome.storage.local.remove(DRIVE_AUTH_STORAGE_KEY);
	} else {
		await chrome.storage.local.set({ [DRIVE_AUTH_STORAGE_KEY]: authObj });
	}
}

function parseOAuthFragment(redirectUrl) {
	if (!redirectUrl) return null;
	const hashIdx = redirectUrl.indexOf('#');
	if (hashIdx === -1) return null;
	const params = new URLSearchParams(redirectUrl.slice(hashIdx + 1));
	const accessToken = params.get('access_token');
	const expiresIn = parseInt(params.get('expires_in') || '3500', 10);
	const error = params.get('error');
	if (error) throw new Error(`Google OAuth error: ${error}`);
	if (!accessToken) return null;
	return {
		accessToken,
		expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000
	};
}

async function fetchDriveUserInfo(accessToken) {
	const resp = await fetch(`${DRIVE_API_BASE}/about?fields=user(displayName,emailAddress)`, {
		headers: { Authorization: `Bearer ${accessToken}` }
	});
	if (!resp.ok) return null;
	const data = await resp.json();
	return data && data.user ? data.user : null;
}

async function launchGoogleOAuth(clientId, interactive = true) {
	if (!clientId || !clientId.trim()) {
		throw new Error('Google OAuth Client ID is required in Settings.');
	}
	if (typeof chrome === 'undefined' || !chrome.identity || !chrome.identity.launchWebAuthFlow) {
		throw new Error('Browser identity API is not available.');
	}

	const redirectUri = getDriveRedirectUrl();
	const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
	authUrl.searchParams.set('client_id', clientId.trim());
	authUrl.searchParams.set('response_type', 'token');
	authUrl.searchParams.set('redirect_uri', redirectUri);
	authUrl.searchParams.set('scope', DRIVE_SCOPE);
	authUrl.searchParams.set('include_granted_scopes', 'true');
	if (interactive) {
		authUrl.searchParams.set('prompt', 'select_account');
	}

	const responseUrl = await new Promise((resolve, reject) => {
		chrome.identity.launchWebAuthFlow({
			url: authUrl.toString(),
			interactive
		}, (callbackUrl) => {
			if (chrome.runtime.lastError) {
				reject(new Error(chrome.runtime.lastError.message));
			} else {
				resolve(callbackUrl);
			}
		});
	});

	const tokenData = parseOAuthFragment(responseUrl);
	if (!tokenData || !tokenData.accessToken) {
		throw new Error('Failed to receive Google access token.');
	}

	const user = await fetchDriveUserInfo(tokenData.accessToken).catch(() => null);
	const authRecord = {
		accessToken: tokenData.accessToken,
		expiresAt: tokenData.expiresAt,
		email: user ? user.emailAddress : '',
		displayName: user ? user.displayName : '',
		clientId: clientId.trim()
	};
	await setStoredDriveAuth(authRecord);
	return authRecord;
}

async function ensureValidDriveToken(clientId, allowInteractive = false) {
	const stored = await getStoredDriveAuth();
	if (stored && stored.accessToken && stored.expiresAt && stored.expiresAt > Date.now() + 30000) {
		if (!clientId || stored.clientId === clientId.trim()) {
			return stored.accessToken;
		}
	}

	if (!clientId || !clientId.trim()) {
		throw new Error('Google OAuth Client ID is missing in Settings.');
	}

	// Attempt silent refresh first, then interactive if allowed
	try {
		const refreshed = await launchGoogleOAuth(clientId, false);
		return refreshed.accessToken;
	} catch (silentErr) {
		if (allowInteractive) {
			const interactiveAuth = await launchGoogleOAuth(clientId, true);
			return interactiveAuth.accessToken;
		}
		throw new Error('Google Drive session expired. Please reconnect in Settings.');
	}
}

async function disconnectDriveAuth() {
	const stored = await getStoredDriveAuth();
	if (stored && stored.accessToken) {
		try {
			await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(stored.accessToken)}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
			});
		} catch (e) {}
	}
	driveFolderCache.clear();
	await setStoredDriveAuth(null);
}

async function findOrCreateDriveFolder(token, folderName, parentId = 'root') {
	const cacheKey = `${parentId}::${folderName}`;
	if (driveFolderCache.has(cacheKey)) {
		return driveFolderCache.get(cacheKey);
	}

	const q = `name='${escapeDriveQueryValue(folderName)}' and mimeType='application/vnd.google-apps.folder' and '${escapeDriveQueryValue(parentId)}' in parents and trashed=false`;
	const searchUrl = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`;

	const searchResp = await fetch(searchUrl, {
		headers: { Authorization: `Bearer ${token}` }
	});
	if (searchResp.status === 401) {
		throw new Error('UNAUTHORIZED');
	}
	if (!searchResp.ok) {
		throw new Error(`Drive folder search failed (HTTP ${searchResp.status})`);
	}

	const searchJson = await searchResp.json();
	if (searchJson.files && searchJson.files.length > 0) {
		const existingId = searchJson.files[0].id;
		driveFolderCache.set(cacheKey, existingId);
		return existingId;
	}

	const createResp = await fetch(`${DRIVE_API_BASE}/files?fields=id,name`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({
			name: folderName,
			mimeType: 'application/vnd.google-apps.folder',
			parents: [parentId]
		})
	});
	if (!createResp.ok) {
		throw new Error(`Drive folder creation failed (HTTP ${createResp.status})`);
	}
	const created = await createResp.json();
	driveFolderCache.set(cacheKey, created.id);
	return created.id;
}

async function ensureDriveTargetFolder(token, pathSegments) {
	const segments = Array.isArray(pathSegments)
		? pathSegments.filter(Boolean)
		: [pathSegments || 'ArchiveDownloader'];
	let parentId = 'root';
	for (let i = 0; i < segments.length; i++) {
		parentId = await findOrCreateDriveFolder(token, segments[i], parentId);
	}
	return parentId;
}

async function findExistingDriveFile(token, fileName, folderId) {
	const q = `name='${escapeDriveQueryValue(fileName)}' and '${escapeDriveQueryValue(folderId)}' in parents and trashed=false`;
	const url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name,size,webViewLink)&pageSize=1`;
	const resp = await fetch(url, {
		headers: { Authorization: `Bearer ${token}` }
	});
	if (!resp.ok) return null;
	const json = await resp.json();
	return (json.files && json.files.length > 0) ? json.files[0] : null;
}

async function initDriveResumableSession(token, fileName, folderId, totalBytes, contentType) {
	const headers = {
		Authorization: `Bearer ${token}`,
		'Content-Type': 'application/json; charset=UTF-8'
	};
	if (totalBytes > 0) {
		headers['X-Upload-Content-Length'] = String(totalBytes);
	}
	if (contentType) {
		headers['X-Upload-Content-Type'] = contentType;
	}

	const resp = await fetch(`${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id,name,size,webViewLink`, {
		method: 'POST',
		headers,
		body: JSON.stringify({
			name: fileName,
			parents: [folderId]
		})
	});

	if (resp.status === 401) throw new Error('UNAUTHORIZED');
	if (!resp.ok) {
		const errText = await resp.text().catch(() => '');
		throw new Error(`Drive upload init failed (${resp.status}): ${errText.slice(0, 120)}`);
	}
	const uploadUrl = resp.headers.get('Location');
	if (!uploadUrl) {
		throw new Error('Drive API did not return resumable Location header.');
	}
	return uploadUrl;
}

async function queryDriveUploadedOffset(uploadUrl, totalBytes) {
	try {
		const resp = await fetch(uploadUrl, {
			method: 'PUT',
			headers: {
				'Content-Length': '0',
				'Content-Range': `bytes */${totalBytes > 0 ? totalBytes : '*'}`
			}
		});
		if (resp.status === 200 || resp.status === 201) {
			const data = await resp.json().catch(() => ({}));
			return { completed: true, file: data, offset: totalBytes };
		}
		if (resp.status === 308) {
			const range = resp.headers.get('Range');
			if (range) {
				const m = range.match(/bytes=0-(\d+)/);
				if (m) return { completed: false, offset: parseInt(m[1], 10) + 1 };
			}
			return { completed: false, offset: 0 };
		}
	} catch (e) {}
	return null;
}

async function uploadChunkWithRetry(uploadUrl, chunkBytes, startOffset, totalBytes, isFinalChunk, signal) {
	const endOffset = startOffset + chunkBytes.byteLength - 1;
	const headers = {
		'Content-Type': 'application/octet-stream'
	};
	if (chunkBytes.byteLength > 0) {
		const totalLabel = totalBytes > 0
			? String(totalBytes)
			: (isFinalChunk ? String(startOffset + chunkBytes.byteLength) : '*');
		headers['Content-Range'] = `bytes ${startOffset}-${endOffset}/${totalLabel}`;
	} else if (isFinalChunk) {
		headers['Content-Range'] = 'bytes */0';
	}

	for (let attempt = 0; attempt < 4; attempt++) {
		if (signal && signal.aborted) throw new Error('ABORTED');
		try {
			const resp = await fetch(uploadUrl, {
				method: 'PUT',
				headers,
				body: chunkBytes,
				signal
			});

			if (resp.status === 308) {
				return { completed: false, file: null };
			}
			if (resp.status === 200 || resp.status === 201) {
				const file = await resp.json().catch(() => ({}));
				return { completed: true, file };
			}
			if (resp.status === 429 || resp.status >= 500) {
				await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
				continue;
			}
			const errTxt = await resp.text().catch(() => '');
			throw new Error(`Drive chunk HTTP ${resp.status}: ${errTxt.slice(0, 120)}`);
		} catch (err) {
			if (signal && signal.aborted) throw new Error('ABORTED');
			if (attempt === 3) throw err;
			await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
		}
	}
	throw new Error('Drive chunk upload failed after retries.');
}

function concatUint8Buffers(chunks, takeLen) {
	const out = new Uint8Array(takeLen);
	let offset = 0;
	let remaining = takeLen;
	while (chunks.length > 0 && remaining > 0) {
		const head = chunks[0];
		if (head.byteLength <= remaining) {
			out.set(head, offset);
			offset += head.byteLength;
			remaining -= head.byteLength;
			chunks.shift();
		} else {
			out.set(head.subarray(0, remaining), offset);
			chunks[0] = head.subarray(remaining);
			offset += remaining;
			remaining = 0;
		}
	}
	return out;
}

/**
 * Streams an Archive.org file directly through RAM chunks into Google Drive
 * using Drive API v3 Resumable Upload (supports pause/resume via HTTP Range).
 */
async function streamArchiveFileToDrive(item, settings, pathSegments, onProgress, onComplete, onError) {
	const controller = new AbortController();
	let streamTimedOut = false;
	const itemKey = item.driveTaskKey || `${item.url}::${item.resultIndex}`;
	activeDriveAbortControllers.set(itemKey, controller);

	// Chunk size must be a multiple of 256 KiB (262144 bytes)
	const chunkMb = [4, 8, 16].includes(Number(settings.driveChunkSizeMB)) ? Number(settings.driveChunkSizeMB) : 8;
	const CHUNK_BYTES = chunkMb * 1024 * 1024;
	const targetSegments = Array.isArray(pathSegments)
		? pathSegments
		: [settings.driveRootFolder || 'ArchiveDownloader', ...(pathSegments ? [pathSegments] : [])];

	try {
		let token = await ensureValidDriveToken(settings.googleClientId, false);
		let folderId;
		try {
			folderId = await ensureDriveTargetFolder(token, targetSegments);
		} catch (err) {
			if (err.message === 'UNAUTHORIZED') {
				token = await ensureValidDriveToken(settings.googleClientId, false);
				folderId = await ensureDriveTargetFolder(token, targetSegments);
			} else {
				throw err;
			}
		}

		const safeName = item.safeFileName || item.filename || 'file';

		if (settings.driveSkipExisting) {
			const existing = await findExistingDriveFile(token, safeName, folderId);
			if (existing) {
				const sizeNum = parseInt(existing.size || '0', 10) || item.totalBytes || 0;
				onComplete({
					id: existing.id,
					webViewLink: existing.webViewLink || `https://drive.google.com/file/d/${existing.id}/view`,
					totalBytes: sizeNum,
					skipped: true
				});
				return;
			}
		}

		// Resume existing resumable session if paused earlier
		let startOffset = 0;
		if (item.driveUploadUrl) {
			const status = await queryDriveUploadedOffset(item.driveUploadUrl, item.totalBytes || 0);
			if (status && status.completed) {
				onComplete({
					id: status.file.id,
					webViewLink: status.file.webViewLink || (status.file.id ? `https://drive.google.com/file/d/${status.file.id}/view` : ''),
					totalBytes: item.totalBytes || 0
				});
				return;
			}
			if (status && status.offset > 0) {
				startOffset = status.offset;
			} else {
				item.driveUploadUrl = null;
			}
		}

		const fetchHeaders = {};
		if (startOffset > 0) {
			fetchHeaders.Range = `bytes=${startOffset}-`;
		}

		let sourceResp = await fetch(item.url, {
			headers: fetchHeaders,
			signal: controller.signal
		});

		if (startOffset > 0 && sourceResp.status !== 206) {
			// Server ignored Range header; restart cleanly from byte 0
			startOffset = 0;
			item.driveUploadUrl = null;
			if (!sourceResp.ok) {
				sourceResp = await fetch(item.url, { signal: controller.signal });
			}
		}

		if (!sourceResp.ok) {
			throw new Error(`Archive.org fetch failed (HTTP ${sourceResp.status})`);
		}

		const contentLenHeader = parseInt(sourceResp.headers.get('Content-Length') || '0', 10);
		let totalBytes = item.totalBytes || 0;
		if (sourceResp.status === 206) {
			const cr = sourceResp.headers.get('Content-Range') || '';
			const m = cr.match(/\/(\d+)$/);
			if (m) totalBytes = parseInt(m[1], 10);
			else if (contentLenHeader > 0) totalBytes = startOffset + contentLenHeader;
		} else if (contentLenHeader > 0) {
			totalBytes = contentLenHeader;
		}

		const contentType = sourceResp.headers.get('Content-Type') || 'application/octet-stream';

		if (!item.driveUploadUrl) {
			item.driveUploadUrl = await initDriveResumableSession(token, safeName, folderId, totalBytes, contentType);
		}

		if (!sourceResp.body || !sourceResp.body.getReader) {
			const buf = new Uint8Array(await sourceResp.arrayBuffer());
			const res = await uploadChunkWithRetry(item.driveUploadUrl, buf, startOffset, buf.byteLength, true, controller.signal);
			onProgress(startOffset + buf.byteLength, totalBytes || buf.byteLength);
			onComplete({
				id: res.file && res.file.id,
				webViewLink: (res.file && res.file.webViewLink) || (res.file && res.file.id ? `https://drive.google.com/file/d/${res.file.id}/view` : ''),
				totalBytes: totalBytes || buf.byteLength
			});
			return;
		}

		const reader = sourceResp.body.getReader();
		const pendingBuffers = [];
		let bufferedBytes = 0;
		let uploadedOffset = startOffset;
		let streamDone = false;

		while (!streamDone || bufferedBytes > 0) {
			if (controller.signal.aborted) throw new Error('ABORTED');

			while (!streamDone && bufferedBytes < CHUNK_BYTES) {
				let readTimer = null;
				const { done, value } = await Promise.race([
					reader.read(),
					new Promise((_, reject) => {
						readTimer = setTimeout(() => {
							streamTimedOut = true;
							reject(new Error('Archive.org stream stalled (45s timeout)'));
							try { controller.abort(); } catch (e) {}
						}, 45000);
					})
				]).finally(() => {
					if (readTimer) clearTimeout(readTimer);
				});
				if (done) {
					streamDone = true;
					break;
				}
				if (value && value.byteLength > 0) {
					pendingBuffers.push(value);
					bufferedBytes += value.byteLength;
					// Live progress while buffering
					onProgress(uploadedOffset + Math.floor(bufferedBytes * 0.15), totalBytes);
				}
			}

			if (bufferedBytes === 0 && streamDone) {
				if (uploadedOffset === 0) {
					// Empty 0-byte file
					const res = await uploadChunkWithRetry(item.driveUploadUrl, new Uint8Array(0), 0, 0, true, controller.signal);
					onComplete({
						id: res.file && res.file.id,
						webViewLink: (res.file && res.file.webViewLink) || '',
						totalBytes: 0
					});
					return;
				}
				break;
			}

			const isFinal = streamDone && bufferedBytes <= CHUNK_BYTES;
			const sendSize = isFinal ? bufferedBytes : CHUNK_BYTES;
			const chunk = concatUint8Buffers(pendingBuffers, sendSize);
			bufferedBytes -= sendSize;

			const uploadRes = await uploadChunkWithRetry(
				item.driveUploadUrl,
				chunk,
				uploadedOffset,
				totalBytes,
				isFinal,
				controller.signal
			);

			uploadedOffset += sendSize;
			onProgress(uploadedOffset, totalBytes || (isFinal ? uploadedOffset : 0));

			if (uploadRes.completed) {
				onComplete({
					id: uploadRes.file && uploadRes.file.id,
					webViewLink: (uploadRes.file && uploadRes.file.webViewLink) ||
						(uploadRes.file && uploadRes.file.id ? `https://drive.google.com/file/d/${uploadRes.file.id}/view` : ''),
					totalBytes: totalBytes || uploadedOffset
				});
				return;
			}
		}
	} catch (err) {
		if (!streamTimedOut && (err.message === 'ABORTED' || controller.signal.aborted)) {
			return;
		}
		onError(err.message || 'Drive upload failed');
	} finally {
		activeDriveAbortControllers.delete(itemKey);
	}
}

function abortDriveTask(item) {
	const itemKey = item.driveTaskKey || `${item.url}::${item.resultIndex}`;
	const ctrl = activeDriveAbortControllers.get(itemKey);
	if (ctrl) {
		try { ctrl.abort(); } catch (e) {}
		activeDriveAbortControllers.delete(itemKey);
	}
}

if (typeof module !== 'undefined' && module.exports) {
	module.exports = {
		DRIVE_SCOPE,
		escapeDriveQueryValue,
		parseOAuthFragment,
		concatUint8Buffers,
		getDriveRedirectUrl
	};
}

