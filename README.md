<div align="center">

# ☁️ LinkVault Cloud Archiver `v2.0.0`

### High-Speed Browser Extension to Scan 60,000+ Archive.org & Bulk TXT Links — Save Locally or Mirror Straight to Google Drive

<br/>

[![GitHub stars](https://img.shields.io/github/stars/AllLiveSupport/LinkVault-Cloud-Archiver?style=for-the-badge&logo=github&color=orange)](https://github.com/AllLiveSupport/LinkVault-Cloud-Archiver/stargazers)
[![License](https://img.shields.io/badge/License-MIT-green?style=for-the-badge&logo=opensourceinitiative&logoColor=white)](LICENSE)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-3b82f6?style=for-the-badge&logo=googlechrome&logoColor=white)](manifest.json)
[![Firefox Compatible](https://img.shields.io/badge/Firefox-140+-FF7139?style=for-the-badge&logo=firefox-browser&logoColor=white)](manifest.json)

<br/>

<img src="https://img.shields.io/badge/Chrome-Supported-success?style=flat-square&logo=googlechrome&logoColor=white"/>
<img src="https://img.shields.io/badge/Firefox-Supported-success?style=flat-square&logo=firefoxbrowser&logoColor=white"/>
<img src="https://img.shields.io/badge/Edge-Supported-success?style=flat-square&logo=microsoftedge&logoColor=white"/>
<img src="https://img.shields.io/badge/Brave-Supported-success?style=flat-square&logo=brave&logoColor=white"/>
<img src="https://img.shields.io/badge/Google_Colab-Notebook-F9AB00?style=flat-square&logo=googlecolab&logoColor=white"/>
<img src="https://img.shields.io/badge/rclone-Linux%20%7C%20macOS%20%7C%20Win-3b82f6?style=flat-square"/>

---

**⚡ Persistent Background Scans • 📄 Batch TXT & Folder Importer (Any Site) • 📓 Google Colab `.ipynb` • 🚀 `rclone` `.sh` / `.ps1` • ☁️ Direct OAuth Drive Stream**

</div>

---

## 📖 Overview

**LinkVault Cloud Archiver** is a Manifest V3 browser extension built for archiving huge collections from **Archive.org** *and* arbitrary **external websites** (via single/batch `.txt` URL lists or entire folders of `.txt` files) without freezing your browser or filling your local hard drive.

```mermaid
flowchart LR
    A["Archive.org Collections / @Users / Search"] --> C["LinkVault Background Engine (IndexedDB + 150ms Batching)"]
    B["Any Website: .txt / .lst / .csv or Whole Folder"] --> C
    C --> D["Virtual Scrolling UI (60,000+ links, 0 lag)"]
    D --> E["Local Browser Download (Subfolders & Collision Safe)"]
    D --> F["Google Colab (.ipynb) — Cloud-to-Cloud"]
    D --> G["rclone Daemon (.sh / .ps1) — Fast-List Sync"]
    D --> H["Direct Drive Browser Stream (OAuth2 Resumable)"]
```

---

## 🌟 What Makes v2.0 Different?

### 1. 📄 Universal TXT & Batch Folder Importer (Works on Any Site)
Click **`📄 TXT`** in the header (or **`📄 Import TXT`** when off-site) to open the Full-Tab batch importer:
- **Multi-File, Drag & Drop, or Whole Folder (`webkitdirectory`):** Drop dozens of `.txt` files or select one parent folder at once.
- **Automatic Per-TXT Subfolder Tree:** Each `.txt` file gets its own subfolder under your chosen target collection:
  `LinkVault/{Target_Collection}/{TXT_Filename}/{File}`
- **Any Format & Extensionless URLs:** Supports `.pdf`, `.epub`, `.mp4`, `.mp3`, `.flac`, `.zip`, `.rar`, `.7z`, `.iso`, `.jpg`, `.png`, and extensionless links (`/download?id=...`).
- **Smart Web-Page Filter & Collision Protection:** Skips `.php`/`.html` wrapper links when enabled and disambiguates duplicate filenames inside the same folder (`file (2).pdf`, `file (3).pdf`) so nothing is overwritten.
- **Tab Formats:** Supports plain 1-URL-per-line files or `URL<TAB>CustomFilename`, ignoring `#` / `//` comments.

### 2. ☁️ 3 Google Drive Backup Modes (Zero Local Disk Required)

| Method | Best For | Key Capabilities |
| :--- | :--- | :--- |
| **📓 Google Colab (`.ipynb`)** | Free cloud-to-cloud transfers straight to Drive | Self-contained compressed payload, `/tmp` staging + 2MB FUSE writes, `HTTP 206` Range resume, `_ade_last.txt` checkpoint resume, 5-pass `429 Retry-After` backoff, HTML error-page guard, and dynamic `Content-Disposition`/`Content-Type` extension resolution |
| **⚡ `rclone` (`.sh` & `.ps1`)** | Linux / macOS / VPS / Windows PowerShell automation | Auto-installs `rclone` if missing, uses `--fast-list` (`rclone lsf`) to skip already-uploaded files in seconds, and streams via `rclone rcd` (`operations/copyurl`) with multi-pass retries and per-link subfolders |
| **☁️ Direct Drive Browser Stream** | Sites needing your browser cookies / direct upload | Streams directly from browser memory to Google Drive using OAuth2 (`chrome.identity`) resumable uploads (`4 / 8 / 16 MB` chunks) with optional runtime host permissions |

### 3. 🧠 Zero-Freeze Archive.org & Multi-Tab Scanner
- **URL-Normalized Persistent Scans:** Scrolling pagination (`?page=2`, `?page=12`) or switching browser tabs never resets or cancels active scans; switch between concurrent scans anytime via **`Scans (N)`**.
- **Built for 30,000 – 65,000+ Links:** `IndexedDB` chunked persistence, Service Worker keepalive watchdog (`chrome.alarms`), O(1) extension/category tallies, `150ms` batched IPC updates, and DOM Virtual Scrolling.
- **Full Archive.org Facet Support:** Works across collections, `@user` profiles (uploads & `?tab=favorites`), complex Solr search filters (`and[]`, exclusions, date ranges), and single items, with Shadow DOM `@user` detection and Full-Tab mode (`⛶`).

### 4. ⬇️ Resilient Local Downloader & Queue Tools
- Configurable parallel downloads, **`Downloads/LinkVault/{Collection}/{ItemFolder}/{File}`** hierarchy (`Per Link Folder`, `Series Only`, or `Flat`), Pause All / Resume All / Cancel All, Retry Failed, and **Export TXT** / **Export Errors (TXT)**.

---

## 🛠️ Installation

### Chrome / Brave / Edge / Opera
1. Clone or download this repository:
   ```bash
   git clone https://github.com/AllLiveSupport/LinkVault-Cloud-Archiver.git
   ```
2. Open **`chrome://extensions`** (or `edge://extensions`, `brave://extensions`).
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the cloned `LinkVault-Cloud-Archiver` folder.

### Firefox (`140+`)
1. Open **`about:debugging#/runtime/this-firefox`**.
2. Click **Load Temporary Add-on...** and select [`manifest.json`](manifest.json).

---

## 🚀 Quick Start

- **From Archive.org:** Open any collection, search query, `@user` profile, or item page and click the **LinkVault** icon. Pick a category/format (or search & select files), then choose **Download**, **Export TXT**, or **☁️ Drive ▾**.
- **From External Sites / Batch `.txt` Lists:** Click **`📄 TXT`** in the top bar (works on any tab), drop your `.txt` files or select an entire folder of `.txt` lists, review the preview count, click **Load Links →**, and transfer via **Download** or **☁️ Drive ▾**.

---

## ⚠️ Disclaimer

> [!CAUTION]
> **Legal Notice:** Provided for personal archiving, research, and educational use only. Respect copyright laws and comply with the Terms of Service of Archive.org and any source websites.

---

## 📜 License

Open-source under the **MIT License** — see [LICENSE](LICENSE).

<div align="center">

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/alllivesupport)
[![GitHub](https://img.shields.io/badge/GitHub-@AllLiveSupport-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/AllLiveSupport/LinkVault-Cloud-Archiver)

</div>
