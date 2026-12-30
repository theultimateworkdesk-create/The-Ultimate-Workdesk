# The Ultimate Workdesk

A free, local-first Chrome extension for organizing everyday work. It uses a white-and-sky-blue interface and stores workspace records in the current browser profile.

The repository includes a separate installable PWA and the full-featured Chrome extension source.

## Features

- Dashboard with task progress, upcoming tasks, saved-record counts, and tracked time
- Task creation, editing, completion, deletion, priorities, due dates, and filters
- Daily planning with editable dates and times
- Client records with email, notes, and follow-up dates
- Manually saved and editable leads
- Job Radar for manually saved opportunities, sources, and links
- Editable, locally saved proposal drafts
- Start, pause, and stop time tracking with saved session history
- Editable invoices populated with tracked hours and print-ready PDF output
- User-triggered page capture for supported browser tabs
- Optional floating reference panel

## PWA

The PWA is available in [`pwa/`](./pwa/) and is included in the GitHub Pages deployment.

It stores data in IndexedDB and can be installed through Chrome's native install option. PWA and extension workspaces do not sync automatically; use Export and Import to transfer a reviewable JSON backup.

## Chrome extension

The extension source at the repository root uses Manifest V3. It stores workspace records in `chrome.storage.local` and has no account, backend, paid API, or cloud sync.

1. Use the latest 1.1.0 package linked from the official hub.
2. Extract the ZIP.
3. Open `chrome://extensions`.
4. Enable Developer mode.
5. Choose Load unpacked.
6. Select the extracted folder containing `manifest.json`.

Chrome for Android does not directly support installing Chrome extensions.

## GitHub Pages

The official hub is deployed from the repository root through the manual GitHub Actions Pages workflow. Start the workflow from `main`; the workflow checks out and deploys `main` only. The PWA remains available at `/pwa/`.
