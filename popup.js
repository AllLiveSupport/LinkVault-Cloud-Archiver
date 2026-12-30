// Smart Format Categories with priority ranking
const FORMAT_CATEGORIES = [
	{
		id: 'books',
		name: 'Books',
		nameTr: 'Tüm Kitaplar',
		icon: '📚',
		priority: ['.pdf', '_text.pdf', '.epub', '.mobi', '.djvu', '.cbr', '.cbz', '.azw3', '.fb2', '.txt', '.chm', '.docx', '.doc', '.rtf', '.odt', '.prc']
	},
	{
		id: 'videos',
		name: 'Videos',
		nameTr: 'Tüm Videolar',
		icon: '🎬',
		priority: ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.mpg', '.mpeg', '.m4v', '.ogv', '.iso', '.vob', '.wmv', '.flv', '.3gp', '.ts', '.m2ts']
	},
	{
		id: 'audios',
		name: 'Audio',
		nameTr: 'Tüm Sesler',
		icon: '🎵',
		priority: ['.mp3', '.flac', '.wav', '.m4a', '.ogg', '.aac', '.wma', '.opus', '.aiff', '.alac', '.mid', '.midi', '.ape', '.ac3', '.dts', '.shn']
	},
	{
		id: 'software',
		name: 'Software',
		nameTr: 'Yazılım & ISO',
		icon: '💾',
		priority: ['.iso', '.bin', '.cue', '.img', '.dmg', '.vdi', '.vmdk', '.rom', '.nes', '.sfc', '.smc', '.gba', '.gbc', '.gb', '.nds', '.n64', '.z64', '.exe', '.msi', '.apk', '.deb', '.rpm', '.appimage']
	},
	{
		id: 'archives',
		name: 'Archives',
		nameTr: 'Tüm Arşivler',
		icon: '🗄️',
		priority: ['.zip', '.rar', '.7z', '.tar', '.tar.gz', '.tgz', '.tar.bz2', '.tar.xz', '.gz', '.bz2', '.xz', '.cab']
	},
	{
		id: 'images',
		name: 'Images',
		nameTr: 'Tüm Resimler',
		icon: '🖼️',
		priority: ['.jpg', '.jpeg', '.png', '.webp', '.tiff', '.tif', '.jp2', '_jp2.zip', '.gif', '.bmp', '.svg', '.ico']
	},
	{
		id: 'torrents',
		name: 'Torrent',
		nameTr: 'Tüm Torrentler',
		icon: '📦',
		priority: ['_archive.torrent', '.torrent']
	}
];

let scan = true;
let tabId = null;
let isFullTabMode = false;
let searchDebounceTimer = null;
let sliceLoadToken = 0;

// In-memory UI state for instant virtual scrolling and O(1) selection
let pendingAutoSelectScanKey = null;

const UIParams = {
	activeScanKey: null,
	activeCollectionName: 'downloads',
	settings: typeof DEFAULT_SETTINGS !== 'undefined' ? { ...DEFAULT_SETTINGS } : {},
	results: [],
	validResultCount: 0,
	itemsWithFiles: 0,
	itemsEmpty: 0,
	itemsFailed: 0,
	isTxtImport: false,
	folderModeOverride: null,
	filteredIndices: null,          // null means no text filter active (show all 0..validResultCount-1)
	searchTerm: '',
	extensions: [],
	categoryCounts: {},             // { [categoryId]: number }
	selectedExtIndex: -1,           // -1 means none
	selectedCategory: null,         // 'books' | 'videos' | ... | null
	selectedItemIndices: new Set(), // Set<resultIndex>
	selectedItemMap: new Map(),     // Map<resultIndex, downloadInfo>
	scansList: []
};

function resetUIParamsForNewScan() {
	sliceLoadToken++;
	UIParams.results = [];
	UIParams.validResultCount = 0;
	UIParams.itemsWithFiles = 0;
	UIParams.itemsEmpty = 0;
	UIParams.itemsFailed = 0;
	UIParams.isTxtImport = false;
	UIParams.folderModeOverride = null;
	UIParams.filteredIndices = null;
	UIParams.extensions = [];
	UIParams.categoryCounts = {};
	UIParams.selectedExtIndex = -1;
	UIParams.selectedCategory = null;
	UIParams.selectedItemIndices.clear();
	UIParams.selectedItemMap.clear();

	const extList = document.getElementById('extList');
	const categoryList = document.getElementById('categoryList');
	const categoryGroup = document.getElementById('categoryGroup');
	if (extList) extList.replaceChildren();
	if (categoryList) categoryList.replaceChildren();
	if (categoryGroup) categoryGroup.hidden = true;
}

function getInfoSizeBytes(info) {
	if (!info) return 0;
	if (typeof info.sizeBytes === 'number' && info.sizeBytes > 0) return info.sizeBytes;
	info.sizeBytes = parseSizeToBytes(info.size);
	return info.sizeBytes;
}

/**
 * O(1) cached priority matching for category selection
 */
function getBestMatchForCategory(result, categoryId) {
	if (!result || !result.downloadUrls) return null;
	if (result._catCache && Object.prototype.hasOwnProperty.call(result._catCache, categoryId)) {
		return result._catCache[categoryId];
	}

	const cat = FORMAT_CATEGORIES.find(c => c.id === categoryId);
	if (!cat) return null;

	let bestMatch = null;
	for (let i = 0; i < cat.priority.length; i++) {
		const ending = cat.priority[i];
		const endingLower = ending.toLowerCase();
		const match = result.downloadUrls.find(u => u.url && u.url.toLowerCase().endsWith(endingLower));
		if (match) {
			bestMatch = {
				url: match.url,
				extIdx: match.extIdx,
				extensionEnding: ending,
				size: match.size,
				sizeBytes: getInfoSizeBytes(match),
				format: match.format,
				name: match.name
			};
			break;
		}
	}

	if (!result._catCache) result._catCache = {};
	result._catCache[categoryId] = bestMatch;
	return bestMatch;
}

/**
 * Get default format / download info for any item (cached)
 */
function getDefaultDownloadInfo(result) {
	if (!result || !result.downloadUrls || result.downloadUrls.length === 0) return null;
	if (result._defaultInfo) return result._defaultInfo;

	const firstNonTorrent = result.downloadUrls.find(u => u.name && !u.name.toLowerCase().endsWith('_archive.torrent'));
	const target = firstNonTorrent || result.downloadUrls[0];
	const parts = (target.name || '').split('.');
	const extEnding = parts.length > 1 ? '.' + parts[parts.length - 1] : '';

	result._defaultInfo = {
		url: target.url,
		extIdx: target.extIdx,
		extensionEnding: extEnding,
		size: target.size,
		sizeBytes: getInfoSizeBytes(target),
		format: target.format,
		name: target.name
	};
	return result._defaultInfo;
}

/**
 * Pre-index one newly arrived result for instant search & O(1) category counts
 */
function indexNewResult(result) {
	if (!result) return;
	if (!result._indexed) {
		result._indexed = true;
		const label = getDisplayLabel(result);
		result._titleLower = label.toLowerCase();

		for (let i = 0; i < FORMAT_CATEGORIES.length; i++) {
			const cat = FORMAT_CATEGORIES[i];
			if (getBestMatchForCategory(result, cat.id)) {
				UIParams.categoryCounts[cat.id] = (UIParams.categoryCounts[cat.id] || 0) + 1;
			}
		}
	}
}

function getCurrentTab(callback) {
	chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
		const tab = tabs && tabs[0];
		if (!tab) {
			callback(null);
			return;
		}
		callback({ url: tab.url || '', id: tab.id });
	});
}

function createDownloadLink(txt, filename = 'archive_links.txt') {
	const data = new Blob([txt], { type: 'text/plain' });
	const blobUrl = window.URL.createObjectURL(data);
	const a = document.createElement('a');
	a.href = blobUrl;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	setTimeout(() => window.URL.revokeObjectURL(blobUrl), 1500);
}

/** UI Updates */

function renderProgressBar(current, max, totalDiscovered = 0, stats = null) {
	const progressBar = document.getElementById('progressBar');
	const progressCount = document.getElementById('progressCount');
	const progressTotal = document.getElementById('progressTotal');
	if (!progressBar) return;

	if (stats) {
		if (typeof stats.itemsWithFiles === 'number') UIParams.itemsWithFiles = stats.itemsWithFiles;
		if (typeof stats.itemsEmpty === 'number') UIParams.itemsEmpty = stats.itemsEmpty;
		if (typeof stats.itemsFailed === 'number') UIParams.itemsFailed = stats.itemsFailed;
	}

	const percentage = max > 0 ? Math.min(100, Math.round((current / max) * 100)) : 0;
	progressBar.style.width = `${percentage}%`;

	const validCount = totalDiscovered || UIParams.validResultCount;
	const detailParts = [];
	if (validCount > 0) detailParts.push(`${validCount} files`);
	if (UIParams.itemsEmpty > 0) detailParts.push(`${UIParams.itemsEmpty} empty`);
	if (UIParams.itemsFailed > 0) detailParts.push(`${UIParams.itemsFailed} failed`);
	const detailSuffix = detailParts.length > 0 ? ` (${detailParts.join(', ')})` : '';

	if (max > 0) {
		progressCount.textContent = `${current} / ${max} items scanned${detailSuffix}`;
	} else {
		progressCount.textContent = `${validCount} found`;
	}

	progressTotal.textContent = `${percentage}%`;
	updateListTitle();
}

function renderScanTargetBar(labelText, tooltipText = '') {
	const bar = document.getElementById('scanTargetBar');
	const txt = document.getElementById('scanTargetText');
	if (!bar || !txt) return;
	if (!labelText) {
		bar.hidden = true;
		return;
	}
	txt.textContent = labelText;
	bar.title = tooltipText || labelText;
	bar.hidden = false;
}

function updateListTitle() {
	const listTitle = document.getElementById('listTitle');
	if (!listTitle) return;
	const total = UIParams.validResultCount;
	if (UIParams.searchTerm && Array.isArray(UIParams.filteredIndices)) {
		listTitle.textContent = `Files (${UIParams.filteredIndices.length} / ${total})`;
	} else {
		listTitle.textContent = total > 0 ? `Discovered Files (${total})` : 'Files';
	}
}

function renderStatus(text, type = 'normal') {
	const statusText = document.getElementById('statusText');
	if (statusText) {
		statusText.textContent = text;
		statusText.style.color = type === 'error' ? 'var(--bad)' : 'var(--text-main)';
	}
}

function renderExtensions(extensions) {
	UIParams.extensions = extensions || [];
	const extList = document.getElementById('extList');
	const categoryList = document.getElementById('categoryList');
	const categoryGroup = document.getElementById('categoryGroup');
	if (!extList) return;

	// Remove skeleton chips if still present
	const skeletons = extList.querySelectorAll('.skeleton');
	if (skeletons.length > 0) {
		skeletons.forEach(s => s.remove());
	}

	const totalResults = UIParams.validResultCount;
	let visibleCategoriesCount = 0;

	if (totalResults > 0 && categoryList && categoryGroup) {
		FORMAT_CATEGORIES.forEach(cat => {
			const matchingItems = UIParams.categoryCounts[cat.id] || 0;
			if (matchingItems > 0) {
				visibleCategoriesCount++;
				const percentage = Math.min(100, Math.round((matchingItems / totalResults) * 100));
				upsertCategoryChip(cat, matchingItems, percentage);
			}
		});
		categoryGroup.hidden = visibleCategoriesCount === 0;
	}

	UIParams.extensions.forEach((ext, index) => {
		upsertExtensionChip(ext, index);
	});
}

function applySelectionToVisibleMatch(idx, result, info) {
	UIParams.selectedItemIndices.add(idx);
	UIParams.selectedItemMap.set(idx, info);
}

function onCategorySelect(categoryId) {
	const wasActive = UIParams.selectedCategory === categoryId;

	if (UIParams.selectedCategory) {
		const prev = document.getElementById(`cat_chip_${UIParams.selectedCategory}`);
		if (prev) prev.classList.remove('active');
	}
	if (UIParams.selectedExtIndex !== -1) {
		const prev = document.getElementById(`ext_chip_${UIParams.selectedExtIndex}`);
		if (prev) prev.classList.remove('active');
		UIParams.selectedExtIndex = -1;
	}

	if (wasActive) {
		UIParams.selectedCategory = null;
		UIParams.selectedItemIndices.clear();
		UIParams.selectedItemMap.clear();
	} else {
		UIParams.selectedCategory = categoryId;
		const next = document.getElementById(`cat_chip_${categoryId}`);
		if (next) next.classList.add('active');
		refreshListForCategory(categoryId);
	}

	renderVirtualList();
	updateFooter();
}

function refreshListForCategory(categoryId) {
	UIParams.selectedItemIndices.clear();
	UIParams.selectedItemMap.clear();

	const len = UIParams.validResultCount;
	for (let idx = 0; idx < len; idx++) {
		const result = UIParams.results[idx];
		if (!result) continue;
		const bestMatch = getBestMatchForCategory(result, categoryId);
		if (bestMatch) {
			applySelectionToVisibleMatch(idx, result, bestMatch);
		}
	}
}

function onExtensionSelect(index) {
	const wasActive = UIParams.selectedExtIndex === index;

	if (UIParams.selectedCategory) {
		const prev = document.getElementById(`cat_chip_${UIParams.selectedCategory}`);
		if (prev) prev.classList.remove('active');
		UIParams.selectedCategory = null;
	}
	if (UIParams.selectedExtIndex !== -1) {
		const prev = document.getElementById(`ext_chip_${UIParams.selectedExtIndex}`);
		if (prev) prev.classList.remove('active');
	}

	if (wasActive) {
		UIParams.selectedExtIndex = -1;
		UIParams.selectedItemIndices.clear();
		UIParams.selectedItemMap.clear();
	} else {
		UIParams.selectedExtIndex = index;
		const next = document.getElementById(`ext_chip_${index}`);
		if (next) next.classList.add('active');
		refreshListForExtension(index);
	}

	renderVirtualList();
	updateFooter();
}

function refreshListForExtension(extIndex) {
	UIParams.selectedItemIndices.clear();
	UIParams.selectedItemMap.clear();

	const targetExt = UIParams.extensions[extIndex];
	const ending = targetExt ? targetExt.ending : '';
	const len = UIParams.validResultCount;

	for (let idx = 0; idx < len; idx++) {
		const result = UIParams.results[idx];
		if (!result || !result.extIndexes || !result.extIndexes.includes(extIndex)) continue;
		const downloadInfo = result.downloadUrls.find(u => u.extIdx === extIndex);
		if (downloadInfo) {
			applySelectionToVisibleMatch(idx, result, {
				url: downloadInfo.url,
				extIdx: extIndex,
				extensionEnding: ending,
				size: downloadInfo.size,
				sizeBytes: getInfoSizeBytes(downloadInfo),
				format: downloadInfo.format,
				name: downloadInfo.name
			});
		}
	}
}

function getSelectedTotalBytes() {
	let totalBytes = 0;
	UIParams.selectedItemIndices.forEach(idx => {
		const info = UIParams.selectedItemMap.get(idx);
		if (info) totalBytes += getInfoSizeBytes(info);
	});
	return totalBytes;
}

function calculateTotalSelectedSize() {
	return formatBytes(getSelectedTotalBytes());
}

function resolveDownloadInfoForResult(result) {
	if (!result) return null;
	if (UIParams.selectedCategory) {
		const m = getBestMatchForCategory(result, UIParams.selectedCategory);
		if (m) return m;
	} else if (UIParams.selectedExtIndex !== -1) {
		const targetExt = UIParams.extensions[UIParams.selectedExtIndex];
		const ending = targetExt ? targetExt.ending : '';
		const u = result.downloadUrls.find(item => item.extIdx === UIParams.selectedExtIndex);
		if (u) {
			return {
				url: u.url,
				extIdx: UIParams.selectedExtIndex,
				extensionEnding: ending,
				size: u.size,
				sizeBytes: getInfoSizeBytes(u),
				format: u.format,
				name: u.name
			};
		}
	}
	return getDefaultDownloadInfo(result);
}

function selectAllMatchingItems() {
	const useFiltered = Array.isArray(UIParams.filteredIndices);
	const total = useFiltered ? UIParams.filteredIndices.length : UIParams.validResultCount;

	for (let pos = 0; pos < total; pos++) {
		const idx = useFiltered ? UIParams.filteredIndices[pos] : pos;
		const result = UIParams.results[idx];
		if (!result) continue;
		const downloadInfo = resolveDownloadInfoForResult(result);
		if (downloadInfo) {
			UIParams.selectedItemIndices.add(idx);
			UIParams.selectedItemMap.set(idx, downloadInfo);
		}
	}
	renderVirtualList();
}

function deselectVisibleItems() {
	const useFiltered = Array.isArray(UIParams.filteredIndices);
	if (!useFiltered) {
		UIParams.selectedItemIndices.clear();
		UIParams.selectedItemMap.clear();
	} else {
		for (let pos = 0; pos < UIParams.filteredIndices.length; pos++) {
			const idx = UIParams.filteredIndices[pos];
			UIParams.selectedItemIndices.delete(idx);
			UIParams.selectedItemMap.delete(idx);
		}
	}
	renderVirtualList();
}

function updateFooter() {
	const count = UIParams.selectedItemIndices.size;
	const totalBytes = getSelectedTotalBytes();
	const selectionInfo = document.getElementById('selectionInfo');
	const startDownload = document.getElementById('startDownload');
	const startDriveBtn = document.getElementById('startDriveActionBtn');
	const formattedSize = formatBytes(totalBytes);
	const sizeText = formattedSize ? ` • ${formattedSize}` : '';

	if (selectionInfo) {
		selectionInfo.textContent = count > 0 ? `${count} selected${sizeText}` : '0 selected';
	}

	if (startDownload) {
		startDownload.disabled = count === 0;
		const span = document.createElement('span');
		span.textContent = count > 0 ? `Download (${count})` : 'Download';
		startDownload.replaceChildren(span);
	}

	if (startDriveBtn) {
		startDriveBtn.disabled = count === 0;
		const mode = UIParams.settings.driveMode || 'cloud';
		const cloudFmt = UIParams.settings.cloudExportFormat || 'colab';
		const fmtLabel = cloudFmt === 'rclone'
			? 'rclone (.sh)'
			: cloudFmt === 'rclone_ps1'
				? 'rclone (.ps1)'
				: 'Google Colab (.ipynb)';
		startDriveBtn.title = mode === 'cloud'
			? `Send to Google Drive via ${fmtLabel}`
			: 'Stream selected files directly to Google Drive';
		const span = document.createElement('span');
		span.textContent = mode === 'cloud' ? '☁️ Cloud' : '☁️ Drive';
		startDriveBtn.replaceChildren(span);
	}
}

function appendResultsBatch(newResults, startIndex) {
	if (!Array.isArray(newResults) || newResults.length === 0) return;

	let selectionChanged = false;
	const term = UIParams.searchTerm;

	for (let i = 0; i < newResults.length; i++) {
		const res = newResults[i];
		const idx = startIndex + i;
		if (!res) continue;

		if (!UIParams.results[idx]) {
			UIParams.validResultCount++;
		}
		UIParams.results[idx] = res;
		indexNewResult(res);

		if (term && Array.isArray(UIParams.filteredIndices)) {
			if (res._titleLower && res._titleLower.includes(term)) {
				UIParams.filteredIndices.push(idx);
			}
		}

		// Auto-select matching items during live scan
		if (UIParams.selectedCategory) {
			const bestMatch = getBestMatchForCategory(res, UIParams.selectedCategory);
			if (bestMatch) {
				UIParams.selectedItemIndices.add(idx);
				UIParams.selectedItemMap.set(idx, bestMatch);
				selectionChanged = true;
			}
		} else if (UIParams.selectedExtIndex !== -1 && res.extIndexes && res.extIndexes.includes(UIParams.selectedExtIndex)) {
			const targetExt = UIParams.extensions[UIParams.selectedExtIndex];
			const ending = targetExt ? targetExt.ending : '';
			const u = res.downloadUrls.find(item => item.extIdx === UIParams.selectedExtIndex);
			if (u) {
				UIParams.selectedItemIndices.add(idx);
				UIParams.selectedItemMap.set(idx, {
					url: u.url,
					extIdx: UIParams.selectedExtIndex,
					extensionEnding: ending,
					size: u.size,
					sizeBytes: getInfoSizeBytes(u),
					format: u.format,
					name: u.name
				});
				selectionChanged = true;
			}
		}
	}

	renderVirtualList();
	updateListTitle();
	if (selectionChanged) updateFooter();
}

function updateScansBadge(scansList) {
	if (!Array.isArray(scansList)) return;
	UIParams.scansList = scansList;
	const btn = document.getElementById('scansMenuBtn');
	const label = document.getElementById('scansMenuLabel');
	const dot = document.getElementById('scansActiveDot');
	if (!btn || !label || !dot) return;

	if (scansList.length === 0) {
		btn.hidden = true;
		return;
	}
	btn.hidden = false;
	const activeCount = scansList.filter(s => s.isActive).length;
	dot.hidden = activeCount === 0;
	label.textContent = activeCount > 0
		? `Scans (${activeCount} active)`
		: `Scans (${scansList.length})`;

	const dropdown = document.getElementById('scansDropdown');
	if (dropdown && !dropdown.hidden) {
		renderScansDropdownList(scansList, UIParams.activeScanKey, switchToScanKey, deleteScanByKey);
	}
}

function refreshScansListFromBackground() {
	chrome.runtime.sendMessage({ action: 'listScans' }, (response) => {
		if (chrome.runtime.lastError || !response) return;
		if (response.scans) updateScansBadge(response.scans);
	});
}

function messageBelongsToActiveScan(message) {
	if (!message) return false;
	if (message.scanKey && UIParams.activeScanKey) {
		return message.scanKey === UIParams.activeScanKey;
	}
	if (message.tabId != null && tabId != null) {
		return message.tabId === tabId;
	}
	return true;
}

// Background message listener
chrome.runtime.onMessage.addListener((message) => {
	if (!messageBelongsToActiveScan(message)) {
		if (message.action === 'scanComplete') refreshScansListFromBackground();
		return;
	}

	if (message.action === 'scanBatchUpdate') {
		if (message.message) renderStatus(message.message);
		if (Array.isArray(message.newResults) && message.newResults.length > 0) {
			const startIdx = typeof message.startIndex === 'number' ? message.startIndex : UIParams.results.length;
			appendResultsBatch(message.newResults, startIdx);
		}
		if (Array.isArray(message.extensions)) {
			renderExtensions(message.extensions);
		}
		if (typeof message.current !== 'undefined' && typeof message.max !== 'undefined') {
			renderProgressBar(message.current, message.max, message.totalDiscovered, message);
		}
	} else if (message.action === 'updateProgress') {
		if (message.message) renderStatus(message.message);
		if (typeof message.current !== 'undefined' && typeof message.max !== 'undefined') {
			renderProgressBar(message.current, message.max, message.totalDiscovered, message);
		}
	} else if (message.action === 'error') {
		renderStatus(message.message, 'error');
		updateExtensionsFromBackground();
	} else if (message.action === 'scanComplete') {
		scan = false;
		const stopBtn = document.getElementById('stopScanBtn');
		if (stopBtn) stopBtn.textContent = 'Rescan';

		if (Array.isArray(message.extensions)) {
			renderExtensions(message.extensions);
		} else {
			updateExtensionsFromBackground();
		}

		if (typeof message.totalScanned !== 'undefined') {
			renderProgressBar(message.totalScanned, message.totalScanned, message.totalResults, message);
		} else {
			renderProgressBar(message.totalResults, message.totalResults, message.totalResults, message);
		}

		if (message.stopped) {
			renderStatus(message.message);
		} else if (!UIParams.selectedCategory && UIParams.selectedExtIndex === -1 && UIParams.extensions.length > 0) {
			renderStatus(`Scan complete (${UIParams.validResultCount} files) — select format or category.`);
		} else {
			renderStatus(message.message || `Scan completed! ${message.totalResults} items found.`);
		}

		renderVirtualList();
		refreshScansListFromBackground();
	}
});

function updateExtensionsFromBackground() {
	if (!UIParams.activeScanKey && !tabId) return;
	chrome.runtime.sendMessage({
		action: 'getExtensions',
		scanKey: UIParams.activeScanKey,
		tabId
	}, function (response) {
		if (chrome.runtime.lastError) return;
		renderExtensions(response && response.extensions ? response.extensions : []);
	});
}

function isSupportedArchiveUrl(url) {
	if (!url || !url.includes('archive.org')) return false;
	return url.includes('/details') || url.includes('/search.php') || url.includes('/search') || url.includes('/download');
}

async function startAutoScan(tab) {
	if (!tab || !isSupportedArchiveUrl(tab.url)) {
		document.getElementById('badUrl').hidden = false;
		return;
	}
	document.getElementById('badUrl').hidden = true;

	tabId = tab.id;
	const scanKey = normalizeArchiveScanKey(tab.url);
	UIParams.activeScanKey = scanKey;
	resetUIParamsForNewScan();
	renderVirtualList();
	updateFooter();

	let collectionIdentifier = '';
	const detailsMatch = tab.url.match(/details\/([^/?#]+)/);
	const downloadMatch = tab.url.match(/download\/([^/?#]+)/);

	if (detailsMatch) {
		collectionIdentifier = detailsMatch[1];
	} else if (downloadMatch) {
		collectionIdentifier = downloadMatch[1];
	}

	const isTopLevel = TOP_LEVEL_MEDIATYPES.has(collectionIdentifier);
	const isSearch = tab.url.includes('/search') || tab.url.includes('/search.php') || isTopLevel;
	const isUserProfile = collectionIdentifier.startsWith('@');
	const isSingleItem = !isSearch && !isUserProfile && !tab.url.includes('?') && !tab.url.includes('pub_');

	const allParams = {};
	try {
		const urlObj = new URL(tab.url);
		urlObj.searchParams.forEach((value, key) => {
			if (!allParams[key]) allParams[key] = value;
			else if (Array.isArray(allParams[key])) allParams[key].push(value);
			else allParams[key] = [allParams[key], value];
		});
	} catch (e) {
		console.warn('Failed to parse URL search params:', e);
	}

	// Extract visible item identifiers (including open Shadow DOM) for accurate profile uploader detection
	let visibleIdentifiers = [];
	if (isUserProfile) {
		try {
			if (chrome.scripting && chrome.scripting.executeScript) {
				const res = await chrome.scripting.executeScript({
					target: { tabId: tab.id },
					func: () => {
						const ids = [];
						const skip = new Set(['texts', 'movies', 'audio', 'software', 'image', 'etree', 'web', 'about', 'account', 'help', 'donate', 'blog', 'projects', 'search']);
						const seenRoots = new Set();

						const collectFromRoot = (root) => {
							if (!root || seenRoots.has(root)) return;
							seenRoots.add(root);
							const anchors = root.querySelectorAll('a[href*="/details/"]');
							for (let i = 0; i < anchors.length && ids.length < 15; i++) {
								if (anchors[i].closest && anchors[i].closest('ia-topnav, header, nav, .navbar')) continue;
								const href = anchors[i].getAttribute('href') || '';
								const m = href.match(/\/details\/([^/?#]+)/);
								if (m) {
									const id = m[1];
									if (!id.startsWith('@') && !id.startsWith('fav-') && !skip.has(id) && !ids.includes(id)) {
										ids.push(id);
									}
								}
							}
							const allEls = root.querySelectorAll('*');
							for (let i = 0; i < allEls.length && ids.length < 15; i++) {
								const tag = (allEls[i].tagName || '').toLowerCase();
								if (tag === 'ia-topnav' || tag === 'header' || tag === 'nav') continue;
								if (allEls[i].shadowRoot) {
									collectFromRoot(allEls[i].shadowRoot);
								}
							}
						};

						const mainScope = document.querySelector('user-profile, collection-browser, main, #maincontent') || document;
						collectFromRoot(mainScope);
						return ids.slice(0, 10);
					}
				});
				if (res && res[0] && res[0].result) {
					visibleIdentifiers = res[0].result;
				}
			}
		} catch (e) {}
	}

	scan = true;
	UIParams.activeCollectionName = collectionIdentifier || (allParams.query || allParams.q || 'downloads');
	const stopBtn = document.getElementById('stopScanBtn');
	if (stopBtn) stopBtn.textContent = 'Stop Scan';
	renderScanTargetBar(`Scanning: ${collectionIdentifier || (allParams.query || allParams.q || 'Archive.org')}`, tab.url);
	renderStatus('Searching Archive.org...');
	renderProgressBar(0, 0, 0);

	chrome.runtime.sendMessage({
		action: 'startFetching',
		scanKey,
		url: tab.url,
		collectionIdentifier,
		isSingleItem,
		isSearch,
		isUserProfile,
		visibleIdentifiers,
		allParams,
		tabId
	}, () => {
		if (!chrome.runtime.lastError) refreshScansListFromBackground();
	});
}

async function streamRemainingSlices(scanKey, startOffset, totalResults, token) {
	let offset = startOffset;
	const SLICE_SIZE = 1500;

	while (offset < totalResults) {
		if (token !== sliceLoadToken || UIParams.activeScanKey !== scanKey) return false;
		const resp = await new Promise((resolve) => {
			chrome.runtime.sendMessage({
				action: 'getResultsSlice',
				scanKey,
				offset,
				limit: SLICE_SIZE
			}, (r) => {
				if (chrome.runtime.lastError) resolve(null);
				else resolve(r);
			});
		});

		if (!resp || !Array.isArray(resp.items) || resp.items.length === 0) break;
		if (token !== sliceLoadToken || UIParams.activeScanKey !== scanKey) return false;

		appendResultsBatch(resp.items, offset);
		offset += resp.items.length;
		if (resp.totalResults > totalResults) totalResults = resp.totalResults;
		await new Promise(r => setTimeout(r, 0));
	}
	return token === sliceLoadToken && UIParams.activeScanKey === scanKey;
}

function hydrateFromGetResultsResponse(response, isBackgroundView = false) {
	document.getElementById('badUrl').hidden = true;
	UIParams.activeScanKey = response.scanKey;
	UIParams.activeCollectionName = response.collectionIdentifier || response.displayTitle || 'downloads';
	if (response.tabId != null) tabId = response.tabId;

	resetUIParamsForNewScan();
	const token = sliceLoadToken;

	const targetName = response.displayTitle || response.collectionIdentifier || response.scanKey;
	renderScanTargetBar(
		isBackgroundView ? `Background scan: ${targetName}` : `Target: ${targetName}`,
		response.pageHref || response.scanKey
	);

	if (Array.isArray(response.extensions) && response.extensions.length > 0) {
		UIParams.extensions = response.extensions;
	}
	if (Array.isArray(response.results) && response.results.length > 0) {
		appendResultsBatch(response.results, 0);
	}
	renderExtensions(response.extensions || []);

	if (typeof response.current !== 'undefined' && typeof response.max !== 'undefined') {
		renderProgressBar(response.current, response.max, response.totalResults || response.results.length, response);
	}

	const isStillScanning = !response.scanDone && !response.stoppedByUser;
	const stopBtn = document.getElementById('stopScanBtn');

	if (isStillScanning) {
		scan = true;
		const count = response.totalResults || response.results.length;
		const fileText = count > response.current ? ` (${count} files discovered)` : '';
		renderStatus(response.isFetchingIdentifiers
			? 'Searching Archive.org...'
			: `Scanning: ${response.current} / ${response.max} items...${fileText}`);
		if (stopBtn) stopBtn.textContent = 'Stop Scan';
	} else {
		scan = false;
		if (stopBtn) stopBtn.textContent = 'Rescan';
		if (response.stoppedByUser) {
			renderStatus(`Scan stopped. ${response.current} items scanned • ${response.totalResults} files found.`);
		} else if (response.extensions && response.extensions.length > 0) {
			renderStatus(`Scan complete (${response.totalResults} files) — select format or category.`);
		} else {
			renderStatus(`Scan completed! ${response.max || response.results.length} items scanned • ${response.totalResults} files found.`);
		}
	}

	UIParams.isTxtImport = !!response.isTxtImport || String(response.scanKey || '').startsWith('txt://');
	UIParams.folderModeOverride = response.folderModeOverride || null;
	if (UIParams.isTxtImport && stopBtn && !isStillScanning) {
		stopBtn.textContent = '+ Import TXT';
	}

	const shouldAutoSelect = pendingAutoSelectScanKey && pendingAutoSelectScanKey === response.scanKey;
	if (shouldAutoSelect) pendingAutoSelectScanKey = null;

	if (response.scans) {
		updateScansBadge(response.scans);
	}

	updateFooter();
	renderVirtualList();

	if (response.totalResults > (response.results ? response.results.length : 0)) {
		if (shouldAutoSelect) {
			renderStatus(`Loading ${response.results.length.toLocaleString()} / ${response.totalResults.toLocaleString()} links...`);
		}
		streamRemainingSlices(response.scanKey, response.results.length, response.totalResults, token).then((completed) => {
			if (completed && shouldAutoSelect && UIParams.activeScanKey === response.scanKey) {
				selectAllMatchingItems();
				updateFooter();
				renderStatus(`Loaded ${UIParams.validResultCount.toLocaleString()} files — ready for Download or Cloud Export.`);
			}
		});
	} else if (shouldAutoSelect) {
		selectAllMatchingItems();
		updateFooter();
		renderStatus(`Loaded ${UIParams.validResultCount.toLocaleString()} files — ready for Download or Cloud Export.`);
	}

	if (response.downloadStatus === DOWNLOAD_STATUS.started) {
		if (typeof showDownloadView === 'function') showDownloadView();
	}
}

function switchToScanKey(scanKey, isBackgroundView = false) {
	const dropdown = document.getElementById('scansDropdown');
	if (dropdown) dropdown.hidden = true;

	chrome.runtime.sendMessage({
		action: 'getResults',
		scanKey,
		limit: 1500
	}, function (response) {
		if (chrome.runtime.lastError || !response || !response.exists) {
			showToast('Could not load scan.');
			return;
		}
		const txtView = document.getElementById('txtImportView');
		if (txtView) txtView.hidden = true;
		document.getElementById('downloadsView').hidden = true;
		document.getElementById('settingsView').hidden = true;
		document.getElementById('searchView').hidden = false;
		hydrateFromGetResultsResponse(response, isBackgroundView);
	});
}

function deleteScanByKey(scanKey) {
	const wasCurrent = scanKey === UIParams.activeScanKey;
	chrome.runtime.sendMessage({ action: 'deleteScan', scanKey }, (response) => {
		if (chrome.runtime.lastError || !response) return;
		updateScansBadge(response.scans || []);
		if (wasCurrent) {
			if (response.scans && response.scans.length > 0) {
				switchToScanKey(response.scans[0].scanKey);
			} else if (UIParams.isTxtImport) {
				openTxtImportView();
			} else {
				UIParams.activeScanKey = null;
				resetUIParamsForNewScan();
				renderVirtualList();
				updateFooter();
				getCurrentTab((tab) => {
					if (!tab || !isSupportedArchiveUrl(tab.url)) {
						document.getElementById('badUrl').hidden = false;
					} else if (UIParams.isTxtImport) {
				openTxtImportView();
			} else {
						renderStatus('Ready to scan');
						const stopBtn = document.getElementById('stopScanBtn');
						if (stopBtn) stopBtn.textContent = 'Start Scan';
						scan = false;
					}
				});
			}
		}
	});
}

function initPopup(tab) {
	// Check if opened in Full-Tab Mode (?scanKey=... or ?mode=txt)
	const pageParams = new URLSearchParams(window.location.search);
	if (pageParams.get('mode') === 'txt') {
		isFullTabMode = true;
		if (tab && tab.id != null) tabId = tab.id;
		document.body.classList.add('full-tab-mode');
		const openTabBtn = document.getElementById('openTabBtn');
		if (openTabBtn) openTabBtn.hidden = true;
		chrome.runtime.sendMessage({ action: 'listScans' }, (listResp) => {
			if (!chrome.runtime.lastError && listResp && Array.isArray(listResp.scans)) {
				updateScansBadge(listResp.scans);
			}
		});
		openTxtImportView();
		return;
	}
	const explicitScanKey = pageParams.get('scanKey');
	if (explicitScanKey) {
		isFullTabMode = true;
		document.body.classList.add('full-tab-mode');
		const openTabBtn = document.getElementById('openTabBtn');
		if (openTabBtn) openTabBtn.hidden = true;

		chrome.runtime.sendMessage({
			action: 'getResults',
			scanKey: explicitScanKey,
			limit: 1500
		}, function (response) {
			if (!chrome.runtime.lastError && response && response.exists) {
				hydrateFromGetResultsResponse(response);
			} else if (UIParams.isTxtImport) {
				openTxtImportView();
			} else {
				refreshScansListFromBackground();
				document.getElementById('badUrl').hidden = false;
			}
		});
		return;
	}

	if (tab) tabId = tab.id;
	const isOnArchiveDomain = !!(tab && tab.url && tab.url.includes('archive.org'));
	const isArchiveTab = !!(tab && isSupportedArchiveUrl(tab.url));

	if (isArchiveTab) {
		const targetScanKey = normalizeArchiveScanKey(tab.url);
		chrome.runtime.sendMessage({
			action: 'getResults',
			scanKey: targetScanKey,
			url: tab.url,
			tabId: tab.id,
			limit: 1500
		}, function (response) {
			if (chrome.runtime.lastError) {
				startAutoScan(tab);
				return;
			}
			if (response && response.scans) {
				updateScansBadge(response.scans);
			}
			// Never serve an old empty (0-result) finished scan cache; re-scan current URL cleanly
			const isStaleEmpty = response && response.exists && response.scanDone &&
				!response.stoppedByUser && (response.totalResults || 0) === 0;
			if (response && response.exists && !isStaleEmpty) {
				hydrateFromGetResultsResponse(response, false);
			} else if (UIParams.isTxtImport) {
				openTxtImportView();
			} else {
				startAutoScan(tab);
			}
		});
	} else if (isOnArchiveDomain) {
		// On non-scannable archive.org pages (e.g. homepage), do not pretend it's an old scan; offer button if scans exist
		document.getElementById('badUrl').hidden = false;
		chrome.runtime.sendMessage({ action: 'listScans' }, (listResp) => {
			if (!chrome.runtime.lastError && listResp && listResp.scans && listResp.scans.length > 0) {
				updateScansBadge(listResp.scans);
				const viewBgBtn = document.getElementById('viewBackgroundScansBtn');
				if (viewBgBtn) {
					viewBgBtn.hidden = false;
					viewBgBtn.textContent = `View Active Scans (${listResp.scans.length})`;
				}
			}
		});
	} else {
		// Off-site (e.g. user switched to Google/YouTube while scan runs): auto-attach to active/recent scan
		chrome.runtime.sendMessage({ action: 'listScans' }, (listResp) => {
			if (!chrome.runtime.lastError && listResp && listResp.scans && listResp.scans.length > 0) {
				updateScansBadge(listResp.scans);
				switchToScanKey(listResp.scans[0].scanKey, true);
			} else if (UIParams.isTxtImport) {
				openTxtImportView();
			} else {
				document.getElementById('badUrl').hidden = false;
			}
		});
	}
}

function setupTheme() {
	const themeToggleBtn = document.getElementById('themeToggle');
	if (!themeToggleBtn) return;

	chrome.storage.local.get(['app_theme'], (res) => {
		const isDark = (res && res.app_theme === 'dark') ||
			((!res || !res.app_theme) && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
		if (isDark) {
			document.body.classList.add('dark-mode');
			themeToggleBtn.textContent = '☀️';
		} else {
			document.body.classList.remove('dark-mode');
			themeToggleBtn.textContent = '🌙';
		}
	});

	themeToggleBtn.addEventListener('click', () => {
		const isCurrentlyDark = document.body.classList.toggle('dark-mode');
		themeToggleBtn.textContent = isCurrentlyDark ? '☀️' : '🌙';
		chrome.storage.local.set({ app_theme: isCurrentlyDark ? 'dark' : 'light' });
	});
}

function runInstantSearchFilter(rawTerm) {
	const term = rawTerm.toLowerCase().trim();
	UIParams.searchTerm = term;

	if (!term) {
		UIParams.filteredIndices = null;
	} else {
		const matched = [];
		const len = UIParams.results.length;
		for (let i = 0; i < len; i++) {
			const res = UIParams.results[i];
			if (res && res._titleLower && res._titleLower.includes(term)) {
				matched.push(i);
			}
		}
		UIParams.filteredIndices = matched;
	}

	resetVirtualListScroll();
	updateListTitle();
	renderVirtualList();
}

function setupInstantSearch() {
	const filterInput = document.getElementById('filterInput');
	const clearFilterBtn = document.getElementById('clearFilterBtn');
	if (!filterInput) return;

	filterInput.addEventListener('input', (e) => {
		const rawVal = e.target.value;
		if (clearFilterBtn) clearFilterBtn.hidden = rawVal.trim() === '';

		if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
		const delay = UIParams.validResultCount > 500 ? 100 : 0;
		if (delay === 0) {
			runInstantSearchFilter(rawVal);
		} else {
			searchDebounceTimer = setTimeout(() => {
				runInstantSearchFilter(rawVal);
			}, delay);
		}
	});

	if (clearFilterBtn) {
		clearFilterBtn.addEventListener('click', () => {
			filterInput.value = '';
			clearFilterBtn.hidden = true;
			runInstantSearchFilter('');
			filterInput.focus();
		});
	}
}

// Event Listeners
document.addEventListener('DOMContentLoaded', function () {
	initVirtualList();
	setupTheme();
	setupInstantSearch();

	getCurrentTab(function (tab) {
		initPopup(tab);
	});

	const closeBtn = document.getElementById('closeBtn');
	if (closeBtn) closeBtn.addEventListener('click', () => window.close());

	const viewBgBtn = document.getElementById('viewBackgroundScansBtn');
	if (viewBgBtn) {
		viewBgBtn.addEventListener('click', () => {
			if (UIParams.scansList && UIParams.scansList.length > 0) {
				switchToScanKey(UIParams.scansList[0].scanKey, true);
			}
		});
	}

	const openTabBtn = document.getElementById('openTabBtn');
	if (openTabBtn) {
		openTabBtn.addEventListener('click', () => {
			const targetUrl = UIParams.activeScanKey
				? chrome.runtime.getURL(`popup.html?scanKey=${encodeURIComponent(UIParams.activeScanKey)}`)
				: chrome.runtime.getURL('popup.html');
			chrome.tabs.create({ url: targetUrl });
		});
	}

	const importTxtBtn = document.getElementById('importTxtBtn');
	if (importTxtBtn) {
		importTxtBtn.addEventListener('click', () => openTxtImportView());
	}

	const noticeImportTxtBtn = document.getElementById('noticeImportTxtBtn');
	if (noticeImportTxtBtn) {
		noticeImportTxtBtn.addEventListener('click', () => openTxtImportView());
	}

	const scansMenuBtn = document.getElementById('scansMenuBtn');
	const scansDropdown = document.getElementById('scansDropdown');
	const closeScansDropdownBtn = document.getElementById('closeScansDropdownBtn');

	if (scansMenuBtn && scansDropdown) {
		scansMenuBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			const willOpen = scansDropdown.hidden;
			scansDropdown.hidden = !willOpen;
			if (willOpen) {
				renderScansDropdownList(UIParams.scansList, UIParams.activeScanKey, switchToScanKey, deleteScanByKey);
				refreshScansListFromBackground();
			}
		});
	}

	if (closeScansDropdownBtn && scansDropdown) {
		closeScansDropdownBtn.addEventListener('click', () => {
			scansDropdown.hidden = true;
		});
	}

	document.addEventListener('click', (e) => {
		if (scansDropdown && !scansDropdown.hidden) {
			if (!scansDropdown.contains(e.target) && e.target !== scansMenuBtn && !scansMenuBtn.contains(e.target)) {
				scansDropdown.hidden = true;
			}
		}
	});

	const stopBtn = document.getElementById('stopScanBtn');
	if (stopBtn) {
		stopBtn.addEventListener('click', (e) => {
			if (scan) {
				scan = false;
				e.target.textContent = 'Stopping...';
				chrome.runtime.sendMessage({
					action: 'stopFetching',
					scanKey: UIParams.activeScanKey,
					tabId
				}, () => {
					e.target.textContent = 'Rescan';
					refreshScansListFromBackground();
				});
			} else if (UIParams.isTxtImport) {
				openTxtImportView();
			} else {
				const activeKey = UIParams.activeScanKey;
				getCurrentTab((t) => {
					if (t && isSupportedArchiveUrl(t.url) && (!activeKey || normalizeArchiveScanKey(t.url) === activeKey)) {
						startAutoScan(t);
					} else if (activeKey) {
						// Re-scan current scanKey from background pageHref even if user is on another tab!
						const scanMeta = UIParams.scansList.find(s => s.scanKey === activeKey);
						if (scanMeta && scanMeta.pageHref) {
							startAutoScan({ id: tabId, url: scanMeta.pageHref });
						} else if (UIParams.isTxtImport) {
				openTxtImportView();
			} else {
							showToast('Navigate to the Archive.org tab to rescan.');
						}
					}
				});
			}
		});
	}

	const selectAllBtn = document.getElementById('selectAllBtn');
	if (selectAllBtn) {
		selectAllBtn.addEventListener('click', () => {
			selectAllMatchingItems();
			updateFooter();
		});
	}

	const selectNoneBtn = document.getElementById('selectNoneBtn');
	if (selectNoneBtn) {
		selectNoneBtn.addEventListener('click', () => {
			deselectVisibleItems();
			updateFooter();
		});
	}

	const startDownloadBtn = document.getElementById('startDownload');
	if (startDownloadBtn) {
		startDownloadBtn.addEventListener('click', () => onStartDownloadClick('local'));
	}

	// ========================================================================
	// Google Drive Split Button, Cloud Export & Settings Controller
	// ========================================================================
	initSettingsAndDriveControls();

	const createTxtBtn = document.getElementById('createTxtBtn');
	if (createTxtBtn) {
		createTxtBtn.addEventListener('click', () => {
			if (UIParams.selectedItemIndices.size === 0) {
				showToast('Please select files first.');
				return;
			}

			const urls = [];
			UIParams.selectedItemIndices.forEach(idx => {
				const info = UIParams.selectedItemMap.get(idx);
				if (info && info.url) {
					urls.push(info.url);
				} else if (UIParams.isTxtImport) {
				openTxtImportView();
			} else {
					const result = UIParams.results[idx];
					if (result && result.downloadUrls && result.downloadUrls.length > 0) {
						urls.push(result.downloadUrls[0].url);
					}
				}
			});

			if (urls.length > 0) {
				createDownloadLink(urls.join('\r\n'));
				showToast(`Exported ${urls.length} links.`);
			}
		});
	}

	initTxtImportControls();
});

// Handling Checkbox Clicks (Delegation on virtualized rows)
document.addEventListener('change', (e) => {
	if (e.target.matches('.item-checkbox')) {
		const li = e.target.closest('.list-item');
		if (!li) return;
		const idx = parseInt(li.getAttribute('data-idx'), 10);
		const result = UIParams.results[idx];

		if (e.target.checked && result) {
			const downloadInfo = resolveDownloadInfoForResult(result);
			if (downloadInfo) {
				UIParams.selectedItemIndices.add(idx);
				UIParams.selectedItemMap.set(idx, downloadInfo);
			}
		} else {
			UIParams.selectedItemIndices.delete(idx);
			UIParams.selectedItemMap.delete(idx);
		}

		renderVirtualList();
		updateFooter();
	}
});

// ============================================================================
// Google Drive & Settings Management
// ============================================================================

function updateDriveAuthBadgeUI(auth, settings) {
	const badge = document.getElementById('driveAuthBadge');
	const connectBtn = document.getElementById('driveConnectBtn');
	const disconnectBtn = document.getElementById('driveDisconnectBtn');
	if (!badge || !connectBtn || !disconnectBtn) return;

	const valid = !!(auth && auth.accessToken && auth.expiresAt > Date.now() + 30000);
	if (valid) {
		badge.textContent = auth.email ? `Connected: ${auth.email}` : 'Connected';
		badge.className = 'auth-badge connected';
		connectBtn.textContent = 'Reconnect Account';
		disconnectBtn.hidden = false;
	} else {
		badge.textContent = auth && auth.email ? `Expired (${auth.email})` : 'Not connected';
		badge.className = 'auth-badge disconnected';
		connectBtn.textContent = 'Connect Google Drive';
		disconnectBtn.hidden = !(auth && auth.accessToken);
	}

	if (settings) {
		UIParams.settings = settings;
		updateFooter();
	}
}

function updateModeCardVisibility(mode) {
	const apiCard = document.getElementById('apiSettingsCard');
	const cloudCard = document.getElementById('cloudSettingsCard');
	if (apiCard) apiCard.hidden = mode !== 'api';
	if (cloudCard) cloudCard.hidden = mode === 'api';
}

function populateSettingsForm(settings, driveAuth, redirectUrl) {
	const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
	UIParams.settings = s;

	const modeApi = document.getElementById('modeApiRadio');
	const modeCloud = document.getElementById('modeCloudRadio');
	const mode = s.driveMode || 'cloud';
	if (modeApi) modeApi.checked = mode === 'api';
	if (modeCloud) modeCloud.checked = mode !== 'api';
	updateModeCardVisibility(mode);

	const clientIdInput = document.getElementById('settingClientId');
	const redirectInput = document.getElementById('redirectUriInput');
	const chunkSel = document.getElementById('settingDriveChunkSize');
	const driveConcSel = document.getElementById('settingDriveConcurrency');
	const skipCb = document.getElementById('settingDriveSkipExisting');
	const cloudFmtSel = document.getElementById('settingCloudFormat');
	const cloudSpeedSel = document.getElementById('settingCloudSpeed');
	const rcloneInput = document.getElementById('settingRcloneRemote');
	const rootInput = document.getElementById('settingRootFolder');
	const localConcSel = document.getElementById('settingLocalConcurrency');
	const folderModeSel = document.getElementById('settingFolderMode');
	const subCb = document.getElementById('settingUseSubfolders');

	const resolved = resolveCloudTransferProfile(s);
	if (clientIdInput) clientIdInput.value = s.googleClientId || '';
	if (redirectInput) redirectInput.value = redirectUrl || '';
	if (chunkSel) chunkSel.value = String(s.driveChunkSizeMB || 8);
	if (driveConcSel) driveConcSel.value = String(s.driveConcurrency || 2);
	if (skipCb) skipCb.checked = s.driveSkipExisting !== false;
	if (cloudFmtSel) cloudFmtSel.value = s.cloudExportFormat || 'colab';
	if (cloudSpeedSel) cloudSpeedSel.value = resolved.cloudSpeed;
	if (rcloneInput) rcloneInput.value = s.rcloneRemote || 'gdrive';
	if (rootInput) rootInput.value = s.driveRootFolder || 'ArchiveDownloader';
	if (localConcSel) localConcSel.value = String(s.localConcurrency || 5);
	if (folderModeSel) folderModeSel.value = s.folderMode || 'per_link';
	if (subCb) subCb.checked = s.useSubfolders !== false;

	updateDriveAuthBadgeUI(driveAuth, s);
}

function readSettingsFromForm() {
	const modeApi = document.getElementById('modeApiRadio');
	const clientIdInput = document.getElementById('settingClientId');
	const chunkSel = document.getElementById('settingDriveChunkSize');
	const driveConcSel = document.getElementById('settingDriveConcurrency');
	const skipCb = document.getElementById('settingDriveSkipExisting');
	const cloudFmtSel = document.getElementById('settingCloudFormat');
	const cloudSpeedSel = document.getElementById('settingCloudSpeed');
	const rcloneInput = document.getElementById('settingRcloneRemote');
	const rootInput = document.getElementById('settingRootFolder');
	const localConcSel = document.getElementById('settingLocalConcurrency');
	const folderModeSel = document.getElementById('settingFolderMode');
	const subCb = document.getElementById('settingUseSubfolders');

	return {
		driveMode: (modeApi && modeApi.checked) ? 'api' : 'cloud',
		googleClientId: clientIdInput ? clientIdInput.value.trim() : '',
		driveChunkSizeMB: chunkSel ? parseInt(chunkSel.value, 10) || 8 : 8,
		driveConcurrency: driveConcSel ? parseInt(driveConcSel.value, 10) || 2 : 2,
		driveSkipExisting: skipCb ? skipCb.checked : true,
		cloudExportFormat: cloudFmtSel ? cloudFmtSel.value : 'colab',
		cloudSpeed: cloudSpeedSel ? cloudSpeedSel.value : 'safe',
		rcloneRemote: (rcloneInput && rcloneInput.value.trim()) || 'gdrive',
		driveRootFolder: (rootInput && rootInput.value.trim()) || 'ArchiveDownloader',
		localConcurrency: localConcSel ? parseInt(localConcSel.value, 10) || 5 : 5,
		folderMode: folderModeSel ? folderModeSel.value : 'per_link',
		useSubfolders: subCb ? subCb.checked : true
	};
}

function persistFormSettings(showFeedback = false) {
	const newSettings = readSettingsFromForm();
	UIParams.settings = newSettings;
	updateModeCardVisibility(newSettings.driveMode);
	updateFooter();

	chrome.runtime.sendMessage({
		action: 'saveSettings',
		settings: newSettings
	}, () => {
		if (!chrome.runtime.lastError && showFeedback) {
			showToast('Settings saved.');
		}
	});
}

function loadSettingsFromBackground(populateUi = false) {
	chrome.runtime.sendMessage({ action: 'getSettings' }, (resp) => {
		if (chrome.runtime.lastError || !resp) return;
		UIParams.settings = { ...DEFAULT_SETTINGS, ...(resp.settings || {}) };
		updateFooter();
		if (populateUi) {
			populateSettingsForm(UIParams.settings, resp.driveAuth, resp.redirectUrl);
		}
	});
}

function openSettingsView() {
	const driveMenu = document.getElementById('driveActionMenu');
	if (driveMenu) driveMenu.hidden = true;
	const settingsView = document.getElementById('settingsView');
	if (settingsView) settingsView.hidden = false;
	loadSettingsFromBackground(true);
}

function closeSettingsView() {
	persistFormSettings(false);
	const settingsView = document.getElementById('settingsView');
	if (settingsView) settingsView.hidden = true;
}

async function triggerCloudExport(formatOverride = null) {
	if (UIParams.selectedItemIndices.size === 0) {
		showToast('Please select files first.');
		return;
	}
	const entries = collectSelectedTransferEntries().filter(e => e.url);
	if (entries.length === 0) {
		showToast('No valid file URLs selected.');
		return;
	}

	const format = formatOverride || UIParams.settings.cloudExportFormat || 'colab';
	const colName = UIParams.activeCollectionName || 'downloads';
	const rootFolder = UIParams.settings.driveRootFolder || 'ArchiveDownloader';
	const safeCol = sanitizeCloudFolder(colName, 'downloads');
	const exportSettings = UIParams.folderModeOverride
		? { ...UIParams.settings, folderMode: UIParams.folderModeOverride }
		: UIParams.settings;

	if (format === 'rclone') {
		showToast('Building rclone (.sh) script...');
		const remote = UIParams.settings.rcloneRemote || 'gdrive';
		const script = await buildRcloneScript(entries, colName, rootFolder, remote, exportSettings);
		downloadTextArtifact(script, `archive_rclone_${safeCol}.sh`, 'text/x-shellscript');
		showToast(`rclone (.sh) exported (${entries.length} files).`);
	} else if (format === 'rclone_ps1') {
		showToast('Building rclone Windows (.ps1) script...');
		const remote = UIParams.settings.rcloneRemote || 'gdrive';
		const script = await buildRclonePowerShellScript(entries, colName, rootFolder, remote, exportSettings);
		downloadTextArtifact(script, `archive_rclone_${safeCol}.ps1`, 'text/plain');
		showToast(`rclone (.ps1) exported (${entries.length} files).`);
	} else {
		showToast('Preparing Colab notebook...');
		const nb = await buildColabNotebook(entries, colName, rootFolder, exportSettings);
		downloadTextArtifact(nb, `archive_colab_${safeCol}.ipynb`, 'application/x-ipynb+json');
		const hintBar = document.getElementById('colabHintBar');
		if (hintBar) hintBar.hidden = false;
		showToast(`Colab notebook exported (${entries.length} files).`);
	}
}

function initSettingsAndDriveControls() {
	loadSettingsFromBackground(false);

	const settingsBtn = document.getElementById('settingsBtn');
	const closeSettingsBtn = document.getElementById('closeSettingsBtn');
	const saveSettingsBtn = document.getElementById('saveSettingsBtn');

	if (settingsBtn) settingsBtn.addEventListener('click', openSettingsView);
	if (closeSettingsBtn) closeSettingsBtn.addEventListener('click', closeSettingsView);
	if (saveSettingsBtn) {
		saveSettingsBtn.addEventListener('click', () => {
			persistFormSettings(true);
			const settingsView = document.getElementById('settingsView');
			if (settingsView) settingsView.hidden = true;
		});
	}

	['modeApiRadio', 'modeCloudRadio', 'settingDriveChunkSize', 'settingDriveConcurrency',
		'settingDriveSkipExisting', 'settingCloudFormat', 'settingCloudSpeed',
		'settingLocalConcurrency', 'settingFolderMode', 'settingUseSubfolders'
	].forEach(id => {
		const el = document.getElementById(id);
		if (el) el.addEventListener('change', () => persistFormSettings(false));
	});

	['settingClientId', 'settingRcloneRemote', 'settingRootFolder'].forEach(id => {
		const el = document.getElementById(id);
		if (el) el.addEventListener('change', () => persistFormSettings(false));
	});

	const copyRedirectBtn = document.getElementById('copyRedirectUriBtn');
	if (copyRedirectBtn) {
		copyRedirectBtn.addEventListener('click', async () => {
			const input = document.getElementById('redirectUriInput');
			if (!input || !input.value) return;
			try {
				await navigator.clipboard.writeText(input.value);
				showToast('Redirect URI copied!');
			} catch (e) {
				input.select();
				document.execCommand('copy');
				showToast('Redirect URI copied!');
			}
		});
	}

	const driveConnectBtn = document.getElementById('driveConnectBtn');
	if (driveConnectBtn) {
		driveConnectBtn.addEventListener('click', () => {
			const clientIdEl = document.getElementById('settingClientId');
			const clientId = clientIdEl ? clientIdEl.value.trim() : '';
			if (!clientId) {
				showToast('Enter your Google OAuth Client ID first.');
				return;
			}
			driveConnectBtn.disabled = true;
			driveConnectBtn.textContent = 'Connecting...';
			persistFormSettings(false);
			chrome.runtime.sendMessage({ action: 'driveConnect', clientId }, (resp) => {
				driveConnectBtn.disabled = false;
				if (chrome.runtime.lastError || !resp || !resp.ok) {
					driveConnectBtn.textContent = 'Connect Google Drive';
					showToast((resp && resp.error) || 'Failed to connect Google Drive.', 4000);
					return;
				}
				updateDriveAuthBadgeUI(resp.auth, UIParams.settings);
				showToast(`Connected as ${resp.auth.email || 'Google user'}!`);
			});
		});
	}

	const driveDisconnectBtn = document.getElementById('driveDisconnectBtn');
	if (driveDisconnectBtn) {
		driveDisconnectBtn.addEventListener('click', () => {
			chrome.runtime.sendMessage({ action: 'driveDisconnect' }, () => {
				updateDriveAuthBadgeUI(null, UIParams.settings);
				showToast('Google Drive disconnected.');
			});
		});
	}

	// Drive Footer Split Button & Action Menu
	const startDriveBtn = document.getElementById('startDriveActionBtn');
	const driveMenuBtn = document.getElementById('driveMenuToggleBtn');
	const driveMenu = document.getElementById('driveActionMenu');

	if (startDriveBtn) {
		startDriveBtn.addEventListener('click', () => {
			if (UIParams.settings.driveMode === 'cloud') {
				triggerCloudExport();
			} else if (UIParams.isTxtImport) {
				openTxtImportView();
			} else {
				onStartDownloadClick('drive');
			}
		});
	}

	if (driveMenuBtn && driveMenu) {
		driveMenuBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			driveMenu.hidden = !driveMenu.hidden;
		});
	}

	document.addEventListener('click', (e) => {
		if (driveMenu && !driveMenu.hidden) {
			if (!driveMenu.contains(e.target) && e.target !== driveMenuBtn && !driveMenuBtn.contains(e.target)) {
				driveMenu.hidden = true;
			}
		}
	});

	const menuDirect = document.getElementById('menuDriveDirectBtn');
	const menuColab = document.getElementById('menuDriveColabBtn');
	const menuRclone = document.getElementById('menuDriveRcloneBtn');
	const menuRclonePs1 = document.getElementById('menuDriveRclonePs1Btn');
	const menuSettings = document.getElementById('menuDriveSettingsBtn');
	const closeColabHintBtn = document.getElementById('closeColabHintBtn');

	if (menuDirect) {
		menuDirect.addEventListener('click', () => {
			if (driveMenu) driveMenu.hidden = true;
			onStartDownloadClick('drive');
		});
	}
	if (menuColab) {
		menuColab.addEventListener('click', () => {
			if (driveMenu) driveMenu.hidden = true;
			triggerCloudExport('colab');
		});
	}
	if (menuRclone) {
		menuRclone.addEventListener('click', () => {
			if (driveMenu) driveMenu.hidden = true;
			triggerCloudExport('rclone');
		});
	}
	if (menuRclonePs1) {
		menuRclonePs1.addEventListener('click', () => {
			if (driveMenu) driveMenu.hidden = true;
			triggerCloudExport('rclone_ps1');
		});
	}
	if (menuSettings) {
		menuSettings.addEventListener('click', () => {
			if (driveMenu) driveMenu.hidden = true;
			openSettingsView();
		});
	}
	if (closeColabHintBtn) {
		closeColabHintBtn.addEventListener('click', () => {
			const hintBar = document.getElementById('colabHintBar');
			if (hintBar) hintBar.hidden = true;
		});
	}
}

// ============================================================================
// TXT / Batch Folder URL Importer (External Sites + Local & Cloud Export)
// ============================================================================

const txtImportState = {
	rawFiles: [],      // [{ txtName, relPath, fileName, text }]
	parsedItems: [],   // [{ url, filename, txtName }]
	fileStats: [],     // [{ txtName, count, skippedWeb, skippedDup }]
	skippedWeb: 0,
	skippedDup: 0,
	renamedCollisions: 0,
	detectedBatchName: 'TXT_Batch',
	userEditedBatchName: false
};

function sendRuntimeMsgAsync(payload) {
	return new Promise((resolve, reject) => {
		chrome.runtime.sendMessage(payload, (resp) => {
			if (chrome.runtime.lastError) {
				reject(new Error(chrome.runtime.lastError.message));
			} else {
				resolve(resp);
			}
		});
	});
}

function isSupportedTxtListFile(file) {
	if (!file || !file.name) return false;
	const lower = file.name.toLowerCase();
	return lower.endsWith('.txt') || lower.endsWith('.lst') || lower.endsWith('.csv') || file.type === 'text/plain';
}

function stripTxtExtension(filename) {
	return String(filename || 'list').replace(/\.(txt|lst|csv)$/i, '').trim() || 'list';
}

function openTxtImportView() {
	// Native OS file/folder pickers close extension popups on focus loss; open Full Tab automatically.
	if (!isFullTabMode) {
		chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?mode=txt') });
		return;
	}
	const driveMenu = document.getElementById('driveActionMenu');
	if (driveMenu) driveMenu.hidden = true;
	const scansDropdown = document.getElementById('scansDropdown');
	if (scansDropdown) scansDropdown.hidden = true;
	const settingsView = document.getElementById('settingsView');
	if (settingsView) settingsView.hidden = true;
	const downloadsView = document.getElementById('downloadsView');
	if (downloadsView) downloadsView.hidden = true;
	const badUrl = document.getElementById('badUrl');
	if (badUrl) badUrl.hidden = true;
	const txtImportView = document.getElementById('txtImportView');
	if (txtImportView) txtImportView.hidden = false;
}

function closeTxtImportView() {
	const txtImportView = document.getElementById('txtImportView');
	if (txtImportView) txtImportView.hidden = true;
	if (!UIParams.activeScanKey) {
		if (UIParams.scansList && UIParams.scansList.length > 0) {
			switchToScanKey(UIParams.scansList[0].scanKey, true);
		} else {
			const badUrl = document.getElementById('badUrl');
			if (badUrl) badUrl.hidden = false;
		}
	}
}

async function readDirectoryEntryRecursively(dirEntry, prefixPath = '') {
	const collected = [];
	const reader = dirEntry.createReader();

	const readBatch = () => new Promise((resolve) => {
		reader.readEntries((entries) => resolve(entries || []), () => resolve([]));
	});

	let entries = await readBatch();
	while (entries.length > 0) {
		for (const entry of entries) {
			if (entry.isFile) {
				const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
				if (file && isSupportedTxtListFile(file)) {
					file._relPath = prefixPath ? `${prefixPath}/${file.name}` : file.name;
					collected.push(file);
				}
			} else if (entry.isDirectory) {
				const nextPrefix = prefixPath ? `${prefixPath}/${entry.name}` : entry.name;
				const sub = await readDirectoryEntryRecursively(entry, nextPrefix);
				for (const item of sub) collected.push(item);
			}
		}
		entries = await readBatch();
	}
	return collected;
}

async function collectDroppedTxtFiles(dataTransfer) {
	if (!dataTransfer) return [];
	const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
	if (items.length > 0 && typeof items[0].webkitGetAsEntry === 'function') {
		const out = [];
		for (const item of items) {
			const entry = item.webkitGetAsEntry();
			if (!entry) continue;
			if (entry.isFile) {
				const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
				if (file && isSupportedTxtListFile(file)) {
					file._relPath = file.name;
					out.push(file);
				}
			} else if (entry.isDirectory) {
				const sub = await readDirectoryEntryRecursively(entry, entry.name);
				for (const f of sub) out.push(f);
			}
		}
		return out;
	}
	return Array.from(dataTransfer.files || []).filter(isSupportedTxtListFile);
}

function parseTxtLineToEntry(rawLine) {
	const cleaned = String(rawLine || '').replace(/^\uFEFF/, '').trim();
	if (!cleaned || cleaned.startsWith('#') || cleaned.startsWith('//')) return null;

	let rawUrl = '';
	let customName = '';

	if (cleaned.includes('\t')) {
		const cols = cleaned.split('\t').map(c => c.trim()).filter(Boolean);
		const urlColIdx = cols.findIndex(c => /^https?:\/\//i.test(c));
		if (urlColIdx === -1) return null;
		rawUrl = cols[urlColIdx];
		const otherCol = cols.find((c, i) => i !== urlColIdx && !/^https?:\/\//i.test(c));
		if (otherCol) customName = otherCol;
	} else {
		const unquoted = cleaned.replace(/^["']|["']$/g, '').trim();
		if (!/^https?:\/\//i.test(unquoted)) return null;
		const spaceIdx = unquoted.search(/\s/);
		if (spaceIdx > 0) {
			rawUrl = unquoted.slice(0, spaceIdx);
			const rest = unquoted.slice(spaceIdx + 1).trim();
			if (rest && !/^https?:\/\//i.test(rest)) customName = rest;
		} else {
			rawUrl = unquoted;
		}
	}

	const hashIdx = rawUrl.indexOf('#');
	const normalizedUrl = (hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl).trim();
	try {
		const parsed = new URL(normalizedUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
		return { url: parsed.href, customName };
	} catch {
		return null;
	}
}

function recomputeParsedTxtImport() {
	const skipWebCb = document.getElementById('txtSkipWebPagesCb');
	const perFileCb = document.getElementById('txtPerFileFolderCb');
	const skipWebPages = skipWebCb ? skipWebCb.checked : true;
	const perFileFolder = perFileCb ? perFileCb.checked : true;

	const usedRelPaths = new Set();
	const parsedItems = [];
	const fileStats = [];
	let totalSkippedWeb = 0;
	let totalSkippedDup = 0;
	let renamedCollisions = 0;

	for (const rf of txtImportState.rawFiles) {
		const folderPrefix = perFileFolder ? sanitizeFolderSegment(rf.txtName, 'list', 80) : '';
		const seenUrlsInTxt = new Set();
		const lines = rf.text.split(/\r?\n/);
		let count = 0;
		let skippedWeb = 0;
		let skippedDup = 0;

		for (let i = 0; i < lines.length; i++) {
			const parsed = parseTxtLineToEntry(lines[i]);
			if (!parsed) continue;

			const urlLower = parsed.url.toLowerCase();
			if (seenUrlsInTxt.has(urlLower)) {
				skippedDup++;
				totalSkippedDup++;
				continue;
			}
			seenUrlsInTxt.add(urlLower);

			const hasExplicitFileCustomName = parsed.customName &&
				/\.[a-z0-9]{1,8}$/i.test(parsed.customName) &&
				!/\.(php|html?|aspx?|jsp|cgi)$/i.test(parsed.customName);

			if (skipWebPages && !hasExplicitFileCustomName && isLikelyWebPageUrl(parsed.url)) {
				skippedWeb++;
				totalSkippedWeb++;
				continue;
			}

			const rawFilename = parsed.customName
				? sanitizeFolderSegment(parsed.customName, 'file', 140)
				: deriveFilenameFromUrl(parsed.url, `file_${count + 1}`);
			const candidateRel = folderPrefix ? `${folderPrefix}/${rawFilename}` : rawFilename;
			const uniqueRel = makeUniqueRelPath(candidateRel, usedRelPaths);
			if (uniqueRel !== candidateRel) renamedCollisions++;

			const uniqueFilename = folderPrefix ? uniqueRel.slice(folderPrefix.length + 1) : uniqueRel;
			parsedItems.push({
				url: parsed.url,
				filename: uniqueFilename,
				txtName: rf.txtName
			});
			count++;
		}

		fileStats.push({ txtName: rf.txtName, count, skippedWeb, skippedDup });
	}

	txtImportState.parsedItems = parsedItems;
	txtImportState.fileStats = fileStats;
	txtImportState.skippedWeb = totalSkippedWeb;
	txtImportState.skippedDup = totalSkippedDup;
	txtImportState.renamedCollisions = renamedCollisions;

	renderTxtImportPreview();
}

function renderTxtImportPreview() {
	const previewCard = document.getElementById('txtImportPreviewCard');
	const summaryTitle = document.getElementById('txtImportSummaryTitle');
	const summaryMeta = document.getElementById('txtImportSummaryMeta');
	const sampleList = document.getElementById('txtImportSampleList');
	const confirmBtn = document.getElementById('confirmTxtImportBtn');
	const batchInput = document.getElementById('txtBatchNameInput');
	const perFileCb = document.getElementById('txtPerFileFolderCb');

	const hasFiles = txtImportState.rawFiles.length > 0;
	if (previewCard) previewCard.hidden = !hasFiles;

	const totalUrls = txtImportState.parsedItems.length;
	const fileCount = txtImportState.rawFiles.length;
	if (confirmBtn) {
		confirmBtn.disabled = totalUrls === 0;
		confirmBtn.textContent = totalUrls > 0
			? `Load ${totalUrls.toLocaleString()} Links →`
			: 'Load Links →';
	}

	if (!hasFiles) return;

	if (summaryTitle) {
		summaryTitle.textContent = `${fileCount} TXT file${fileCount === 1 ? '' : 's'} • ${totalUrls.toLocaleString()} downloadable link${totalUrls === 1 ? '' : 's'}`;
	}

	if (summaryMeta) {
		const metaParts = [];
		if (txtImportState.skippedWeb > 0) metaParts.push(`${txtImportState.skippedWeb} web page link(s) skipped`);
		if (txtImportState.skippedDup > 0) metaParts.push(`${txtImportState.skippedDup} duplicate URL(s) skipped`);
		if (txtImportState.renamedCollisions > 0) metaParts.push(`${txtImportState.renamedCollisions} same-name file(s) numbered`);
		const batchName = (batchInput && batchInput.value.trim()) || txtImportState.detectedBatchName || 'TXT_Batch';
		const perFolder = perFileCb ? perFileCb.checked : true;
		metaParts.push(perFolder && fileCount > 1 ? `Layout: ${batchName}/{TXT_Name}/file` : `Folder: ${batchName}/file`);
		summaryMeta.textContent = metaParts.join(' • ');
	}

	if (sampleList) {
		const chips = [];
		const previewLimit = 30;
		const stats = txtImportState.fileStats;
		for (let i = 0; i < Math.min(stats.length, previewLimit); i++) {
			const chip = document.createElement('span');
			chip.className = 'txt-sample-chip';
			chip.textContent = `${stats[i].txtName} (${stats[i].count.toLocaleString()})`;
			chips.push(chip);
		}
		if (stats.length > previewLimit) {
			const moreChip = document.createElement('span');
			moreChip.className = 'txt-sample-chip';
			moreChip.textContent = `+${stats.length - previewLimit} more files`;
			chips.push(moreChip);
		}
		sampleList.replaceChildren(...chips);
	}
}

async function handleSelectedTxtFiles(fileList) {
	const files = Array.from(fileList || []).filter(isSupportedTxtListFile);
	if (files.length === 0) {
		showToast('No .txt URL list files found.');
		return;
	}

	files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

	const firstRel = files[0]._relPath || files[0].webkitRelativePath || '';
	const topDirs = new Set();
	for (const f of files) {
		const rel = f._relPath || f.webkitRelativePath || '';
		if (rel.includes('/')) {
			topDirs.add(rel.split('/')[0]);
		}
	}

	let detectedName = '';
	if (topDirs.size === 1) {
		detectedName = Array.from(topDirs)[0];
	} else if (files.length === 1) {
		detectedName = stripTxtExtension(files[0].name);
	} else if (firstRel.includes('/')) {
		detectedName = firstRel.split('/')[0];
	} else {
		detectedName = `TXT_Batch_${files.length}`;
	}

	txtImportState.detectedBatchName = detectedName;
	txtImportState.userEditedBatchName = false;
	const batchInput = document.getElementById('txtBatchNameInput');
	if (batchInput) batchInput.value = detectedName;

	const rawFiles = [];
	const READ_CONCURRENCY = 16;
	for (let i = 0; i < files.length; i += READ_CONCURRENCY) {
		const batch = files.slice(i, i + READ_CONCURRENCY);
		const texts = await Promise.all(batch.map(f => f.text()));
		for (let j = 0; j < batch.length; j++) {
			const f = batch[j];
			rawFiles.push({
				txtName: stripTxtExtension(f.name),
				relPath: f._relPath || f.webkitRelativePath || f.name,
				fileName: f.name,
				text: texts[j] || ''
			});
		}
	}

	txtImportState.rawFiles = rawFiles;
	recomputeParsedTxtImport();
}

async function confirmAndLoadTxtBatch() {
	const parsedItems = txtImportState.parsedItems;
	if (!parsedItems || parsedItems.length === 0) {
		showToast('No valid downloadable links to load.');
		return;
	}

	const confirmBtn = document.getElementById('confirmTxtImportBtn');
	const batchInput = document.getElementById('txtBatchNameInput');
	const perFileCb = document.getElementById('txtPerFileFolderCb');

	const rawBatchName = (batchInput && batchInput.value.trim()) || txtImportState.detectedBatchName || 'TXT_Batch';
	const batchName = sanitizeFolderSegment(rawBatchName, 'TXT_Batch', 80);
	const perFileFolder = perFileCb ? perFileCb.checked : true;

	let folderModeOverride = perFileFolder ? 'per_link' : 'flat';
	if (perFileFolder && txtImportState.fileStats.length === 1) {
		const singleStem = sanitizeFolderSegment(txtImportState.fileStats[0].txtName, 'list', 80);
		if (singleStem.toLowerCase() === batchName.toLowerCase()) {
			// Avoid redundant BatchName/BatchName/file double nesting on single-file imports
			folderModeOverride = 'flat';
		}
	}

	const scanKey = `txt://${batchName}/${Date.now()}`;
	const total = parsedItems.length;

	if (confirmBtn) {
		confirmBtn.disabled = true;
		confirmBtn.textContent = `Importing 0 / ${total.toLocaleString()}...`;
	}

	try {
		await sendRuntimeMsgAsync({
			action: 'importTxtStart',
			scanKey,
			tabId,
			collectionIdentifier: batchName,
			folderModeOverride,
			totalExpected: total
		});

		const CHUNK_SIZE = 4000;
		for (let i = 0; i < total; i += CHUNK_SIZE) {
			const chunk = parsedItems.slice(i, i + CHUNK_SIZE);
			await sendRuntimeMsgAsync({
				action: 'importTxtChunk',
				scanKey,
				items: chunk
			});
			if (confirmBtn) {
				confirmBtn.textContent = `Importing ${Math.min(i + chunk.length, total).toLocaleString()} / ${total.toLocaleString()}...`;
			}
			await new Promise(r => setTimeout(r, 0));
		}

		const finishResp = await sendRuntimeMsgAsync({
			action: 'importTxtFinish',
			scanKey
		});

		if (finishResp && finishResp.scans) {
			updateScansBadge(finishResp.scans);
		}

		pendingAutoSelectScanKey = scanKey;
		const txtImportView = document.getElementById('txtImportView');
		if (txtImportView) txtImportView.hidden = true;
		switchToScanKey(scanKey, false);
	} catch (err) {
		showToast(`TXT import error: ${err && err.message ? err.message : 'Unknown error'}`);
	} finally {
		if (confirmBtn) {
			confirmBtn.disabled = txtImportState.parsedItems.length === 0;
			confirmBtn.textContent = txtImportState.parsedItems.length > 0
				? `Load ${txtImportState.parsedItems.length.toLocaleString()} Links →`
				: 'Load Links →';
		}
	}
}

function initTxtImportControls() {
	const closeBtn = document.getElementById('closeTxtImportBtn');
	const pickFilesBtn = document.getElementById('txtPickFilesBtn');
	const pickFolderBtn = document.getElementById('txtPickFolderBtn');
	const filesInput = document.getElementById('txtFilesInput');
	const folderInput = document.getElementById('txtFolderInput');
	const dropZone = document.getElementById('txtDropZone');
	const batchInput = document.getElementById('txtBatchNameInput');
	const perFileCb = document.getElementById('txtPerFileFolderCb');
	const skipWebCb = document.getElementById('txtSkipWebPagesCb');
	const confirmBtn = document.getElementById('confirmTxtImportBtn');

	if (closeBtn) closeBtn.addEventListener('click', closeTxtImportView);

	if (pickFilesBtn && filesInput) {
		pickFilesBtn.addEventListener('click', () => {
			filesInput.value = '';
			filesInput.click();
		});
		filesInput.addEventListener('change', () => {
			if (filesInput.files && filesInput.files.length > 0) {
				handleSelectedTxtFiles(filesInput.files);
			}
		});
	}

	if (pickFolderBtn && folderInput) {
		pickFolderBtn.addEventListener('click', () => {
			folderInput.value = '';
			folderInput.click();
		});
		folderInput.addEventListener('change', () => {
			if (folderInput.files && folderInput.files.length > 0) {
				handleSelectedTxtFiles(folderInput.files);
			}
		});
	}

	if (dropZone) {
		dropZone.addEventListener('dragover', (e) => {
			e.preventDefault();
			dropZone.classList.add('is-dragover');
		});
		dropZone.addEventListener('dragenter', (e) => {
			e.preventDefault();
			dropZone.classList.add('is-dragover');
		});
		dropZone.addEventListener('dragleave', (e) => {
			if (!dropZone.contains(e.relatedTarget)) {
				dropZone.classList.remove('is-dragover');
			}
		});
		dropZone.addEventListener('drop', async (e) => {
			e.preventDefault();
			dropZone.classList.remove('is-dragover');
			const files = await collectDroppedTxtFiles(e.dataTransfer);
			if (files.length > 0) handleSelectedTxtFiles(files);
			else showToast('Drop .txt files or a folder containing .txt files.');
		});
	}

	if (batchInput) {
		batchInput.addEventListener('input', () => {
			txtImportState.userEditedBatchName = true;
			renderTxtImportPreview();
		});
	}
	if (perFileCb) {
		perFileCb.addEventListener('change', () => {
			if (txtImportState.rawFiles.length > 0) recomputeParsedTxtImport();
		});
	}
	if (skipWebCb) {
		skipWebCb.addEventListener('change', () => {
			if (txtImportState.rawFiles.length > 0) recomputeParsedTxtImport();
		});
	}
	if (confirmBtn) {
		confirmBtn.addEventListener('click', confirmAndLoadTxtBatch);
	}
}
