const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
const port = Number(process.env.PORT) || 3001;
const degradedLatencyMs = 800;
const databasePath = process.env.VERCEL === '1'
  ? ':memory:'
  : path.join(__dirname, 'database.sqlite');

// Initialize SQLite database
let db;
try {
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(databasePath);
  db.pragma = (cmd) => db.exec(`PRAGMA ${cmd};`);
  db.pragma('foreign_keys = ON');
  db.transaction = (fn) => (...args) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn(...args);
      db.exec('COMMIT');
      return res;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
} catch (_) {
  const Database = require('better-sqlite3');
  db = new Database(databasePath);
  db.pragma('foreign_keys = ON');
}

db.exec(`
  CREATE TABLE IF NOT EXISTS services (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    region TEXT NOT NULL,
    url TEXT NOT NULL,
    status TEXT NOT NULL,
    latency_ms INTEGER NOT NULL,
    last_checked TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL
  );

  CREATE TABLE IF NOT EXISTS incidents (
    id INTEGER PRIMARY KEY,
    service_id INTEGER NOT NULL REFERENCES services(id),
    message TEXT NOT NULL,
    severity TEXT NOT NULL,
    created_at TEXT NOT NULL,
    start_time TEXT,
    end_time TEXT
  );

  CREATE TABLE IF NOT EXISTS health_checks (
    id INTEGER PRIMARY KEY,
    service_id INTEGER NOT NULL REFERENCES services(id),
    status TEXT NOT NULL,
    latency_ms INTEGER NOT NULL,
    checked_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_health_checks_service_time
    ON health_checks(service_id, checked_at);
`);

const seed = db.transaction(() => {
  const upsertService = db.prepare(`
    INSERT INTO services
      (id, name, region, url, status, latency_ms, last_checked, lat, lng)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      region = excluded.region,
      url = excluded.url,
      status = excluded.status,
      latency_ms = excluded.latency_ms,
      last_checked = excluded.last_checked,
      lat = excluded.lat,
      lng = excluded.lng
  `);

  const upsertIncident = db.prepare(`
    INSERT INTO incidents
      (id, service_id, message, severity, created_at, start_time, end_time)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      service_id = excluded.service_id,
      message = excluded.message,
      severity = excluded.severity,
      created_at = excluded.created_at,
      start_time = excluded.start_time,
      end_time = excluded.end_time
  `);

  const seededAt = new Date().toISOString();

  // Seed 6 regional hubs across Saskatchewan (offset slightly North so dots never obstruct city text)
  upsertService.run(1, 'Regina Core Data Center', 'Regina', 'simulated://regina-core', 'Operational', 24, seededAt, 50.5650, -104.6189);
  upsertService.run(2, 'Saskatoon Fibre Exchange', 'Saskatoon', 'simulated://saskatoon-fibre', 'Operational', 38, seededAt, 52.2450, -106.6700);
  upsertService.run(3, 'Prince Albert Northern Gateway', 'Prince Albert', 'simulated://prince-albert-gw', 'Degraded', 1240, seededAt, 53.3050, -105.7531);
  upsertService.run(4, 'Moose Jaw Southern Ring', 'Moose Jaw', 'simulated://moose-jaw-ring', 'Operational', 42, seededAt, 50.4850, -105.5344);
  upsertService.run(5, 'Swift Current Western Trunk', 'Swift Current', 'simulated://swift-current-trunk', 'Operational', 65, seededAt, 50.3750, -107.7939);
  upsertService.run(6, 'Yorkton Regional Aggregator', 'Yorkton', 'simulated://yorkton-agg', 'Operational', 54, seededAt, 51.3000, -102.4628);

  upsertIncident.run(
    1,
    3,
    'SIMULATION: Elevated latency on Northern Saskatchewan fixed-wireless links due to high traffic.',
    'minor',
    new Date(Date.now() - 25 * 60 * 1000).toISOString(),
    null,
    null
  );

  upsertIncident.run(
    2,
    1,
    'SIMULATION: Planned hardware maintenance on Regina core routers.',
    'maintenance',
    new Date().toISOString(),
    new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    new Date(Date.now() + 180 * 60 * 1000).toISOString()
  );
});

seed();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const updateServiceCheck = db.prepare(`
  UPDATE services
  SET status = ?, latency_ms = ?, last_checked = ?
  WHERE id = ?
`);

const insertHealthCheck = db.prepare(`
  INSERT INTO health_checks (service_id, status, latency_ms, checked_at)
  VALUES (?, ?, ?, ?)
`);

const getStoredServiceStatus = db.prepare('SELECT status FROM services WHERE id = ?');

const insertIncident = db.prepare(`
  INSERT INTO incidents (service_id, message, severity, created_at, start_time, end_time)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const selectServicesWithMetrics = db.prepare(`
  SELECT services.*,
    COALESCE((
      SELECT ROUND(
        100.0 * SUM(CASE WHEN status = 'Operational' THEN 1 ELSE 0 END) / COUNT(*),
        1
      )
      FROM health_checks
      WHERE service_id = services.id AND checked_at >= ?
    ), 100.0) AS uptime_percent_24h,
    COALESCE((
      SELECT ROUND(AVG(latency_ms))
      FROM health_checks
      WHERE service_id = services.id AND checked_at >= ?
    ), latency_ms) AS avg_latency_ms_24h
  FROM services
  ORDER BY id
`);

function matchesAdminPassword(candidate, expected) {
  const candidateHash = crypto.createHash('sha256').update(candidate).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(candidateHash, expectedHash);
}

function simulateEndpointProbe(service) {
  const normalLatencies = {
    1: 24,
    2: 38,
    3: 135,
    4: 42,
    5: 65,
    6: 54
  };
  const base = normalLatencies[service.id] || 40;
  const jitter = (val, spread) => Math.round(val + (Math.random() * 2 - 1) * spread);

  // Prince Albert (service 3) cycles through degraded/operational states
  if (service.id === 3) {
    const cycle = Math.floor(Date.now() / (90 * 1000)) % 3;
    if (cycle === 0) return { reachable: true, latencyMs: jitter(1150, 180) }; // Degraded
    if (cycle === 1) return { reachable: true, latencyMs: jitter(140, 25) };   // Operational
    return { reachable: true, latencyMs: jitter(820, 100) };                   // Slightly slow
  }

  return { reachable: true, latencyMs: Math.max(12, jitter(base, Math.max(6, Math.round(base * 0.2)))) };
}

function classifyProbe(probe) {
  if (!probe.reachable) return 'Outage';
  return probe.latencyMs > degradedLatencyMs ? 'Degraded' : 'Operational';
}

function incidentForStatus(serviceName, status) {
  if (status === 'Outage') {
    return {
      severity: 'outage',
      message: `SIMULATION: ${serviceName} is unavailable due to an unexpected link interruption.`
    };
  }
  if (status === 'Degraded') {
    return {
      severity: 'minor',
      message: `SIMULATION: ${serviceName} is experiencing elevated response times.`
    };
  }
  return {
    severity: 'resolved',
    message: `SIMULATION: ${serviceName} has recovered and is operating normally.`
  };
}

function getActiveIncidentForService(serviceId, currentTimeIso) {
  return db.prepare(`
    SELECT * FROM incidents
    WHERE service_id = ?
      AND (
        (start_time IS NOT NULL AND end_time IS NOT NULL AND ? >= start_time AND ? <= end_time)
        OR (start_time IS NOT NULL AND end_time IS NULL AND ? >= start_time)
      )
    ORDER BY id DESC LIMIT 1
  `).get(serviceId, currentTimeIso, currentTimeIso, currentTimeIso);
}

function checkService(service) {
  const checkedAt = new Date().toISOString();
  const activeIncident = getActiveIncidentForService(service.id, checkedAt);

  let status;
  let latencyMs;

  if (activeIncident) {
    if (activeIncident.severity === 'outage') {
      status = 'Outage';
      latencyMs = 0;
    } else if (activeIncident.severity === 'maintenance') {
      status = 'Maintenance';
      latencyMs = 0;
    } else {
      status = 'Degraded';
      latencyMs = 1150;
    }
  } else {
    const probe = simulateEndpointProbe(service);
    status = classifyProbe(probe);
    latencyMs = probe.latencyMs;
  }

  const previous = getStoredServiceStatus.get(service.id);

  const saveCheck = db.transaction(() => {
    updateServiceCheck.run(status, latencyMs, checkedAt, service.id);
    insertHealthCheck.run(service.id, status, latencyMs, checkedAt);

    if (previous && previous.status !== status && !activeIncident) {
      const incident = incidentForStatus(service.name, status);
      insertIncident.run(service.id, incident.message, incident.severity, checkedAt, null, null);
    }
  });
  saveCheck();
}

function checkServices() {
  try {
    const services = db.prepare('SELECT id, name FROM services').all();
    for (const service of services) {
      checkService(service);
    }
    const retentionCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare('DELETE FROM health_checks WHERE checked_at < ?').run(retentionCutoff);
  } catch (error) {
    console.error('Failed to run service health checks:', error);
  }
}

checkServices();
if (process.env.VERCEL !== '1') {
  setInterval(checkServices, 45 * 1000);
}

function getServiceStatuses() {
  const now = new Date().toISOString();
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const recentCutoff = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const services = selectServicesWithMetrics.all(since, since);

  const findScheduledNotice = db.prepare(`
    SELECT * FROM incidents
    WHERE service_id = ?
      AND (
        (start_time IS NOT NULL AND end_time IS NOT NULL AND ? <= end_time)
        OR (start_time IS NOT NULL AND end_time IS NULL)
      )
    ORDER BY CASE WHEN ? >= start_time THEN 0 ELSE 1 END, id DESC
    LIMIT 1
  `);

  const findActiveIncident = db.prepare(`
    SELECT * FROM incidents
    WHERE service_id = ?
      AND created_at >= ?
      AND severity != 'resolved'
    ORDER BY id DESC
    LIMIT 1
  `);

  return services.map((service) => {
    const scheduled = findScheduledNotice.get(service.id, now, now);
    let notice = null;

    if (scheduled && scheduled.start_time) {
      let windowState = 'upcoming';
      if (scheduled.end_time && now > scheduled.end_time) {
        windowState = 'completed';
      } else if (now >= scheduled.start_time) {
        windowState = 'active';
      }
      notice = { ...scheduled, windowState };
    } else if (service.status !== 'Operational') {
      const active = findActiveIncident.get(service.id, recentCutoff);
      if (active) {
        notice = { ...active, windowState: 'active' };
      }
    }

    return {
      ...service,
      active_notice: notice
    };
  });
}

app.get('/api/status', (req, res) => {
  const services = getServiceStatuses();
  const incidents = db.prepare(`
    SELECT * FROM incidents
    ORDER BY created_at DESC, id DESC
    LIMIT 10
  `).all();
  res.json({ services, incidents });
});

app.post('/api/incidents', (req, res) => {
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    return res.status(503).json({ error: 'Admin access is not configured on the server.' });
  }

  const { password, service_id: serviceIdValue, message, severity, start_time, end_time } = req.body || {};
  if (typeof password !== 'string' || !matchesAdminPassword(password, adminPassword)) {
    return res.status(401).json({ error: 'Invalid admin password.' });
  }

  const serviceId = Number(serviceIdValue);
  if (!Number.isSafeInteger(serviceId) || serviceId < 1) {
    return res.status(400).json({ error: 'Choose a valid service.' });
  }
  if (!['maintenance', 'outage', 'minor'].includes(severity)) {
    return res.status(400).json({ error: 'Choose maintenance or outage as the update type.' });
  }
  if (typeof message !== 'string' || !message.trim() || message.trim().length > 500) {
    return res.status(400).json({ error: 'Enter an update of up to 500 characters.' });
  }

  let startTimeIso = null;
  let endTimeIso = null;
  if (start_time) {
    const parsedStart = new Date(start_time);
    if (!Number.isNaN(parsedStart.getTime())) {
      startTimeIso = parsedStart.toISOString();
    }
  } else {
    startTimeIso = new Date().toISOString();
  }

  if (end_time) {
    const parsedEnd = new Date(end_time);
    if (!Number.isNaN(parsedEnd.getTime())) {
      endTimeIso = parsedEnd.toISOString();
    }
  }

  if (startTimeIso && endTimeIso && new Date(endTimeIso) <= new Date(startTimeIso)) {
    return res.status(400).json({ error: 'End time must be after start time.' });
  }

  const service = db.prepare('SELECT id, name FROM services WHERE id = ?').get(serviceId);
  if (!service) {
    return res.status(404).json({ error: 'The selected service was not found.' });
  }

  const incident = {
    service_id: serviceId,
    message: message.trim(),
    severity,
    created_at: new Date().toISOString(),
    start_time: startTimeIso,
    end_time: endTimeIso
  };

  const result = insertIncident.run(
    incident.service_id,
    incident.message,
    incident.severity,
    incident.created_at,
    incident.start_time,
    incident.end_time
  );

  checkService(service);
  res.status(201).json({ id: Number(result.lastInsertRowid), ...incident });
});

// Demo toggle endpoint: let recruiters simulate an outage/recovery instantly
app.post('/api/simulate-toggle', (req, res) => {
  const { service_id, force_status } = req.body || {};
  const service = db.prepare('SELECT id, name FROM services WHERE id = ?').get(Number(service_id));
  if (!service) return res.status(404).json({ error: 'Service not found.' });

  const status = ['Operational', 'Degraded', 'Outage', 'Maintenance'].includes(force_status)
    ? force_status
    : 'Outage';

  const latency = status === 'Operational' ? 35 : (status === 'Degraded' ? 1200 : 0);
  const now = new Date().toISOString();

  updateServiceCheck.run(status, latency, now, service.id);
  insertHealthCheck.run(service.id, status, latency, now);

  const incidentMsg = status === 'Operational'
    ? `SIMULATION: ${service.name} manually restored to normal operational state.`
    : `SIMULATION: Demo simulated ${status.toLowerCase()} triggered on ${service.name}.`;

  const severity = status === 'Operational' ? 'resolved' : (status === 'Maintenance' ? 'maintenance' : 'outage');
  insertIncident.run(service.id, incidentMsg, severity, now, null, null);

  res.json({ success: true, service_id: service.id, status, latency });
});

app.listen(port, () => {
  console.log(`Saskatchewan GIS Network Map API listening on http://localhost:${port}`);
});
