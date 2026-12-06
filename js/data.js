// Слой данных: Supabase, если он настроен в config.js, иначе localStorage.
// В базу уходят только обезличенные сводки и события — никаких исходных значений ПДн.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const LOCAL_DB = 'pdshield:localdb';
const QUEUE = 'pdshield:queue';
const LOCAL_USER = 'pdshield:local-user';

// ?simulate=fail — режим проверки: каждая запись в базу завершается ошибкой.
// Проверяется при каждой записи, чтобы можно было убрать параметр и нажать «Повторить».
const simulateFail = () => new URLSearchParams(location.search).get('simulate') === 'fail';

const uuid = () => crypto.randomUUID();
const readJson = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const writeJson = (key, value) => localStorage.setItem(key, JSON.stringify(value));

export class SaveError extends Error {}

function failIfSimulated() {
  if (simulateFail()) throw new SaveError('Имитация сбоя сохранения (?simulate=fail)');
}

// ---------- Локальная «база» ----------
const local = {
  db() { return readJson(LOCAL_DB, { seq: 0, sessions: [], events: [] }); },
  save(db) { writeJson(LOCAL_DB, db); },
  userId() {
    let id = localStorage.getItem(LOCAL_USER);
    if (!id) { id = uuid(); localStorage.setItem(LOCAL_USER, id); }
    return id;
  },
};

export const store = {
  mode: 'local',
  userId: null,
  client: null,
  isAdmin: false,

  // admin: true — для панели метрик: отдельное хранилище входа и без анонимного пользователя,
  // чтобы вход администратора не подменял пользователя сервиса в этом же браузере.
  async init({ admin = false } = {}) {
    if (SUPABASE_URL && SUPABASE_ANON_KEY) {
      const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
      this.client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: true, storageKey: admin ? 'pdshield:admin-auth' : 'pdshield:auth' },
      });
      this.mode = 'supabase';
      if (admin) {
        const { data } = await this.client.auth.getSession();
        this.userId = data.session?.user.id ?? null;
        return this;
      }
      await this.ensureUser();
    } else {
      this.mode = 'local';
      this.userId = local.userId();
    }
    await this.flushQueue().catch(() => {});
    return this;
  },

  // Анонимный пользователь: сессия Supabase хранится в браузере,
  // поэтому после повторного открытия это тот же пользователь и те же записи.
  async ensureUser() {
    const { data } = await this.client.auth.getSession();
    if (data.session) { this.userId = data.session.user.id; return; }
    const { data: signed, error } = await this.client.auth.signInAnonymously();
    if (error) throw new SaveError('Не удалось войти в базу: ' + error.message);
    this.userId = signed.user.id;
  },

  // ---------- Сессии ----------
  async createSession(row) {
    failIfSimulated();
    const full = { ...row, user_id: this.userId };
    if (this.mode === 'local') {
      const db = local.db();
      const existing = db.sessions.find(s => s.id === row.id);
      if (existing) return existing; // повторное нажатие — не создаём дубликат
      const now = new Date().toISOString();
      const created = { no: ++db.seq, created_at: now, updated_at: now, status: 'masked',
        restored_count: 0, unknown_labels: 0, restore_attempts: 0, ...full };
      db.sessions.push(created);
      local.save(db);
      return created;
    }
    const { data, error } = await this.client.from('sessions').insert(full).select().single();
    if (error && error.code === '23505') { // такая сессия уже сохранена
      const again = await this.client.from('sessions').select().eq('id', row.id).single();
      if (again.error) throw new SaveError(again.error.message);
      return again.data;
    }
    if (error) throw new SaveError(error.message);
    return data;
  },

  async updateSession(id, patch) {
    failIfSimulated();
    const full = { ...patch, updated_at: new Date().toISOString() };
    if (this.mode === 'local') {
      const db = local.db();
      const s = db.sessions.find(x => x.id === id);
      if (!s) throw new SaveError('Сессия не найдена');
      Object.assign(s, full);
      local.save(db);
      return s;
    }
    const { data, error } = await this.client.from('sessions').update(full).eq('id', id).select().single();
    if (error) throw new SaveError(error.message);
    return data;
  },

  async listSessions() {
    if (this.mode === 'local') {
      return local.db().sessions.filter(s => s.user_id === this.userId).sort((a, b) => b.no - a.no).slice(0, 50);
    }
    const { data, error } = await this.client.from('sessions').select()
      .eq('user_id', this.userId).order('created_at', { ascending: false }).limit(50);
    if (error) throw new SaveError(error.message);
    return data;
  },

  async deleteSession(id) {
    failIfSimulated();
    if (this.mode === 'local') {
      const db = local.db();
      db.sessions = db.sessions.filter(s => s.id !== id);
      db.events = db.events.filter(e => e.session_id !== id);
      local.save(db);
      return;
    }
    const { error } = await this.client.from('sessions').delete().eq('id', id);
    if (error) throw new SaveError(error.message);
  },

  // ---------- События ----------
  // Не блокируют сценарий: при сбое событие встаёт в очередь и отправляется позже.
  async logEvent(name, props = {}, sessionId = null, isTest = false) {
    const ev = { id: uuid(), name, props, session_id: sessionId, is_test: isTest, created_at: new Date().toISOString() };
    try {
      await this.writeEvent(ev);
      return true;
    } catch {
      const q = readJson(QUEUE, []);
      q.push(ev);
      writeJson(QUEUE, q.slice(-200));
      return false;
    }
  },

  async writeEvent(ev) {
    failIfSimulated();
    if (this.mode === 'local') {
      const db = local.db();
      if (!db.events.some(e => e.id === ev.id)) db.events.push({ ...ev, user_id: this.userId });
      local.save(db);
      return;
    }
    const { error } = await this.client.from('events').insert({ ...ev, user_id: this.userId });
    if (error && error.code !== '23505') throw new SaveError(error.message);
  },

  pendingCount() { return readJson(QUEUE, []).length; },

  async flushQueue() {
    const q = readJson(QUEUE, []);
    const rest = [];
    for (const ev of q) {
      try { await this.writeEvent(ev); } catch { rest.push(ev); }
    }
    writeJson(QUEUE, rest);
    return rest.length;
  },

  // ---------- Для панели метрик ----------
  async adminSignIn(email, password) {
    const { error } = await this.client.auth.signInWithPassword({ email, password });
    if (error) throw new SaveError(error.message);
    const { data } = await this.client.auth.getSession();
    this.userId = data.session.user.id;
  },

  async signOut() {
    if (this.client) await this.client.auth.signOut();
  },

  async checkAdmin() {
    if (this.mode === 'local') { this.isAdmin = true; return true; }
    if (!this.userId) { this.isAdmin = false; return false; }
    const { data, error } = await this.client.rpc('is_admin');
    this.isAdmin = !error && data === true;
    return this.isAdmin;
  },

  async loadAll() {
    if (this.mode === 'local') {
      const db = local.db();
      return { sessions: db.sessions, events: db.events };
    }
    const [s, e] = await Promise.all([
      this.client.from('sessions').select().order('created_at', { ascending: false }).limit(5000),
      this.client.from('events').select().order('created_at', { ascending: false }).limit(20000),
    ]);
    if (s.error) throw new SaveError(s.error.message);
    if (e.error) throw new SaveError(e.error.message);
    return { sessions: s.data, events: e.data };
  },
};
