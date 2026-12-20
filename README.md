# Saskatchewan Telecom Regional GIS Map

A real-time geographic telemetry and outage monitoring dashboard for Saskatchewan regional network nodes (Regina, Saskatoon, Prince Albert, Moose Jaw, Swift Current, Yorkton).

Built with **Node.js, Express, SQLite, Leaflet.js, and OpenStreetMap**.

## Features

- **Interactive Saskatchewan GIS Topology:** Centered map powered by Leaflet & OpenStreetMap tiles showing live regional telecom nodes.
- **Dynamic Status Markers:** Color-coded status markers (Green = Operational, Blue = Scheduled Maintenance, Yellow = Degraded, Red = Outage).
- **Scheduled Maintenance Windows:** Real-time start and end time windows for maintenance notices with automatic resolution.
- **Node Telemetry Cards:** Detailed regional response times (RTT), 24-hour SLA availability calculations, and active notices.
- **Demo Outage Toggle:** A button allowing instant simulation of link interruptions (e.g. simulated fiber cut in Saskatoon) to demo live reaction to recruiters.
- **Zero Native Dependencies:** Uses Node's built-in SQLite engine, requiring zero C++ compilers or complex setups.

## Quick Start

1. Open this folder:
   ```bash
   cd saskatchewan-telecom-map
   ```

2. Start the server (runs on port 3001 so it can run side-by-side with your baseline project):
   ```bash
   node server.js
   ```

3. Open [http://localhost:3001](http://localhost:3001) in your browser.

## Vercel demo deployment

Vercel runs this Express app as a serverless function. When `VERCEL=1`, the app uses in-memory SQLite instead of the local database file and disables its background polling timer. This keeps the demo compatible with Vercel's read-only filesystem, but service and incident data is temporary and can reset when function instances restart or change. Use a hosted database for persistent data.

To enable the admin incident form, configure `ADMIN_PASSWORD` as a Vercel environment variable. Without it, the dashboard and demo outage toggle still work, but admin incident publishing is unavailable.
