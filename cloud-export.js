// Clean Cloud-to-Cloud Export Generators (Google Colab .ipynb, rclone Linux/macOS .sh, rclone Windows .ps1)

function sanitizeCloudFilename(rawName, fallback = 'file') {
	let decoded = rawName || fallback;
	try {
		decoded = decodeURIComponent(decoded);
	} catch (e) {}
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

function sanitizeCloudFolder(rawFolder, fallback = 'downloads') {
	if (!rawFolder) return fallback;
	return String(rawFolder)
		.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
		.replace(/[. ]+$/g, '')
		.trim()
		.slice(0, 80) || fallback;
}

function resolveEntriesWithFolders(entries, folderMode = 'per_link') {
	if (typeof assignItemFolders === 'function') {
		return assignItemFolders(entries, folderMode);
	}
	if (typeof require === 'function') {
		try {
			const g = require('./globals.js');
			if (g && typeof g.assignItemFolders === 'function') {
				return g.assignItemFolders(entries, folderMode);
			}
		} catch (e) {}
	}
	return entries.map(e => ({ ...e, itemFolder: e.itemFolder || '' }));
}

function interleaveRowsBySize(rows) {
	if (!Array.isArray(rows) || rows.length <= 12) return rows;
	const large = [];
	const medium = [];
	const small = [];
	for (let i = 0; i < rows.length; i++) {
		const sz = rows[i][2] || 0;
		if (sz >= 20 * 1024 * 1024) large.push(rows[i]);
		else if (sz >= 5 * 1024 * 1024) medium.push(rows[i]);
		else small.push(rows[i]);
	}
	if (large.length === 0 && medium.length === 0) return rows;
	if (small.length === 0 && medium.length === 0) return rows;
	const out = [];
	let li = 0, mi = 0, si = 0;
	while (li < large.length || mi < medium.length || si < small.length) {
		if (li < large.length) out.push(large[li++]);
		if (si < small.length) out.push(small[si++]);
		if (mi < medium.length) out.push(medium[mi++]);
		if (si < small.length) out.push(small[si++]);
	}
	return out;
}

function uniquePathFallback(relPath, usedLowerSet) {
	if (typeof makeUniqueRelPath === 'function') return makeUniqueRelPath(relPath, usedLowerSet);
	if (typeof require === 'function') {
		try {
			const g = require('./globals.js');
			if (g && typeof g.makeUniqueRelPath === 'function') return g.makeUniqueRelPath(relPath, usedLowerSet);
		} catch (e) {}
	}
	let cand = relPath;
	let lower = cand.toLowerCase();
	if (!usedLowerSet.has(lower)) { usedLowerSet.add(lower); return cand; }
	const s = relPath.lastIndexOf('/');
	const dir = s >= 0 ? relPath.slice(0, s + 1) : '';
	const file = s >= 0 ? relPath.slice(s + 1) : relPath;
	const d = file.lastIndexOf('.');
	const stem = d > 0 ? file.slice(0, d) : file;
	const ext = d > 0 ? file.slice(d) : '';
	for (let n = 2; ; n++) {
		cand = `${dir}${stem} (${n})${ext}`;
		lower = cand.toLowerCase();
		if (!usedLowerSet.has(lower)) { usedLowerSet.add(lower); return cand; }
	}
}

function buildCompactItemsPayload(entries, folderMode = 'per_link', interleaveSizes = true) {
	const prepared = resolveEntriesWithFolders(entries, folderMode);
	const usedRelPaths = new Set();
	const rows = prepared.map(e => {
		const rawUrlName = (typeof deriveFilenameFromUrl === 'function')
			? deriveFilenameFromUrl(e.url, 'file')
			: sanitizeCloudFilename((e.url ? e.url.split('/').pop().split('?')[0].split('#')[0] : '') || 'file');
		const safeFile = sanitizeCloudFilename(e.filename || rawUrlName || 'file');
		const rawRel = e.itemFolder ? `${e.itemFolder}/${safeFile}` : safeFile;
		const relPath = uniquePathFallback(rawRel, usedRelPaths);
		return [e.url, relPath, Number(e.sizeBytes) || 0];
	});
	return interleaveSizes ? interleaveRowsBySize(rows) : rows;
}

function bytesToBase64(bytes) {
	let binary = '';
	const CHUNK = 0x8000;
	for (let i = 0; i < bytes.length; i += CHUNK) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
	}
	if (typeof btoa === 'function') return btoa(binary);
	if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
	return '';
}

function encodePlainUtf8Base64(text) {
	if (typeof TextEncoder === 'function') {
		const b64 = bytesToBase64(new TextEncoder().encode(text));
		if (b64) return b64;
	}
	if (typeof Buffer !== 'undefined') return Buffer.from(text, 'utf8').toString('base64');
	return '';
}

async function gzipStringToBase64(text) {
	if (typeof CompressionStream === 'function' && typeof Blob === 'function' && typeof Response === 'function') {
		const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
		return bytesToBase64(new Uint8Array(await new Response(stream).arrayBuffer()));
	}
	if (typeof require === 'function') {
		try {
			return require('zlib').gzipSync(Buffer.from(text, 'utf8')).toString('base64');
		} catch (e) {}
	}
	return null;
}

async function encodePayloadSafe(itemsPayload) {
	const rawJson = JSON.stringify(itemsPayload);
	const gzB64 = await gzipStringToBase64(rawJson);
	return gzB64 ? { isGzip: true, b64: gzB64 } : { isGzip: false, b64: encodePlainUtf8Base64(rawJson) };
}

function wrapLines(str, width = 100) {
	const lines = [];
	for (let i = 0; i < str.length; i += width) {
		lines.push(str.slice(i, i + width) + '\n');
	}
	return lines;
}

function getProfileFromSettings(settings = {}) {
	if (typeof resolveCloudTransferProfile === 'function') {
		return resolveCloudTransferProfile(settings);
	}
	if (typeof require === 'function') {
		try {
			const g = require('./globals.js');
			if (g && typeof g.resolveCloudTransferProfile === 'function') {
				return g.resolveCloudTransferProfile(settings);
			}
		} catch (e) {}
	}
	const isFast = settings.cloudSpeed === 'fast';
	return isFast
		? { cloudSpeed: 'fast', workers: 6, rpsLimit: 4.5, tpsLimit: 18, driveChunkMB: 64 }
		: { cloudSpeed: 'safe', workers: 4, rpsLimit: 2.5, tpsLimit: 12, driveChunkMB: 64 };
}

/**
 * Simple, self-contained single-cell Google Colab Notebook (.ipynb).
 * - Checks destination file directly (0s startup, instant reconnect skip).
 * - HTTP Range (.part) resume on socket drop + clean 429 retry passes (zero lost files).
 */
async function buildColabNotebook(entries, collectionName, rootFolder = 'ArchiveDownloader', settings = {}) {
	const safeRoot = sanitizeCloudFolder(rootFolder, 'ArchiveDownloader');
	const safeCol = sanitizeCloudFolder(collectionName, 'downloads');
	const useSubfolders = settings.useSubfolders !== false;
	const folderMode = settings.folderMode || 'per_link';
	const profile = getProfileFromSettings(settings);

	const itemsPayload = buildCompactItemsPayload(entries, folderMode, true);
	const totalBytes = itemsPayload.reduce((sum, row) => sum + (row[2] || 0), 0);
	const totalGbLabel = totalBytes > 0 ? `${(totalBytes / (1024 * 1024 * 1024)).toFixed(2)} GB` : 'Unknown';
	const driveDest = useSubfolders ? `MyDrive/${safeRoot}/${safeCol}` : `MyDrive/${safeRoot}`;
	const encoded = await encodePayloadSafe(itemsPayload);

	const pythonScript = [
		`# @title 🚀 Download -> Google Drive (${itemsPayload.length} files)\n`,
		`import base64, gzip, hashlib, json, os, re, shutil, threading, time\n`,
		`from concurrent.futures import ThreadPoolExecutor, as_completed\n`,
		`from google.colab import drive\n`,
		`import urllib.request, urllib.error\n\n`,
		`try:\n`,
		`    from IPython.display import display, Javascript\n`,
		`    display(Javascript('''\n`,
		`        if (!window._adeKeepAlive) {\n`,
		`            window._adeKeepAlive = setInterval(() => {\n`,
		`                const btn = document.querySelector('colab-connect-button') || document.querySelector('#connect');\n`,
		`                if (btn && /reconnect|bağlan/i.test(btn.textContent || '')) btn.click();\n`,
		`            }, 30000);\n`,
		`        }\n`,
		`    '''))\n`,
		`except Exception:\n`,
		`    pass\n\n`,
		`mount_lock = threading.Lock()\n`,
		`dir_lock = threading.Lock()\n`,
		`mount_state = {'ts': 0.0}\n`,
		`created_dirs = set()\n`,
		`def ensure_drive(force=False):\n`,
		`    with mount_lock:\n`,
		`        if force and (time.time() - mount_state['ts'] < 15.0) and os.path.exists('/content/drive/MyDrive'):\n`,
		`            return\n`,
		`        if force or not os.path.exists('/content/drive/MyDrive'):\n`,
		`            with dir_lock: created_dirs.clear()\n`,
		`            print('Reconnecting Google Drive...', flush=True)\n`,
		`            drive.mount('/content/drive', force_remount=force)\n`,
		`            mount_state['ts'] = time.time()\n`,
		`ensure_drive(False)\n\n`,
		`_IS_GZIP = ${encoded.isGzip ? 'True' : 'False'}\n`,
		`_B64 = """\n`,
		...wrapLines(encoded.b64, 100),
		`"""\n`,
		`ITEMS = json.loads((gzip.decompress(base64.b64decode(''.join(_B64.split()))) if _IS_GZIP else base64.b64decode(''.join(_B64.split()))).decode('utf-8'))\n\n`,
		`try:\n`,
		`    import requests\n`,
		`    HAS_REQUESTS = True\n`,
		`except ImportError:\n`,
		`    HAS_REQUESTS = False\n\n`,
		`BASE_DIR = ${JSON.stringify(`/content/drive/${driveDest}`)}\n`,
		`STAGE_DIR = '/tmp/ade_stage'\n`,
		`RESUME_FILE = os.path.join(BASE_DIR, '_ade_last.txt')\n`,
		`WORKERS = ${profile.workers}\n`,
		`CT_EXT = {'application/pdf': '.pdf', 'application/zip': '.zip', 'application/x-rar-compressed': '.rar', 'application/vnd.rar': '.rar', 'application/epub+zip': '.epub', 'video/mp4': '.mp4', 'audio/mpeg': '.mp3', 'image/jpeg': '.jpg', 'image/png': '.png', 'text/plain': '.txt'}\n`,
		`os.makedirs(BASE_DIR, exist_ok=True)\n`,
		`os.makedirs(STAGE_DIR, exist_ok=True)\n\n`,
		`def item_link(url):\n`,
		`    if 'archive.org/download/' in url:\n`,
		`        return 'https://archive.org/details/' + url.split('archive.org/download/', 1)[1].split('/', 1)[0]\n`,
		`    return url\n\n`,
		`total = len(ITEMS)\n`,
		`start_idx = 0\n`,
		`if os.path.exists(RESUME_FILE):\n`,
		`    try:\n`,
		`        parts = open(RESUME_FILE, 'r', encoding='utf-8').read().strip().split('\\t')\n`,
		`        saved_idx = max(0, min(total, int(parts[0])))\n`,
		`        if saved_idx > 0:\n`,
		`            start_idx = saved_idx\n`,
		`            last_rel = parts[1] if len(parts) > 1 else ''\n`,
		`            last_lnk = parts[2] if len(parts) > 2 else ''\n`,
		`            print(f'Resuming from [{start_idx}/{total}] -> {last_rel} | Link: {last_lnk}', flush=True)\n`,
		`    except Exception:\n`,
		`        pass\n\n`,
		`tls = threading.local()\n`,
		`lock = threading.Lock()\n`,
		`completed_flags = [i < start_idx for i in range(total)]\n`,
		`cursor = start_idx\n`,
		`stats = {'ok': 0, 'skipped': start_idx, 'bytes': 0, 'start': time.time(), 'last_save': time.time(), 'last_skip_ts': 0.0}\n`,
		`failed = []\n\n`,
		`def get_sess():\n`,
		`    if not HAS_REQUESTS: return None\n`,
		`    s = getattr(tls, 's', None)\n`,
		`    if s is None:\n`,
		`        s = requests.Session()\n`,
		`        s.headers.update({'User-Agent': 'ArchiveDownloader/2.0'})\n`,
		`        tls.s = s\n`,
		`    return s\n\n`,
		`def ensure_dir(dest):\n`,
		`    d = os.path.dirname(dest)\n`,
		`    if d in created_dirs: return\n`,
		`    with dir_lock:\n`,
		`        if d in created_dirs: return\n`,
		`        os.makedirs(d, exist_ok=True)\n`,
		`        created_dirs.add(d)\n\n`,
		`def resolve_ext(dest, hdrs):\n`,
		`    base = os.path.basename(dest)\n`,
		`    if '.' in base:\n`,
		`        return dest\n`,
		`    cd = hdrs.get('Content-Disposition') or ''\n`,
		`    m = re.search(r'filename\\*?=(?:UTF-8\\'\\'|\"?)([^\";\\r\\n]+)', cd, re.I)\n`,
		`    if m and '.' in m.group(1):\n`,
		`        return dest + os.path.splitext(m.group(1).strip('\" '))[1][:12]\n`,
		`    ct = (hdrs.get('Content-Type') or '').split(';', 1)[0].strip().lower()\n`,
		`    return dest + CT_EXT.get(ct, '')\n\n`,
		`def save_bookmark(force=False):\n`,
		`    now = time.time()\n`,
		`    if not force and now - stats['last_save'] < 10.0: return\n`,
		`    stats['last_save'] = now\n`,
		`    if cursor >= total: return\n`,
		`    u, r, _ = ITEMS[cursor]\n`,
		`    try:\n`,
		`        with open(RESUME_FILE, 'w', encoding='utf-8') as rf:\n`,
		`            rf.write(f'{cursor}\\t{r}\\t{item_link(u)}')\n`,
		`    except OSError:\n`,
		`        pass\n\n`,
		`def download_one(idx, entry):\n`,
		`    url, rel_path, exp = entry\n`,
		`    dest = os.path.join(BASE_DIR, rel_path)\n`,
		`    for m_try in range(2):\n`,
		`        try:\n`,
		`            ensure_dir(dest)\n`,
		`            if os.path.exists(dest):\n`,
		`                sz = os.path.getsize(dest)\n`,
		`                if sz > 0 and (exp <= 0 or sz >= int(exp * 0.99)):\n`,
		`                    return ('skipped', idx, entry, sz, '')\n`,
		`            break\n`,
		`        except OSError:\n`,
		`            if m_try == 0: ensure_drive(True)\n\n`,
		`    use_tmp = (0 < exp < 50 * 1024 * 1024)\n`,
		`    key = hashlib.sha1(rel_path.encode('utf-8')).hexdigest()[:16]\n`,
		`    tmp = os.path.join(STAGE_DIR, f'{key}.part') if use_tmp else (dest + '.part')\n`,
		`    last_err = ''\n`,
		`    final_dest = dest\n`,
		`    for attempt in range(4):\n`,
		`        try:\n`,
		`            part_sz = os.path.getsize(tmp) if os.path.exists(tmp) else 0\n`,
		`            headers = {'Range': f'bytes={part_sz}-'} if part_sz > 0 else {}\n`,
		`            sess = get_sess()\n`,
		`            if sess:\n`,
		`                with sess.get(url, headers=headers, stream=True, timeout=(15, 45)) as r:\n`,
		`                    if r.status_code == 416 and os.path.exists(tmp):\n`,
		`                        os.remove(tmp); continue\n`,
		`                    if r.status_code in (408, 425, 429, 500, 502, 503, 504):\n`,
		`                        ra = int(r.headers.get('Retry-After') or 0) if str(r.headers.get('Retry-After') or '').isdigit() else 0\n`,
		`                        last_err = f'HTTP {r.status_code}'\n`,
		`                        time.sleep(min(30, ra or (3 * (attempt + 1)))); continue\n`,
		`                    if r.status_code >= 400:\n`,
		`                        return ('failed', idx, entry, 0, f'HTTP {r.status_code}')\n`,
		`                    ct = (r.headers.get('Content-Type') or '').lower()\n`,
		`                    if ct.startswith('text/html') and not rel_path.lower().endswith(('.html', '.htm', '.xhtml')):\n`,
		`                        return ('failed', idx, entry, 0, 'Returned HTML page instead of file')\n`,
		`                    final_dest = resolve_ext(dest, r.headers)\n`,
		`                    mode = 'ab' if (r.status_code == 206 and part_sz > 0) else 'wb'\n`,
		`                    with open(tmp, mode) as f:\n`,
		`                        for chunk in r.iter_content(chunk_size=2 * 1024 * 1024):\n`,
		`                            if chunk: f.write(chunk)\n`,
		`            else:\n`,
		`                req = urllib.request.Request(url, headers={'User-Agent': 'ArchiveDownloader/2.0', **headers})\n`,
		`                with urllib.request.urlopen(req, timeout=45) as r:\n`,
		`                    ct = (r.headers.get('Content-Type') or '').lower()\n`,
		`                    if ct.startswith('text/html') and not rel_path.lower().endswith(('.html', '.htm', '.xhtml')):\n`,
		`                        return ('failed', idx, entry, 0, 'Returned HTML page instead of file')\n`,
		`                    final_dest = resolve_ext(dest, r.headers)\n`,
		`                    mode = 'ab' if (r.status == 206 and part_sz > 0) else 'wb'\n`,
		`                    with open(tmp, mode) as f:\n`,
		`                        while True:\n`,
		`                            chunk = r.read(2 * 1024 * 1024)\n`,
		`                            if not chunk: break\n`,
		`                            f.write(chunk)\n`,
		`            final_sz = os.path.getsize(tmp)\n`,
		`            for d_try in range(3):\n`,
		`                try:\n`,
		`                    ensure_dir(final_dest)\n`,
		`                    if use_tmp: shutil.move(tmp, final_dest)\n`,
		`                    else: os.replace(tmp, final_dest)\n`,
		`                    break\n`,
		`                except OSError:\n`,
		`                    if d_try < 2:\n`,
		`                        ensure_drive(True)\n`,
		`                        time.sleep(1.5)\n`,
		`                    else: raise\n`,
		`            return ('ok', idx, entry, final_sz, '')\n`,
		`        except urllib.error.HTTPError as he:\n`,
		`            if he.code == 416 and os.path.exists(tmp):\n`,
		`                os.remove(tmp); continue\n`,
		`            if he.code in (408, 425, 429, 500, 502, 503, 504):\n`,
		`                ra_hdr = str(he.headers.get('Retry-After') or '').strip()\n`,
		`                ra = int(ra_hdr) if ra_hdr.isdigit() else 0\n`,
		`                last_err = f'HTTP {he.code}'\n`,
		`                time.sleep(min(30, ra or (3 * (attempt + 1)))); continue\n`,
		`            return ('failed', idx, entry, 0, f'HTTP {he.code}')\n`,
		`        except OSError:\n`,
		`            ensure_drive(True)\n`,
		`            time.sleep(2.0)\n`,
		`        except Exception as exc:\n`,
		`            last_err = str(exc)\n`,
		`            time.sleep(min(15, 2 * (attempt + 1)))\n`,
		`    return ('retry', idx, entry, 0, last_err)\n\n`,
		`print(f'Starting: {total} files -> {BASE_DIR} (workers={WORKERS}, skipped={start_idx})')\n`,
		`queue = [(i, ITEMS[i]) for i in range(start_idx, total)]\n`,
		`try:\n`,
		`    for rpass in range(1, 6):\n`,
		`        if not queue: break\n`,
		`        if rpass > 1:\n`,
		`            cool = min(60, 12 * rpass)\n`,
		`            print(f'\\n[Pass {rpass}] Waiting {cool}s before retrying {len(queue)} rate-limited files...')\n`,
		`            time.sleep(cool)\n`,
		`        retry_q = []\n`,
		`        pw = WORKERS if rpass == 1 else max(1, WORKERS // 2)\n`,
		`        with ThreadPoolExecutor(max_workers=pw) as pool:\n`,
		`            for i_batch_start in range(0, len(queue), 200):\n`,
		`                futs = [pool.submit(download_one, idx, item) for idx, item in queue[i_batch_start:i_batch_start + 200]]\n`,
		`                for fut in as_completed(futs):\n`,
		`                    st, ridx, item, sz, err = fut.result()\n`,
		`                    with lock:\n`,
		`                        if st in ('ok', 'skipped', 'failed'):\n`,
		`                            completed_flags[ridx] = True\n`,
		`                            while cursor < total and completed_flags[cursor]: cursor += 1\n`,
		`                            save_bookmark(False)\n`,
		`                        if st == 'ok':\n`,
		`                            stats['ok'] += 1; stats['bytes'] += sz\n`,
		`                            done = stats['ok'] + stats['skipped'] + len(failed)\n`,
		`                            print(f'[{done}/{total}] OK: {item[1]} ({sz / (1024*1024):.1f} MB | {stats[\"bytes\"] / (1024**3):.2f} GB) | {item_link(item[0])}')\n`,
		`                        elif st == 'skipped':\n`,
		`                            stats['skipped'] += 1; stats['bytes'] += sz\n`,
		`                            now = time.time()\n`,
		`                            if now - stats['last_skip_ts'] >= 2.0:\n`,
		`                                stats['last_skip_ts'] = now\n`,
		`                                print(f'Skipping existing files: {stats[\"skipped\"]} skipped...')\n`,
		`                        elif st == 'retry' and rpass < 5:\n`,
		`                            retry_q.append((ridx, item))\n`,
		`                        else:\n`,
		`                            failed.append((item[0], item[1], err))\n`,
		`                            done = stats['ok'] + stats['skipped'] + len(failed)\n`,
		`                            print(f'[{done}/{total}] FAILED: {item[1]} -> {err} | {item_link(item[0])}')\n`,
		`        queue = retry_q\n`,
		`finally:\n`,
		`    save_bookmark(True)\n\n`,
		`if cursor >= total and os.path.exists(RESUME_FILE):\n`,
		`    try: os.remove(RESUME_FILE)\n`,
		`    except OSError: pass\n`,
		`if failed:\n`,
		`    with open(os.path.join(BASE_DIR, '_ade_failed.txt'), 'w', encoding='utf-8') as f:\n`,
		`        for u, _, _ in failed: f.write(u + '\\n')\n`,
		`print(f'\\nDone! Downloaded: {stats[\"ok\"]} | Skipped: {stats[\"skipped\"]} | Failed: {len(failed)} | Total: {stats[\"bytes\"] / (1024**3):.2f} GB')\n`
	];

	return JSON.stringify({
		nbformat: 4,
		nbformat_minor: 5,
		metadata: {
			colab: { name: `ArchiveDownloader - ${safeCol}`, provenance: [] },
			kernelspec: { name: 'python3', display_name: 'Python 3' },
			language_info: { name: 'python' }
		},
		cells: [
			{
				cell_type: 'markdown',
				metadata: {},
				source: [`# ☁️ Archive.org → Google Drive (${itemsPayload.length} files • ${totalGbLabel})\nClick **Run all** below.\n`]
			},
			{
				cell_type: 'code',
				execution_count: null,
				metadata: { cellView: 'form' },
				outputs: [],
				source: pythonScript
			}
		]
	}, null, 2);
}

function shellEscapeSingle(str) {
	return "'" + String(str).replace(/'/g, "'\\''") + "'";
}

/**
 * Clean rclone Linux/macOS/VPS script (.sh):
 * - Auto-installs rclone & guides 1-step Google Drive link if missing.
 * - Indexes existing Drive files in seconds via `rclone lsf --fast-list`.
 * - Streams directly via `rclone rcd` with 45s timeouts and auto 429 retries.
 */
async function buildRcloneScript(entries, collectionName, rootFolder = 'ArchiveDownloader', rcloneRemote = 'gdrive', settings = {}) {
	const safeRoot = sanitizeCloudFolder(rootFolder, 'ArchiveDownloader');
	const safeCol = sanitizeCloudFolder(collectionName, 'downloads');
	const rawRemote = String(rcloneRemote || 'gdrive').replace(/[:/\s]/g, '') || 'gdrive';
	const useSubfolders = settings.useSubfolders !== false;
	const folderMode = settings.folderMode || 'per_link';
	const profile = getProfileFromSettings(settings);
	const subdirSuffix = useSubfolders ? `${safeRoot}/${safeCol}` : `${safeRoot}`;

	const itemsPayload = buildCompactItemsPayload(entries, folderMode, true);
	const encoded = await encodePayloadSafe(itemsPayload);

	return [
		'#!/usr/bin/env bash',
		'set -euo pipefail',
		'',
		`TARGET_SUBPATH=${shellEscapeSingle(subdirSuffix)}`,
		`RCLONE_REMOTE="\${RCLONE_REMOTE:-${rawRemote}}"`,
		`PARALLEL="\${PARALLEL:-${profile.workers}}"`,
		`TPSLIMIT="\${TPSLIMIT:-${profile.tpsLimit}}"`,
		`CHUNK_SIZE="\${CHUNK_SIZE:-${profile.driveChunkMB}M}"`,
		'export PATH="$HOME/.local/bin:$PATH"',
		'',
		'if ! command -v rclone >/dev/null 2>&1; then',
		'  os_raw="$(uname -s)"; arch_raw="$(uname -m)"',
		'  case "$os_raw" in Linux) r_os="linux" ;; Darwin) r_os="osx" ;; *) echo "Unsupported OS: $os_raw" >&2; exit 1 ;; esac',
		'  case "$arch_raw" in x86_64|amd64) r_arch="amd64" ;; aarch64|arm64) r_arch="arm64" ;; i386|i686) r_arch="386" ;; *) echo "Unsupported arch: $arch_raw" >&2; exit 1 ;; esac',
		'  tmp_zip="$(mktemp -t ade_rclone_XXXXXX.zip)"; tmp_dir="$(mktemp -d -t ade_rcdir_XXXXXX)"',
		'  mkdir -p "$HOME/.local/bin"',
		'  curl -fsSL "https://downloads.rclone.org/rclone-current-${r_os}-${r_arch}.zip" -o "$tmp_zip"',
		'  unzip -q -o "$tmp_zip" -d "$tmp_dir"',
		'  mv "$(find "$tmp_dir" -maxdepth 2 -type f -name rclone | head -n1)" "$HOME/.local/bin/rclone"',
		'  chmod +x "$HOME/.local/bin/rclone"; rm -rf "$tmp_zip" "$tmp_dir"',
		'fi',
		'',
		'if ! rclone listremotes 2>/dev/null | grep -Fxq "${RCLONE_REMOTE}:"; then',
		'  if ! [ -t 0 ]; then echo "Missing rclone remote ${RCLONE_REMOTE}: (run: rclone config create ${RCLONE_REMOTE} drive)" >&2; exit 1; fi',
		'  read -r -p "Open browser to link Google Drive now? [Y/n]: " has_browser',
		'  if [[ "${has_browser:-Y}" =~ ^[YyEe]$ ]]; then rclone config create "$RCLONE_REMOTE" drive',
		'  else rclone config create "$RCLONE_REMOTE" drive config_is_local=false; fi',
		'fi',
		'',
		'REMOTE_DIR="${RCLONE_REMOTE}:${TARGET_SUBPATH}"',
		`echo "Starting rclone (${itemsPayload.length} files -> $REMOTE_DIR | workers=$PARALLEL | tps=$TPSLIMIT)..."`,
		'python3 -u - "$REMOTE_DIR" "$PARALLEL" "$TPSLIMIT" "$CHUNK_SIZE" << \'__ADE_RCLONE_PY__\'',
		'import base64, csv, gzip, io, json, os, posixpath, secrets, socket, subprocess, sys, threading, time, urllib.request',
		'from concurrent.futures import ThreadPoolExecutor',
		'try: sys.stdout.reconfigure(line_buffering=True)',
		'except Exception: pass',
		'',
		'remote_dir, parallel, tpslimit, chunk_size = sys.argv[1], max(1, int(sys.argv[2])), str(sys.argv[3]), str(sys.argv[4])',
		`_IS_GZIP = ${encoded.isGzip ? 'True' : 'False'}`,
		'_B64 = """',
		...wrapLines(encoded.b64, 100),
		'"""',
		'_RAW = base64.b64decode("".join(_B64.split()))',
		'ITEMS = json.loads((gzip.decompress(_RAW) if _IS_GZIP else _RAW).decode("utf-8"))',
		'',
		'with socket.socket() as s:',
		'    s.bind(("127.0.0.1", 0))',
		'    port = s.getsockname()[1]',
		'',
		'rc_user, rc_pass = "ade", secrets.token_hex(16)',
		'base_url = f"http://127.0.0.1:{port}"',
		'auth_hdr = "Basic " + base64.b64encode(f"{rc_user}:{rc_pass}".encode()).decode()',
		'',
		'def rc_call(ep, body=None, timeout=60):',
		'    req = urllib.request.Request(f"{base_url}/{ep}", data=json.dumps(body or {}).encode(),',
		'        headers={"Authorization": auth_hdr, "Content-Type": "application/json"})',
		'    with urllib.request.urlopen(req, timeout=timeout) as r:',
		'        return json.loads(r.read().decode() or "{}")',
		'',
		'rcd_proc = subprocess.Popen([',
		'    "rclone", "rcd", "--rc-addr", f"127.0.0.1:{port}", "--rc-user", rc_user, "--rc-pass", rc_pass,',
		'    "--fast-list", "--drive-list-chunk", "1000", "--drive-pacer-min-sleep", "120ms", "--drive-pacer-burst", "15",',
		'    "--timeout", "45s", "--contimeout", "15s", "--expect-continue-timeout", "5s",',
		'    "--tpslimit", tpslimit, "--tpslimit-burst", tpslimit, "--drive-chunk-size", chunk_size,',
		'    "--transfers", str(parallel), "--retries", "4", "--low-level-retries", "6"',
		'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
		'',
		'try:',
		'    for _ in range(40):',
		'        if rcd_proc.poll() is not None: raise RuntimeError("rclone rcd failed to start")',
		'        try: rc_call("rc/noop", timeout=5); break',
		'        except Exception: time.sleep(0.15)',
		'    else: raise RuntimeError("Timed out waiting for rclone rcd")',
		'',
		'    try: rc_call("operations/mkdir", {"fs": remote_dir, "remote": ""})',
		'    except Exception: pass',
		'',
		'    existing, existing_dirs = {}, set()',
		'    print("Indexing existing files on remote (fast-list)...", flush=True)',
		'    lsf_env = {k: v for k, v in os.environ.items() if k not in ("RCLONE_TPSLIMIT", "RCLONE_TPSLIMIT_BURST")}',
		'    lsf = subprocess.run(["rclone", "lsf", remote_dir, "-R", "--fast-list", "--drive-list-chunk", "1000",',
		'        "--tpslimit", "20", "--tpslimit-burst", "20", "--timeout", "45s", "--contimeout", "15s", "--csv", "--format", "sp"],',
		'        env=lsf_env, capture_output=True, text=True, timeout=180)',
		'    if lsf.returncode == 0:',
		'        for row in csv.reader(io.StringIO(lsf.stdout)):',
		'            if len(row) < 2 or not row[1]: continue',
		'            if row[1].endswith("/"):',
		'                existing_dirs.add(row[1].rstrip("/"))',
		'            else:',
		'                try: existing[row[1]] = int(row[0] or 0)',
		'                except Exception: existing[row[1]] = 0',
		'                pd = posixpath.dirname(row[1])',
		'                if pd: existing_dirs.add(pd)',
		'        print(f"Indexed {len(existing)} existing files on remote.")',
		'    else:',
		'        try:',
		'            lst = rc_call("operations/list", {"fs": remote_dir, "remote": "", "opt": {"recurse": True, "noModTime": True, "noMimeType": True}}, timeout=180)',
		'            for e in lst.get("list") or []:',
		'                p = e.get("Path") or e.get("Name") or ""',
		'                if not p: continue',
		'                if e.get("IsDir"): existing_dirs.add(p.rstrip("/"))',
		'                else:',
		'                    existing[p] = int(e.get("Size") or 0)',
		'                    pd = posixpath.dirname(p)',
		'                    if pd: existing_dirs.add(pd)',
		'            print(f"Indexed {len(existing)} existing files on remote.")',
		'        except Exception as ex:',
		'            print(f"Index warning: {ex}")',
		'',
		'    total = len(ITEMS)',
		'    pending, skipped, bytes_done = [], 0, 0',
		'    for url, rel, exp in ITEMS:',
		'        sz = existing.get(rel, -1)',
		'        if sz > 0 and (exp <= 0 or sz >= int(exp * 0.99)):',
		'            skipped += 1; bytes_done += sz',
		'        else:',
		'            pending.append((url, rel, exp))',
		'    if skipped: print(f"Skipped {skipped} already-uploaded files.")',
		'',
		'    stats = {"ok": 0, "failed": 0, "done": skipped, "bytes": bytes_done, "run_bytes": 0, "start": time.time()}',
		'    lock, dir_lock, failed_urls = threading.Lock(), threading.Lock(), []',
		'',
		'    def ensure_dir(rel):',
		'        d = posixpath.dirname(rel)',
		'        if not d or d in existing_dirs: return',
		'        with dir_lock:',
		'            if d in existing_dirs: return',
		'            try: rc_call("operations/mkdir", {"fs": remote_dir, "remote": d})',
		'            except Exception: pass',
		'            existing_dirs.add(d)',
		'',
		'    def run_one(job_tuple):',
		'        url, rel, exp = job_tuple',
		'        ensure_dir(rel)',
		'        last_err = ""',
		'        for att in range(2):',
		'            try:',
		'                jobid = rc_call("operations/copyurl", {"fs": remote_dir, "remote": rel, "url": url, "autoFilename": False, "_async": True})["jobid"]',
		'                while True:',
		'                    st = rc_call("job/status", {"jobid": jobid})',
		'                    if st.get("finished"):',
		'                        if st.get("success"):',
		'                            with lock:',
		'                                stats["ok"] += 1; stats["done"] += 1; stats["bytes"] += exp; stats["run_bytes"] += exp',
		'                                mb_s = (stats["run_bytes"] / 1048576.0) / max(0.1, time.time() - stats["start"])',
		'                                print(f"[{stats[\'done\']}/{total}] OK: {rel} ({stats[\'bytes\'] / (1024**3):.2f} GB | {mb_s:.1f} MB/s)")',
		'                            return None',
		'                        last_err = st.get("error") or "job failed"; break',
		'                    time.sleep(0.25)',
		'            except Exception as ex: last_err = str(ex)',
		'            low = last_err.lower()',
		'            is_rate = ("429" in low or "ratelimit" in low or "rate limit" in low or "quota" in low or "too many" in low or "slow down" in low)',
		'            if is_rate: return ("retry", job_tuple, last_err)',
		'            if "404" in low or "401" in low or "403" in low: return ("perm", job_tuple, last_err)',
		'            if att == 0: time.sleep(1.5)',
		'        return ("retry", job_tuple, last_err)',
		'',
		'    batch = pending',
		'    for rpass in range(1, 6):',
		'        if not batch: break',
		'        if rpass > 1:',
		'            w = min(60, 12 * rpass)',
		'            print(f"[Pass {rpass}] Cooling {w}s before retrying {len(batch)} files...")',
		'            time.sleep(w)',
		'        retry_q = []',
		'        with ThreadPoolExecutor(max_workers=parallel if rpass == 1 else max(1, parallel // 2)) as pool:',
		'            for res in pool.map(run_one, batch):',
		'                if not res: continue',
		'                kind, jt, err = res',
		'                if kind == "retry" and rpass < 5: retry_q.append(jt)',
		'                else:',
		'                    with lock: stats["failed"] += 1; stats["done"] += 1; failed_urls.append(jt[0])',
		'                    print(f"[{stats[\'done\']}/{total}] FAILED: {jt[1]} -> {err}", file=sys.stderr)',
		'        batch = retry_q',
		'',
		'    if failed_urls:',
		'        open("archive_rclone_failed.txt", "w", encoding="utf-8").write("\\n".join(failed_urls) + "\\n")',
		'    print(f"Finished! Uploaded: {stats[\'ok\']} | Skipped: {skipped} | Failed: {stats[\'failed\']}")',
		'finally:',
		'    try: rc_call("core/quit")',
		'    except Exception: pass',
		'    if rcd_proc.poll() is None:',
		'        try: rcd_proc.terminate(); rcd_proc.wait(timeout=4)',
		'        except Exception: rcd_proc.kill()',
		'__ADE_RCLONE_PY__'
	].join('\n') + '\n';
}

function psEscapeSingle(str) {
	return "'" + String(str).replace(/'/g, "''") + "'";
}

/**
 * Clean rclone Windows PowerShell script (.ps1):
 * - Auto-downloads rclone.exe without Admin & guides 1-step Drive link if missing.
 * - Indexes existing Drive files via `rclone lsf --fast-list`, runs `rcd` with 45s timeouts + retry passes.
 */
async function buildRclonePowerShellScript(entries, collectionName, rootFolder = 'ArchiveDownloader', rcloneRemote = 'gdrive', settings = {}) {
	const safeRoot = sanitizeCloudFolder(rootFolder, 'ArchiveDownloader');
	const safeCol = sanitizeCloudFolder(collectionName, 'downloads');
	const rawRemote = String(rcloneRemote || 'gdrive').replace(/[:/\s]/g, '') || 'gdrive';
	const useSubfolders = settings.useSubfolders !== false;
	const folderMode = settings.folderMode || 'per_link';
	const profile = getProfileFromSettings(settings);
	const subdirSuffix = useSubfolders ? `${safeRoot}/${safeCol}` : `${safeRoot}`;

	const itemsPayload = buildCompactItemsPayload(entries, folderMode, true);
	const encoded = await encodePayloadSafe(itemsPayload);
	const b64Chunks = wrapLines(encoded.b64, 120).map(l => l.trimEnd()).join('\r\n');

	return [
		'# Archive.org -> Google Drive via rclone (Windows PowerShell)',
		'$ErrorActionPreference = "Stop"',
		'[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
		'[System.Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
		`$TargetSubpath = ${psEscapeSingle(subdirSuffix)}`,
		`$RcloneRemote = if ($env:RCLONE_REMOTE) { $env:RCLONE_REMOTE } else { ${psEscapeSingle(rawRemote)} }`,
		`$Parallel = if ($env:PARALLEL) { [int]$env:PARALLEL } else { ${profile.workers} }`,
		`$TpsLimit = if ($env:TPSLIMIT) { $env:TPSLIMIT } else { "${profile.tpsLimit}" }`,
		`$ChunkSize = if ($env:CHUNK_SIZE) { $env:CHUNK_SIZE } else { "${profile.driveChunkMB}M" }`,
		'',
		'$localBinDir = Join-Path $env:LOCALAPPDATA "Programs\\rclone"',
		'if (Test-Path (Join-Path $localBinDir "rclone.exe")) { $env:PATH = "$localBinDir;$env:PATH" }',
		'if (-not (Get-Command rclone -ErrorAction SilentlyContinue)) {',
		'  $arch = if ([Environment]::Is64BitOperatingSystem) { if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "amd64" } } else { "386" }',
		'  $zipFile = Join-Path $env:TEMP "ade_rclone.zip"; $exDir = Join-Path $env:TEMP "ade_rclone_ex"',
		'  Invoke-WebRequest -Uri "https://downloads.rclone.org/rclone-current-windows-$arch.zip" -OutFile $zipFile -UseBasicParsing',
		'  Expand-Archive -Path $zipFile -DestinationPath $exDir -Force',
		'  New-Item -ItemType Directory -Path $localBinDir -Force | Out-Null',
		'  Copy-Item (Get-ChildItem -Path $exDir -Filter "rclone.exe" -Recurse | Select-Object -First 1).FullName (Join-Path $localBinDir "rclone.exe") -Force',
		'  Remove-Item $zipFile, $exDir -Recurse -Force -ErrorAction SilentlyContinue',
		'  $env:PATH = "$localBinDir;$env:PATH"',
		'}',
		'',
		'if (-not ((rclone listremotes 2>$null) | Where-Object { $_ -eq "${RcloneRemote}:" })) {',
		'  rclone config create $RcloneRemote drive',
		'}',
		'$RemoteDir = "${RcloneRemote}:${TargetSubpath}"',
		'',
		`$IsGzip = $${encoded.isGzip ? 'true' : 'false'}`,
		'$B64 = @"',
		b64Chunks,
		'"@',
		'$rawBytes = [Convert]::FromBase64String(($B64 -replace "\\s+", ""))',
		'if ($IsGzip) {',
		'  $ms = New-Object System.IO.MemoryStream(, $rawBytes); $gs = New-Object System.IO.Compression.GzipStream($ms, [IO.Compression.CompressionMode]::Decompress)',
		'  $sr = New-Object System.IO.StreamReader($gs, [Text.Encoding]::UTF8); $JsonText = $sr.ReadToEnd(); $sr.Close()',
		'} else { $JsonText = [Text.Encoding]::UTF8.GetString($rawBytes) }',
		'$Items = ConvertFrom-Json $JsonText; $Total = $Items.Count',
		'',
		'$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0); $listener.Start()',
		'$Port = $listener.LocalEndpoint.Port; $listener.Stop()',
		'$RcUser = "ade"; $RcPass = [Guid]::NewGuid().ToString("N"); $BaseUrl = "http://127.0.0.1:$Port"',
		'$Headers = @{ Authorization = "Basic " + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("${RcUser}:${RcPass}")); "Content-Type" = "application/json" }',
		'function Invoke-Rc($Ep, $Body = @{}) { Invoke-RestMethod -Uri "$BaseUrl/$Ep" -Method Post -Headers $Headers -Body ($Body | ConvertTo-Json -Depth 5 -Compress) }',
		'',
		'Write-Host "Starting rclone ($Total files -> $RemoteDir | workers=$Parallel | tps=$TpsLimit)..."',
		'$RcdArgs = @("rcd", "--rc-addr", "127.0.0.1:$Port", "--rc-user", $RcUser, "--rc-pass", $RcPass, "--fast-list", "--drive-list-chunk", "1000", "--drive-pacer-min-sleep", "120ms", "--drive-pacer-burst", "15", "--timeout", "45s", "--contimeout", "15s", "--expect-continue-timeout", "5s", "--tpslimit", $TpsLimit, "--tpslimit-burst", $TpsLimit, "--drive-chunk-size", $ChunkSize, "--transfers", "$Parallel", "--retries", "4", "--low-level-retries", "6")',
		'$Proc = Start-Process -FilePath "rclone" -ArgumentList $RcdArgs -NoNewWindow -PassThru',
		'',
		'try {',
		'  for ($i = 0; $i -lt 40; $i++) { try { Invoke-Rc "rc/noop" @{} | Out-Null; break } catch { Start-Sleep -Milliseconds 150 } }',
		'  try { Invoke-Rc "operations/mkdir" @{ fs = $RemoteDir; remote = "" } | Out-Null } catch {}',
		'',
		'  $Existing = @{}; $ExistingDirs = @{}',
		'  Write-Host "Indexing existing files on remote (fast-list)..."',
		'  $lsfOk = $false; $lsfLines = $null',
		'  $prevEap = $ErrorActionPreference; $ErrorActionPreference = "Continue"',
		'  $lsfLines = & rclone lsf $RemoteDir -R --fast-list --drive-list-chunk 1000 --tpslimit 20 --tpslimit-burst 20 --timeout 45s --contimeout 15s --csv --format sp 2>$null',
		'  $lsfOk = ($LASTEXITCODE -eq 0)',
		'  $ErrorActionPreference = $prevEap',
		'  if ($lsfOk -and $lsfLines) {',
		'    foreach ($crow in ($lsfLines | ConvertFrom-Csv -Header @("Size", "Path"))) {',
		'      $rp = [string]$crow.Path; if (-not $rp) { continue }',
		'      if ($rp.EndsWith("/")) { $ExistingDirs[$rp.TrimEnd("/")] = $true }',
		'      else { $sz = 0L; [void][long]::TryParse([string]$crow.Size, [ref]$sz); $Existing[$rp] = $sz; $pd = [IO.Path]::GetDirectoryName($rp); if ($pd) { $ExistingDirs[$pd.Replace("\\", "/")] = $true } }',
		'    }',
		'  } elseif (-not $lsfOk) {',
		'    try { $lst = Invoke-Rc "operations/list" @{ fs = $RemoteDir; remote = ""; opt = @{ recurse = $true; noModTime = $true; noMimeType = $true } }',
		'      if ($lst.list) { foreach ($e in $lst.list) { $p = if ($e.Path) { $e.Path } else { $e.Name }; if (-not $p) { continue }; if ($e.IsDir) { $ExistingDirs[$p.TrimEnd("/")] = $true } else { $Existing[$p] = [long]$e.Size; $pd = [IO.Path]::GetDirectoryName($p); if ($pd) { $ExistingDirs[$pd.Replace("\\", "/")] = $true } } } }',
		'    } catch {}',
		'  }',
		'  Write-Host "Indexed $($Existing.Count) existing files on remote."',
		'',
		'  $Pending = New-Object System.Collections.Generic.List[object]; $Skipped = 0; $TotalBytes = 0L',
		'  foreach ($row in $Items) {',
		'    $rel = [string]$row[1]; $exp = [long]$row[2]',
		'    if ($Existing.ContainsKey($rel) -and $Existing[$rel] -gt 0 -and ($exp -le 0 -or $Existing[$rel] -ge [long]($exp * 0.99))) { $Skipped++; $TotalBytes += $Existing[$rel] }',
		'    else { $Pending.Add($row) }',
		'  }',
		'  if ($Skipped -gt 0) { Write-Host "Skipped $Skipped already-uploaded files." }',
		'',
		'  $Ok = 0; $Failed = 0; $Done = $Skipped; $RunBytes = 0L; $StartTime = [DateTimeOffset]::UtcNow',
		'  $FailedUrls = New-Object System.Collections.Generic.List[string]; $CurrentBatch = $Pending',
		'  for ($rpass = 1; $rpass -le 5; $rpass++) {',
		'    if ($CurrentBatch.Count -eq 0) { break }',
		'    if ($rpass -gt 1) { $ws = [Math]::Min(60, 12 * $rpass); Write-Host "[Pass $rpass] Cooling ${ws}s before retrying $($CurrentBatch.Count) files..."; Start-Sleep -Seconds $ws }',
		'    $PassW = if ($rpass -eq 1) { $Parallel } else { [Math]::Max(1, [int]($Parallel / 2)) }',
		'    $NextRetry = New-Object System.Collections.Generic.List[object]; $Active = New-Object System.Collections.Generic.List[object]; $Idx = 0',
		'    while ($Idx -lt $CurrentBatch.Count -or $Active.Count -gt 0) {',
		'      while ($Idx -lt $CurrentBatch.Count -and $Active.Count -lt $PassW) {',
		'        $row = $CurrentBatch[$Idx]; $Idx++',
		'        $rd = [IO.Path]::GetDirectoryName([string]$row[1]); if ($rd) { $rd = $rd.Replace("\\", "/"); if (-not $ExistingDirs.ContainsKey($rd)) { try { Invoke-Rc "operations/mkdir" @{ fs = $RemoteDir; remote = $rd } | Out-Null } catch {}; $ExistingDirs[$rd] = $true } }',
		'        $job = Invoke-Rc "operations/copyurl" @{ fs = $RemoteDir; remote = [string]$row[1]; url = [string]$row[0]; autoFilename = $false; _async = $true }',
		'        $Active.Add([pscustomobject]@{ jobid = $job.jobid; row = $row; url = [string]$row[0]; rel = [string]$row[1]; retries = 0 })',
		'      }',
		'      Start-Sleep -Milliseconds 300',
		'      for ($j = $Active.Count - 1; $j -ge 0; $j--) {',
		'        $t = $Active[$j]; $st = Invoke-Rc "job/status" @{ jobid = $t.jobid }',
		'        if ($st.finished) {',
		'          $Active.RemoveAt($j)',
		'          if ($st.success) {',
		'            $Ok++; $Done++; $expB = [long]$t.row[2]; $RunBytes += $expB; $TotalBytes += $expB',
		'            $mbps = ($RunBytes / 1048576.0) / [Math]::Max(0.1, ([DateTimeOffset]::UtcNow - $StartTime).TotalSeconds)',
		'            Write-Host ("[$Done/$Total] OK: $($t.rel) ({0:F2} GB | {1:F1} MB/s)" -f ($TotalBytes / 1073741824.0), $mbps)',
		'          } else {',
		'            $low = ([string]$st.error).ToLowerInvariant()',
		'            $isRate = ($low.Contains("429") -or $low.Contains("ratelimit") -or $low.Contains("rate limit") -or $low.Contains("quota") -or $low.Contains("too many") -or $low.Contains("slow down"))',
		'            if ($isRate) { if ($rpass -lt 5) { $NextRetry.Add($t.row) } else { $Failed++; $Done++; $FailedUrls.Add($t.url) } }',
		'            elseif ($low.Contains("404") -or $low.Contains("401") -or $low.Contains("403")) { $Failed++; $Done++; $FailedUrls.Add($t.url); Write-Warning "[$Done/$Total] FAILED: $($t.rel) -> $($st.error)" }',
		'            elseif ($t.retries -lt 1) { $t.retries++; $job = Invoke-Rc "operations/copyurl" @{ fs = $RemoteDir; remote = $t.rel; url = $t.url; autoFilename = $false; _async = $true }; $t.jobid = $job.jobid; $Active.Add($t) }',
		'            elseif ($rpass -lt 5) { $NextRetry.Add($t.row) }',
		'            else { $Failed++; $Done++; $FailedUrls.Add($t.url); Write-Warning "[$Done/$Total] FAILED: $($t.rel) -> $($st.error)" }',
		'          }',
		'        }',
		'      }',
		'    }',
		'    $CurrentBatch = $NextRetry',
		'  }',
		'  if ($FailedUrls.Count -gt 0) { $FailedUrls | Out-File -FilePath "archive_rclone_failed.txt" -Encoding UTF8 }',
		'  Write-Host "Finished! Uploaded: $Ok | Skipped: $Skipped | Failed: $Failed"',
		'} finally {',
		'  try { Invoke-Rc "core/quit" @{} | Out-Null } catch {}',
		'  if ($Proc -and -not $Proc.HasExited) { Stop-Process -Id $Proc.Id -Force -ErrorAction SilentlyContinue }',
		'}',
		''
	].join('\r\n');
}

function downloadTextArtifact(content, filename, mimeType = 'text/plain') {
	const data = new Blob([content], { type: mimeType });
	const blobUrl = window.URL.createObjectURL(data);
	const a = document.createElement('a');
	a.href = blobUrl;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	setTimeout(() => window.URL.revokeObjectURL(blobUrl), 1500);
}

if (typeof module !== 'undefined' && module.exports) {
	module.exports = {
		sanitizeCloudFilename,
		sanitizeCloudFolder,
		interleaveRowsBySize,
		buildCompactItemsPayload,
		buildColabNotebook,
		buildRcloneScript,
		buildRclonePowerShellScript,
		downloadTextArtifact
	};
}
