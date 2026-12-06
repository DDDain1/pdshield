// Поиск, маскирование и возврат персональных данных в русскоязычном тексте.
// Работает целиком в браузере: исходные значения никуда не отправляются.

export const TYPES = {
  PHONE:    { label: 'ТЕЛЕФОН', title: 'Телефон' },
  EMAIL:    { label: 'EMAIL',   title: 'Email' },
  PASSPORT: { label: 'ПАСПОРТ', title: 'Паспорт РФ' },
  SNILS:    { label: 'СНИЛС',   title: 'СНИЛС' },
  INN:      { label: 'ИНН',     title: 'ИНН' },
  // Только ручное добавление: автоматически не ищутся
  NAME:     { label: 'ФИО',     title: 'ФИО', manualOnly: true },
  OTHER:    { label: 'ДАННЫЕ',  title: 'Другое', manualOnly: true },
};

// Порядок в списке ручного добавления: сначала то, что автоматически не находится
export const MANUAL_TYPE_KEYS = ['NAME', 'OTHER', 'PHONE', 'EMAIL', 'PASSPORT', 'SNILS', 'INN'];

const NUMERIC_TYPES = new Set(['PHONE', 'PASSPORT', 'SNILS', 'INN']);

export const TYPE_KEYS = Object.keys(TYPES);

const digitsOf = s => s.replace(/\D/g, '');

// ---------- Контрольные суммы ----------

export function snilsValid(value) {
  const d = digitsOf(value);
  if (d.length !== 11) return false;
  const body = d.slice(0, 9);
  // Контрольное число проверяется только для номеров больше 001-001-998
  if (Number(body) <= 1001998) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(body[i]) * (9 - i);
  let check;
  if (sum < 100) check = sum;
  else if (sum === 100 || sum === 101) check = 0;
  else { check = sum % 101; if (check === 100) check = 0; }
  return check === Number(d.slice(9));
}

function innDigit(d, weights) {
  let sum = 0;
  for (let i = 0; i < weights.length; i++) sum += Number(d[i]) * weights[i];
  return (sum % 11) % 10;
}

export function innValid(value) {
  const d = digitsOf(value);
  if (d.length === 10) {
    return innDigit(d, [2, 4, 10, 3, 5, 9, 4, 6, 8]) === Number(d[9]);
  }
  if (d.length === 12) {
    return innDigit(d, [7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === Number(d[10]) &&
           innDigit(d, [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === Number(d[11]);
  }
  return false;
}

// ---------- Поиск кандидатов ----------

const CONTEXT = {
  PHONE: /(тел|моб|phone|whatsapp|звон|сот\.|контакт)/,
  PASSPORT: /(паспорт|серия|серии|сер\.|выдан)/,
  SNILS: /(снилс|страхов)/,
  INN: /(инн)/,
};

// Контекст засчитывается, если ближайшее слово-подсказка перед значением относится к этому типу:
// в «паспорт 4506 123456, ИНН 7707083893» ИНН не получит подсказку «паспорт».
function hasContext(text, start, type) {
  const before = text.slice(Math.max(0, start - 40), start).toLowerCase();
  let bestType = null;
  let bestPos = -1;
  for (const [t, re] of Object.entries(CONTEXT)) {
    const g = new RegExp(re.source, 'g');
    let m;
    while ((m = g.exec(before)) !== null) {
      if (m.index > bestPos) { bestPos = m.index; bestType = t; }
    }
  }
  return bestType === type;
}

function* matches(re, text) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    yield m;
    if (m[0].length === 0) re.lastIndex++;
  }
}

function candidates(text) {
  const out = [];
  const add = (type, m, score, note = '') =>
    out.push({ type, start: m.index, end: m.index + m[0].length, value: m[0], score, note });

  // Email
  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9А-Яа-яЁё-]+(?:\.[A-Za-z0-9А-Яа-яЁё-]+)*\.[A-Za-zА-Яа-яЁё]{2,}/g;
  for (const m of matches(emailRe, text)) add('EMAIL', m, 100);

  // Телефон: +7 / 8 / 7 и 10 цифр, с разделителями или без
  const phoneRe = /(?<![\d+])(?:\+7|8|7)[\s\-]?\(?\d{3}\)?[\s\-]?\d{3}[\s\-]?\d{2}[\s\-]?\d{2}(?!\d)/g;
  for (const m of matches(phoneRe, text)) {
    const formatted = /[\s\-()+]/.test(m[0]);
    let score = formatted ? 90 : 60;
    if (hasContext(text, m.index, 'PHONE')) score += 25;
    add('PHONE', m, score);
  }

  // СНИЛС: 123-456-789 01 или 11 цифр подряд
  const snilsRe = /(?<!\d)(?:\d{3}[-\s]\d{3}[-\s]\d{3}[-\s]\d{2}|\d{11})(?!\d)/g;
  for (const m of matches(snilsRe, text)) {
    const formatted = /[-\s]/.test(m[0]);
    const valid = snilsValid(m[0]);
    const ctx = hasContext(text, m.index, 'SNILS');
    if (valid) add('SNILS', m, (formatted ? 95 : 70) + (ctx ? 20 : 0));
    else if (ctx) add('SNILS', m, 85, 'контрольное число не сходится — проверьте номер');
    else if (formatted) add('SNILS', m, 50, 'похоже на СНИЛС, но контрольное число не сходится');
  }

  // ИНН: 10 цифр (организация) или 12 цифр (физлицо)
  const innRe = /(?<!\d)(?:\d{12}|\d{10})(?!\d)/g;
  for (const m of matches(innRe, text)) {
    const valid = innValid(m[0]);
    const ctx = hasContext(text, m.index, 'INN');
    if (valid) add('INN', m, (m[0].length === 12 ? 80 : 75) + (ctx ? 20 : 0));
    else if (ctx) add('INN', m, 70, 'контрольное число не сходится — проверьте номер');
  }

  // Паспорт РФ: серия 2+2 цифры и номер 6 цифр
  const passRe = /(?<!\d)\d{2}\s?\d{2}\s?(?:№\s?)?\d{6}(?!\d)/g;
  for (const m of matches(passRe, text)) {
    const ctx = hasContext(text, m.index, 'PASSPORT');
    const formatted = /[\s№]/.test(m[0]);
    if (ctx) add('PASSPORT', m, 95);
    else if (formatted) add('PASSPORT', m, 65);
    // 10 цифр подряд без слова «паспорт» не берём: слишком много ложных срабатываний
  }

  return out;
}

export function normalizeValue(type, value) {
  if (!NUMERIC_TYPES.has(type)) return value.trim().replace(/\s+/g, ' ').toLowerCase();
  const d = digitsOf(value);
  // +7 916… и 8 916… — один и тот же номер
  if (type === 'PHONE' && d.length === 11 && d[0] === '8') return '7' + d.slice(1);
  return d;
}

export const entityKey = e => e.type + ':' + normalizeValue(e.type, e.value);

// Находит все ПДн в тексте. manual — значения, добавленные пользователем вручную: [{type, value}]
export function detect(text, manual = []) {
  const all = candidates(text);

  for (const item of manual) {
    const needle = item.value;
    if (!needle) continue;
    let from = 0;
    let idx;
    while ((idx = text.indexOf(needle, from)) !== -1) {
      all.push({ type: item.type, start: idx, end: idx + needle.length, value: needle, score: 1000, note: '', manual: true });
      from = idx + needle.length;
    }
  }

  // Пересечения: побеждает больший балл, затем более длинный фрагмент
  all.sort((a, b) => b.score - a.score || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const accepted = [];
  for (const c of all) {
    if (accepted.some(a => c.start < a.end && a.start < c.end)) continue;
    accepted.push(c);
  }
  accepted.sort((a, b) => a.start - b.start);
  return accepted.map(e => ({ ...e, key: entityKey(e) }));
}

// Заменяет найденные значения метками. excluded — Set ключей, которые пользователь снял.
export function mask(text, entities, excluded = new Set()) {
  const counters = {};
  const labelByKey = new Map();
  const mapping = {}; // метка -> исходное значение
  let result = '';
  let pos = 0;
  for (const e of entities) {
    if (excluded.has(e.key)) continue;
    let label = labelByKey.get(e.key);
    if (!label) {
      counters[e.type] = (counters[e.type] || 0) + 1;
      label = `[${TYPES[e.type].label}_${counters[e.type]}]`;
      labelByKey.set(e.key, label);
      mapping[label] = e.value;
    }
    result += text.slice(pos, e.start) + label;
    pos = e.end;
  }
  result += text.slice(pos);
  return { masked: result, mapping, counts: { ...counters } };
}

const LABEL_ALT = TYPE_KEYS.map(k => TYPES[k].label).join('|');
const LABEL_RE = new RegExp(
  `\\[\\s*(${LABEL_ALT})[_\\s](\\d+)\\s*\\]|(?<![A-Za-zА-Яа-яЁё0-9_])(${LABEL_ALT})_(\\d+)(?![0-9])`,
  'gi'
);

// Возвращает исходные значения в ответ ИИ.
export function restore(answer, mapping) {
  const used = new Set();
  const unknown = [];
  let replacedCount = 0;
  const text = answer.replace(LABEL_RE, (whole, t1, n1, t2, n2) => {
    const label = `[${(t1 || t2).toUpperCase()}_${n1 || n2}]`;
    if (Object.prototype.hasOwnProperty.call(mapping, label)) {
      used.add(label);
      replacedCount++;
      return mapping[label];
    }
    unknown.push(whole);
    return whole;
  });
  const missing = Object.keys(mapping).filter(l => !used.has(l));
  return { text, replacedCount, used: [...used], unknown, missing };
}

// Сводка без самих значений — только её можно сохранять в базу.
export function summarize(entities, excluded = new Set(), manualCount = 0) {
  const byType = {};
  const seen = new Set();
  for (const e of entities) {
    if (excluded.has(e.key) || seen.has(e.key)) continue;
    seen.add(e.key);
    byType[e.type] = (byType[e.type] || 0) + 1;
  }
  const autoKeys = new Set(entities.filter(e => !e.manual).map(e => e.key));
  const removed = [...excluded].filter(k => autoKeys.has(k)).length;
  return { found_total: seen.size, found_by_type: byType, removed_by_user: removed, added_by_user: manualCount };
}
