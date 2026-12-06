import { store } from './data.js';
import { TYPES } from './pii.js';
import { computeMetrics, filterRows, reconcile, toCsv, TYPE_ORDER } from './metrics.js';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pct = v => (v == null ? '—' : Math.round(v * 100) + '%');
const num = v => (v == null ? '—' : (Math.round(v * 10) / 10).toLocaleString('ru-RU'));
const fmtDate = iso => new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

let raw = { sessions: [], events: [] };
let view = { sessions: [], events: [] };

const REASONS = {
  empty: 'пустой текст', too_long: 'слишком длинный текст', empty_answer: 'пустой ответ ИИ',
  nothing_to_mask: 'нечего маскировать', manual_not_found: 'фрагмента нет в тексте', restore_failed: 'в ответе нет меток',
};

function banner(msg) { $('banner').textContent = msg; $('banner').hidden = !msg; }

function filters() {
  return {
    kind: document.querySelector('input[name="kind"]:checked').value,
    period: document.querySelector('input[name="period"]:checked').value,
  };
}

function tile(title, value, sub, how) {
  return `<article class="tile">
    <p class="tile-title">${title}</p>
    <p class="tile-value">${value}</p>
    <p class="tile-sub">${sub}</p>
    <details><summary>Как считается</summary><p>${how}</p></details>
  </article>`;
}

function bars(container, items) {
  const max = Math.max(1, ...items.map(i => i.value));
  container.innerHTML = items.map(i => `
    <div class="bar-row" data-tip="${esc(i.tip)}" tabindex="0">
      <span class="bar-label">${esc(i.label)}</span>
      <span class="bar-track"><span class="bar-fill" style="width:${(i.value / max) * 100}%"></span></span>
      <span class="bar-value">${i.value.toLocaleString('ru-RU')}</span>
    </div>`).join('');
}

function render() {
  const f = filters();
  view = { sessions: filterRows(raw.sessions, f), events: filterRows(raw.events, f) };
  const m = computeMetrics(view.sessions, view.events);

  const reasons = Object.entries(m.errorReasons).map(([r, c]) => `${REASONS[r] || r}: ${c}`).join(', ');
  $('tiles').innerHTML = [
    tile('Сессий', m.sessions.toLocaleString('ru-RU'), 'текстов замаскировано',
      'Число строк в таблице <code>sessions</code> за период. Строка создаётся при нажатии «Замаскировать».'),
    tile('Полный цикл', pct(m.fullCycleRate), `${m.restored} из ${m.sessions} вернули данные в ответ ИИ`,
      'Сессии со статусом <code>restored</code> ÷ все сессии. Проверяет гипотезу из ДЗ №1: людям нужен не только обезличиватель, но и возврат данных.'),
    tile('ПДн на текст', num(m.avgFound), `всего значений: ${m.foundTotal}`,
      'Сумма <code>sessions.found_total</code> ÷ число сессий. Одинаковое значение, встреченное несколько раз, считается один раз.'),
    tile('Ложные срабатывания', pct(m.falsePositiveRate), `снято вручную ${m.removed} из ${m.autoFound} автоматических находок`,
      'Сумма <code>removed_by_user</code> ÷ (found_total − added_by_user + removed_by_user). Оценка точности поиска глазами пользователя.'),
    tile('Пропуски', pct(m.manualRate), `добавлено вручную ${m.added} из ${m.foundTotal}`,
      'Сумма <code>added_by_user</code> ÷ сумма <code>found_total</code>. Доля данных, которые сервис не нашёл сам.'),
    tile('Ошибки ввода', m.errors.toLocaleString('ru-RU'), reasons || 'ошибок не было',
      'Число событий <code>input_error</code> и <code>restore_failed</code> в журнале <code>events</code>, с разбивкой по причине.'),
  ].join('');

  bars($('chart-types'), TYPE_ORDER.map(t => ({
    label: TYPES[t].title, value: m.byType[t] || 0,
    tip: `${TYPES[t].title}: ${m.byType[t] || 0} — сумма found_by_type.${t}`,
  })));
  bars($('chart-funnel'), m.funnel.map((s, i) => ({
    label: s.label, value: s.value,
    tip: `${s.label}: ${s.value} ${s.source}` + (i > 0 && m.funnel[i - 1].value ? ` · ${Math.round(s.value / m.funnel[i - 1].value * 100)}% от предыдущего шага` : ''),
  })));

  $('recon').innerHTML = reconcile(view.sessions, view.events).map(r => `
    <tr><td>${r.label}</td><td>${r.a}</td><td>${r.b} <span class="count">(${r.bNote})</span></td>
    <td>${r.ok ? '<span class="status restored">✓ совпадает</span>' : '<span class="status bad">✗ расхождение</span>'}</td></tr>`).join('');

  const typesText = s => Object.entries(s.found_by_type || {}).map(([t, c]) => `${TYPES[t]?.title ?? t}: ${c}`).join(', ');
  $('raw-sessions').innerHTML = view.sessions.length ? [...view.sessions].sort((a, b) => b.no - a.no).map(s => `
    <tr><td>${s.no}</td><td>${fmtDate(s.created_at)}</td><td>${s.is_test ? 'да' : 'нет'}</td><td>${s.status}</td>
    <td>${s.text_length}</td><td>${s.found_total}</td><td>${esc(typesText(s))}</td><td>${s.removed_by_user}</td>
    <td>${s.added_by_user}</td><td>${s.restored_count}</td><td>${s.unknown_labels}</td></tr>`).join('')
    : '<tr><td colspan="11" class="count">Нет записей</td></tr>';

  const sessionNo = new Map(raw.sessions.map(s => [s.id, s.no]));
  $('raw-events').innerHTML = view.events.length ? [...view.events]
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 100).map(e => `
    <tr><td>${fmtDate(e.created_at)}</td><td>${e.name}</td><td>${e.session_id ? (sessionNo.get(e.session_id) ?? '?') : '—'}</td>
    <td>${e.is_test ? 'да' : 'нет'}</td><td><code>${esc(JSON.stringify(e.props || {}))}</code></td></tr>`).join('')
    : '<tr><td colspan="5" class="count">Нет записей</td></tr>';
}

async function load() {
  banner('');
  try {
    raw = await store.loadAll();
    render();
  } catch (err) {
    banner('Не удалось загрузить данные: ' + err.message);
  }
}

function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// Подсказка при наведении на столбик
function setupTooltip() {
  const tip = $('tooltip');
  const show = (el, x, y) => {
    tip.textContent = el.dataset.tip;
    tip.hidden = false;
    const w = tip.offsetWidth;
    tip.style.left = Math.min(window.innerWidth - w - 8, Math.max(8, x - w / 2)) + 'px';
    tip.style.top = (y - tip.offsetHeight - 10 + window.scrollY) + 'px';
  };
  document.addEventListener('mousemove', e => {
    const el = e.target.closest('[data-tip]');
    if (el) show(el, e.clientX, e.clientY); else tip.hidden = true;
  });
  document.addEventListener('focusin', e => {
    const el = e.target.closest('[data-tip]');
    if (el) { const r = el.getBoundingClientRect(); show(el, r.left + r.width / 2, r.top); } else tip.hidden = true;
  });
}

async function showDashboard() {
  $('login').hidden = true;
  $('dash').hidden = false;
  $('btn-logout').hidden = store.mode !== 'supabase';
  await load();
}

async function init() {
  setupTooltip();
  document.querySelectorAll('.filters input').forEach(i => i.addEventListener('change', render));
  $('btn-reload').addEventListener('click', load);
  $('csv-sessions').addEventListener('click', () => download('sessions.csv', toCsv(view.sessions,
    ['no', 'id', 'created_at', 'is_test', 'status', 'text_length', 'found_total', 'found_by_type', 'removed_by_user', 'added_by_user', 'restored_count', 'unknown_labels', 'restore_attempts'])));
  $('csv-events').addEventListener('click', () => download('events.csv', toCsv(view.events,
    ['created_at', 'name', 'session_id', 'is_test', 'props'])));
  $('btn-logout').addEventListener('click', async () => { await store.signOut(); location.reload(); });

  try { await store.init({ admin: true }); }
  catch (err) { banner('Не удалось подключиться к базе: ' + err.message); }

  $('mode').textContent = store.mode === 'supabase'
    ? 'Данные: Supabase'
    : 'Локальный режим: показаны данные из этого браузера';

  if (await store.checkAdmin()) return showDashboard();

  $('login').hidden = false;
  $('login-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const err = $('err-login');
    err.hidden = true;
    try {
      await store.adminSignIn($('login-email').value.trim(), $('login-pass').value);
      if (await store.checkAdmin()) return showDashboard();
      err.textContent = 'Вход выполнен, но у этого пользователя нет прав администратора.';
      err.hidden = false;
    } catch (e) {
      err.textContent = 'Не удалось войти: ' + e.message;
      err.hidden = false;
    }
  });
}

init();
