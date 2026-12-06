import test from 'node:test';
import assert from 'node:assert/strict';
import { computeMetrics, reconcile, filterRows } from '../js/metrics.js';

const S = (id, o = {}) => ({ id, no: id.length, created_at: '2026-12-06T10:00:00Z', is_test: false, status: 'masked',
  found_total: 0, found_by_type: {}, removed_by_user: 0, added_by_user: 0, ...o });
const E = (name, session_id = null, props = {}, o = {}) => ({ name, session_id, props, created_at: '2026-12-06T10:00:00Z', is_test: false, ...o });

const sessions = [
  S('a', { status: 'restored', found_total: 4, found_by_type: { PHONE: 2, EMAIL: 2 }, removed_by_user: 1 }),
  S('b', { found_total: 2, found_by_type: { INN: 2 }, added_by_user: 1 }),
];
const events = [
  E('text_checked'), E('text_checked'), E('input_error', null, { reason: 'empty' }),
  E('masked', 'a', { found_total: 4 }), E('masked', 'b', { found_total: 2 }),
  E('copied_masked', 'a'), E('copied_masked', 'a'),
  E('restored', 'a'), E('restore_failed', 'b'),
];

test('метрики считаются по исходным записям', () => {
  const m = computeMetrics(sessions, events);
  assert.equal(m.sessions, 2);
  assert.equal(m.fullCycleRate, 0.5);
  assert.equal(m.avgFound, 3);
  assert.equal(m.autoFound, 6);              // 6 − 1 добавленное + 1 снятое
  assert.equal(m.falsePositiveRate, 1 / 6);
  assert.equal(m.manualRate, 1 / 6);
  assert.equal(m.errors, 2);
  assert.deepEqual(m.errorReasons, { empty: 1, restore_failed: 1 });
  assert.deepEqual(m.byType, { PHONE: 2, EMAIL: 2, PASSPORT: 0, SNILS: 0, INN: 2, NAME: 0, OTHER: 0 });
  assert.deepEqual(m.funnel.map(f => f.value), [2, 2, 1, 1]); // повторное копирование не удваивает
});

test('пустые данные не дают деления на ноль', () => {
  const m = computeMetrics([], []);
  assert.equal(m.fullCycleRate, null);
  assert.equal(m.avgFound, null);
});

test('сверка находит расхождение', () => {
  assert.ok(reconcile(sessions, events).every(r => r.ok));
  const lost = events.filter(e => !(e.name === 'restored'));
  const r = reconcile(sessions, lost);
  assert.equal(r.find(x => x.label.startsWith('Сессий с восстановленным')).ok, false);
});

test('фильтр учебных записей и периода', () => {
  const rows = [S('x', { is_test: true }), S('y'), S('z', { created_at: '2026-11-01T10:00:00Z' })];
  const now = new Date('2026-12-06T12:00:00Z').getTime();
  assert.deepEqual(filterRows(rows, { kind: 'test', now }).map(r => r.id), ['x']);
  assert.deepEqual(filterRows(rows, { kind: 'real', now }).map(r => r.id), ['y', 'z']);
  assert.deepEqual(filterRows(rows, { kind: 'real', period: '7', now }).map(r => r.id), ['y']);
});
