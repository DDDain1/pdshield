import { TYPES, MANUAL_TYPE_KEYS, detect, mask, restore, summarize } from './pii.js';
import { store } from './data.js';
import { createOperation, sendOperation } from './integration.js';

const $ = id => document.getElementById(id);
const MAX_LEN = 50000;
const KEY_PREFIX = 'pdshield:key:';

const state = {
  entities: [],
  excluded: new Set(),
  manual: [],
  detectedFor: null,   // текст, по которому выполнен поиск
  session: null,       // строка сессии из базы
  pendingId: null,     // id сессии, которую пытаемся сохранить (защита от дублей)
  mapping: null,
  masked: '',
  saveFailed: false,
  operation: null,
  integrationFailed: false,
};

// ---------- Вспомогательное ----------

const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const isTest = () => $('is-test').checked;
const plural = (n, one, few, many) => {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
};
const fmtDate = iso => new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function showError(id, msg) {
  const el = $(id);
  el.textContent = msg;
  el.hidden = !msg;
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

function confirmDialog(text, okLabel = 'Продолжить') {
  return new Promise(resolve => {
    const d = $('confirm');
    $('confirm-text').textContent = text;
    $('confirm-ok').textContent = okLabel;
    d.returnValue = '';
    d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true });
    d.showModal();
  });
}

function banner(html) {
  const b = $('banner');
  b.innerHTML = html;
  b.hidden = !html;
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const t = document.createElement('textarea');
    t.value = text; t.style.position = 'fixed'; t.style.left = '-9999px';
    document.body.appendChild(t); t.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    t.remove();
    return ok;
  }
}

function track(name, props = {}) {
  return store.logEvent(name, props, state.session?.id ?? null, isTest()).then(ok => { if (!ok) updateMode(); });
}

// ---------- Ключи восстановления (только на устройстве) ----------

const saveKey = (id, data) => localStorage.setItem(KEY_PREFIX + id, JSON.stringify(data));
const loadKey = id => { try { return JSON.parse(localStorage.getItem(KEY_PREFIX + id)); } catch { return null; } };
const dropKey = id => localStorage.removeItem(KEY_PREFIX + id);

// ---------- Шаг 1: поиск ----------

const SAMPLE = `Обращение клиента № 4471 (учебный пример, данные вымышленные)

Здравствуйте! Меня зовут Анна Котова. Оформляла рассрочку, но в договоре ошибка в паспортных данных: указано 45 06 123457, а правильно — паспорт серия 45 06 № 123456.
Прошу исправить и пересчитать платежи. Мой СНИЛС 112-233-445 95, ИНН 500100732259.
Для связи: тел. +7 (900) 000-12-34 или 8 900 000 12 34, почта anna.k@example.com.
Продавец — ООО «Ромашка», ИНН организации 7707083893.`;

function setStepVisibility(step) {
  $('step2').hidden = step < 2;
  $('step3').hidden = step < 3;
  $('step4').hidden = step < 3;
  markProgress(step);
}

// Шаги до n отмечены галочкой, шаг n подсвечен как текущий
function markProgress(n) {
  for (let i = 1; i <= 4; i++) {
    const el = $('step' + i);
    el.classList.toggle('done', i < n);
    el.classList.toggle('current', i === n);
  }
}

function runDetect() {
  showError('err1', '');
  const text = $('source').value;
  const src = $('source');
  if (!text.trim()) {
    src.setAttribute('aria-invalid', 'true');
    showError('err1', 'Вставьте текст, в котором нужно найти персональные данные.');
    track('input_error', { reason: 'empty' });
    src.focus();
    return;
  }
  if (text.length > MAX_LEN) {
    src.setAttribute('aria-invalid', 'true');
    showError('err1', `Текст слишком длинный: ${text.length.toLocaleString('ru-RU')} символов. Максимум — ${MAX_LEN.toLocaleString('ru-RU')}. Разделите его на части.`);
    track('input_error', { reason: 'too_long', length: text.length });
    return;
  }
  src.removeAttribute('aria-invalid');

  // Новый поиск — новая сессия (старая остаётся в «Моих сессиях»)
  state.session = null;
  state.pendingId = null;
  state.mapping = null;
  state.saveFailed = false;
  state.operation = null;
  state.integrationFailed = false;
  banner('');
  state.manual = [];
  state.excluded = new Set();
  state.entities = detect(text);
  state.detectedFor = text;
  renderReview();
  setStepVisibility(2);
  const total = uniqueKeys().length;
  track('text_checked', { length: text.length, found_total: total });
  if (total === 0) track('nothing_found', { length: text.length });
  $('step2').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function uniqueKeys() {
  return [...new Set(state.entities.map(e => e.key))];
}

// ---------- Шаг 2: проверка найденного ----------

function meta(g) {
  const parts = [];
  if (g.count > 1) parts.push(`${g.count} ${plural(g.count, 'раз', 'раза', 'раз')} в тексте`);
  if (g.manual) parts.push('добавлено вручную');
  return parts.length ? `<span class="meta">${parts.join(' · ')}</span>` : '';
}

function renderReview() {
  const list = $('found-list');
  list.innerHTML = '';
  const groups = new Map();
  for (const e of state.entities) {
    if (!groups.has(e.key)) groups.set(e.key, { ...e, count: 0 });
    groups.get(e.key).count++;
  }
  if (groups.size === 0) {
    list.innerHTML = '<li class="empty-found">Телефоны, email, паспорт, СНИЛС и ИНН не найдены. ФИО и другие данные добавьте вручную ниже.</li>';
  }
  let i = 0;
  for (const g of groups.values()) {
    const off = state.excluded.has(g.key);
    const li = document.createElement('li');
    li.className = off ? 'off' : '';
    const id = 'f' + (i++);
    li.innerHTML = `<input type="checkbox" id="${id}" ${off ? '' : 'checked'}>
      <label for="${id}"><span class="tag ${g.type}">${TYPES[g.type].title}</span>
      <span class="val">${esc(g.value)}</span>
      ${meta(g)}
      ${g.note ? `<span class="note">${esc(g.note)}</span>` : ''}</label>`;
    li.querySelector('input').addEventListener('change', ev => {
      if (ev.target.checked) state.excluded.delete(g.key); else state.excluded.add(g.key);
      renderReview();
    });
    list.appendChild(li);
  }
  renderPreview();
  const active = uniqueKeys().filter(k => !state.excluded.has(k)).length;
  $('mask-summary').textContent = active
    ? `Будет скрыто: ${active}`
    : 'Нечего заменять';
}

function renderPreview() {
  const text = state.detectedFor || '';
  let html = '';
  let pos = 0;
  for (const e of state.entities) {
    const off = state.excluded.has(e.key);
    html += esc(text.slice(pos, e.start)) +
      `<mark class="${off ? 'off' : e.type}" title="${TYPES[e.type].title}">${esc(text.slice(e.start, e.end))}</mark>`;
    pos = e.end;
  }
  html += esc(text.slice(pos));
  $('preview').innerHTML = html;
}

function addManual(ev) {
  ev.preventDefault();
  showError('err-manual', '');
  const input = $('manual-value');
  const value = input.value.trim();
  const type = $('manual-type').value;
  if (!value) {
    showError('err-manual', 'Введите фрагмент, который нужно скрыть.');
    input.focus();
    return;
  }
  if (!state.detectedFor.includes(value)) {
    showError('err-manual', 'Такого фрагмента нет в тексте. Скопируйте его из текста точно, с пробелами и знаками.');
    track('input_error', { reason: 'manual_not_found' });
    return;
  }
  state.manual.push({ type, value });
  state.entities = detect(state.detectedFor, state.manual);
  // Добавленное вручную сразу отмечено, даже если раньше эту находку сняли
  for (const e of state.entities) if (e.manual && e.value === value) state.excluded.delete(e.key);
  input.value = '';
  renderReview();
  toast(`Добавлено: ${TYPES[type].title}`);
  track('manual_added', { type });
}

// jsonb в базе меняет порядок ключей, поэтому сравниваем отсортированные пары
const canon = o => JSON.stringify(Object.entries(o || {}).sort());
const sameSummary = (a, b) => a.found_total === b.found_total && a.removed_by_user === b.removed_by_user &&
  a.added_by_user === b.added_by_user && canon(a.found_by_type) === canon(b.found_by_type);

async function runMask() {
  showError('err2', '');
  if ($('source').value !== state.detectedFor) {
    showError('err2', 'Текст в шаге 1 изменился после поиска. Нажмите «Найти данные» ещё раз.');
    return;
  }
  const active = uniqueKeys().filter(k => !state.excluded.has(k));
  if (active.length === 0) {
    showError('err2', 'Нет данных для замены: все находки сняты или ничего не найдено. Добавьте фрагмент вручную или используйте текст как есть.');
    track('input_error', { reason: 'nothing_to_mask' });
    return;
  }
  const btn = $('btn-mask');
  btn.disabled = true;
  try {
    const { masked, mapping } = mask(state.detectedFor, state.entities, state.excluded);
    const summary = summarize(state.entities, state.excluded, state.manual.length);
    state.masked = masked;
    state.mapping = mapping;
    if (!state.pendingId) state.pendingId = crypto.randomUUID();
    const row = { id: state.pendingId, is_test: isTest(), text_length: state.detectedFor.length, ...summary };

    
    
    // Повторное нажатие без изменений
    const s = state.session;

    if (s && s.id === row.id && !state.saveFailed &&
        sameSummary(s, summary)) {

      if (state.integrationFailed && state.operation) {
        await registerOperation();
      } else {
        toast(`Уже замаскировано — сессия №${s.no}`);
      }

      $('step3').scrollIntoView({
        behavior: 'smooth',
        block: 'start'
      });

      return;
    }


    // Новая операция для журнала Google Sheets
    if (
      !state.saveFailed ||
      !state.operation ||
      !s ||
      !sameSummary(s, summary)
    ) {
      state.operation = createOperation(summary, row.id);
      state.integrationFailed = false;
    }


    saveKey(row.id, { mapping, masked, created_at: new Date().toISOString() });
    try {
      const remask = state.session && state.session.id === row.id && !state.saveFailed;
      if (remask) {
        // Пользователь поменял галочки и замаскировал ещё раз — обновляем ту же сессию
        const { id, is_test, ...fields } = row;
        state.session = await store.updateSession(id, { ...fields, status: 'masked', restored_count: 0, unknown_labels: 0 });
      } else {
        state.session = await store.createSession(row);
      }
      state.saveFailed = false;
      banner('');
    } catch (err) {
      state.session = { ...row, no: null, status: 'masked', local_only: true };
      state.saveFailed = true;
      banner(`Не удалось сохранить сессию в базе: ${esc(err.message)}. Данные всё равно скрыты — текстом можно пользоваться. <button class="ghost" id="btn-retry">Повторить сохранение</button>`);
      $('btn-retry').addEventListener('click', retrySave);
    }
    $('masked').value = masked;
    $('answer').value = '';
    $('restore-result').hidden = true;
    showError('err4', '');
    renderSessionBadge();
    setStepVisibility(3);
    

    await track('masked', {
      ...summary,
      length: state.detectedFor.length
    });

    if (!state.saveFailed) {
      toast(`Готово: скрыто ${summary.found_total}. Сессия №${state.session.no} сохранена`);
      await registerOperation();
    }

    refreshHistory();
    $('step3').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } finally {
    btn.disabled = false;
  }
}

async function registerOperation() {
  if (!state.operation || state.saveFailed) return;

  const operation = state.operation;

  try {
    const result = await sendOperation(operation);

    if (state.operation !== operation) return;

    state.integrationFailed = false;
    showError('err2', '');

    toast(result.duplicate
      ? 'Операция уже есть в Google Sheets'
      : 'Операция записана в Google Sheets');

  } catch (err) {
    if (state.operation !== operation) return;

    state.integrationFailed = true;

    showError('err2', 'Ошибка Google Sheets. Нажмите «Скрыть данные» повторно.');
  }
}


async function retrySave() {
  const s = state.session;
  if (!s) return;
  const { local_only, no, status, ...row } = s;
  try {
    state.session = await store.createSession(row);
    state.saveFailed = false;
    banner('');
    renderSessionBadge();
    toast(`Сессия №${state.session.no} сохранена`);
    await registerOperation();
    const left = await store.flushQueue();
    if (left) toast(`Сессия сохранена, но ${left} ${plural(left, 'событие', 'события', 'событий')} ещё в очереди`);
    refreshHistory();
    updateMode();
  } catch (err) {
    banner(`Снова не удалось сохранить: ${esc(err.message)}. Проверьте интернет и попробуйте позже. <button class="ghost" id="btn-retry">Повторить сохранение</button>`);
    $('btn-retry').addEventListener('click', retrySave);
  }
}

function renderSessionBadge() {
  const b = $('session-badge');
  const n = Object.keys(state.mapping || {}).length;
  if (state.saveFailed) {
    b.className = 'session-badge warn';
    b.textContent = `Не сохранено в базе · скрыто ${n}`;
  } else {
    b.className = 'session-badge';
    b.textContent = `Сессия №${state.session.no} · скрыто ${n}${state.session.is_test ? ' · учебная' : ''}`;
  }
}

// ---------- Шаг 3: копирование ----------

const AI_HINT = 'В тексте ниже персональные данные заменены метками вида [ФИО_1], [ТЕЛЕФОН_1], [EMAIL_1], [ПАСПОРТ_1], [СНИЛС_1], [ИНН_1], [ДАННЫЕ_1]. Сохраняй эти метки в ответе без изменений и не пытайся угадать значения.\n\n';

async function copyMasked(withHint) {
  const ok = await copy((withHint ? AI_HINT : '') + state.masked);
  toast(ok ? 'Скопировано. Вставьте текст в ИИ-чат.' : 'Не удалось скопировать — выделите текст и нажмите Ctrl+C.');
  if (ok) { track('copied_masked', { with_hint: withHint }); markProgress(4); }
}

// ---------- Шаг 4: возврат ----------

async function runRestore() {
  showError('err4', '');
  const answer = $('answer').value;
  if (!answer.trim()) {
    $('answer').setAttribute('aria-invalid', 'true');
    showError('err4', 'Вставьте ответ ИИ-чата.');
    track('input_error', { reason: 'empty_answer' });
    return;
  }
  $('answer').removeAttribute('aria-invalid');
  if (!state.mapping) {
    showError('err4', 'Ключ для этой сессии не найден на устройстве — вернуть данные нельзя.');
    return;
  }
  const r = restore(answer, state.mapping);
  if (r.replacedCount === 0) {
    showError('err4', r.unknown.length
      ? `В ответе есть метки, которых не было в вашем тексте: ${r.unknown.slice(0, 5).join(', ')}. Возможно, ответ относится к другой сессии.`
      : 'В ответе нет меток вида [ТЕЛЕФОН_1] — возвращать нечего. Проверьте, что вставили ответ на замаскированный текст.');
    track('restore_failed', { unknown: r.unknown.length });
    return;
  }
  $('restored').value = r.text;
  const parts = [`<b>Готово:</b> возвращено ${r.replacedCount}.`];
  if (r.unknown.length) parts.push(`<span class="bad">Неизвестные метки оставлены как есть: ${esc(r.unknown.slice(0, 5).join(', '))}.</span>`);
  $('restore-stats').innerHTML = parts.join(' ');
  $('restore-result').hidden = false;
  markProgress(5);

  const attempts = (state.session.restore_attempts || 0) + 1;
  const patch = { status: 'restored', restored_count: r.replacedCount, unknown_labels: r.unknown.length, restore_attempts: attempts };
  Object.assign(state.session, patch);
  if (!state.saveFailed) {
    try {
      state.session = await store.updateSession(state.session.id, patch);
      toast(`Данные возвращены. Сессия №${state.session.no} отмечена как завершённая.`);
    } catch (err) {
      banner(`Ответ восстановлен, но статус сессии не сохранился в базе: ${esc(err.message)}.`);
    }
  }
  track('restored', { replaced: r.replacedCount, unknown: r.unknown.length, missing: r.missing.length, attempt: attempts });
  refreshHistory();
}

async function copyRestored() {
  const ok = await copy($('restored').value);
  toast(ok ? 'Ответ с данными скопирован.' : 'Не удалось скопировать — выделите текст и нажмите Ctrl+C.');
  if (ok) track('copied_restored');
}

async function startNew() {
  if (state.session && state.session.status !== 'restored') {
    const ok = await confirmDialog('Ответ ИИ для текущей сессии ещё не восстановлен. Начать новый текст? Ключ сохранится в «Моих сессиях», к нему можно вернуться.', 'Начать новый');
    if (!ok) return;
  }
  
  Object.assign(state, {
    entities: [],
    excluded: new Set(),
    manual: [],
    detectedFor: null,
    session: null,
    pendingId: null,
    mapping: null,
    masked: '',
    saveFailed: false,
    operation: null,
    integrationFailed: false
  });

  $('source').value = '';
  $('answer').value = '';
  $('restored').value = '';
  $('restore-result').hidden = true;
  banner('');
  setStepVisibility(1);
  window.scrollTo({ top: 0, behavior: 'smooth' });
  $('source').focus();
}

// ---------- История ----------

async function refreshHistory() {
  showError('err-hist', '');
  let rows;
  try { rows = await store.listSessions(); }
  catch (err) { showError('err-hist', 'Не удалось загрузить сессии: ' + err.message); return; }
  const tbody = $('history');
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="count">Пока нет сессий</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const s of rows) {
    const key = loadKey(s.id);
    const types = Object.entries(s.found_by_type || {}).map(([t, n]) => `${TYPES[t]?.title ?? t}: ${n}`).join(', ');
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${s.no}${s.is_test ? '<span class="test-mark">учебная</span>' : ''}</td>
      <td>${fmtDate(s.created_at)}</td>
      <td title="${esc(types)}">${s.found_total}</td>
      <td><span class="status ${s.status}">${s.status === 'restored' ? 'ответ восстановлен' : 'замаскировано'}</span></td>
      <td></td>`;
    const actions = tr.lastElementChild;
    if (key) {
      const open = document.createElement('button');
      open.className = 'link'; open.textContent = 'Открыть';
      open.addEventListener('click', () => openSession(s, key));
      const del = document.createElement('button');
      del.className = 'link danger'; del.textContent = 'Удалить ключ';
      del.addEventListener('click', async () => {
        if (await confirmDialog(`Удалить ключ сессии №${s.no} с этого устройства? Вернуть данные в ответ ИИ для неё будет нельзя. Сводка в базе останется.`, 'Удалить ключ')) {
          dropKey(s.id);
          toast(`Ключ сессии №${s.no} удалён`);
          track('key_deleted');
          if (state.session?.id === s.id) state.mapping = null;
          refreshHistory();
        }
      });
      actions.append(open, del);
    } else {
      actions.innerHTML = '<span class="count">ключа нет на этом устройстве</span>';
    }
    tbody.appendChild(tr);
  }
}

function openSession(s, key) {
  
  Object.assign(state, {
    session: { ...s },
    mapping: key.mapping,
    masked: key.masked,
    saveFailed: false,
    pendingId: s.id,
    operation: null,
    integrationFailed: false
  });

  $('masked').value = key.masked;
  $('answer').value = '';
  $('restore-result').hidden = true;
  showError('err4', '');
  renderSessionBadge();
  $('step2').hidden = true;
  $('step3').hidden = false;
  $('step4').hidden = false;
  markProgress(4);
  $('step1').classList.remove('done');
  $('step2').classList.remove('done');
  track('session_reopened');
  $('step3').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- Режим и инициализация ----------

function updateMode() {
  const pending = store.pendingCount();
  const base = store.mode === 'supabase' ? 'База: Supabase' : 'Локальный режим: данные только в этом браузере';
  $('mode').textContent = base + (pending ? ` · в очереди событий: ${pending}` : '');
}

async function init() {
  $('manual-type').innerHTML = MANUAL_TYPE_KEYS.map(k => `<option value="${k}">${TYPES[k].title}</option>`).join('');
  $('is-test').checked = localStorage.getItem('pdshield:is-test') === '1';
  $('is-test').addEventListener('change', () => localStorage.setItem('pdshield:is-test', isTest() ? '1' : '0'));

  $('source').addEventListener('input', () => { $('source').removeAttribute('aria-invalid'); showError('err1', ''); });
  $('btn-detect').addEventListener('click', runDetect);
  $('btn-sample').addEventListener('click', () => {
    $('source').value = SAMPLE;
    $('is-test').checked = true;
    localStorage.setItem('pdshield:is-test', '1');
    toast('Вставлен пример с вымышленными данными. Сессия будет учебной.');
  });
  $('manual-form').addEventListener('submit', addManual);
  $('btn-mask').addEventListener('click', runMask);
  $('btn-copy-masked').addEventListener('click', () => copyMasked(false));
  $('btn-copy-prompt').addEventListener('click', () => copyMasked(true));
  $('btn-restore').addEventListener('click', runRestore);
  $('btn-copy-restored').addEventListener('click', copyRestored);
  $('btn-new').addEventListener('click', startNew);

  try {
    await store.init();
  } catch (err) {
    banner(`Не удалось подключиться к базе: ${esc(err.message)}. Поиск и маскирование работают, но сессии не сохранятся.`);
  }
  markProgress(1);
  updateMode();
  refreshHistory();
  track('page_opened');
}

init();
