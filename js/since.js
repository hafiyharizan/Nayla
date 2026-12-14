/* Since last: a row of small cards above Log's buttons — how long she has
 * been awake (or asleep), with a bar through her wake window, and how long
 * since each tracker's last entry that has a status (feed, diaper): what it
 * was, and at what time. Built from the Features registry, so a tracker
 * with a statusLabel gets a card without an edit here.
 */
const Since = (() => {
  const escapeHtml = Fmt.escape;

  /** One card's worth per tracker that is on, sleep first. */
  function since(st) {
    const s = Store.settings();
    const out = [];
    if (Store.trackerOn('sleep')) {
      const value = Wake.elapsedText(st);
      const unknown = value === '—';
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

  /** Draw the cards into Log's row; `st` is Wake.current(), which Log has
   *  already worked out for its ring. */
  function render(st = Wake.current()) {
    const list = since(st);
    const box = document.getElementById('logSince');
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

  return { render };
})();
