# VidCatch

A Manifest V3 browser extension (Chrome, Edge, Brave) that detects videos on a web page and lets you save them.

## Features
- Detects direct video files (MP4, WebM and others)
- Downloads HLS (`.m3u8`) streams with quality selection, including standard AES-128
- Records the player when no direct URL is available
- Toolbar popup and floating download button

## Installation
1. Download or clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`.

## Usage
Play a video, then click the floating **Download video** button or the extension icon.

## Project structure
| File | Purpose |
|---|---|
| `manifest.json` | Extension settings and permissions |
| `background.js` | Detects media requests and starts downloads |
| `content.js` | Finds videos on the page, shows the button, records |
| `popup.html`, `popup.js` | List of detected videos |
| `hls.html`, `hls.js` | HLS stream downloader |
| `icons/` | Extension icons |

## Limitations
DRM-protected video, YouTube and DASH streams are not supported. Very large streams may run out of browser memory.

## Responsible use
For educational and personal use. Download only videos you own or have permission to save.
