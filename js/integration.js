
// Интеграция ПДн-щит с Google Sheets
import { store } from './data.js';

// Формирование статистики операции
export function createOperation(summary, sessionId) {
  return {
    operation_id: crypto.randomUUID(),
    session_id: sessionId,
    fio_count: Number(summary.found_by_type?.NAME ?? 0),
    phone_count: Number(summary.found_by_type?.PHONE ?? 0),
    email_count: Number(summary.found_by_type?.EMAIL ?? 0),
    total_count: Number(summary.found_total ?? 0)
  };
}

// Отправка статистики через Supabase Edge Function
export async function sendOperation(operation) {
      if (
    ['localhost', '127.0.0.1'].includes(location.hostname) &&
    new URLSearchParams(location.search).get('simulate') === 'integration-fail'
  ) {
    throw new Error('Тестовая ошибка интеграции');
  }
  if (store.mode !== 'supabase' || !store.client) {
    throw new Error('Supabase недоступен');
  }

  const { data: authData, error: authError } =
    await store.client.auth.getSession();

  if (authError || !authData?.session) {
    throw new Error('Нет активной сессии пользователя');
  }

  const { data, error } = await store.client.functions.invoke(
    'log-operation',
    {
      body: operation,
      headers: {
        Authorization: `Bearer ${authData.session.access_token}`
      }
    }
  );

  if (error) {
    throw new Error('Не удалось записать операцию в Google Sheets');
  }

  if (
    data?.success !== true ||
    data.operation_id !== operation.operation_id
  ) {
    throw new Error('Google Sheets не подтвердил запись');
  }

  return data;
}
