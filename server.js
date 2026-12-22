// USCCS Admin Console — misconduct review / sanction workflow.
//
// Unlike the other two apps in this project (stat-tracking, matchday),
// THIS app has real individual login - it's the only one exposing
// league-wide disciplinary data, so "no login, public link" (the model
// used everywhere else) is not an acceptable trust model here.
//
// Auth model: SportsEngine OAuth "User Authentication" - each admin logs
// in with their own real SportsEngine account. After login, we check their
// role_assignments for the org's "orgAdmin" composite role. No separate
// custom allowlist for now (deliberately deferred - see conversation).
//
// REQUIRED ENVIRONMENT VARIABLES:
//   SE_CLIENT_ID, SE_CLIENT_SECRET  - same SportsEngine app registration used elsewhere
//   SE_ORG_ID                      - org ID admins must have the orgAdmin role for (e.g. 356507)
//   ADMIN_BASE_URL                 - this app's own public URL, e.g. https://admin.onrender.com
//                                     (used to build the OAuth redirect_uri - must exactly match
//                                     what's sent on both the authorize and token-exchange steps)
//   DATABASE_URL                   - same Supabase/Postgres instance matchday uses
//   PORT                           - (optional) most hosts set this automatically
//   RIBBON_SYNC_INTERVAL_MINUTES   - (optional) how often the automatic background
//                                     sync below runs, defaults to 60
//
// AUTOMATIC BACKGROUND SYNC: this app runs a SportsEngine pull
// automatically on a timer (see runAutomaticScheduleSync / server.listen at
// the bottom), which upserts into the shared schedule_games_cache table
// (runScheduleSyncForRange, below). This was moved here from the standalone
// match-ribbon app, which used to run its own separate background sync
// against the same SE_DATA_REFRESH_TOKEN-style credentials and the same
// table - consolidating it here means only ONE process talks to
// SportsEngine on a timer, and the ribbon app is now a pure read-only
// reader of this table (see that app's own comments). There used to also be
// a manually-triggered "Sync Historical Games" button on the match-reports
// page for on-demand/backfill syncs; it was removed once the automatic
// timer made it redundant for normal operation. If an ad-hoc backfill is
// ever needed again (e.g. a wide historical range), runScheduleSyncForRange
// is still there to call from a one-off script or a re-added endpoint.
//
// CONFIRMED DEPLOYMENT CONSTRAINT: the SportsEngine app (client_id) used by
// this whole project allows only ONE registered redirect URI at a time - not
// one per app. Since matchday and the stat-tracking app only need a redirect
// URI occasionally (manually, in Postman, to refresh their shared token) but
// THIS app needs one live and reachable during real user logins, the ONE
// registered URI is set to THIS app's own /oauth/callback - and that same
// route doubles as a manual code-display page (like Postman's own testing
// callback) whenever it receives a request that isn't a real login attempt
// (detected via a state-mismatch - see below). This is why ADMIN_BASE_URL
// must be set to this app's actual public URL, and why that same URL is
// what should be entered as the redirect_uri when manually visiting the
// authorize URL for the other two apps' token refresh in Postman too.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 8787;
const SE_CLIENT_ID = process.env.SE_CLIENT_ID;
const SE_CLIENT_SECRET = process.env.SE_CLIENT_SECRET;
// Separate, dedicated refresh token for this app's OWN direct SportsEngine
// data queries (fetching past games for the schedule cache below) - NOT
// the same token used by matchday or the schedule monitor. Per this
// project's established rule, an SE_REFRESH_TOKEN is never reused across
// apps. SE_CLIENT_ID/SE_CLIENT_SECRET above are still shared (same app
// registration), only the refresh token itself is unique to this app.
const SE_DATA_REFRESH_TOKEN = process.env.SE_DATA_REFRESH_TOKEN;
const SE_ORG_ID = process.env.SE_ORG_ID;
// The matchday app's own base URL - needed to call ITS retry-score-push
// endpoint from here, rather than duplicating SportsEngine credentials or
// GraphQL logic in this app too. Keeps the actual score-push logic living
// in exactly one place (matchday), which this just calls over HTTP.
const MATCHDAY_APP_URL = process.env.MATCHDAY_APP_URL;
const ADMIN_BASE_URL = process.env.ADMIN_BASE_URL;
const REDIRECT_URI = ADMIN_BASE_URL ? ADMIN_BASE_URL.replace(/\/$/, '') + '/oauth/callback' : null;

// How often the automatic background sync (moved here from the match-ribbon
// app - see header comment) runs, in minutes.
const RIBBON_SYNC_INTERVAL_MINUTES = parseFloat(process.env.RIBBON_SYNC_INTERVAL_MINUTES || '60');
// How many days back the automatic sync pulls each run, +1 day of buffer -
// matches the match-ribbon app's own 7-day display window (6 + today), so
// its cache stays fully covered even right at a sync boundary.
const RIBBON_SYNC_DAYS_BACK = 6;
// How many days AHEAD of today the automatic sync also pulls, so the score
// ribbon can show the next few days' scheduled games. These future rows are
// never shown in Match Reports (it caps at the end of today).
const RIBBON_SYNC_DAYS_FORWARD = 3;

// ---------------------------------------------------------------------------
// SEASON SYNC - preloads a whole season's schedule (past AND future) and keeps it fresh.
//   SEASON_SYNC_START / SEASON_SYNC_END   Eastern dates, e.g. 2027-01-15 / 2027-04-18 (off when unset)
//   SEASON_SYNC_PROGRAMS                  comma list matched against program_name (default 'Men SP 2027,Women SP 2027')
//   SEASON_SYNC_INTERVAL_MINUTES          how often the whole season is re-read (default 360 = 4x/day)
//   SEASON_SYNC_END_PAD_DAYS              also read this many days past the end so games rescheduled
//                                         after the season ends are still followed (default 30)
// Every run compares what SportsEngine returns with what we have stored, records each change in
// schedule_game_changes, and flags games that vanished from SportsEngine (se_missing) - it never deletes.
const SEASON_SYNC_START = (process.env.SEASON_SYNC_START || '').trim();
const SEASON_SYNC_END = (process.env.SEASON_SYNC_END || '').trim();
const SEASON_SYNC_PROGRAMS = (process.env.SEASON_SYNC_PROGRAMS || 'Men SP 2027,Women SP 2027').split(',').map(x => x.trim()).filter(Boolean);
const SEASON_SYNC_INTERVAL_MINUTES = parseFloat(process.env.SEASON_SYNC_INTERVAL_MINUTES || '360');
const SEASON_SYNC_END_PAD_DAYS = parseInt(process.env.SEASON_SYNC_END_PAD_DAYS || '30', 10);
let scheduleExtrasReady = false; // schedule_game_changes + se_missing columns exist

// ---------------------------------------------------------------------------
// TOURNAMENT MODE - the same code, deployed a second time with
// TOURNAMENT_MODE=true and pointed at the SAME database. In this mode the app:
//   - syncs only the tournament dates (TOURNAMENT_START..TOURNAMENT_END,
//     inclusive, Eastern days) instead of the rolling season window;
//   - shows ONLY those dates in Match Reports and Misconduct Review, with
//     Wed-Sun day buttons, a Men/Women filter and a Gold/Silver/Bronze tier
//     filter instead of the season's conference/division/team/date filters;
//   - lists only tournament teams on the Team Kits page (season kits are
//     copied to them by team name + gender);
//   - adds a /tournament page: assign each division a tier, and manually enter
//     suspended players rolling over from the season.
// Env: TOURNAMENT_MODE=true, TOURNAMENT_START=2026-11-11, TOURNAMENT_END=2026-11-15
//      (both optional - these are the defaults), TOURNAMENT_NAME (optional),
//      TOURNAMENT_SYNC_INTERVAL_MINUTES (optional, default 15).
// ---------------------------------------------------------------------------
const TOURNAMENT_MODE = process.env.TOURNAMENT_MODE === 'true';
const TOURNAMENT_NAME = process.env.TOURNAMENT_NAME || 'USCCS Playoff Tournament';
const TOURNAMENT_START = process.env.TOURNAMENT_START || '2026-11-11';
const TOURNAMENT_END = process.env.TOURNAMENT_END || '2026-11-15';
const TOURNAMENT_SYNC_INTERVAL_MINUTES = parseFloat(process.env.TOURNAMENT_SYNC_INTERVAL_MINUTES || '15');
const TOURNAMENT_TIER_VALUES = ['Gold', 'Silver', 'Bronze', 'Excluded']; // Excluded = a division in these dates that is NOT part of the tournament
// League games are still being played during the tournament dates, so only
// games whose SportsEngine season (the team's program name on the game, the
// same field the gender is read from) is one of these count as tournament
// games. Matching ignores case and accepts the name anywhere in the program
// name, e.g. "College Club Soccer - 2026 National Tournament Men".
// Override with TOURNAMENT_SEASON_NAMES (comma-separated).
const TOURNAMENT_SEASON_NAMES = (process.env.TOURNAMENT_SEASON_NAMES || '2026 National Tournament Men,2026 National Tournament Women')
  .split(',').map(s => s.trim()).filter(Boolean);

const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000; // 8 hours

// ---------- Postgres ----------

// Division ID -> friendly name lookup, same data maintained independently
// by the schedule monitor and stat-tracking app. Used here only to resolve
// a readable name for display/filtering on the match reports page -
// division_id itself (the raw SportsEngine ID) is what's actually stored.
const DIVISION_LOOKUP = {
  '6a4439745407815052443199': { name: 'AL/MS', gender: 'Men', conference: 'East' },
  '6a4439745407813fac44341f': { name: 'Baltimore', gender: 'Men', conference: 'East' },
  '6a0c980026aee381f43b3ef0': { name: 'Big Sky', gender: 'Men', conference: 'West' },
  '6a4e96e416115e0153c5de9d': { name: 'Crossroads', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a44397409f291d00804fde8': { name: 'Florida North', gender: 'Men', conference: 'East' },
  '6a4439744e42a26275c7ff31': { name: 'Florida South', gender: 'Men', conference: 'East' },
  '6a443974b5457c8f19bccbfc': { name: 'Georgia', gender: 'Men', conference: 'East' },
  '6a4e96e4c7769d01229fb5c6': { name: 'Great Lakes', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a4e96e47d61ac00f01ad8b8': { name: 'Great Lakes II', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a4e96e4801326012116f744': { name: 'Great Plains', gender: 'Men', conference: 'Central' }, // Midwest -> Central per instruction
  '6a4e96e46b8d1e00ef1ee690': { name: 'Heartland', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a4e96e416115e0122c5e2c1': { name: 'Heartland II', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a44397409f291e60904fdda': { name: 'Hudson Valley', gender: 'Men', conference: 'East' },
  '6a443974b5457c54e4bcd12d': { name: 'KY/TN', gender: 'Men', conference: 'East' },
  '6a0cb110cdb76433cc151485': { name: 'Midwest North', gender: 'Men', conference: 'Central' }, // Midwest -> Central per instruction
  '6a0e070026aee3f6e43b446f': { name: 'Midwest North II', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a0e0700cdb76416601513ae': { name: 'Midwest South', gender: 'Men', conference: 'Central' }, // Midwest -> Central per instruction
  '6a4e96e46b8d1e01201ee2ce': { name: 'Ozark', gender: 'Men' }, // conference unknown
  '6a44397409f29192050500f1': { name: 'NC East', gender: 'Men', conference: 'East' },
  '6a4439744e42a29553c7fe6c': { name: 'NC West', gender: 'Men', conference: 'East' },
  '6a4439743c1d137b18c8db12': { name: 'New England Central', gender: 'Men', conference: 'East' },
  '6a443974593ddf505e16a197': { name: 'New England North', gender: 'Men', conference: 'East' },
  '6a44397454078160b344310a': { name: 'New England South', gender: 'Men', conference: 'East' },
  '6a0c980026aee362b23b3f0e': { name: 'NorCal', gender: 'Men', conference: 'West' },
  '6a0c980004d6b0c7a8af73bd': { name: 'NorCal II', gender: 'Men', conference: 'West' },
  '6a0c980098c2fde79e7c20e8': { name: 'Northwest', gender: 'Men', conference: 'West' }, // same conference as Northwest Women
  '6a0e08bbf841cfba91996998': { name: 'Northwoods', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a0e09e298c2fd5b067c22c4': { name: 'Northwoods II', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a4439744e42a24ee3c80243': { name: 'NYC', gender: 'Men', conference: 'East' },
  '6a443974b5457c6597bccdad': { name: 'Philly', gender: 'Men', conference: 'East' },
  '6a0e08bb61444a4db0f2ef89': { name: 'Prairie', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a4e96e48dabb800efcfbce9': { name: 'Red River', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a4e96e48dabb80151cfb8bd': { name: 'Red River II', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a4e96e4c7769d00f19fb81b': { name: 'Rocky Mountain', gender: 'Men', conference: 'Central' },
  '6a4e96e435cc6d00ef70bd6d': { name: 'Rocky Mountain II', gender: 'Men', conference: 'Central' },
  '6a4e96e4c7769d00bc9fbb3f': { name: 'Sabine River', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a4e96e48dabb80120cfb96d': { name: 'Sabine River II', gender: 'Men', conference: 'Central' }, // assigned by admin
  '6a0c980026aee3a5643b3edf': { name: 'SoCal', gender: 'Men', conference: 'West' },
  '6a0c980098c2fd32fc7c1d07': { name: 'SoCal II', gender: 'Men', conference: 'West' },
  '6a3ed52cf2a55d01e50c59e5': { name: 'SoCal III', gender: 'Men', conference: 'West' },
  '6a4e96e480132600f016f99d': { name: 'Southwest', gender: 'Men', conference: 'Central' },
  '6a4e96e4c7769d01539fb593': { name: 'Southwest II', gender: 'Men', conference: 'Central' },
  '6a0c9800bc500ed1f8da9d08': { name: 'Utah', gender: 'Men', conference: 'West' },
  '6a443974593ddf60ee169e3f': { name: 'Virginia', gender: 'Men', conference: 'East' },
  '6a44397409f291bc4904fe1b': { name: 'Washington DC', gender: 'Men', conference: 'East' }, // matches "DC" in the provided mapping
  '6a4446b9c3ff52e2d366a921': { name: 'DMV', gender: 'Women', conference: 'East' },
  '6a444639c3ff52b71466af8b': { name: 'FL', gender: 'Women', conference: 'East' }, // matches "Florida" in the provided mapping
  '6a0e0a64a70302e718b84569': { name: 'Midwest', gender: 'Women', conference: 'Central' }, // Midwest -> Central per instruction
  '6a0e0a6498c2fd83787c1db1': { name: 'Midwest II', gender: 'Women', conference: 'Central' }, // Midwest -> Central per instruction
  '6a46cdfc06f455aa0cc3badb': { name: 'New England', gender: 'Women', conference: 'East' },
  '6a0c982c61444a4e0cf2efa3': { name: 'NorCal', gender: 'Women', conference: 'West' },
  '6a0c982c61444a7966f2eb9a': { name: 'NorCal II', gender: 'Women', conference: 'West' },
  '6a0c982cf841cf9b0499667d': { name: 'Northwest', gender: 'Women', conference: 'West' },
  '6a0c982c98c2fd32fc7c1d0d': { name: 'Oregon II', gender: 'Women', conference: 'West' },
  '6a4e9b904b609600f0e70d42': { name: 'Ozark', gender: 'Women' }, // conference unknown
  '6a44470e99ca5a7f419d52d3': { name: 'Philly', gender: 'Women', conference: 'East' },
  '6a4e9b6a801326012116f792': { name: 'Rocky Mountain', gender: 'Women', conference: 'Central' },
  '6a4e9b6a4b60960121e70967': { name: 'Rocky Mountain II', gender: 'Women', conference: 'Central' },
  '6a0c982c98c2fd79027c1c4f': { name: 'SoCal', gender: 'Women', conference: 'West' },
  '6a0c982c8a5826dcee7f909e': { name: 'SoCal II', gender: 'Women', conference: 'West' },
  '6a4e9b6a80132600f016fa7f': { name: 'Southwest', gender: 'Women', conference: 'Central' },
  // Spring 2027 West conference divisions
  '6b2755cf14bf12b00dd8c364': { name: 'Washington', gender: 'Men', conference: 'West' },
  '6b2755cf80c3e5a881d8c0e2': { name: 'Oregon', gender: 'Men', conference: 'West' },
  '6b25fdfe8f8b76a007e37277': { name: 'NorCal North Bay', gender: 'Men', conference: 'West' },
  '6b25fdfe41b7826c238aa8c6': { name: 'NorCal South Bay', gender: 'Men', conference: 'West' },
  '6b27663565bfdfa8e9ab35a8': { name: 'SoCal Coast', gender: 'Men', conference: 'West' },
  '6b27663575f4229a901c63cb': { name: 'SoCal Metro', gender: 'Men', conference: 'West' },
  '6b2766351cbdc80acb2b7258': { name: 'SoCal San Diego', gender: 'Men', conference: 'West' },
  '6b27420744c6736bb4ed64aa': { name: 'NorCal North Bay', gender: 'Women', conference: 'West' },
  '6b2742078c5fb4f4ee8aa288': { name: 'NorCal South Bay', gender: 'Women', conference: 'West' },
  '6b276705698625972dd8c427': { name: 'SoCal Coast', gender: 'Women', conference: 'West' },
  '6b276705f1264348bb8aa2d5': { name: 'SoCal South Coast', gender: 'Women', conference: 'West' },
  // Not yet in this table at all - no SportsEngine division_id known for
  // these three, mentioned in the provided conference mapping but never
  // seen in any team/division export so far:
  //   Oregon (Men, West Conference)
  //   Washington (Men, West Conference) - distinct from "Washington DC" above
  //   West Divide (Women, Central Conference)
};

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

pool.on('error', (err) => {
  console.error('[postgres] Unexpected error on idle client:', err.message);
});

// Additive, idempotent migration for the team-logo columns the match-ribbon
// app added to this shared table. Run at startup (see server.listen) before
// either sync path writes to schedule_games_cache, so the columns always
// exist by the time the ribbon app - or this app's own reads - reference
// them. Safe to run every boot.
async function ensureLogoColumns() {
  try {
    await pool.query(`
      ALTER TABLE schedule_games_cache
        ADD COLUMN IF NOT EXISTS home_team_logo_url text,
        ADD COLUMN IF NOT EXISTS away_team_logo_url text,
        ADD COLUMN IF NOT EXISTS program_name text
    `);
  } catch (err) {
    console.error('[schedule-sync] Could not ensure logo columns exist:', err.message);
  }
}

// Change history + "vanished from SportsEngine" markers used by the season sync. Additive and idempotent.
// Remember when each read ran (shown on the Schedule Changes page). Best effort - never breaks a sync.
async function logSyncRun(kind, trigger, from, to, startedAt, gamesRead, complete, error, note) {
  try {
    await pool.query('INSERT INTO schedule_sync_runs (kind, trigger, range_from, range_to, started_at, games_read, complete, error, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [kind, trigger, from, to, startedAt, gamesRead == null ? null : gamesRead, complete == null ? null : !!complete, error || null, note ? JSON.stringify(note) : null]);
  } catch (e) { console.warn('[season-sync] could not log run:', e.message); }
}
async function ensureScheduleChangeTables() {
  try {
    await pool.query(`
      ALTER TABLE schedule_games_cache
        ADD COLUMN IF NOT EXISTS se_missing boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS missing_since timestamptz;
      CREATE TABLE IF NOT EXISTS schedule_game_changes (
        id SERIAL PRIMARY KEY,
        game_id TEXT NOT NULL,
        detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        change_types TEXT NOT NULL,            -- comma list: time, location, teams, status, missing, returned
        old_start_time TIMESTAMPTZ, new_start_time TIMESTAMPTZ,
        old_location TEXT, new_location TEXT,
        old_status TEXT, new_status TEXT,
        home_team TEXT, away_team TEXT, division_id TEXT, program_name TEXT,
        had_report BOOLEAN NOT NULL DEFAULT false,   -- a match report existed when the change was detected
        had_flag TEXT                                -- forfeit/postponed/abandoned flag at that moment
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_game_changes_game ON schedule_game_changes (game_id);
      CREATE INDEX IF NOT EXISTS idx_schedule_game_changes_when ON schedule_game_changes (detected_at DESC);
      CREATE TABLE IF NOT EXISTS schedule_sync_runs (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL,                    -- 'season' (whole-season read) or 'dates' (specific dates read by hand)
        trigger TEXT, range_from TEXT, range_to TEXT,
        started_at TIMESTAMPTZ NOT NULL, finished_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        games_read INTEGER, complete BOOLEAN, error TEXT, note TEXT
      );
      ALTER TABLE schedule_sync_runs ADD COLUMN IF NOT EXISTS note TEXT;
      CREATE TABLE IF NOT EXISTS team_rosters (
        team_id TEXT NOT NULL, profile_id TEXT NOT NULL, name TEXT NOT NULL, jersey TEXT, status TEXT,
        synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (team_id, profile_id)
      );
    `);
    scheduleExtrasReady = true;
  } catch (err) {
    console.error('[schedule-sync] Could not ensure change-tracking tables (sync continues without them):', err.message);
  }
}

// Backing table for the standalone "SE manual score entry" flag - tracks,
// independently of "MO report reviewed", that someone typed a score directly
// into SportsEngine rather than it coming in through a USCCS match report.
// Same shape as external_report_flags (see schema_external_flags.sql) since
// both are simple admin-set-admin-unset per-game flags.
async function ensureSeManualEntryTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS se_manual_entry_flags (
        game_id TEXT PRIMARY KEY,
        flagged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        flagged_by TEXT
      )
    `);
  } catch (err) {
    console.error('[schedule-sync] Could not ensure se_manual_entry_flags table exists:', err.message);
  }
}

// ---------- Cookie helpers (manual - no new dependency) ----------

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  });
  return cookies;
}

function setCookie(res, name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push('Path=/');
  parts.push('HttpOnly');
  parts.push('SameSite=Lax');
  if (ADMIN_BASE_URL && ADMIN_BASE_URL.startsWith('https://')) parts.push('Secure');
  if (options.maxAgeSeconds != null) parts.push('Max-Age=' + options.maxAgeSeconds);
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearCookie(res, name) {
  setCookie(res, name, '', { maxAgeSeconds: 0 });
}

// ---------- SportsEngine OAuth ----------

function exchangeCodeForToken(code) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      client_id: SE_CLIENT_ID,
      client_secret: SE_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT_URI,
    });
    const req = https.request(
      {
        hostname: 'user.sportsengine.com',
        path: '/oauth/token',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (!json.access_token) return reject(new Error('Token exchange failed: ' + data));
            resolve(json);
          } catch (e) {
            reject(new Error('Could not parse token response: ' + data));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function fetchIdentity(accessToken) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'user.sportsengine.com',
        path: '/oauth/me',
        method: 'GET',
        headers: { Authorization: 'Bearer ' + accessToken },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error('Could not parse /oauth/me response: ' + data));
          }
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Checks whether the identity response's role_assignments includes org
 * admin access for our specific SE_ORG_ID. SportsEngine's API uses
 * DIFFERENT fields depending on role_type: a role_type of "SimpleRole"
 * populates `role` (e.g. "org_admin", snake_case) with `role_key` left
 * null, while the originally-confirmed shape had `role_key` populated
 * directly (e.g. "orgAdmin", camelCase) - both are checked here so
 * either shape is recognized correctly.
 */
function hasOrgAdminRole(identityResponse) {
  const assignments = identityResponse?.result?.user?.role_assignments || [];
  return assignments.some(
    (a) => String(a.org_id) === String(SE_ORG_ID) && (a.role_key === 'orgAdmin' || a.role === 'org_admin')
  );
}

// ---------- Session management (Postgres-backed) ----------

async function createSession(identityResponse, seTokenExpiresAt) {
  const user = identityResponse.result.user;
  const sessionId = crypto.randomBytes(32).toString('hex');
  const email = (user.email_addresses || []).find((e) => e.is_primary)?.address || null;
  const name = (user.first_name + ' ' + user.last_name).trim();
  const sessionExpiresAt = new Date(Date.now() + SESSION_LIFETIME_MS);

  await pool.query(
    `INSERT INTO admin_sessions (session_id, se_user_id, name, email, access_token, se_token_expires_at, session_expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [sessionId, String(user.id), name, email, user.authentication.access_token, seTokenExpiresAt, sessionExpiresAt]
  );

  return sessionId;
}

async function getSession(sessionId) {
  if (!sessionId) return null;
  const result = await pool.query(
    'SELECT * FROM admin_sessions WHERE session_id = $1 AND session_expires_at > now()',
    [sessionId]
  );
  return result.rows[0] || null;
}

async function destroySession(sessionId) {
  if (!sessionId) return;
  await pool.query('DELETE FROM admin_sessions WHERE session_id = $1', [sessionId]);
}

// ---------- SportsEngine data fetching (this app's OWN direct queries -
// separate from the SSO login flow above, and from the schedule monitor)
// ----------

let seDataTokenCache = { accessToken: null, expiresAt: 0 };

function refreshSeDataAccessToken() {
  return new Promise((resolve, reject) => {
    if (!SE_CLIENT_ID || !SE_CLIENT_SECRET || !SE_DATA_REFRESH_TOKEN) {
      return reject(new Error('Missing SE_CLIENT_ID / SE_CLIENT_SECRET / SE_DATA_REFRESH_TOKEN environment variables.'));
    }
    const body = JSON.stringify({
      client_id: SE_CLIENT_ID,
      client_secret: SE_CLIENT_SECRET,
      refresh_token: SE_DATA_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    });
    const req = https.request(
      {
        hostname: 'user.sportsengine.com',
        path: '/oauth/token',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (!json.access_token) return reject(new Error('Token refresh failed: ' + data));
            seDataTokenCache.accessToken = json.access_token;
            seDataTokenCache.expiresAt = Date.now() + (json.expires_in || 1800) * 1000 - 60000;
            resolve(seDataTokenCache.accessToken);
          } catch (e) {
            reject(new Error('Could not parse token response: ' + data));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function getValidSeDataAccessToken() {
  if (seDataTokenCache.accessToken && Date.now() < seDataTokenCache.expiresAt) return seDataTokenCache.accessToken;
  return refreshSeDataAccessToken();
}

async function callSeGraphQL(query, variables) {
  const token = await getValidSeDataAccessToken();
  const body = JSON.stringify({ query, variables });
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.sportsengine.com',
        path: '/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: 'Bearer ' + token },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (json.errors) return reject(new Error('GraphQL error: ' + JSON.stringify(json.errors)));
            resolve(json.data);
          } catch (e) {
            reject(new Error('Non-JSON response from SportsEngine: ' + data.slice(0, 300)));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function seSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Same retry/backoff shape as the schedule monitor's proven implementation
// - a 4-day past-games window is small, but transient 502s/rate limits can
// still hit any individual page fetch.
async function callSeGraphQLWithRetry(query, variables, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await callSeGraphQL(query, variables);
    } catch (err) {
      lastError = err;
      console.warn(`[sync-schedule] Page fetch attempt ${attempt}/${maxAttempts} failed: ${err.message}`);
      if (attempt < maxAttempts) {
        const isRateLimit = /rate limit|too many requests/i.test(err.message);
        const backoffMs = isRateLimit ? attempt * 20000 : attempt * 3000;
        await seSleep(backoffMs);
      }
    }
  }
  throw lastError;
}

const SE_EVENTS_QUERY = `
  query Events($orgId: Int!, $from: UTCDateTime!, $to: UTCDateTime!, $page: Int!, $perPage: Int!) {
    events(organizationId: $orgId, from: $from, to: $to, calendarEventType: GAME, page: $page, perPage: $perPage) {
      results {
        id
        eventTeams { name score team { id name program { primaryName } divisionId brand { logoUrl } } homeTeam }
        start
        subvenue { name venueId venueName }
        subvenueId
        updated
        created
        gameStatus
      }
      pageInformation { count page pages }
    }
  }`;

function deriveGenderFromProgramName(primaryName) {
  if (!primaryName) return null;
  const lower = primaryName.toLowerCase();
  if (lower.includes('women')) return 'Women';
  if (lower.includes('men')) return 'Men';
  return null;
}

// SportsEngine keeps a per-game label on each eventTeam (e.g. "Silver D2") that does
// NOT follow when a real team is assigned to that slot - the linked team's logo and id
// update, but the label stays. When the label is a tournament placeholder
// ("Gold A1", "Silver D2", ...) and a real team is linked, use the linked team's own name.
const PLACEHOLDER_LABEL = /^(gold|silver|bronze)\s+[a-z]\d+$/i;
function seTeamName(et) {
  if (!et) return null;
  const label = et.name || null;
  const real = et.team && et.team.name;
  if (label && real && real !== label && PLACEHOLDER_LABEL.test(String(label).trim()) && !PLACEHOLDER_LABEL.test(String(real).trim())) return real;
  return label;
}

function extractGameInfo(event) {
  const teams = event.eventTeams || [];
  const home = teams.find((t) => t.homeTeam === true);
  const away = teams.find((t) => t.homeTeam === false);
  const subvenue = event.subvenue || {};
  const locationName = [subvenue.venueName, subvenue.name].filter(Boolean).join(' - ') || null;

  const divisionId = (home && home.team && home.team.divisionId) || (away && away.team && away.team.divisionId) || null;
  const divisionInfo = divisionId ? DIVISION_LOOKUP[divisionId] : null;

  const programName = (home && home.team && home.team.program && home.team.program.primaryName)
    || (away && away.team && away.team.program && away.team.program.primaryName) || null;
  const gender = deriveGenderFromProgramName(programName) || (divisionInfo && divisionInfo.gender) || null;

  return {
    programName,
    eventId: event.id,
    startTime: event.start || null,
    locationName,
    homeTeam: seTeamName(home),
    awayTeam: seTeamName(away),
    homeTeamId: (home && home.team && home.team.id) || null,
    awayTeamId: (away && away.team && away.team.id) || null,
    homeTeamLogoUrl: (home && home.team && home.team.brand && home.team.brand.logoUrl) || null,
    awayTeamLogoUrl: (away && away.team && away.team.brand && away.team.brand.logoUrl) || null,
    divisionId,
    divisionName: (divisionInfo && divisionInfo.name) || null,
    gender,
    gameStatus: event.gameStatus || null,
    seHomeScore: (home && home.score) || null,
    seAwayScore: (away && away.score) || null,
  };
}

/**
 * Fetches games directly from SportsEngine for the given range, paginated.
 * Deliberately simpler than the schedule monitor's fetchFullSchedule - this
 * app only ever fetches a short PAST window (default 4 days), so there's
 * no season-long pagination concern, but the same retry/dedup safeguards
 * are kept since any individual page can still hit a transient failure.
 */
/**
 * Returns the UTC instant corresponding to 23:59:59 Eastern time on
 * "today" (Eastern's calendar day, not the server's or UTC's) - so a game
 * scheduled for later today still counts as "not yet past" only relative
 * to the exact moment, while still being includable as "today's game" for
 * sync/display purposes. Handles EDT/EST automatically via Intl.
 */
/**
 * Converts a 'YYYY-MM-DD' string (as entered in a date input, meant as an
 * EASTERN calendar date) into the correct UTC instants for the start and
 * end of that day in Eastern time. Naively parsing 'YYYY-MM-DDT23:59:59'
 * treats it as UTC, not Eastern - which silently excludes any evening
 * game (Eastern's day boundary is hours off from UTC's). Handles
 * EDT/EST automatically.
 */
function getEasternDayBounds(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)); // noon UTC - safely mid-day regardless of offset, just for reading the offset
  const offsetParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', timeZoneName: 'shortOffset'
  }).formatToParts(probe);
  const offsetHours = parseInt(offsetParts.find(p => p.type === 'timeZoneName').value.replace('GMT', ''), 10);
  const start = new Date(Date.UTC(y, m - 1, d, 0, 0, 0) - offsetHours * 60 * 60 * 1000);
  const end = new Date(Date.UTC(y, m - 1, d + 1, 0, 0, 0) - offsetHours * 60 * 60 * 1000 - 1000);
  return { start, end };
}

function getEndOfTodayEastern(now) {
  const easternDateStr = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  return getEasternDayBounds(easternDateStr).end;
}

// End of the Eastern calendar day that is `daysAhead` days after today.
function getEndOfDayEasternPlus(now, daysAhead) {
  const [y, m, d] = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1, d + daysAhead, 12, 0, 0)); // pure calendar arithmetic, DST-safe
  return getEasternDayBounds(target.toISOString().slice(0, 10)).end;
}

async function fetchGamesInRange(from, to) {
  let allEvents = [];
  let page = 1;
  let totalPages = 1;
  const PER_PAGE = 40; // same conservative value as the schedule monitor - 100/page hits SportsEngine's complexity limit
  const PAGE_DELAY_MS = 1500;

  console.log(`[sync-schedule] Fetching games from ${from} to ${to}...`);

  do {
    const data = await callSeGraphQLWithRetry(SE_EVENTS_QUERY, { orgId: parseInt(SE_ORG_ID, 10), from, to, page, perPage: PER_PAGE });
    const pageResults = (data.events && data.events.results) || [];
    const reportedCount = (data.events && data.events.pageInformation && data.events.pageInformation.count) || null;
    totalPages = (data.events && data.events.pageInformation && data.events.pageInformation.pages) || 1;
    console.log(`[sync-schedule] Page ${page}/${totalPages}: got ${pageResults.length} events (SportsEngine reports total count: ${reportedCount})`);
    allEvents = allEvents.concat(pageResults);
    page++;
    if (page <= totalPages) await seSleep(PAGE_DELAY_MS);
  } while (page <= totalPages);

  console.log(`[sync-schedule] Fetched ${allEvents.length} total events across all pages before dedup.`);

  // Dedup by event ID - same pagination-drift safeguard used elsewhere in
  // this project.
  const seenIds = new Set();
  const deduped = [];
  for (const event of allEvents) {
    if (seenIds.has(event.id)) continue;
    seenIds.add(event.id);
    deduped.push(event);
  }

  console.log(`[sync-schedule] ${deduped.length} unique events after dedup (from ${allEvents.length} raw).`);
  return deduped.map(extractGameInfo);
}

// Called by the automatic background timer (see runAutomaticScheduleSync /
// server.listen) - fetches the given range from SportsEngine and upserts into
// schedule_games_cache (including the team logo columns).
// Never syncs past the end of day (today + RIBBON_SYNC_DAYS_FORWARD) Eastern,
// regardless of what range is passed in. The few forward days exist only so
// the score ribbon can show upcoming scheduled games.
//
// NOTE: this used to also auto-flag "MO report received" whenever
// SportsEngine already had a score for a game with no real USCCS report yet.
// That auto-flagging was removed per explicit request: "MO report reviewed"
// (renamed from "MO report received") is now a purely manual, admin-entered
// flag, decoupled from whether SportsEngine has a score. Whether a score was
// typed directly into SportsEngine is now tracked separately via the
// standalone "SE manual score entry" flag, which is also set manually by an
// admin (see the flag-se-manual-entry endpoint below).
async function runScheduleSyncForRange(rangeFrom, rangeTo, opts = {}) {
  // Tournament mode passes ignoreHorizon so the whole tournament window (which
  // is mostly in the future) is synced, not just the next few days.
  const syncHorizon = opts.ignoreHorizon ? rangeTo : getEndOfDayEasternPlus(new Date(), RIBBON_SYNC_DAYS_FORWARD);
  const effectiveRangeTo = rangeTo < syncHorizon ? rangeTo : syncHorizon;

  const games = await fetchGamesInRange(rangeFrom.toISOString(), effectiveRangeTo.toISOString());
  const pastGames = games.filter(g => g.startTime && new Date(g.startTime) <= syncHorizon);

  // Change detection: compare against what we have stored BEFORE overwriting it.
  if (opts.seenIds) for (const g of pastGames) opts.seenIds.add(g.eventId);
  let existingById = new Map();
  if (scheduleExtrasReady && pastGames.length) {
    try {
      const ids = pastGames.map(g => g.eventId);
      const er = await pool.query(
        `SELECT c.game_id, c.start_time, c.location_name, c.home_team_id, c.away_team_id, c.game_status, c.se_missing,
                EXISTS (SELECT 1 FROM match_report_scores m WHERE m.game_id = c.game_id) AS has_report,
                (SELECT f.reason FROM forfeit_flags f WHERE f.game_id = c.game_id) AS flag
           FROM schedule_games_cache c WHERE c.game_id = ANY($1)`, [ids]);
      existingById = new Map(er.rows.map(r => [r.game_id, r]));
    } catch (err) { console.error('[schedule-sync] change lookup failed (continuing):', err.message); }
  }
  const sameInstant = (a, b) => (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

  let syncedCount = 0;
  for (const g of pastGames) {
    const old = existingById.get(g.eventId);
    const brief = { id: g.eventId, home: g.homeTeam, away: g.awayTeam, start: g.startTime };
    if (opts.stats && !old) opts.stats.added.push(brief);
    if (old) {
      const types = [];
      if (!sameInstant(old.start_time, g.startTime)) types.push('time');
      if ((old.location_name || '') !== (g.locationName || '')) types.push('location');
      if ((old.home_team_id || '') !== (g.homeTeamId || '') || (old.away_team_id || '') !== (g.awayTeamId || '')) types.push('teams');
      // Only status changes that matter to the schedule (not the routine scheduled -> final)
      if ((old.game_status || '') !== (g.gameStatus || '') && /postpon|cancel|forfeit|abandon|resched|suspend/i.test((old.game_status || '') + ' ' + (g.gameStatus || ''))) types.push('status');
      if (old.se_missing) types.push('returned');
      if (types.length && opts.stats) opts.stats.changed.push({ ...brief, types: types.join(','), was: old.start_time });
      if (types.length) {
        try {
          await pool.query(
            `INSERT INTO schedule_game_changes (game_id, change_types, old_start_time, new_start_time, old_location, new_location, old_status, new_status,
               home_team, away_team, division_id, program_name, had_report, had_flag)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [g.eventId, types.join(','), old.start_time, g.startTime, old.location_name, g.locationName, old.game_status, g.gameStatus,
             g.homeTeam, g.awayTeam, g.divisionId, g.programName, !!old.has_report, old.flag || null]);
        } catch (err) { console.error('[schedule-sync] could not record change:', err.message); }
      }
    }
    await pool.query(
      `INSERT INTO schedule_games_cache (game_id, start_time, division_id, gender, location_name, home_team, home_team_id, away_team, away_team_id, game_status, se_home_score, se_away_score, home_team_logo_url, away_team_logo_url, program_name, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now())
       ON CONFLICT (game_id) DO UPDATE SET
         start_time = EXCLUDED.start_time, division_id = EXCLUDED.division_id, gender = EXCLUDED.gender,
         location_name = EXCLUDED.location_name, home_team = EXCLUDED.home_team, home_team_id = EXCLUDED.home_team_id,
         away_team = EXCLUDED.away_team, away_team_id = EXCLUDED.away_team_id, game_status = EXCLUDED.game_status,
         se_home_score = EXCLUDED.se_home_score, se_away_score = EXCLUDED.se_away_score,
         home_team_logo_url = EXCLUDED.home_team_logo_url, away_team_logo_url = EXCLUDED.away_team_logo_url,
         program_name = EXCLUDED.program_name,
         synced_at = now()${scheduleExtrasReady ? ', se_missing = false, missing_since = NULL' : ''}`,
      [g.eventId, g.startTime, g.divisionId, g.gender, g.locationName, g.homeTeam, g.homeTeamId, g.awayTeam, g.awayTeamId, g.gameStatus, g.seHomeScore, g.seAwayScore, g.homeTeamLogoUrl, g.awayTeamLogoUrl, g.programName || null]
    );
    syncedCount++;
  }

  return { syncedCount, rangeFrom: rangeFrom.toISOString(), rangeTo: effectiveRangeTo.toISOString() };
}

// The automatic background sync moved here from the standalone match-ribbon
// app (see header comment) - runs on a timer, off any request path, pulling
// RIBBON_SYNC_DAYS_BACK + 1 days of buffer through RIBBON_SYNC_DAYS_FORWARD
// days past today (Eastern), same window shape the ribbon app used to sync for itself.
async function runAutomaticScheduleSync() {
  const startedAt = Date.now();
  try {
    const now = new Date();
    const syncHorizon = getEndOfDayEasternPlus(now, RIBBON_SYNC_DAYS_FORWARD);
    const rangeFrom = new Date(now.getTime() - (RIBBON_SYNC_DAYS_BACK + 1) * 24 * 60 * 60 * 1000);
    const result = await runScheduleSyncForRange(rangeFrom, syncHorizon, { trackChanges: true });
    console.log(`[schedule-sync] Automatic sync: ${result.syncedCount} games synced, in ${Date.now() - startedAt}ms.`);
  } catch (err) {
    // Never let a failed automatic sync crash the server or block the next
    // scheduled attempt - the ribbon app just serves whatever's already
    // cached until the next run succeeds.
    console.error('[schedule-sync] Automatic sync error (will retry on next scheduled run):', err.message);
  }
}

// One-time historical backfill. Set SCHEDULE_BACKFILL_FROM=YYYY-MM-DD (e.g. 2026-08-28) and
// restart: on startup it pulls every game from that date through today in 14-day chunks and
// upserts them into schedule_games_cache (filling program_name on older rows too). Safe to
// re-run; remove the variable afterwards so it doesn't repeat on every restart.
async function runScheduleBackfill(fromDateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDateStr)) { console.error('[schedule-backfill] SCHEDULE_BACKFILL_FROM must be YYYY-MM-DD, got:', fromDateStr); return; }
  const startedAt = Date.now();
  let cursor = getEasternDayBounds(fromDateStr).start;
  const end = new Date();
  let total = 0;
  console.log('[schedule-backfill] Starting from', fromDateStr);
  while (cursor < end) {
    const chunkEnd = new Date(Math.min(cursor.getTime() + 14 * 24 * 60 * 60 * 1000, end.getTime()));
    try {
      const r = await runScheduleSyncForRange(cursor, chunkEnd);
      total += r.syncedCount;
      console.log(`[schedule-backfill] ${r.rangeFrom} .. ${r.rangeTo}: ${r.syncedCount} games`);
    } catch (err) {
      console.error('[schedule-backfill] Chunk failed (continuing):', cursor.toISOString(), err.message);
    }
    cursor = chunkEnd;
  }
  console.log(`[schedule-backfill] Done: ${total} games upserted in ${Math.round((Date.now() - startedAt) / 1000)}s. You can remove SCHEDULE_BACKFILL_FROM now.`);
}

// Season sync: reads the WHOLE season window from SportsEngine (14-day chunks), upserts it, records changes,
// and flags games that are no longer returned. Safe to run any time and as often as you like.
let seasonSyncRunning = false;
async function runSeasonSync(trigger = 'timer') {
  if (!SEASON_SYNC_START || !SEASON_SYNC_END) return { skipped: 'SEASON_SYNC_START / SEASON_SYNC_END not set' };
  if (seasonSyncRunning) return { skipped: 'already running' };
  seasonSyncRunning = true;
  const startedAt = new Date();
  const seen = new Set();
  let complete = true, total = 0;
  try {
    const nominalFrom = getEasternDayBounds(SEASON_SYNC_START).start;
    const nominalTo = getEasternDayBounds(SEASON_SYNC_END).end;
    const readFrom = new Date(nominalFrom.getTime() - 24 * 60 * 60 * 1000);
    const readTo = new Date(nominalTo.getTime() + SEASON_SYNC_END_PAD_DAYS * 24 * 60 * 60 * 1000);
    console.log(`[season-sync] (${trigger}) reading ${readFrom.toISOString()} .. ${readTo.toISOString()}`);
    let cursor = readFrom;
    while (cursor < readTo) {
      const chunkEnd = new Date(Math.min(cursor.getTime() + 14 * 24 * 60 * 60 * 1000, readTo.getTime()));
      try {
        const r = await runScheduleSyncForRange(cursor, chunkEnd, { ignoreHorizon: true, trackChanges: true, seenIds: seen });
        total += r.syncedCount;
      } catch (err) {
        complete = false;
        console.error('[season-sync] chunk failed:', cursor.toISOString(), err.message);
      }
      cursor = chunkEnd;
    }

    // Games we hold for this season (inside the nominal dates) that SportsEngine did not return this time.
    let missingMarked = 0, missingCleared = 0;
    if (complete && scheduleExtrasReady) {
      const pats = SEASON_SYNC_PROGRAMS.map(p => '%' + p.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%');
      const known = await pool.query(
        `SELECT game_id, start_time, location_name, game_status, home_team, away_team, division_id, program_name, se_missing,
                EXISTS (SELECT 1 FROM match_report_scores m WHERE m.game_id = c.game_id) AS has_report,
                (SELECT f.reason FROM forfeit_flags f WHERE f.game_id = c.game_id) AS flag
           FROM schedule_games_cache c
          WHERE start_time >= $1 AND start_time <= $2 AND LOWER(COALESCE(program_name,'')) LIKE ANY($3)`,
        [nominalFrom.toISOString(), nominalTo.toISOString(), pats]);
      const gone = known.rows.filter(r => !seen.has(r.game_id) && !r.se_missing);
      // Safety valve: if SportsEngine suddenly returned far less than we hold, assume a bad read - change nothing.
      if (known.rows.length >= 20 && gone.length > known.rows.length * 0.5) {
        console.warn(`[season-sync] ${gone.length}/${known.rows.length} stored games missing from this read - treating it as a bad read, not flagging anything.`);
      } else {
        for (const r of gone) {
          await pool.query('UPDATE schedule_games_cache SET se_missing = true, missing_since = now() WHERE game_id = $1', [r.game_id]);
          await pool.query(
            `INSERT INTO schedule_game_changes (game_id, change_types, old_start_time, old_location, old_status, home_team, away_team, division_id, program_name, had_report, had_flag)
             VALUES ($1,'missing',$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [r.game_id, r.start_time, r.location_name, r.game_status, r.home_team, r.away_team, r.division_id, r.program_name, !!r.has_report, r.flag || null]);
          missingMarked++;
        }
      }
    }
    console.log(`[season-sync] Done in ${Math.round((Date.now() - startedAt.getTime()) / 1000)}s: ${total} games read, ${missingMarked} newly missing${complete ? '' : ' (incomplete read - missing check skipped)'}.`);
    await logSyncRun('season', trigger, SEASON_SYNC_START, SEASON_SYNC_END, startedAt, total, complete, null);
    return { total, complete, missingMarked };
  } catch (err) {
    console.error('[season-sync] failed:', err.message);
    await logSyncRun('season', trigger, SEASON_SYNC_START, SEASON_SYNC_END, startedAt, total, false, err.message);
    return { error: err.message };
  } finally {
    seasonSyncRunning = false;
  }
}

// Manual re-read of specific dates (Eastern YYYY-MM-DD, inclusive): reads those days from SportsEngine, updates games that
// changed (a game moved to one of these dates is updated in place, because SportsEngine keeps the same game id) and logs the
// change. It never flags games as missing - only the full season read does that.

// ---------- Rosters (public Rosters tab) ----------
// Reads each season team's player list from SportsEngine into team_rosters. Slow-moving data, so it runs a couple of
// times a day (ROSTER_SYNC_INTERVAL_MINUTES, default 720) and on demand from the Schedule Changes page.
const ROSTER_SYNC_INTERVAL_MINUTES = Math.max(30, parseInt(process.env.ROSTER_SYNC_INTERVAL_MINUTES || '720', 10) || 720);
let rosterSyncRunning = false;
async function runRosterSync(trigger = 'timer') {
  if (rosterSyncRunning) return { skipped: 'already running' };
  if (!SEASON_SYNC_START || !SEASON_SYNC_END) return { skipped: 'SEASON_SYNC_START / SEASON_SYNC_END not set' };
  rosterSyncRunning = true;
  const startedAt = new Date();
  let teamsRead = 0, players = 0, failed = 0, total = 0;
  try {
    await ensureScheduleChangeTables();
    const from = new Date(getEasternDayBounds(SEASON_SYNC_START).start.getTime() - 24 * 3600e3), to = new Date(getEasternDayBounds(SEASON_SYNC_END).end.getTime() + SEASON_SYNC_END_PAD_DAYS * 24 * 3600e3);
    const pats = SEASON_SYNC_PROGRAMS.map(p => '%' + p.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%');
    const ids = (await pool.query(
      `SELECT DISTINCT tid FROM (
         SELECT home_team_id AS tid FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2 AND LOWER(COALESCE(program_name,'')) LIKE ANY($3) AND NOT COALESCE(se_missing,false)
         UNION ALL
         SELECT away_team_id FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2 AND LOWER(COALESCE(program_name,'')) LIKE ANY($3) AND NOT COALESCE(se_missing,false)) x
       WHERE tid IS NOT NULL`, [from, to, pats])).rows.map(r => r.tid);
    total = ids.length;
    console.log(`[roster-sync] (${trigger}) reading ${total} teams`);
    for (const id of ids) {
      try {
        const data = await callSeGraphQLWithRetry(`query Team($id: String!) { team(id: $id) { id players { firstName lastName jerseyNumber profileId rosterStatus } } }`, { id });
        const team = data && data.team;
        if (!team) { failed++; continue; }
        const rows = (team.players || []).filter(x => x && x.profileId != null && (x.firstName || x.lastName));
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('DELETE FROM team_rosters WHERE team_id = $1', [id]);
          for (const x of rows) {
            await client.query(
              `INSERT INTO team_rosters (team_id, profile_id, name, jersey, status) VALUES ($1,$2,$3,$4,$5)
               ON CONFLICT (team_id, profile_id) DO UPDATE SET name = EXCLUDED.name, jersey = EXCLUDED.jersey, status = EXCLUDED.status, synced_at = now()`,
              [id, String(x.profileId), ((x.firstName || '') + ' ' + (x.lastName || '')).trim(), x.jerseyNumber == null || x.jerseyNumber === '' ? null : String(x.jerseyNumber), x.rosterStatus || null]);
          }
          await client.query('COMMIT');
        } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
        teamsRead++; players += rows.length;
      } catch (err) { failed++; console.warn('[roster-sync] team', id, 'failed:', err.message); }
      await seSleep(250);
    }
    console.log(`[roster-sync] Done in ${Math.round((Date.now() - startedAt.getTime()) / 1000)}s: ${teamsRead}/${total} teams, ${players} players, ${failed} failed.`);
    await logSyncRun('rosters', trigger, null, null, startedAt, players, failed === 0, failed ? failed + ' of ' + total + ' teams could not be read' : null, { teams: teamsRead, of: total, failed });
    return { teams: teamsRead, players, failed };
  } catch (err) {
    console.error('[roster-sync] failed:', err.message);
    await logSyncRun('rosters', trigger, null, null, startedAt, players, false, err.message);
    return { error: err.message };
  } finally { rosterSyncRunning = false; }
}

async function runDateRangeSync(fromYmd, toYmd, trigger = 'manual-dates') {
  if (seasonSyncRunning) return { skipped: 'already running' };
  seasonSyncRunning = true;
  const startedAt = Date.now();
  const stats = { added: [], changed: [], missing: [], note: null };
  try {
    const readFrom = getEasternDayBounds(fromYmd).start, readTo = getEasternDayBounds(toYmd).end;
    console.log(`[season-sync] (${trigger}) reading ${readFrom.toISOString()} .. ${readTo.toISOString()}`);
    let cursor = readFrom, total = 0, complete = true;
    const seen = new Set();
    while (cursor < readTo) {
      const chunkEnd = new Date(Math.min(cursor.getTime() + 14 * 24 * 60 * 60 * 1000, readTo.getTime()));
      try {
        const r = await runScheduleSyncForRange(cursor, chunkEnd, { ignoreHorizon: true, trackChanges: true, seenIds: seen, stats });
        total += r.syncedCount;
      } catch (err) { complete = false; console.error('[season-sync] chunk failed:', cursor.toISOString(), err.message); }
      cursor = chunkEnd;
    }
    // Games we hold inside these dates that SportsEngine no longer returns (e.g. the game was moved away,
    // or SportsEngine gave it a new id). Same program filter and bad-read guard as the whole-season read.
    if (complete && scheduleExtrasReady) {
      const pats = SEASON_SYNC_PROGRAMS.map(p => '%' + p.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%');
      const known = await pool.query(
        `SELECT game_id, start_time, location_name, game_status, home_team, away_team, division_id, program_name, se_missing,
                EXISTS (SELECT 1 FROM match_report_scores m WHERE m.game_id = c.game_id) AS has_report,
                (SELECT f.reason FROM forfeit_flags f WHERE f.game_id = c.game_id) AS flag
           FROM schedule_games_cache c
          WHERE start_time >= $1 AND start_time <= $2 AND LOWER(COALESCE(program_name,'')) LIKE ANY($3)`,
        [readFrom.toISOString(), readTo.toISOString(), pats]);
      const gone = known.rows.filter(r => !seen.has(r.game_id) && !r.se_missing);
      if (known.rows.length >= 20 && gone.length > known.rows.length * 0.5) {
        stats.note = 'SportsEngine returned far fewer games than we hold for these dates, so nothing was flagged as gone.';
      } else {
        for (const r of gone) {
          await pool.query('UPDATE schedule_games_cache SET se_missing = true, missing_since = now() WHERE game_id = $1', [r.game_id]);
          await pool.query(
            `INSERT INTO schedule_game_changes (game_id, change_types, old_start_time, old_location, old_status, home_team, away_team, division_id, program_name, had_report, had_flag)
             VALUES ($1,'missing',$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [r.game_id, r.start_time, r.location_name, r.game_status, r.home_team, r.away_team, r.division_id, r.program_name, !!r.has_report, r.flag || null]);
          stats.missing.push({ id: r.game_id, home: r.home_team, away: r.away_team, start: r.start_time });
        }
      }
    }
    console.log(`[season-sync] Dates done in ${Math.round((Date.now() - startedAt) / 1000)}s: ${total} games read, ${stats.changed.length} changed, ${stats.added.length} new, ${stats.missing.length} gone${complete ? '' : ' (some chunks failed)'}.`);
    const report = { changed: stats.changed.slice(0, 15), added: stats.added.slice(0, 15), missing: stats.missing.slice(0, 15),
      counts: { changed: stats.changed.length, added: stats.added.length, missing: stats.missing.length }, note: stats.note };
    await logSyncRun('dates', trigger, fromYmd, toYmd, new Date(startedAt), total, complete, null, report);
    return { total, complete };
  } catch (err) {
    console.error('[season-sync] date read failed:', err.message);
    await logSyncRun('dates', trigger, fromYmd, toYmd, new Date(startedAt), null, false, err.message);
    return { error: err.message };
  } finally {
    seasonSyncRunning = false;
  }
}

// Tournament mode's replacement for the rolling sync above: pulls every game
// in the tournament window, past or future, then makes sure new tournament
// teams have kits copied over from their season teams.
async function runTournamentSync() {
  const startedAt = Date.now();
  try {
    const b = tournamentBounds();
    const result = await runScheduleSyncForRange(b.from, b.to, { ignoreHorizon: true });
    console.log(`[tournament-sync] ${result.syncedCount} games synced for ${TOURNAMENT_START}..${TOURNAMENT_END}, in ${Date.now() - startedAt}ms.`);
    try {
      const kitResult = await importSeasonKitsForTournamentTeams();
      if (kitResult.copiedTeams > 0) console.log(`[tournament-sync] Copied season kits to ${kitResult.copiedTeams} tournament team(s).`);
    } catch (kitErr) {
      console.warn('[tournament-sync] Kit import skipped:', kitErr.message);
    }
  } catch (err) {
    console.error('[tournament-sync] Sync error (will retry on next run):', err.message);
  }
}

// ---------------------------------------------------------------------------
// TEAM KITS - the league sets, per team, four kits (home, away, GK primary,
// GK secondary), each with a jersey, shorts and socks color, plus an optional
// photo for each of the three parts. Photos live in a Supabase Storage bucket; the DB stores only the URL.
//
// ENV (only needed for photo upload - colors work without them):
//   SUPABASE_URL          e.g. https://abcd1234.supabase.co
//   SUPABASE_SERVICE_KEY  service_role key (server-side only, never sent to the browser)
//   KIT_IMAGE_BUCKET      (optional) defaults to "team-kits" - create it in
//                         Supabase Storage and mark it PUBLIC.
// ---------------------------------------------------------------------------
const KIT_TYPES = ['home', 'away', 'gk_primary', 'gk_secondary'];
const KIT_PARTS = ['jersey', 'shorts', 'socks']; // each has a color AND an optional photo
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const KIT_IMAGE_BUCKET = process.env.KIT_IMAGE_BUCKET || 'team-kits';
const KIT_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const KIT_IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const OZARK_KIT_EXCLUDED_DIVISIONS = ['6a4e96e46b8d1e01201ee2ce', '6a4e9b904b609600f0e70d42'];

// Manual final-score edits (Match Reports -> Box Score -> Edit final score) leave a trail.
async function ensureScoreEditColumns() {
  try {
    await pool.query(`ALTER TABLE match_report_scores ADD COLUMN IF NOT EXISTS score_edited_by TEXT, ADD COLUMN IF NOT EXISTS score_edited_at TIMESTAMPTZ`);
    // A score an admin enters for a game that has NO submitted match report yet. Deliberately NOT
    // a match_report_scores row: that would count as a submitted report (blocking matchday's
    // report form and counting as a game served for suspensions). Used only until a report exists.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS manual_game_scores (
        game_id TEXT PRIMARY KEY,
        home_score INTEGER NOT NULL,
        away_score INTEGER NOT NULL,
        entered_by TEXT,
        entered_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
  } catch (err) {
    console.error('[match-reports] Could not add score_edited_* columns:', err.message);
  }
}

async function ensureTeamKitsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS team_kits (
        team_id TEXT NOT NULL,
        kit_type TEXT NOT NULL CHECK (kit_type IN ('home','away','gk_primary','gk_secondary')),
        jersey_color TEXT,
        shorts_color TEXT,
        socks_color TEXT,
        image_url TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_by TEXT,
        PRIMARY KEY (team_id, kit_type)
      )
    `);
    // One optional photo each for the jersey, shorts and socks of a kit.
    await pool.query(`
      ALTER TABLE team_kits
        ADD COLUMN IF NOT EXISTS jersey_image_url TEXT,
        ADD COLUMN IF NOT EXISTS shorts_image_url TEXT,
        ADD COLUMN IF NOT EXISTS socks_image_url TEXT
    `);
    // One livestream link per team (shown on the public team page). Kept by team id, so it carries across seasons.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS team_livestreams (
        team_id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_by TEXT
      )
    `);
  } catch (err) {
    console.error('[kits] Could not ensure team_kits table exists:', err.message);
  }
}

// Which kit each PART (jersey / shorts / socks) of each team wears in a
// specific game, set by an admin from the Match Reports "Kits" window - so a
// team can wear its Home jersey with Away socks, a GK can wear the Primary
// jersey with Secondary shorts, etc. A NULL part = default (home team: Home,
// away team: Away, goalkeepers: GK Primary).
const OUT_KIT_VALUES = ['home', 'away'];
const GK_KIT_VALUES = ['gk_primary', 'gk_secondary'];
const ASSIGNMENT_FIELDS = [
  ['out_jersey', OUT_KIT_VALUES], ['out_shorts', OUT_KIT_VALUES], ['out_socks', OUT_KIT_VALUES],
  ['gk_jersey', GK_KIT_VALUES], ['gk_shorts', GK_KIT_VALUES], ['gk_socks', GK_KIT_VALUES],
];
async function ensureGameKitAssignmentsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS game_kit_assignments (
        game_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        outfield_kit TEXT,
        gk_kit TEXT,
        set_by TEXT,
        set_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (game_id, team_id)
      )
    `);
    await pool.query(`
      ALTER TABLE game_kit_assignments
        ADD COLUMN IF NOT EXISTS out_jersey TEXT, ADD COLUMN IF NOT EXISTS out_shorts TEXT, ADD COLUMN IF NOT EXISTS out_socks TEXT,
        ADD COLUMN IF NOT EXISTS gk_jersey TEXT, ADD COLUMN IF NOT EXISTS gk_shorts TEXT, ADD COLUMN IF NOT EXISTS gk_socks TEXT
    `);
    // One-time carry-over from the earlier whole-kit version (outfield_kit /
    // gk_kit): applies the old single choice to all three parts, then the old
    // columns are never written again (see the POST handler).
    await pool.query(`
      UPDATE game_kit_assignments SET out_jersey = outfield_kit, out_shorts = outfield_kit, out_socks = outfield_kit
      WHERE outfield_kit IS NOT NULL AND out_jersey IS NULL AND out_shorts IS NULL AND out_socks IS NULL
    `);
    await pool.query(`
      UPDATE game_kit_assignments SET gk_jersey = gk_kit, gk_shorts = gk_kit, gk_socks = gk_kit
      WHERE gk_kit IS NOT NULL AND gk_jersey IS NULL AND gk_shorts IS NULL AND gk_socks IS NULL
    `);
    await pool.query(`ALTER TABLE game_kit_assignments DROP CONSTRAINT IF EXISTS game_kit_assignments_outfield_kit_check`);
    await pool.query(`ALTER TABLE game_kit_assignments DROP CONSTRAINT IF EXISTS game_kit_assignments_gk_kit_check`);
  } catch (err) {
    console.error('[kits] Could not ensure game_kit_assignments table exists:', err.message);
  }
}

// Full team list for the Kits page. Prefers division_team_list.json (every
// team in the league, even ones with no games cached yet) when it is deployed
// next to this file; always merged with teams seen in schedule_games_cache.
let kitTeamListFromFile = null;
function loadKitTeamListFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'division_team_list.json'), 'utf8'));
    const out = [];
    for (const d of raw) {
      for (const t of (d.teams || [])) {
        out.push({ team_id: t.id, team_name: t.name, division_id: d.division_id, gender: d.gender || null });
      }
    }
    kitTeamListFromFile = out;
  } catch (e) {
    kitTeamListFromFile = [];
    console.warn('[kits] division_team_list.json not found next to admin_server.js - Kits page will only list teams found in the schedule cache.');
  }
}

function groupKitRows(rows) {
  const byTeam = {};
  for (const r of rows) {
    (byTeam[r.team_id] = byTeam[r.team_id] || {})[r.kit_type] = {
      jersey_color: r.jersey_color, shorts_color: r.shorts_color, socks_color: r.socks_color,
      jersey_image_url: r.jersey_image_url, shorts_image_url: r.shorts_image_url, socks_image_url: r.socks_image_url,
    };
  }
  return byTeam;
}

// ---------------------------------------------------------------------------
// TOURNAMENT MODE helpers (see the TOURNAMENT_MODE comment near the top).
// ---------------------------------------------------------------------------

// First instant of the first tournament day through the last instant of the
// last tournament day, as Eastern calendar days (same convention as the rest
// of this app).
function tournamentBounds() {
  return { from: getEasternDayBounds(TOURNAMENT_START).start, to: getEasternDayBounds(TOURNAMENT_END).end };
}

// Regular-season program names (current season). Regular mode's Team Kits page lists only
// teams that play in these programs. Override with CURRENT_SEASON_NAMES (comma-separated).
const CURRENT_SEASON_NAMES = (process.env.CURRENT_SEASON_NAMES || 'College Club Soccer - Men FA 2026,College Club Soccer - Women FA 2026')
  .split(',').map(s => s.trim()).filter(Boolean);
function currentSeasonPatterns() {
  return CURRENT_SEASON_NAMES.map(n => '%' + n.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%');
}

// ---- Season grouping for the Team Kits page ----
// Men's and women's programs of the SAME season are one group (e.g. "College Club Soccer - Men FA
// 2026" + "... Women FA 2026" = "Fall 2026"; "2026 National Tournament Men/Women" = one
// tournament). The year stays in the key, so next fall or a new tournament is a separate group.
function seasonGroupOf(programName) {
  const raw = String(programName || '').trim();
  const stripped = raw.replace(/\b(women|men)(?:'s|s)?\b/gi, ' ').replace(/\s+/g, ' ').replace(/\s*-\s*(?=-|$)/g, '').trim();
  const key = stripped.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const year = (raw.match(/\b(20\d{2})\b/) || [])[1] || '';
  let label = stripped.replace(/^\s*[-–]\s*|\s*[-–]\s*$/g, '');
  const fa = raw.match(/\b(FA|FALL)\b/i), sp = raw.match(/\b(SP|SPRING)\b/i);
  const tourney = TOURNAMENT_SEASON_NAMES.some(n => raw.toLowerCase().includes(n.toLowerCase()));
  if (!tourney && year && fa) label = year + ' Fall';
  else if (!tourney && year && sp) label = year + ' Spring';
  else if (year && !label.startsWith(year)) label = year + ' ' + label.replace(year, '').replace(/\s+/g, ' ').trim(); // year first
  return { key, label: label || raw, year, tournament: tourney };
}

// Short season code for a program name: FA26, SP27, NAT26 ...
function seasonCodeOf(programName) {
  const raw = String(programName || '');
  if (!raw) return '';
  const yy = ((raw.match(/\b(20\d{2})\b/) || [])[1] || '').slice(2);
  let pre;
  if (/national/i.test(raw)) pre = 'NAT';
  else if (/\b(FA|FALL)\b/i.test(raw)) pre = 'FA';
  else if (/\b(SP|SPRING)\b/i.test(raw)) pre = 'SP';
  else if (/\b(WI|WINTER)\b/i.test(raw)) pre = 'WI';
  else if (/\b(SU|SUMMER)\b/i.test(raw)) pre = 'SU';
  else pre = raw.replace(/\b(women|men)(?:'s|s)?\b/gi, ' ').replace(/[^A-Za-z ]/g, ' ').split(/\s+/).filter(Boolean).map(w => w[0]).join('').toUpperCase().slice(0, 4);
  return pre + yy;
}

// All seasons found in the schedule cache (cached 60s). Each has `programs` = the exact program names.
let seasonGroupsCache = { at: 0, groups: null };
async function getSeasonGroups() {
  if (seasonGroupsCache.groups && Date.now() - seasonGroupsCache.at < 60000) return seasonGroupsCache.groups;
  const progRows = await pool.query("SELECT DISTINCT program_name FROM schedule_games_cache WHERE program_name IS NOT NULL AND program_name <> ''");
  const map = new Map();
  for (const r of progRows.rows) {
    const g = seasonGroupOf(r.program_name);
    if (!map.has(g.key)) map.set(g.key, { ...g, code: seasonCodeOf(r.program_name), programs: [] });
    map.get(g.key).programs.push(r.program_name);
  }
  const groups = [...map.values()].sort((x, y) => (y.year || '').localeCompare(x.year || '') || x.label.localeCompare(y.label));
  seasonGroupsCache = { at: Date.now(), groups };
  return groups;
}
// The season the admin console shows: the requested one, else this deployment's default
// (tournament mode -> the current tournament, regular mode -> the current season).
async function resolveSeason(key) {
  const groups = await getSeasonGroups();
  const lc = (v) => String(v || '').toLowerCase();
  const has = (g, names) => g.programs.some(p => names.some(n => lc(p).includes(lc(n))));
  let sel = key ? groups.find(g => g.key === key) : null;
  if (!sel) {
    sel = TOURNAMENT_MODE ? groups.find(g => has(g, TOURNAMENT_SEASON_NAMES)) : groups.find(g => has(g, CURRENT_SEASON_NAMES));
    sel = sel || groups.find(g => !g.tournament) || groups[0] || null;
  }
  return {
    groups, sel,
    // The tournament this deployment is running (tier/exclusion rules and date bounds apply).
    currentTournament: !!(TOURNAMENT_MODE && sel && has(sel, TOURNAMENT_SEASON_NAMES)),
  };
}

// LIKE patterns for the tournament season names (see TOURNAMENT_SEASON_NAMES).
// Used as:  LOWER(COALESCE(program_name, '')) LIKE ANY($n)  with this array as $n.
function tournamentProgramPatterns() {
  return TOURNAMENT_SEASON_NAMES.map(n => '%' + n.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%');
}

// [{ date: '2026-11-11', label: 'Wed' }, ...] for every day START..END inclusive.
function tournamentDays() {
  const [y1, m1, d1] = TOURNAMENT_START.split('-').map(Number);
  const [y2, m2, d2] = TOURNAMENT_END.split('-').map(Number);
  const out = [];
  const end = Date.UTC(y2, m2 - 1, d2, 12);
  for (let t = Date.UTC(y1, m1 - 1, d1, 12); t <= end && out.length < 31; t += 24 * 60 * 60 * 1000) {
    const dt = new Date(t);
    out.push({ date: dt.toISOString().slice(0, 10), label: dt.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }) });
  }
  return out;
}

// Injects the tournament settings into a page so its script can read
// window.TOURNAMENT_CONFIG (only ever called in tournament mode).
function injectTournamentConfig(html) {
  const cfg = {
    name: TOURNAMENT_NAME,
    start: TOURNAMENT_START,
    end: TOURNAMENT_END,
    days: tournamentDays(),
    tiers: { Men: ['Gold', 'Silver', 'Bronze'], Women: ['Gold', 'Silver'] },
  };
  const json = JSON.stringify(cfg).replace(/</g, '\\u003c');
  return html.replace('</head>', `<script>window.TOURNAMENT_CONFIG = ${json};</script></head>`);
}

async function ensureTournamentTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS tournament_division_tiers (
        division_id TEXT PRIMARY KEY,
        tier TEXT NOT NULL CHECK (tier IN ('Gold','Silver','Bronze','Excluded')),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_by TEXT
      )
    `);
  } catch (err) {
    console.error('[tournament] Could not ensure tournament_division_tiers table exists:', err.message);
  }
  // Known tournament divisions (SportsEngine division ID -> tier). Inserted only
  // if the division has no tier yet, so anything changed on the Tournament Setup
  // page is never overwritten.
  const KNOWN_TIERS = [
    ['6ad01142a001fc44c0b7bc69', 'Gold'],   // Men Gold
    ['6ad011420f1fad0c0d0ab9d3', 'Silver'], // Men Silver
    ['6ad01142c0a37291f3200d03', 'Bronze'], // Men Bronze
    ['6ad10be2fe14fed213609c04', 'Gold'],   // Women Gold
    ['6ad10be26a5ea55008763ae3', 'Silver'], // Women Silver
  ];
  try {
    for (const [id, tier] of KNOWN_TIERS) {
      await pool.query(
        `INSERT INTO tournament_division_tiers (division_id, tier, updated_by) VALUES ($1, $2, 'preset') ON CONFLICT (division_id) DO NOTHING`,
        [id, tier]);
    }
  } catch (err) {
    console.error('[tournament] Could not seed known division tiers:', err.message);
  }
  // Which group (A, B, C...) each team is in, per division, for the public Nationals Live page.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS tournament_groups (
        division_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        grp TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_by TEXT,
        PRIMARY KEY (division_id, team_id)
      )
    `);
  } catch (err) {
    console.error('[tournament] Could not ensure tournament_groups table exists:', err.message);
  }
  // Draft / Live switch for each game's score on the public Nationals Live
  // page: a game's score is shown publicly only while published = true.
  // Absent row = draft.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS tournament_score_visibility (
        game_id TEXT PRIMARY KEY,
        published BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_by TEXT
      )
    `);
  } catch (err) {
    console.error('[tournament] Could not ensure tournament_score_visibility table exists:', err.message);
  }
  // Manually entered (rolled-over) suspensions live in the existing
  // suspensions table, so matchday's suspended-player flag, its check-in block
  // and the games-served countdown all work on them with no further changes.
  // source/note/created_by mark and describe the manual rows.
  try {
    await pool.query(`ALTER TABLE suspensions ADD COLUMN IF NOT EXISTS source TEXT, ADD COLUMN IF NOT EXISTS note TEXT, ADD COLUMN IF NOT EXISTS created_by TEXT`);
  } catch (err) {
    console.error('[tournament] Could not add source/note columns to suspensions:', err.message);
  }
  // A rolled-over suspension has no match-report entry behind it.
  for (const col of ['entry_id', 'standard_games', 'games_suspended']) {
    try { await pool.query(`ALTER TABLE suspensions ALTER COLUMN ${col} DROP NOT NULL`); }
    catch (err) { /* column may not exist or already be nullable - fine */ }
  }
}

// Suggested groups for one division from its games: the same rule the public page falls back to.
// Group stage = all but the trailing knockout games (6 games per 4-team group; knockout is 7 or 3 games);
// groups = sets of teams that play each other; lettered by earliest kickoff.
function suggestGroupsForDivision(games) {
  const fnum = f => /stadium/i.test(f || '') ? 0 : Number((String(f || '').match(/(\d+)\s*$/) || String(f || '').match(/(\d+)/) || [0, 999])[1]);
  const gs = [...games].sort((x, y) => new Date(x.start_time) - new Date(y.start_time) || fnum(x.location_name) - fnum(y.location_name));
  const n = gs.length; let koN = 0;
  if (n % 6 === 1) koN = 7; else if (n % 6 === 3) koN = 3; else if (n % 6 !== 0) koN = n % 6 >= 3 ? n % 6 : 0;
  const grp = gs.slice(0, n - koN);
  const parent = {}; const find = x => parent[x] === x ? x : (parent[x] = find(parent[x]));
  for (const g of grp) {
    if (!g.home_team_id || !g.away_team_id) continue;
    for (const k of [g.home_team_id, g.away_team_id]) if (!(k in parent)) parent[k] = k;
    parent[find(g.home_team_id)] = find(g.away_team_id);
  }
  const comps = {};
  for (const g of grp) if (g.home_team_id && g.away_team_id) (comps[find(g.home_team_id)] ||= []).push(g);
  const out = {};
  Object.values(comps).sort((x, y) => new Date(x[0].start_time) - new Date(y[0].start_time) || fnum(x[0].location_name) - fnum(y[0].location_name))
    .forEach((cg, i) => { const letter = String.fromCharCode(65 + i); for (const g of cg) { out[g.home_team_id] = letter; out[g.away_team_id] = letter; } });
  return out;
}

async function loadTournamentTierMap() {
  const r = await pool.query('SELECT division_id, tier FROM tournament_division_tiers');
  return new Map(r.rows.map(x => [x.division_id, x.tier]));
}

// "Stanford" and "stanford " and "Stanford." all match; gender keeps the men's
// and women's teams of the same school apart.
function normTeamKey(name, gender) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + '|' + (gender || '');
}

// Every team with a game in the tournament window (excluding divisions marked
// Excluded and Ozark), with its division's tier.
async function getTournamentTeams() {
  const b = tournamentBounds();
  const [teamsResult, tiers] = await Promise.all([
    pool.query(`
      SELECT team_id, MAX(team_name) AS team_name, MAX(gender) AS gender, MAX(division_id) AS division_id FROM (
        SELECT home_team_id AS team_id, home_team AS team_name, gender, division_id FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2 AND LOWER(COALESCE(program_name, '')) LIKE ANY($3)
        UNION ALL
        SELECT away_team_id, away_team, gender, division_id FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2 AND LOWER(COALESCE(program_name, '')) LIKE ANY($3)
      ) t WHERE team_id IS NOT NULL GROUP BY team_id`, [b.from.toISOString(), b.to.toISOString(), tournamentProgramPatterns()]),
    loadTournamentTierMap(),
  ]);
  return teamsResult.rows
    .filter(t => tiers.get(t.division_id) !== 'Excluded' && !OZARK_KIT_EXCLUDED_DIVISIONS.includes(t.division_id))
    .map(t => ({ ...t, tier: tiers.get(t.division_id) || null }));
}

// Tournament teams have new team IDs, so they start with no kits. This copies
// the kit rows (colors + photo URLs) of the same-named, same-gender season
// team onto any tournament team that has no kit rows of its own yet. Safe to
// run repeatedly: a team that already has kit rows is never touched.
async function importSeasonKitsForTournamentTeams() {
  const tTeams = await getTournamentTeams();
  const summary = { tournamentTeams: tTeams.length, alreadyHadKits: 0, copiedTeams: 0, copiedKits: 0, noSeasonKits: [] };
  if (!tTeams.length) return summary;
  const tIds = tTeams.map(t => t.team_id);
  const own = await pool.query('SELECT DISTINCT team_id FROM team_kits WHERE team_id = ANY($1)', [tIds]);
  const hasOwn = new Set(own.rows.map(r => r.team_id));
  summary.alreadyHadKits = hasOwn.size;
  const needing = tTeams.filter(t => !hasOwn.has(t.team_id));
  if (!needing.length) return summary;

  // Every other team the system has ever seen, keyed by name + gender.
  const seasonResult = await pool.query(`
    SELECT DISTINCT team_id, team_name, gender FROM (
      SELECT home_team_id AS team_id, home_team AS team_name, gender FROM schedule_games_cache
      UNION SELECT away_team_id, away_team, gender FROM schedule_games_cache
    ) t WHERE team_id IS NOT NULL AND team_id <> ALL($1)`, [tIds]);
  const idsByKey = new Map();
  const addCandidate = (id, name, gender) => {
    if (!id || tIds.includes(id)) return;
    const k = normTeamKey(name, gender);
    if (!idsByKey.has(k)) idsByKey.set(k, new Set());
    idsByKey.get(k).add(id);
  };
  seasonResult.rows.forEach(r => addCandidate(r.team_id, r.team_name, r.gender));
  (kitTeamListFromFile || []).forEach(t => addCandidate(t.team_id, t.team_name, t.gender));

  const candidateIds = [...new Set([...idsByKey.values()].flatMap(s => [...s]))];
  const kitResult = candidateIds.length
    ? await pool.query('SELECT * FROM team_kits WHERE team_id = ANY($1)', [candidateIds])
    : { rows: [] };
  const kitRowsByTeam = new Map();
  for (const r of kitResult.rows) {
    if (!kitRowsByTeam.has(r.team_id)) kitRowsByTeam.set(r.team_id, []);
    kitRowsByTeam.get(r.team_id).push(r);
  }

  for (const t of needing) {
    const candidates = [...(idsByKey.get(normTeamKey(t.team_name, t.gender)) || [])].filter(id => kitRowsByTeam.has(id));
    if (!candidates.length) { summary.noSeasonKits.push(t.team_name + (t.gender ? ` (${t.gender})` : '')); continue; }
    // If several season teams share the name, use the one with the most kits
    // set up (then the most recently edited).
    candidates.sort((a, b) => {
      const ra = kitRowsByTeam.get(a), rb = kitRowsByTeam.get(b);
      if (rb.length !== ra.length) return rb.length - ra.length;
      const ta = Math.max(...ra.map(r => new Date(r.updated_at).getTime()));
      const tb = Math.max(...rb.map(r => new Date(r.updated_at).getTime()));
      return tb - ta;
    });
    for (const r of kitRowsByTeam.get(candidates[0])) {
      await pool.query(
        `INSERT INTO team_kits (team_id, kit_type, jersey_color, shorts_color, socks_color, jersey_image_url, shorts_image_url, socks_image_url, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'season kit import')
         ON CONFLICT (team_id, kit_type) DO NOTHING`,
        [t.team_id, r.kit_type, r.jersey_color, r.shorts_color, r.socks_color, r.jersey_image_url, r.shorts_image_url, r.socks_image_url]
      );
      summary.copiedKits++;
    }
    summary.copiedTeams++;
  }
  return summary;
}

// A photo can now be referenced by more than one team (season kits are copied
// to tournament teams by URL), so a stored file is only deleted once no kit
// row points at it any more.
async function deleteKitImageIfUnused(imageUrl) {
  const storagePath = kitStoragePathFromUrl(imageUrl);
  if (!storagePath) return;
  const still = await pool.query(
    'SELECT 1 FROM team_kits WHERE jersey_image_url = $1 OR shorts_image_url = $1 OR socks_image_url = $1 LIMIT 1', [imageUrl]);
  if (still.rowCount > 0) return;
  await supabaseStorageRequest('DELETE', storagePath);
}

function readJsonBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { reject(Object.assign(new Error('Request body too large'), { statusCode: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

function supabaseStorageRequest(method, storagePath, bodyBuf, contentType) {
  return new Promise((resolve, reject) => {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
      return reject(new Error('Photo upload is not configured: set SUPABASE_URL and SUPABASE_SERVICE_KEY on the admin app.'));
    }
    const u = new URL(`${SUPABASE_URL}/storage/v1/object/${KIT_IMAGE_BUCKET}/${storagePath}`);
    const headers = { Authorization: 'Bearer ' + SUPABASE_SERVICE_KEY, apikey: SUPABASE_SERVICE_KEY };
    if (bodyBuf) { headers['Content-Type'] = contentType; headers['Content-Length'] = bodyBuf.length; headers['x-upsert'] = 'true'; }
    const r = https.request({ hostname: u.hostname, path: u.pathname, method, headers }, (resp) => {
      let data = '';
      resp.on('data', (c) => (data += c));
      resp.on('end', () => {
        if (resp.statusCode >= 200 && resp.statusCode < 300) return resolve(data);
        reject(new Error(`Supabase Storage ${method} failed (${resp.statusCode}): ${data.slice(0, 200)}`));
      });
    });
    r.on('error', reject);
    r.setTimeout(20000, () => { r.destroy(); reject(new Error('Timed out talking to Supabase Storage (20s).')); });
    if (bodyBuf) r.write(bodyBuf);
    r.end();
  });
}

function kitPublicUrl(storagePath) {
  return `${SUPABASE_URL}/storage/v1/object/public/${KIT_IMAGE_BUCKET}/${storagePath}`;
}
function kitStoragePathFromUrl(url) {
  const marker = `/storage/v1/object/public/${KIT_IMAGE_BUCKET}/`;
  const i = url ? url.indexOf(marker) : -1;
  return i === -1 ? null : url.slice(i + marker.length);
}

const HTML_FILE = path.join(__dirname, 'misconduct.html');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const cookies = parseCookies(req);

  // GET /oauth/login — start the flow, with a CSRF-protecting state param
  if (req.method === 'GET' && url.pathname === '/oauth/login') {
    if (!REDIRECT_URI) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end('ADMIN_BASE_URL is not configured on the server.');
    }
    const state = crypto.randomBytes(16).toString('hex');
    setCookie(res, 'oauth_state', state, { maxAgeSeconds: 600 }); // 10 min to complete login

    const authorizeUrl = 'https://user.sportsengine.com/oauth/authorize?' + new URLSearchParams({
      client_id: SE_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      state,
    }).toString();

    res.writeHead(302, { Location: authorizeUrl });
    return res.end();
  }

  // GET /oauth/callback — SportsEngine redirects here after login
  if (req.method === 'GET' && url.pathname === '/oauth/callback') {
    const code = url.searchParams.get('code');
    const returnedState = url.searchParams.get('state');
    const expectedState = cookies.oauth_state;
    clearCookie(res, 'oauth_state');

    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Missing authorization code.');
    }

    // If the state doesn't match, this wasn't initiated through our own
    // /oauth/login (e.g. someone visited the authorize URL directly, in
    // Postman, to manually get a code/token for the stat-tracking or
    // matchday apps - both of which use a manually-refreshed shared token
    // rather than live per-user login). Rather than reject this outright,
    // just display the code - the same role Postman's oauth.pstmn.io
    // testing page normally plays. This lets ONE registered redirect URI
    // (SportsEngine only allows one) serve both purposes: real admin
    // console logins, and manual token generation for the other two apps.
    if (!returnedState || returnedState !== expectedState) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`
        <!DOCTYPE html><html><body style="font-family: -apple-system, sans-serif; padding: 40px; max-width: 600px; margin: 0 auto;">
          <h2>Authorization Code</h2>
          <p>This wasn't a real admin console login attempt (no matching login session), so here's the raw code instead — for manually generating a token in Postman for the stat-tracking or matchday apps.</p>
          <p style="background:#f4f6fa; padding:14px; border-radius:8px; word-break:break-all; font-family:monospace;">${code}</p>
          <p style="color:#888; font-size:13px;">This code expires quickly — copy it and complete the token exchange in Postman right away.</p>
        </body></html>
      `);
    }

    try {
      const tokenData = await exchangeCodeForToken(code);
      const seTokenExpiresAt = new Date(Date.now() + (tokenData.expires_in || 1800) * 1000);
      const identity = await fetchIdentity(tokenData.access_token);
      // Merge the actual access token into the shape hasOrgAdminRole/createSession expect
      identity.result.user.authentication.access_token = tokenData.access_token;

      if (!hasOrgAdminRole(identity)) {
        res.writeHead(403, { 'Content-Type': 'text/html' });
        return res.end('<h2>Not authorized</h2><p>Your SportsEngine account does not have admin access to this organization.</p>');
      }

      const sessionId = await createSession(identity, seTokenExpiresAt);
      setCookie(res, 'admin_session', sessionId, { maxAgeSeconds: SESSION_LIFETIME_MS / 1000 });
      res.writeHead(302, { Location: '/' });
      return res.end();
    } catch (err) {
      console.error('[oauth/callback] Error:', err.message);
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end('Login failed: ' + err.message);
    }
  }

  // GET /oauth/logout
  if (req.method === 'GET' && url.pathname === '/oauth/logout') {
    await destroySession(cookies.admin_session);
    clearCookie(res, 'admin_session');
    res.writeHead(302, { Location: '/oauth/login' });
    return res.end();
  }

  // GET /api/whoami — proves the whole login chain works end to end
  if (req.method === 'GET' && url.pathname === '/api/whoami') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ name: session.name, email: session.email, seUserId: session.se_user_id }));
  }

  // ---- Tournament mode API (404 in the regular deployment) ------------------
  if (TOURNAMENT_MODE && url.pathname.startsWith('/api/tournament/')) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const sendJson = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      const b = tournamentBounds();
      const fromIso = b.from.toISOString();
      const toIso = b.to.toISOString();

      // GET /api/tournament/divisions - every division that has a game in the
      // tournament dates, with the tier an admin assigned (if any). This is how
      // division IDs get picked up: they appear here as soon as SportsEngine
      // games for them are synced.
      if (req.method === 'GET' && url.pathname === '/api/tournament/divisions') {
        const patterns = tournamentProgramPatterns();
        const [divResult, divTeamsResult, programsResult, tiers] = await Promise.all([
          pool.query(`
            SELECT division_id, MAX(gender) AS gender, COUNT(*) AS games, MIN(start_time) AS first_game
            FROM schedule_games_cache
            WHERE start_time >= $1 AND start_time <= $2 AND division_id IS NOT NULL
              AND LOWER(COALESCE(program_name, '')) LIKE ANY($3)
            GROUP BY division_id ORDER BY MAX(gender), division_id`, [fromIso, toIso, patterns]),
          pool.query(`
            SELECT DISTINCT division_id, team FROM (
              SELECT division_id, home_team AS team FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2 AND LOWER(COALESCE(program_name, '')) LIKE ANY($3)
              UNION ALL
              SELECT division_id, away_team FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2 AND LOWER(COALESCE(program_name, '')) LIKE ANY($3)
            ) t WHERE division_id IS NOT NULL AND team IS NOT NULL ORDER BY team`, [fromIso, toIso, patterns]),
          // Every season/program name found on these dates and whether it is
          // counted - lets the setup page show why a game is (not) included.
          pool.query(`
            SELECT program_name, COUNT(*) AS games, BOOL_OR(LOWER(COALESCE(program_name, '')) LIKE ANY($3)) AS matched
            FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2
            GROUP BY program_name ORDER BY BOOL_OR(LOWER(COALESCE(program_name, '')) LIKE ANY($3)) DESC, COUNT(*) DESC`, [fromIso, toIso, patterns]),
          loadTournamentTierMap(),
        ]);
        const sampleByDivision = new Map();
        for (const r of divTeamsResult.rows) {
          if (!sampleByDivision.has(r.division_id)) sampleByDivision.set(r.division_id, []);
          const arr = sampleByDivision.get(r.division_id);
          if (arr.length < 6) arr.push(r.team);
        }
        const divisions = divResult.rows
          .filter(d => !OZARK_KIT_EXCLUDED_DIVISIONS.includes(d.division_id))
          .map(d => ({
            division_id: d.division_id,
            gender: d.gender || null,
            games: parseInt(d.games, 10),
            first_game: d.first_game,
            sample_teams: sampleByDivision.get(d.division_id) || [],
            season_name: (DIVISION_LOOKUP[d.division_id] && DIVISION_LOOKUP[d.division_id].name) || null,
            tier: tiers.get(d.division_id) || null,
          }));
        return sendJson(200, {
          divisions,
          season_names: TOURNAMENT_SEASON_NAMES,
          programs_in_window: programsResult.rows.map(r => ({ name: r.program_name, games: parseInt(r.games, 10), matched: !!r.matched })),
        });
      }

      // PUT /api/tournament/divisions/:divisionId  Body: { tier: 'Gold'|'Silver'|'Bronze'|'Excluded'|null }
      const tierMatch = url.pathname.match(/^\/api\/tournament\/divisions\/([^/]+)$/);
      if (req.method === 'PUT' && tierMatch) {
        const divisionId = decodeURIComponent(tierMatch[1]);
        const payload = await readJsonBody(req, 4 * 1024);
        const tier = payload.tier || null;
        if (tier !== null && !TOURNAMENT_TIER_VALUES.includes(tier)) return sendJson(400, { error: 'Tier must be Gold, Silver, Bronze or Excluded.' });
        if (tier === null) {
          await pool.query('DELETE FROM tournament_division_tiers WHERE division_id = $1', [divisionId]);
        } else {
          await pool.query(
            `INSERT INTO tournament_division_tiers (division_id, tier, updated_by) VALUES ($1, $2, $3)
             ON CONFLICT (division_id) DO UPDATE SET tier = EXCLUDED.tier, updated_at = now(), updated_by = EXCLUDED.updated_by`,
            [divisionId, tier, session.name || null]);
        }
        return sendJson(200, { success: true });
      }

      // GET /api/tournament/teams - tournament teams (for the suspension form).
      if (req.method === 'GET' && url.pathname === '/api/tournament/teams') {
        const teams = (await getTournamentTeams()).sort((a, b) => (a.team_name || '').localeCompare(b.team_name || ''));
        return sendJson(200, { teams });
      }

      // GET /api/tournament/roster?teamId= - the SportsEngine roster (players
      // and staff, with their profile IDs) for one tournament team, so the
      // suspension can be tied to the right person.
      if (req.method === 'GET' && url.pathname === '/api/tournament/roster') {
        const teamId = url.searchParams.get('teamId');
        if (!teamId) return sendJson(400, { error: 'teamId is required' });
        const data = await callSeGraphQLWithRetry(`
          query Team($id: String!) {
            team(id: $id) {
              id name
              players { firstName lastName jerseyNumber profileId }
              staff { firstName lastName profileId title }
            }
          }`, { id: teamId });
        const team = data.team || {};
        const people = [
          ...(team.players || []).map(p => ({ profile_id: p.profileId, name: `${p.firstName || ''} ${p.lastName || ''}`.trim(), role: 'Player', jersey: p.jerseyNumber || null })),
          ...(team.staff || []).map(s => ({ profile_id: s.profileId, name: `${s.firstName || ''} ${s.lastName || ''}`.trim(), role: s.title || 'Staff', jersey: null })),
        ].filter(p => p.profile_id && p.name).sort((a, c) => a.name.localeCompare(c.name));
        return sendJson(200, { people });
      }

      // GET /api/tournament/suspensions - the manually entered rollover
      // suspensions, with games served so far (same countdown matchday uses:
      // submitted match reports for that team after the suspension started).
      if (req.method === 'GET' && url.pathname === '/api/tournament/suspensions') {
        const r = await pool.query(`
          SELECT s.id, s.profile_id, s.team_id, s.team_name, s.player_name, s.games_suspended, s.note, s.created_at, s.created_by,
            (SELECT COUNT(*) FROM match_report_scores mrs
              WHERE (mrs.team1_id = s.team_id OR mrs.team2_id = s.team_id)
              AND mrs.game_date > s.issued_from_game_date AND mrs.game_date < now()) AS games_served
          FROM suspensions s WHERE s.source = 'tournament_rollover'
          ORDER BY s.team_name, s.player_name`);
        const suspensions = r.rows.map(x => {
          const served = Math.min(parseInt(x.games_served, 10), x.games_suspended);
          return { ...x, games_served: served, games_remaining: Math.max(x.games_suspended - served, 0) };
        });
        return sendJson(200, { suspensions });
      }

      // POST /api/tournament/suspensions
      // Body: { team_id, team_name, player_name, profile_id, games_remaining, note }
      // games_remaining = how many games the player still has to sit out, counting
      // from the start of the tournament (or from now, if entered mid-tournament).
      // GET /api/tournament/groups - every Gold/Silver/Bronze division with its teams, the saved group of
      // each team, and a suggestion inferred from the schedule.
      if (req.method === 'GET' && url.pathname === '/api/tournament/groups') {
        const [gamesRes, savedRes, tierMap] = await Promise.all([
          pool.query(
            `SELECT game_id, start_time, location_name, division_id, gender, home_team_id, home_team, away_team_id, away_team
               FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2 AND LOWER(COALESCE(program_name, '')) LIKE ANY($3)`,
            [fromIso, toIso, tournamentProgramPatterns()]),
          pool.query('SELECT division_id, team_id, grp FROM tournament_groups'),
          loadTournamentTierMap(),
        ]);
        const saved = {};
        for (const r of savedRes.rows) (saved[r.division_id] ||= {})[r.team_id] = r.grp;
        const byDiv = new Map();
        for (const g of gamesRes.rows) { if (!byDiv.has(g.division_id)) byDiv.set(g.division_id, []); byDiv.get(g.division_id).push(g); }
        const divisions = [];
        for (const [divId, games] of byDiv) {
          const tier = tierMap.get(divId);
          if (!tier || tier === 'Excluded') continue;
          const suggested = suggestGroupsForDivision(games);
          const teams = new Map();
          for (const g of games) {
            if (g.home_team_id && !teams.has(g.home_team_id)) teams.set(g.home_team_id, g.home_team);
            if (g.away_team_id && !teams.has(g.away_team_id)) teams.set(g.away_team_id, g.away_team);
          }
          divisions.push({
            division_id: divId, tier, gender: /^w/i.test(games[0].gender || '') ? 'Women' : 'Men', games: games.length,
            teams: [...teams.entries()].map(([id, name]) => ({ team_id: id, team_name: name, grp: (saved[divId] || {})[id] || null, suggested: suggested[id] || null }))
              .sort((a, b) => (a.grp || a.suggested || 'zz').localeCompare(b.grp || b.suggested || 'zz') || String(a.team_name).localeCompare(String(b.team_name))),
          });
        }
        const order = { Men: 0, Women: 1 }, tOrder = { Gold: 0, Silver: 1, Bronze: 2 };
        divisions.sort((a, b) => order[a.gender] - order[b.gender] || tOrder[a.tier] - tOrder[b.tier]);
        return sendJson(200, { divisions });
      }

      // POST /api/tournament/groups {division_id, assignments:[{team_id, grp}]} - replaces that division's groups.
      // An empty grp (or an empty list) leaves a team unassigned; an empty list returns the division to auto mode.
      if (req.method === 'POST' && url.pathname === '/api/tournament/groups') {
        const p = await readJsonBody(req, 100 * 1024);
        if (!p.division_id || !Array.isArray(p.assignments)) return sendJson(400, { error: 'division_id and assignments are required.' });
        const rows = [];
        for (const a of p.assignments) {
          if (!a || !a.team_id) continue;
          const g = String(a.grp || '').trim().toUpperCase();
          if (!g) continue;
          if (!/^[A-Z]$/.test(g)) return sendJson(400, { error: 'Group must be a single letter A-Z.' });
          rows.push([String(a.team_id), g]);
        }
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('DELETE FROM tournament_groups WHERE division_id = $1', [p.division_id]);
          for (const [teamId, g] of rows) {
            await client.query('INSERT INTO tournament_groups (division_id, team_id, grp, updated_by) VALUES ($1, $2, $3, $4)',
              [p.division_id, teamId, g, session.name || session.email || null]);
          }
          await client.query('COMMIT');
        } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
        return sendJson(200, { ok: true, saved: rows.length });
      }

      // POST /api/tournament/score-visibility {gameIds:[...], published:true|false}
      // Switches games' scores between Draft (hidden) and Live (shown on the public page).
      if (req.method === 'POST' && url.pathname === '/api/tournament/score-visibility') {
        const p = await readJsonBody(req, 200 * 1024);
        const ids = Array.isArray(p.gameIds) ? [...new Set(p.gameIds.map(x => String(x)).filter(Boolean))] : [];
        if (!ids.length || ids.length > 1000) return sendJson(400, { error: 'Provide between 1 and 1000 game IDs.' });
        if (typeof p.published !== 'boolean') return sendJson(400, { error: 'published must be true or false.' });
        await pool.query(
          `INSERT INTO tournament_score_visibility (game_id, published, updated_at, updated_by)
           SELECT g, $2, now(), $3 FROM unnest($1::text[]) AS g
           ON CONFLICT (game_id) DO UPDATE SET published = EXCLUDED.published, updated_at = now(), updated_by = EXCLUDED.updated_by`,
          [ids, p.published, session.name || session.email || null]);
        return sendJson(200, { ok: true, updated: ids.length, published: p.published });
      }

      if (req.method === 'POST' && url.pathname === '/api/tournament/suspensions') {
        const p = await readJsonBody(req, 10 * 1024);
        const games = parseInt(p.games_remaining, 10);
        if (!p.team_id || !p.team_name || !p.player_name || !p.profile_id) return sendJson(400, { error: 'Team, player and SportsEngine profile ID are all required.' });
        if (!Number.isInteger(games) || games < 1 || games > 20) return sendJson(400, { error: 'Games remaining must be a whole number from 1 to 20.' });
        // Only someone who is on this team's SportsEngine roster right now can be added.
        const rosterData = await callSeGraphQLWithRetry(`
          query Team($id: String!) {
            team(id: $id) { id players { profileId } staff { profileId } }
          }`, { id: p.team_id });
        const rosterTeam = (rosterData && rosterData.team) || {};
        const onRoster = [...(rosterTeam.players || []), ...(rosterTeam.staff || [])].some(x => String(x.profileId) === String(p.profile_id));
        if (!onRoster) return sendJson(400, { error: p.player_name + ' is not on the ' + p.team_name + ' roster in SportsEngine. Suspensions can only be added to rostered players.' });
        const dup = await pool.query(`SELECT 1 FROM suspensions WHERE source = 'tournament_rollover' AND team_id = $1 AND profile_id = $2`, [p.team_id, String(p.profile_id)]);
        if (dup.rowCount > 0) return sendJson(409, { error: p.player_name + ' already has a rolled-over suspension on this team. Delete it first to re-enter it.' });
        // Games count toward serving only if played AFTER this moment.
        const startMinus = new Date(b.from.getTime() - 1000);
        const issuedFrom = new Date() > startMinus ? new Date() : startMinus;
        await pool.query(
          `INSERT INTO suspensions (profile_id, team_id, team_name, player_name, games_suspended, standard_games, issued_from_game_date, status, source, note, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, $5, $6, 'active', 'tournament_rollover', $7, $8, now())`,
          [String(p.profile_id), p.team_id, p.team_name, p.player_name, games, issuedFrom.toISOString(), (p.note || '').toString().slice(0, 500) || null, session.name || null]);
        return sendJson(200, { success: true });
      }

      // PATCH /api/tournament/suspensions/:id - edit a rolled-over suspension: the TOTAL
      // games to serve, and optionally where counting starts (count_from: 'start' = count
      // every tournament game already played; 'entry' = only games after right now;
      // anything else / omitted = leave as is).
      const susPatchMatch = url.pathname.match(/^\/api\/tournament\/suspensions\/(\d+)$/);
      if (req.method === 'PATCH' && susPatchMatch) {
        const p = await readJsonBody(req, 10 * 1024);
        const games = parseInt(p.games_suspended, 10);
        if (!Number.isInteger(games) || games < 1 || games > 20) return sendJson(400, { error: 'Games to serve must be a whole number from 1 to 20.' });
        const sets = ['games_suspended = $1', 'standard_games = $1'];
        const vals = [games];
        if (p.count_from === 'start') { sets.push(`issued_from_game_date = $${vals.length + 1}`); vals.push(new Date(b.from.getTime() - 1000).toISOString()); }
        else if (p.count_from === 'entry') { sets.push(`issued_from_game_date = $${vals.length + 1}`); vals.push(new Date().toISOString()); }
        if (typeof p.note === 'string') { sets.push(`note = $${vals.length + 1}`); vals.push(p.note.slice(0, 500) || null); }
        vals.push(parseInt(susPatchMatch[1], 10));
        const up = await pool.query(`UPDATE suspensions SET ${sets.join(', ')} WHERE id = $${vals.length} AND source = 'tournament_rollover'`, vals);
        return sendJson(up.rowCount ? 200 : 404, up.rowCount ? { success: true } : { error: 'Not found (only manually entered suspensions can be edited here).' });
      }

      // DELETE /api/tournament/suspensions/:id - only manual rollover rows.
      const susDeleteMatch = url.pathname.match(/^\/api\/tournament\/suspensions\/(\d+)$/);
      if (req.method === 'DELETE' && susDeleteMatch) {
        const del = await pool.query(`DELETE FROM suspensions WHERE id = $1 AND source = 'tournament_rollover'`, [parseInt(susDeleteMatch[1], 10)]);
        return sendJson(del.rowCount ? 200 : 404, del.rowCount ? { success: true } : { error: 'Not found (only manually entered suspensions can be deleted here).' });
      }

      // GET /api/tournament/suspension-candidates - season suspensions that
      // still have games left, matched to the same school's tournament team by
      // name + gender, so a rollover is one click. Remaining games is as of NOW;
      // the admin can change it before adding.
      if (req.method === 'GET' && url.pathname === '/api/tournament/suspension-candidates') {
        const [susResult, tTeams, addedResult] = await Promise.all([
          pool.query(`
            SELECT s.id, s.profile_id, s.team_id, s.team_name, s.player_name,
              COALESCE(s.games_suspended, s.standard_games) AS required,
              (SELECT COUNT(*) FROM match_report_scores mrs
                WHERE (mrs.team1_id = s.team_id OR mrs.team2_id = s.team_id)
                AND mrs.game_date > s.issued_from_game_date AND mrs.game_date < now()) AS served
            FROM suspensions s WHERE s.source IS DISTINCT FROM 'tournament_rollover'`),
          getTournamentTeams(),
          pool.query(`SELECT profile_id FROM suspensions WHERE source = 'tournament_rollover'`),
        ]);
        const addedProfiles = new Set(addedResult.rows.map(r => r.profile_id));
        const open = susResult.rows
          .map(r => ({ ...r, remaining: (r.required || 0) - parseInt(r.served, 10) }))
          .filter(r => r.remaining > 0);
        const seasonTeamIds = [...new Set(open.map(r => r.team_id))];
        const genderByTeam = new Map();
        if (seasonTeamIds.length) {
          const g = await pool.query(`
            SELECT team_id, MAX(gender) AS gender FROM (
              SELECT home_team_id AS team_id, gender FROM schedule_games_cache WHERE home_team_id = ANY($1)
              UNION ALL SELECT away_team_id, gender FROM schedule_games_cache WHERE away_team_id = ANY($1)
            ) t GROUP BY team_id`, [seasonTeamIds]);
          g.rows.forEach(x => genderByTeam.set(x.team_id, x.gender));
        }
        const tByKey = new Map(tTeams.map(t => [normTeamKey(t.team_name, t.gender), t]));
        const candidates = open.map(r => {
          const t = tByKey.get(normTeamKey(r.team_name, genderByTeam.get(r.team_id) || null));
          return {
            profile_id: r.profile_id,
            player_name: r.player_name,
            season_team_name: r.team_name,
            remaining: r.remaining,
            already_added: addedProfiles.has(r.profile_id),
            tournament_team: t ? { team_id: t.team_id, team_name: t.team_name } : null,
          };
        }).sort((a, c) => (a.season_team_name || '').localeCompare(c.season_team_name || '') || (a.player_name || '').localeCompare(c.player_name || ''));
        return sendJson(200, { candidates });
      }

      // POST /api/tournament/import-kits - copy season kits onto tournament
      // teams that have none (also runs automatically after each sync).
      if (req.method === 'POST' && url.pathname === '/api/tournament/import-kits') {
        const summary = await importSeasonKitsForTournamentTeams();
        return sendJson(200, summary);
      }

      return sendJson(404, { error: 'Unknown tournament endpoint' });
    } catch (err) {
      console.error('[api/tournament] Error:', err.message);
      return sendJson(err.statusCode || 500, { error: err.message });
    }
  }

  // GET /api/misconduct/teams — distinct team list, for populating the filter dropdown
  if (req.method === 'GET' && url.pathname === '/api/misconduct/teams') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    try {
      const result = await pool.query(`
        SELECT DISTINCT team_id, team_name FROM match_report_entries
        WHERE event_type IN ('Yellow Card', 'Red Card')
        ORDER BY team_name
      `);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ teams: result.rows }));
    } catch (err) {
      console.error('[api/misconduct/teams] Error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // GET /api/match-reports/filter-options — distinct divisions and teams
  // currently present in match_report_scores, for populating filter
  // dropdowns. Divisions only reflect reports submitted after the
  // division-capture feature was added - older reports have division_id
  // NULL and won't appear here (not backfilled).
  if (req.method === 'GET' && url.pathname === '/api/match-reports/filter-options') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    try {
      // Limited to the selected season's games.
      const fSel = (await resolveSeason(url.searchParams.get('season'))).sel;
      const fProgs = fSel ? fSel.programs.map(p => p.toLowerCase()) : [];
      const inSeason = `game_id IN (SELECT game_id FROM schedule_games_cache WHERE LOWER(COALESCE(program_name, '')) = ANY($1))`;
      const [divisionsResult, teamsResult] = await Promise.all([
        pool.query(`SELECT DISTINCT division_id FROM match_report_scores WHERE division_id IS NOT NULL AND ${inSeason} ORDER BY division_id`, [fProgs]),
        pool.query(`
          SELECT DISTINCT team_id, team_name FROM (
            SELECT team1_id AS team_id, team1_name AS team_name FROM match_report_scores WHERE ${inSeason}
            UNION
            SELECT team2_id AS team_id, team2_name AS team_name FROM match_report_scores WHERE ${inSeason}
          ) t ORDER BY team_name
        `, [fProgs]),
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Same Ozark exclusion as the main /api/match-reports endpoint - it
      // shouldn't even be selectable as a division filter here.
      const OZARK_DIVISION_IDS = ['6a4e96e46b8d1e01201ee2ce', '6a4e9b904b609600f0e70d42'];
      const divisions = divisionsResult.rows
        .filter(d => !OZARK_DIVISION_IDS.includes(d.division_id))
        .map(d => ({
          division_id: d.division_id,
          division_name: (DIVISION_LOOKUP[d.division_id] && DIVISION_LOOKUP[d.division_id].name) || d.division_id,
          gender: (DIVISION_LOOKUP[d.division_id] && DIVISION_LOOKUP[d.division_id].gender) || null,
        })).sort((a, b) => a.division_name.localeCompare(b.division_name) || (a.gender || '').localeCompare(b.gender || ''));
      res.end(JSON.stringify({ divisions, teams: teamsResult.rows }));
    } catch (err) {
      console.error('[api/match-reports/filter-options] Error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // GET /api/match-reports?division=&dateFrom=&dateTo=&team=&gender= —
  // unified list of PAST games: reads from our own local
  // schedule_games_cache (populated only by the explicit "Sync Historical
  // Games" button below, never automatically) and merges in our own
  // submitted report data where it exists. A game with no report yet
  // still appears, with score/YC/RC/incident_report left blank - this is
  // deliberately the ONE view for this page now, not a separate toggle
  // (see conversation).
  if (req.method === 'GET' && url.pathname === '/api/match-reports') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    try {
      const divisionParam = url.searchParams.get('division');
      const divisions = divisionParam ? divisionParam.split(',').filter(Boolean) : [];
      const conferenceParam = url.searchParams.get('conference');
      const conferences = conferenceParam ? conferenceParam.split(',').filter(Boolean) : [];
      const team = url.searchParams.get('team');
      const gender = url.searchParams.get('gender');
      const dateFromParam = url.searchParams.get('dateFrom');
      const dateToParam = url.searchParams.get('dateTo');
      const tierParam = url.searchParams.get('tier'); // tournament mode only: Gold | Silver | Bronze | Unassigned

      // Default to the last 30 days through today (Eastern) if no range
      // given - a full-season fetch on every page load would be
      // needlessly heavy.
      const now = new Date();
      const endOfTodayEastern = getEndOfTodayEastern(now);
      const defaultFrom = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      let rangeFrom;
      let rangeTo;
      // The season selected in the admin console (default: this deployment's own season).
      const seasonCtx = await resolveSeason(url.searchParams.get('season'));
      const seasonSel = seasonCtx.sel;
      const tourneyView = seasonCtx.currentTournament;
      const seasonPrograms = seasonSel ? seasonSel.programs.map(p => p.toLowerCase()) : [];
      const futureSeason = !!(SEASON_SYNC_START && SEASON_SYNC_END && !tourneyView && seasonSel
        && seasonSel.programs.some(p => SEASON_SYNC_PROGRAMS.some(n => p.toLowerCase().includes(n.toLowerCase()))));
      if (tourneyView) {
        // Current tournament: only the tournament dates, past AND future (every
        // scheduled game shows), whatever range was requested.
        const tb = tournamentBounds();
        const reqFrom = dateFromParam ? getEasternDayBounds(dateFromParam).start : tb.from;
        const reqTo = dateToParam ? getEasternDayBounds(dateToParam).end : tb.to;
        rangeFrom = reqFrom < tb.from ? tb.from : reqFrom;
        rangeTo = reqTo > tb.to ? tb.to : reqTo;
      } else {
        rangeFrom = dateFromParam ? getEasternDayBounds(dateFromParam).start : defaultFrom;
        // A season other than this deployment's default (e.g. last fall, or a past tournament):
        // the last-30-days window would be empty, so start at that season's first game.
        const defKey = (await resolveSeason(null)).sel;
        if (!dateFromParam && seasonSel && (!defKey || defKey.key !== seasonSel.key)) {
          const mn = await pool.query('SELECT MIN(start_time) AS t FROM schedule_games_cache WHERE LOWER(COALESCE(program_name, \'\')) = ANY($1)', [seasonPrograms]);
          if (mn.rows[0] && mn.rows[0].t) rangeFrom = new Date(mn.rows[0].t);
        }
        // Never look past the end of today (Eastern) - this view is
        // specifically PAST games, but "today" counts even before its last
        // game has kicked off. This only affects what's shown from the
        // already-synced cache - it never triggers a new SportsEngine fetch,
        // which only ever happens via the manual sync button below.
        const rangeToRaw = dateToParam ? getEasternDayBounds(dateToParam).end : now;
        rangeTo = rangeToRaw < endOfTodayEastern ? rangeToRaw : endOfTodayEastern;
        // The season preloaded by the season sync (e.g. Spring 2027) shows the WHOLE season, future games
        // included: from its first day (or the From date) to its last day plus the sync padding (or the To date).
        if (futureSeason) {
          rangeFrom = dateFromParam ? getEasternDayBounds(dateFromParam).start : getEasternDayBounds(SEASON_SYNC_START).start;
          rangeTo = dateToParam ? getEasternDayBounds(dateToParam).end
            : new Date(getEasternDayBounds(SEASON_SYNC_END).end.getTime() + SEASON_SYNC_END_PAD_DAYS * 24 * 60 * 60 * 1000);
        }
      }

      // Existing submitted-report data for this range, keyed by game_id
      // for easy merging below. Same query/shape as before.
      const reportConditions = ['mrs.game_date >= $1', 'mrs.game_date <= $2'];
      const reportParams = [rangeFrom.toISOString(), rangeTo.toISOString()];
      const reportResult = await pool.query(`
        SELECT
          mrs.game_id, mrs.game_date, mrs.division_id, mrs.gender, mrs.incident_report,
          mrs.officials_present, mrs.crew_changes_needed,
          mrs.team1_id, mrs.team1_name, mrs.team1_score,
          mrs.team2_id, mrs.team2_name, mrs.team2_score,
          mrs.submitted_at, mrs.score_edited_by, mrs.score_edited_at,
          COALESCE(t1.yellow_count, 0) AS team1_yellow_count,
          COALESCE(t1.red_count, 0) AS team1_red_count,
          COALESCE(t2.yellow_count, 0) AS team2_yellow_count,
          COALESCE(t2.red_count, 0) AS team2_red_count
        FROM match_report_scores mrs
        LEFT JOIN (
          SELECT game_id, team_id,
            COUNT(*) FILTER (WHERE event_type = 'Yellow Card') AS yellow_count,
            COUNT(*) FILTER (WHERE event_type = 'Red Card') AS red_count
          FROM match_report_entries GROUP BY game_id, team_id
        ) t1 ON t1.game_id = mrs.game_id AND t1.team_id = mrs.team1_id
        LEFT JOIN (
          SELECT game_id, team_id,
            COUNT(*) FILTER (WHERE event_type = 'Yellow Card') AS yellow_count,
            COUNT(*) FILTER (WHERE event_type = 'Red Card') AS red_count
          FROM match_report_entries GROUP BY game_id, team_id
        ) t2 ON t2.game_id = mrs.game_id AND t2.team_id = mrs.team2_id
        WHERE ${reportConditions.join(' AND ')}
      `, reportParams);
      const reportByGameId = new Map(reportResult.rows.map(r => [r.game_id, r]));

      // Per-event detail (who scored/carded, minute, reason) for the box
      // score modal - only ever needed for games that actually have a real
      // report, so scoped to just those game_ids rather than the whole
      // visible range.
      const reportedGameIds = [...reportByGameId.keys()];
      const [flaggedResult, seManualEntryResult, forfeitResult, entriesResult] = await Promise.all([
        pool.query('SELECT game_id FROM external_report_flags'),
        pool.query('SELECT game_id FROM se_manual_entry_flags'),
        pool.query('SELECT game_id, reason, referee_paid, charge_status, notes, game_start_time FROM forfeit_flags'),
        reportedGameIds.length > 0
          ? pool.query(
              `SELECT game_id, team_id, team_name, person_type, name, event_type, minute, reason, supplemental_report
               FROM match_report_entries WHERE game_id = ANY($1)
               ORDER BY minute ASC NULLS LAST`,
              [reportedGameIds]
            )
          : Promise.resolve({ rows: [] }),
      ]);
      const forfeitInfoByGameId = new Map(forfeitResult.rows.map(r => [r.game_id, { reason: r.reason, referee_paid: r.referee_paid, charge_status: r.charge_status, notes: r.notes, game_start_time: r.game_start_time }]));
      const flaggedIds = new Set(flaggedResult.rows.map(r => r.game_id));
      const seManualEntryIds = new Set(seManualEntryResult.rows.map(r => r.game_id));
      const entriesByGameId = new Map();
      for (const e of entriesResult.rows) {
        if (!entriesByGameId.has(e.game_id)) entriesByGameId.set(e.game_id, []);
        entriesByGameId.get(e.game_id).push(e);
      }

      // Assists / clean sheets submitted by team managers (stat-entry app) join the box score as extra
      // entries. One line per player per team: assists carry a count, clean sheets the share played.
      if (reportedGameIds.length > 0) {
        try {
          const sr = await pool.query(
            'SELECT game_id, team_id, team_name, player_name, stat_type, value FROM game_team_stats WHERE game_id = ANY($1) ORDER BY id ASC',
            [reportedGameIds]);
          const merged = new Map();
          for (const x of sr.rows) {
            const k = [x.game_id, x.team_id, x.stat_type, x.player_name].join('|');
            const cur = merged.get(k) || { game_id: x.game_id, team_id: x.team_id, team_name: x.team_name, person_type: 'player', name: x.player_name,
              event_type: x.stat_type, minute: null, reason: null, supplemental_report: null, count: 0, share: 0 };
            cur.count += 1; cur.share += Number(x.value) || 0;
            merged.set(k, cur);
          }
          for (const e of merged.values()) {
            e.share = Math.round(Math.min(e.share, 1) * 100) / 100;
            if (!entriesByGameId.has(e.game_id)) entriesByGameId.set(e.game_id, []);
            entriesByGameId.get(e.game_id).push(e);
          }
        } catch (err) {
          if (!/game_team_stats/.test(err.message)) console.error('[match-reports] Could not read game_team_stats:', err.message);
        }
      }

      // Admin-entered scores for games with no submitted report yet.
      let manualByGameId = new Map();
      try {
        const mr = await pool.query('SELECT game_id, home_score, away_score, entered_by, entered_at FROM manual_game_scores');
        manualByGameId = new Map(mr.rows.map(x => [x.game_id, x]));
      } catch (err) { console.error('[match-reports] Could not read manual_game_scores:', err.message); }

      // Tournament mode: which games' scores are Live on the public page.
      let publishedIds = new Set();
      if (TOURNAMENT_MODE) {
        try {
          const pubResult = await pool.query('SELECT game_id FROM tournament_score_visibility WHERE published = true');
          publishedIds = new Set(pubResult.rows.map(r => r.game_id));
        } catch (err) { console.error('[tournament] Could not read score visibility:', err.message); }
      }

      let mergedRows;

      // Read from our own local cache instead of live-fetching the
      // schedule monitor on every load - the cache is kept fresh by the
      // automatic background sync (see runAutomaticScheduleSync above).
      // Tournament mode: league games are still played on these dates, so only
      // games whose season is a tournament season are used. excludedGameIds =
      // the in-window games that are NOT tournament games, so a stray report
      // for one of them can't sneak back in via the "report not in cache" merge below.
      // Only games whose program belongs to the selected season. excludedGameIds = the in-range
      // games of OTHER seasons, so a stray report for one of them can't sneak back in via the
      // "report not in cache" merge below.
      const cacheResult = await pool.query(
        `SELECT * FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2
           AND LOWER(COALESCE(program_name, '')) = ANY($3)${scheduleExtrasReady ? ' AND NOT se_missing' : ''}`,
        [rangeFrom.toISOString(), rangeTo.toISOString(), seasonPrograms]);
      const exOther = await pool.query(
        `SELECT game_id FROM schedule_games_cache WHERE start_time >= $1 AND start_time <= $2
           AND NOT (LOWER(COALESCE(program_name, '')) = ANY($3))`,
        [rangeFrom.toISOString(), rangeTo.toISOString(), seasonPrograms]);
      const excludedGameIds = new Set(exOther.rows.map(r => r.game_id));
      // SportsEngine's own score, kept SEPARATE from our own report score
      // deliberately - never merged into team1_score/team2_score, so the
      // two sources are never confused with each other on display.
      const seScoreByGameId = new Map(cacheResult.rows.map(g => [g.game_id, { seHomeScore: g.se_home_score, seAwayScore: g.se_away_score }]));
      // Venue/location isn't stored on match_report_scores at all (only the
      // schedule cache has it), so it's looked up here and attached to
      // every row below regardless of whether a real report exists yet.
      const locationByGameId = new Map(cacheResult.rows.map(g => [g.game_id, g.location_name]));
      // Team logos (from the schedule cache) by team id, for the public-style team display.
      const logoByTeamId = new Map();
      for (const g of cacheResult.rows) {
        if (g.home_team_id && g.home_team_logo_url) logoByTeamId.set(g.home_team_id, g.home_team_logo_url);
        if (g.away_team_id && g.away_team_logo_url) logoByTeamId.set(g.away_team_id, g.away_team_logo_url);
      }
      const cacheStartByGameId = new Map(cacheResult.rows.map(g => [g.game_id, g.start_time]));
      const gameStatusByGameId = new Map(cacheResult.rows.map(g => [g.game_id, g.game_status]));

      mergedRows = cacheResult.rows.map(g => {
        const existing = reportByGameId.get(g.game_id);
        if (existing) return existing; // real submitted report - use it as-is

        // No report yet - build a stub row from cached schedule data, with
        // score/YC/RC/incident_report all left blank (null).
        return {
          game_id: g.game_id,
          game_date: g.start_time,
          division_id: g.division_id,
          gender: g.gender,
          incident_report: null,
          team1_id: g.home_team_id,
          team1_name: g.home_team,
          team1_score: null,
          team2_id: g.away_team_id,
          team2_name: g.away_team,
          team2_score: null,
          submitted_at: null,
          team1_yellow_count: null,
          team1_red_count: null,
          team2_yellow_count: null,
          team2_red_count: null,
        };
      });

      // Any report whose game_id isn't in the cache yet (e.g. a game
      // outside the synced range) still gets included - never silently
      // drop a real report just because its schedule entry isn't cached.
      const mergedIds = new Set(mergedRows.map(r => r.game_id));
      for (const r of reportResult.rows) {
        if (!mergedIds.has(r.game_id) && !excludedGameIds.has(r.game_id)) mergedRows.push(r);
      }

      // Ozark (Men & Women) is excluded from Match Reports entirely - never
      // shown, never counted toward the summary totals - regardless of any
      // division/conference/gender/team filter the user picks. Matches the
      // same "hide Ozark" behavior already applied elsewhere (e.g. the
      // schedule monitor's Ozark toggle), but hardcoded here rather than a
      // toggle since it should never show up on this page at all.
      const OZARK_DIVISION_IDS = ['6a4e96e46b8d1e01201ee2ce', '6a4e9b904b609600f0e70d42'];
      mergedRows = mergedRows.filter(r => !OZARK_DIVISION_IDS.includes(r.division_id));

      // Tournament mode: drop divisions an admin marked "Excluded" (games in
      // these dates that aren't part of the tournament) and apply the tier
      // filter. Divisions with no tier yet are "Unassigned" and still show.
      let tierMap = null;
      if (tourneyView) {
        tierMap = await loadTournamentTierMap();
        mergedRows = mergedRows.filter(r => tierMap.get(r.division_id) !== 'Excluded');
        if (tierParam) mergedRows = mergedRows.filter(r => (tierMap.get(r.division_id) || 'Unassigned') === tierParam);
      }

      // Apply the same filters to the merged set, regardless of whether a
      // report exists for a given game.
      if (divisions.length > 0) mergedRows = mergedRows.filter(r => divisions.includes(r.division_id));
      if (conferences.length > 0) mergedRows = mergedRows.filter(r => {
        const info = r.division_id ? DIVISION_LOOKUP[r.division_id] : null;
        return info && conferences.includes(info.conference);
      });
      if (gender) mergedRows = mergedRows.filter(r => r.gender === gender);
      if (team) mergedRows = mergedRows.filter(r => r.team1_id === team || r.team2_id === team);

      mergedRows.sort((a, b) => {
        const dateA = a.game_date ? new Date(a.game_date).getTime() : -Infinity;
        const dateB = b.game_date ? new Date(b.game_date).getTime() : -Infinity;
        if (dateA === dateB) return 0;
        // Season view: newest first. Tournament view: kickoff order within the day.
        return (tourneyView || futureSeason || (seasonSel && seasonSel.tournament)) ? (dateA < dateB ? -1 : 1) : (dateA < dateB ? 1 : -1);
      });

      let reports = mergedRows.map(r => {
        const rawForfeitInfo = forfeitInfoByGameId.get(r.game_id) || null;
        // A flag pinned to a start time that no longer matches the game's
        // current scheduled time means SportsEngine reused this game ID for
        // a rescheduled game - the old flag is stale: ignored here (so the
        // game shows as a normal, unreported game) but kept in the table as
        // history, surfaced as previous_forfeit below.
        const currentStart = cacheStartByGameId.get(r.game_id);
        const isStaleForfeit = !!(rawForfeitInfo && rawForfeitInfo.game_start_time && currentStart
          && new Date(rawForfeitInfo.game_start_time).getTime() !== new Date(currentStart).getTime());
        const forfeitInfo = isStaleForfeit ? null : rawForfeitInfo;
        const forfeitReason = forfeitInfo ? forfeitInfo.reason : null;
        const isForfeit = forfeitReason != null;
        return {
          ...r,
          // Tournament divisions aren't in DIVISION_LOOKUP (season divisions only), so
          // show the tier instead of the raw ID: "Gold", "Silver", "Bronze".
          division_name: r.division_id
            ? ((DIVISION_LOOKUP[r.division_id] && DIVISION_LOOKUP[r.division_id].name)
               || (tierMap && tierMap.get(r.division_id) && tierMap.get(r.division_id) !== 'Excluded' ? tierMap.get(r.division_id) : r.division_id))
            : null,
          tier: tierMap ? (tierMap.get(r.division_id) || null) : null, // tournament mode: Gold | Silver | Bronze | null
          game_status: gameStatusByGameId.get(r.game_id) || null,
          // "MO report reviewed" (renamed from "MO report received") - a
          // purely manual, admin-entered flag. Never auto-set from a
          // SportsEngine score (see runScheduleSyncForRange).
          flagged_external: flaggedIds.has(r.game_id),
          manual_score: (!(r.team1_score != null || r.team2_score != null) && manualByGameId.has(r.game_id))
            ? { home: manualByGameId.get(r.game_id).home_score, away: manualByGameId.get(r.game_id).away_score,
                by: manualByGameId.get(r.game_id).entered_by, at: manualByGameId.get(r.game_id).entered_at } : null,
          score_edited_by: r.score_edited_by || null,
          score_edited_at: r.score_edited_at || null,
          score_published: publishedIds.has(r.game_id), // tournament: score is Live on the public page
          // "SE manual score entry" - a standalone, independently-manual
          // flag tracking that a score was typed directly into SportsEngine,
          // decoupled from whether the MO report itself has been reviewed.
          se_manual_entry: seManualEntryIds.has(r.game_id),
          // Submitted from matchday on the match report form.
          officials_present: r.officials_present != null ? r.officials_present : null,
          crew_changes_needed: r.crew_changes_needed != null ? r.crew_changes_needed : null,
          is_forfeit: isForfeit,
          // The game's CURRENT time on the SportsEngine schedule. For a game that already has a report, the row
          // keeps the report's own date (when it was played); if the schedule has since moved the game to a
          // different day, rescheduled_since_report is set so it can be reviewed (the report, cards and
          // suspensions all stay exactly as submitted).
          scheduled_start_time: currentStart || null,
          rescheduled_since_report: !!(r.submitted_at && currentStart && r.game_date
            && new Date(currentStart).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) !== new Date(r.game_date).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })),
          previous_forfeit: isStaleForfeit ? { reason: rawForfeitInfo.reason, original_start_time: rawForfeitInfo.game_start_time } : null,
          forfeit_reason: forfeitReason, // 'forfeit' | 'postponed' | 'abandoned' | null
          // Free-text explanation - the only way this ever gets populated
          // today is a referee marking a game "Abandoned" from the matchday
          // app (see checkin_server.js's mark-abandoned endpoint); admin
          // never has its own input for this, just read-only display.
          forfeit_notes: forfeitInfo ? forfeitInfo.notes : null,
          referee_paid: forfeitInfo ? forfeitInfo.referee_paid : null, // true | false | null (undecided)
          charge_status: forfeitInfo ? forfeitInfo.charge_status : null, // 'teams_charged' | 'usccs_charged' | 'no_charge' | null (undecided)
          // SportsEngine's own score - kept SEPARATE from our own report
          // score (team1_score/team2_score above) deliberately. Only
          // available for games that have actually been synced.
          se_home_score: (seScoreByGameId.get(r.game_id) || {}).seHomeScore || null,
          se_away_score: (seScoreByGameId.get(r.game_id) || {}).seAwayScore || null,
          // A forfeit/postponed/abandoned counts as "entered" even with no
          // real score data - there's nothing more to report for it.
          has_report: r.team1_score != null || r.team2_score != null || isForfeit,
          // Goals/cards for the box score modal - empty for games with no
          // real report (forfeits, or nothing submitted yet).
          entries: entriesByGameId.get(r.game_id) || [],
          location_name: locationByGameId.get(r.game_id) || null,
          team1_logo: logoByTeamId.get(r.team1_id) || null,
          team2_logo: logoByTeamId.get(r.team2_id) || null,
        };
      });

      // Kits for just the teams appearing in this result set, sent once
      // (not per row) so the payload stays small.
      let kitsByTeam = {};
      try {
        const teamIds = [...new Set(reports.flatMap(r => [r.team1_id, r.team2_id]).filter(Boolean))];
        if (teamIds.length) {
          const kitResult = await pool.query('SELECT * FROM team_kits WHERE team_id = ANY($1)', [teamIds]);
          kitsByTeam = groupKitRows(kitResult.rows);
        }
      } catch (kitErr) {
        console.error('[api/match-reports] Could not load kits (continuing without):', kitErr.message);
      }
      // Per-game kit choices (admin-set), keyed game_id -> team_id -> choice.
      let kitAssignments = {};
      try {
        const gameIds = reports.map(r => r.game_id).filter(Boolean);
        if (gameIds.length) {
          const aResult = await pool.query('SELECT game_id, team_id, out_jersey, out_shorts, out_socks, gk_jersey, gk_shorts, gk_socks FROM game_kit_assignments WHERE game_id = ANY($1)', [gameIds]);
          for (const a of aResult.rows) {
            (kitAssignments[a.game_id] = kitAssignments[a.game_id] || {})[a.team_id] = {
              out_jersey: a.out_jersey, out_shorts: a.out_shorts, out_socks: a.out_socks,
              gk_jersey: a.gk_jersey, gk_shorts: a.gk_shorts, gk_socks: a.gk_socks,
            };
          }
        }
      } catch (aErr) {
        console.error('[api/match-reports] Could not load kit assignments (continuing without):', aErr.message);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reports, kits_by_team: kitsByTeam, kit_assignments: kitAssignments, includes_upcoming: futureSeason }));
    } catch (err) {
      console.error('[api/match-reports] Error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // POST /api/match-reports/:gameId/push-score — calls matchday's OWN
  // retry-score-push endpoint over HTTP, rather than duplicating
  // SportsEngine credentials or the GraphQL updateScore logic here too.
  // Requires MATCHDAY_APP_URL to be configured.
  // POST /api/match-reports/:gameId/flag-external — toggle whether a
  // report is known to have been received through some OTHER system, but
  // not yet entered here. Body: { flagged: true|false }.
  const flagExternalMatch = url.pathname.match(/^\/api\/match-reports\/([^/]+)\/flag-external$/);
  if (req.method === 'POST' && flagExternalMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const gameId = decodeURIComponent(flagExternalMatch[1]);
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }
      try {
        if (payload.flagged) {
          await pool.query(
            `INSERT INTO external_report_flags (game_id, flagged_by)
             VALUES ($1, $2)
             ON CONFLICT (game_id) DO NOTHING`,
            [gameId, session.name || null]
          );
        } else {
          await pool.query('DELETE FROM external_report_flags WHERE game_id = $1', [gameId]);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        console.error('[api/match-reports flag-external] Error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // POST /api/match-reports/:gameId/flag-se-manual-entry — toggle whether a
  // score was typed directly into SportsEngine (bypassing matchday), tracked
  // as its own standalone flag, independent of "MO report reviewed". Body:
  // { flagged: true|false }.
  const flagSeManualEntryMatch = url.pathname.match(/^\/api\/match-reports\/([^/]+)\/flag-se-manual-entry$/);
  if (req.method === 'POST' && flagSeManualEntryMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const gameId = decodeURIComponent(flagSeManualEntryMatch[1]);
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }
      try {
        if (payload.flagged) {
          await pool.query(
            `INSERT INTO se_manual_entry_flags (game_id, flagged_by)
             VALUES ($1, $2)
             ON CONFLICT (game_id) DO NOTHING`,
            [gameId, session.name || null]
          );
        } else {
          await pool.query('DELETE FROM se_manual_entry_flags WHERE game_id = $1', [gameId]);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        console.error('[api/match-reports flag-se-manual-entry] Error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // POST /api/match-reports/:gameId/flag-forfeit — mark a game as a
  // forfeit. No real match report will ever exist for it, but it should
  // be counted as "entered"/resolved rather than perpetually showing as
  // missing. Body: { forfeit: true|false }.
  const flagForfeitMatch = url.pathname.match(/^\/api\/match-reports\/([^/]+)\/flag-forfeit$/);
  if (req.method === 'POST' && flagForfeitMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const gameId = decodeURIComponent(flagForfeitMatch[1]);
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }
      try {
        const ALLOWED_REASONS = ['forfeit', 'postponed', 'abandoned'];
        if (payload.reason) {
          if (!ALLOWED_REASONS.includes(payload.reason)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'reason must be one of: ' + ALLOWED_REASONS.join(', ') }));
          }
          // game_start_time pins this flag to the game's scheduled time as
          // of now (from the schedule cache) - if the game is later
          // rescheduled under the same ID, the flag goes stale (see
          // schema_forfeit_flags_start_time.sql). Re-flagging a row whose
          // stored time differs from the current one is a NEW occurrence,
          // so the previous occurrence's notes / pay / charge decisions
          // are reset rather than carried over.
          await pool.query(
            `INSERT INTO forfeit_flags (game_id, reason, flagged_by, flagged_at, game_start_time)
             VALUES ($1, $2, $3, now(), (SELECT start_time FROM schedule_games_cache WHERE game_id = $1))
             ON CONFLICT (game_id) DO UPDATE SET
               reason = EXCLUDED.reason, flagged_by = EXCLUDED.flagged_by, flagged_at = now(),
               notes = CASE WHEN forfeit_flags.game_start_time IS NOT NULL AND EXCLUDED.game_start_time IS NOT NULL
                             AND forfeit_flags.game_start_time <> EXCLUDED.game_start_time THEN NULL ELSE forfeit_flags.notes END,
               referee_paid = CASE WHEN forfeit_flags.game_start_time IS NOT NULL AND EXCLUDED.game_start_time IS NOT NULL
                             AND forfeit_flags.game_start_time <> EXCLUDED.game_start_time THEN NULL ELSE forfeit_flags.referee_paid END,
               charge_status = CASE WHEN forfeit_flags.game_start_time IS NOT NULL AND EXCLUDED.game_start_time IS NOT NULL
                             AND forfeit_flags.game_start_time <> EXCLUDED.game_start_time THEN NULL ELSE forfeit_flags.charge_status END,
               game_start_time = COALESCE(EXCLUDED.game_start_time, forfeit_flags.game_start_time)`,
            [gameId, payload.reason, session.name || null]
          );
        } else {
          await pool.query('DELETE FROM forfeit_flags WHERE game_id = $1', [gameId]);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        console.error('[api/match-reports flag-forfeit] Error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // POST /api/match-reports/:gameId/set-referee-paid — independent of the
  // forfeit/postponed/abandoned reason itself, since a pay decision can
  // come at a different time. Body: { refereePaid: true|false|null }.
  // Only updates a row that already exists (a reason must already be set)
  // - referee pay status is meaningless without one.
  const setRefereePaidMatch = url.pathname.match(/^\/api\/match-reports\/([^/]+)\/set-referee-paid$/);
  if (req.method === 'POST' && setRefereePaidMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const gameId = decodeURIComponent(setRefereePaidMatch[1]);
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }
      try {
        const refereePaid = payload.refereePaid === true ? true : payload.refereePaid === false ? false : null;
        const result = await pool.query(
          'UPDATE forfeit_flags SET referee_paid = $1 WHERE game_id = $2',
          [refereePaid, gameId]
        );
        if (result.rowCount === 0) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'No forfeit/postponed/abandoned reason set for this game yet.' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        console.error('[api/match-reports set-referee-paid] Error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // POST /api/match-reports/:gameId/set-charge-status — independent of both
  // the forfeit/postponed/abandoned reason and the referee-paid decision,
  // same reasoning as set-referee-paid: who gets charged for a
  // postponed/cancelled game is often decided separately and later.
  // Body: { chargeStatus: 'teams_charged'|'usccs_charged'|'no_charge'|null }.
  // Only updates a row that already exists (a reason must already be set)
  // - a charge decision is meaningless without one.
  const setChargeStatusMatch = url.pathname.match(/^\/api\/match-reports\/([^/]+)\/set-charge-status$/);
  if (req.method === 'POST' && setChargeStatusMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const gameId = decodeURIComponent(setChargeStatusMatch[1]);
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }
      try {
        const ALLOWED_CHARGE_STATUSES = ['teams_charged', 'usccs_charged', 'no_charge'];
        const chargeStatus = payload.chargeStatus || null;
        if (chargeStatus != null && !ALLOWED_CHARGE_STATUSES.includes(chargeStatus)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'chargeStatus must be one of: ' + ALLOWED_CHARGE_STATUSES.join(', ') + ', or null' }));
        }
        const result = await pool.query(
          'UPDATE forfeit_flags SET charge_status = $1 WHERE game_id = $2',
          [chargeStatus, gameId]
        );
        if (result.rowCount === 0) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'No forfeit/postponed/abandoned reason set for this game yet.' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        console.error('[api/match-reports set-charge-status] Error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // POST /api/match-reports/:gameId/set-score {team1_score, team2_score}
  // Corrects the FINAL score of a submitted report on its own: goal entries are
  // deliberately left untouched (so a score can be fixed without redoing scorers).
  // Cards, suspensions and the report itself are not changed either. This does NOT
  // push to SportsEngine - use Push Score to SE afterwards if that is wanted.
  // POST /api/match-reports/:gameId/clear-manual-score - removes a manual score (games with no report only).
  const clearManualMatch = url.pathname.match(/^\/api\/match-reports\/([^/]+)\/clear-manual-score$/);
  if (req.method === 'POST' && clearManualMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not logged in' })); }
    try {
      await pool.query('DELETE FROM manual_game_scores WHERE game_id = $1', [decodeURIComponent(clearManualMatch[1])]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  const setScoreMatch = url.pathname.match(/^\/api\/match-reports\/([^/]+)\/set-score$/);
  if (req.method === 'POST' && setScoreMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const sendJson2 = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      const gameId = decodeURIComponent(setScoreMatch[1]);
      const p = await readJsonBody(req, 2 * 1024);
      const s1 = Number(p.team1_score), s2 = Number(p.team2_score);
      if (!Number.isInteger(s1) || !Number.isInteger(s2) || s1 < 0 || s2 < 0 || s1 > 99 || s2 > 99) {
        return sendJson2(400, { error: 'Both scores must be whole numbers from 0 to 99.' });
      }
      const r = await pool.query(
        `UPDATE match_report_scores SET team1_score = $2, team2_score = $3, score_edited_by = $4, score_edited_at = now()
          WHERE game_id = $1 RETURNING team1_score, team2_score, score_edited_by, score_edited_at`,
        [gameId, s1, s2, session.name || session.email || null]);
      if (r.rowCount === 0) {
        // No submitted report: keep the score as a manual score (home = team 1, away = team 2 as listed in Match Reports).
        const g = await pool.query('SELECT 1 FROM schedule_games_cache WHERE game_id = $1', [gameId]);
        if (g.rowCount === 0) return sendJson2(404, { error: 'Game not found in the schedule.' });
        const m = await pool.query(
          `INSERT INTO manual_game_scores (game_id, home_score, away_score, entered_by, entered_at) VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (game_id) DO UPDATE SET home_score = EXCLUDED.home_score, away_score = EXCLUDED.away_score, entered_by = EXCLUDED.entered_by, entered_at = now()
           RETURNING home_score, away_score, entered_by, entered_at`,
          [gameId, s1, s2, session.name || session.email || null]);
        console.log(`[match-reports] ${session.name || session.email} entered manual score for ${gameId}: ${s1}-${s2}`);
        return sendJson2(200, { ok: true, manual: true, home: m.rows[0].home_score, away: m.rows[0].away_score, by: m.rows[0].entered_by, at: m.rows[0].entered_at });
      }
      console.log(`[match-reports] ${session.name || session.email} set score for ${gameId} to ${s1}-${s2}`);
      return sendJson2(200, { ok: true, ...r.rows[0] });
    } catch (err) {
      console.error('[api/match-reports set-score] Error:', err.message);
      return sendJson2(500, { error: err.message });
    }
  }

  const pushScoreMatch = url.pathname.match(/^\/api\/match-reports\/([^/]+)\/push-score$/);
  if (req.method === 'POST' && pushScoreMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    if (!MATCHDAY_APP_URL) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'MATCHDAY_APP_URL is not configured on this app.' }));
    }
    const gameId = decodeURIComponent(pushScoreMatch[1]);
    try {
      const matchdayUrl = new URL('/api/match-report/' + encodeURIComponent(gameId) + '/retry-score-push', MATCHDAY_APP_URL);
      const result = await new Promise((resolve, reject) => {
        const req2 = https.request(
          { hostname: matchdayUrl.hostname, path: matchdayUrl.pathname, method: 'POST' },
          (res2) => {
            let data = '';
            res2.on('data', (chunk) => (data += chunk));
            res2.on('end', () => {
              try { resolve(JSON.parse(data)); }
              catch (e) { reject(new Error('Non-JSON response from matchday: ' + data.slice(0, 200))); }
            });
          }
        );
        req2.on('error', reject);
        req2.setTimeout(15000, () => { req2.destroy(); reject(new Error('Timed out waiting for matchday to respond (15s).')); });
        req2.end();
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      console.error('[api/match-reports push-score] Error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // GET /api/misconduct — filtered, sorted misconduct list, joined with review status
  if (req.method === 'GET' && url.pathname === '/api/misconduct') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    try {
      const includeRed = url.searchParams.get('includeRed') !== 'false'; // default true
      const includeYellow = url.searchParams.get('includeYellow') === 'true'; // default false
      const includeIncidentReports = url.searchParams.get('includeIncidentReports') !== 'false'; // default true
      const teamId = url.searchParams.get('teamId') || null;
      const playerName = url.searchParams.get('playerName') || null;
      let dateFrom = url.searchParams.get('dateFrom') || null;
      let dateTo = url.searchParams.get('dateTo') || null;
      // 'all' (default), 'pending', or 'reviewed' - filters on the same
      // pending/reviewed status the frontend already displays as a badge.
      // No review row yet counts as 'pending', same as the response
      // shaping further down.
      const reviewStatus = url.searchParams.get('reviewStatus') || 'all';

      const eventTypes = [];
      if (includeRed) eventTypes.push('Red Card');
      if (includeYellow) eventTypes.push('Yellow Card');

      const conditions = ['e.event_type = ANY($1)'];
      const params = [eventTypes];
      let paramIdx = 2;

      // Tournament mode: only cards/reports from tournament-season games (league
      // games are still being played on these dates).
      if (teamId) { conditions.push(`e.team_id = $${paramIdx++}`); params.push(teamId); }
      if (playerName) { conditions.push(`e.name ILIKE $${paramIdx++}`); params.push('%' + playerName + '%'); }
      if (dateFrom) { conditions.push(`s.game_date >= $${paramIdx++}`); params.push(dateFrom); }
      if (dateTo) { conditions.push(`s.game_date <= $${paramIdx++}`); params.push(dateTo); }
      if (reviewStatus === 'pending') { conditions.push(`(r.status IS NULL OR r.status = 'pending')`); }
      else if (reviewStatus === 'reviewed') { conditions.push(`r.status = 'reviewed'`); }

      const query = `
        SELECT
          e.id AS entry_id, e.game_id, e.team_id, e.team_name, e.person_type,
          e.profile_id, e.name, e.event_type, e.minute, e.reason, e.supplemental_report,
          s.game_date, s.gender,
          r.status, r.committee_notes, r.reviewed_by, r.reviewed_at,
          sus.games_suspended, sus.standard_games,
          LEAST(
            (SELECT COUNT(*) FROM match_report_scores mrs2
             WHERE (mrs2.team1_id = sus.team_id OR mrs2.team2_id = sus.team_id)
             AND mrs2.game_date > sus.issued_from_game_date
             AND mrs2.game_date < now()),
            COALESCE(sus.games_suspended, sus.standard_games)
          ) AS games_served,
          NULL AS incident_report
        FROM match_report_entries e
        LEFT JOIN match_report_scores s ON s.game_id = e.game_id
        LEFT JOIN misconduct_reviews r ON r.entry_id = e.id
        LEFT JOIN suspensions sus ON sus.entry_id = e.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY s.game_date DESC NULLS LAST, e.minute DESC NULLS LAST
      `;

      // Incident reports are a separate, synthetic row type - not from
      // match_report_entries at all, since they're per-GAME, not tied to
      // one specific player/team. Shaped to fit the same column structure
      // as above so the frontend can render both without special-casing.
      // Only the date filters (and now reviewStatus) apply - a report isn't
      // tied to one team or player. Gated by its own includeIncidentReports
      // toggle, independent of includeRed/includeYellow.
      const incidentConditions = ['s.incident_report IS NOT NULL'];
      const incidentParams = [];
      let incidentParamIdx = 1;
      if (dateFrom) { incidentConditions.push(`s.game_date >= $${incidentParamIdx++}`); incidentParams.push(dateFrom); }
      if (dateTo) { incidentConditions.push(`s.game_date <= $${incidentParamIdx++}`); incidentParams.push(dateTo); }
      if (reviewStatus === 'pending') { incidentConditions.push(`(ir.status IS NULL OR ir.status = 'pending')`); }
      else if (reviewStatus === 'reviewed') { incidentConditions.push(`ir.status = 'reviewed'`); }

      // Incident reports now have their own pending/reviewed workflow via
      // incident_report_reviews, keyed by game_id (they aren't tied to one
      // match_report_entries row, so they can't use misconduct_reviews).
      const incidentQuery = `
        SELECT
          ('incident-' || s.game_id) AS entry_id, s.game_id, NULL AS team_id,
          (s.team1_name || ' vs ' || s.team2_name) AS team_name, NULL AS person_type,
          NULL AS profile_id, s.gender AS name, 'Report' AS event_type, NULL AS minute,
          'Incident Report' AS reason, NULL AS supplemental_report,
          s.game_date, s.gender,
          ir.status, ir.committee_notes, ir.reviewed_by, ir.reviewed_at,
          NULL AS games_suspended, NULL AS standard_games, NULL AS games_served,
          s.incident_report
        FROM match_report_scores s
        LEFT JOIN incident_report_reviews ir ON ir.game_id = s.game_id
        WHERE ${incidentConditions.join(' AND ')}
      `;

      // Tournament mode: suspensions rolled over from the season (entered on Tournament
      // Setup) have no match-report entry behind them, so the card query above can't see
      // them. Surface them as synthetic Red Card rows so they sit in the same list.
      // They are already decided, so they show as 'reviewed' and are read-only here.
      let rolloverRows = [];
      if (includeRed && reviewStatus !== 'pending') {
        const rc = []; const rp = []; let ri = 1;
        if (teamId) { rc.push(`s.team_id = $${ri++}`); rp.push(teamId); }
        if (playerName) { rc.push(`s.player_name ILIKE $${ri++}`); rp.push('%' + playerName + '%'); }
        try {
          const rr = await pool.query(`
            SELECT ('rollover-' || s.id) AS entry_id, NULL AS game_id, s.team_id, s.team_name, 'player' AS person_type,
              s.profile_id, s.player_name AS name, 'Red Card' AS event_type, NULL AS minute,
              ('Rolled over from season' || CASE WHEN COALESCE(s.note, '') <> '' THEN ': ' || s.note ELSE '' END) AS reason,
              NULL AS supplemental_report,
              COALESCE(s.issued_from_game_date, s.created_at) AS game_date, NULL AS gender,
              'reviewed' AS status, s.note AS committee_notes, s.created_by AS reviewed_by, s.created_at AS reviewed_at,
              s.games_suspended, COALESCE(s.standard_games, s.games_suspended) AS standard_games,
              LEAST(
                (SELECT COUNT(*) FROM match_report_scores mrs2
                 WHERE (mrs2.team1_id = s.team_id OR mrs2.team2_id = s.team_id)
                 AND mrs2.game_date > s.issued_from_game_date AND mrs2.game_date < now()),
                s.games_suspended
              ) AS games_served,
              NULL AS incident_report
            FROM suspensions s
            WHERE s.source = 'tournament_rollover' ${rc.length ? 'AND ' + rc.join(' AND ') : ''}`, rp);
          rolloverRows = rr.rows;
        } catch (e) { console.error('[api/misconduct] rollover rows failed:', e.message); }
      }

      const [result, incidentResult] = await Promise.all([
        eventTypes.length > 0 ? pool.query(query, params) : Promise.resolve({ rows: [] }),
        includeIncidentReports ? pool.query(incidentQuery, incidentParams) : Promise.resolve({ rows: [] }),
      ]);
      const combinedRows = [...result.rows, ...incidentResult.rows, ...rolloverRows].sort((a, b) => {
        const dateA = a.game_date ? new Date(a.game_date).getTime() : -Infinity;
        const dateB = b.game_date ? new Date(b.game_date).getTime() : -Infinity;
        return dateB - dateA;
      });
      // No review row yet = implicitly 'pending' - reflect that in the
      // response rather than leaving status null for the frontend to
      // special-case. Now applies uniformly to cards AND incident reports,
      // since both have a real pending/reviewed workflow.
      // Season of each row (FA26, NAT26, SP27 ...) from the program of its game. Rolled-over
      // suspensions belong to the tournament they were rolled into.
      const gameIds = [...new Set(combinedRows.map(r => r.game_id).filter(Boolean))];
      const programByGame = new Map();
      if (gameIds.length) {
        const pr = await pool.query('SELECT game_id, program_name FROM schedule_games_cache WHERE game_id = ANY($1)', [gameIds]);
        for (const p of pr.rows) programByGame.set(p.game_id, p.program_name);
      }
      const rolloverSeason = seasonCodeOf(TOURNAMENT_SEASON_NAMES[0]);
      const rows = combinedRows.map(row => ({
        ...row,
        status: row.status || 'pending',
        season: String(row.entry_id || '').startsWith('rollover-') ? rolloverSeason : (seasonCodeOf(programByGame.get(row.game_id)) || null),
      }));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ misconduct: rows }));
    } catch (err) {
      console.error('[api/misconduct] Error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // POST /api/misconduct/incident/:gameId/review — update an Incident
  // Report's pending/reviewed status and committee notes. No suspension
  // logic here at all (incident reports never have one) - matched by
  // game_id, not an entry_id, since an incident report isn't tied to one
  // match_report_entries row. Kept as its own endpoint/path rather than
  // reusing /api/misconduct/:entryId/review, whose :entryId is numeric-only
  // and whose logic assumes a real match_report_entries row exists.
  const incidentReviewMatch = url.pathname.match(/^\/api\/misconduct\/incident\/([^/]+)\/review$/);
  if (req.method === 'POST' && incidentReviewMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const gameId = decodeURIComponent(incidentReviewMatch[1]);

    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }

      const { status, committeeNotes } = payload;
      const VALID_STATUSES = ['pending', 'reviewed'];
      if (!VALID_STATUSES.includes(status)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'status must be one of: ' + VALID_STATUSES.join(', ') }));
      }

      try {
        await pool.query(
          `INSERT INTO incident_report_reviews (game_id, status, committee_notes, reviewed_by, reviewed_at, updated_at)
           VALUES ($1, $2, $3, $4, now(), now())
           ON CONFLICT (game_id) DO UPDATE SET
             status = EXCLUDED.status, committee_notes = EXCLUDED.committee_notes,
             reviewed_by = EXCLUDED.reviewed_by, reviewed_at = now(), updated_at = now()`,
          [gameId, status, committeeNotes || null, session.name]
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        console.error('[api/misconduct/incident/review POST] Error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // POST /api/misconduct/:entryId/review — update review status, notes, and
  // (if a suspension already exists for this entry) the current games
  // suspended. NEVER creates or deletes a suspension - matchday already
  // auto-created it at submission time, and it is never removed.
  const reviewMatch = url.pathname.match(/^\/api\/misconduct\/(\d+)\/review$/);
  if (req.method === 'POST' && reviewMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const entryId = parseInt(reviewMatch[1], 10);

    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }

      const { status, committeeNotes, gamesSuspended } = payload;
      const VALID_STATUSES = ['pending', 'reviewed'];
      if (!VALID_STATUSES.includes(status)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'status must be one of: ' + VALID_STATUSES.join(', ') }));
      }

      // gamesSuspended is only meaningful/settable if a suspension already
      // exists for this entry (i.e. it was a Red Card - Yellow Cards never
      // get one). If provided, it must be a non-negative integer (0 is
      // valid - e.g. a 1-game standard reduced to 0 on appeal).
      let parsedGames = null;
      if (gamesSuspended !== undefined && gamesSuspended !== null && gamesSuspended !== '') {
        parsedGames = parseInt(gamesSuspended, 10);
        if (!Number.isInteger(parsedGames) || parsedGames < 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Games Suspended must be a non-negative number.' }));
        }
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const reviewResult = await client.query(
          `INSERT INTO misconduct_reviews (entry_id, status, committee_notes, reviewed_by, reviewed_at, updated_at)
           VALUES ($1, $2, $3, $4, now(), now())
           ON CONFLICT (entry_id) DO UPDATE SET
             status = EXCLUDED.status, committee_notes = EXCLUDED.committee_notes,
             reviewed_by = EXCLUDED.reviewed_by, reviewed_at = now(), updated_at = now()
           RETURNING id`,
          [entryId, status, committeeNotes || null, session.name]
        );
        const reviewId = reviewResult.rows[0].id;

        let suspensionUpdated = false;
        if (parsedGames !== null) {
          // UPDATE only - if no suspension row exists for this entry (e.g.
          // it's a Yellow Card, or something went wrong at submission),
          // this correctly affects 0 rows rather than creating one here.
          const updateResult = await client.query(
            `UPDATE suspensions SET games_suspended = $1, review_id = $2 WHERE entry_id = $3`,
            [parsedGames, reviewId, entryId]
          );
          suspensionUpdated = updateResult.rowCount > 0;
        }

        await client.query('COMMIT');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, suspensionUpdated, gamesSuspended: parsedGames }));
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[api/misconduct/review POST] Error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      } finally {
        client.release();
      }
    });
    return;
  }

  // ---- Team kits -----------------------------------------------------------
  // GET /api/stats - player stats (goals, YC, RC) and team stats (GP, GF, GA, GD) from submitted
  // match reports, for the selected season. Filters: gender (Men/Women), conference (comma list).
  if (req.method === 'GET' && url.pathname === '/api/stats') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    try {
      const { groups, sel } = await resolveSeason(url.searchParams.get('season'));
      const progs = sel ? sel.programs.map(p => p.toLowerCase()) : [];
      const genderFilter = url.searchParams.get('gender') || '';
      const confFilter = (url.searchParams.get('conference') || '').split(',').filter(Boolean);
      const gameSql = (extra) => `
        SELECT mrs.game_id, mrs.division_id, mrs.gender, mrs.team1_id, mrs.team1_name, mrs.team1_score,
               mrs.team2_id, mrs.team2_name, mrs.team2_score
        FROM match_report_scores mrs
        WHERE mrs.game_id IN (SELECT game_id FROM schedule_games_cache WHERE LOWER(COALESCE(program_name, '')) = ANY($1))
        ${extra}`;
      let gameRows;
      try { gameRows = (await pool.query(gameSql('AND NOT EXISTS (SELECT 1 FROM forfeit_flags f WHERE f.game_id = mrs.game_id)'), [progs])).rows; }
      catch (e) { gameRows = (await pool.query(gameSql(''), [progs])).rows; } // no forfeit_flags table
      const confOf = (divId) => { const i = divId ? DIVISION_LOOKUP[divId] : null; return i ? i.conference : null; };
      // A team's conference is the same in every season, but tournament games sit in tournament
      // divisions that have no conference. So learn each team's conference from its regular-season
      // games (division -> conference) and look tournament teams up by name + gender.
      const norm = (n) => String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const confByName = new Map();
      const nameRows = await pool.query(`
        SELECT DISTINCT division_id, gender, team_name FROM (
          SELECT division_id, gender, home_team AS team_name FROM schedule_games_cache
          UNION SELECT division_id, gender, away_team FROM schedule_games_cache
        ) t WHERE team_name IS NOT NULL AND division_id IS NOT NULL`);
      for (const r of nameRows.rows) {
        const c = confOf(r.division_id);
        if (!c) continue;
        const info = DIVISION_LOOKUP[r.division_id];
        confByName.set(norm(r.team_name) + '|' + (r.gender || (info && info.gender) || ''), c);
      }
      const teamConf = (divId, name, gender) => confOf(divId) || confByName.get(norm(name) + '|' + (gender || '')) || null;
      const teams = new Map();
      const gameGender = new Map();
      const addTeam = (id, name, gender, divId, gf, ga) => {
        const key = id || name;
        if (!teams.has(key)) teams.set(key, { team_id: id, team_name: name, gender, conference: teamConf(divId, name, gender), gp: 0, gf: 0, ga: 0 });
        const t = teams.get(key);
        t.team_name = name || t.team_name; t.gp += 1; t.gf += gf; t.ga += ga;
        t.gender = t.gender || gender;
        if (!t.conference) t.conference = teamConf(divId, name, gender);
      };
      for (const g of gameRows) {
        const info = DIVISION_LOOKUP[g.division_id];
        const gender = g.gender || (info && info.gender) || null;
        if (genderFilter && gender !== genderFilter) continue;
        gameGender.set(g.game_id, gender);
        const s1 = parseInt(g.team1_score, 10) || 0, s2 = parseInt(g.team2_score, 10) || 0;
        addTeam(g.team1_id, g.team1_name, gender, g.division_id, s1, s2);
        addTeam(g.team2_id, g.team2_name, gender, g.division_id, s2, s1);
      }
      // Conference filter applies to each TEAM (a game between a West and an East team still
      // counts toward the West team's stats when West is selected).
      const keepConf = (c) => !confFilter.length || confFilter.includes(c);
      const keptTeams = [...teams.values()].filter(t => keepConf(t.conference));
      const confByTeamId = new Map([...teams.values()].map(t => [t.team_id, t.conference]));
      const players = new Map();
      const ids = [...gameGender.keys()];
      if (ids.length) {
        const er = await pool.query(
          `SELECT game_id, team_id, team_name, profile_id, name, event_type, reason
             FROM match_report_entries WHERE game_id = ANY($1) AND person_type = 'player'`, [ids]);
        for (const e of er.rows) {
          const conf = confByTeamId.get(e.team_id) || null;
          if (!keepConf(conf)) continue;
          const key = (e.profile_id || e.name) + '|' + (e.team_id || '');
          if (!players.has(key)) players.set(key, { profile_id: e.profile_id, name: e.name, team_id: e.team_id, team_name: e.team_name, conference: conf, gender: gameGender.get(e.game_id), goals: 0, yc: 0, rc: 0, og: 0 });
          const p = players.get(key);
          if (e.event_type === 'Goal') { if (e.reason === 'Own Goal') p.og += 1; else p.goals += 1; }
          else if (e.event_type === 'Yellow Card') p.yc += 1;
          else if (e.event_type === 'Red Card') p.rc += 1;
        }
      }
      const conferences = [...new Set(Object.values(DIVISION_LOOKUP).map(d => d.conference).filter(Boolean))].sort();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        seasons: groups.map(g => ({ key: g.key, label: g.label, code: g.code, tournament: g.tournament })),
        season: sel ? sel.key : null,
        conferences,
        games: gameGender.size,
        players: [...players.values()],
        teams: keptTeams.map(t => ({ ...t, gd: t.gf - t.ga })),
      }));
    } catch (err) {
      console.error('[api/stats] Error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // GET /api/schedule-changes?days=14&game_id=... - what the schedule syncs found changed in SportsEngine.
  if (req.method === 'GET' && url.pathname === '/api/schedule-changes') {
    const session = await getSession(cookies.admin_session);
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not logged in' })); }
    try {
      const days = Math.min(Math.max(parseInt(url.searchParams.get('days'), 10) || 14, 1), 365);
      const gameId = url.searchParams.get('game_id');
      const r = await pool.query(
        `SELECT ch.*, EXISTS (SELECT 1 FROM match_report_scores m WHERE m.game_id = ch.game_id) AS has_report_now
           FROM schedule_game_changes ch
          WHERE ch.detected_at >= now() - ($1 || ' days')::interval ${gameId ? 'AND ch.game_id = $2' : ''}
          ORDER BY ch.detected_at DESC LIMIT 1000`,
        gameId ? [String(days), gameId] : [String(days)]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ changes: r.rows, season: { start: SEASON_SYNC_START, end: SEASON_SYNC_END, intervalMinutes: SEASON_SYNC_INTERVAL_MINUTES } }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // POST /api/season-sync/run - read the whole season from SportsEngine right now (runs in the background).
  if (req.method === 'POST' && url.pathname === '/api/season-sync/run') {
    const session = await getSession(cookies.admin_session);
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not logged in' })); }
    if (!SEASON_SYNC_START || !SEASON_SYNC_END) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'SEASON_SYNC_START / SEASON_SYNC_END are not set on this deployment.' }));
    }
    if (seasonSyncRunning) { res.writeHead(409, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'A season sync is already running.' })); }
    runSeasonSync('manual');
    res.writeHead(202, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ started: true }));
  }

  // POST /api/rosters/sync - read every season team's roster from SportsEngine now (runs in the background).
  if (req.method === 'POST' && url.pathname === '/api/rosters/sync') {
    const session = await getSession(cookies.admin_session);
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not logged in' })); }
    if (rosterSyncRunning) { res.writeHead(409, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'A roster read is already running.' })); }
    runRosterSync('manual');
    res.writeHead(202, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ started: true }));
  }

  // GET /api/season-sync/status - when the whole season and specific dates were last read, plus the latest few runs.
  if (req.method === 'GET' && url.pathname === '/api/season-sync/status') {
    const session = await getSession(cookies.admin_session);
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not logged in' })); }
    try {
      const q = (kind) => pool.query('SELECT kind, trigger, range_from, range_to, started_at, finished_at, games_read, complete, error, note FROM schedule_sync_runs WHERE kind = $1 ORDER BY id DESC LIMIT 1', [kind]);
      const recent = await pool.query('SELECT kind, trigger, range_from, range_to, finished_at, games_read, complete, error FROM schedule_sync_runs ORDER BY id DESC LIMIT 8');
      const [season, dates, rosters] = await Promise.all([q('season'), q('dates'), q('rosters')]);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ running: seasonSyncRunning, rosterRunning: rosterSyncRunning, intervalMinutes: SEASON_SYNC_INTERVAL_MINUTES, season: season.rows[0] || null, dates: dates.rows[0] || null, rosters: rosters.rows[0] || null, recent: recent.rows }));
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ running: seasonSyncRunning, season: null, dates: null, recent: [], note: 'No runs recorded yet.' }));
    }
  }

  // POST /api/season-sync/dates  {from, to}  (Eastern YYYY-MM-DD) - re-read just those days from SportsEngine now.
  if (req.method === 'POST' && url.pathname === '/api/season-sync/dates') {
    const session = await getSession(cookies.admin_session);
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not logged in' })); }
    let body = '';
    for await (const chunk of req) body += chunk;
    let from = '', to = '';
    try { const j = JSON.parse(body || '{}'); from = String(j.from || '').trim(); to = String(j.to || j.from || '').trim(); } catch (e) {}
    const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + 'T12:00:00Z'));
    if (!ok(from) || !ok(to) || to < from) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Pick a valid from date and to date.' })); }
    if ((Date.parse(to) - Date.parse(from)) / 86400000 > 62) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Pick at most 62 days at a time (use the whole-season read for more).' })); }
    if (seasonSyncRunning) { res.writeHead(409, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'A sync is already running - try again in a minute.' })); }
    runDateRangeSync(from, to);
    res.writeHead(202, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ started: true, from, to }));
  }

  // GET /schedule-changes - page listing the changes above. Same auth gate as the main page.
  if (req.method === 'GET' && url.pathname === '/schedule-changes') {
    const session = await getSession(cookies.admin_session);
    if (!session) { res.writeHead(302, { Location: '/oauth/login' }); return res.end(); }
    return fs.readFile(path.join(__dirname, 'schedule_changes.html'), 'utf8', (err, data) => {
      if (err) { res.writeHead(404); return res.end('schedule_changes.html not found - make sure it is in the same folder as server.js'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(TOURNAMENT_MODE ? injectTournamentConfig(data) : data);
    });
  }

  // GET /api/seasons - the seasons the admin console can switch between, plus the default.
  if (req.method === 'GET' && url.pathname === '/api/seasons') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    try {
      const { groups, sel } = await resolveSeason(null);
      // In tournament mode, the season that is the tournament this deployment runs.
      const tn = TOURNAMENT_MODE ? groups.find(g => g.programs.some(p => TOURNAMENT_SEASON_NAMES.some(n => p.toLowerCase().includes(n.toLowerCase())))) : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ seasons: groups.map(g => ({ key: g.key, label: g.label, code: g.code, tournament: g.tournament })), default: sel ? sel.key : null, tournamentKey: tn ? tn.key : null }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // GET /api/kits - every team (full league list + anything in the schedule
  // cache) with its four kits, for the Kits page.
  // PUT /api/team-livestream/<teamId>  {url}  - set (or clear, with an empty url) a team's livestream link.
  const streamMatch = url.pathname.match(/^\/api\/team-livestream\/([^/]+)$/);
  if (req.method === 'PUT' && streamMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not logged in' })); }
    try {
      const teamId = decodeURIComponent(streamMatch[1]).slice(0, 80);
      const payload = await readJsonBody(req, 4 * 1024);
      let link = String(payload.url == null ? '' : payload.url).trim();
      if (!link) {
        await pool.query('DELETE FROM team_livestreams WHERE team_id = $1', [teamId]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, url: '' }));
      }
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(link)) link = 'https://' + link; // allow pasting "youtube.com/..." without the scheme
      let parsed;
      try { parsed = new URL(link); } catch (e) { parsed = null; }
      if (!parsed || parsed.protocol !== 'https:' || !parsed.hostname.includes('.') || link.length > 500) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Enter a full https:// link (up to 500 characters).' }));
      }
      await pool.query(
        `INSERT INTO team_livestreams (team_id, url, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (team_id) DO UPDATE SET url = EXCLUDED.url, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [teamId, parsed.toString(), session.name || null]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, url: parsed.toString() }));
    } catch (err) {
      console.error('[api/team-livestream PUT] Error:', err.message);
      res.writeHead(err.statusCode || 500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/kits') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    try {
      if (kitTeamListFromFile === null) loadKitTeamListFile();
      const { groups: seasons, sel, currentTournament: isCurrentTournament } = await resolveSeason(url.searchParams.get('season'));
      const lc = (v) => String(v || '').toLowerCase();
      const kitRows = await pool.query('SELECT * FROM team_kits');
      let teamList = [];
      if (isCurrentTournament) teamList = await getTournamentTeams();
      else if (sel) {
        teamList = (await pool.query(`
          SELECT DISTINCT team_id, team_name, division_id, gender FROM (
            SELECT home_team_id AS team_id, home_team AS team_name, division_id, gender, program_name FROM schedule_games_cache
            UNION
            SELECT away_team_id, away_team, division_id, gender, program_name FROM schedule_games_cache
          ) t WHERE team_id IS NOT NULL AND LOWER(COALESCE(program_name, '')) = ANY($1)
        `, [sel.programs.map(lc)])).rows;
      }
      const byTeam = new Map();
      for (const t of teamList) {
        if (!t.team_id || byTeam.has(t.team_id)) continue;
        byTeam.set(t.team_id, t);
      }
      const kits = groupKitRows(kitRows.rows);
      const streamRows = await pool.query('SELECT team_id, url FROM team_livestreams').catch(() => ({ rows: [] }));
      const streams = new Map(streamRows.rows.map(r => [r.team_id, r.url]));
      const teams = [...byTeam.values()]
        .filter(t => !OZARK_KIT_EXCLUDED_DIVISIONS.includes(t.division_id))
        .map(t => {
          const info = t.division_id ? DIVISION_LOOKUP[t.division_id] : null;
          return {
            team_id: t.team_id,
            team_name: t.team_name,
            division_id: t.division_id || null,
            division_name: info ? info.name : null,
            conference: info ? info.conference : null,
            gender: t.gender || (info && info.gender) || null,
            kits: kits[t.team_id] || {},
            livestream_url: streams.get(t.team_id) || '',
          };
        })
        .sort((a, b) => (a.team_name || '').localeCompare(b.team_name || ''));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ teams, seasons: seasons.map(g => ({ key: g.key, label: g.label, code: g.code, tournament: g.tournament })), season: sel ? sel.key : null, uploadConfigured: !!(SUPABASE_URL && SUPABASE_SERVICE_KEY) }));
    } catch (err) {
      console.error('[api/kits] Error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // PUT /api/kits/:teamId/:kitType - save the three colors for one kit.
  // Body: { jersey_color, shorts_color, socks_color } - each "#RRGGBB" or null.
  const kitColorsMatch = url.pathname.match(/^\/api\/kits\/([^/]+)\/([a-z_]+)$/);
  if (req.method === 'PUT' && kitColorsMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const teamId = decodeURIComponent(kitColorsMatch[1]);
    const kitType = kitColorsMatch[2];
    if (!KIT_TYPES.includes(kitType)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unknown kit type' }));
    }
    try {
      const payload = await readJsonBody(req, 10 * 1024);
      const colors = {};
      for (const k of ['jersey_color', 'shorts_color', 'socks_color']) {
        const v = payload[k];
        if (v == null || v === '') { colors[k] = null; continue; }
        if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `${k} must be a #RRGGBB color` }));
        }
        colors[k] = v.toUpperCase();
      }
      await pool.query(
        `INSERT INTO team_kits (team_id, kit_type, jersey_color, shorts_color, socks_color, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (team_id, kit_type) DO UPDATE SET
           jersey_color = EXCLUDED.jersey_color, shorts_color = EXCLUDED.shorts_color,
           socks_color = EXCLUDED.socks_color, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [teamId, kitType, colors.jersey_color, colors.shorts_color, colors.socks_color, session.name || null]
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    } catch (err) {
      console.error('[api/kits PUT] Error:', err.message);
      res.writeHead(err.statusCode || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // POST /api/kits/:teamId/:kitType/image/:part - upload the photo for ONE
  // part of a kit (part = jersey | shorts | socks).
  // Body: { contentType, dataBase64 } (the page downsizes before sending).
  // DELETE on the same path removes it.
  const kitImageMatch = url.pathname.match(/^\/api\/kits\/([^/]+)\/([a-z_]+)\/image\/(jersey|shorts|socks)$/);
  if ((req.method === 'POST' || req.method === 'DELETE') && kitImageMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const teamId = decodeURIComponent(kitImageMatch[1]);
    const kitType = kitImageMatch[2];
    const part = kitImageMatch[3];
    const col = part + '_image_url'; // safe: part is whitelisted by the route regex
    if (!KIT_TYPES.includes(kitType)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unknown kit type' }));
    }
    try {
      const prior = await pool.query(`SELECT ${col} AS image_url FROM team_kits WHERE team_id = $1 AND kit_type = $2`, [teamId, kitType]);
      const oldUrl = (prior.rows[0] && prior.rows[0].image_url) || null;
      if (req.method === 'POST') {
        const payload = await readJsonBody(req, Math.ceil(KIT_IMAGE_MAX_BYTES * 1.4) + 2048);
        const ext = KIT_IMAGE_TYPES[payload.contentType];
        if (!ext || typeof payload.dataBase64 !== 'string') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Image must be JPEG, PNG or WebP.' }));
        }
        const buf = Buffer.from(payload.dataBase64, 'base64');
        if (!buf.length || buf.length > KIT_IMAGE_MAX_BYTES) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Image is empty or larger than 4 MB.' }));
        }
        // New object name each upload so the CDN/browser never serves a stale photo.
        const storagePath = `${encodeURIComponent(teamId)}/${kitType}-${part}-${Date.now()}.${ext}`;
        await supabaseStorageRequest('POST', storagePath, buf, payload.contentType);
        const imageUrl = kitPublicUrl(storagePath);
        await pool.query(
          `INSERT INTO team_kits (team_id, kit_type, ${col}, updated_by) VALUES ($1, $2, $3, $4)
           ON CONFLICT (team_id, kit_type) DO UPDATE SET ${col} = EXCLUDED.${col}, updated_at = now(), updated_by = EXCLUDED.updated_by`,
          [teamId, kitType, imageUrl, session.name || null]
        );
        if (oldUrl) deleteKitImageIfUnused(oldUrl).catch((e) => console.warn('[kits] Could not delete old image:', e.message));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, image_url: imageUrl }));
      }
      await pool.query(`UPDATE team_kits SET ${col} = NULL, updated_at = now(), updated_by = $3 WHERE team_id = $1 AND kit_type = $2`,
        [teamId, kitType, session.name || null]);
      if (oldUrl) deleteKitImageIfUnused(oldUrl).catch((e) => console.warn('[kits] Could not delete old image:', e.message));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    } catch (err) {
      console.error('[api/kits image] Error:', err.message);
      res.writeHead(err.statusCode || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // POST /api/match-reports/:gameId/kit-assignments - set which kit each PART
  // of each team's outfield and goalkeeper kit comes from, for this game.
  // Body: { assignments: [{ team_id, out_jersey, out_shorts, out_socks,
  // gk_jersey, gk_shorts, gk_socks }] } - out_* are 'home'|'away'|null,
  // gk_* are 'gk_primary'|'gk_secondary'|null (null = default). All six null
  // clears that team's choices for the game.
  const kitAssignMatch = url.pathname.match(/^\/api\/match-reports\/([^/]+)\/kit-assignments$/);
  if (req.method === 'POST' && kitAssignMatch) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not logged in' }));
    }
    const gameId = decodeURIComponent(kitAssignMatch[1]);
    try {
      const payload = await readJsonBody(req, 20 * 1024);
      const list = Array.isArray(payload.assignments) ? payload.assignments : [];
      for (const a of list) {
        const ok = a && typeof a.team_id === 'string' && a.team_id
          && ASSIGNMENT_FIELDS.every(([f, allowed]) => a[f] == null || allowed.includes(a[f]));
        if (!ok) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Invalid kit assignment.' }));
        }
      }
      for (const a of list) {
        const vals = ASSIGNMENT_FIELDS.map(([f]) => a[f] || null);
        if (vals.every(v => v == null)) {
          await pool.query('DELETE FROM game_kit_assignments WHERE game_id = $1 AND team_id = $2', [gameId, a.team_id]);
        } else {
          // outfield_kit / gk_kit (legacy whole-kit columns) are explicitly nulled
          // so the one-time carry-over at startup can never resurrect old values.
          await pool.query(
            `INSERT INTO game_kit_assignments (game_id, team_id, out_jersey, out_shorts, out_socks, gk_jersey, gk_shorts, gk_socks, outfield_kit, gk_kit, set_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9)
             ON CONFLICT (game_id, team_id) DO UPDATE SET
               out_jersey = EXCLUDED.out_jersey, out_shorts = EXCLUDED.out_shorts, out_socks = EXCLUDED.out_socks,
               gk_jersey = EXCLUDED.gk_jersey, gk_shorts = EXCLUDED.gk_shorts, gk_socks = EXCLUDED.gk_socks,
               outfield_kit = NULL, gk_kit = NULL, set_by = EXCLUDED.set_by, set_at = now()`,
            [gameId, a.team_id, ...vals, session.name || null]
          );
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    } catch (err) {
      console.error('[api/match-reports kit-assignments] Error:', err.message);
      res.writeHead(err.statusCode || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // GET /kits - the all-team kits page. Same auth gate as the other pages.
  if (req.method === 'GET' && url.pathname === '/kits') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(302, { Location: '/oauth/login' });
      return res.end();
    }
    fs.readFile(path.join(__dirname, 'kits.html'), 'utf8', (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('kits.html not found — make sure it is in the same folder as server.js');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(TOURNAMENT_MODE ? injectTournamentConfig(data) : data);
    });
    return;
  }

  // GET /misconduct — the misconduct review list (this used to be the home page at /).
  if (req.method === 'GET' && url.pathname === '/misconduct') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(302, { Location: '/oauth/login' });
      return res.end();
    }
    fs.readFile(HTML_FILE, 'utf8', (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('misconduct.html not found — make sure it is in the same folder as server.js');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(TOURNAMENT_MODE ? injectTournamentConfig(data) : data);
    });
    return;
  }

  // GET /tournament - tournament setup: division tiers and rolled-over
  // suspensions. Only exists in tournament mode.
  if (TOURNAMENT_MODE && req.method === 'GET' && url.pathname === '/tournament') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(302, { Location: '/oauth/login' });
      return res.end();
    }
    fs.readFile(path.join(__dirname, 'tournament.html'), 'utf8', (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('tournament.html not found — make sure it is in the same folder as server.js');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(injectTournamentConfig(data));
    });
    return;
  }

  // GET /stats — player and team stats page. Same auth gate as the main page.
  if (req.method === 'GET' && url.pathname === '/stats') {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(302, { Location: '/oauth/login' });
      return res.end();
    }
    fs.readFile(path.join(__dirname, 'stats.html'), 'utf8', (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('stats.html not found — make sure it is in the same folder as server.js');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(TOURNAMENT_MODE ? injectTournamentConfig(data) : data);
    });
    return;
  }

  // GET / (home page) and /match-reports — running list of submitted match reports. Same
  // auth gate as the main page. The misconduct list now lives at /misconduct.
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/match-reports')) {
    const session = await getSession(cookies.admin_session);
    if (!session) {
      res.writeHead(302, { Location: '/oauth/login' });
      return res.end();
    }
    fs.readFile(path.join(__dirname, 'match-reports.html'), 'utf8', (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('match-reports.html not found — make sure it is in the same folder as server.js');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(TOURNAMENT_MODE ? injectTournamentConfig(data) : data);
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, async () => {
  console.log(`Admin console server running on port ${PORT}`);
  if (!ADMIN_BASE_URL) {
    console.warn('WARNING: ADMIN_BASE_URL not set. OAuth login will not work until this is configured.');
  }
  if (!process.env.DATABASE_URL) {
    console.warn('WARNING: no DATABASE_URL set. Database calls will fail until this is configured.');
  } else {
    try {
      await pool.query('SELECT 1');
      console.log('[postgres] Connected successfully.');
    } catch (err) {
      console.error('[postgres] Connection test FAILED:', err.message);
    }
  }
  if (!SE_CLIENT_ID || !SE_CLIENT_SECRET || !SE_DATA_REFRESH_TOKEN || !SE_ORG_ID) {
    console.warn('WARNING: one or more SportsEngine env vars are missing (SE_CLIENT_ID, SE_CLIENT_SECRET, SE_DATA_REFRESH_TOKEN, SE_ORG_ID) - the automatic background sync will fail until they are set.');
  }
  // Ensure the team-logo columns exist, then kick off the automatic
  // background sync (moved here from the match-ribbon app) once immediately
  // so there's fresh data right away, then on the configured interval.
  await ensureLogoColumns();
  await ensureScheduleChangeTables();
  await ensureSeManualEntryTable();
  await ensureScoreEditColumns();
  await ensureTeamKitsTable();
  await ensureGameKitAssignmentsTable();
  loadKitTeamListFile();
  if (TOURNAMENT_MODE) {
    // Tournament deployment: sync only the tournament dates (not the rolling
    // season window), more often since scores and schedules change quickly.
    console.log(`[tournament] TOURNAMENT_MODE on: ${TOURNAMENT_NAME}, ${TOURNAMENT_START} to ${TOURNAMENT_END} (Eastern).`);
    await ensureTournamentTables();
    if (process.env.SCHEDULE_BACKFILL_FROM) runScheduleBackfill(process.env.SCHEDULE_BACKFILL_FROM.trim());
    runTournamentSync();
    setInterval(runTournamentSync, TOURNAMENT_SYNC_INTERVAL_MINUTES * 60 * 1000);
  } else {
    if (process.env.SCHEDULE_BACKFILL_FROM) runScheduleBackfill(process.env.SCHEDULE_BACKFILL_FROM.trim());
    runAutomaticScheduleSync();
    setInterval(runAutomaticScheduleSync, RIBBON_SYNC_INTERVAL_MINUTES * 60 * 1000);
    if (SEASON_SYNC_START && SEASON_SYNC_END) {
      // First full read a minute after boot (the rolling sync above goes first), then several times a day.
      setTimeout(() => runSeasonSync('startup'), 60 * 1000);
      setInterval(() => runSeasonSync('timer'), SEASON_SYNC_INTERVAL_MINUTES * 60 * 1000);
      // Rosters: first read a few minutes after boot (after the schedule has been read), then twice a day.
      setTimeout(() => runRosterSync('startup'), 4 * 60 * 1000);
      setInterval(() => runRosterSync('timer'), ROSTER_SYNC_INTERVAL_MINUTES * 60 * 1000);
    }
  }
});
