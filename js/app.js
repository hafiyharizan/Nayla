/* App wiring: views, live timers, logging, stats, settings, sync UI.
 *
 * This file deliberately knows nothing about what a feed or a diaper is —
 * it renders whatever Features declares. Adding a feature should not need
 * an edit here.
 */
(() => {
  const $ = sel => document.querySelector(sel);
  const RING_CIRCUMFERENCE = 2 * Math.PI * 52;
  const NAP_REFERENCE_MS = 2 * Fmt.HOUR;   // the ring's full sweep while asleep

  Store.init();

  /* ── shell ───────────────────────────────────────────────── */
  /* Opens on Home. The tab is remembered for this browser session only, so
   * a reload — including the one after an app update — keeps you where you
   * were, while opening the app afresh always starts at Home. */
  const VIEW_KEY = 'nayla.view';
  const VIEWS = ['home', 'log', 'growing', 'history', 'settings'];
  let currentView = (() => {
    try {
      const v = sessionStorage.getItem(VIEW_KEY);
      if (v === 'now') return 'log';             // Log was called Now
      return VIEWS.includes(v) ? v : 'home';
    }
    catch { return 'home'; }
  })();

  function showView(name) {
    currentView = name;
    try { sessionStorage.setItem(VIEW_KEY, name); } catch { /* fine */ }
    document.querySelectorAll('.view').forEach(v => { v.hidden = v.dataset.view !== name; });
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('is-on', t.dataset.tab === name));
    window.scrollTo(0, 0);
    if (name === 'home') Carousel.restart();
    render();
    enter();
  }

  /* Cards rise in for a moment when a tab opens. Only then: the 30-second
   * refresh redraws the same cards and must not replay it. */
  let enterTimer;
  function enter() {
    const view = document.querySelector(`.view[data-view="${currentView}"]`);
    document.querySelectorAll('.view.is-entering').forEach(v => v.classList.remove('is-entering'));
    void view.offsetWidth;                       // restart, if it was mid-way
    view.classList.add('is-entering');
    clearTimeout(enterTimer);
    enterTimer = setTimeout(() => view.classList.remove('is-entering'), 1100);
  }

  document.querySelector('.tabbar').addEventListener('click', e => {
    const tab = e.target.closest('.tab');
    if (tab) showView(tab.dataset.tab);
  });

  let toastTimer;
  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    // Long enough to actually read: a sentence of advice needs more than "Saved".
    toastTimer = setTimeout(() => { el.hidden = true; }, Math.max(2400, message.length * 70));
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /** The features this phone shows. Hidden ones keep their entries. */
  function enabled() {
    return Features.all().filter(f => Store.trackerOn(f.type));
  }

  /** Entries of the trackers that are on, newest first. */
  function visibleRecords() {
    return Store.all().filter(r => Store.trackerOn(r.type));
  }

  /* ── chrome built from the registry ──────────────────────── */
  /* Rebuilt on every render, since turning a tracker on or off changes it. */
  function buildChrome() {
    const quick = enabled().filter(f => f.quick);
    $('#quickGrid').innerHTML = quick.map(f =>
      `<button class="quick quick-${f.type}" data-log="${f.type}">
         <span class="quick-icon">${f.icon}</span><span>${f.label}</span>
       </button>`).join('');
    $('#quickTitle').hidden = !quick.length;
    $('#quickGrid').style.setProperty('--cols', quick.length === 4 ? 2 : Math.min(3, quick.length) || 1);

    if (historyFilter !== 'all' && !Store.trackerOn(historyFilter)) historyFilter = 'all';
    $('#historyFilters').innerHTML =
      `<button class="chip ${historyFilter === 'all' ? 'is-on' : ''}" data-filter="all">All</button>` +
      enabled().map(f =>
        `<button class="chip ${historyFilter === f.type ? 'is-on' : ''}" data-filter="${f.type}">${
          ['solids', 'growth', 'med'].includes(f.type) ? f.label : `${f.label}s`}</button>`).join('');

    renderGuestChrome();

    const growingTab = document.querySelector('.tab[data-tab="growing"]');
    growingTab.hidden = !Growing.anyOn();
    if (growingTab.hidden && currentView === 'growing') currentView = 'home';
    document.body.dataset.view = currentView;
    document.querySelectorAll('.view').forEach(v => { v.hidden = v.dataset.view !== currentView; });
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('is-on', t.dataset.tab === currentView));
  }

  /* On a babysitter's phone: no Settings, a strip saying whose log this is,
   * and nothing to log with if she may only look. */
  function renderGuestChrome() {
    const guest = Guest.on();
    const s = Store.settings();
    // Past its end time with no signal to hear it from the server: the
    // phone ends it on its own.
    if (guest && s.guestUntil && Date.now() > s.guestUntil) { Guest.wipe(true); return; }
    document.body.classList.toggle('is-guest', guest);
    document.body.classList.toggle('is-guest-view', guest && !Guest.canLog());
    document.querySelector('.tab[data-tab="settings"]').hidden = guest;
    if (guest && currentView === 'settings') currentView = 'home';
    $('#guestBar').hidden = !guest;
    if (!guest) return;
    $('#guestBarTitle').textContent = `${s.name || 'Baby'}'s log, shared with ${s.guestLabel || 'you'}`;
    $('#guestBarSub').textContent =
      `${cap(Guest.untilWords(s.guestUntil))}${Guest.canLog() ? '' : ' · view only'}`;
  }

  const cap = t => t.charAt(0).toUpperCase() + t.slice(1);

  /* ── since last ──────────────────────────────────────────── */
  /** Above the log buttons: how long she has been awake (or asleep), and
   *  how long since each tracker's last entry that has a status (feed,
   *  diaper) — what it was, and at what time. */
  function since() {
    const s = Store.settings();
    const out = [];
    if (Store.trackerOn('sleep')) {
      const st = Wake.state(Store.all(), Fmt.ageMonths(s.dob));
      // A stale reading is a gap in the log, not a real duration.
      const unknown = st.elapsedMs == null || st.stale;
      const value = unknown ? '—' : Fmt.duration(st.elapsedMs);
      let detail = '', meta = '', progress = null;
      if (st.sleeping) { detail = `since ${Fmt.clock(st.since)}`; }
      else if (st.forgotten) detail = 'A sleep was left running';
      else if (unknown) detail = 'No sleep logged lately';
      else {
        meta = `woke ${Fmt.clock(st.since)}`;
        if (st.range) {
          progress = Math.min(1, st.ratio ?? 0);
          detail = st.status === 'over' ? 'Past her window'
            : st.status === 'due' ? 'Sleep window now'
            : `Aim ${Fmt.duration(st.range.min * Fmt.MIN)}–${Fmt.duration(st.range.max * Fmt.MIN)}`;
        }
      }
      out.push({ type: 'sleep', icon: st.sleeping ? Features.get('sleep').icon : '☀️',
        label: st.sleeping ? 'Asleep' : 'Awake', value, detail, meta, progress,
        state: st.sleeping ? 'is-sleeping' : st.status === 'over' ? 'is-over' : '' });
    }
    for (const f of Features.all().filter(f => f.statusLabel && f.type !== 'sleep' && Store.trackerOn(f.type))) {
      const record = Store.latest(f.type, { completedOnly: Boolean(f.statusCompletedOnly) });
      const what = record ? f.status?.(record, s) : '';
      out.push({ type: f.type, icon: f.icon, label: f.statusLabel,
        value: record ? f.statusValue(record, s) : '—',
        detail: record ? what : 'Nothing logged yet',
        meta: record ? `at ${Fmt.clock(record.at)}` : '',
        progress: null, state: '' });
    }
    return out;
  }

  function renderSince() {
    const list = since();
    const box = $('#logSince');
    box.hidden = !list.length;
    box.style.setProperty('--cols', list.length || 1);
    box.innerHTML = list.map((t, i) => `
      <div class="since since-${t.type} ${t.state}" style="--i:${i}">
        <span class="since-icon" aria-hidden="true">${t.icon}</span>
        <span class="since-label">${escapeHtml(t.label)}</span>
        <b class="since-value">${escapeHtml(t.value)}</b>
        ${t.progress != null
          ? `<span class="since-bar" aria-hidden="true"><i style="width:${(t.progress * 100).toFixed(1)}%"></i></span>` : ''}
        ${t.detail ? `<span class="since-detail">${escapeHtml(t.detail)}</span>` : ''}
        ${t.meta ? `<span class="since-meta">${escapeHtml(t.meta)}</span>` : ''}
      </div>`).join('');
  }

  /* ── LOG view ────────────────────────────────────────────── */
  /* Everything that is done rather than looked at: the wake-window ring and
   * its sleep button, what needs attention now, what's coming up, the log
   * buttons, and the last few entries to fix up. Home is the overview. */
  function renderLog() {
    const settings = Store.settings();
    const records = visibleRecords();
    const sleepOn = Store.trackerOn('sleep');
    $('#wakeCard').hidden = !sleepOn;
    if (!sleepOn) $('#fixSleep').hidden = true;
    renderSince();
    renderList($('#recentList'), records.slice(0, 8), settings);
    if (!sleepOn) return;

    const st = Wake.state(Store.all(), Fmt.ageMonths(settings.dob));

    const card = $('#wakeCard');
    card.classList.toggle('is-sleeping', st.sleeping);
    card.classList.toggle('is-over', !st.sleeping && st.status === 'over');

    $('#wakeLabel').textContent = st.sleeping ? 'Asleep for' : 'Awake for';
    // A stale reading is a gap in the log, not a real duration — "100h" reads
    // like something is badly wrong with the baby rather than with the log.
    const shown = (st.elapsedMs == null || st.stale) ? '—' : Fmt.duration(st.elapsedMs);
    $('#wakeValue').textContent = shown;
    // "11h 54m" needs a smaller size to stay clear of the ring.
    $('#wakeValue').classList.toggle('is-long', shown.length > 6);
    renderWakeHint(Wake.hint(st));
    $('#sleepToggle').textContent = st.sleeping ? 'Woke up' : 'Start sleep';

    // A "Start sleep" that never got its "Woke up". Offer to sort it out,
    // rather than silently counting up for days.
    const fix = $('#fixSleep');
    fix.hidden = !st.forgotten;
    if (st.forgotten) {
      fix.dataset.entry = st.forgotten.id;
      fix.textContent =
        `Sleep started ${Fmt.dayLabel(st.forgotten.at).toLowerCase()} at ` +
        `${Fmt.clock(st.forgotten.at)} was never closed — tap to fix`;
    }

    const ratio = st.sleeping
      ? Math.min(1, st.elapsedMs / NAP_REFERENCE_MS)
      : Math.min(1, st.ratio ?? 0);
    $('#ringFill').style.strokeDashoffset = RING_CIRCUMFERENCE * (1 - ratio);
  }

  /** Under the ring: what's next in ink, the age guidance quieter beneath.
   *  Wake.hint gives "Aim for 2h–2h 30m · sleepy in ~34m". */
  function renderWakeHint(hint) {
    const [aim, next] = hint.includes(' · ') ? hint.split(' · ') : [null, hint];
    const el = $('#wakeSub');
    el.textContent = '';
    const lead = document.createElement('b');
    lead.textContent = next.charAt(0).toUpperCase() + next.slice(1);
    el.append(lead);
    if (aim) {
      const sub = document.createElement('span');
      sub.textContent = aim;
      el.append(sub);
    }
  }

  /** Totals for her day containing `ms` — sunrise to sunrise, with each
   *  sleep counted whole on the day it started (see day.js). */
  function dayTotals(ms) {
    const from = Day.startOf(ms);
    return Day.totals(from, Day.next(from));
  }

  /* ── record lists ────────────────────────────────────────── */
  function renderList(container, records, settings) {
    if (!records.length) {
      container.innerHTML = `<li class="empty">Nothing logged yet.</li>`;
      return;
    }
    container.innerHTML = records.map(r => {
      const feature = Features.get(r.type);
      const { title, detail } = feature.describe(r, settings);
      const live = r.type === 'sleep' && r.end == null;
      // Who logged it, when it was a babysitter (the server sets data.by).
      const by = r.data?.by ? `<span class="entry-by">by ${escapeHtml(r.data.by)}</span>` : '';
      const sub = [escapeHtml(detail), r.note ? escapeHtml(r.note) : ''].filter(Boolean).join(' · ');
      return `<li><button class="entry ${live ? 'is-live' : ''}" data-entry="${r.id}">
        <span class="entry-dot ${r.type}">${feature.icon}</span>
        <span class="entry-main">
          <span class="entry-title">${escapeHtml(title)}</span>
          <span class="entry-sub">${by}${sub}</span>
        </span>
        <span class="entry-time">${live ? Fmt.duration(Date.now() - r.at)
          : feature.dateOnly ? Fmt.shortDate(r.at) : Fmt.clock(r.at)}</span>
      </button></li>`;
    }).join('');
  }

  /* ── HISTORY view ────────────────────────────────────────── */
  let historyFilter = 'all';

  $('#historyFilters').addEventListener('click', e => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    historyFilter = chip.dataset.filter;
    document.querySelectorAll('#historyFilters .chip')
      .forEach(c => c.classList.toggle('is-on', c === chip));
    renderHistory();
  });

  function renderHistory() {
    const settings = Store.settings();
    const records = historyFilter === 'all' ? visibleRecords() : Store.byType(historyFilter);
    const target = $('#historyList');
    if (!records.length) {
      target.innerHTML = `<p class="empty">No entries yet.</p>`;
      return;
    }

    const groups = new Map();
    for (const r of records) {
      const key = Day.key(r.at);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }

    const shown = enabled();
    target.innerHTML = [...groups].map(([key, group]) => {
      const totals = dayTotals(group[0].at);
      // Only what happened, in the singular where it's one: "1 feed · 2h sleep".
      const summary = shown
        .map(f => f.daySummary ? f.daySummary(totals) : (() => {
          const c = f.todayCell?.(totals, settings);
          if (!c || c.value === 0 || c.value === '0m') return '';
          const label = c.label.toLowerCase();
          return `${c.value} ${c.value === 1 ? label.replace(/s$/, '') : label}`;
        })())
        .filter(Boolean)
        .join(' · ');
      return `<div class="day-group">
        <div class="day-head"><h3>${Day.label(group[0].at)}</h3><span>${escapeHtml(summary)}</span></div>
        <ul class="entries" data-day="${key}"></ul>
      </div>`;
    }).join('');

    for (const [key, group] of groups) renderList(target.querySelector(`[data-day="${key}"]`), group, settings);
  }

  /* ── logging actions ─────────────────────────────────────── */
  function openSheet(type, record) {
    // A babysitter changes only what she logged; the server holds the same line.
    if (Guest.on()) {
      if (!Guest.canLog()) { toast('View only — the family keeps the log.'); return; }
      if (record && !Guest.mine(record)) {
        toast(`Logged by ${Store.settings().name || 'her'}'s family — only they can change it.`);
        return;
      }
    }
    Sheet.open({
      type, record,
      onSave(fields, existing) {
        const saved = existing ? Store.update(existing.id, fields) : Store.add(fields);
        const said = Features.get(type).afterSave?.(saved, Store.settings());
        toast(said || (existing ? 'Updated' : 'Saved'));
      },
      onDelete(existing) {
        Features.get(type).onDelete?.(existing);
        Store.remove(existing.id);
        toast('Deleted');
      },
      onError(message) { toast(message); },
    });
  }

  document.addEventListener('click', e => {
    const log = e.target.closest('[data-log]');
    if (log) { openSheet(log.dataset.log); return; }

    const entryBtn = e.target.closest('[data-entry]');
    if (entryBtn) {
      const record = Store.get(entryBtn.dataset.entry);
      if (record) openSheet(record.type, record);
    }
  });

  function toggleSleep() {
    if (Guest.on() && !Guest.canLog()) { toast('View only — the family keeps the log.'); return; }
    // Deliberately Wake's view, not Store's: a sleep left running for days is
    // not the one this button should close.
    const active = Wake.state(Store.all(), Fmt.ageMonths(Store.settings().dob)).entry;
    if (active && active.end == null) {
      Store.update(active.id, { end: Date.now() });
      toast(`Slept ${Fmt.duration(Date.now() - active.at)}`);
    } else {
      Store.add({ type: 'sleep', at: Date.now(), end: null, data: {} });
      toast('Sleep started');
    }
  }

  $('#sleepToggle').addEventListener('click', toggleSleep);

  /* ── speaking instead of tapping ─────────────────────────── */
  let pendingVoice = null;

  function showVoice(result) {
    pendingVoice = result;
    $('#voiceHeard').textContent = result.heard;
    $('#voiceSummary').textContent =
      result.kind === 'wake' ? 'Woke up' : result.summary;
    const at = result.kind === 'wake' ? Date.now() : result.record.at;
    $('#voiceWhen').textContent = Math.abs(Date.now() - at) < 60000
      ? 'Just now' : `At ${Fmt.clock(at)}, ${Fmt.ago(at)}`;
    $('#voiceSheet').hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeVoice() {
    $('#voiceSheet').hidden = true;
    document.body.style.overflow = '';
    pendingVoice = null;
  }

  async function listen() {
    const btn = $('#micBtn');
    btn.classList.add('is-listening');
    $('#micLabel').textContent = 'Listening…';
    try {
      const heard = await Voice.listen();
      const result = Voice.parse(heard);
      if (!result) {
        toast(`Didn't understand “${heard}”`);
        return;
      }
      showVoice(result);
    } catch (err) {
      const why = Voice.explain(err);
      if (why) toast(why);
    } finally {
      btn.classList.remove('is-listening');
      $('#micLabel').textContent = 'Say it instead';
    }
  }

  function saveVoice() {
    if (!pendingVoice) return;
    if (pendingVoice.kind === 'wake') {
      const asleep = Wake.state(Store.all(), Fmt.ageMonths(Store.settings().dob)).entry;
      if (asleep && asleep.end == null) {
        Store.update(asleep.id, { end: Date.now() });
        toast(`Slept ${Fmt.duration(Date.now() - asleep.at)}`);
      } else {
        toast('No sleep was running.');
      }
    } else {
      Store.add(pendingVoice.record);
      toast('Logged');
    }
    closeVoice();
  }

  $('#micBtn').addEventListener('click', listen);
  $('#voiceSave').addEventListener('click', saveVoice);
  $('#voiceClose').addEventListener('click', closeVoice);
  $('#voiceSheet').addEventListener('click', e => {
    if (e.target.id === 'voiceSheet') closeVoice();
  });
  // Heard it wrong, or wants to add a note: hand it to the normal editor.
  $('#voiceEdit').addEventListener('click', () => {
    const result = pendingVoice;
    closeVoice();
    if (!result) return;
    if (result.kind === 'wake') { openSheet('sleep', Store.activeSleep() || undefined); return; }
    const saved = Store.add(result.record);
    openSheet(saved.type, saved);
  });

  /* ── SETTINGS view ───────────────────────────────────────── */
  function renderSettings() {
    const s = Store.settings();
    setIfIdle($('#setName'), s.name);
    setIfIdle($('#setDob'), s.dob);
    setIfIdle($('#setUnits'), s.units);
    setIfIdle($('#setSex'), s.sex);
    setIfIdle($('#setGrowthUnits'), s.growthUnits);
    renderDaySettings(s);
    Home.hasPickedHero().then(has => { $('#homePhotoRow').hidden = !has; });
    renderTrackers();
    renderGuests();
    refreshGuests(30000);
    // Show what sync is really using. These fall back to config.js, so
    // displaying only the stored override made a working setup look blank.
    const effective = Sync.effective();
    setIfIdle($('#setSyncUrl'), effective.url);
    setIfIdle($('#setSyncKey'), effective.key);
    setIfIdle($('#setSyncCode'), effective.code);

    const n = Store.all().length;
    $('#dataCount').textContent = `${n} entr${n === 1 ? 'y' : 'ies'} in the log.`;
    $('#dataScope').textContent = Sync.enabled()
      ? 'Entries are kept on this device and synced to your server. Export a backup anyway — this app should never be the only copy.'
      : 'Everything is stored on this device only. Nothing is uploaded anywhere.';
    renderSyncStatus();
  }

  /* Her day: midnight, a set time, or sunrise / Subuh from this phone's location. */
  let locating = false;
  $('#setSubuhMethod').innerHTML = Object.entries(Day.SUBUH)
    .map(([k, m]) => `<option value="${k}">${escapeHtml(m.label)}</option>`).join('');

  function renderDaySettings(s) {
    const mode = s.dayStartMode || 'midnight';
    setIfIdle($('#setDayStart'), mode);
    setIfIdle($('#setDayTime'), s.dayStartTime);
    setIfIdle($('#setSubuhMethod'), s.subuhMethod || 'jakim');
    const sun = mode === 'sunrise' || mode === 'subuh';
    const place = Day.validPlace(s.place) ? s.place : null;
    $('#dayPlaceRow').hidden = !sun;
    $('#daySubuhRow').hidden = mode !== 'subuh';
    $('#dayTimeRow').hidden = mode !== 'fixed';
    $('#dayLocate').hidden = !Day.canLocate();
    $('#dayLocate').disabled = locating;
    $('#dayLocate').textContent = locating ? 'Finding you…' : place ? 'Update location' : 'Use my location';
    if (!sun) return;

    const name = mode === 'subuh' ? 'Subuh' : 'Sunrise';
    const when = ms => mode === 'subuh'
      ? Day.subuh(ms, place.lat, place.lon, s.subuhMethod) : Day.sunrise(ms, place.lat, place.lon);
    const fallback = Fmt.clock(new Date(`2000-01-01T${s.dayStartTime || '06:00'}`));
    const today = place && when(Date.now());
    const tomorrow = place && when(Date.now() + 86400000);
    $('#daySunrise').textContent = !place
      ? `${name} needs to know roughly where you are. It stays on this phone. Until then, her day starts at ${fallback}.`
      : today == null
        ? `No ${name.toLowerCase()} time where you are today, so her day starts at ${fallback}.`
        : `${name} today ${Fmt.clock(today)}${tomorrow ? `, tomorrow ${Fmt.clock(tomorrow)}` : ''}. Worked out on this phone from where you are${
          mode === 'subuh' ? ' — it may differ from your mosque by a few minutes' : ''}.`;
  }

  async function locate() {
    locating = true;
    renderDaySettings(Store.settings());
    try {
      await Day.locate();
      const t = Day.today();
      const name = { sunrise: 'sunrise', subuh: 'Subuh' }[t.kind];
      toast(name ? `Her day now starts at ${name} — ${Fmt.clock(t.at)} today` : 'Location saved');
    } catch (err) {
      toast(err.message);
    } finally {
      locating = false;
      render();
    }
  }

  $('#dayLocate').addEventListener('click', locate);
  $('#setDayStart').addEventListener('change', e => Store.saveSettings({ dayStartMode: e.target.value }));
  $('#setSubuhMethod').addEventListener('change', e => Store.saveSettings({ subuhMethod: e.target.value }));
  $('#setDayTime').addEventListener('change', e => {
    if (/^\d{2}:\d{2}$/.test(e.target.value)) Store.saveSettings({ dayStartTime: e.target.value });
  });

  const TRACKER_NOTES = {
    feed: 'Bottle and breast feeds',
    diaper: 'Wet and dirty changes',
    sleep: 'Naps, nights and the wake-window ring',
    bath: 'Bath times, and when the next is due',
    med: 'Doses given, and when the next is allowed',
    solids: 'Meals, foods tried and allergens',
    growth: 'Weight, length and head on the WHO chart',
    milestone: 'Firsts, with a photo',
  };

  function renderTrackers() {
    const el = $('#trackerList');
    if (el.contains(document.activeElement)) return;
    el.innerHTML = Features.all().map(f => `
      <label class="tracker-row">
        <span class="tracker-icon tracker-${f.type}" aria-hidden="true">${f.icon}</span>
        <span class="tracker-text"><b>${f.label}</b><em>${TRACKER_NOTES[f.type] || ''}</em></span>
        <input type="checkbox" class="switch" data-tracker="${f.type}"
               ${Store.trackerOn(f.type) ? 'checked' : ''}>
      </label>`).join('');
  }

  $('#trackerList').addEventListener('change', e => {
    const box = e.target.closest('[data-tracker]');
    if (!box) return;
    const trackers = { ...Store.settings().trackers, [box.dataset.tracker]: box.checked };
    if (!Features.types().some(t => trackers[t] !== false)) {
      box.checked = true;
      toast('Keep at least one tracker on.');
      return;
    }
    Store.saveSettings({ trackers });
  });

  /* ── babysitter access (family phones) ───────────────────── */
  function renderGuests(list = Guest.cached()) {
    const el = $('#guestList');
    el.hidden = !list.length;
    el.innerHTML = list.map(g => `
      <li class="guest-row">
        <span class="guest-row-icon" aria-hidden="true">🧸</span>
        <span class="guest-row-text"><b>${escapeHtml(g.label)}</b>
          <em>${escapeHtml(cap(Guest.untilWords(g.expires_at, 'until you remove them')))} · ${g.can_log ? 'can log' : 'view only'}</em></span>
        <button class="btn btn-small" data-unguest="${escapeHtml(g.token)}">Remove</button>
      </li>`).join('');
    $('#guestAdd').textContent = list.length ? 'Add another babysitter' : 'Give a babysitter access';
  }

  /* Who has access is kept on the phone, so Home can remind you without a
   * request; it's re-checked now and then, since the other parent may have
   * added or removed someone. */
  let guestsCheckedAt = 0;
  function refreshGuests(every = 5 * 60000) {
    if (Guest.on() || !Store.settings().syncCode || navigator.onLine === false) return;
    if (Date.now() - guestsCheckedAt < every) return;
    guestsCheckedAt = Date.now();
    const before = JSON.stringify(Guest.cached());
    Guest.refresh()
      .then(list => { if (JSON.stringify(list) !== before) render(); })
      .catch(() => { /* offline or an older server: the cached list stands */ });
  }

  async function unguest(token) {
    const g = Guest.cached().find(x => x.token === token);
    const who = g?.label || 'this babysitter';
    if (!confirm(`Remove ${who}'s access?\n\n${Store.settings().name || 'Her'}'s log disappears from their phone the next time it connects.`)) return;
    try {
      await Guest.revoke(token);
      toast(`${who} can no longer see the log`);
    } catch {
      toast("Couldn't reach the server — try again when there's signal.");
    }
    render();
  }

  document.addEventListener('click', e => {
    const x = e.target.closest('[data-unguest]');
    if (x) unguest(x.dataset.unguest);
  });

  let guestLink = '';
  function openGuestSheet() {
    const form = $('#guestForm');
    form.reset();
    form.hidden = false;
    $('#guestReady').hidden = true;
    $('#guestCreate').disabled = false;
    $('#guestUntil').querySelectorAll('button').forEach(b => b.classList.toggle('is-on', b.dataset.until === 'today'));
    $('#guestSheet').hidden = false;
    document.body.style.overflow = 'hidden';
    setTimeout(() => form.elements.label.focus(), 50);
  }

  function closeGuestSheet() {
    $('#guestSheet').hidden = true;
    document.body.style.overflow = '';
  }

  $('#guestAdd').addEventListener('click', () => {
    if (!Sync.effective().url) { toast('Babysitter access needs the sync server — see Advanced under Sync.'); return; }
    openGuestSheet();
  });
  $('#guestClose').addEventListener('click', closeGuestSheet);
  $('#guestSheet').addEventListener('click', e => { if (e.target.id === 'guestSheet') closeGuestSheet(); });
  $('#guestUntil').addEventListener('click', e => {
    const b = e.target.closest('[data-until]');
    if (!b) return;
    $('#guestUntil').querySelectorAll('button').forEach(x => x.classList.toggle('is-on', x === b));
  });

  $('#guestForm').addEventListener('submit', async e => {
    e.preventDefault();
    const form = e.target;
    const label = form.elements.label.value.trim();
    if (!label) { toast('Add their name, so you know whose access it is.'); form.elements.label.focus(); return; }
    const pick = $('#guestUntil .is-on')?.dataset.until || 'today';
    const until = pick === 'open' ? null
      : pick === 'day' ? Date.now() + 24 * Fmt.HOUR
      : new Date().setHours(23, 59, 59, 999);
    $('#guestCreate').disabled = true;
    try {
      guestLink = await Guest.create({ label, canLog: form.elements.canLog.checked, until });
    } catch (err) {
      $('#guestCreate').disabled = false;
      toast(/function|404|PGRST/i.test(String(err.message))
        ? 'The server needs updating first — apply supabase/migrations/0005_guests.sql.'
        : "Couldn't reach the server — try again when there's signal.");
      return;
    }
    form.hidden = true;
    $('#guestReadyLead').textContent =
      `Have ${label} point their phone's camera at this and tap the link. They'll see ${Store.settings().name || 'her'}'s log ${Guest.untilWords(until, 'until you remove them')}.`;
    $('#guestQr').innerHTML = QR.svg(guestLink, { size: 240, dark: '#241d16', light: '#ffffff' });
    $('#guestReady').hidden = false;
    render();
  });

  $('#guestShare').addEventListener('click', async () => {
    const title = `${Store.settings().name || 'Baby'}'s log`;
    if (navigator.share) {
      try { await navigator.share({ title, url: guestLink }); } catch { /* cancelled */ }
      return;
    }
    try { await navigator.clipboard.writeText(guestLink); toast('Link copied — send it to them'); }
    catch { toast("Couldn't share the link on this browser."); }
  });

  /** Never overwrite a field the user is currently typing in. */
  function setIfIdle(el, value) {
    if (el && document.activeElement !== el) el.value = value ?? '';
  }

  /* Sharing should feel like it just works, so this stays quiet.
   *
   * A failed sync is not news: entries are saved either way and go up on
   * their own. Saying so every time would train both of us to worry about
   * something that needs no action. So nothing is shown while it is working,
   * nor for a blip — only once it has genuinely been stuck for an hour, which
   * is the point where somebody might actually want to look into it. */
  const STUCK_AFTER_MS = 60 * 60 * 1000;

  function renderSyncStatus() {
    const st = Sync.status();
    const el = $('#syncStatus');
    if (!el) return;

    const paired = Boolean(Store.settings().syncCode);
    const stuck = st.enabled && st.error &&
                  st.lastSyncedAt && Date.now() - st.lastSyncedAt > STUCK_AFTER_MS;
    // Never synced at all, and erroring — worth saying, since it may be set up wrong.
    const neverWorked = st.enabled && st.error && !st.lastSyncedAt;

    el.hidden = !(stuck || neverWorked);
    el.classList.toggle('is-bad', true);
    if (!el.hidden) {
      el.textContent = `Hasn't reached the server ${st.lastSyncedAt
        ? `since ${Fmt.ago(st.lastSyncedAt)}` : 'yet'} — ${st.error} `;
    }

    $('#pairBtn').textContent = paired
      ? 'Add another phone' : 'Share this log with another phone';
    $('#syncHint').textContent = paired
      ? 'Every phone with this code shows the same log, and updates itself.'
      : 'Scan one code and both phones share the same log, updating on their own.';
  }

  $('#setName').addEventListener('input', e => Store.saveSettings({ name: e.target.value.trim() }));
  $('#setDob').addEventListener('change', e => Store.saveSettings({ dob: e.target.value }));
  $('#setUnits').addEventListener('change', e => Store.saveSettings({ units: e.target.value }));
  $('#setSex').addEventListener('change', e => Store.saveSettings({ sex: e.target.value }));
  $('#setGrowthUnits').addEventListener('change', e => Store.saveSettings({ growthUnits: e.target.value }));

  // Changing where we sync to invalidates the pull cursor — start over.
  $('#setSyncUrl').addEventListener('change', e =>
    Store.saveSettings({ syncUrl: e.target.value.trim(), lastPulledAt: 0 }));
  $('#setSyncKey').addEventListener('change', e =>
    Store.saveSettings({ syncKey: e.target.value.trim() }));
  $('#setSyncCode').addEventListener('change', e =>
    Store.saveSettings({ syncCode: e.target.value.trim(), lastPulledAt: 0 }));

  $('#pairBtn').addEventListener('click', () => {
    // First tap on a fresh phone: make a code, then show it.
    if (!Store.settings().syncCode) {
      Store.saveSettings({ syncCode: Sync.newPairingCode(), lastPulledAt: 0 });
    }
    const res = Pair.open();
    if (res.error) toast(res.error);
  });

  $('#pairClose').addEventListener('click', Pair.close);
  $('#pairSheet').addEventListener('click', e => {
    if (e.target.id === 'pairSheet') Pair.close();
  });

  $('#pairShare').addEventListener('click', async () => {
    const how = await Pair.share();
    if (how === 'copied') toast('Link copied — paste it to her');
    else if (how === 'failed') toast("Couldn't share the link on this browser.");
  });

  $('#genCode').addEventListener('click', () => {
    if (Store.settings().syncCode &&
        !confirm('Start a new pairing code?\n\nThis log moves across to it, but every other ' +
                 'phone stops syncing until you show them the new code. To add a phone, you ' +
                 'do not need this — just scan the code you already have.')) return;
    const code = Sync.newPairingCode();
    // A new code is for cutting phones off, so the photo key goes with it.
    Store.saveSettings({ syncCode: code, photoKey: Photos.newKey(), lastPulledAt: 0 });
    $('#setSyncCode').value = code;
    toast('New pairing code');
  });

  $('#syncNow').addEventListener('click', async () => {
    if (!Sync.enabled()) { toast('Pair a phone first.'); return; }
    const st = await Sync.run();
    toast(st.error ? `Still ${st.error}` : 'Up to date');
  });

  Sync.onChange(() => { if (currentView === 'settings') renderSyncStatus(); });

  /* ── backup / restore ────────────────────────────────────── */
  function download(filename, text, mime) {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const stamp = () => new Date().toISOString().slice(0, 10);

  $('#exportJson').addEventListener('click', () => {
    download(`nayla-backup-${stamp()}.json`,
      JSON.stringify(Store.exportData(), null, 2), 'application/json');
  });

  $('#exportCsv').addEventListener('click', () => {
    const settings = Store.settings();
    const rows = [['type', 'start', 'end', 'duration_min', 'detail', `amount_${settings.units}`, 'note', 'more']];
    for (const r of [...Store.all()].reverse()) {
      const { title, detail } = Features.get(r.type).describe(r, settings);
      rows.push([
        r.type,
        new Date(r.at).toISOString(),
        r.end ? new Date(r.end).toISOString() : '',
        r.end ? Math.round((r.end - r.at) / Fmt.MIN) : '',
        title,
        r.data.amount != null ? Fmt.fromMl(r.data.amount, settings.units) : '',
        r.note || '',
        detail || '',
      ]);
    }
    download(`nayla-log-${stamp()}.csv`,
      rows.map(r => r.map(csvCell).join(',')).join('\n'), 'text/csv');
  });

  function csvCell(value) {
    const s = String(value ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  $('#importBtn').addEventListener('click', () => $('#importFile').click());

  $('#importFile').addEventListener('change', async e => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const incoming = Array.isArray(data) ? data : (data.records || data.entries);
      if (!Array.isArray(incoming)) throw new Error('no records in file');
      const shared = Sync.enabled()
        ? ' The imported entries will sync to the other phone as well.' : '';
      if (!confirm(`Replace this phone's log with ${incoming.length} imported entries?${shared}`)) return;
      Store.replaceAll(incoming, Array.isArray(data) ? null : data.settings);
      toast('Backup restored');
    } catch (err) {
      console.warn(err);
      toast("That file doesn't look like a Nayla backup.");
    } finally {
      e.target.value = '';
    }
  });

  $('#clearBtn').addEventListener('click', () => {
    const shared = Sync.enabled()
      ? ' This deletes them on the other phone too, not just this one.' : '';
    if (!confirm(`Delete every entry?${shared} This cannot be undone — export a backup first if you might want it.`)) return;
    Store.clear();
    toast('All entries deleted');
  });

  /* ── render loop ─────────────────────────────────────────── */
  function render() {
    const s = Store.settings();
    $('#babyName').textContent = s.name || 'Baby';
    $('#babyAge').textContent = Fmt.age(s.dob);

    buildChrome();
    refreshGuests();
    // Home says what needs doing; the Log tab carries a dot while something
    // needs doing now, since that's where it gets logged.
    const urgent = Alerts.alerts().some(a => a.level === 'warn') || Next.items().some(i => i.level === 'now');
    document.querySelector('.tab[data-tab="log"]').classList.toggle('has-dot', urgent);
    if (currentView === 'home') { Alerts.render(); Next.render(); Carousel.refresh(); Home.render(); }
    else if (currentView === 'log') renderLog();
    else if (currentView === 'growing') Growing.render($('#growingBody'), { renderList });
    else if (currentView === 'history') renderHistory();
    else if (currentView === 'settings') renderSettings();
  }

  Growing.wire($('#growingBody'), render);
  Home.wire({ go: showView, toast });
  Alerts.wire($('#view-home'), {
    openSheet: type => openSheet(type),
    openEntry: id => { const r = Store.get(id); if (r) openSheet(r.type, r); },
    toggleSleep,
    unguest,
    rerender: render,
  });

  $('#homePhotoClear').addEventListener('click', async () => {
    await Home.clearHero();
    $('#homePhotoRow').hidden = true;
    toast('Home photo removed');
  });

  // Hidden entirely where the browser can't do it, rather than offering a
  // button that does nothing.
  $('#micBtn').hidden = !Voice.supported();

  // Opened from a pairing link: adopt the code before the first render, so
  // she never sees an unpaired screen that then changes under her.
  /** Take on the code and photo key from a pairing link. */
  function adopt(invite) {
    const s = Store.settings();
    if (invite.code !== s.syncCode) Store.saveSettings({ syncCode: invite.code, lastPulledAt: 0 });
    if (invite.key && invite.key !== s.photoKey) Store.saveSettings({ photoKey: invite.key });
  }

  const invited = Pair.claimFromUrl();
  if (invited) adopt(invited);

  /* A babysitter's link. Joining asks the server first, so it's async; the
   * app shows its empty Home meanwhile, then fills in. */
  async function joinGuest(token) {
    const res = await Guest.join(token);
    if (res.error) { toast(res.error); return; }
    if (!res.label) return;                     // already this guest
    Guest.clearEnded();
    $('#guestEnded').hidden = true;
    showView('home');
    toast(`Welcome, ${res.label} — getting ${Store.settings().name || 'her'}'s log`);
    Sync.run();
  }
  const guestInvite = Guest.claimFromUrl();
  if (guestInvite) joinGuest(guestInvite);

  $('#guestEnded').hidden = !Guest.wasEnded() || Guest.on();
  $('#guestEndedOk').addEventListener('click', () => { Guest.clearEnded(); $('#guestEnded').hidden = true; });
  $('#guestLeave').addEventListener('click', () => {
    if (confirm(`Leave ${Store.settings().name || 'her'}'s log? It will be removed from this phone.`)) Guest.wipe(false);
  });

  /* ── first run ───────────────────────────────────────────────
   * A new phone has no name or birthday, and almost every screen leans on
   * the birthday — wake windows, feed gaps, growth percentiles. So it asks
   * once, before anything else. A babysitter's phone is skipped: the
   * family's details arrive with the invite. */
  function wireSetup() {
    const form = $('#setupForm');
    const dob = $('#setupDob');
    const err = $('#setupError');
    let sex = '';
    const d = new Date();
    dob.max = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    $('#setupSex').addEventListener('click', e => {
      const btn = e.target.closest('button[data-value]');
      if (!btn) return;
      sex = btn.dataset.value;
      for (const b of $('#setupSex').querySelectorAll('button')) {
        const on = b === btn;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-checked', String(on));
      }
    });

    form.addEventListener('submit', e => {
      e.preventDefault();
      const problem = !dob.value ? 'Add the date of birth to continue.'
        : dob.value > dob.max ? "The date of birth can't be in the future."
        : !sex ? 'Pick a growth chart — girl or boy.'
        : '';
      err.textContent = problem;
      err.hidden = !problem;
      if (problem) return;
      Store.saveSettings({ name: $('#setupName').value.trim(), dob: dob.value, sex, setupDone: true });
      $('#setup').hidden = true;
      showView('home');
    });
  }

  function needsSetup() {
    const s = Store.settings();
    // A babysitter whose access just ended sees that message, not a welcome.
    return !s.setupDone && !s.guestToken && !guestInvite && !Guest.wasEnded();
  }

  wireSetup();
  $('#setup').hidden = !needsSetup();

  Store.onChange(render);
  render();
  enter();
  Sync.start();
  Photos.start();
  Install.start();

  if (invited) {
    toast('Paired — getting the latest entries');
    Sync.run();
  }

  // Tapping a pairing link while the app is ALREADY open changes only the
  // fragment, which is not a page load — app startup never runs, and without
  // this the link would appear to do nothing at all.
  window.addEventListener('hashchange', () => {
    const guestToken = Guest.claimFromUrl();
    if (guestToken) { joinGuest(guestToken); return; }
    const invite = Pair.claimFromUrl();
    if (!invite) return;
    adopt(invite);
    toast('Paired — getting the latest entries');
    Sync.run();
  });

  // Relative times drift; refresh them steadily, and immediately on return.
  setInterval(() => { if (!Sheet.isOpen()) render(); }, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });

  if ('serviceWorker' in navigator) {
    // True only for a returning visitor whose page loaded already under an
    // earlier service worker. A brand-new visitor has no controller yet at
    // this point, and controllerchange fires anyway the moment the very
    // first worker claims the page — which is not an update, and reloading
    // for it would just be a pointless flicker right as the app opens.
    const hadController = Boolean(navigator.serviceWorker.controller);

    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => { /* offline support is optional */ });
    });

    // A new service worker taking over means updated code just finished
    // installing in the background. Reload once so it's actually in use,
    // instead of leaving stale JS running until the tab next happens to
    // close and reopen. Skipped while the entry sheet is open, so an update
    // landing mid-edit can never wipe out something she's in the middle of
    // typing — she picks it up next time she opens the app instead.
    let reloadedForUpdate = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloadedForUpdate || !hadController || Sheet.isOpen()) return;
      reloadedForUpdate = true;
      location.reload();
    });
  }
})();
