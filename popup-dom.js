const VIRTUAL_ROW_HEIGHT = 44;
const VIRTUAL_ROW_GAP = 6;
const VIRTUAL_ROW_STRIDE = VIRTUAL_ROW_HEIGHT + VIRTUAL_ROW_GAP;
const VIRTUAL_OVERSCAN = 6;

let virtualScrollInitialized = false;
let virtualRafPending = false;
let toastTimer = null;

function showToast(message, durationMs = 2600) {
	const banner = document.getElementById('toastBanner');
	if (!banner) return;
	banner.textContent = message;
	banner.hidden = false;
	if (toastTimer) clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		banner.hidden = true;
		toastTimer = null;
	}, durationMs);
}

function getDisplayLabel(result) {
	if (!result) return '';
	if (result._displayLabel !== undefined) return result._displayLabel;

	let label = result.title;
	if (!label) {
		const urlStr = result.url || result.href || '';
		label = urlStr.split('/').pop().replace(/_/g, ' ');
	} else if (label.includes('/')) {
		label = label.split('/').pop();
	}
	result._displayLabel = label || 'Archive Item';
	return result._displayLabel;
}

function initVirtualList() {
	if (virtualScrollInitialized) return;
	const wrapper = document.getElementById('downloadsListWrapper');
	if (!wrapper) return;
	virtualScrollInitialized = true;

	wrapper.replaceChildren();
	const viewport = document.createElement('div');
	viewport.id = 'virtualViewport';
	viewport.className = 'virtual-viewport';

	const itemsLayer = document.createElement('div');
	itemsLayer.id = 'virtualItemsLayer';
	itemsLayer.className = 'virtual-items-layer';
	viewport.appendChild(itemsLayer);

	const emptyState = document.createElement('div');
	emptyState.id = 'virtualEmptyState';
	emptyState.className = 'list-empty-state';
	emptyState.hidden = true;

	wrapper.appendChild(viewport);
	wrapper.appendChild(emptyState);

	wrapper.addEventListener('scroll', () => {
		if (virtualRafPending) return;
		virtualRafPending = true;
		requestAnimationFrame(() => {
			virtualRafPending = false;
			renderVirtualList();
		});
	}, { passive: true });

	if (typeof ResizeObserver !== 'undefined') {
		const ro = new ResizeObserver(() => renderVirtualList());
		ro.observe(wrapper);
	}
}

function resetVirtualListScroll() {
	const wrapper = document.getElementById('downloadsListWrapper');
	if (wrapper) wrapper.scrollTop = 0;
}

function buildListRowElement(result, resultsIndex) {
	const div = document.createElement('div');
	div.className = 'list-item';
	div.id = `item_${resultsIndex}`;
	div.setAttribute('data-idx', String(resultsIndex));

	const isSelected = UIParams.selectedItemIndices.has(resultsIndex);
	const selectedInfo = isSelected ? UIParams.selectedItemMap.get(resultsIndex) : null;

	// Determine whether active chip filters match this item
	let matchesActiveFilter = true;
	if (UIParams.selectedCategory) {
		matchesActiveFilter = !!getBestMatchForCategory(result, UIParams.selectedCategory);
	} else if (UIParams.selectedExtIndex !== -1) {
		matchesActiveFilter = !!(result.extIndexes && result.extIndexes.includes(UIParams.selectedExtIndex));
	}

	if (isSelected) {
		div.classList.add('selected');
	} else if (!matchesActiveFilter) {
		div.classList.add('opacity-50');
	}

	const label = getDisplayLabel(result);

	const checkbox = document.createElement('input');
	checkbox.type = 'checkbox';
	checkbox.className = 'item-checkbox';
	checkbox.id = `cb_${resultsIndex}`;
	checkbox.checked = isSelected;
	div.appendChild(checkbox);

	const detailsDiv = document.createElement('div');
	detailsDiv.className = 'item-details';

	const labelEl = document.createElement('label');
	labelEl.htmlFor = `cb_${resultsIndex}`;
	labelEl.className = 'item-title';
	labelEl.title = label;
	labelEl.textContent = label;
	detailsDiv.appendChild(labelEl);
	div.appendChild(detailsDiv);

	const statusDiv = document.createElement('div');
	statusDiv.className = 'item-status';

	if (selectedInfo) {
		const ending = selectedInfo.extensionEnding || '';
		const badgeText = ending.replace(/^\./, '').replace(/^_/, '').toUpperCase();
		if (badgeText) {
			const formatBadge = document.createElement('span');
			formatBadge.className = 'format-badge';
			formatBadge.textContent = badgeText;
			statusDiv.appendChild(formatBadge);
		}
		if (selectedInfo.size && selectedInfo.size !== 'Unknown') {
			const sizeBadge = document.createElement('span');
			sizeBadge.className = 'size-badge';
			sizeBadge.textContent = selectedInfo.size;
			statusDiv.appendChild(sizeBadge);
		}
	} else if (result.downloadUrls && result.downloadUrls.length > 0) {
		const countBadge = document.createElement('span');
		countBadge.className = 'count-badge';
		countBadge.textContent = result.downloadUrls.length === 1
			? '1 file'
			: `${result.downloadUrls.length} files`;
		statusDiv.appendChild(countBadge);
	}

	div.appendChild(statusDiv);
	return div;
}

function renderVirtualList() {
	initVirtualList();
	const wrapper = document.getElementById('downloadsListWrapper');
	const viewport = document.getElementById('virtualViewport');
	const itemsLayer = document.getElementById('virtualItemsLayer');
	const emptyState = document.getElementById('virtualEmptyState');
	if (!wrapper || !viewport || !itemsLayer || !emptyState) return;

	const useFiltered = Array.isArray(UIParams.filteredIndices);
	const totalCount = useFiltered ? UIParams.filteredIndices.length : UIParams.validResultCount;

	if (totalCount === 0) {
		viewport.style.height = '0px';
		itemsLayer.replaceChildren();
		emptyState.hidden = false;
		if (UIParams.validResultCount > 0 && UIParams.searchTerm) {
			emptyState.textContent = `No files matching "${UIParams.searchTerm}".`;
		} else if (scan) {
			emptyState.textContent = 'Scanning Archive.org items...';
		} else {
			emptyState.textContent = 'No files found.';
		}
		return;
	}

	emptyState.hidden = true;
	const totalHeight = totalCount * VIRTUAL_ROW_STRIDE - VIRTUAL_ROW_GAP;
	viewport.style.height = `${Math.max(0, totalHeight)}px`;

	const scrollTop = wrapper.scrollTop;
	const viewHeight = wrapper.clientHeight || 300;
	const startIdx = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_STRIDE) - VIRTUAL_OVERSCAN);
	const endIdx = Math.min(totalCount, Math.ceil((scrollTop + viewHeight) / VIRTUAL_ROW_STRIDE) + VIRTUAL_OVERSCAN);

	itemsLayer.style.transform = `translateY(${startIdx * VIRTUAL_ROW_STRIDE}px)`;

	const fragment = document.createDocumentFragment();
	for (let pos = startIdx; pos < endIdx; pos++) {
		const resultIdx = useFiltered ? UIParams.filteredIndices[pos] : pos;
		const result = UIParams.results[resultIdx];
		if (!result) continue;
		fragment.appendChild(buildListRowElement(result, resultIdx));
	}
	itemsLayer.replaceChildren(fragment);
}

function getPercentageColor(percentage, thresholdHigh = 80) {
	if (percentage >= thresholdHigh) return 'var(--accent)';
	if (percentage >= 50) return 'var(--primary)';
	if (percentage > 0) return '#f59e0b';
	return '';
}

function upsertCategoryChip(cat, count, percentage) {
	const container = document.getElementById('categoryList');
	if (!container) return;

	const chipId = `cat_chip_${cat.id}`;
	let chip = document.getElementById(chipId);
	const isNew = !chip;

	if (!chip) {
		chip = document.createElement('div');
		chip.className = 'chip category-chip';
		chip.id = chipId;

		const span1 = document.createElement('span');
		span1.textContent = `${cat.icon} ${cat.name}`;
		chip.appendChild(span1);

		const span2 = document.createElement('span');
		span2.className = 'chip-meta';
		chip.appendChild(span2);

		chip.addEventListener('click', () => onCategorySelect(cat.id));
		container.appendChild(chip);
	}

	const span2 = chip.querySelector('.chip-meta');
	if (span2) {
		const color = getPercentageColor(percentage, 80);
		span2.style.color = color;
		span2.textContent = `${percentage}% (${count})`;
	}

	if (UIParams.selectedCategory === cat.id) {
		chip.classList.add('active');
	} else if (!isNew) {
		chip.classList.remove('active');
	}
}

function upsertExtensionChip(ext, index) {
	const container = document.getElementById('extList');
	if (!container) return;

	const chipId = `ext_chip_${index}`;
	let chip = document.getElementById(chipId);
	const isNew = !chip;

	if (!chip) {
		chip = document.createElement('div');
		chip.className = 'chip';
		chip.id = chipId;

		const span1 = document.createElement('span');
		span1.className = 'chip-ext-label';
		chip.appendChild(span1);

		const span2 = document.createElement('span');
		span2.className = 'chip-meta';
		chip.appendChild(span2);

		chip.addEventListener('click', () => onExtensionSelect(index));
		container.appendChild(chip);
	}

	const span1 = chip.querySelector('.chip-ext-label');
	if (span1) span1.textContent = ext.ending;

	const span2 = chip.querySelector('.chip-meta');
	if (span2) {
		const color = getPercentageColor(ext.percentage || 0, 81);
		span2.style.color = color;
		span2.textContent = `${ext.percentage || 0}%`;
	}

	if (UIParams.selectedExtIndex === index) {
		chip.classList.add('active');
	} else if (!isNew) {
		chip.classList.remove('active');
	}
}

function renderScansDropdownList(scansList, activeScanKey, onSelectScan, onDeleteScan) {
	const list = document.getElementById('scansDropdownList');
	if (!list) return;
	const fragment = document.createDocumentFragment();

	if (!scansList || scansList.length === 0) {
		const empty = document.createElement('div');
		empty.className = 'list-empty-state';
		empty.textContent = 'No active or recent scans.';
		fragment.appendChild(empty);
		list.replaceChildren(fragment);
		return;
	}

	scansList.forEach(s => {
		const row = document.createElement('div');
		row.className = 'scan-entry';
		if (s.scanKey === activeScanKey) row.classList.add('active');

		const info = document.createElement('div');
		info.className = 'scan-entry-info';

		const title = document.createElement('div');
		title.className = 'scan-entry-title';
		title.textContent = (s.isActive ? '🟢 ' : '') + (s.displayTitle || s.collectionIdentifier || s.scanKey);
		title.title = s.pageHref || s.scanKey;
		info.appendChild(title);

		const pct = s.max > 0 ? Math.min(100, Math.round((s.current / s.max) * 100)) : (s.scanDone ? 100 : 0);
		const meta = document.createElement('div');
		meta.className = 'scan-entry-meta';
		meta.textContent = s.isActive
			? `Scanning ${s.current}/${s.max || '?'} (${pct}%) • ${s.resultCount} files`
			: `${s.scanDone ? 'Done' : 'Paused'} • ${s.resultCount} files`;
		info.appendChild(meta);

		row.appendChild(info);

		const delBtn = document.createElement('button');
		delBtn.className = 'scan-entry-delete';
		delBtn.title = 'Remove scan';
		delBtn.textContent = '✕';
		delBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			onDeleteScan(s.scanKey);
		});
		row.appendChild(delBtn);

		row.addEventListener('click', () => onSelectScan(s.scanKey));
		fragment.appendChild(row);
	});

	list.replaceChildren(fragment);
}
