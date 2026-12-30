const STATE = {
	ready: 'ready',
	starting: 'starting',
	in_progress: 'in-progress',
	completed: 'completed',
	paused: 'paused',
	canceled: 'canceled',
	interrupted: 'error'
};

const DOWNLOAD_STATUS = {
	unknown: 0,
	started: 1,
	completed: 2,
	refresh: 3,
	canceled: 4
};

const PROGRESS_ACTIONS = {
	pause: 'pause',
	resume: 'resume',
	cancel: 'cancel',
	show: 'show'
};

const SETTINGS_STORAGE_KEY = 'ade_settings';
const DRIVE_AUTH_STORAGE_KEY = 'ade_drive_auth';

const CLOUD_PROFILES = {
	safe: {
		id: 'safe',
		workers: 4,
		rpsLimit: 2.5,
		tpsLimit: 12,
		driveChunkMB: 64
	},
	fast: {
		id: 'fast',
		workers: 6,
		rpsLimit: 4.5,
		tpsLimit: 18,
		driveChunkMB: 64
	}
};

const DEFAULT_SETTINGS = {
	driveMode: 'cloud',             // 'cloud' (Colab / rclone) | 'api' (direct browser stream)
	cloudExportFormat: 'colab',     // 'colab' (.ipynb) | 'rclone' (.sh) | 'rclone_ps1' (.ps1)
	cloudSpeed: 'safe',             // 'safe' (4 workers) | 'fast' (6 workers)
	googleClientId: '',
	driveRootFolder: 'ArchiveDownloader',
	driveChunkSizeMB: 8,            // 4, 8, or 16 MB (multiples of 256 KiB)
	driveConcurrency: 2,            // 1..3 parallel uploads
	driveSkipExisting: true,
	rcloneRemote: 'gdrive',
	localConcurrency: 5,            // 1..8 parallel browser downloads
	useSubfolders: true,
	folderMode: 'per_link'          // 'per_link' | 'series_only' | 'flat'
};

/**
 * Resolves unified cloud export rate/concurrency profile from user settings.
 */
function resolveCloudTransferProfile(settings = {}) {
	let key = settings.cloudSpeed;
	if (!key && settings.speedProfile) {
		key = (settings.speedProfile === 'turbo' || settings.speedProfile === 'balanced' || Number(settings.cloudWorkers) >= 6)
			? 'fast'
			: 'safe';
	}
	const p = CLOUD_PROFILES[key] || CLOUD_PROFILES.safe;
	return {
		cloudSpeed: p.id,
		workers: p.workers,
		rpsLimit: p.rpsLimit,
		tpsLimit: p.tpsLimit,
		driveChunkMB: p.driveChunkMB
	};
}

const TOP_LEVEL_MEDIATYPES = new Set([
	'texts',
	'movies',
	'audio',
	'software',
	'image',
	'etree',
	'web'
]);

/**
 * Normalizes an Archive.org URL into a stable scan key.
 * Strips scroll-driven query params (?page=, ?scroll=) and hash fragments
 * while preserving collection/profile path and actual search/facet filters.
 */
function normalizeArchiveScanKey(rawUrl) {
	if (!rawUrl || !rawUrl.includes('archive.org')) return '';
	try {
		const u = new URL(rawUrl);
		const pathname = u.pathname.replace(/\/+$/, '') || '/';
		const params = new URLSearchParams();
		const entries = [];
		u.searchParams.forEach((value, key) => {
			if (key === 'page' || key === 'scroll') return;
			entries.push([key, value]);
		});
		entries.sort((a, b) => {
			if (a[0] === b[0]) return a[1].localeCompare(b[1]);
			return a[0].localeCompare(b[0]);
		});
		entries.forEach(([k, v]) => params.append(k, v));
		const qs = params.toString();
		return `${u.origin}${pathname}${qs ? '?' + qs : ''}`;
	} catch (e) {
		return rawUrl.replace(/\/+$/, '').split('#')[0];
	}
}

/**
 * Parses human-readable or numeric file sizes into raw bytes.
 */
function parseSizeToBytes(sizeVal) {
	if (typeof sizeVal === 'number' && !isNaN(sizeVal)) return sizeVal;
	if (!sizeVal) return 0;
	const str = String(sizeVal).trim().toUpperCase();
	if (!str || str === 'UNKNOWN') return 0;
	const num = parseFloat(str);
	if (isNaN(num)) return 0;
	if (str.includes('GB')) return Math.round(num * 1024 * 1024 * 1024);
	if (str.includes('MB')) return Math.round(num * 1024 * 1024);
	if (str.includes('KB')) return Math.round(num * 1024);
	return Math.round(num);
}

/**
 * Formats raw byte count into compact human-readable string.
 */
function formatBytes(totalBytes) {
	if (!totalBytes || totalBytes <= 0) return '';
	if (totalBytes >= 1024 * 1024 * 1024) {
		return `${(totalBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
	}
	if (totalBytes >= 1024 * 1024) {
		return `${(totalBytes / (1024 * 1024)).toFixed(1)} MB`;
	}
	return `${Math.max(1, Math.round(totalBytes / 1024))} KB`;
}

/**
 * Sanitizes a path folder segment safely for Windows/macOS/Linux/Drive.
 */
function sanitizeFolderSegment(str, fallback = 'item', maxLen = 80) {
	if (!str) return fallback;
	return String(str)
		.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
		.replace(/[. ]+$/g, '')
		.trim()
		.slice(0, maxLen) || fallback;
}

/**
 * Derives a clean, filesystem-safe filename from any HTTP(S) URL.
 */
function deriveFilenameFromUrl(urlStr, fallback = 'file') {
	if (!urlStr) return fallback;
	try {
		const u = new URL(urlStr);
		const segs = u.pathname.split('/').filter(Boolean);
		let base = segs.length > 0 ? segs[segs.length - 1] : '';
		try { base = decodeURIComponent(base); } catch (e) {}
		const hasFileExt = /\.[a-z0-9]{1,10}$/i.test(base) && !/\.(php|asp|aspx|jsp|cgi)$/i.test(base);
		if (!hasFileExt && u.search) {
			let paramFile = '';
			for (const [, val] of u.searchParams.entries()) {
				const cleanVal = String(val || '').trim();
				if (/\.[a-z0-9]{2,6}$/i.test(cleanVal) && !/\.(php|html|htm|xhtml|asp|aspx|jsp)$/i.test(cleanVal)) {
					paramFile = cleanVal.split('/').pop();
					break;
				}
			}
			if (paramFile) {
				base = paramFile;
			} else {
				const qClean = u.search.replace(/^\?/, '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
				base = [base || fallback, qClean].filter(Boolean).join('_');
			}
		}
		const cleaned = (base || fallback)
			.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
			.replace(/[. ]+$/g, '')
			.trim();
		if (!cleaned) return fallback;
		if (cleaned.length <= 100) return cleaned;
		const dotIdx = cleaned.lastIndexOf('.');
		if (dotIdx > 0 && cleaned.length - dotIdx <= 16) {
			const ext = cleaned.slice(dotIdx);
			return (cleaned.slice(0, 100 - ext.length).replace(/[. ]+$/g, '') || fallback) + ext;
		}
		return cleaned.slice(0, 100);
	} catch (e) {
		return fallback;
	}
}

/**
 * Detects HTML/web-page links (.php, .html, bare domain root) so batch TXT imports avoid corrupt downloads.
 */
function isLikelyWebPageUrl(urlStr) {
	try {
		const u = new URL(urlStr);
		const path = u.pathname || '/';
		if (path === '/' && !u.search) return true;
		const lastSeg = path.split('/').filter(Boolean).pop() || '';
		if (!/\.(php|html|htm|xhtml|asp|aspx|jsp)$/i.test(lastSeg)) return false;
		if (u.search) {
			for (const [, val] of u.searchParams.entries()) {
				const v = String(val || '').trim();
				if (/\.(pdf|epub|cbr|cbz|mobi|djvu|zip|rar|7z|tar|gz|mp3|flac|wav|m4a|mp4|mkv|webm|avi|iso|exe|apk|doc|docx|txt|jpg|jpeg|png|webp)$/i.test(v)) {
					return false;
				}
			}
		}
		return true;
	} catch (e) {
		return false;
	}
}

/**
 * Appends (2), (3)... before the file extension if `usedLowerSet` already contains `relPath`.
 */
function makeUniqueRelPath(relPath, usedLowerSet) {
	if (!usedLowerSet) return relPath;
	let candidate = relPath;
	let lower = candidate.toLowerCase();
	if (!usedLowerSet.has(lower)) {
		usedLowerSet.add(lower);
		return candidate;
	}
	const slashIdx = relPath.lastIndexOf('/');
	const dirPart = slashIdx >= 0 ? relPath.slice(0, slashIdx + 1) : '';
	const filePart = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
	const dotIdx = filePart.lastIndexOf('.');
	const stem = (dotIdx > 0 && filePart.length - dotIdx <= 16) ? filePart.slice(0, dotIdx) : filePart;
	const ext = (dotIdx > 0 && filePart.length - dotIdx <= 16) ? filePart.slice(dotIdx) : '';

	let n = 2;
	while (true) {
		const suffix = ` (${n})`;
		const maxStem = Math.max(8, 100 - suffix.length - ext.length);
		candidate = `${dirPart}${stem.slice(0, maxStem)}${suffix}${ext}`;
		lower = candidate.toLowerCase();
		if (!usedLowerSet.has(lower)) {
			usedLowerSet.add(lower);
			return candidate;
		}
		n++;
	}
}

/**
 * Resolves unique per-link folder names for transfer entries according to folderMode.
 * Prevents two distinct Archive.org items with the same title from colliding.
 */
function assignItemFolders(entries, folderMode = 'per_link') {
	if (folderMode === 'flat') {
		return entries.map(e => ({ ...e, itemFolder: '' }));
	}

	const sanitizedCache = new Map();
	const getSanitized = (rawTitle, id) => {
		const key = `${id}\0${rawTitle}`;
		let cached = sanitizedCache.get(key);
		if (cached === undefined) {
			cached = sanitizeFolderSegment(rawTitle, id || 'item', 72);
			sanitizedCache.set(key, cached);
		}
		return cached;
	};

	const baseToItemIds = new Map();
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		if (folderMode === 'series_only' && !e.isSeries) continue;
		const id = e.itemId || '';
		const rawTitle = e.itemTitle || id || 'item';
		const base = getSanitized(rawTitle, id);
		let set = baseToItemIds.get(base);
		if (!set) {
			set = new Set();
			baseToItemIds.set(base, set);
		}
		set.add(id || base);
	}

	const folderCache = new Map();
	return entries.map(e => {
		if (folderMode === 'series_only' && !e.isSeries) {
			return { ...e, itemFolder: '' };
		}
		const id = e.itemId || '';
		const rawTitle = e.itemTitle || id || 'item';
		const cKey = `${id}\0${rawTitle}`;
		let folder = folderCache.get(cKey);
		if (folder === undefined) {
			const base = getSanitized(rawTitle, id);
			const ids = baseToItemIds.get(base);
			if (ids && ids.size > 1 && id) {
				const shortId = sanitizeFolderSegment(id, 'id', 20);
				const trimmed = base.slice(0, Math.max(10, 72 - shortId.length - 3));
				folder = `${trimmed} (${shortId})`;
			} else {
				folder = base;
			}
			folderCache.set(cKey, folder);
		}
		return { ...e, itemFolder: folder };
	});
}

if (typeof module !== 'undefined' && module.exports) {
	module.exports = {
		STATE,
		DOWNLOAD_STATUS,
		PROGRESS_ACTIONS,
		SETTINGS_STORAGE_KEY,
		DRIVE_AUTH_STORAGE_KEY,
		CLOUD_PROFILES,
		DEFAULT_SETTINGS,
		resolveCloudTransferProfile,
		TOP_LEVEL_MEDIATYPES,
		normalizeArchiveScanKey,
		parseSizeToBytes,
		formatBytes,
		sanitizeFolderSegment,
		deriveFilenameFromUrl,
		isLikelyWebPageUrl,
		makeUniqueRelPath,
		assignItemFolders
	};
}
