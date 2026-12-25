/**
 * api.js — все запросы к серверу
 */

export const API_URL = import.meta.env.VITE_API_URL || "";
// Юзернейм бота (без @) — нужен для генерации ссылки-приглашения. Задаётся через .env / GitHub Secret VITE_BOT_USERNAME
export const BOT_USERNAME = import.meta.env.VITE_BOT_USERNAME || "";

/** Получить initData от Telegram (или заглушку для браузера) */
function getInitData() {
  if (window.Telegram?.WebApp?.initData) {
    return window.Telegram.WebApp.initData;
  }
  // Заглушка для тестирования в браузере без Telegram
  return "user=%7B%22id%22%3A12345%2C%22first_name%22%3A%22Test%22%7D&hash=dev";
}

/** Уникальный ключ действия: одинаковый во всех повторах одного POST, чтобы сервер
 *  не выполнил его дважды (иначе потерянный ответ + повтор = дубль тренировки). */
function newKey() {
  try { if (crypto?.randomUUID) return crypto.randomUUID(); } catch { /* старый WebView */ }
  return Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Сколько ждать ответа, прежде чем считать, что связи нет (холодный старт Railway укладывается). */
const READ_TIMEOUT_MS = 30000;
export const SAVE_TIMEOUT_MS = 25000;

/**
 * Делает запрос с автоматическими повторами при сетевых сбоях или холодном
 * старте бэкенда (Railway иногда "просыпается" несколько секунд — первый
 * запрос может не дождаться ответа, особенно на нестабильном соединении/VPN).
 * Повторяем только при сетевых ошибках и 502/503/504 — не при 4xx, там
 * повтор не поможет (это ошибка запроса, а не временная недоступность).
 * Зависшее соединение по таймауту не повторяем: ждать ещё столько же незачем.
 */
async function send(method, path, body, timeoutMs, attempt = 1, key = null) {
  const MAX_ATTEMPTS = 3;
  if (method === "POST" && !key) key = newKey();
  const ctrl = timeoutMs && typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  const again = async () => {
    clearTimeout(timer);
    await sleep(attempt * 800);
    return send(method, path, body, timeoutMs, attempt + 1, key);
  };
  try {
    let res;
    try {
      res = await fetch(`${API_URL}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "x-init-data": getInitData(),
          ...(key ? { "x-idempotency-key": key } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl?.signal,
        keepalive: method === "DELETE",   // успеет уйти, даже если приложение сворачивают
      });
    } catch (networkErr) {
      // fetch сам бросает исключение при обрыве соединения/недоступности сервера
      if (!ctrl?.signal.aborted && attempt < MAX_ATTEMPTS) return again();
      throw networkErr;
    }

    if (!res.ok) {
      if ([502, 503, 504].includes(res.status) && attempt < MAX_ATTEMPTS) return again();
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Счётчик изменяющих запросов: фоновая загрузка по нему понимает, что пока она
// шла, пользователь что-то сохранил или удалил, и её ответ уже мог устареть.
let writeSeq = 0;
let writesInFlight = 0;
export const writeState = () => ({ seq: writeSeq, inFlight: writesInFlight });

async function request(method, path, body, { timeout } = {}) {
  if (method === "GET") return send(method, path, body, timeout ?? READ_TIMEOUT_MS);
  writeSeq++; writesInFlight++;
  try {
    return await send(method, path, body, timeout ?? 0);
  } finally {
    writeSeq++; writesInFlight--;
  }
}

/** Ошибка из-за связи (а не из-за самих данных) — такое имеет смысл досылать позже. */
export const isConnectionError = (e) => !e?.status || [409, 502, 503, 504].includes(e.status);

export const api = {
  // Всё для открытия приложения одним запросом; have — отпечаток сохранённой истории
  bootstrap: (have) => request("GET", `/bootstrap${have ? `?have=${encodeURIComponent(have)}` : ""}`),

  // ── Тренировки ──────────────────────────────────────────────────────────
  getWorkouts:      ()      => request("GET",    "/workouts"),
  saveWorkout:      (w)     => request("POST",   "/workouts", w, { timeout: SAVE_TIMEOUT_MS }),
  deleteWorkout:    (id)    => request("DELETE", `/workouts/${id}`),

  // ── Шаблоны тренировок ──────────────────────────────────────────────────
  getTemplates:     ()      => request("GET",    "/templates"),
  saveTemplate:     (t)     => request("POST",   "/templates", t),
  deleteTemplate:   (id)    => request("DELETE", `/templates/${id}`),

  // ── Замеры ──────────────────────────────────────────────────────────────
  getMeasurements:  ()      => request("GET",    "/measurements"),
  saveMeasurement:  (m)     => request("POST",   "/measurements", {
    ...m,
    data: Object.fromEntries(
      Object.entries(m).filter(([k]) =>
        !["id","name","date","client_id"].includes(k) && m[k] !== "" && m[k] != null
      )
    ),
  }),
  deleteMeasurement: (id)   => request("DELETE", `/measurements/${id}`),

  // ── Взвешивания (блок «Текущий вес» на вкладке «Замеры») ───────────────────
  // Одна запись на дату: повторное сохранение на ту же дату обновляет вес.
  // replaceId — правка существующей записи (можно со сменой даты).
  getWeighIns:      ()          => request("GET",    "/weigh-ins"),
  saveWeighIn:      (date, weight, replaceId = null) =>
    request("POST", "/weigh-ins", { date, weight, replace_id: replaceId }),
  deleteWeighIn:    (id)        => request("DELETE", `/weigh-ins/${id}`),

  // ── Раскладка показателей вкладки «Замеры» (плитки: параметр, форма, размер) ──
  getMeasureLayout:  ()      => request("GET", "/measure-layout"),
  saveMeasureLayout: (tiles) => request("PUT", "/measure-layout", { tiles }),

  // ── Свои поля замеров: справочник профиля (название + единица) ──────────────
  getCustomFields:  ()       => request("GET", "/custom-fields"),
  saveCustomFields: (fields) => request("PUT", "/custom-fields", { fields }),

  // ── Профили ─────────────────────────────────────────────────────────────
  getProfiles:      ()          => request("GET",    "/profiles"),
  createProfile:    (name)      => request("POST",   "/profiles", { name }),
  updateProfile:    (id, patch) => request("PUT",    `/profiles/${id}`, patch),
  deleteProfile:    (id)        => request("DELETE", `/profiles/${id}`),
  activateProfile:  (id)        => request("POST",   `/profiles/${id}/activate`),
  // Текстовый экспорт (тренировки+замеры) — не JSON, поэтому не через общий request()
  exportProfile: async (id) => {
    const res = await fetch(`${API_URL}/profiles/${id}/export`, {
      headers: { "x-init-data": getInitData() },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  },
  // Отправить экспорт документом в чат с ботом — надёжный способ на телефоне
  exportToChat: (id) => request("POST", `/profiles/${id}/export-to-chat`),

  // ── Заметки к упражнениям (техника/сетап) ─────────────────────────────────
  getExerciseNotes:   ()               => request("GET", "/exercise-notes"),
  saveExerciseNote:   (name, note)     => request("PUT", "/exercise-notes", { name, note }),
  // Переименование/объединение целиком на сервере: тренировки, шаблоны, описание, рекорды
  renameExercise: (oldName, newName) => request("POST", "/exercises/rename", { old_name: oldName, new_name: newName }),

  // ── Друзья ──────────────────────────────────────────────────────────────
  getInviteCode:      ()         => request("GET",    "/me/invite-link"),
  getFriends:         ()         => request("GET",    "/friends"),
  searchFriend:       (q)        => request("GET",    `/friends/search?q=${encodeURIComponent(q)}`),
  addFriendByUsername:(username) => request("POST",   "/friends/add-by-username", { username }),
  addFriendByCode:    (code)     => request("POST",   "/friends/add-by-code", { code }),
  removeFriend:       (id)       => request("DELETE", `/friends/${id}`),
  getFriendProfile:   (id)       => request("GET",    `/friends/${id}/profile`),
  // Заявки в друзья — добавление теперь требует подтверждения получателя
  getFriendRequests:   ()          => request("GET",  "/friends/requests"),
  acceptFriendRequest: (requestId) => request("POST", "/friends/requests/accept", { request_id: requestId }),
  declineFriendRequest:(requestId) => request("POST", "/friends/requests/decline", { request_id: requestId }),

  // ── Сообщество: бейдж, новости, лента, лайки/комментарии ──────────────────
  getCommunityBadge: ()        => request("GET", "/community/badge"),
  getNews:           ()        => request("GET", "/news"),
  getFeed:           (before)  => request("GET", `/community/feed${before?`?before=${encodeURIComponent(before)}`:""}`),
  toggleLike:        (postType, postId)          => request("POST",   `/community/${postType}/${postId}/like`),
  addComment:        (postType, postId, text)    => request("POST",   `/community/${postType}/${postId}/comments`, { text }),
  deleteComment:     (commentId)                 => request("DELETE", `/community/comments/${commentId}`),

  // ── Прогрессия (премиум) ───────────────────────────────────────────────────
  getMyPremium:        ()             => request("GET",    "/me/premium"),
  getProgressions:     ()             => request("GET",    "/progressions"),
  createProgression:   (p)            => request("POST",   "/progressions", p),
  getProgression:      (id)           => request("GET",    `/progressions/${id}`),
  editProgression:     (id, patch)    => request("PUT",    `/progressions/${id}`, patch),
  deleteProgression:   (id)           => request("DELETE", `/progressions/${id}`),
  logProgressionSession: (progId, sessionId, actual) =>
    request("POST", `/progressions/${progId}/sessions/${sessionId}/log`, actual),
  skipProgressionSession: (progId, sessionId) =>
    request("POST", `/progressions/${progId}/sessions/${sessionId}/skip`),
  undoLastProgressionLog: (progId)    => request("POST",   `/progressions/${progId}/undo-last`),
  startNewProgressionCycle: (progId, overrides = {}) =>
    request("POST", `/progressions/${progId}/new-cycle`, overrides),
  resetProgressionStart: (progId, body) => request("POST", `/progressions/${progId}/reset-start`, body),
  completeProgression:   (progId)       => request("POST", `/progressions/${progId}/complete`),
  flagAmrapSession:      (progId)       => request("POST", `/progressions/${progId}/flag-amrap`),
};
