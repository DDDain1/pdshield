// Запуск: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { detect, mask, restore, summarize, snilsValid, innValid } from '../js/pii.js';

// Учебные значения: сгенерированы под контрольные суммы, реальным людям не принадлежат.
const SNILS = '112-233-445 95';      // пример из документации ПФР
const INN12 = '500100732259';
const INN10 = '7707083893';          // ИНН организации (ПАО Сбербанк, открытые данные)

test('контрольные суммы', () => {
  assert.equal(snilsValid(SNILS), true);
  assert.equal(snilsValid('112-233-445 96'), false);
  assert.equal(innValid(INN12), true);
  assert.equal(innValid(INN10), true);
  assert.equal(innValid('7707083894'), false);
  assert.equal(innValid('500100732258'), false);
});

const types = (text, manual) => detect(text, manual).map(e => [e.type, e.value]);

test('телефоны в разных форматах', () => {
  assert.deepEqual(types('Тел.: +7 (916) 123-45-67'), [['PHONE', '+7 (916) 123-45-67']]);
  assert.deepEqual(types('звоните 8 916 123 45 67.'), [['PHONE', '8 916 123 45 67']]);
  assert.deepEqual(types('моб. 89161234567'), [['PHONE', '89161234567']]);
  assert.deepEqual(types('+79161234567'), [['PHONE', '+79161234567']]);
});

test('email', () => {
  assert.deepEqual(types('пишите на Anna.Petrova@example.com, спасибо'), [['EMAIL', 'Anna.Petrova@example.com']]);
});

test('паспорт только с подсказкой или в формате серии и номера', () => {
  assert.deepEqual(types('паспорт серия 45 06 № 123456'), [['PASSPORT', '45 06 № 123456']]);
  assert.deepEqual(types('Паспорт: 4506123456'), [['PASSPORT', '4506123456']]);
  assert.deepEqual(types('паспортные данные 4506 123456'), [['PASSPORT', '4506 123456']]);
  assert.deepEqual(types('заказ 4506123456'), []); // 10 цифр без подсказки — не трогаем
});

test('СНИЛС и ИНН с проверкой контрольной суммы', () => {
  assert.deepEqual(types(`СНИЛС ${SNILS}`), [['SNILS', SNILS]]);
  assert.deepEqual(types(`СНИЛС 11223344595`), [['SNILS', '11223344595']]);
  assert.deepEqual(types(`ИНН ${INN12}`), [['INN', INN12]]);
  assert.deepEqual(types(`ИНН организации ${INN10}`), [['INN', INN10]]);
  assert.deepEqual(types('номер 500100732258'), []); // неверная сумма без подсказки
  const withWarning = detect('ИНН 500100732258');
  assert.equal(withWarning.length, 1);
  assert.match(withWarning[0].note, /контрольное число/);
});

test('ближайшая подсказка определяет тип', () => {
  const t = types(`паспорт 4506 123456, ИНН ${INN10}`);
  assert.deepEqual(t, [['PASSPORT', '4506 123456'], ['INN', INN10]]);
});

test('11 цифр: СНИЛС против телефона', () => {
  assert.deepEqual(types('СНИЛС 11223344595'), [['SNILS', '11223344595']]);
  assert.deepEqual(types('тел 89161234567'), [['PHONE', '89161234567']]);
});

test('маскирование: одинаковые значения получают одну метку', () => {
  const text = 'Звоните +7 916 123-45-67 или +7 916 123 45 67, почта a@b.ru';
  const ents = detect(text);
  const { masked, mapping, counts } = mask(text, ents);
  assert.equal(masked, 'Звоните [ТЕЛЕФОН_1] или [ТЕЛЕФОН_1], почта [EMAIL_1]');
  assert.deepEqual(counts, { PHONE: 1, EMAIL: 1 });
  assert.equal(mapping['[EMAIL_1]'], 'a@b.ru');
});

test('номер с +7 и с 8 — одна метка', () => {
  const text = 'тел. +7 (900) 000-12-34 или 8 900 000 12 34';
  const { masked } = mask(text, detect(text));
  assert.equal(masked, 'тел. [ТЕЛЕФОН_1] или [ТЕЛЕФОН_1]');
});

test('снятая пользователем метка не маскируется', () => {
  const text = 'тел 89161234567, ИНН ' + INN12;
  const ents = detect(text);
  const phoneKey = ents.find(e => e.type === 'PHONE').key;
  const { masked } = mask(text, ents, new Set([phoneKey]));
  assert.equal(masked, 'тел 89161234567, ИНН [ИНН_1]');
  const s = summarize(ents, new Set([phoneKey]));
  assert.deepEqual(s, { found_total: 1, found_by_type: { INN: 1 }, removed_by_user: 1, added_by_user: 0 });
});

test('ручное добавление', () => {
  const text = 'Табельный номер 000123, повторяю: 000123';
  const ents = detect(text, [{ type: 'PASSPORT', value: '000123' }]);
  const { masked } = mask(text, ents);
  assert.equal(masked, 'Табельный номер [ПАСПОРТ_1], повторяю: [ПАСПОРТ_1]');
});

test('возврат данных в ответ ИИ, включая искажённые метки', () => {
  const mapping = { '[ТЕЛЕФОН_1]': '+7 916 123-45-67', '[EMAIL_1]': 'a@b.ru', '[ИНН_1]': INN12 };
  const answer = 'Свяжитесь по [ТЕЛЕФОН_1] или [ email_1 ]. Также ТЕЛЕФОН_1. Неизвестно: [СНИЛС_4].';
  const r = restore(answer, mapping);
  assert.equal(r.text, 'Свяжитесь по +7 916 123-45-67 или a@b.ru. Также +7 916 123-45-67. Неизвестно: [СНИЛС_4].');
  assert.equal(r.replacedCount, 3);
  assert.deepEqual(r.unknown, ['[СНИЛС_4]']);
  assert.deepEqual(r.missing, ['[ИНН_1]']);
});

test('полный цикл на примере обращения', () => {
  const doc = `Добрый день! Меня зовут Анна. Паспорт 45 06 123456, СНИЛС ${SNILS}, ИНН ${INN12}.
Телефон +7 (900) 000-12-34, почта anna@example.com.`;
  const ents = detect(doc);
  assert.deepEqual(ents.map(e => e.type), ['PASSPORT', 'SNILS', 'INN', 'PHONE', 'EMAIL']);
  const { masked, mapping } = mask(doc, ents);
  for (const e of ents) assert.ok(!masked.includes(e.value), 'значение осталось: ' + e.value);
  assert.equal(restore(masked, mapping).text, doc);
});

test('ФИО и другое — только вручную, одна метка на все совпадения', () => {
  const text = 'Анна Котова просит перезвонить. Подпись: Анна Котова, тел. 89161234567';
  assert.deepEqual(detect(text).map(e => e.type), ['PHONE']); // ФИО автоматически не ищется
  const ents = detect(text, [{ type: 'NAME', value: 'Анна Котова' }]);
  const { masked, mapping } = mask(text, ents);
  assert.equal(masked, '[ФИО_1] просит перезвонить. Подпись: [ФИО_1], тел. [ТЕЛЕФОН_1]');
  const r = restore('Уважаемая [ФИО_1]! Перезвоним на [ТЕЛЕФОН_1]. Договор [ДАННЫЕ_1].', mapping);
  assert.equal(r.text, 'Уважаемая Анна Котова! Перезвоним на 89161234567. Договор [ДАННЫЕ_1].');
  assert.deepEqual(r.unknown, ['[ДАННЫЕ_1]']);
  const s = summarize(ents, new Set(), 1);
  assert.deepEqual(s.found_by_type, { NAME: 1, PHONE: 1 });
});

test('«Другое»: произвольный фрагмент', () => {
  const text = 'Договор № АБ-15/2026 от 01.02.2026';
  const ents = detect(text, [{ type: 'OTHER', value: 'АБ-15/2026' }]);
  assert.equal(mask(text, ents).masked, 'Договор № [ДАННЫЕ_1] от 01.02.2026');
});
