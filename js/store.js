/* Data layer.
 *
 * A record is the one shape everything in the app is stored as:
 *
 *   { id, type, at, end, note, data, updatedAt, dirty, deleted }
 *
 *   type      which feature it belongs to ('feed', 'sleep', 'growth', …)
 *   at        when it happened (ms)
 *   end       when it finished, or null for point-in-time records
 *   data      the feature's own payload — nothing outside that feature reads it
 *   updatedAt last change, wall clock (ms) — for display and tombstone expiry
 *   rev       the server's sequence number for this record; 0 until it syncs.
 *             Ordering by rev rather than by clock is what keeps sync correct
 *             when a phone's time is wrong.
 *   dirty     changed locally and not yet pushed
 *   deleted   a tombstone, so a delete on one phone reaches the other
 *
 * Deletes are tombstones rather than removals: without them, a record deleted
 * here would simply be re-sent by the other device on its next sync.
 */
const Store = (() => {
  const KEY = 'nayla.records.v2';
  const LEGACY_KEY = 'nayla.entries.v1';
  const SETTINGS_KEY = 'nayla.settings.v1';

  const DEFAULT_SETTINGS = {
    // Blank until the first-run setup asks. Every screen already falls back
    // to "Baby" and an unknown age when these are empty.
    name: '',
    dob: '',
    setupDone: false,          // the first-run setup has been answered (see load)
    units: 'ml',
    growthUnits: 'metric',     // 'metric' (kg, cm) or 'imperial' (lb, in)
    sex: 'girl',               // picks the WHO growth chart
    trackers: {},              // { solids: false, … } — anything missing is on
    dayStartMode: 'midnight',  // her day starts at 'midnight', a 'fixed' time, 'sunrise' or 'subuh'
    dayStartTime: '06:00',     // the fixed time; also the fallback until the sun can be worked out
    subuhMethod: 'jakim',      // which Fajr angle — see Day.SUBUH
    place: null,               // { lat, lon } to about a km, for sunrise/Subuh; this phone only
    syncUrl: '',
    syncKey: '',
    syncCode: '',
    photoKey: '',              // encrypts shared photos; travels only in the pairing QR
    guestToken: '',            // set only on a babysitter's phone — see guest.js
    guestLabel: '',
    guestCanLog: true,
    guestUntil: null,
    lastPulledAt: 0,
    lastFullPullAt: 0,
  };

  /** Tombstones older than this are dropped; long past any device catching up. */
  const TOMBSTONE_TTL = 90 * 86400000;

  let records = [];
  let settings = { ...DEFAULT_SETTINGS };
  const listeners = new Set();

  /* Derived views of `records`, rebuilt lazily after any change. Every render
   * reads the live list many times over, so it is worked out once, not per call.
   * Callers get the shared array: treat it as read-only. */
  let liveCache = null;
  let index = null;                  // id → record, tombstones included
  const invalidate = () => { liveCache = null; index = null; };
  const byId = id => {
    if (!index) index = new Map(records.map(r => [r.id, r]));
    return index.get(id);
  };

  function load() {
    const saved = readJson(SETTINGS_KEY, {});
    // The first version had `dayStart` ('sunrise' by default). Midnight is the
    // default now; a phone keeps sunrise only if someone actually set it up.
    if (!('dayStartMode' in saved) && 'dayStart' in saved) {
      saved.dayStartMode = saved.dayStart === 'fixed' ? 'fixed'
        : saved.dayStart === 'sunrise' && saved.place ? 'sunrise' : 'midnight';
    }
    delete saved.dayStart;
    settings = { ...DEFAULT_SETTINGS, ...saved };
    const stored = readJson(KEY, null);
    if (stored) {
      records = stored.filter(isRecord);
    } else {
      records = migrateLegacy(readJson(LEGACY_KEY, []));
      if (records.length) persist();       // the v1 key is left untouched
    }
    // Phones from before the setup screen never answered it, but they are
    // plainly set up already: they have a name, a birthday, a log or a
    // household. Only a phone with none of those is new.
    if (!('setupDone' in saved)) {
      settings.setupDone = Boolean(saved.name || saved.dob || records.length ||
        saved.syncCode || saved.guestToken);
    }
    sort();
  }

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  /** v1 entries were { type, start, end, note, method|amount|kind } — flatten into data. */
  function migrateLegacy(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.filter(e => e && Features.has(e.type) && Number.isFinite(e.start)).map(e => {
      const data = {};
      if (e.type === 'feed') {
        data.method = e.method ?? 'bottle';
        data.amount = e.amount ?? null;
      } else if (e.type === 'diaper') {
        data.kind = e.kind ?? 'wet';
      }
      return {
        id: e.id || newId(),
        type: e.type,
        at: e.start,
        end: e.end ?? null,
        note: e.note || '',
        data,
        updatedAt: e.start,
        rev: 0,
        dirty: true,
        deleted: false,
      };
    });
  }

  function isRecord(r) {
    return r && typeof r === 'object' && typeof r.id === 'string' &&
      Features.has(r.type) && Number.isFinite(r.at);
  }

  /** Newest first, tombstones excluded — this is what the UI iterates. */
  function sort() {
    records.sort((a, b) => b.at - a.at);
    invalidate();
  }

  function live() {
    return liveCache ??= records.filter(r => !r.deleted);
  }

  /** Index of the first live record with at < `ms` (the list runs newest first). */
  function firstBefore(list, ms) {
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].at >= ms) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function persist() {
    invalidate();
    try {
      localStorage.setItem(KEY, JSON.stringify(records));
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (err) {
      console.warn('Could not save — storage may be full or blocked.', err);
    }
    listeners.forEach(fn => fn());
  }

  function newId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  return {
    init: load,
    onChange(fn) { listeners.add(fn); },
    notify() { listeners.forEach(fn => fn()); },

    all() { return live(); },

    byType(type) {
      return type === 'all' ? live() : live().filter(r => r.type === type);
    },

    /** Live records that started in [from, to), newest first. */
    between(from, to) {
      const list = live();
      return list.slice(firstBefore(list, to), firstBefore(list, from));
    },

    get(id) {
      const r = byId(id);
      return r && !r.deleted ? r : null;
    },

    latest(type, { completedOnly = false } = {}) {
      return live().find(r => r.type === type && (!completedOnly || r.end != null)) || null;
    },

    /** The sleep currently in progress, if any. */
    activeSleep() {
      return live().find(r => r.type === 'sleep' && r.end == null) || null;
    },

    add(fields) {
      const record = {
        id: newId(), end: null, note: '', data: {},
        rev: 0,
        ...fields,
        updatedAt: Date.now(), dirty: true, deleted: false,
      };
      records.push(record);
      sort();
      persist();
      return record;
    },

    update(id, patch) {
      const record = byId(id);
      if (!record) return null;
      Object.assign(record, patch, { updatedAt: Date.now(), dirty: true });
      sort();
      persist();
      return record;
    },

    remove(id) {
      const record = byId(id);
      if (!record) return false;
      Object.assign(record, { deleted: true, updatedAt: Date.now(), dirty: true });
      persist();
      return true;
    },

    /* ── sync surface ──────────────────────────────────────── */

    /** Everything changed locally and not yet accepted by the server. */
    pending() { return records.filter(r => r.dirty); },

    /** Called once a push is accepted. The authoritative rev arrives on the
     *  next pull, which is why this only has to clear the dirty flag. */
    markPushed(ids) {
      const set = new Set(ids);
      for (const r of records) if (set.has(r.id)) r.dirty = false;
      persist();
    },

    /** Merge rows from the server: higher rev wins, unpushed local edits win.
     *  A dirty record is never overwritten — it hasn't had its turn yet. */
    merge(rows) {
      let changed = 0;
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const local = byId(row.id);
        if (!local) {
          const added = { ...row, dirty: false };
          records.push(added);
          index.set(added.id, added);
          changed++;
        } else if (!local.dirty && (row.rev ?? 0) > (local.rev ?? 0)) {
          Object.assign(local, row, { dirty: false });
          changed++;
        }
      }
      if (changed) { sweepTombstones(); sort(); persist(); }
      return changed;
    },

    settings() { return settings; },

    /** Whether this phone shows a tracker. Turning one off hides it — the
     *  entries stay, keep syncing, and come back when it is turned on. */
    trackerOn(type) { return settings.trackers?.[type] !== false; },

    saveSettings(patch) {
      const rekeyed = 'syncCode' in patch && patch.syncCode !== settings.syncCode;
      settings = { ...settings, ...patch };
      if (rekeyed) {
        // The log belongs to a household, and this is a different household
        // now — one that has never seen any of these records. Hand the whole
        // log over, and drop the revisions, which counted in the old
        // household's sequence and mean nothing in the new one.
        //
        // This is also what carries a phone's own entries INTO a shared log
        // when it pairs for the first time, instead of leaving them behind.
        for (const r of records) { r.rev = 0; r.dirty = true; }
        settings.lastPulledAt = 0;
        settings.lastFullPullAt = 0;
      }
      persist();
    },

    replaceAll(nextRecords, nextSettings) {
      records = nextRecords.filter(isRecord).map(r => ({ ...r, rev: 0, dirty: true }));
      if (nextSettings) settings = { ...DEFAULT_SETTINGS, ...settings, ...nextSettings };
      sort();
      persist();
    },

    clear() {
      // Tombstone rather than drop, so the delete propagates to the other phone.
      const now = Date.now();
      for (const r of records) Object.assign(r, { deleted: true, updatedAt: now, dirty: true });
      persist();
    },

    exportData() {
      return {
        version: 2,
        exportedAt: new Date().toISOString(),
        settings: publicSettings(),
        records: live(),
      };
    },
  };

  /** Settings minus the sync credentials and location — backups shouldn't
   *  carry the secrets, or where you live. */
  function publicSettings() {
    const { syncUrl, syncKey, syncCode, photoKey, lastPulledAt, lastFullPullAt, place,
      guestToken, guestLabel, guestCanLog, guestUntil, ...rest } = settings;
    return rest;
  }

  function sweepTombstones() {
    const cutoff = Date.now() - TOMBSTONE_TTL;
    records = records.filter(r => !(r.deleted && !r.dirty && r.updatedAt < cutoff));
    invalidate();
  }
})();
