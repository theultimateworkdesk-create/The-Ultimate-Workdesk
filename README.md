# The Ultimate Workdesk

A free, local-first Chrome extension for organizing everyday work. The extension uses a white-and-sky-blue interface and stores workspace records in the current browser profile.

The published Chrome Extension release remains **v1.0.0**. The repository also contains the next development build and a separate installable PWA.

## Features

- Dashboard with task progress, upcoming tasks, saved-record counts, and tracked time
- Task creation, editing, completion, deletion, priorities, due dates, and filters
- Daily planning with editable dates and times
- Client records with email, notes, and follow-up dates
- Manually saved and editable leads
- Editable, locally saved proposal drafts with copy support; drafts are generated from the details you enter, not by AI
- Start, pause, and stop time tracking with locally saved session history
- Editable invoice details populated with completed tracked hours, an explicit approval step, and a print layout that Chrome can save as PDF
- User-triggered page capture for supported `http` and `https` tabs; captured details are shown for review and editing before saving
- An optional floating reference panel that appears on a supported page only after you explicitly enable it for that page
- Serialized local-storage writes with rollback on save failure and no writes when initial workspace loading fails

## Separate PWA

The PWA in [`pwa/`](./pwa/) provides the Dashboard, Task Manager, Daily Planner, Client CRM, Lead Tracker, Proposal Builder, Time Tracker, and Invoice Generator in a responsive full-page interface. It stores data in this browser's IndexedDB and can be installed with Chrome's native **Install** option. Its app shell is cached for offline launch after the first successful visit. Page Capture and the Floating Reference Panel remain Extension-only.

The Extension and PWA do not sync automatically. In either app, use **Export workspace** to download a versioned JSON file; in the other app, choose **Import workspace**, review the preview, and confirm replacement. Import validation runs before any data is written. The Extension preserves its saved page captures and other Extension-only data during import; these and Floating Reference Panel notes are not included in exports. A failed save leaves the destination data unchanged.

To try the PWA locally, serve the repository root over localhost (for example, `python3 -m http.server 8000`) and open `http://localhost:8000/pwa/`.

### GitHub Pages deployment

The manual workflow at [`.github/workflows/deploy-pages.yml`](./.github/workflows/deploy-pages.yml) prepares a PWA-only Pages artifact. It is deliberately limited to **workflow_dispatch**: adding the configuration does not deploy anything. To publish after approval, set the repository's **Settings → Pages → Build and deployment → Source** to **GitHub Actions**, then manually run **Deploy Workdesk PWA to GitHub Pages** from the Actions tab. The PWA will be available under the repository's `/pwa/` path. GitHub Pages is free for public repositories; no paid API, hosting, or application dependency is used.

## Page access and limitations

The extension has no backend, account, paid API, subscription, cloud sync, or mandatory external service. It requests `activeTab` and `scripting` permissions only to capture a page or show the reference panel after you invoke those actions. Browser-internal pages and some restricted sites do not permit script access, so page capture and the panel are not universally available.

Page capture reads the active page's title, URL, selected text, and a bounded amount of visible page text. You can edit that information and must explicitly save it. The floating panel is injected only after you click its control and can be closed on the page. Its notes are stored locally under a separate extension storage key.

The invoice workflow creates a print-ready document rather than a PDF file directly. Open the print view, choose **Print / Save as PDF**, and select Chrome's PDF destination. Review client details, hours, and rate before approving the invoice.

## Install in desktop Chrome

The GitHub release is a ZIP package; downloading it does not install the extension. Chrome blocks direct installation of self-hosted extensions on ordinary Windows and macOS installations. A Windows installer cannot legitimately remove this restriction. Chrome supports direct installation of self-hosted, packed extensions on Linux, but this release does not include a `.crx` package.

For the current GitHub ZIP, install manually:

1. [Download TUW-v1.0.0.zip](https://github.com/theultimateworkdesk-create/The-Ultimate-Workdesk/releases/download/v1.0.0/TUW-v1.0.0.zip).
2. Extract the ZIP to a folder and keep that folder in place.
3. Open `chrome://extensions` in desktop Chrome.
4. Turn on **Developer mode**.
5. Select **Load unpacked** and choose the extracted folder containing `manifest.json`.

These steps are required for this ZIP distribution. See [Chrome's extension distribution documentation](https://developer.chrome.com/docs/extensions/how-to/distribute/) for platform-specific restrictions.

Chrome for Android does not directly support installing Chrome extensions. This package is intended for desktop Chrome.

## Data
Extension workspace records are stored in `chrome.storage.local`; PWA records are stored in IndexedDB. Both are local to the browser profile and device, with no cloud backup or automatic multi-device access. Removing the Extension or clearing browser storage may remove its records. The Extension preserves supported workspace records and unrelated saved workspace fields when upgrading.
