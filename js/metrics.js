// Расчёт метрик. Чистые функции: одинаково работают в браузере и в тестах.

export const TYPE_ORDER = ['PHONE', 'EMAIL', 'PASSPORT', 'SNILS', 'INN', 'NAME', 'OTHER'];

export function filterRows(rows, { kind = 'all', period = 'all', now = Date.now() } = {}) {
  const since = period === 'all' ? -Infinity
    : period === '1' ? new Date(new Date(now).toDateString()).getTime()
    : now - Number(period) * 86400000;
  return rows.filter(r =>
    (kind === 'all' || (kind === 'test') === !!r.is_test) &&
    new Date(r.created_at).getTime() >= since);
}

const sum = (arr, f) => arr.reduce((a, x) => a + (Number(f(x)) || 0), 0);
const ratio = (a, b) => (b > 0 ? a / b : null);
const distinct = (events, name) => new Set(events.filter(e => e.name === name && e.session_id).map(e => e.session_id));

export function computeMetrics(sessions, events) {
  const n = sessions.length;
  const restored = sessions.filter(s => s.status === 'restored').length;
  const foundTotal = sum(sessions, s => s.found_total);
  const added = sum(sessions, s => s.added_by_user);
  const removed = sum(sessions, s => s.removed_by_user);
  // Автоматических находок было: оставленные автоматические + снятые пользователем
  const autoFound = foundTotal - added + removed;

  const byType = Object.fromEntries(TYPE_ORDER.map(t => [t, 0]));
  for (const s of sessions) for (const [t, c] of Object.entries(s.found_by_type || {})) byType[t] = (byType[t] || 0) + Number(c);

  const count = name => events.filter(e => e.name === name).length;
  const errors = events.filter(e => e.name === 'input_error' || e.name === 'restore_failed');
  const errorReasons = {};
  for (const e of errors) {
    const r = e.name === 'restore_failed' ? 'restore_failed' : (e.props?.reason || 'unknown');
    errorReasons[r] = (errorReasons[r] || 0) + 1;
  }

  return {
    sessions: n,
    restored,
    fullCycleRate: ratio(restored, n),
    avgFound: ratio(foundTotal, n),
    foundTotal,
    falsePositiveRate: ratio(removed, autoFound),
    removed,
    autoFound,
    manualRate: ratio(added, foundTotal),
    added,
    errors: errors.length,
    errorReasons,
    actions: count('text_checked') + count('input_error') + count('restored') + count('restore_failed'),
    byType,
    funnel: [
      { key: 'text_checked', label: 'Проверили текст', value: count('text_checked'), source: 'событий text_checked' },
      { key: 'masked', label: 'Замаскировали', value: distinct(events, 'masked').size, source: 'сессий с событием masked' },
      { key: 'copied_masked', label: 'Скопировали в ИИ', value: distinct(events, 'copied_masked').size, source: 'сессий с событием copied_masked' },
      { key: 'restored', label: 'Вернули данные в ответ', value: distinct(events, 'restored').size, source: 'сессий с событием restored' },
    ],
  };
}

// Сверка: показатель по таблице sessions против того же показателя по журналу events
export function reconcile(sessions, events) {
  const ids = new Set(sessions.map(s => s.id));
  const inScope = events.filter(e => e.session_id && ids.has(e.session_id));
  const maskedEvents = inScope.filter(e => e.name === 'masked');
  // Если пользователь замаскировал текст повторно (поменял галочки), действует последнее событие
  const firstMasked = new Map();
  for (const e of [...maskedEvents].sort((x, y) => new Date(x.created_at) - new Date(y.created_at))) firstMasked.set(e.session_id, e);
  const typeSum = sum(sessions, s => Object.values(s.found_by_type || {}).reduce((a, b) => a + Number(b), 0));

  const rows = [
    { label: 'Сессий замаскировано', a: sessions.length, b: firstMasked.size, bNote: 'сессий с событием masked' },
    { label: 'Сессий с восстановленным ответом', a: sessions.filter(s => s.status === 'restored').length,
      b: distinct(inScope, 'restored').size, bNote: 'сессий с событием restored' },
    { label: 'Значений замаскировано', a: sum(sessions, s => s.found_total),
      b: sum([...firstMasked.values()], e => e.props?.found_total), bNote: 'сумма found_total в событиях masked' },
    { label: 'Сумма по типам = всего найдено', a: sum(sessions, s => s.found_total), b: typeSum, bNote: 'сумма found_by_type' },
  ];
  return rows.map(r => ({ ...r, ok: r.a === r.b }));
}

export function toCsv(rows, columns) {
  const cell = v => {
    const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",;\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [columns.join(';'), ...rows.map(r => columns.map(c => cell(r[c])).join(';'))].join('\n');
}
