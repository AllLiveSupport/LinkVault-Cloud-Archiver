function collectSelectedTransferEntries() {
	const data = [];
	UIParams.selectedItemIndices.forEach(idx => {
		let info = UIParams.selectedItemMap.get(idx);
		const result = UIParams.results[idx];

		if (!info && result) {
			info = resolveDownloadInfoForResult(result);
		}

		const fallbackId = (result && result.url && result.url.split('/details/')[1]) || '';
		const itemMeta = {
			itemId: (result && result.itemId) || fallbackId,
			itemTitle: (result && result.itemTitle) || (result && result.title) || fallbackId,
			isSeries: !!(result && result.isSeries)
		};

		if (info && info.url) {
			data.push({
				resultIndex: idx,
				extIndex: info.extIdx,
				extensionEnding: info.extensionEnding,
				url: info.url,
				sizeBytes: info.sizeBytes || 0,
				filename: info.name || info.url.split('/').pop() || 'file',
				...itemMeta
			});
		} else if (info) {
			data.push({
				resultIndex: idx,
				extIndex: info.extIdx,
				extensionEnding: info.extensionEnding,
				sizeBytes: info.sizeBytes || 0,
				filename: info.name || 'file',
				...itemMeta
			});
		} else if (result && result.downloadUrls && result.downloadUrls.length > 0) {
			const def = getDefaultDownloadInfo(result);
			if (def) {
				data.push({
					resultIndex: idx,
					extIndex: def.extIdx,
					extensionEnding: def.extensionEnding,
					url: def.url,
					sizeBytes: def.sizeBytes || 0,
					filename: def.name || def.url.split('/').pop() || 'file',
					...itemMeta
				});
			}
		}
	});
	return data;
}

async function ensureHostPermissionsForDrive(entries) {
	if (typeof chrome === 'undefined' || !chrome.permissions || !chrome.permissions.request) {
		return true;
	}
	const originSet = new Set();
	for (let i = 0; i < entries.length; i++) {
		const u = entries[i] && entries[i].url;
		if (!u) continue;
		try {
			const parsed = new URL(u);
			const host = parsed.hostname.toLowerCase();
			if (host === 'archive.org' || host.endsWith('.archive.org')) continue;
			originSet.add(`${parsed.protocol}//${parsed.host}/*`);
		} catch (e) {}
	}
	if (originSet.size === 0) return true;
	const origins = Array.from(originSet);
	return new Promise((resolve) => {
		chrome.permissions.contains({ origins }, (alreadyGranted) => {
			if (alreadyGranted) {
				resolve(true);
				return;
			}
			chrome.permissions.request({ origins }, (granted) => {
				if (chrome.runtime.lastError) resolve(false);
				else resolve(!!granted);
			});
		});
	});
}

async function onStartDownloadClick(target = 'local') {
	if (UIParams.selectedItemIndices.size === 0) {
		showToast('Please select at least one file first.');
		return;
	}

	const data = collectSelectedTransferEntries();
	if (data.length === 0) return;

	const transferTarget = target === 'drive' ? 'drive' : 'local';
	if (transferTarget === 'drive') {
		const permOk = await ensureHostPermissionsForDrive(data);
		if (!permOk) {
			showToast('Site permission required for Direct Drive stream. Tip: Colab/rclone works without extra permissions.', 4200);
			return;
		}
	}

	// Keep IPC compact when starting huge multi-thousand item queues
	const payload = data.length > 500
		? data.map(e => ({ resultIndex: e.resultIndex, extIndex: e.extIndex, extensionEnding: e.extensionEnding }))
		: data;

	chrome.runtime.sendMessage({
		action: 'startDownload',
		scanKey: UIParams.activeScanKey,
		tabId,
		target: transferTarget,
		data: payload
	}, (response) => {
		if (chrome.runtime.lastError) return;
		if (response && response.ok === false) {
			showToast(response.error || 'Could not start transfer.', 3800);
			if ((response.needsSetup || response.needsAuth) && typeof openSettingsView === 'function') {
				openSettingsView();
			}
			return;
		}
		showDownloadView();
	});
}

let isDownloadsPaused = false;
let downloadPollTimer = null;

function stopDownloadPolling() {
	if (downloadPollTimer) {
		clearTimeout(downloadPollTimer);
		downloadPollTimer = null;
	}
}

document.addEventListener('DOMContentLoaded', () => {
	const retryBtn = document.getElementById('retryFailedBtn');
	if (retryBtn) {
		retryBtn.addEventListener('click', () => {
			chrome.runtime.sendMessage({
				action: 'retryFailedDownloads',
				scanKey: UIParams.activeScanKey,
				tabId
			}, (response) => {
				if (response && response.count > 0) {
					document.getElementById('downloadCompleted').hidden = true;
					paintDownloadView();
				}
			});
		});
	}

	const exportErrorsBtn = document.getElementById('exportErrorsBtn');
	if (exportErrorsBtn) {
		exportErrorsBtn.addEventListener('click', () => {
			chrome.runtime.sendMessage({
				action: 'getDownloadErrorUrls',
				scanKey: UIParams.activeScanKey,
				tabId
			}, (response) => {
				if (chrome.runtime.lastError) return;
				const urls = (response && Array.isArray(response.urls)) ? response.urls : [];
				if (urls.length > 0) {
					createDownloadLink(urls.join('\r\n'), 'linkvault_failed_downloads.txt');
					showToast(`Exported ${urls.length} failed URLs.`);
				} else {
					showToast('No failed items found to export.');
				}
			});
		});
	}

	const pauseResumeAllBtn = document.getElementById('pauseResumeAllBtn');
	if (pauseResumeAllBtn) {
		pauseResumeAllBtn.addEventListener('click', () => {
			if (!isDownloadsPaused) {
				isDownloadsPaused = true;
				pauseResumeAllBtn.textContent = '▶ Resume All';
				chrome.runtime.sendMessage({
					action: 'pauseDownloads',
					scanKey: UIParams.activeScanKey,
					tabId
				}, () => paintDownloadView());
			} else {
				isDownloadsPaused = false;
				pauseResumeAllBtn.textContent = '⏸ Pause All';
				chrome.runtime.sendMessage({
					action: 'resumeDownloads',
					scanKey: UIParams.activeScanKey,
					tabId
				}, () => paintDownloadView());
			}
		});
	}

	const cancelAllBtn = document.getElementById('cancelAllBtn');
	const confirmCancelBar = document.getElementById('confirmCancelBar');
	const confirmCancelYesBtn = document.getElementById('confirmCancelYesBtn');
	const confirmCancelNoBtn = document.getElementById('confirmCancelNoBtn');

	if (cancelAllBtn && confirmCancelBar) {
		cancelAllBtn.addEventListener('click', () => {
			confirmCancelBar.hidden = false;
		});
	}

	if (confirmCancelNoBtn && confirmCancelBar) {
		confirmCancelNoBtn.addEventListener('click', () => {
			confirmCancelBar.hidden = true;
		});
	}

	if (confirmCancelYesBtn && confirmCancelBar) {
		confirmCancelYesBtn.addEventListener('click', () => {
			confirmCancelBar.hidden = true;
			isDownloadsPaused = false;
			if (pauseResumeAllBtn) pauseResumeAllBtn.textContent = '⏸ Pause All';
			chrome.runtime.sendMessage({
				action: 'cancelDownloads',
				scanKey: UIParams.activeScanKey,
				tabId
			}, () => paintDownloadView());
		});
	}

	const newSearchBtn = document.getElementById('newSearchBtn');
	if (newSearchBtn) {
		newSearchBtn.addEventListener('click', () => {
			stopDownloadPolling();
			document.getElementById('downloadsView').hidden = true;
			document.getElementById('searchView').hidden = false;
		});
	}
});

function createDownloadItem(item) {
	const div = document.createElement('div');
	div.className = 'list-item';

	const isDrive = item.target === 'drive';
	let statusText = item.state || STATE.ready;
	let progressPercent = 0;
	if (item.totalBytes > 0) {
		progressPercent = Math.min(100, Math.round((item.bytesReceived / item.totalBytes) * 100));
	}

	let statusColor = 'var(--text-muted)';
	if (item.state === STATE.in_progress) statusColor = isDrive ? '#0f9d58' : 'var(--primary)';
	if (item.state === STATE.completed) statusColor = 'var(--accent)';
	if (item.state === STATE.interrupted || item.state === STATE.canceled) statusColor = 'var(--bad)';
	if (item.state === STATE.paused) statusColor = '#f59e0b';

	if (item.state === STATE.in_progress) {
		const mb = (item.bytesReceived / (1024 * 1024)).toFixed(1);
		const totalMb = item.totalBytes > 0 ? ` / ${(item.totalBytes / (1024 * 1024)).toFixed(1)} MB` : '';
		statusText = isDrive
			? `Uploading to Drive: ${progressPercent}% (${mb}${totalMb})`
			: `${progressPercent}% (${mb}${totalMb})`;
	} else if (item.state === STATE.starting) {
		statusText = 'Starting...';
	} else if (item.state === STATE.paused) {
		statusText = `Paused (${progressPercent}%)`;
	} else if (item.state === STATE.completed) {
		statusText = item.skipped ? 'Skipped (Already on Drive)' : (isDrive ? 'Uploaded to Drive' : 'Completed');
	} else if (item.state === STATE.interrupted) {
		statusText = `Failed: ${item.errorMsg || 'Error'}`;
	} else if (item.state === STATE.canceled) {
		statusText = 'Canceled';
	} else if (item.state === STATE.ready) {
		statusText = 'Queued';
	}

	const innerDiv = document.createElement('div');
	innerDiv.style.flex = '1';
	innerDiv.style.minWidth = '0';

	const titleRow = document.createElement('div');
	titleRow.style.display = 'flex';
	titleRow.style.alignItems = 'center';
	titleRow.style.minWidth = '0';

	const targetBadge = document.createElement('span');
	targetBadge.className = `target-badge ${isDrive ? 'drive' : 'local'}`;
	targetBadge.textContent = isDrive ? '☁️ Drive' : '💻 Local';
	titleRow.appendChild(targetBadge);

	const titleDiv = document.createElement('div');
	titleDiv.className = 'item-title';
	titleDiv.style.fontSize = '12px';
	titleDiv.textContent = item.filename || 'File';
	titleRow.appendChild(titleDiv);

	const statusRow = document.createElement('div');
	statusRow.style.display = 'flex';
	statusRow.style.justifyContent = 'space-between';
	statusRow.style.alignItems = 'center';
	statusRow.style.fontSize = '10.5px';
	statusRow.style.color = statusColor;
	statusRow.style.marginTop = '2px';

	const statusSpan = document.createElement('span');
	statusSpan.textContent = statusText;
	statusRow.appendChild(statusSpan);

	if (isDrive && item.state === STATE.completed && item.driveWebLink) {
		const link = document.createElement('a');
		link.href = item.driveWebLink;
		link.target = '_blank';
		link.rel = 'noopener noreferrer';
		link.className = 'drive-open-link';
		link.textContent = 'Open in Drive ↗';
		statusRow.appendChild(link);
	}

	innerDiv.appendChild(titleRow);
	innerDiv.appendChild(statusRow);

	if (item.state === STATE.in_progress || item.state === STATE.paused) {
		const progressWrapper = document.createElement('div');
		progressWrapper.style.height = '4px';
		progressWrapper.style.background = 'var(--border)';
		progressWrapper.style.borderRadius = '2px';
		progressWrapper.style.marginTop = '4px';
		progressWrapper.style.overflow = 'hidden';

		const progressFill = document.createElement('div');
		progressFill.style.height = '100%';
		progressFill.style.width = `${progressPercent}%`;
		progressFill.style.background = statusColor;
		progressFill.style.transition = 'width 0.2s';
		progressWrapper.appendChild(progressFill);

		innerDiv.appendChild(progressWrapper);
	}
	div.appendChild(innerDiv);

	return div;
}

function showDownloadView() {
	document.getElementById('searchView').hidden = true;
	document.getElementById('settingsView').hidden = true;
	document.getElementById('downloadsView').hidden = false;
	document.getElementById('downloadCompleted').hidden = true;
	paintDownloadView();
}

function paintDownloadView() {
	stopDownloadPolling();
	const downloadsView = document.getElementById('downloadsView');
	if (!downloadsView || downloadsView.hidden) return;

	chrome.runtime.sendMessage({
		action: 'getDownloadProgress',
		scanKey: UIParams.activeScanKey,
		tabId
	}, function (response) {
		if (chrome.runtime.lastError) return;
		const list = document.getElementById('downloadProgressList');
		if (!list) return;

		let hasErrors = false;
		let isDriveQueue = false;
		if (response) {
			isDownloadsPaused = !!response.isPaused;
			const pauseResumeAllBtn = document.getElementById('pauseResumeAllBtn');
			if (pauseResumeAllBtn) {
				pauseResumeAllBtn.textContent = isDownloadsPaused ? '▶ Resume All' : '⏸ Pause All';
			}

			if (Array.isArray(response.progress)) {
				isDriveQueue = response.progress.some(item => item.target === 'drive');
				const fragment = document.createDocumentFragment();
				response.progress.forEach(item => {
					fragment.appendChild(createDownloadItem(item));
					if (item.state === STATE.interrupted || item.state === STATE.canceled) {
						hasErrors = true;
					}
				});
				list.replaceChildren(fragment);
			}
		}

		const summary = response && response.summary ? response.summary : null;
		if (summary && summary.failed > 0) {
			hasErrors = true;
		}

		const errorActions = document.getElementById('errorActions');
		if (errorActions) {
			errorActions.hidden = !hasErrors;
		}

		const status = response ? response.status : DOWNLOAD_STATUS.unknown;
		const titleEl = document.getElementById('downloadViewTitle');
		const countSuffix = summary && summary.total > 0
			? ` (${summary.completed}/${summary.total}${summary.failed > 0 ? ` • ${summary.failed} failed` : ''})`
			: '';

		if (status === DOWNLOAD_STATUS.completed) {
			document.getElementById('downloadCompleted').hidden = false;
			if (titleEl) titleEl.textContent = (isDriveQueue ? 'Drive Uploads Finished' : 'Downloads Finished') + countSuffix;
		} else if (status === DOWNLOAD_STATUS.canceled) {
			if (titleEl) titleEl.textContent = (isDriveQueue ? 'Drive Uploads Canceled' : 'Downloads Canceled') + countSuffix;
		} else {
			if (titleEl) {
				if (isDownloadsPaused) titleEl.textContent = 'Paused' + countSuffix;
				else titleEl.textContent = (isDriveQueue ? 'Uploading to Google Drive...' : 'Downloading...') + countSuffix;
			}
			downloadPollTimer = setTimeout(paintDownloadView, 1000);
		}
	});
}
