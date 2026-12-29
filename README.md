# SyncShot

[Website](https://syncshot-app.web.app) · [Release readiness and verification](docs/RELEASE_READINESS.md)

SyncShot connects screenshot and clipboard workflows across macOS and Android using Google sign-in. Planned lifetime access is ₹999 in India or $9 internationally. Checkout is currently a Razorpay demo: no payment or paid license is created. If you’re still signed into an older account, connect Google in app settings before signing out to keep your library.

<img width="3600" height="2025" alt="stage-1768238789948" src="https://github.com/user-attachments/assets/3051266a-5179-440f-a747-7980abd7bac3" />

[![Discord](https://img.shields.io/badge/Discord-%235865F2.svg?style=for-the-badge&logo=discord&logoColor=white)](https://discord.gg/zThjstVs) 
[![X (Twitter)](https://img.shields.io/badge/X-%231DA1F2.svg?style=for-the-badge&logo=X&logoColor=white)](https://x.com/code_kartik)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-%23FFDD00.svg?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black)](https://www.buymeacoffee.com/code_kartik)

> An open-source alternative to CleanShot X for macOS. Capture, edit, and enhance your screenshots with professional quality.

SyncShot is a fast, lightweight screenshot tool built with Tauri + React. It provides a powerful yet simple workflow for capturing screenshots, editing them with backgrounds/effects/annotations, and exporting quickly.

## Table of contents

- [SyncShot](#syncshot)
  - [Table of contents](#table-of-contents)
  - [Background](#background)
  - [Features](#features)
    - [Capture Modes](#capture-modes)
    - [Image Editing](#image-editing)
    - [Annotation Tools](#annotation-tools)
    - [OCR (Optical Character Recognition)](#ocr-optical-character-recognition)
    - [Workflow](#workflow)
  - [Install](#install)
    - [Download a release (recommended)](#download-a-release-recommended)
    - [Build from source](#build-from-source)
      - [Requirements](#requirements)
      - [Required permissions](#required-permissions)
  - [Usage](#usage)
    - [Quick Start](#quick-start)
    - [Auto-apply workflow](#auto-apply-workflow)
    - [Keyboard Shortcuts](#keyboard-shortcuts)
      - [Capture Shortcuts](#capture-shortcuts)
      - [Editor Shortcuts](#editor-shortcuts)
  - [Development](#development)
    - [Desktop app (Tauri)](#desktop-app-tauri)
    - [Landing site (Next.js)](#landing-site-nextjs)
  - [Contributing](#contributing)
  - [License](#license)
  - [Star history](#star-history)

## Background

Clean screenshot workflows usually need three things: capture fast, polish fast (background/shadow/roundness), and annotate fast (arrows, labels). SyncShot combines native Mac capture and editing with an account-based Firebase cloud library shared with Android. Captures and copied text can upload automatically; review sync preferences before handling sensitive content.

## Features

### Capture Modes

- **Region capture**: Select any area of your screen (`⌘⇧2`, enabled by default)
- **Fullscreen capture**: Capture your entire screen (`⌘⇧F`, enable in Preferences)
- **Window capture**: Capture a specific window (`⌘⇧D`, enable in Preferences)

### Image Editing

- **Background library**: Curated wallpapers, Mac assets, and mesh patterns
- **Custom backgrounds**: Solid colors and transparent checkerboard
- **Effects**: Blur + noise controls
- **Shadow + roundness**: Tune depth and corner radius
- **Export**: Save at high quality for docs, decks, and social

### Annotation Tools

- **Shapes**: Circle, rectangle, line, arrow
- **Text**: Add text with adjustable size
- **Numbered labels**: Auto-incrementing badges for step-by-step callouts
- **Editability**: Select, move, and delete annotations
- **Styling**: Colors, opacity, borders, alignment

### OCR (Optical Character Recognition)

- **Text extraction**: Extract text from screenshots using OCR
- **Full image processing**: Recognizes text from the entire edited image including annotations
- **Copy to clipboard**: Easily copy extracted text for use elsewhere
- **Automatic preprocessing**: Image enhancement (grayscale, contrast, brightness) for better accuracy
- **Auto-rotation**: Automatically detects and corrects rotated text
- **Offline support**: OCR works fully offline with bundled Tesseract.js and language data

### Workflow

- **Global shortcuts**: Capture from anywhere, even when hidden
- **Auto-apply**: Apply default background and save without opening the editor
- **Clipboard**: Copy to clipboard after capture/export
- **Preferences**: Save directory, defaults, and shortcut settings persist
- **Menu bar**: Accessible from the menu bar
- **Native performance**: Rust + Tauri

## Install

### Download a release (recommended)

1. Go to [SyncShot downloads](https://syncshot-app.web.app/#download)
2. Download `SyncShot-macOS-<version>-Apple-Silicon.zip` (M-series Macs; Intel builds are not published)
3. Unzip it and move SyncShot.app to Applications
4. First launch: right-click SyncShot.app → **Open**, or run:

```bash
xattr -d com.apple.quarantine /Applications/SyncShot.app
```

5. Grant Screen Recording permission when prompted

> Note: SyncShot is ad-hoc signed. macOS Gatekeeper may warn for apps that aren’t notarized. You can inspect the source and build it yourself.

### Android updates

For **fresh installs and updates from 2.0.30 or newer**, download [SyncShot for Android](https://syncshot-app.web.app/download/android-v3). This release uses the signing key introduced in 2.0.30. Users on older signing keys should protect any unsynced files before switching. Android cannot install this download over an earlier signing identity. Versions 2.0.23–2.0.29 use the [v2 download](https://syncshot-app.web.app/download/android-v2). Versions through 2.0.22 use the [legacy download](https://syncshot-app.web.app/download/android).

SyncShot checks at launch, while open, and periodically in the background. On 2.0.26 and later, a Firebase push also triggers a check when a release goes live on the current feed. Allow notifications to see update alerts while the app is closed. Tap **Install** in SyncShot to download and verify the update, then follow Android’s prompts. You can also check from **Profile**.

### Native Apple Silicon release checks

On the Apple Silicon release Mac, staging either installer runs `scripts/check-apple-silicon.sh` before Storage access. It checks the host and toolchains, installs locked dependencies, builds the desktop UI and runs the JavaScript and native Rust suites. A failure stops staging. The publisher does not wait for GitHub. Use native ARM64 Node and Rust on the Mac.

Push the staged Firebase redirects and Android update manifests to `main`. These changes and published GitHub releases (including previews) automatically start the **Native Apple Silicon** workflow. Android releases staged outside macOS rely on this hosted check. The workflow is also available from the Actions tab.

If GitHub reports a hosted runner acquisition failure before a single step ran, the recovery workflow can retry that job twice on the same revision. It requests macOS 26, then 15, then 26, all ARM64. The same recovery applies to manual **Verify** runs. Tests that fail, user cancellations and jobs that have started are never automatically retried. A final capacity failure stays visible in Actions. The time limit on the test job applies after assignment.

### Publish installers to Firebase

Build the signed release, then stage it in SyncShot's Storage bucket. Each command verifies the artifact, uploads a versioned object, and downloads it again to compare SHA-256. Android also checks the release signing certificate. Use a Google Cloud account with write access to the release bucket.

```sh
python3 scripts/firebase-release.py --android-apk android/app/build/outputs/apk/release/app-release.apk --notes "Release notes"
python3 scripts/firebase-release.py --promote-android
```

Promotion deploys Hosting, verifies the live manifest and APK hash, then announces the release through Firebase Cloud Messaging. If only the announcement fails, retry with `--announce-android`. Use `--validate-announcement` to validate the live release and push request without sending an alert. The publisher also needs FCM send permission on the SyncShot project. The commands default to the current signing key. The v3 download supports fresh installs and in-place updates from 2.0.30 onward. Keep existing installations and unsynced files intact. Use `--android-channel v2` or `--android-channel legacy` only with the corresponding older signing key. Each certificate has its own download, manifest and notification topic.

For a Mac-only release, stage the installer and deploy Hosting.

```sh
python3 scripts/firebase-release.py --mac-app src-tauri/target/release/bundle/macos/SyncShot.app
(cd syncshot-landing && firebase deploy --only hosting:landing --project syncshot-v2)
```

Deploying the landing site promotes the staged redirects and Android update manifests together. The permanent installer links are [Android](https://syncshot-app.web.app/download/android-v3) and [Mac](https://syncshot-app.web.app/download/mac).

### Build from source

```bash
git clone https://github.com/aakashnarukula-dev/syncshot.git
cd syncshot

pnpm install

pnpm tauri build
```

The installer will be located in `src-tauri/target/release/bundle/`

#### Requirements

- **Node.js**: 18+
- **pnpm**
- **Rust**: latest stable

#### Required permissions

On first launch, macOS will request **Screen Recording** permission:

1. Go to **System Settings → Privacy & Security → Screen Recording**
2. Enable **SyncShot**
3. Restart the application if needed

This permission is required for the app to capture screenshots of your screen.

## Usage

### Quick Start

1. Launch SyncShot from Applications (or use the menu bar icon)
2. Capture:
   - Default: `⌘⇧2` (region)
   - Optional (enable in Preferences): `⌘⇧F` (fullscreen), `⌘⇧D` (window)
3. Edit (background/effects/shadow/roundness)
4. Annotate (shapes, arrows, text, numbered labels)
5. Extract text: Use the "Extract Text" button to run OCR on your screenshot
6. Export: `⌘S` to save, `⇧⌘C` to copy to clipboard

### Preview navigation

Use the toolbar controls to zoom, fit the image to the window, or view it at actual size (1:1). Zoom-out stops at fitted size, and panning stays within image edges. Actual size is available when it is at least as large as the fitted image. Pinch or hold `⌘`/`Ctrl` while scrolling to zoom around the pointer. Scroll to pan; use the hand tool, hold `Space` and drag, or drag with the middle mouse button to move the image. View changes do not alter the saved image or annotation coordinates.

### Auto-apply workflow

For faster workflows, enable **Auto-apply background** on the main screen:

1. Toggle on "Auto-apply background" on the main page
2. Set your preferred default background in Preferences
3. Capture a screenshot - it will automatically apply the background and save instantly
4. No editor needed - perfect for quick captures with consistent styling

### Keyboard Shortcuts

Capture shortcuts are customizable in Preferences.

#### Capture Shortcuts

| Action | Default Shortcut |
| --- | --- |
| Capture Region | `⌘⇧2` |
| Capture Fullscreen | `⌘⇧F` (disabled by default) |
| Capture Window | `⌘⇧D` (disabled by default) |
| Cancel Selection | `Esc` |

#### Editor Shortcuts

| Action | Shortcut |
| --- | --- |
| Save Image | `⌘S` |
| Copy to Clipboard | `⇧⌘C` |
| Undo | `⌘Z` |
| Redo | `⇧⌘Z` |
| Delete Annotation | `Delete` or `Backspace` |
| Zoom In / Out | `⌘+` / `⌘−` |
| Fit Image to Window | `⌘0` |
| Actual Image Size | `⌘1` |
| Pan Image | Hold `Space` and drag |
| Close Editor | `Esc` |

## Development

This repo contains:

- The **desktop app** (Tauri + Vite) at the repo root
- The **landing site** (Next.js) in `syncshot-landing/`

### Desktop app (Tauri)

```bash
pnpm tauri dev
```

Other useful commands:

```bash
pnpm lint:ci
pnpm test:rust
pnpm tauri build
```

### Landing site (Next.js)

```bash
cd syncshot-landing
pnpm install
pnpm dev
```

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting a pull request.

## License

This project is licensed under the BSD 3-Clause License - see the [LICENSE](LICENSE) file for details.

## Star history

<a href="https://www.star-history.com/#aakashnarukula-dev/syncshot&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=aakashnarukula-dev/syncshot&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=aakashnarukula-dev/syncshot&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=aakashnarukula-dev/syncshot&type=date&legend=top-left" />
 </picture>
</a>
