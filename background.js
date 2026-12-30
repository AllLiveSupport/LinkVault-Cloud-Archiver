if (typeof STATE === 'undefined' && typeof importScripts === 'function') {
	importScripts('globals.js', 'drive-uploader.js');
} else if (typeof streamArchiveFileToDrive === 'undefined' && typeof importScripts === 'function') {
	importScripts('drive-uploader.js');
}

const MAX_PARALLEL_DOWNLOADS = 5;
const IDB_NAME = 'ArchiveDownloaderDB';
const IDB_VERSION = 4;
const CHUNK_SIZE = 250;
const MAX_STORED_SCANS = 10;
const WATCHDOG_ALARM_NAME = 'ade_watchdog';

let cachedSettings = typeof DEFAULT_SETTINGS !== 'undefined' ? { ...DEFAULT_SETTINGS } : {
	driveMode: 'api',
	cloudExportFormat: 'colab',
	googleClientId: '',
	driveRootFolder: 'ArchiveDownloader',
	driveChunkSizeMB: 8,
	driveConcurrency: 2,
	driveSkipExisting: true,
	rcloneRemote: 'gdrive',
	localConcurrency: 5,
	useSubfolders: true
};

async function loadSettings() {
	if (typeof chrome === 'undefined' || !chrome.storage) return cachedSettings;
	try {
		const res = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
		const saved = res && res[SETTINGS_STORAGE_KEY];
		if (saved) {
			cachedSettings = { ...DEFAULT_SETTINGS, ...saved };
		}
	} catch (e) {}
	return cachedSettings;
}

// Active and cached scans keyed by normalized scanKey
const scans = {};
// Maps browser tabId -> active scanKey for quick lookup
const tabScanMap = {};
// Maps scanKey -> AbortController
const scanAbortControllers = {};
// Maps scanKey -> pending UI batch buffer & timer
const pendingUiBatches = {};
// Maps scanKey -> pending IDB save timer
const saveMetaTimers = {};

let initPromise = null;

function _copyObject(obj) {
	return JSON.parse(JSON.stringify(obj));
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function safeDecode(str) {
	if (!str) return '';
	try {
		return decodeURIComponent(str);
	} catch (e) {
		return str;
	}
}

function sanitizeSegment(str, fallback = 'archive_item') {
	if (!str) return fallback;
	return String(str)
		.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
		.replace(/[. ]+$/g, '')
		.trim()
		.slice(0, 80) || fallback;
}

function sanitizeFilenamePreserveExt(rawName, fallback = 'file') {
	const decoded = safeDecode(rawName || fallback);
	const cleaned = decoded
		.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
		.replace(/[. ]+$/g, '')
		.trim();
	if (!cleaned) return fallback;
	if (cleaned.length <= 100) return cleaned;

	const dotIdx = cleaned.lastIndexOf('.');
	if (dotIdx > 0 && cleaned.length - dotIdx <= 16) {
		const ext = cleaned.slice(dotIdx);
		const base = cleaned.slice(0, 100 - ext.length).replace(/[. ]+$/g, '');
		return (base || 'file') + ext;
	}
	return cleaned.slice(0, 100);
}

function deriveScanDisplayTitle(collectionIdentifier, allParams, pageHref) {
	let base = '';
	if (collectionIdentifier) {
		if (allParams && allParams.tab === 'favorites' && collectionIdentifier.startsWith('@')) {
			base = `${collectionIdentifier} (Favorites)`;
		} else {
			base = collectionIdentifier;
		}
	} else if (allParams && (allParams.query || allParams.q)) {
		base = `Search: ${String(allParams.query || allParams.q).slice(0, 32)}`;
	} else {
		base = pageHref ? pageHref.replace(/^https?:\/\/archive\.org\/?/, '').slice(0, 32) || 'Archive Scan' : 'Archive Scan';
	}
	const rawFilters = allParams && (allParams['and[]'] || allParams['and']);
	if (rawFilters) {
		const list = (Array.isArray(rawFilters) ? rawFilters : [rawFilters]).filter(Boolean);
		if (list.length > 0) {
			const cleanList = list.slice(0, 2).map(s => String(s).replace(/['"]/g, '').trim());
			const suffix = list.length > 2 ? ` +${list.length - 2}` : '';
			return `${base} [${cleanList.join(', ')}${suffix}]`;
		}
	}
	return base;
}

function createScanRecord(scanKey) {
	return {
		scanKey,
		tabId: null,
		articles: [],
		results: [],
		extensions: [],
		extMap: new Map(),
		max: 0,
		loop: 0,
		itemsWithFiles: 0,
		itemsEmpty: 0,
		itemsFailed: 0,
		nextArticleIndex: 0,
		scanDone: false,
		stoppedByUser: false,
		isFetchingIdentifiers: false,
		isProcessingArticles: false,
		searchQuery: '',
		searchEngine: 'advancedsearch',
		pageProdConfig: null,
		nextSearchPage: 1,
		searchSortStr: null,
		searchTotalFound: 0,
		persistedResultCount: 0,
		downloadProgressData: [],
		dlCursor: 0,
		interval: null,
		downloadStatus: DOWNLOAD_STATUS.unknown,
		isPaused: false,
		pageHref: '',
		collectionIdentifier: '',
		displayTitle: '',
		isSingleItem: false,
		isSearch: false,
		isUserProfile: false,
		isTxtImport: false,
		folderModeOverride: null,
		visibleIdentifiers: [],
		allParams: {},
		createdAt: Date.now(),
		updatedAt: Date.now()
	};
}

// ============================================================================
// IndexedDB Storage Layer (Chunked incremental persistence, no 10 MB limit)
// ============================================================================

const ArchiveDB = {
	dbPromise: null,

	open() {
		if (this.dbPromise) return this.dbPromise;
		this.dbPromise = new Promise((resolve, reject) => {
			if (typeof indexedDB === 'undefined') {
				resolve(null);
				return;
			}
			const req = indexedDB.open(IDB_NAME, IDB_VERSION);
			req.onupgradeneeded = (event) => {
				const db = event.target.result;
				if (!db.objectStoreNames.contains('scans')) {
					db.createObjectStore('scans', { keyPath: 'scanKey' });
				} else if (event.oldVersion < 4) {
					event.target.transaction.objectStore('scans').clear();
				}
				if (!db.objectStoreNames.contains('resultChunks')) {
					const store = db.createObjectStore('resultChunks', { keyPath: 'id' });
					store.createIndex('byScanKey', 'scanKey', { unique: false });
				} else if (event.oldVersion < 4) {
					event.target.transaction.objectStore('resultChunks').clear();
				}
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => {
				console.warn('IndexedDB open failed:', req.error);
				resolve(null);
			};
		});
		return this.dbPromise;
	},

	async putScanMeta(record) {
		const db = await this.open();
		if (!db) return;
		return new Promise((resolve) => {
			try {
				const tx = db.transaction('scans', 'readwrite');
				tx.objectStore('scans').put(record);
				tx.oncomplete = () => resolve();
				tx.onerror = () => resolve();
			} catch (e) {
				resolve();
			}
		});
	},

	async putResultChunks(chunks) {
		if (!chunks || chunks.length === 0) return;
		const db = await this.open();
		if (!db) return;
		return new Promise((resolve) => {
			try {
				const tx = db.transaction('resultChunks', 'readwrite');
				const store = tx.objectStore('resultChunks');
				chunks.forEach(chunk => store.put(chunk));
				tx.oncomplete = () => resolve();
				tx.onerror = () => resolve();
			} catch (e) {
				resolve();
			}
		});
	},

	async getAllScans() {
		const db = await this.open();
		if (!db) return [];
		return new Promise((resolve) => {
			try {
				const tx = db.transaction('scans', 'readonly');
				const req = tx.objectStore('scans').getAll();
				req.onsuccess = () => resolve(req.result || []);
				req.onerror = () => resolve([]);
			} catch (e) {
				resolve([]);
			}
		});
	},

	async getChunksForScan(scanKey) {
		const db = await this.open();
		if (!db) return [];
		return new Promise((resolve) => {
			try {
				const tx = db.transaction('resultChunks', 'readonly');
				const idx = tx.objectStore('resultChunks').index('byScanKey');
				const req = idx.getAll(IDBKeyRange.only(scanKey));
				req.onsuccess = () => {
					const rows = req.result || [];
					rows.sort((a, b) => a.chunkIndex - b.chunkIndex);
					resolve(rows);
				};
				req.onerror = () => resolve([]);
			} catch (e) {
				resolve([]);
			}
		});
	},

	async deleteScan(scanKey) {
		const db = await this.open();
		if (!db) return;
		return new Promise((resolve) => {
			try {
				const tx = db.transaction(['scans', 'resultChunks'], 'readwrite');
				tx.objectStore('scans').delete(scanKey);
				const chunkStore = tx.objectStore('resultChunks');
				const idx = chunkStore.index('byScanKey');
				const req = idx.openKeyCursor(IDBKeyRange.only(scanKey));
				req.onsuccess = (e) => {
					const cursor = e.target.result;
					if (cursor) {
						chunkStore.delete(cursor.primaryKey);
						cursor.continue();
					}
				};
				tx.oncomplete = () => resolve();
				tx.onerror = () => resolve();
			} catch (e) {
				resolve();
			}
		});
	}
};

function buildScanMetaSnapshot(data) {
	return {
		scanKey: data.scanKey,
		tabId: data.tabId,
		pageHref: data.pageHref,
		collectionIdentifier: data.collectionIdentifier,
		displayTitle: data.displayTitle,
		isSingleItem: data.isSingleItem,
		isSearch: data.isSearch,
		isUserProfile: data.isUserProfile,
		isTxtImport: !!data.isTxtImport,
		folderModeOverride: data.folderModeOverride || null,
		visibleIdentifiers: data.visibleIdentifiers || [],
		allParams: data.allParams || {},
		articles: data.articles || [],
		extensions: data.extensions || [],
		loop: data.loop || 0,
		itemsWithFiles: data.itemsWithFiles || 0,
		itemsEmpty: data.itemsEmpty || 0,
		itemsFailed: data.itemsFailed || 0,
		nextArticleIndex: data.loop || 0,
		max: data.max || 0,
		scanDone: data.scanDone || false,
		stoppedByUser: data.stoppedByUser || false,
		searchQuery: data.searchQuery || '',
		searchEngine: data.searchEngine || 'advancedsearch',
		pageProdConfig: data.pageProdConfig || null,
		nextSearchPage: data.nextSearchPage || 1,
		searchSortStr: data.searchSortStr || null,
		searchTotalFound: data.searchTotalFound || 0,
		resultCount: data.results ? data.results.length : 0,
		downloadStatus: data.downloadStatus || DOWNLOAD_STATUS.unknown,
		isPaused: data.isPaused || false,
		downloadProgressData: data.downloadProgressData || [],
		createdAt: data.createdAt || Date.now(),
		updatedAt: Date.now()
	};
}

async function persistScanState(scanKey, forceAllChunks = false) {
	const data = scans[scanKey];
	if (!data) return;
	data.updatedAt = Date.now();

	try {
		const total = data.results.length;
		if (total > 0) {
			const fromIdx = Math.min(data.persistedResultCount || 0, total);
			const startChunk = Math.floor(fromIdx / CHUNK_SIZE);
			const endChunk = forceAllChunks
				? Math.floor((total - 1) / CHUNK_SIZE)
				: Math.floor(total / CHUNK_SIZE) - 1;

			if (endChunk >= startChunk) {
				const chunks = [];
				for (let c = startChunk; c <= endChunk; c++) {
					const start = c * CHUNK_SIZE;
					const end = Math.min((c + 1) * CHUNK_SIZE, total);
					chunks.push({
						id: `${scanKey}::${c}`,
						scanKey,
						chunkIndex: c,
						items: data.results.slice(start, end)
					});
				}
				if (chunks.length > 0) {
					await ArchiveDB.putResultChunks(chunks);
				}
				data.persistedResultCount = forceAllChunks
					? total
					: Math.floor(total / CHUNK_SIZE) * CHUNK_SIZE;
			}
		}
		await ArchiveDB.putScanMeta(buildScanMetaSnapshot(data));
	} catch (e) {
		console.warn('persistScanState error:', e);
	}
}

function schedulePersistScan(scanKey, forceAllChunks = false) {
	if (saveMetaTimers[scanKey]) clearTimeout(saveMetaTimers[scanKey]);
	const d = scans[scanKey];
	const hugeQueue = d && d.downloadProgressData && d.downloadProgressData.length > 3000;
	const delay = forceAllChunks ? 100 : (hugeQueue ? 5000 : 1500);
	saveMetaTimers[scanKey] = setTimeout(() => {
		delete saveMetaTimers[scanKey];
		persistScanState(scanKey, forceAllChunks);
	}, delay);
}

async function pruneOldScansIfNeeded() {
	const keys = Object.keys(scans);
	if (keys.length <= MAX_STORED_SCANS) return;

	const removable = keys
		.map(k => scans[k])
		.filter(s => s.scanDone && s.downloadStatus !== DOWNLOAD_STATUS.started)
		.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));

	while (Object.keys(scans).length > MAX_STORED_SCANS && removable.length > 0) {
		const victim = removable.shift();
		await removeScan(victim.scanKey);
	}
}

async function removeScan(scanKey) {
	if (scanAbortControllers[scanKey]) {
		try { scanAbortControllers[scanKey].abort(); } catch (e) {}
		delete scanAbortControllers[scanKey];
	}
	if (pendingUiBatches[scanKey]) {
		if (pendingUiBatches[scanKey].timer) clearTimeout(pendingUiBatches[scanKey].timer);
		delete pendingUiBatches[scanKey];
	}
	if (saveMetaTimers[scanKey]) {
		clearTimeout(saveMetaTimers[scanKey]);
		delete saveMetaTimers[scanKey];
	}
	const existing = scans[scanKey];
	if (existing && existing.interval) {
		clearInterval(existing.interval);
	}
	delete scans[scanKey];
	Object.keys(tabScanMap).forEach(tid => {
		if (tabScanMap[tid] === scanKey) delete tabScanMap[tid];
	});
	await ArchiveDB.deleteScan(scanKey);
}

async function ensureInitialized() {
	if (initPromise) return initPromise;
	initPromise = (async () => {
		await loadSettings();
		const savedScans = await ArchiveDB.getAllScans();
		for (const meta of savedScans) {
			if (!meta || !meta.scanKey) continue;
			const record = createScanRecord(meta.scanKey);
			Object.assign(record, meta);
			record.isFetchingIdentifiers = false;
			record.isProcessingArticles = false;
			record.interval = null;

			// Rebuild O(1) extension lookup map
			record.extMap = new Map();
			(record.extensions || []).forEach((ext, idx) => {
				if (ext && ext.ending) record.extMap.set(ext.ending, idx);
			});

			// Load result chunks
			const chunks = await ArchiveDB.getChunksForScan(meta.scanKey);
			const restoredResults = [];
			for (const chunk of chunks) {
				if (Array.isArray(chunk.items)) {
					for (let i = 0; i < chunk.items.length; i++) {
						restoredResults.push(chunk.items[i]);
					}
				}
			}
			record.results = restoredResults;
			record.persistedResultCount = Math.floor(restoredResults.length / CHUNK_SIZE) * CHUNK_SIZE;
			record.nextArticleIndex = 0;

			// If SW restarted mid-Drive-upload, re-queue active Drive items cleanly
			if (Array.isArray(record.downloadProgressData)) {
				record.downloadProgressData.forEach(item => {
					if (item.target === 'drive' && (item.state === STATE.in_progress || item.state === STATE.starting)) {
						item.state = STATE.ready;
					}
				});
			}

			if (record.tabId != null && !tabScanMap[record.tabId]) {
				tabScanMap[record.tabId] = record.scanKey;
			}
			scans[record.scanKey] = record;

			// Re-attach download polling if downloads were in flight
			if (record.downloadStatus === DOWNLOAD_STATUS.started && !record.isPaused) {
				startDownloadMonitor(record.scanKey);
			}
		}
	})();
	return initPromise;
}

function resumeIncompleteScanIfNeeded(scanKey) {
	const data = scans[scanKey];
	if (!data || data.scanDone || data.stoppedByUser) return;

	if (!scanAbortControllers[scanKey]) {
		scanAbortControllers[scanKey] = new AbortController();
	}

	const needsSearchResume =
		((data.searchEngine === 'page_production' && data.pageProdConfig) || data.searchQuery) &&
		(!data.searchTotalFound || data.articles.length < data.searchTotalFound) &&
		!data.isFetchingIdentifiers;

	const needsArticlesResume =
		data.articles.length > 0 &&
		data.articles.some(a => !a.done) &&
		!data.isProcessingArticles;

	if (needsSearchResume) {
		if (data.searchEngine === 'page_production' && data.pageProdConfig) {
			performPageProductionSearch(scanKey, data.pageProdConfig, data.nextSearchPage || 1);
		} else {
			performAdvancedSearch(scanKey, data.searchQuery, data.nextSearchPage || 1, data.searchSortStr || null);
		}
	}
	if (needsArticlesResume) {
		startProcessingArticles(scanKey);
	}
	if (!data.searchQuery && !data.pageProdConfig && data.articles.length === 0 && !data.isFetchingIdentifiers) {
		fetchAllItemIdentifiers(scanKey);
	}
}

// ============================================================================
// Service Worker Keep-Alive & Watchdog Alarm
// ============================================================================

let keepAliveInterval = null;
function hasAnyActiveWork() {
	return Object.values(scans).some(s =>
		(!s.scanDone && !s.stoppedByUser && (s.isProcessingArticles || s.isFetchingIdentifiers)) ||
		(s.downloadStatus === DOWNLOAD_STATUS.started && !s.isPaused)
	);
}

function ensureKeepAlive() {
	if (chrome.alarms) {
		chrome.alarms.get(WATCHDOG_ALARM_NAME, (alarm) => {
			if (!alarm && hasAnyActiveWork()) {
				chrome.alarms.create(WATCHDOG_ALARM_NAME, { periodInMinutes: 1 });
			}
		});
	}

	if (keepAliveInterval) return;
	keepAliveInterval = setInterval(() => {
		if (!hasAnyActiveWork()) {
			clearInterval(keepAliveInterval);
			keepAliveInterval = null;
			if (chrome.alarms) {
				chrome.alarms.clear(WATCHDOG_ALARM_NAME);
			}
			return;
		}
		try {
			chrome.runtime.getPlatformInfo(() => {});
		} catch (e) {}
	}, 10000);
}

if (typeof chrome !== 'undefined' && chrome.alarms && chrome.alarms.onAlarm) {
	chrome.alarms.onAlarm.addListener(async (alarm) => {
		if (alarm.name !== WATCHDOG_ALARM_NAME) return;
		await ensureInitialized();
		Object.keys(scans).forEach(scanKey => {
			const s = scans[scanKey];
			if (!s.scanDone && !s.stoppedByUser) {
				resumeIncompleteScanIfNeeded(scanKey);
			}
			if (s.downloadStatus === DOWNLOAD_STATUS.started && !s.isPaused) {
				_checkDownloads(scanKey);
			}
		});
		if (!hasAnyActiveWork()) {
			chrome.alarms.clear(WATCHDOG_ALARM_NAME);
		}
	});
}

// Resolve scanKey from message (prefers explicit scanKey or url, falls back to tabScanMap only when url is omitted)
function resolveScanKeyFromMessage(message) {
	if (message.scanKey && scans[message.scanKey]) return message.scanKey;
	if (message.url) {
		const norm = normalizeArchiveScanKey(message.url);
		return (norm && scans[norm]) ? norm : null;
	}
	if (message.tabId != null && tabScanMap[message.tabId] && scans[tabScanMap[message.tabId]]) {
		return tabScanMap[message.tabId];
	}
	return null;
}

function getScanSummary(s) {
	return {
		scanKey: s.scanKey,
		tabId: s.tabId,
		pageHref: s.pageHref,
		collectionIdentifier: s.collectionIdentifier,
		displayTitle: s.displayTitle || deriveScanDisplayTitle(s.collectionIdentifier, s.allParams, s.pageHref),
		current: s.loop || 0,
		max: s.max || 0,
		resultCount: s.results ? s.results.length : 0,
		scanDone: !!s.scanDone,
		stoppedByUser: !!s.stoppedByUser,
		isActive: !s.scanDone && !s.stoppedByUser && (s.isFetchingIdentifiers || s.isProcessingArticles),
		downloadStatus: s.downloadStatus || DOWNLOAD_STATUS.unknown,
		isPaused: !!s.isPaused,
		updatedAt: s.updatedAt || 0
	};
}

function listAllScanSummaries() {
	return Object.values(scans)
		.sort((a, b) => {
			const aActive = !a.scanDone && !a.stoppedByUser ? 1 : 0;
			const bActive = !b.scanDone && !b.stoppedByUser ? 1 : 0;
			if (aActive !== bActive) return bActive - aActive;
			return (b.updatedAt || 0) - (a.updatedAt || 0);
		})
		.map(getScanSummary);
}

// ============================================================================
// Message Listener
// ============================================================================

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
	(async () => {
		await ensureInitialized();
		let scanKey;
		let data;

		switch (message.action) {
			case 'importTxtStart': {
				scanKey = message.scanKey || `txt://${Date.now()}`;
				await ArchiveDB.deleteScan(scanKey);
				data = createScanRecord(scanKey);
				data.tabId = message.tabId != null ? message.tabId : null;
				data.pageHref = scanKey;
				data.isTxtImport = true;
				data.folderModeOverride = message.folderModeOverride || 'per_link';
				data.collectionIdentifier = message.collectionIdentifier || 'TXT_Imports';
				data.displayTitle = `📄 ${data.collectionIdentifier}`;
				data.max = Number(message.totalExpected) || 0;
				scans[scanKey] = data;
				sendResponse({ ok: true, scanKey });
				break;
			}

			case 'importTxtChunk': {
				scanKey = message.scanKey;
				data = scanKey ? scans[scanKey] : null;
				if (!data) {
					sendResponse({ ok: false, error: 'TXT import session not found.' });
					break;
				}
				const items = Array.isArray(message.items) ? message.items : [];
				for (let i = 0; i < items.length; i++) {
					const it = items[i];
					if (!it || !it.url) continue;
					const fname = it.filename || 'file';
					const fmt = guessFormatFromExt(fname);
					const extIdx = updateExtensionsFromFile({ name: fname, format: fmt }, scanKey);
					const txtLabel = it.txtName || '';
					pushResultToScan(data, {
						url: it.url,
						itemId: txtLabel,
						itemTitle: txtLabel,
						isSeries: !!txtLabel,
						title: txtLabel ? `${txtLabel} — ${fname}` : fname,
						downloadUrls: [{
							url: it.url,
							extIdx,
							size: 'Unknown',
							sizeBytes: 0,
							name: fname,
							format: fmt
						}],
						extIndexes: extIdx !== -1 ? [extIdx] : []
					});
					data.loop++;
					data.itemsWithFiles++;
				}
				data.max = Math.max(data.max, data.results.length);
				sendResponse({ ok: true, totalResults: data.results.length });
				break;
			}

			case 'importTxtFinish': {
				scanKey = message.scanKey;
				data = scanKey ? scans[scanKey] : null;
				if (!data) {
					sendResponse({ ok: false, error: 'TXT import session not found.' });
					break;
				}
				data.scanDone = true;
				data.max = data.results.length;
				data.loop = data.results.length;
				updateExtensionPercentages(scanKey);
				await pruneOldScansIfNeeded();
				await persistScanState(scanKey, true);
				sendResponse({
					ok: true,
					scanKey,
					totalResults: data.results.length,
					extensions: data.extensions,
					scans: listAllScanSummaries()
				});
				break;
			}

			case 'startFetching': {
				scanKey = message.scanKey || normalizeArchiveScanKey(message.url) || `tab_${message.tabId}`;
				if (scanAbortControllers[scanKey]) {
					try { scanAbortControllers[scanKey].abort(); } catch (e) {}
				}
				if (pendingUiBatches[scanKey] && pendingUiBatches[scanKey].timer) {
					clearTimeout(pendingUiBatches[scanKey].timer);
					delete pendingUiBatches[scanKey];
				}
				await ArchiveDB.deleteScan(scanKey);

				scanAbortControllers[scanKey] = new AbortController();
				data = createScanRecord(scanKey);
				data.tabId = message.tabId;
				data.pageHref = message.url;
				data.collectionIdentifier = message.collectionIdentifier || '';
				data.isSingleItem = message.isSingleItem || false;
				data.isSearch = message.isSearch || false;
				data.isUserProfile = message.isUserProfile || false;
				data.visibleIdentifiers = message.visibleIdentifiers || [];
				data.allParams = message.allParams || {};
				data.displayTitle = deriveScanDisplayTitle(data.collectionIdentifier, data.allParams, data.pageHref);

				scans[scanKey] = data;
				if (message.tabId != null) {
					tabScanMap[message.tabId] = scanKey;
				}

				await pruneOldScansIfNeeded();
				await persistScanState(scanKey, false);
				ensureKeepAlive();

				sendResponse({ started: true, scanKey });
				fetchAllItemIdentifiers(scanKey);
				break;
			}

			case 'stopFetching': {
				scanKey = resolveScanKeyFromMessage(message);
				if (scanKey && scans[scanKey]) {
					data = scans[scanKey];
					if (scanAbortControllers[scanKey]) {
						try { scanAbortControllers[scanKey].abort(); } catch (e) {}
					}
					data.stoppedByUser = true;
					data.scanDone = true;
					data.isFetchingIdentifiers = false;
					data.isProcessingArticles = false;
					flushPendingUiBatch(scanKey, true);
					await persistScanState(scanKey, true);
					sendMessageSafe({
						action: 'scanComplete',
						message: `Scan stopped by user. ${data.loop} items scanned • ${data.results.length} files found.`,
						scanKey,
						tabId: data.tabId,
						totalResults: data.results.length,
						totalScanned: data.loop,
						stopped: true
					});
				}
				sendResponse({ ok: true });
				break;
			}

			case 'clearScanState': {
				scanKey = resolveScanKeyFromMessage(message);
				if (scanKey) {
					await removeScan(scanKey);
				}
				sendResponse({ ok: true });
				break;
			}

			case 'deleteScan': {
				if (message.scanKey) {
					await removeScan(message.scanKey);
				}
				sendResponse({ ok: true, scans: listAllScanSummaries() });
				break;
			}

			case 'listScans': {
				sendResponse({ scans: listAllScanSummaries() });
				break;
			}

			case 'getResults': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				if (!data && message.tabId == null && Object.keys(scans).length > 0) {
					const all = listAllScanSummaries();
					if (all.length > 0) {
						scanKey = all[0].scanKey;
						data = scans[scanKey];
					}
				}
				if (data) {
					if (message.tabId != null) {
						tabScanMap[message.tabId] = scanKey;
						data.tabId = message.tabId;
					}
					if (!data.scanDone && !data.stoppedByUser) {
						resumeIncompleteScanIfNeeded(scanKey);
						ensureKeepAlive();
					}
					const sliceLimit = typeof message.limit === 'number' ? message.limit : 1500;
					const initialResults = data.results.slice(0, sliceLimit);
					sendResponse({
						exists: true,
						scanKey,
						tabId: data.tabId,
						pageHref: data.pageHref || '',
						collectionIdentifier: data.collectionIdentifier || '',
						displayTitle: data.displayTitle || '',
						isTxtImport: !!data.isTxtImport,
						folderModeOverride: data.folderModeOverride || null,
						results: initialResults,
						totalResults: data.results.length,
						extensions: data.extensions || [],
						scanDone: data.scanDone || false,
						stoppedByUser: data.stoppedByUser || false,
						isFetchingIdentifiers: data.isFetchingIdentifiers || false,
						isProcessingArticles: data.isProcessingArticles || false,
						current: data.loop || 0,
						max: data.max || 0,
						itemsWithFiles: data.itemsWithFiles || 0,
						itemsEmpty: data.itemsEmpty || 0,
						itemsFailed: data.itemsFailed || 0,
						downloadStatus: data.downloadStatus || DOWNLOAD_STATUS.unknown,
						isPaused: !!data.isPaused,
						scans: listAllScanSummaries()
					});
				} else {
					sendResponse({
						exists: false,
						results: [],
						totalResults: 0,
						extensions: [],
						scanDone: true,
						scans: listAllScanSummaries()
					});
				}
				break;
			}

			case 'getResultsSlice': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				if (data) {
					const offset = Math.max(0, message.offset || 0);
					const limit = Math.max(1, Math.min(3000, message.limit || 1500));
					sendResponse({
						scanKey,
						offset,
						totalResults: data.results.length,
						items: data.results.slice(offset, offset + limit)
					});
				} else {
					sendResponse({ scanKey: scanKey || '', offset: 0, totalResults: 0, items: [] });
				}
				break;
			}

			case 'getExtensions': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				sendResponse({ extensions: data ? data.extensions : [] });
				break;
			}

			case 'getProgress': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				if (data) {
					sendResponse({
						scanKey,
						current: data.loop || 0,
						max: data.max || 0,
						itemsWithFiles: data.itemsWithFiles || 0,
						itemsEmpty: data.itemsEmpty || 0,
						itemsFailed: data.itemsFailed || 0,
						totalDiscovered: data.results.length,
						scanDone: data.scanDone || false,
						isFetchingIdentifiers: data.isFetchingIdentifiers || false
					});
				} else {
					sendResponse({ current: 0, max: 0, totalDiscovered: 0, scanDone: true });
				}
				break;
			}

			case 'getSettings': {
				const settings = await loadSettings();
				const driveAuth = typeof getStoredDriveAuth === 'function' ? await getStoredDriveAuth() : null;
				const redirectUrl = typeof getDriveRedirectUrl === 'function' ? getDriveRedirectUrl() : '';
				sendResponse({ settings, driveAuth, redirectUrl });
				break;
			}

			case 'saveSettings': {
				const incoming = message.settings || {};
				cachedSettings = { ...cachedSettings, ...incoming };
				if (typeof chrome !== 'undefined' && chrome.storage) {
					await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: cachedSettings });
				}
				sendResponse({ ok: true, settings: cachedSettings });
				break;
			}

			case 'driveStatus': {
				const settings = await loadSettings();
				const driveAuth = typeof getStoredDriveAuth === 'function' ? await getStoredDriveAuth() : null;
				const redirectUrl = typeof getDriveRedirectUrl === 'function' ? getDriveRedirectUrl() : '';
				const valid = !!(driveAuth && driveAuth.accessToken && driveAuth.expiresAt > Date.now() + 30000);
				sendResponse({
					connected: valid,
					hasToken: !!(driveAuth && driveAuth.accessToken),
					auth: driveAuth,
					redirectUrl,
					hasClientId: !!(settings.googleClientId && settings.googleClientId.trim())
				});
				break;
			}

			case 'driveConnect': {
				try {
					const settings = await loadSettings();
					const clientId = (message.clientId || settings.googleClientId || '').trim();
					if (!clientId) {
						sendResponse({ ok: false, error: 'Please enter a Google OAuth Client ID first.' });
						break;
					}
					if (message.clientId && message.clientId.trim() !== settings.googleClientId) {
						cachedSettings.googleClientId = clientId;
						if (chrome.storage) {
							await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: cachedSettings });
						}
					}
					const auth = await launchGoogleOAuth(clientId, true);
					sendResponse({ ok: true, auth });
				} catch (err) {
					sendResponse({ ok: false, error: err.message || 'Google Drive sign-in failed.' });
				}
				break;
			}

			case 'driveDisconnect': {
				try {
					if (typeof disconnectDriveAuth === 'function') {
						await disconnectDriveAuth();
					}
					sendResponse({ ok: true });
				} catch (err) {
					sendResponse({ ok: false, error: err.message });
				}
				break;
			}

			case 'startDownload': {
				scanKey = resolveScanKeyFromMessage(message);
				const target = message.target === 'drive' ? 'drive' : 'local';
				if (!scanKey || !scans[scanKey]) {
					sendResponse({ ok: false, error: 'Scan session not found.' });
					break;
				}
				const settings = await loadSettings();
				if (target === 'drive') {
					if (!settings.googleClientId || !settings.googleClientId.trim()) {
						sendResponse({ ok: false, needsSetup: true, error: 'Configure Google OAuth Client ID in Settings first.' });
						break;
					}
					try {
						await ensureValidDriveToken(settings.googleClientId, true);
					} catch (authErr) {
						sendResponse({ ok: false, needsAuth: true, error: authErr.message });
						break;
					}
				}
				startDownload(scanKey, message.data, target);
				ensureKeepAlive();
				sendResponse({ ok: true, target });
				break;
			}

			case 'getDownloadProgress': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				const allItems = data && Array.isArray(data.downloadProgressData) ? data.downloadProgressData : [];
				const summary = {
					total: allItems.length,
					completed: 0,
					inProgress: 0,
					paused: 0,
					failed: 0,
					ready: 0
				};
				let visibleItems = allItems;
				if (allItems.length > 0) {
					const active = [];
					const failed = [];
					const ready = [];
					const completed = [];
					for (let i = 0; i < allItems.length; i++) {
						const it = allItems[i];
						if (it.state === STATE.completed) {
							summary.completed++;
							if (allItems.length > 250) {
								completed.push(it);
								if (completed.length > 60) completed.shift();
							}
						} else if (it.state === STATE.in_progress || it.state === STATE.starting) {
							summary.inProgress++;
							active.push(it);
						} else if (it.state === STATE.paused) {
							summary.paused++;
							active.push(it);
						} else if (it.state === STATE.interrupted || it.state === STATE.canceled) {
							summary.failed++;
							if (failed.length < 100) failed.push(it);
						} else {
							summary.ready++;
							if (ready.length < 50) ready.push(it);
						}
					}
					if (allItems.length > 250) {
						visibleItems = [...active, ...failed, ...ready, ...completed.reverse()];
					}
				}
				sendResponse({
					progress: visibleItems,
					summary,
					isPaused: data ? !!data.isPaused : false,
					status: data ? data.downloadStatus : DOWNLOAD_STATUS.unknown
				});
				break;
			}

			case 'getDownloadErrorUrls': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				const list = data && Array.isArray(data.downloadProgressData) ? data.downloadProgressData : [];
				const urls = [];
				for (let i = 0; i < list.length; i++) {
					if (list[i].state === STATE.interrupted || list[i].state === STATE.canceled) {
						urls.push(list[i].url);
					}
				}
				sendResponse({ urls });
				break;
			}

			case 'getDownloadStatus': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				sendResponse({
					status: data ? data.downloadStatus : DOWNLOAD_STATUS.unknown,
					isPaused: data ? !!data.isPaused : false
				});
				break;
			}

			case 'retryFailedDownloads': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				let retriedCount = 0;
				if (data && data.downloadProgressData) {
					data.dlCursor = 0;
					data.downloadProgressData.forEach(item => {
						if (item.state === STATE.interrupted || item.state === STATE.canceled) {
							if (item.state === STATE.canceled) {
								item.driveUploadUrl = null;
							}
							item.state = STATE.ready;
							item.id = 0;
							item.errorMsg = null;
							retriedCount++;
						}
					});
					if (retriedCount > 0) {
						data.downloadStatus = DOWNLOAD_STATUS.started;
						data.isPaused = false;
						startDownloadMonitor(scanKey);
						_checkDownloads(scanKey);
						ensureKeepAlive();
						schedulePersistScan(scanKey, false);
					}
				}
				sendResponse({ count: retriedCount });
				break;
			}

			case 'pauseDownloads': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				if (data) {
					data.isPaused = true;
					if (data.downloadProgressData) {
						data.downloadProgressData.forEach(item => {
							if (item.state === STATE.in_progress || item.state === STATE.starting) {
								if (item.target === 'drive') {
									if (typeof abortDriveTask === 'function') abortDriveTask(item);
									item.state = STATE.paused;
								} else if (item.id) {
									try {
										chrome.downloads.pause(item.id, () => {
											if (chrome.runtime.lastError) {}
										});
										item.state = STATE.paused;
									} catch (e) {}
								}
							}
						});
					}
					schedulePersistScan(scanKey, false);
				}
				sendResponse({ success: true });
				break;
			}

			case 'resumeDownloads': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				if (data) {
					data.isPaused = false;
					if (data.downloadProgressData) {
						data.downloadProgressData.forEach(item => {
							if (item.state === STATE.paused) {
								if (item.target === 'drive') {
									item.state = STATE.ready;
								} else if (item.id) {
									try {
										chrome.downloads.resume(item.id, () => {
											if (chrome.runtime.lastError) {}
										});
										item.state = STATE.in_progress;
									} catch (e) {}
								}
							}
						});
					}
					startDownloadMonitor(scanKey);
					_checkDownloads(scanKey);
					ensureKeepAlive();
					schedulePersistScan(scanKey, false);
				}
				sendResponse({ success: true });
				break;
			}

			case 'cancelDownloads': {
				scanKey = resolveScanKeyFromMessage(message);
				data = scanKey ? scans[scanKey] : null;
				if (data) {
					data.isPaused = false;
					if (data.interval) {
						clearInterval(data.interval);
						data.interval = null;
					}
					if (data.downloadProgressData) {
						data.downloadProgressData.forEach(item => {
							if (item.state === STATE.in_progress || item.state === STATE.paused || item.state === STATE.starting) {
								if (item.target === 'drive') {
									if (typeof abortDriveTask === 'function') abortDriveTask(item);
									item.driveUploadUrl = null;
								} else if (item.id) {
									try {
										chrome.downloads.cancel(item.id, () => {
											if (chrome.runtime.lastError) {}
										});
									} catch (e) {}
								}
							}
							if (item.state !== STATE.completed) {
								item.state = STATE.canceled;
							}
						});
					}
					data.downloadStatus = DOWNLOAD_STATUS.canceled;
					schedulePersistScan(scanKey, false);
				}
				sendResponse({ success: true });
				break;
			}

			case 'resetStatus': {
				scanKey = resolveScanKeyFromMessage(message);
				if (scanKey && scans[scanKey]) {
					scans[scanKey].downloadStatus = DOWNLOAD_STATUS.unknown;
					schedulePersistScan(scanKey, false);
				}
				sendResponse({ ok: true });
				break;
			}
		}
	})();
	return true;
});
}

// Keep scans alive across tab navigation/scroll/close!
// Only update tabScanMap if the tab moves to a different Archive.org scanKey.
if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.onUpdated) {
chrome.tabs.onUpdated.addListener(async function (tabId, change, tab) {
	const rawUrl = change.url || (tab && tab.url) || '';
	if (!rawUrl) return;
	await ensureInitialized();

	if (!rawUrl.includes('archive.org')) {
		return;
	}
	const newKey = normalizeArchiveScanKey(rawUrl);
	if (newKey && scans[newKey]) {
		tabScanMap[tabId] = newKey;
		scans[newKey].tabId = tabId;
	} else if (tabScanMap[tabId] && tabScanMap[tabId] !== newKey) {
		delete tabScanMap[tabId];
	}
});
}

if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.onRemoved) {
chrome.tabs.onRemoved.addListener((tabId) => {
	// Never cancel or delete active scans when a tab closes; just unbind tabId
	delete tabScanMap[tabId];
});
}

// ============================================================================
// Archive.org Search & Facet Query Builder
// ============================================================================

const LANGUAGE_CODES = {
	'japanese': 'jpn',
	'middle dutch': 'dum',
	'dutch': 'dut',
	'turkish': 'tur',
	'ottoman turkish': 'ota',
	'english': 'eng',
	'german': 'ger',
	'french': 'fre',
	'spanish': 'spa',
	'italian': 'ita',
	'russian': 'rus',
	'arabic': 'ara',
	'chinese': 'chi',
	'portuguese': 'por',
	'latin': 'lat',
	'greek': 'gre',
	'hebrew': 'heb',
	'persian': 'per',
	'swedish': 'swe',
	'polish': 'pol',
	'korean': 'kor',
	'hindi': 'hin',
	'slavic': 'sla',
	'ukrainian': 'ukr',
	'czech': 'cze',
	'bulgarian': 'bul',
	'serbian': 'srp',
	'croatian': 'hrv',
	'belarusian': 'bel',
	'slovak': 'slo',
	'slovenian': 'slv',
	'romanian': 'rum',
	'hungarian': 'hun',
	'armenian': 'arm',
	'georgian': 'geo',
	'yiddish': 'yid',
	'sanskrit': 'san',
	'urdu': 'urd',
	'bengali': 'ben',
	'thai': 'tha',
	'vietnamese': 'vie',
	'indonesian': 'ind',
	'malay': 'may'
};

function formatFacetValue(field, val) {
	// Preserve Solr range queries such as [1980 TO 1990] or [1980 TO *]
	if (/^\[.+\s+TO\s+.+\]$/i.test(val)) {
		return `${field}:${val}`;
	}
	const safeVal = val.replace(/"/g, '\\"');
	if (field === 'language') {
		const iso = LANGUAGE_CODES[val.toLowerCase()];
		if (iso) return `(language:"${safeVal}" OR language:${iso})`;
		return `language:"${safeVal}"`;
	}
	return `${field}:"${safeVal}"`;
}

function buildFacetQuery(rawFilters, collectionIdentifier) {
	if (!rawFilters) return '';
	const filterList = Array.isArray(rawFilters) ? rawFilters : [rawFilters];
	const includedGroups = {};
	const excludedClauses = [];
	const freeTexts = [];

	filterList.forEach(f => {
		if (!f) return;
		let clean = String(f).trim();
		let isNegated = false;
		if (clean.startsWith('-')) {
			isNegated = true;
			clean = clean.substring(1).trim();
		}

		const m = clean.match(/^([^:]+):"(.+)"$/) || clean.match(/^([^:]+):'(.+)'$/) || clean.match(/^([^:]+):(.+)$/);
		if (m) {
			const field = m[1].trim();
			const val = m[2].replace(/^['"]+|['"]+$/g, '').trim();

			if (!isNegated && field === 'mediatype' && val.toLowerCase() === (collectionIdentifier || '').toLowerCase() &&
				!filterList.some(x => x.includes('mediatype:') && x.toLowerCase() !== clean.toLowerCase())) {
				return;
			}

			if (isNegated) {
				excludedClauses.push(`NOT ${formatFacetValue(field, val)}`);
			} else {
				if (!includedGroups[field]) includedGroups[field] = [];
				if (!includedGroups[field].includes(val)) includedGroups[field].push(val);
			}
		} else if (clean) {
			const safeText = `"${clean.replace(/"/g, '\\"')}"`;
			if (isNegated) {
				excludedClauses.push(`NOT ${safeText}`);
			} else if (!freeTexts.includes(safeText)) {
				freeTexts.push(safeText);
			}
		}
	});

	const clauseParts = [];

	for (const [field, values] of Object.entries(includedGroups)) {
		if (values.length === 1) {
			clauseParts.push(formatFacetValue(field, values[0]));
		} else {
			const orItems = values.map(val => formatFacetValue(field, val));
			clauseParts.push(`(${orItems.join(' OR ')})`);
		}
	}

	if (freeTexts.length > 0) {
		clauseParts.push(`(${freeTexts.join(' OR ')})`);
	}

	excludedClauses.forEach(c => clauseParts.push(c));

	return clauseParts.join(' AND ');
}

function buildSearchTextClause(rawQuery) {
	const qVal = String(rawQuery || '').trim();
	if (!qVal) return '';
	// If it already uses Solr syntax (field:value, parens, quotes, boolean ops), pass cleanly
	if (/[:()"[\]]|\b(AND|OR|NOT)\b/.test(qVal)) {
		return `(${qVal})`;
	}
	return `("${qVal}" OR ${qVal})`;
}

// ============================================================================
// Item Discovery (Preserves original query accuracy + reliable @profile fallback)
// ============================================================================

async function resolveUploaderFromIdentifiers(identifiers, signal) {
	if (!identifiers || identifiers.length === 0) return null;
	for (const id of identifiers) {
		if (!id || id.startsWith('fav-') || id.startsWith('@')) continue;
		if (signal && signal.aborted) return null;
		try {
			const metaResp = await fetchWithTimeout(`https://archive.org/metadata/${encodeURIComponent(id)}`, {}, 10000, signal);
			if (!metaResp.ok) continue;
			const metaData = await metaResp.json();
			const md = metaData && metaData.metadata;
			if (!md || md.mediatype === 'collection') continue;
			const uploader = md.uploader;
			if (uploader && uploader !== 'user-admin@archive.org') {
				return uploader;
			}
		} catch (e) {}
	}
	return null;
}

async function resolveProfileFromPageProduction(cleanHandle, signal) {
	try {
		const apiUrl = `https://archive.org/services/search/beta/page_production/?page_type=account_details&page_target=@${encodeURIComponent(cleanHandle)}&hits_per_page=10&page=1`;
		const resp = await fetchWithTimeout(apiUrl, {}, 12000, signal);
		if (!resp.ok) return null;
		const json = await resp.json();
		const uploads = json && json.response && json.response.body &&
			json.response.body.page_elements && json.response.body.page_elements.uploads;
		const hits = uploads && uploads.hits && Array.isArray(uploads.hits.hits) ? uploads.hits.hits : [];
		const ids = hits.map(h => h && h.fields && h.fields.identifier).filter(Boolean);
		const totalUploads = uploads && uploads.hits && typeof uploads.hits.total === 'number' ? uploads.hits.total : ids.length;
		return { ids, totalUploads };
	} catch (e) {
		return null;
	}
}

function formatPageProdSort(sortStr) {
	if (!sortStr) return [];
	const list = Array.isArray(sortStr) ? sortStr : [sortStr];
	return list.map(s => {
		const trimmed = String(s || '').trim();
		if (!trimmed) return '';
		if (trimmed.includes(':')) return trimmed;
		if (trimmed.startsWith('-')) return `${trimmed.slice(1)}:desc`;
		if (trimmed.startsWith('+')) return `${trimmed.slice(1)}:asc`;
		return `${trimmed}:asc`;
	}).filter(Boolean);
}

function buildPageProductionConfig(data) {
	const params = data.allParams || {};
	const isGlobalSearch = !data.isUserProfile && (
		!data.collectionIdentifier ||
		data.collectionIdentifier === 'search' ||
		data.collectionIdentifier === 'search.php' ||
		(data.pageHref && data.pageHref.includes('/search'))
	);

	let pageType = 'collection_details';
	let pageTarget = data.collectionIdentifier || '';
	let accountTab = 'uploads';

	if (data.isUserProfile) {
		const cleanHandle = data.collectionIdentifier.replace(/^@/, '');
		const rawTab = (params.tab || 'uploads').toLowerCase();
		if (rawTab === 'favorites') {
			// Favorites collection supports full pagination + sidebar filters as collection_details
			pageType = 'collection_details';
			pageTarget = `fav-${cleanHandle}`;
		} else {
			pageType = 'account_details';
			pageTarget = data.collectionIdentifier;
			if (rawTab === 'collections') accountTab = 'collections';
			else if (rawTab === 'web-archives' || rawTab === 'web_archives') accountTab = 'web_archives';
			else if (rawTab === 'reviews') accountTab = 'reviews';
			else accountTab = 'uploads';
		}
	} else if (isGlobalSearch) {
		pageType = 'search_results';
		pageTarget = null;
	}

	const queryParts = [];
	const rawQuery = params.query || params.q;
	if (rawQuery) {
		queryParts.push(String(rawQuery).trim());
	}

	const filterMap = {};
	const rawFilters = params['and[]'] || params['and'];
	if (rawFilters) {
		const list = Array.isArray(rawFilters) ? rawFilters : [rawFilters];
		list.forEach(f => {
			if (!f) return;
			let clean = String(f).trim();
			let neg = false;
			if (clean.startsWith('-')) {
				neg = true;
				clean = clean.slice(1).trim();
			}
			const m = clean.match(/^([^:]+):"(.+)"$/) || clean.match(/^([^:]+):'(.+)'$/) || clean.match(/^([^:]+):(.+)$/);
			if (m) {
				const field = m[1].trim();
				const val = m[2].replace(/^['"]+|['"]+$/g, '').trim();
				if (/^\[.+\s+TO\s+.+\]$/i.test(val)) {
					const clause = `${field}:${val}`;
					queryParts.push(neg ? `NOT ${clause}` : clause);
				} else {
					if (!filterMap[field]) filterMap[field] = {};
					filterMap[field][val] = neg ? 'exc' : 'inc';
				}
			} else if (clean) {
				const clause = `"${clean.replace(/"/g, '\\"')}"`;
				queryParts.push(neg ? `NOT ${clause}` : clause);
			}
		});
	}

	const sorts = formatPageProdSort(params['sort[]'] || params['sort']);
	if (sorts.length === 0) {
		sorts.push('addeddate:desc', 'identifier:asc');
	} else if (!sorts.some(s => s.startsWith('identifier:'))) {
		sorts.push('identifier:asc');
	}

	return {
		pageType,
		pageTarget,
		accountTab,
		userQuery: queryParts.join(' AND '),
		filterMap,
		sorts
	};
}

async function resolveFallbackSearchQuery(data, signal) {
	if (data.searchQuery) return data.searchQuery;
	const isTopLevel = TOP_LEVEL_MEDIATYPES.has(data.collectionIdentifier);
	const rawQ = data.allParams.query || data.allParams.q;
	let fallbackQuery = '';

	if (data.isUserProfile) {
		const cleanHandle = data.collectionIdentifier.replace(/^@/, '');
		if (data.allParams && data.allParams.tab === 'favorites') {
			fallbackQuery = `collection:(fav-${cleanHandle})`;
		} else {
			const prodInfo = await resolveProfileFromPageProduction(cleanHandle, signal);
			let uploader = prodInfo && prodInfo.ids.length > 0 ? await resolveUploaderFromIdentifiers(prodInfo.ids, signal) : null;
			if (!uploader && !(signal && signal.aborted)) {
				uploader = await resolveUploaderFromIdentifiers(data.visibleIdentifiers, signal);
			}
			if (uploader) fallbackQuery = `uploader:("${uploader}")`;
			else fallbackQuery = `(uploader:"${data.collectionIdentifier}" OR uploader:"${cleanHandle}" OR creator:"${cleanHandle}")`;
		}
	} else if (isTopLevel) {
		fallbackQuery = `mediatype:(${data.collectionIdentifier})`;
		if (rawQ) fallbackQuery = `(${fallbackQuery}) AND ${buildSearchTextClause(rawQ)}`;
	} else {
		const hasCollection = data.collectionIdentifier &&
			data.collectionIdentifier !== 'search' &&
			data.collectionIdentifier !== 'search.php' &&
			!data.pageHref.includes('/search');
		if (rawQ && hasCollection) {
			fallbackQuery = `collection:(${data.collectionIdentifier}) AND ${buildSearchTextClause(rawQ)}`;
		} else if (rawQ) {
			fallbackQuery = buildSearchTextClause(rawQ);
		} else if (data.collectionIdentifier) {
			fallbackQuery = `collection:(${data.collectionIdentifier})`;
		}
	}

	const filters = data.allParams['and[]'] || data.allParams['and'];
	const facetQuery = buildFacetQuery(filters, data.collectionIdentifier);
	if (facetQuery) {
		fallbackQuery = fallbackQuery ? `(${fallbackQuery}) AND (${facetQuery})` : facetQuery;
	}
	data.searchQuery = fallbackQuery;
	return fallbackQuery;
}

const fetchAllItemIdentifiers = async (scanKey) => {
	const data = scans[scanKey];
	if (!data) {
		console.error('Data not found for scanKey:', scanKey);
		return;
	}
	const signal = scanAbortControllers[scanKey] ? scanAbortControllers[scanKey].signal : null;
	const isTopLevel = TOP_LEVEL_MEDIATYPES.has(data.collectionIdentifier);
	const hasFilterParams = data.allParams && (data.allParams['and[]'] || data.allParams['and'] || data.allParams.query || data.allParams.q);

	// Search Page, User Profile, Top-Level category, or Filtered collection: fire page_production at t=0ms!
	if (data.isSearch || data.isUserProfile || isTopLevel || hasFilterParams) {
		data.searchQuery = '';
		data.searchSortStr = data.allParams['sort[]'] || data.allParams['sort'] || null;
		data.pageProdConfig = buildPageProductionConfig(data);
		data.searchEngine = 'page_production';
		data.nextSearchPage = 1;

		performPageProductionSearch(scanKey, data.pageProdConfig, 1);
		return;
	}

	// Normal Collection/Item flow
	let meta = await fetchItemMetadataWithFallback(data.collectionIdentifier, data.collectionIdentifier, 3, 25000, signal);
	if (!meta) {
		if (signal && signal.aborted) return;
		sendMessageSafe({ action: 'error', message: 'Could not fetch collection/item information.', scanKey, tabId: data.tabId });
		data.scanDone = true;
		persistScanState(scanKey, false);
		return;
	}

	const mediatype = meta.metadata && meta.metadata.mediatype ? meta.metadata.mediatype : null;

	if (mediatype === 'collection') {
		const query = `collection:(${data.collectionIdentifier})`;
		const sortStr = data.allParams['sort[]'] || data.allParams['sort'] || null;
		data.searchQuery = query;
		data.searchSortStr = sortStr;
		data.pageProdConfig = buildPageProductionConfig(data);
		data.searchEngine = 'page_production';
		data.nextSearchPage = 1;
		performPageProductionSearch(scanKey, data.pageProdConfig, 1);
	} else {
		const results = extractResultsFromMetadata(
			meta,
			scanKey,
			`https://archive.org/details/${data.collectionIdentifier}`,
			(meta.metadata && meta.metadata.title) || data.collectionIdentifier
		);

		if (results.length === 0) {
			data.scanDone = true;
			data.itemsEmpty = 1;
			await persistScanState(scanKey, false);
			sendMessageSafe({
				action: 'scanComplete',
				message: 'No downloadable files found.',
				scanKey,
				tabId: data.tabId,
				totalResults: 0,
				totalScanned: 0,
				itemsWithFiles: 0,
				itemsEmpty: 1,
				itemsFailed: 0
			});
			return;
		}

		results.forEach(res => pushResultToScan(data, res));
		data.max = results.length;
		data.loop = results.length;
		data.itemsWithFiles = 1;
		data.scanDone = true;
		updateExtensionPercentages(scanKey);
		await persistScanState(scanKey, true);

		sendMessageSafe({
			action: 'scanBatchUpdate',
			message: `Scan completed! ${results.length} files found.`,
			scanKey,
			tabId: data.tabId,
			startIndex: 0,
			newResults: results,
			current: results.length,
			max: results.length,
			itemsWithFiles: 1,
			itemsEmpty: 0,
			itemsFailed: 0,
			totalDiscovered: results.length,
			extensions: data.extensions
		});

		sendMessageSafe({
			action: 'scanComplete',
			message: `Scan completed! ${results.length} files found.`,
			scanKey,
			tabId: data.tabId,
			totalResults: results.length,
			totalScanned: results.length,
			itemsWithFiles: 1,
			itemsEmpty: 0,
			itemsFailed: 0,
			extensions: data.extensions
		});
	}
};

// ============================================================================
// Archive.org Native page_production Search (1:1 accurate facet/filter matching)
// ============================================================================

const backfillMissingFromAdvancedSearch = async (scanKey, data, seenIds, signal) => {
	const pageSize = 1000;
	let page = 1;
	let expectedMax = data.searchTotalFound || 0;
	try {
		while (!data.scanDone && !data.stoppedByUser && !(signal && signal.aborted)) {
			let apiUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(data.searchQuery)}&fl[]=identifier,title&rows=${pageSize}&page=${page}&output=json`;
			if (data.searchSortStr) {
				if (Array.isArray(data.searchSortStr)) {
					data.searchSortStr.forEach(s => apiUrl += `&sort[]=${encodeURIComponent(s)}`);
				} else {
					apiUrl += `&sort[]=${encodeURIComponent(data.searchSortStr)}`;
				}
			} else {
				apiUrl += '&sort[]=addeddate+desc&sort[]=identifier+asc';
			}

			const resp = await fetchWithTimeout(apiUrl, {}, 20000, signal);
			if (!resp.ok) break;
			const json = await resp.json();
			const docs = (json && json.response && json.response.docs) || [];
			const numFound = (json && json.response && json.response.numFound) || 0;
			if (expectedMax === 0 && numFound > 0) expectedMax = numFound;

			const added = [];
			for (let i = 0; i < docs.length; i++) {
				const id = docs[i] && docs[i].identifier;
				if (id && !seenIds.has(id)) {
					seenIds.add(id);
					added.push({
						id,
						url: `https://archive.org/details/${id}`,
						title: docs[i].title || id
					});
				}
			}
			if (added.length > 0) {
				data.articles.push(...added);
				data.max = Math.max(data.max, data.articles.length);
				schedulePersistScan(scanKey, false);
			}
			if (docs.length < pageSize || (numFound > 0 && page * pageSize >= numFound) || page >= 25) {
				break;
			}
			page++;
			await sleep(60);
		}
	} catch (e) {
		if (!(signal && signal.aborted)) {
			console.warn('advancedsearch backfill skipped:', e.message);
		}
	}
};

const performPageProductionSearch = async (scanKey, cfg, startPage = 1) => {
	const data = scans[scanKey];
	if (!data || data.isFetchingIdentifiers) return;

	const signal = scanAbortControllers[scanKey] ? scanAbortControllers[scanKey].signal : null;
	data.isFetchingIdentifiers = true;
	let page = startPage;
	let totalFound = data.searchTotalFound || 0;
	let currentDelay = 0;
	const pageSize = 1000;
	const seenIds = new Set(data.articles.map(a => a.id || (a.url && a.url.split('/details/')[1]) || a.title));
	let fellBackToAdvanced = false;
	let transientPageRetries = 0;

	const buildPageProdUrl = (pageNum) => {
		const api = new URL('https://archive.org/services/search/beta/page_production/');
		api.searchParams.set('page_type', cfg.pageType);
		if (cfg.pageTarget) api.searchParams.set('page_target', cfg.pageTarget);
		api.searchParams.set('hits_per_page', String(pageSize));
		api.searchParams.set('page', String(pageNum));
		if (cfg.userQuery) api.searchParams.set('user_query', cfg.userQuery);
		if (cfg.filterMap && Object.keys(cfg.filterMap).length > 0) {
			api.searchParams.set('filter_map', JSON.stringify(cfg.filterMap));
		}
		if (cfg.sorts && cfg.sorts.length > 0) {
			cfg.sorts.forEach(s => api.searchParams.append('sort', s));
		}
		return api.toString();
	};

	const parseHitsObj = (json) => {
		const resp = json && json.response;
		if (!resp || resp.error) {
			throw new Error((resp && resp.error && resp.error.message) || 'page_production API error');
		}
		const body = resp.body || {};
		let hitsObj = body.hits;
		if (!hitsObj && body.page_elements) {
			const elem = body.page_elements[cfg.accountTab || 'uploads'] || body.page_elements.uploads;
			hitsObj = elem && elem.hits;
		}
		if (!hitsObj) throw new Error('Missing hits in page_production response');
		return hitsObj;
	};

	try {
		do {
			if (data.scanDone || data.stoppedByUser || (signal && signal.aborted)) break;

			try {
				const response = await fetchWithTimeout(buildPageProdUrl(page), {}, 25000, signal);
				if (response.status === 429 || response.status >= 500) {
					transientPageRetries++;
					if (transientPageRetries <= 5) {
						currentDelay = Math.min(10000, Math.max(1000, (currentDelay || 500) * 2));
						sendMessageSafe({
							action: 'updateProgress',
							message: `Rate limited / server busy (HTTP ${response.status}). Waiting ${Math.round(currentDelay / 1000)}s...`,
							scanKey,
							tabId: data.tabId
						});
						await sleep(currentDelay);
						continue;
					}
					throw new Error(`page_production HTTP ${response.status}`);
				}

				const txt = await response.text();
				if (!response.ok || !txt.startsWith('{')) {
					throw new Error(`page_production HTTP ${response.status}`);
				}

				transientPageRetries = 0;
				currentDelay = 0;
				const hitsObj = parseHitsObj(JSON.parse(txt));

				if (page === 1 || totalFound === 0) {
					totalFound = typeof hitsObj.total === 'number' ? hitsObj.total : 0;
					data.searchTotalFound = totalFound;
					data.max = totalFound;
					if (totalFound === 0) {
						data.scanDone = true;
						data.isFetchingIdentifiers = false;
						await persistScanState(scanKey, false);
						sendMessageSafe({
							action: 'scanComplete',
							message: 'No items found.',
							scanKey,
							tabId: data.tabId,
							totalResults: 0,
							totalScanned: 0,
							itemsWithFiles: 0,
							itemsEmpty: 0,
							itemsFailed: 0
						});
						return;
					}
				}

				const rawHits = Array.isArray(hitsObj.hits) ? hitsObj.hits : [];
				const newArticles = [];
				for (let i = 0; i < rawHits.length; i++) {
					const fields = rawHits[i] && rawHits[i].fields;
					const id = fields && fields.identifier;
					if (id && !seenIds.has(id)) {
						seenIds.add(id);
						newArticles.push({
							id,
							url: `https://archive.org/details/${id}`,
							title: fields.title || id
						});
					}
				}

				if (rawHits.length === 0) break;
				if (newArticles.length > 0) {
					data.articles.push(...newArticles);
				}

				data.nextSearchPage = page + 1;
				data.max = Math.max(totalFound, data.articles.length);

				if (!data.isProcessingArticles && !data.scanDone && !data.stoppedByUser) {
					startProcessingArticles(scanKey);
				}

				if (data.loop === 0) {
					sendMessageSafe({
						action: 'updateProgress',
						message: `Discovered ${data.articles.length} / ${totalFound} items...`,
						scanKey,
						tabId: data.tabId,
						current: data.loop,
						max: data.max,
						itemsWithFiles: data.itemsWithFiles,
						itemsEmpty: data.itemsEmpty,
						itemsFailed: data.itemsFailed,
						totalDiscovered: data.results.length
					});
				}

				page++;
				// Fetch remaining pages in waves of 3 when multi-page (>1000 items)
				if (totalFound > data.articles.length && rawHits.length >= pageSize) {
					const totalPages = Math.min(25, Math.ceil(totalFound / pageSize));
					while (page <= totalPages && data.articles.length < totalFound && !data.scanDone && !data.stoppedByUser && !(signal && signal.aborted)) {
						const wave = [];
						for (let w = 0; w < 3 && page <= totalPages; w++, page++) {
							wave.push(page);
						}
						const waveResults = await Promise.all(wave.map(async (wp) => {
							for (let attempt = 0; attempt < 3; attempt++) {
								const r = await fetchWithTimeout(buildPageProdUrl(wp), {}, 25000, signal);
								if (r.status === 429 || r.status >= 500) {
									await sleep(1000 * (attempt + 1));
									continue;
								}
								if (!r.ok) return [];
								const t = await r.text();
								if (!t.startsWith('{')) return [];
								const h = parseHitsObj(JSON.parse(t));
								return Array.isArray(h.hits) ? h.hits : [];
							}
							return [];
						}));
						let waveEmpty = true;
						for (const list of waveResults) {
							if (list.length > 0) waveEmpty = false;
							for (let i = 0; i < list.length; i++) {
								const fields = list[i] && list[i].fields;
								const id = fields && fields.identifier;
								if (id && !seenIds.has(id)) {
									seenIds.add(id);
									data.articles.push({ id, url: `https://archive.org/details/${id}`, title: fields.title || id });
								}
							}
						}
						data.nextSearchPage = page;
						if (waveEmpty) break;
					}
					break;
				}
			} catch (err) {
				if (signal && signal.aborted) return;
				console.warn('page_production failed, falling back to advancedsearch:', err.message);
				if (page === 1 && data.articles.length === 0) {
					await resolveFallbackSearchQuery(data, signal);
					if (data.searchQuery) {
						fellBackToAdvanced = true;
						data.searchEngine = 'advancedsearch';
						data.isFetchingIdentifiers = false;
						performAdvancedSearch(scanKey, data.searchQuery, 1, data.searchSortStr);
						return;
					}
				}
				break;
			}
		} while (data.articles.length < totalFound && !data.scanDone && !data.stoppedByUser && !(signal && signal.aborted));

		// Safety backfill only when totalFound exceeded discovered IDs
		if (!fellBackToAdvanced && !data.scanDone && !data.stoppedByUser && !(signal && signal.aborted) &&
			totalFound > 0 && data.articles.length < totalFound && totalFound <= 25000) {
			await resolveFallbackSearchQuery(data, signal);
			if (data.searchQuery) {
				await backfillMissingFromAdvancedSearch(scanKey, data, seenIds, signal);
			}
		}
	} finally {
		if (!fellBackToAdvanced) {
			data.isFetchingIdentifiers = false;
		}
	}

	if (fellBackToAdvanced) return;

	data.max = data.articles.length;
	schedulePersistScan(scanKey, false);

	if (data.articles.length === 0 && !data.scanDone && !(signal && signal.aborted)) {
		data.scanDone = true;
		await persistScanState(scanKey, false);
		sendMessageSafe({
			action: 'scanComplete',
			message: 'No items found.',
			scanKey,
			tabId: data.tabId,
			totalResults: 0,
			totalScanned: 0,
			itemsWithFiles: 0,
			itemsEmpty: 0,
			itemsFailed: 0
		});
		return;
	}

	if (data.articles.length > 0 && !data.isProcessingArticles && !data.scanDone && !data.stoppedByUser && !(signal && signal.aborted)) {
		startProcessingArticles(scanKey);
	}
};

// ============================================================================
// Pipelined Advanced Search + Batched UI Push + Adaptive Concurrency Workers
// ============================================================================

const performAdvancedSearch = async (scanKey, query, startPage = 1, sortStr = null) => {
	const data = scans[scanKey];
	if (!data || data.isFetchingIdentifiers) return;

	const signal = scanAbortControllers[scanKey] ? scanAbortControllers[scanKey].signal : null;
	data.isFetchingIdentifiers = true;
	let page = startPage;
	let totalFetched = data.articles.length;
	let totalFound = data.searchTotalFound || 0;
	let currentDelay = 60;
	const pageSize = 1000;

	try {
		do {
			if (data.scanDone || data.stoppedByUser || (signal && signal.aborted)) break;

			let apiUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}&fl[]=identifier,title&rows=${pageSize}&page=${page}&output=json`;
			if (sortStr) {
				if (Array.isArray(sortStr)) {
					sortStr.forEach(s => apiUrl += `&sort[]=${encodeURIComponent(s)}`);
				} else {
					apiUrl += `&sort[]=${encodeURIComponent(sortStr)}`;
				}
			}

			try {
				const response = await fetchWithTimeout(apiUrl, {}, 20000, signal);
				if (!response.ok) {
					if (response.status === 429 || response.status === 503) {
						currentDelay = Math.min(10000, Math.max(1000, currentDelay * 2));
						sendMessageSafe({
							action: 'updateProgress',
							message: `Rate limited. Waiting ${Math.round(currentDelay / 1000)}s before retry...`,
							scanKey,
							tabId: data.tabId
						});
						await sleep(currentDelay);
						continue;
					}
					throw new Error(`HTTP ${response.status}`);
				}

				currentDelay = 60;
				const apiData = await response.json();
				const resp = apiData && apiData.response;
				if (!resp) throw new Error('Malformed search response');

				if (page === 1 || totalFound === 0) {
					totalFound = resp.numFound || 0;
					data.searchTotalFound = totalFound;
					data.max = totalFound;
					if (totalFound === 0) {
						data.scanDone = true;
						data.isFetchingIdentifiers = false;
						await persistScanState(scanKey, false);
						sendMessageSafe({
							action: 'scanComplete',
							message: 'No items found.',
							scanKey,
							tabId: data.tabId,
							totalResults: 0,
							totalScanned: 0
						});
						return;
					}
				}

				const newArticles = (resp.docs || []).filter(d => d && d.identifier).map(doc => ({
					id: doc.identifier,
					url: `https://archive.org/details/${doc.identifier}`,
					title: doc.title || doc.identifier
				}));
				data.articles.push(...newArticles);
				totalFetched = data.articles.length;
				data.nextSearchPage = page + 1;
				data.max = Math.max(totalFound, data.articles.length);

				schedulePersistScan(scanKey, false);

				// Pipeline: immediately start processing metadata as soon as page 1 lands!
				if (!data.isProcessingArticles && !data.scanDone && !data.stoppedByUser) {
					startProcessingArticles(scanKey);
				}

				if (data.loop === 0) {
					sendMessageSafe({
						action: 'updateProgress',
						message: `Discovered ${totalFetched} / ${totalFound} items...`,
						scanKey,
						tabId: data.tabId,
						current: data.loop,
						max: data.max,
						totalDiscovered: data.results.length
					});
				}

				page++;
				if (totalFetched < totalFound) {
					await sleep(currentDelay);
				}
			} catch (e) {
				if (signal && signal.aborted) return;
				console.error('Search error:', e);
				sendMessageSafe({ action: 'error', message: 'Search failed.', scanKey, tabId: data.tabId });
				data.scanDone = true;
				data.isFetchingIdentifiers = false;
				await persistScanState(scanKey, true);
				return;
			}
		} while (totalFetched < totalFound && !data.scanDone && !data.stoppedByUser && !(signal && signal.aborted));
	} finally {
		data.isFetchingIdentifiers = false;
	}

	data.max = data.articles.length;
	schedulePersistScan(scanKey, false);

	if (data.articles.length === 0 && !data.scanDone && !(signal && signal.aborted)) {
		data.scanDone = true;
		await persistScanState(scanKey, false);
		sendMessageSafe({
			action: 'scanComplete',
			message: 'No items found.',
			scanKey,
			tabId: data.tabId,
			totalResults: 0,
			totalScanned: 0
		});
		return;
	}

	if (data.articles.length > 0 && !data.isProcessingArticles && !data.scanDone && !data.stoppedByUser && !(signal && signal.aborted)) {
		startProcessingArticles(scanKey);
	}
};

const fetchWithTimeout = async (url, options = {}, timeoutMs = 12000, externalSignal = null) => {
	const controller = new AbortController();
	const id = setTimeout(() => controller.abort(), timeoutMs);
	let onExternalAbort = null;

	if (externalSignal) {
		if (externalSignal.aborted) {
			clearTimeout(id);
			controller.abort();
		} else {
			onExternalAbort = () => controller.abort();
			externalSignal.addEventListener('abort', onExternalAbort, { once: true });
		}
	}

	try {
		const res = await fetch(url, { ...options, signal: controller.signal });
		clearTimeout(id);
		if (externalSignal && onExternalAbort) {
			externalSignal.removeEventListener('abort', onExternalAbort);
		}
		return res;
	} catch (err) {
		clearTimeout(id);
		if (externalSignal && onExternalAbort) {
			externalSignal.removeEventListener('abort', onExternalAbort);
		}
		throw err;
	}
};

function queueResultForUiBatch(scanKey, result, resultIndex) {
	if (!pendingUiBatches[scanKey]) {
		pendingUiBatches[scanKey] = {
			items: [],
			startIndex: resultIndex,
			timer: null
		};
	}
	const batch = pendingUiBatches[scanKey];
	if (batch.items.length === 0) {
		batch.startIndex = resultIndex;
	}
	batch.items.push(result);

	if (!batch.timer) {
		batch.timer = setTimeout(() => {
			flushPendingUiBatch(scanKey, false);
		}, 150);
	}
}

function flushPendingUiBatch(scanKey, isFinal = false) {
	const batch = pendingUiBatches[scanKey];
	const data = scans[scanKey];
	if (!data) return;

	if (batch && batch.timer) {
		clearTimeout(batch.timer);
		batch.timer = null;
	}

	const items = batch ? batch.items.splice(0, batch.items.length) : [];
	const startIndex = batch ? batch.startIndex : data.results.length;

	if (items.length === 0 && !isFinal) return;

	updateExtensionPercentages(scanKey);

	const fileText = data.results.length > 0 ? ` (${data.results.length} files discovered)` : '';
	sendMessageSafe({
		action: 'scanBatchUpdate',
		scanKey,
		tabId: data.tabId,
		startIndex,
		newResults: items,
		current: data.loop,
		max: data.max,
		itemsWithFiles: data.itemsWithFiles,
		itemsEmpty: data.itemsEmpty,
		itemsFailed: data.itemsFailed,
		totalDiscovered: data.results.length,
		extensions: data.extensions,
		message: data.scanDone
			? `Scan completed! ${data.max || data.loop} items scanned • ${data.results.length} files found.`
			: `Scanning: ${data.loop} / ${data.max} items...${fileText}`
	});
}

function pushResultToScan(data, result) {
	const resultIndex = data.results.length;
	data.results.push(result);

	// O(1) per-extension item presence count
	if (result.extIndexes && result.extIndexes.length > 0) {
		for (let i = 0; i < result.extIndexes.length; i++) {
			const extIdx = result.extIndexes[i];
			const extObj = data.extensions[extIdx];
			if (extObj) {
				extObj.itemCount = (extObj.itemCount || 0) + 1;
			}
		}
	}
	return resultIndex;
}

function decodeXmlEntities(str) {
	if (!str || !str.includes('&')) return str || '';
	return str
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
		.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
		.replace(/&amp;/g, '&');
}

function extractXmlTagText(body, tagName) {
	if (!body) return '';
	const m = body.match(new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i'));
	return m ? decodeXmlEntities(m[1].trim()) : '';
}

/**
 * Pure-JS parser for Archive.org `<id>_files.xml` (works inside MV3 Service Worker without DOMParser).
 * Recovers complete file lists whenever `/metadata/<id>` returns empty `{}` or transient 404/502/timeout.
 */
function parseFilesXmlFallback(xmlText, identifier, fallbackTitle = '') {
	if (!xmlText || !xmlText.includes('<file')) return null;
	const files = [];
	const fileRegex = /<file\b([^>]*?)(?:\/>|>([\s\S]*?)<\/file>)/gi;
	let match;
	while ((match = fileRegex.exec(xmlText)) !== null) {
		const attrs = match[1] || '';
		const body = match[2] || '';
		const nameMatch = attrs.match(/\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
		if (!nameMatch) continue;
		const name = decodeXmlEntities(nameMatch[1] != null ? nameMatch[1] : nameMatch[2]);
		if (!name) continue;
		const sourceMatch = attrs.match(/\bsource\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
		const source = sourceMatch ? decodeXmlEntities(sourceMatch[1] != null ? sourceMatch[1] : sourceMatch[2]) : '';
		const sizeStr = extractXmlTagText(body, 'size');
		const format = extractXmlTagText(body, 'format') || 'Unknown';
		const original = extractXmlTagText(body, 'original');
		const title = extractXmlTagText(body, 'title');
		files.push({
			name,
			source,
			size: sizeStr || undefined,
			format,
			original: original || undefined,
			title: title || undefined
		});
	}
	if (files.length === 0) return null;
	return {
		metadata: {
			identifier,
			title: fallbackTitle || identifier
		},
		files
	};
}

/**
 * Fetches item file metadata reliably:
 * 1) Retries `/metadata/<id>` on 429/5xx/network errors AND on overloaded empty `{}` JSON responses.
 * 2) Falls back to `/download/<id>/<id>_files.xml` on storage nodes if `/metadata/` fails or returns empty `{}`.
 */
async function fetchItemMetadataWithFallback(identifier, fallbackTitle = '', retries = 4, timeoutMs = 25000, signal = null, onThrottle = null, onSuccess = null, waitPacer = null) {
	const jsonUrl = `https://archive.org/metadata/${encodeURIComponent(identifier)}`;
	let sawValidEmptyJson = false;

	for (let i = 0; i <= retries; i++) {
		if (signal && signal.aborted) return null;
		if (waitPacer && i === 0) await waitPacer();
		try {
			const res = await fetchWithTimeout(jsonUrl, {}, timeoutMs, signal);
			if (!res.ok) {
				// 404 -> fall straight back to storage _files.xml immediately
				if (res.status === 404) {
					break;
				}
				if ((res.status === 429 || res.status >= 500) && i < retries) {
					if (onThrottle) onThrottle(parseInt(res.headers.get('Retry-After') || '0', 10));
					const backoff = Math.min(4000, 450 * Math.pow(2, i));
					await sleep(backoff);
					continue;
				}
				break;
			}
			const json = await res.json();
			const hasMeta = !!(json && typeof json === 'object' && json.metadata && json.metadata.identifier);
			const hasFiles = !!(json && Array.isArray(json.files) && json.files.length > 0);

			// Archive.org sometimes returns HTTP 200 `{}` under load -> retry once quickly, then try _files.xml
			if (!hasMeta && !hasFiles) {
				if (i === 0 && retries > 0) {
					await sleep(150);
					continue;
				}
				break;
			}

			if (hasFiles) {
				if (onSuccess) onSuccess();
				return json;
			}

			// Valid metadata object but files=[] or omitted -> check _files.xml once unless is_dark
			sawValidEmptyJson = true;
			if (json.metadata && json.metadata.is_dark) {
				if (onSuccess) onSuccess();
				return json;
			}
			break;
		} catch (err) {
			if (signal && signal.aborted) return null;
			if (i < retries) {
				await sleep(Math.min(3000, 400 * Math.pow(2, i)));
			}
		}
	}

	// Storage-node XML fallback (`_files.xml` lives separately from `/metadata/` API servers)
	if (signal && signal.aborted) return null;
	const encodedId = encodeURIComponent(identifier);
	const xmlUrl = `https://archive.org/download/${encodedId}/${encodedId}_files.xml`;
	for (let attempt = 0; attempt < 2; attempt++) {
		if (signal && signal.aborted) return null;
		try {
			const xRes = await fetchWithTimeout(xmlUrl, {}, timeoutMs, signal);
			if (xRes.ok) {
				const xmlText = await xRes.text();
				const parsed = parseFilesXmlFallback(xmlText, identifier, fallbackTitle);
				if (parsed) {
					if (onSuccess) onSuccess();
					return parsed;
				}
			} else if (xRes.status === 429 || xRes.status >= 500) {
				if (onThrottle) onThrottle(parseInt(xRes.headers.get('Retry-After') || '0', 10));
				await sleep(600 * (attempt + 1));
				continue;
			}
			break;
		} catch (e) {
			if (signal && signal.aborted) return null;
			if (attempt === 0) await sleep(500);
		}
	}

	return sawValidEmptyJson ? { metadata: { identifier, title: fallbackTitle || identifier }, files: [] } : null;
}

const startProcessingArticles = async function (scanKey) {
	const data = scans[scanKey];
	if (!data || data.isProcessingArticles) return;

	const signal = scanAbortControllers[scanKey] ? scanAbortControllers[scanKey].signal : null;
	data.isProcessingArticles = true;
	ensureKeepAlive();

	const MAX_WORKERS = 16;
	let activeLimit = 16;
	let cooldownUntil = 0;
	let lastThrottleTs = 0;
	let consecutiveOk = 0;
	let lastProgressSentAt = 0;
	const retryQueue = [];

	// Zero delay when Archive.org is healthy; pauses briefly only during active 429/5xx cooldown
	const waitPacer = async () => {
		while (!data.scanDone && !data.stoppedByUser && !(signal && signal.aborted)) {
			const now = Date.now();
			if (now >= cooldownUntil) return;
			await sleep(Math.min(1000, Math.max(30, cooldownUntil - now)));
		}
	};

	const onThrottle = (retryAfterSec = 0) => {
		const now = Date.now();
		if (now - lastThrottleTs >= 2500) {
			lastThrottleTs = now;
			activeLimit = Math.max(4, Math.floor(activeLimit / 2));
			const cooldownMs = retryAfterSec > 0 ? Math.min(8000, retryAfterSec * 1000) : 500;
			cooldownUntil = Math.max(cooldownUntil, now + cooldownMs);
		}
		consecutiveOk = 0;
	};

	const onSuccess = () => {
		consecutiveOk++;
		if (consecutiveOk >= 12) {
			consecutiveOk = 0;
			if (activeLimit < MAX_WORKERS) activeLimit++;
		}
	};

	const pushProgressPulse = () => {
		const now = Date.now();
		if (now - lastProgressSentAt >= 150) {
			lastProgressSentAt = now;
			if (pendingUiBatches[scanKey] && pendingUiBatches[scanKey].items.length > 0) {
				flushPendingUiBatch(scanKey, false);
			} else {
				const fileText = data.results.length > 0 ? ` (${data.results.length} files discovered)` : '';
				sendMessageSafe({
					action: 'updateProgress',
					message: `Scanning: ${data.loop} / ${data.max} items...${fileText}`,
					scanKey,
					tabId: data.tabId,
					current: data.loop,
					max: data.max,
					itemsWithFiles: data.itemsWithFiles,
					itemsEmpty: data.itemsEmpty,
					itemsFailed: data.itemsFailed,
					totalDiscovered: data.results.length
				});
			}
		}
	};

	const processArticleEntry = async (article, isRecoveryPass = false) => {
		const identifier = article.id || (article.url && article.url.split('/details/')[1]);
		if (!identifier) {
			article.done = true;
			data.loop++;
			return;
		}

		try {
			const metadata = await fetchItemMetadataWithFallback(
				identifier,
				article.title || identifier,
				isRecoveryPass ? 3 : 1,
				isRecoveryPass ? 25000 : 10000,
				signal,
				onThrottle,
				onSuccess,
				waitPacer
			);
			if (signal && signal.aborted) return;

			if (metadata === null) {
				if (!isRecoveryPass) {
					retryQueue.push(article);
					return;
				}
				data.itemsFailed++;
			} else if (metadata.files && metadata.files.length > 0 && !data.scanDone) {
				const results = extractResultsFromMetadata(metadata, scanKey, article.url, article.title);
				if (results.length > 0) {
					data.itemsWithFiles++;
					for (let r = 0; r < results.length; r++) {
						const result = results[r];
						const resultIndex = pushResultToScan(data, result);
						queueResultForUiBatch(scanKey, result, resultIndex);
					}
				} else {
					data.itemsEmpty++;
				}
			} else {
				data.itemsEmpty++;
			}
			article.done = true;
			data.loop++;
			schedulePersistScan(scanKey, false);
			pushProgressPulse();
		} catch (err) {
			if (signal && signal.aborted) return;
			if (!isRecoveryPass) {
				retryQueue.push(article);
			} else {
				data.itemsFailed++;
				article.done = true;
				data.loop++;
				schedulePersistScan(scanKey, false);
				pushProgressPulse();
			}
		}
	};

	let inFlightCount = 0;

	const worker = async () => {
		while (!data.scanDone && !data.stoppedByUser && !(signal && signal.aborted)) {
			if (data.nextArticleIndex >= data.articles.length) {
				if (data.isFetchingIdentifiers) {
					await sleep(25);
					continue;
				}
				break;
			}
			if (inFlightCount >= activeLimit) {
				await sleep(25);
				continue;
			}
			const currentIndex = data.nextArticleIndex++;
			const article = data.articles[currentIndex];
			if (!article || article.done || (signal && signal.aborted)) continue;
			inFlightCount++;
			try {
				await processArticleEntry(article, false);
			} finally {
				inFlightCount = Math.max(0, inFlightCount - 1);
			}
		}
	};

	await Promise.all(Array(MAX_WORKERS).fill(null).map(() => worker()));

	// Pass 2 automatic recovery for any items hit by temporary 429/502/timeout during Pass 1
	if (retryQueue.length > 0 && !data.scanDone && !data.stoppedByUser && !(signal && signal.aborted)) {
		sendMessageSafe({
			action: 'updateProgress',
			message: `Retrying ${retryQueue.length} throttled items gently (Zero-Skip Recovery)...`,
			scanKey,
			tabId: data.tabId,
			current: data.loop,
			max: data.max,
			itemsWithFiles: data.itemsWithFiles,
			itemsEmpty: data.itemsEmpty,
			itemsFailed: data.itemsFailed,
			totalDiscovered: data.results.length
		});
		await sleep(2000);
		activeLimit = 3;
		let rIdx = 0;
		const recoveryWorker = async () => {
			while (rIdx < retryQueue.length && !data.scanDone && !data.stoppedByUser && !(signal && signal.aborted)) {
				const art = retryQueue[rIdx++];
				if (art && !art.done) await processArticleEntry(art, true);
			}
		};
		await Promise.all([recoveryWorker(), recoveryWorker()]);
	}

	data.isProcessingArticles = false;

	if (signal && signal.aborted) {
		return;
	}

	if (!data.isFetchingIdentifiers && data.nextArticleIndex >= data.articles.length) {
		data.scanDone = true;
		if (!hasAnyActiveWork() && keepAliveInterval) {
			clearInterval(keepAliveInterval);
			keepAliveInterval = null;
		}
		updateExtensionPercentages(scanKey);
		flushPendingUiBatch(scanKey, true);
		await persistScanState(scanKey, true);

		sendMessageSafe({
			action: 'scanComplete',
			message: `Scan completed! ${data.max || data.loop} items scanned • ${data.results.length} files found.`,
			scanKey,
			tabId: data.tabId,
			totalResults: data.results.length,
			totalScanned: data.max || data.loop,
			itemsWithFiles: data.itemsWithFiles,
			itemsEmpty: data.itemsEmpty,
			itemsFailed: data.itemsFailed,
			extensions: data.extensions
		});
	}
};

// ============================================================================
// Metadata File Extraction (Preserves full discovery + O(1) extension tracking)
// ============================================================================

const IGNORED_FORMATS = new Set([
	'Metadata',
	'JSON',
	'Item Tile',
	'JPEG Thumb',
	'Archive Format',
	'Thumbnail',
	'Spectrogram',
	'Log'
]);

function isSystemFile(filename) {
	if (!filename) return false;
	const lower = filename.toLowerCase();
	return lower.endsWith('_meta.xml') ||
		lower.endsWith('_files.xml') ||
		lower.endsWith('_meta.sqlite') ||
		lower.endsWith('_reviews.xml') ||
		lower.endsWith('_scandata.xml') ||
		lower.endsWith('__ia_thumb.jpg') ||
		lower.endsWith('_thumb.jpg') ||
		lower.endsWith('_itemimage.jpg') ||
		lower.endsWith('_itemimage.png') ||
		lower.endsWith('_spectrogram.png') ||
		lower.endsWith('.description') ||
		lower.endsWith('.info.json') ||
		lower.endsWith('_chocr.html.gz') ||
		lower.endsWith('_hocr.html') ||
		lower.endsWith('_hocr_pageindex.json.gz') ||
		lower.endsWith('_hocr_searchtext.txt.gz') ||
		lower.endsWith('_page_numbers.json') ||
		lower.endsWith('.rules') ||
		lower.endsWith('.md5') ||
		lower.endsWith('.sum') ||
		lower.includes('.thumbs/');
}

const extractResultsFromMetadata = function (metadata, scanKey, defaultUrl, defaultTitle) {
	const results = [];
	if (!metadata || !metadata.files || metadata.files.length === 0) {
		return results;
	}

	const identifier = (metadata.metadata && metadata.metadata.identifier) || '';
	const itemTitle = (metadata.metadata && metadata.metadata.title) || defaultTitle || identifier;
	const files = metadata.files;
	const fileMap = new Map();
	files.forEach(f => fileMap.set(f.name, f));

	function getRootOriginal(file) {
		let curr = file;
		const visited = new Set([curr.name]);
		while (curr && curr.original && fileMap.has(curr.original)) {
			if (visited.has(curr.original)) break;
			visited.add(curr.original);
			curr = fileMap.get(curr.original);
		}
		return curr ? curr.name : file.name;
	}

	const primaryMediaRoots = new Map();
	const artworkFiles = [];
	const torrentFiles = [];
	const otherFiles = [];

	const MEDIA_REGEX = /\.(mp4|mkv|webm|avi|mov|mpg|mpeg|m4v|ogv|vob|wmv|flv|3gp|ts|m2ts|flac|mp3|wav|ogg|m4a|aac|wma|opus|aiff|alac|mid|midi|ape|ac3|dts|shn|pdf|epub|mobi|djvu|cbr|cbz|cb7|cbt|cba|azw|azw3|prc|xps|oxps|lit|lrf|pdb|fb2|txt|chm|docx|doc|rtf|odt|iso|bin|cue|img|dmg|rom|nes|sfc|smc|gba|gbc|gb|nds|n64|z64|exe|apk|zip|rar|7z|tar|gz|bz2|xz)$/i;

	files.forEach(file => {
		const format = file.format || 'Unknown';
		if (IGNORED_FORMATS.has(format)) return;
		if (isSystemFile(file.name)) return;

		if (format === 'Archive BitTorrent' || file.name.toLowerCase().endsWith('_archive.torrent')) {
			torrentFiles.push(file);
			return;
		}

		if (format === 'Item Tile' || file.name.toLowerCase().endsWith('__ia_thumb.jpg')) {
			return;
		}

		if (file.name.match(/\.(jpg|jpeg|png|webp|gif|bmp|tiff|tif|svg)$/i) && !file.original) {
			artworkFiles.push(file);
			return;
		}

		const rootName = getRootOriginal(file);
		const base = rootName.replace(/\.[^/.]+$/, '');

		if (MEDIA_REGEX.test(rootName) || MEDIA_REGEX.test(file.name)) {
			if (!primaryMediaRoots.has(base)) {
				primaryMediaRoots.set(base, []);
			}
			primaryMediaRoots.get(base).push(file);
		} else {
			otherFiles.push(file);
		}
	});

	if (primaryMediaRoots.size === 0) {
		artworkFiles.forEach(file => {
			const rootName = getRootOriginal(file);
			const base = rootName.replace(/\.[^/.]+$/, '');
			if (!primaryMediaRoots.has(base)) primaryMediaRoots.set(base, []);
			primaryMediaRoots.get(base).push(file);
		});
		artworkFiles.length = 0;
	}

	const groups = [];

	if (primaryMediaRoots.size <= 1) {
		const allItemFiles = [];
		for (const fileList of primaryMediaRoots.values()) {
			allItemFiles.push(...fileList);
		}
		allItemFiles.push(...artworkFiles);
		allItemFiles.push(...otherFiles);
		allItemFiles.push(...torrentFiles);

		if (allItemFiles.length > 0) {
			groups.push({
				title: itemTitle,
				files: allItemFiles
			});
		}
	} else {
		for (const [base, trackFiles] of primaryMediaRoots.entries()) {
			const trackRoot = trackFiles[0];
			const trackTitle = trackRoot.title || base.split('/').pop().replace(/_/g, ' ');
			groups.push({
				title: `${itemTitle} - ${trackTitle}`,
				files: [...trackFiles, ...artworkFiles, ...otherFiles, ...torrentFiles]
			});
		}
	}

	for (const group of groups) {
		const downloadUrls = [];
		const extIndexes = [];
		const extIndexSet = new Set();
		const addedUrls = new Set();

		group.files.forEach(file => {
			const encodedPath = file.name.split('/').map(encodeURIComponent).join('/');
			const downloadUrl = `https://archive.org/download/${identifier}/${encodedPath}`;
			if (addedUrls.has(downloadUrl)) return;
			addedUrls.add(downloadUrl);

			const extIdx = updateExtensionsFromFile(file, scanKey);
			const rawBytes = file.size ? (Number(file.size) || 0) : 0;

			downloadUrls.push({
				url: downloadUrl,
				extIdx,
				size: rawBytes > 0 ? `${(rawBytes / (1024 * 1024)).toFixed(2)} MB` : 'Unknown',
				sizeBytes: rawBytes,
				name: file.name,
				format: file.format
			});

			if (extIdx !== -1 && !extIndexSet.has(extIdx)) {
				extIndexSet.add(extIdx);
				extIndexes.push(extIdx);
			}
		});

		if (downloadUrls.length > 0) {
			results.push({
				url: defaultUrl || `https://archive.org/details/${identifier}`,
				itemId: identifier,
				itemTitle,
				isSeries: groups.length > 1,
				title: group.title,
				downloadUrls,
				extIndexes
			});
		}
	}

	return results;
};

const extEndings = [
	'_daisy.zip',
	'_text.pdf',
	'_abbyy.gz',
	'_archive.torrent',
	'_jp2.zip'
];

const updateExtensionsFromFile = function (file, scanKey) {
	const nameLower = (file.name || '').toLowerCase();
	const dotIdx = nameLower.lastIndexOf('.');
	const extensionType = dotIdx !== -1 ? nameLower.slice(dotIdx) : '.file';
	let ending = extensionType;

	for (let i = 0; i < extEndings.length; i++) {
		if (nameLower.endsWith(extEndings[i])) {
			ending = extEndings[i];
			break;
		}
	}

	let data = scans[scanKey];
	if (!data) {
		data = scans[scanKey] = createScanRecord(scanKey);
	}
	if (!data.extMap) {
		data.extMap = new Map();
		data.extensions.forEach((e, idx) => data.extMap.set(e.ending, idx));
	}

	let extIdx = data.extMap.get(ending);
	if (extIdx !== undefined) {
		data.extensions[extIdx].count++;
		return extIdx;
	}

	const extension = {
		ext: extensionType,
		ending,
		name: file.format || 'Unknown',
		count: 1,
		itemCount: 0,
		percentage: 0
	};
	extIdx = data.extensions.length;
	data.extensions.push(extension);
	data.extMap.set(ending, extIdx);
	return extIdx;
};

// O(extensions.length) calculation using pre-tracked itemCount
function updateExtensionPercentages(scanKey) {
	const data = scans[scanKey];
	if (!data || !data.extensions) return;
	const total = data.results ? data.results.length : 0;
	for (let i = 0; i < data.extensions.length; i++) {
		const ext = data.extensions[i];
		ext.percentage = total > 0 ? Math.min(100, Math.round(((ext.itemCount || 0) / total) * 100)) : 0;
	}
}

function sendMessageSafe(message) {
	try {
		chrome.runtime.sendMessage(message, () => {
			if (chrome.runtime.lastError) {
				// Popup closed - normal during background scans
			}
		});
	} catch (e) {}
}

// ============================================================================
// Download Manager (Event-driven + Polling Fallback)
// ============================================================================

function startDownloadMonitor(scanKey) {
	const data = scans[scanKey];
	if (!data) return;
	if (data.interval) clearInterval(data.interval);
	data.interval = setInterval(() => {
		_checkDownloads(scanKey);
	}, 1000);
}

const TXT_EXT_FORMATS = {
	'.pdf': 'PDF',
	'.epub': 'EPUB',
	'.mobi': 'Kindle',
	'.azw3': 'Kindle',
	'.djvu': 'DjVu',
	'.cbr': 'Comic Book',
	'.cbz': 'Comic Book',
	'.txt': 'Text',
	'.doc': 'Document',
	'.docx': 'Document',
	'.rtf': 'Document',
	'.mp4': 'Video',
	'.mkv': 'Video',
	'.webm': 'Video',
	'.avi': 'Video',
	'.mov': 'Video',
	'.mp3': 'Audio',
	'.flac': 'FLAC',
	'.wav': 'Audio',
	'.m4a': 'Audio',
	'.ogg': 'Audio',
	'.opus': 'Audio',
	'.zip': 'ZIP',
	'.rar': 'RAR',
	'.7z': '7Z',
	'.tar': 'Archive',
	'.gz': 'Archive',
	'.iso': 'ISO Image',
	'.exe': 'Executable',
	'.apk': 'Android APK',
	'.jpg': 'JPEG',
	'.jpeg': 'JPEG',
	'.png': 'PNG',
	'.webp': 'WebP'
};

function guessFormatFromExt(filename) {
	if (!filename) return 'File';
	const lower = String(filename).toLowerCase();
	const dotIdx = lower.lastIndexOf('.');
	if (dotIdx !== -1) {
		const ext = lower.slice(dotIdx);
		if (TXT_EXT_FORMATS[ext]) return TXT_EXT_FORMATS[ext];
	}
	return 'File';
}

function startDownload(scanKey, initialData, target = 'local') {
	const tab = scans[scanKey];
	if (!tab) {
		console.error('Scan data not found for download:', scanKey);
		return;
	}

	const rawList = [];
	const seenUrls = new Set();

	initialData.forEach(item => {
		const resObj = tab.results[item.resultIndex];
		let resolvedUrl = item.url || '';
		let resolvedName = item.filename || '';
		let sizeBytes = item.sizeBytes || 0;
		if (resObj && resObj.downloadUrls) {
			let downloadInfo = null;
			const endLower = item.extensionEnding ? item.extensionEnding.toLowerCase() : '';
			if (typeof item.extIndex === 'number' && item.extIndex >= 0) {
				downloadInfo = resObj.downloadUrls.find(u =>
					u.extIdx === item.extIndex && (!endLower || (u.name && u.name.toLowerCase().endsWith(endLower)) || u.url.toLowerCase().endsWith(endLower))
				);
			}
			if (!downloadInfo && endLower) {
				downloadInfo = resObj.downloadUrls.find(u =>
					(u.name && u.name.toLowerCase().endsWith(endLower)) || u.url.toLowerCase().endsWith(endLower)
				);
			}
			if (!downloadInfo && typeof item.extIndex === 'number' && item.extIndex >= 0) {
				downloadInfo = resObj.downloadUrls.find(u => u.extIdx === item.extIndex);
			}
			if (!downloadInfo && !resolvedUrl) {
				downloadInfo = resObj.downloadUrls[0];
			}
			if (downloadInfo) {
				if (!resolvedUrl) resolvedUrl = downloadInfo.url;
				if (!resolvedName && downloadInfo.name) resolvedName = downloadInfo.name;
				if (!sizeBytes) sizeBytes = downloadInfo.sizeBytes || 0;
			}
		}

		const resolvedItemTitle = item.itemTitle || (resObj && resObj.itemTitle) || (resObj && resObj.title) || '';
		const dedupeKey = `${resolvedItemTitle}\0${resolvedUrl}`;
		if (resolvedUrl && !seenUrls.has(dedupeKey)) {
			seenUrls.add(dedupeKey);
			const rawName = resolvedName || (typeof deriveFilenameFromUrl === 'function' ? deriveFilenameFromUrl(resolvedUrl, 'file') : resolvedUrl.split('/').pop().split('?')[0].split('#')[0]) || 'file';
			const fallbackId = (resObj && resObj.url && resObj.url.split('/details/')[1]) || '';
			rawList.push({
				id: 0,
				target,
				driveTaskKey: `${resolvedUrl}::${item.resultIndex}`,
				driveFileId: '',
				driveWebLink: '',
				driveUploadUrl: null,
				skipped: false,
				resultIndex: item.resultIndex,
				extIndex: item.extIndex,
				itemId: item.itemId || (resObj && resObj.itemId) || fallbackId,
				itemTitle: resolvedItemTitle || fallbackId,
				isSeries: typeof item.isSeries === 'boolean' ? item.isSeries : !!(resObj && resObj.isSeries),
				url: resolvedUrl,
				state: STATE.ready,
				totalBytes: sizeBytes,
				bytesReceived: 0,
				filename: safeDecode(rawName),
				safeFileName: sanitizeFilenamePreserveExt(rawName)
			});
		}
	});

	const effectiveFolderMode = tab.folderModeOverride || cachedSettings.folderMode || 'per_link';
	const downloadList = typeof assignItemFolders === 'function'
		? assignItemFolders(rawList, effectiveFolderMode)
		: rawList.map(e => ({ ...e, itemFolder: '' }));

	// Disambiguate colliding basenames inside the same subfolder across large batches
	const usedRelLower = new Set();
	for (let i = 0; i < downloadList.length; i++) {
		const entry = downloadList[i];
		const rawRel = entry.itemFolder ? `${entry.itemFolder}/${entry.safeFileName}` : entry.safeFileName;
		if (typeof makeUniqueRelPath === 'function') {
			const uniqueRel = makeUniqueRelPath(rawRel, usedRelLower);
			const slashIdx = uniqueRel.lastIndexOf('/');
			entry.safeFileName = slashIdx >= 0 ? uniqueRel.slice(slashIdx + 1) : uniqueRel;
			entry.filename = entry.safeFileName;
		}
	}

	tab.downloadTarget = target;
	tab.downloadProgressData = downloadList;
	tab.dlCursor = 0;
	tab.downloadStatus = DOWNLOAD_STATUS.started;
	tab.isPaused = false;

	_checkDownloads(scanKey);
	startDownloadMonitor(scanKey);
	schedulePersistScan(scanKey, false);
}

function _checkDownloads(scanKey) {
	const data = scans[scanKey];
	if (!data || !data.downloadProgressData || data.isPaused) {
		return;
	}

	const list = data.downloadProgressData;
	const len = list.length;
	const startIdx = Math.max(0, Math.min(data.dlCursor || 0, len));
	let hasDriveItems = false;
	let workingCnt = 0;

	for (let i = startIdx; i < len; i++) {
		const st = list[i].state;
		if (list[i].target === 'drive') hasDriveItems = true;
		if (st === STATE.in_progress || st === STATE.starting) {
			workingCnt++;
		}
	}

	const maxLocal = Math.max(1, Math.min(8, Number(cachedSettings.localConcurrency) || MAX_PARALLEL_DOWNLOADS));
	const maxDrive = Math.max(1, Math.min(3, Number(cachedSettings.driveConcurrency) || 2));
	const maxParallel = hasDriveItems ? maxDrive : maxLocal;
	const folderName = sanitizeSegment(data.collectionIdentifier || 'downloads');

	let newCursor = startIdx;
	let advancingCursor = true;
	let allDoneFromCursor = true;

	for (let i = startIdx; i < len; i++) {
		const item = list[i];
		const st = item.state;

		if (advancingCursor && (st === STATE.completed || st === STATE.canceled)) {
			newCursor = i + 1;
		} else {
			advancingCursor = false;
		}

		if (st !== STATE.completed && st !== STATE.canceled && st !== STATE.interrupted) {
			allDoneFromCursor = false;
		}

		if (st === STATE.ready) {
			if (workingCnt < maxParallel) {
				if (item.target === 'drive') {
					item.state = STATE.in_progress;
					workingCnt++;

					const drivePathSegments = [
						cachedSettings.driveRootFolder || 'ArchiveDownloader',
						...(cachedSettings.useSubfolders !== false ? [folderName] : []),
						...(item.itemFolder ? [item.itemFolder] : [])
					];

					streamArchiveFileToDrive(
						item,
						cachedSettings,
						drivePathSegments,
						(uploadedBytes, totalBytes) => {
							if (item.state === STATE.in_progress) {
								item.bytesReceived = uploadedBytes;
								if (totalBytes > 0) item.totalBytes = totalBytes;
							}
						},
						(result) => {
							if (item.state === STATE.paused || item.state === STATE.canceled) return;
							item.state = STATE.completed;
							item.driveFileId = (result && result.id) || '';
							item.driveWebLink = (result && result.webViewLink) || '';
							item.skipped = !!(result && result.skipped);
							if (result && result.totalBytes > 0) {
								item.totalBytes = result.totalBytes;
								item.bytesReceived = result.totalBytes;
							} else if (item.totalBytes > 0) {
								item.bytesReceived = item.totalBytes;
							}
							schedulePersistScan(scanKey, false);
							_checkDownloads(scanKey);
						},
						(errMsg) => {
							if (item.state === STATE.paused || item.state === STATE.canceled) return;
							item.state = STATE.interrupted;
							item.errorMsg = errMsg || 'Drive upload failed';
							schedulePersistScan(scanKey, false);
							_checkDownloads(scanKey);
						}
					);
				} else {
					item.state = STATE.starting;
					workingCnt++;

					const safeFileName = item.safeFileName || sanitizeFilenamePreserveExt(item.filename || item.url.split('/').pop() || 'file');
					const rootFolder = sanitizeSegment(cachedSettings.driveRootFolder || 'ArchiveDownloader', 'ArchiveDownloader');
					const localSegments = [
						rootFolder,
						...(cachedSettings.useSubfolders !== false ? [folderName] : []),
						...(item.itemFolder ? [item.itemFolder] : []),
						safeFileName
					];
					const downloadPath = localSegments.join('/');

					chrome.downloads.download({
						url: item.url,
						filename: downloadPath
					}, function callback(downloadId) {
						if (chrome.runtime.lastError) {
							item.state = STATE.interrupted;
							item.errorMsg = chrome.runtime.lastError.message;
						} else {
							item.id = downloadId;
							item.state = STATE.in_progress;
						}
						schedulePersistScan(scanKey, false);
					});
				}
			} else if (!hasDriveItems) {
				// Queue is full for local downloads and we are past active in-progress items only after checking them below
			}
		} else if (item.target !== 'drive' && st === STATE.in_progress && item.id) {
			chrome.downloads.search({ id: item.id }, function callback(items) {
				if (chrome.runtime.lastError || !items || items.length === 0) return;
				const dl = items[0];
				item.totalBytes = dl.totalBytes;
				item.bytesReceived = dl.bytesReceived;

				if (dl.state === 'complete') {
					item.state = STATE.completed;
					schedulePersistScan(scanKey, false);
				} else if (dl.state === 'interrupted') {
					item.state = STATE.interrupted;
					item.errorMsg = dl.error;
					schedulePersistScan(scanKey, false);
				}
			});
		}
	}

	data.dlCursor = newCursor;

	if (len > 0 && allDoneFromCursor) {
		if (data.interval) {
			clearInterval(data.interval);
			data.interval = null;
		}
		data.downloadStatus = DOWNLOAD_STATUS.completed;
		schedulePersistScan(scanKey, false);
	}
}

if (typeof chrome !== 'undefined' && chrome.downloads && chrome.downloads.onChanged) {
	chrome.downloads.onChanged.addListener(async (delta) => {
		if (!delta || !delta.id) return;
		await ensureInitialized();
		for (const scanKey of Object.keys(scans)) {
			const data = scans[scanKey];
			if (!data || !data.downloadProgressData) continue;
			const item = data.downloadProgressData.find(d => d.id === delta.id);
			if (!item) continue;

			if (delta.state && delta.state.current === 'complete') {
				item.state = STATE.completed;
				if (item.totalBytes > 0) item.bytesReceived = item.totalBytes;
				_checkDownloads(scanKey);
				schedulePersistScan(scanKey, false);
			} else if (delta.state && delta.state.current === 'interrupted') {
				item.state = STATE.interrupted;
				item.errorMsg = (delta.error && delta.error.current) || 'Interrupted';
				_checkDownloads(scanKey);
				schedulePersistScan(scanKey, false);
			} else if (delta.paused) {
				if (delta.paused.current === true && item.state === STATE.in_progress) {
					item.state = STATE.paused;
				} else if (delta.paused.current === false && item.state === STATE.paused) {
					item.state = STATE.in_progress;
				}
			}
			break;
		}
	});
}

if (typeof module !== 'undefined' && module.exports) {
	module.exports = {
		buildFacetQuery,
		buildPageProductionConfig,
		parseFilesXmlFallback,
		fetchItemMetadataWithFallback,
		startProcessingArticles,
		extractResultsFromMetadata,
		updateExtensionsFromFile,
		updateExtensionPercentages,
		pushResultToScan,
		createScanRecord,
		guessFormatFromExt,
		startDownload,
		_checkDownloads,
		sanitizeSegment,
		sanitizeFilenamePreserveExt,
		scans
	};
}
