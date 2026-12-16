// ============================================
// Telegram Bot — Персональный ИИ-ассистент Игоря
// ============================================
require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const cron = require('node-cron');
const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');
const dns = require('dns');
const zlib = require('zlib');
const JSZip = require('jszip');
const cheerio = require('cheerio');
const { buildStudentMemory, memoryForPrompt, offlineStudentReply, resolveStudentIntent, hydrateQueue, isDue, nextAttempt, serializeQueue, shouldNotify } = require('./lib/tutoring-memory');
const { buildHomeworkArchiveRecord, extractHomeworkArchive, appendHomeworkArchive, markLateSubmission, formatHomeworkArchiveReport } = require('./lib/homework-archive');

// Fix for Node.js 18+ fetch failing in Docker with incomplete IPv6 stacks
dns.setDefaultResultOrder('ipv4first');
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // Bypass SSL issues

// --- CRASH GUARDIAN: Emergency alert directly to Telegram if server ever crashes ---
function sendEmergencyCrashAlert(err) {
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const adminId = process.env.TELEGRAM_CHAT_ID || '521675050';
    if (!token || !adminId) return;
    const msg = `🚨 *Внимание: сбой сервера бота!*\n\nОшибка:\n\`\`\`\n${String(err?.stack || err?.message || err).slice(0, 1000)}\n\`\`\`\nСервер будет автоматически перезапущен Amvera.`;
    fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: adminId, text: msg, parse_mode: 'Markdown' })
    }).catch(() => {});
  } catch (e) {}
}
process.on('uncaughtException', (err) => {
  console.error('CRITICAL UNCAUGHT EXCEPTION:', err);
  sendEmergencyCrashAlert(err);
});
process.on('unhandledRejection', (reason) => {
  console.error('UNHANDLED REJECTION:', reason);
});
// -----------------------------------------------------------------------------------

// ---- Config ----
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
let CHAT_ID = process.env.TELEGRAM_CHAT_ID || '521675050';
const SUPABASE_URL = (process.env.SUPABASE_URL && !process.env.SUPABASE_URL.includes('spvnpwirojnrpgwrsch')) ? process.env.SUPABASE_URL : 'https://xpvnpeivrojnrpgwrezh.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_72JuYzuHM67bNaiDcFrUTg_57MJstwC';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';
let dynamicGroqKey = GROQ_API_KEY;

const useOpenRouterOverride = !process.env.AI_API_URL || process.env.AI_API_URL.includes('azure.com') || process.env.AI_API_URL.includes('groq.com');
const AI_API_URL = useOpenRouterOverride ? 'https://openrouter.ai/api/v1/chat/completions' : process.env.AI_API_URL;

// Строго фильтруем только валидные ключи OpenRouter (sk-or-v1-...), чтобы старый ключ Groq (gsk_...)
// или устаревший env-ключ в Amvera не ломали ответы: актуальные ключи подтягиваются также из Supabase settings.context.ai_provider_keys!
const deadAIKeys = new Set();
let ALL_AI_KEYS = Array.from(new Set([
  process.env.OPENROUTER_API_KEY,
  process.env.AI_API_KEY,
  ...(process.env.OPENROUTER_BACKUP_KEYS || '').split(',').map(s => s.trim())
].filter(k => k && typeof k === 'string' && k.trim().startsWith('sk-or-v1-'))));

let currentKeyIndex = 0;
let _aiKeysSyncedOnce = false;
let _aiKeysSyncPromise = null;

function getActiveAIKey() {
  const valid = ALL_AI_KEYS.filter(k => k && !deadAIKeys.has(k));
  if (valid.length === 0) return '';
  return valid[currentKeyIndex % valid.length];
}

function getActiveGroqKey() {
  const k = (dynamicGroqKey || GROQ_API_KEY || '').trim();
  return k.startsWith('gsk_') ? k : '';
}

function hasAnyAIProvider() {
  return Boolean(getActiveAIKey() || getActiveGroqKey());
}

const AI_API_KEY = ALL_AI_KEYS[0] || '';

function rotateAIKey() {
  const valid = ALL_AI_KEYS.filter(k => k && !deadAIKeys.has(k));
  if (valid.length > 1) {
    currentKeyIndex = (currentKeyIndex + 1) % valid.length;
    console.warn(`[AI Key Rotation] Switched bot to AI key #${currentKeyIndex + 1} (${valid[currentKeyIndex].slice(0, 14)}...)`);
    return valid[currentKeyIndex];
  }
  return valid[0] || null;
}

function stripReasoningTags(text) {
  if (!text) return '';
  return String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function sanitizeAIErrorForUser(err) {
  const msg = String(err?.message || err || '');
  if (msg.startsWith('🛑 Лимит запросов') || msg.startsWith('⚠️')) return msg;
  console.error('[Sanitized AI Error]:', msg.slice(0, 500));
  return '⚠️ ИИ-сервис сейчас временно перегружен. Попробуй повторить запрос через 20–30 секунд!';
}
const deadBotModels = ['gpt-4o', 'baidu/ernie-5.5-flash-preview:free', 'google/gemma-3-27b-it:free', 'cohere/north-mini-code:free', 'dots-studio/dots-3-note-preview:free', 'recursive/flint-v1.0:free', 'qwen/qwen3-235b-a22b:free'];
const AI_MODEL = (useOpenRouterOverride || deadBotModels.includes(process.env.AI_MODEL))
  ? 'nvidia/nemotron-3.5-super-vl:free'
  : process.env.AI_MODEL;
const FALLBACK_MODELS = [
  'nvidia/nemotron-3.5-super-vl:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'google/gemma-4-31b-it:free',
  'openrouter/free'
];
const VISION_FALLBACK_MODELS = [
  'nvidia/nemotron-3.5-super-vl:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'google/gemma-4-26b-a4b-it:free',
  'google/gemma-4-31b-it:free',
  'openrouter/free'
];
const recentUrls = new Map();
const isOpenRouter = AI_API_URL.includes('openrouter');

if (!BOT_TOKEN) { console.error('❌ TELEGRAM_BOT_TOKEN не задан в .env'); process.exit(1); }
if (!SUPABASE_URL || !SUPABASE_KEY) { console.error('❌ SUPABASE_URL / SUPABASE_KEY не заданы'); process.exit(1); }
if (!AI_API_KEY) { console.warn('⚠️ AI_API_KEY не задан. Бот не сможет отвечать!'); }

// ---- Init ----
const db = createClient(SUPABASE_URL, SUPABASE_KEY);
// Read the complete lesson history in stable pages. Supabase/PostgREST commonly
// limits one response, so a single .limit(1000) silently forgot older lessons.
async function fetchAllStudentLessons(studentId) {
  const pageSize = 500;
  const lessons = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await db
      .from('lessons')
      .select('id, date, topic, status, paid, homework')
      .eq('student_id', studentId)
      .order('date', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const page = data || [];
    lessons.push(...page);
    if (page.length < pageSize) break;
  }
  return lessons;
}

async function syncAIKeysFromSupabase(force = false) {
  if (_aiKeysSyncedOnce && !force) return;
  if (_aiKeysSyncPromise && !force) return _aiKeysSyncPromise;
  _aiKeysSyncPromise = (async () => {
    try {
      const { data: sRow } = await db.from('settings').select('context').limit(1).maybeSingle();
      const pKeys = sRow?.context?.ai_provider_keys || {};
      const dbOrKey = typeof pKeys.openrouter_key === 'string' ? pKeys.openrouter_key.trim() : '';
      const dbGroqKey = typeof pKeys.groq_key === 'string' ? pKeys.groq_key.trim() : '';
      if (dbOrKey && dbOrKey.startsWith('sk-or-v1-') && !deadAIKeys.has(dbOrKey)) {
        // Ключ из Supabase ставим ПЕРВЫМ, чтобы он перекрывал устаревший env-ключ в панели Amvera
        ALL_AI_KEYS = Array.from(new Set([dbOrKey, ...ALL_AI_KEYS.filter(k => !deadAIKeys.has(k))]));
        currentKeyIndex = 0;
      }
      if (dbGroqKey && dbGroqKey.startsWith('gsk_')) {
        dynamicGroqKey = dbGroqKey;
      }
      _aiKeysSyncedOnce = true;
    } catch (e) {
      console.warn('[AI Key Sync] Не удалось прочитать ключи из Supabase:', e.message);
    } finally {
      _aiKeysSyncPromise = null;
    }
  })();
  return _aiKeysSyncPromise;
}

async function ensureAIKeysLoaded() {
  if (!_aiKeysSyncedOnce) {
    await syncAIKeysFromSupabase(false);
  }
}

async function quarantineAIKey(badKey, reason = '') {
  if (badKey) {
    deadAIKeys.add(badKey);
    console.warn(`🚫 [AI Key Quarantine] Ключ ${badKey.slice(0, 13)}... отключён (${reason}).`);
  }
  currentKeyIndex = 0;
  await syncAIKeysFromSupabase(true);
  return getActiveAIKey();
}

async function verifyAIProvidersOnStartup() {
  try {
    await syncAIKeysFromSupabase(true);
    const candidates = [...ALL_AI_KEYS];
    for (const key of candidates) {
      if (!key || deadAIKeys.has(key)) continue;
      try {
        const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'openrouter/free', messages: [{ role: 'user', content: 'OK' }], max_tokens: 5 }),
          signal: AbortSignal.timeout(10000)
        });
        if (r.status === 401 || r.status === 403) {
          deadAIKeys.add(key);
          console.warn(`🚫 [Startup AI Check] Устаревший ключ OpenRouter ${key.slice(0, 13)}... отфильтрован (HTTP ${r.status}).`);
        } else {
          console.log(`✅ [Startup AI Check] OpenRouter ключ активен (${key.slice(0, 13)}...${key.slice(-5)}, HTTP ${r.status}).`);
          break;
        }
      } catch (_) {}
    }
    const gKey = getActiveGroqKey();
    if (gKey) {
      console.log(`✅ [Startup AI Check] Резервный провайдер Groq готов (${GROQ_MODEL}).`);
    }
  } catch (e) {
    console.warn('[Startup AI Check] Ошибка проверки провайдеров:', e.message);
  }
}
setTimeout(() => { verifyAIProvidersOnStartup(); }, 1800);

// Migration for task/event/note areas
async function migrateNullAreas() {
  try {
    const { error: err1 } = await db.from('tasks').update({ area: 'Работа' }).is('area', null);
    const { error: err2 } = await db.from('events').update({ area: 'Работа' }).is('area', null);
    const { error: err3 } = await db.from('notes').update({ area: 'Работа' }).is('area', null);
    if (err1 || err2 || err3) {
      console.error('Migration warnings:', { err1, err2, err3 });
    } else {
      console.log('✅ Успешно перенесены пустые сферы (area: null) в "Работа".');
    }
  } catch (e) {
    console.error('Ошибка миграции пустых сфер:', e);
  }
}
migrateNullAreas();
const bot = new TelegramBot(BOT_TOKEN, { 
  polling: true, 
  baseApiUrl: 'https://weathered-fire-3323.brackleymarcks.workers.dev' 
});

// Load context files
let SYSTEM_PROMPT = '';
let USER_CONTEXT = '';
try {
  SYSTEM_PROMPT = fs.readFileSync(path.join(__dirname, '..', 'SYSTEM_PROMPT.md'), 'utf-8');
  USER_CONTEXT = fs.readFileSync(path.join(__dirname, '..', 'CONTEXT.md'), 'utf-8');
  console.log('✅ SYSTEM_PROMPT.md и CONTEXT.md загружены');
} catch(e) {
  console.warn('⚠️ Не удалось загрузить файлы контекста:', e.message);
}

const ADMIN_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || '521675050');

// [FIX] Админские команды (/finance, /lessons, /tasks и др.) раньше были доступны ЛЮБОМУ,
// кто нашёл бота: ученик мог увидеть всех учеников, долги и финансы. Обёртка onText
// тихо игнорирует чужие вызовы для команд из списка ниже.
const ADMIN_ONLY_CMDS = ['/finance', '/budget', '/lessons', '/tasks', '/today', '/briefing', '/roast', '/health', '/level', '/habits', '/plan', '/preview'];
const _origOnText = bot.onText.bind(bot);
bot.onText = (regexp, callback) => {
  let needsAdmin = false;
  try {
    needsAdmin = ADMIN_ONLY_CMDS.some(cmd => regexp.test(cmd));
  } catch (_) {}
  if (!needsAdmin) return _origOnText(regexp, callback);
  return _origOnText(regexp, function adminGuarded(msg, match) {
    if (String(msg.chat.id) !== ADMIN_CHAT_ID) return;
    return callback(msg, match);
  });
};
const activePolls = new Map();
let BOT_USERNAME = '';
bot.getMe().then(async (me) => {
  BOT_USERNAME = me?.username || '';
  console.log(`🤖 Bot username: @${BOT_USERNAME}`);
  try {
    const user = await getUser();
    const { data: sRow } = await db.from('settings').select('*').eq('user_id', user.id).limit(1).maybeSingle();
    if (sRow) {
      const ctx = { ...(sRow.context || {}), bot_username: BOT_USERNAME };
      await db.from('settings').update({ context: ctx }).eq('id', sRow.id);
    }
  } catch (e) {}
}).catch(() => {});
console.log('🤖 Бот запущен! Ожидаю сообщения...');

// ============================================
// DATABASE HELPERS
// ============================================

let cachedUser = null;
let _userCreationPromise = null;
async function getUser() {
  if (cachedUser) return cachedUser;
  try {
    // [FIX] maybeSingle вместо single: на пустой таблице users (холодная БД) single бросает PGRST116
    // и валил ВСЕ хендлеры и кроны. Если строки нет — один раз создаём дефолтного пользователя.
    const { data, error } = await db.from('users').select('*').limit(1).maybeSingle();
    if (error) {
      console.error('getUser error:', error);
      if (cachedUser) return cachedUser;
      throw error;
    }
    if (data) {
      cachedUser = data;
      return data;
    }
    if (!_userCreationPromise) {
      _userCreationPromise = (async () => {
        const { data: created, error: cErr } = await db.from('users').insert({ name: 'Пользователь' }).select().maybeSingle();
        if (cErr) throw cErr;
        cachedUser = created;
        return created;
      })().finally(() => { _userCreationPromise = null; });
    }
    return await _userCreationPromise;
  } catch (err) {
    if (cachedUser) return cachedUser;
    throw err;
  }
}

async function getTasks(filters = {}) {
  const user = await getUser();
  if (!user) return [];
  let q = db.from('tasks').select('*').eq('user_id', user.id).neq('status', 'Готово').neq('status', 'Отменена').order('created_at', { ascending: false });
  if (filters.status) q = q.eq('status', filters.status);
  if (filters.direction) q = q.eq('direction', filters.direction);
  if (filters.priority) q = q.eq('priority', filters.priority);
  const { data, error } = await q;
  if (error) { console.error('getTasks error:', error); throw error; }
  return data || [];
}

function getMinskDateString(daysOffset = 0) {
  // 100% пуленепробиваемый метод для серверов (без toLocaleString, который может баговать в Linux)
  const d = new Date();
  d.setTime(d.getTime() + (3 * 60 * 60 * 1000)); // +3 часа (Минск)
  d.setDate(d.getDate() + daysOffset);
  return d.toISOString().split('T')[0];
}

async function getTasksDueToday() {
  const user = await getUser();
  if (!user) return [];
  const today = getMinskDateString(0);
  const { data, error } = await db.from('tasks').select('*')
    .eq('user_id', user.id)
    .eq('deadline', today)
    .neq('status', 'Готово').neq('status', 'Отменена');
  if (error) { console.error('getTasksDueToday error:', error); throw error; }
  return data || [];
}

async function getTasksCompletedToday() {
  const user = await getUser();
  if (!user) return [];
  const today = getMinskDateString(0);
  // Нам нужны задачи, которые были ОБНОВЛЕНЫ сегодня и их статус "Готово"
  // Мы проверяем updated_at: он должен быть >= начала сегодняшнего дня
  const startOfToday = new Date();
  startOfToday.setTime(startOfToday.getTime() + (3 * 60 * 60 * 1000));
  startOfToday.setUTCHours(0,0,0,0);
  // Переводим обратно в UTC для базы данных
  const startOfTodayUTC = new Date(startOfToday.getTime() - (3 * 60 * 60 * 1000)).toISOString();
  
  const { data, error } = await db.from('tasks').select('*')
    .eq('user_id', user.id)
    .eq('status', 'Готово')
    .gte('updated_at', startOfTodayUTC);
  if (error) { console.error('getTasksCompletedToday error:', error); throw error; }
  return data || [];
}

async function getOverdueTasks() {
  const user = await getUser();
  if (!user) return [];
  const today = getMinskDateString(0);
  const { data, error } = await db.from('tasks').select('*')
    .eq('user_id', user.id)
    .lt('deadline', today)
    .neq('status', 'Готово').neq('status', 'Отменена');
  if (error) { console.error('getOverdueTasks error:', error); throw error; }
  return data || [];
}

async function getUpcomingDeadlines(days = 3) {
  const user = await getUser();
  if (!user) return [];
  const today = getMinskDateString(0);
  const future = getMinskDateString(days);
  const { data, error } = await db.from('tasks').select('*')
    .eq('user_id', user.id)
    .gt('deadline', today)
    .lte('deadline', future)
    .neq('status', 'Готово').neq('status', 'Отменена');
  if (error) { console.error('getUpcomingDeadlines error:', error); throw error; }
  return data || [];
}

async function getTodayEvents() {
  const minskDateStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });
  const start = new Date(minskDateStr + 'T00:00:00.000+03:00').toISOString();
  const end = new Date(minskDateStr + 'T23:59:59.999+03:00').toISOString();
  const { data: events } = await db.from('events').select('*')
    .gte('start_at', start).lte('start_at', end).order('start_at');
  
  // Also include lessons scheduled / conducted today (without downloading MB base64 homework blobs)!
  const { data: lessons } = await db.from('lessons').select('id, date, topic, status, students(name)')
    .gte('date', start).lte('date', end).order('date');

  const lessonEvents = (lessons || []).map(l => ({
    id: 'lesson_' + l.id,
    title: `🇬🇧 Урок: ${l.students?.name || 'Ученик'} (${l.topic || 'Английский'}) [${l.status}]`,
    start_at: l.date,
    end_at: new Date(new Date(l.date).getTime() + 60 * 60 * 1000).toISOString(),
    is_lesson: true
  }));

  const all = [...(events || []), ...lessonEvents];
  all.sort((a, b) => new Date(a.start_at) - new Date(b.start_at));
  return all;
}

async function getUpcomingEvents(days = 7) {
  const minskDateStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });
  const start = new Date(minskDateStr + 'T00:00:00.000+03:00');
  const end = new Date(start.getTime() + days * 24 * 60 * 60 * 1000);
  const { data: events } = await db.from('events').select('*')
    .gte('start_at', start.toISOString()).lte('start_at', end.toISOString()).order('start_at');
  const { data: lessons } = await db.from('lessons').select('id, date, topic, status, students(name)')
    .gte('date', start.toISOString()).lte('date', end.toISOString()).neq('status', 'Отменен').order('date');
  const lessonEvents = (lessons || []).map(l => ({
    id: 'lesson_' + l.id,
    title: `🇬🇧 Урок: ${l.students?.name || 'Ученик'} (${l.topic || 'Английский'}) [${l.status}]`,
    start_at: l.date,
    is_lesson: true
  }));
  const all = [...(events || []), ...lessonEvents];
  all.sort((a, b) => new Date(a.start_at) - new Date(b.start_at));
  return all;
}

async function getTutoringOperationalSnapshot() {
  try {
    const now = new Date();
    const weekAhead = new Date(now.getTime() + 7 * 86400000);
    // 1. Быстрый запрос метаданных БЕЗ мегабайтных base64 карточек из homework
    const [{ data: sts }, { data: allLsMeta }] = await Promise.all([
      db.from('students').select('id, name, grade, price, active, schedule').order('name'),
      db.from('lessons').select('id, student_id, date, status, topic, paid').order('date', { ascending: false }).limit(200)
    ]);
    const stMap = new Map((sts || []).map(s => [s.id, s]));

    // Собираем ID только тех уроков, для которых нужны теги из homework (последний проведённый на ученика + неоплаченные + ближайшие 7 дней)
    const latestConductedBySt = new Map();
    const idsNeedingHw = new Set();
    for (const l of (allLsMeta || [])) {
      if (l.status === 'Проведен' && !latestConductedBySt.has(l.student_id)) {
        latestConductedBySt.set(l.student_id, l);
        idsNeedingHw.add(l.id);
      }
      if (l.status === 'Проведен' && !l.paid) {
        idsNeedingHw.add(l.id);
      }
      if (l.status === 'Запланирован' && new Date(l.date) >= new Date(now.getTime() - 3600000) && new Date(l.date) <= weekAhead) {
        idsNeedingHw.add(l.id);
      }
    }

    const hwById = new Map();
    if (idsNeedingHw.size > 0) {
      const { data: hwRows } = await db.from('lessons').select('id, homework').in('id', Array.from(idsNeedingHw));
      for (const r of (hwRows || [])) {
        // Сразу отрезаем тяжёлый base64, оставляя только управляющие теги!
        hwById.set(r.id, String(r.homework || '').replace(/data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]+/gi, ''));
      }
    }

    // 1. Запланированные уроки на 7 дней без готовой темы или материалов
    const unreadyLessons = (allLsMeta || [])
      .filter(l => l.status === 'Запланирован' && new Date(l.date) >= new Date(now.getTime() - 3600000) && new Date(l.date) <= weekAhead)
      .filter(l => {
        const hw = hwById.get(l.id) || '';
        const hasTopic = !!(l.topic && l.topic.trim());
        const hasMat = /\[(ПРЕЗЕНТАЦИЯ|ПРЕЗЕНТАЦИЯ_ТЕКСТ|ПРЕЗЕНТАЦИЯ_ФАЙЛ|СЦЕНАРИЙ_УРОКА|МАТЕРИАЛЫ)\]/i.test(hw);
        return !hasTopic || !hasMat;
      })
      .map(l => ({
        student: stMap.get(l.student_id)?.name || 'Ученик',
        when: new Date(l.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
      }));

    // 2. Сданные ДЗ (автоматически проверенные ботом)
    const awaitingCheck = [];
    for (const [sid, l] of latestConductedBySt.entries()) {
      const hw = hwById.get(l.id) || '';
      const submitted = hw.includes('[ФОТО_ДЗ_СДАНО') || hw.includes('[ДЗ_СДАНО');
      const checked = hw.includes('[ДЗ_ПРОВЕРЕНО]');
      if (submitted && !checked) {
        awaitingCheck.push({
          student: stMap.get(sid)?.name || 'Ученик',
          topic: (l.topic || 'Урок').replace(/_+/g, ' ').trim()
        });
      }
    }

    // 3. Неоплаченные проведённые уроки + живая сводка по каждому ученику для ИИ Игоря
    let unpaidCount = 0;
    let totalDebtByn = 0;
    const debtByStudent = new Map();
    const lessonsCountByStudent = new Map();
    for (const l of (allLsMeta || [])) {
      if (l.status === 'Проведен') {
        lessonsCountByStudent.set(l.student_id, (lessonsCountByStudent.get(l.student_id) || 0) + 1);
        if (!l.paid) {
          unpaidCount++;
          const hw = hwById.get(l.id) || '';
          const m = hw.match(/\[ЦЕНА_УРОКА:(\d+(?:\.\d+)?)\]/);
          const price = m ? Number(m[1]) : (Number(stMap.get(l.student_id)?.price) || 0);
          totalDebtByn += price;
          const prevD = debtByStudent.get(l.student_id) || { count: 0, amount: 0 };
          debtByStudent.set(l.student_id, { count: prevD.count + 1, amount: prevD.amount + price });
        }
      }
    }

    const studentLines = [];
    for (const st of (sts || [])) {
      if (st.active === false) continue;
      const doss = parseStudentDossierBot(st);
      const lastLs = latestConductedBySt.get(st.id);
      const hw = lastLs ? (hwById.get(lastLs.id) || '') : '';
      const pctM = hw.match(/\[ПРОГРЕСС_ДЗ:(\d+)%\]/);
      const isChecked = hw.includes('[ДЗ_ПРОВЕРЕНО]');
      const hasPhoto = hw.includes('[ФОТО_ДЗ_СДАНО]');
      const pct = isChecked ? 100 : (pctM ? Number(pctM[1]) : (hasPhoto ? 100 : 0));
      const isGroup = st.name.toLowerCase().includes('арина') && st.name.toLowerCase().includes('матвей');
      let hwDesc = `${pct}%${isChecked ? ' (проверено ✅)' : (hasPhoto ? ' (фото сдано 📸)' : '')}`;
      if (isGroup) {
        const aPct = hw.match(/\[ПРОГРЕСС_АРИНА:(\d+)%\]/)?.[1] || (hw.includes('[ФОТО_ДЗ_СДАНО_АРИНА]') ? '100' : '0');
        const mPct = hw.match(/\[ПРОГРЕСС_МАТВЕЙ:(\d+)%\]/)?.[1] || (hw.includes('[ФОТО_ДЗ_СДАНО_МАТВЕЙ]') ? '100' : '0');
        hwDesc = `${pct}% (Арина: ${aPct}%${hw.includes('[ФОТО_ДЗ_СДАНО_АРИНА]') ? '📸' : ''}, Матвей: ${mPct}%${hw.includes('[ФОТО_ДЗ_СДАНО_МАТВЕЙ]') ? '📸' : ''})`;
      }
      const debt = debtByStudent.get(st.id) || { count: 0, amount: 0 };
      const freshErr = formatFreshErrorsForParentBot(doss.errors);
      const lastDateStr = lastLs ? new Date(lastLs.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' }) : '—';
      studentLines.push(
        `- ${st.name} (${st.grade || 'ученик'}, ставка ${st.price} BYN, всего проведено ${lessonsCountByStudent.get(st.id) || 0} ур.): ` +
        `Последний урок ${lastDateStr} «${lastLs?.topic || '—'}» | Текущее ДЗ в ТГ: ${hwDesc} | Стрик: 🔥${doss.streak || 0} (Щиты: ${doss.shields ?? 1}/3) | ` +
        `Оплата: ${debt.count > 0 ? `долг ${debt.count} ур. (${debt.amount} BYN)` : 'всё оплачено'} | ` +
        `Актуальные ошибки: ${freshErr || 'нет активных ошибок'}`
      );
    }

    return {
      unreadyLessons,
      awaitingCheck,
      unpaidCount,
      totalDebtByn,
      studentsSummary: studentLines.join('\n')
    };
  } catch (e) {
    return { unreadyLessons: [], awaitingCheck: [], unpaidCount: 0, totalDebtByn: 0, studentsSummary: '' };
  }
}

async function generateSmartPlanAdvice() {
  const [todayTasks, overdue, upcoming, todayEvents, weekEvents, tutSnap] = await Promise.all([
    getTasksDueToday(),
    getOverdueTasks(),
    getUpcomingDeadlines(7),
    getTodayEvents(),
    getUpcomingEvents(7),
    getTutoringOperationalSnapshot()
  ]);

  const fmtT = t => `${t.priority || 'Средний'} | ${t.title}${t.deadline ? ' (до ' + t.deadline + ')' : ''}`;
  const fmtE = e => `${new Date(e.start_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} — ${e.title}`;
  const ctx = `
СЕГОДНЯШНЯЯ ОБСТАНОВКА (Минск):
- Встречи и уроки СЕГОДНЯ: ${todayEvents.length ? todayEvents.map(fmtE).join('; ') : 'нет'}
- Встречи и уроки НА НЕДЕЛЕ (7 дней): ${weekEvents.length ? weekEvents.map(fmtE).join('; ') : 'нет'}
- Задачи на сегодня: ${todayTasks.length ? todayTasks.map(fmtT).join('; ') : 'нет'}
- Просроченные хвосты: ${overdue.length ? overdue.map(fmtT).join('; ') : 'нет'}
- Задачи на неделю: ${upcoming.length ? upcoming.map(fmtT).join('; ') : 'нет'}
- Репетиторство (операционка):
  * Уроки без готовой темы/презентации: ${tutSnap.unreadyLessons.length ? tutSnap.unreadyLessons.map(u => `${u.student} (${u.when})`).join(', ') : 'все готовы'}
  * ДЗ сданы и уже автопроверены ботом: ${tutSnap.awaitingCheck.length ? tutSnap.awaitingCheck.map(a => `${a.student} (${a.topic})`).join(', ') : 'нет'}
  * Долги по оплате: ${tutSnap.unpaidCount} ур. на ${tutSnap.totalDebtByn} BYN
${tutSnap.studentsSummary ? `\nСВОДКА ПО УЧЕНИКАМ:\n${tutSnap.studentsSummary}` : ''}

Дай Игорю чёткий, живой, конкретный план-подсказку:
1) 🎯 Главный фокус на ближайшие 2 часа (от чего отталкиваться прямо сейчас с учётом времени до встреч/уроков);
2) 🔴 Что важно сделать сегодня в первую очередь vs ⚪ что второстепенное можно перенести;
3) 🎓 Что сделать по английскому (какие уроки подготовить заранее, кому напомнить о несданном ДЗ или об оплате — ручная проверка фото ДЗ от Игоря НЕ требуется, бот проверяет их сам).
Коротко, по делу, без звёздочек **!`;

  try {
    return await askAI('Дай точный план и совет, от чего отталкиваться и что делать сейчас по встречам, задачам и английскому', ctx, null, true, true);
  } catch (e) {
    const lines = ['💡 *Быстрый план действий:*'];
    if (todayEvents.length) lines.push(`📅 Сегодня встречи/уроки: ${todayEvents.map(fmtE).join(', ')}`);
    if (todayTasks.length) lines.push(`🎯 Задачи сегодня (${todayTasks.length}): ${todayTasks.slice(0, 3).map(t => t.title).join(', ')}`);
    if (tutSnap.unreadyLessons.length) lines.push(`🎓 Подготовь тему/презентацию к: ${tutSnap.unreadyLessons.map(u => `${u.student} (${u.when})`).join(', ')}`);
    if (tutSnap.awaitingCheck.length) lines.push(`✅ Сдали ДЗ (автопроверено ботом): ${tutSnap.awaitingCheck.map(a => a.student).join(', ')}`);
    if (tutSnap.unpaidCount > 0) lines.push(`💳 Неоплаченных уроков: ${tutSnap.unpaidCount} (${tutSnap.totalDebtByn} BYN)`);
    return lines.join('\n');
  }
}

async function getHabits() {
  const { data } = await db.from('habits').select('*');
  return data || [];
}

async function getHabitLogsToday() {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });
  const { data } = await db.from('habit_logs').select('*, habits(name)')
    .eq('date', today);
  return data || [];
}

async function getWeekStats() {
  const user = await getUser();
  if (!user) return { completed: 0, created: 0 };
  const today = new Date();
  const weekAgo = new Date();
  weekAgo.setDate(today.getDate() - 7);
  const { data: completed } = await db.from('tasks').select('id')
    .eq('user_id', user.id)
    .eq('status', 'Готово')
    .gte('updated_at', weekAgo.toISOString());
  const { data: created } = await db.from('tasks').select('id')
    .eq('user_id', user.id)
    .gte('created_at', weekAgo.toISOString());
  return {
    completed: completed?.length || 0,
    created: created?.length || 0
  };
}

async function getGamificationStats() {
  const user = await getUser();
  if (!user) return { tasksDone: 0, habitsDone: 0, totalXp: 0 };
  const { count: tasksDone } = await db.from('tasks').select('*', { count: 'exact', head: true }).eq('user_id', user.id).eq('status', 'Готово');
  const { count: habitsDone } = await db.from('habit_logs').select('*, habits!inner(user_id)', { count: 'exact', head: true }).eq('habits.user_id', user.id).eq('status', 'done');
  const xp = (tasksDone || 0) * 10 + (habitsDone || 0) * 15;
  return { tasksDone: tasksDone || 0, habitsDone: habitsDone || 0, totalXp: xp };
}

async function removeDuplicateTasks() {
  const user = await getUser();
  if (!user) return 0;

  const { data: tasks, error } = await db.from('tasks')
    .select('*')
    .eq('user_id', user.id)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('Error fetching tasks for deduplication:', error);
    throw error;
  }

  const seen = new Set();
  const toDelete = [];

  for (const t of tasks) {
    if (t.status === 'Готово' || t.status === 'Отменена') continue;

    const sig = `${t.title.trim().toLowerCase()}_${t.deadline || 'no-deadline'}_${t.area || 'Работа'}`;
    if (seen.has(sig)) {
      toDelete.push(t.id);
    } else {
      seen.add(sig);
    }
  }

  if (toDelete.length > 0) {
    console.log(`[Deduplication] Deleting ${toDelete.length} duplicate tasks...`);
    const { error: delError } = await db.from('tasks')
      .delete()
      .in('id', toDelete);
    
    if (delError) {
      console.error('Error deleting duplicate tasks:', delError);
      throw delError;
    }
    return toDelete.length;
  }

  return 0;
}

// [FIX] LLM присылает High/Medium/Low или Done — а в БД CHECK-констрейнты на русские значения
function normalizeTaskPriority(p) {
  const s = String(p || '').trim().toLowerCase();
  if (['высокий', 'high', 'высокая', 'критичный', 'critical', 'urgent'].includes(s)) return 'Высокий';
  if (['низкий', 'low', 'низкая'].includes(s)) return 'Низкий';
  return 'Средний';
}
function normalizeTaskStatus(s) {
  const v = String(s || '').trim().toLowerCase();
  if (['идея', 'idea'].includes(v)) return 'Идея';
  if (['ждёт меня', 'ждет меня', 'todo', 'to do', 'wait for me'].includes(v)) return 'Ждёт меня';
  if (['в работе', 'in progress', 'doing'].includes(v)) return 'В работе';
  if (['ждёт других', 'ждет других', 'waiting'].includes(v)) return 'Ждёт других';
  if (['делегирована', 'delegated'].includes(v)) return 'Делегирована';
  if (['готово', 'done', 'выполнено', 'completed'].includes(v)) return 'Готово';
  if (['отменена', 'отменено', 'cancelled', 'canceled'].includes(v)) return 'Отменена';
  return null; // неизвестное — оставить дефолт
}

async function createTask(title, opts = {}) {
  const user = await getUser();
  const normalizedStatus = normalizeTaskStatus(opts.status) || 'Ждёт меня';
  const { data, error } = await db.from('tasks').insert({
    user_id: user?.id,
    title,
    direction: opts.direction || 'Личное',
    status: normalizedStatus,
    priority: normalizeTaskPriority(opts.priority),
    deadline: opts.deadline || null,
    next_step: opts.next_step || '',
    area: opts.area || 'Работа'
  }).select().single();
  if (error) throw error;
  return data;
}

async function createNote(title, content, tags = [], area = 'Работа') {
  try {
    const u = await getUser();
    await db.from('knowledge_base').insert({
      user_id: u?.id,
      title,
      content,
      type: 'Дневник',
      tags: Array.isArray(tags) ? tags : [],
      source_url: ''
    });
  } catch (e) {}
  const user = await getUser();
  const { data, error } = await db.from('notes').insert({
    user_id: user?.id,
    title,
    content,
    tags,
    area
  }).select().single();
  if (error) throw error;
  return data;
}

async function createTransaction(amount, type, category, comment = '', accountName = '') {
  const user = await getUser();
  
  let descriptionObj = { text: comment };
  let searchName = accountName || 'карта'; // По умолчанию всё пишем на карту
  
  const settings = await getSettings(); // This now returns parsed SYSTEM_CONFIG_FINANCES
  if (settings && settings.accounts) {
    const acc = settings.accounts.find(a => a.name.toLowerCase().includes(searchName.toLowerCase()));
    if (acc) {
      descriptionObj.account = acc.id;
    } else if (settings.accounts.length > 0) {
      descriptionObj.account = settings.accounts.find(a => a.name.toLowerCase().includes('карта'))?.id || settings.accounts[0].id;
    }
  }

  const { data, error } = await db.from('finances').insert({
    user_id: user?.id,
    amount: parseFloat(amount),
    type,
    category,
    description: JSON.stringify(descriptionObj),
    // [FIX] колонка date имеет тип date: UTC-момент усекался по UTC и операция в 00:00–03:00 Минска попадала на предыдущий день
    date: getMinskDateString(0)
  }).select().single();
  if (error) throw error;
  return data;
}

const lessonPaymentLocks = new Map();
function withLessonPaymentLock(lessonId, fn) {
  const key = String(lessonId);
  const previous = lessonPaymentLocks.get(key) || Promise.resolve();
  const run = previous.then(fn);
  const settled = run.then(() => undefined, () => undefined);
  lessonPaymentLocks.set(key, settled);
  settled.finally(() => {
    if (lessonPaymentLocks.get(key) === settled) lessonPaymentLocks.delete(key);
  });
  return run;
}

async function markLessonPaidAndRecordIncomeBot(lessonId, { status = null } = {}) {
  return withLessonPaymentLock(lessonId, async () => {
    const { data: lesson, error: readError } = await db.from('lessons')
      .select('*, students(*)')
      .eq('id', lessonId)
      .single();
    if (readError || !lesson) throw new Error('Урок не найден: ' + (readError?.message || 'пустой ответ базы'));

    const statusPatch = status ? { status } : {};
    if (lesson.paid === true) {
      if (status) {
        const { error: statusError } = await db.from('lessons').update(statusPatch).eq('id', lessonId);
        if (statusError) throw new Error('Не удалось сохранить статус уже оплаченного урока: ' + statusError.message);
      }
      return { lesson, alreadyPaid: true, price: getEffectiveLessonPriceBot(lesson, lesson.students) };
    }

    const { data: claimed, error: claimError } = await db.from('lessons')
      .update({ ...statusPatch, paid: true })
      .eq('id', lessonId)
      .or('paid.eq.false,paid.is.null')
      .select('id')
      .maybeSingle();
    if (claimError) throw new Error('Не удалось отметить урок оплаченным: ' + claimError.message);
    if (!claimed) throw new Error('Оплата урока изменилась параллельно. Обновите список и повторите действие.');

    const price = getEffectiveLessonPriceBot(lesson, lesson.students);
    let incomeAlreadyRecorded = false;
    try {
      if (price > 0) {
        const incomeMarker = `[LESSON_ID:${lessonId}]`;
        const { data: existingIncome, error: incomeLookupError } = await db.from('finances')
          .select('id')
          .ilike('description', `%${incomeMarker}%`)
          .limit(1);
        if (incomeLookupError) throw new Error('Не удалось проверить повтор дохода: ' + incomeLookupError.message);
        incomeAlreadyRecorded = Array.isArray(existingIncome) && existingIncome.length > 0;
        if (!incomeAlreadyRecorded) {
          await createTransaction(price, 'income', 'Уроки (Английский)', `Оплата урока: ${lesson.students?.name || 'Ученик'} ${incomeMarker}`, 'Карта');
        }
      }
    } catch (financeError) {
      const { error: rollbackError } = await db.from('lessons').update({ paid: false }).eq('id', lessonId).eq('paid', true);
      if (rollbackError) {
        throw new Error(`Доход не записан (${financeError.message}), а откат отметки оплаты тоже не удался (${rollbackError.message}). Нужна ручная проверка урока ${lessonId}.`);
      }
      throw new Error('Доход не записан, отметка оплаты отменена: ' + financeError.message);
    }
    return { lesson: { ...lesson, ...statusPatch, paid: true }, alreadyPaid: false, incomeAlreadyRecorded, price };
  });
}

async function searchKnowledgeBase(query) {
  const user = await getUser();
  const { data } = await db.from('knowledge_base')
    .select('title, type, content')
    .eq('user_id', user.id)
    .or(`title.ilike.%${query}%,content.ilike.%${query}%`)
    .order('created_at', { ascending: false })
    .limit(3);
  return data || [];
}

async function getMonthlyFinances() {
  const user = await getUser();
  const date = new Date();
  const startOfMonth = new Date(date.getFullYear(), date.getMonth(), 1).toISOString();
  
  const { data } = await db.from('finances')
    .select('amount, type, category')
    .eq('user_id', user.id)
    .gte('date', startOfMonth);
    
  if (!data) return { income: 0, expense: 0, categories: {} };

  let income = 0;
  let expense = 0;
  const categories = {};

  data.forEach(t => {
    const amt = Number(t.amount);
    if (t.type === 'income') income += amt;
    if (t.type === 'expense') {
      expense += amt;
      categories[t.category] = (categories[t.category] || 0) + amt;
    }
  });

  return { income, expense, categories };
}

async function getSettings() {
  const user = await getUser();
  const { data: settingsRow } = await db.from('settings').select('*').eq('user_id', user.id).limit(1).single(); const { data } = await db.from('notes').select('content').eq('user_id', user.id).eq('title', 'SYSTEM_CONFIG_FINANCES').limit(1).single(); let finConfig = {}; if (data && data.content) { try { finConfig = JSON.parse(data.content); } catch(e) {} } return { ...(settingsRow || {}), ...finConfig };
  if (data && data.content) {
    try { return JSON.parse(data.content); } catch(e) { return {}; }
  }
  return {};
}

async function getHabits() {
  const user = await getUser();
  const { data } = await db.from('habits').select('*').eq('user_id', user.id).order('created_at', { ascending: true });
  return data || [];
}

async function getHabitLogs(startDate, endDate) { const user = await getUser(); const { data } = await db.from('habit_logs').select('*, habits!inner(user_id)').eq('habits.user_id', user.id).gte('date', startDate).lte('date', endDate); return data || []; } async function _unusedHabitLogs(startDate, endDate) {
  const user = await getUser();
  const { data } = await db.from('habit_logs')
    .select('*')
    .eq('user_id', user.id)
    .gte('date', startDate)
    .lte('date', endDate);
  return data || [];
}

async function logHabit(habitId, dateStr, status = 'done') {
  const user = await getUser();
  const { data: existing } = await db.from('habit_logs')
    .select('*').eq('habit_id', habitId).eq('date', dateStr).single();
    
  if (existing) {
    const { data } = await db.from('habit_logs').update({ status }).eq('id', existing.id).select().single();
    return data;
  } else {
    const { data } = await db.from('habit_logs').insert({
      habit_id: habitId, date: dateStr, status
    }).select().single();
    return data;
  }
}

async function updateContext(newInstruction) {
  const settings = await getSettings();
  const context = settings.context || {};
  if (!context.custom_instructions) context.custom_instructions = [];
  context.custom_instructions.push(newInstruction);
  const user = await getUser(); if (settings.id) { await db.from('settings').update({ context, updated_at: new Date().toISOString() }).eq('id', settings.id); } else if (user) { await db.from('settings').insert({ user_id: user.id, context }); }
  return true;
}

async function saveMessage(role, content) {
  try {
    const user = await getUser();
    await db.from('messages').insert({
      user_id: user?.id,
      role,
      content
    });
  } catch (err) {
    console.warn('saveMessage silent error:', err.message);
  }
}

async function getRecentMessages(limit = 6) {
  const { data } = await db.from('messages').select('role, content')
    .order('created_at', { ascending: false }).limit(limit);
  return (data || []).reverse().map(m => {
    if (m.content && m.content.length > 300) {
      m.content = m.content.substring(0, 300) + '...';
    }
    return m;
  });
}

async function getProjects() {
  const user = await getUser();
  const { data } = await db.from('projects').select('*').eq('user_id', user?.id).order('created_at', { ascending: false });
  return data || [];
}

async function createProject(name, color = '#6366f1') {
  const user = await getUser();
  const { data, error } = await db.from('projects').insert({ user_id: user?.id, name, status: 'Активный' }).select().single(); if (error) throw error; return data; } async function _unusedProject(user, name, color) { const { data, error } = ({
    user_id: user?.id,
    name,
    color,
    status: 'Активен'
  }).select().single();
  if (error) throw error;
  return data;
}

async function getGoals() {
  const user = await getUser();
  const { data } = await db.from('goals').select('*').eq('user_id', user?.id).order('created_at', { ascending: false });
  return data || [];
}

async function createGoal(title, targetValue = 100, unit = '%', deadline = null) {
  const user = await getUser();
  const { data, error } = await db.from('goals').insert({ user_id: user?.id, title, progress: 0, status: 'В работе', target_date: deadline || null }).select().single(); if (error) throw error; return data; } async function _unusedGoal(user, title, targetValue, unit, deadline) { const { data, error } = ({
    user_id: user?.id,
    title,
    current_value: 0,
    target_value: targetValue,
    unit,
    status: 'В работе',
    deadline: deadline || null
  }).select().single();
  if (error) throw error;
  return data;
}

async function getInbox() {
  const user = await getUser();
  const { data } = await db.from('inbox').select('*').eq('user_id', user?.id).eq('processed', false).order('created_at', { ascending: false });
  return data || [];
}

async function completeTask(taskId) {
  const user = await getUser();
  const nowIso = new Date().toISOString();
  const { data, error } = await db.from('tasks').update({ 
    status: 'Готово',
    updated_at: nowIso
  }).eq('id', taskId).eq('user_id', user?.id).select().single();
  if (error) throw error;
  return data;
}

// ============================================
// STATE AND TIMERS
// ============================================
function parseStudentDossierBot(st) {
  const raw = st?.schedule || '';
  const TAG_PATTERN = /(?:^|\\n|\n)\[(ЗАМЕТКИ|ИНТЕРЕСЫ|ОШИБКИ|СЛОВАРЬ|PERPLEXITY|УЧЕБНИК|TG_ID|TG_USER|PARENT_TG_ID|PARENT_TG_USER|PARENT_NAME|СТРИК|ЩИТЫ_СТРИКА|СТРИК_ДЕТИ|LAST_ACTIVE)\]:/;
  const getSec = (tag) => {
    const idx = raw.indexOf(tag);
    if (idx === -1) return '';
    const rest = raw.slice(idx + tag.length);
    const nextIdx = rest.search(/(?:\\n|\n)\[(ЗАМЕТКИ|ИНТЕРЕСЫ|ОШИБКИ|СЛОВАРЬ|PERPLEXITY|УЧЕБНИК|TG_ID|TG_USER|PARENT_TG_ID|PARENT_TG_USER|PARENT_NAME|СТРИК|ЩИТЫ_СТРИКА|СТРИК_ДЕТИ|LAST_ACTIVE)\]:/);
    return (nextIdx === -1 ? rest : rest.slice(0, nextIdx)).replace(/^\\n|^\n/, '').trim();
  };
  const firstTagIdx = raw.search(TAG_PATTERN);
  const rawShields = getSec('[ЩИТЫ_СТРИКА]:');
  const parsedShields = rawShields !== '' ? parseInt(rawShields, 10) : 1;
  return {
    schedule: (firstTagIdx === -1 ? raw : raw.slice(0, firstTagIdx)).trim(),
    streak: parseInt(getSec('[СТРИК]:'), 10) || 0,
    shields: Number.isNaN(parsedShields) ? 1 : Math.max(0, Math.min(3, parsedShields)),
    childStreaks: getSec('[СТРИК_ДЕТИ]:'),
    lastActiveDate: getSec('[LAST_ACTIVE]:'),
    tgId: getSec('[TG_ID]:'),
    tgUser: getSec('[TG_USER]:'),
    parentTgId: getSec('[PARENT_TG_ID]:'),
    parentTgUser: getSec('[PARENT_TG_USER]:'),
    parentName: getSec('[PARENT_NAME]:'),
    perplexity: getSec('[PERPLEXITY]:'),
    unit: getSec('[УЧЕБНИК]:'),
    interests: getSec('[ИНТЕРЕСЫ]:'),
    errors: getSec('[ОШИБКИ]:'),
    vocab: getSec('[СЛОВАРЬ]:'),
    notes: getSec('[ЗАМЕТКИ]:')
  };
}

function serializeStudentDossierBot(doss) {
  let out = doss.schedule || '';
  if (doss.tgId) out += `\\n[TG_ID]:\\n${doss.tgId}`;
  if (doss.tgUser) out += `\\n[TG_USER]:\\n${doss.tgUser}`;
  if (doss.parentTgId) out += `\\n[PARENT_TG_ID]:\\n${doss.parentTgId}`;
  if (doss.parentTgUser) out += `\\n[PARENT_TG_USER]:\\n${doss.parentTgUser}`;
  if (doss.parentName) out += `\\n[PARENT_NAME]:\\n${doss.parentName}`;
  if (doss.streak !== undefined && doss.streak !== null) out += `\\n[СТРИК]:\\n${doss.streak}`;
  if (doss.shields !== undefined && doss.shields !== null) out += `\\n[ЩИТЫ_СТРИКА]:\\n${doss.shields}`;
  if (doss.childStreaks) out += `\\n[СТРИК_ДЕТИ]:\\n${doss.childStreaks}`;
  if (doss.lastActiveDate) out += `\\n[LAST_ACTIVE]:\\n${doss.lastActiveDate}`;
  if (doss.perplexity) out += `\\n[PERPLEXITY]:\\n${doss.perplexity}`;
  if (doss.unit) out += `\\n[УЧЕБНИК]:\\n${doss.unit}`;
  if (doss.interests) out += `\\n[ИНТЕРЕСЫ]:\\n${doss.interests}`;
  if (doss.errors) out += `\\n[ОШИБКИ]:\\n${doss.errors}`;
  if (doss.vocab) out += `\\n[СЛОВАРЬ]:\\n${doss.vocab}`;
  if (doss.notes) out += `\\n[ЗАМЕТКИ]:\\n${doss.notes}`;
  return out;
}

function appendUniqueDossierTextBot(existing, incoming, separator = '; ') {
  const current = String(existing || '').trim();
  const addition = String(incoming || '').trim();
  if (!addition) return current;
  const delimiter = separator.includes(',') ? /\\s*,\\s*/ : /\\s*;\\s*/;
  if (current.split(delimiter).some(item => item.trim().toLowerCase() === addition.toLowerCase())) return current;
  return current ? `${current}${separator}${addition}` : addition;
}

function parseChildStreaksMapBot(rawStr, fallbackStreak = 0, fallbackShields = 1) {
  const map = {
    АРИНА: { streak: fallbackStreak, shields: fallbackShields },
    МАТВЕЙ: { streak: fallbackStreak, shields: fallbackShields }
  };
  if (!rawStr) return map;
  for (const part of String(rawStr).split(',')) {
    const m = part.trim().match(/^(АРИНА|МАТВЕЙ)\s*=\s*(\d+)(?::(\d+))?$/i);
    if (m) {
      const k = m[1].toUpperCase();
      map[k] = {
        streak: parseInt(m[2], 10) || 0,
        shields: m[3] !== undefined ? Math.max(0, Math.min(3, parseInt(m[3], 10) || 0)) : fallbackShields
      };
    }
  }
  return map;
}

function getActorStreakAndShieldsBot(st, doss = null, actor = null) {
  const d = doss || parseStudentDossierBot(st || {});
  const baseStreak = parseInt(d.streak, 10) || 0;
  let baseShields = d.shields !== undefined ? parseInt(d.shields, 10) : 1;
  if (Number.isNaN(baseShields)) baseShields = 1;
  const tagKey = (actor?.tagKey || '').toUpperCase();
  const isGroup = /арина/i.test(st?.name || '') && /матвей/i.test(st?.name || '');
  if (isGroup) {
    const cMap = parseChildStreaksMapBot(d.childStreaks, baseStreak, baseShields);
    if (tagKey === 'АРИНА' || tagKey === 'МАТВЕЙ') {
      return { ...cMap[tagKey], isGroup: true, childMap: cMap };
    }
    return { streak: baseStreak, shields: baseShields, isGroup: true, childMap: cMap };
  }
  return { streak: baseStreak, shields: baseShields, isGroup: false, childMap: null };
}

function getStudentStreakReadOnly(st, actor = null) {
  if (!st) return { streak: 0, shields: 1, alreadyActiveToday: false };
  const doss = parseStudentDossierBot(st);
  const todayMinsk = getMinskDateString(0);
  const info = getActorStreakAndShieldsBot(st, doss, actor);
  return {
    streak: info.streak,
    shields: info.shields,
    isGroup: info.isGroup,
    childMap: info.childMap,
    alreadyActiveToday: (doss.lastActiveDate || '') === todayMinsk
  };
}

// [FIX] Сериализация read-modify-write обновлений досье (students.schedule): параллельные события
// (сдача ДЗ + стрик + ошибки из квиза) больше не затирают изменения друг друга.
let _dossierLock = Promise.resolve();
function withDossierLock(fn) {
  const run = _dossierLock.then(fn);
  _dossierLock = run.then(() => undefined, () => undefined);
  return run;
}

function didActorCompleteLessonHwBot(rawHw, tagKey = '') {
  const hw = rawHw || '';
  if (hw.includes('[ДЗ_ПРОВЕРЕНО]')) return true;
  if (tagKey) {
    if (hw.includes(`[ДЗ_ПРОВЕРЕНО_${tagKey}]`) || hw.includes(`[ДЗ_СДАНО_${tagKey}]`)) return true;
    const hasPhoto = hw.includes(`[ФОТО_ДЗ_СДАНО_${tagKey}]`) || hw.includes('[ФОТО_ДЗ_СДАНО]');
    const pctM = hw.match(new RegExp(`\\[ПРОГРЕСС_${tagKey}:(\\d+)%\\]`));
    const pct = pctM ? parseInt(pctM[1], 10) : 0;
    return hasPhoto && pct >= 75;
  }
  if (hw.includes('[ДЗ_СДАНО]')) return true;
  const hasPhoto = hw.includes('[ФОТО_ДЗ_СДАНО]');
  const pctM = hw.match(/\[ПРОГРЕСС_ДЗ:(\d+)%\]/);
  const pct = pctM ? parseInt(pctM[1], 10) : 0;
  return hasPhoto && pct >= 75;
}

function lessonHadAssignedHwBot(rawHw) {
  const hw = rawHw || '';
  return cleanHomeworkTextBot(hw).length > 10 ||
    hw.includes('[КАРТОЧКИ_ДЗ]') ||
    hw.includes('[ФОТО_ДЗ_СДАНО') ||
    hw.includes('[ДЗ_СДАНО') ||
    hw.includes('[ДЗ_ПРОВЕРЕНО');
}

// Начисление +1 к стрику СТРОГО за полностью сданное ДЗ урока (>=75% + проверенное фото тетради),
// не более 1 раза за урок на ребёнка, с проверкой прошлого урока на пропуски и раздельным учётом Арины и Матвея!
async function recordLessonHwCompletionStreakBot(st, lesson = null, actor = null) {
  return withDossierLock(async () => {
    if (!st || !st.id) return { streak: 0, shields: 1, incremented: false };
    const { data: freshSt, error: studentReadError } = await db.from('students').select('*').eq('id', st.id).maybeSingle();
    if (studentReadError) throw new Error('Не удалось прочитать данные стрика ученика: ' + studentReadError.message);
    const targetSt = freshSt || st;
    const doss = parseStudentDossierBot(targetSt);
    const tagKey = (actor?.tagKey || '').toUpperCase();
    const info = getActorStreakAndShieldsBot(targetSt, doss, actor);

    let targetLesson = lesson;
    if (targetLesson?.id) {
      const { data: freshLs, error: lessonReadError } = await db.from('lessons').select('*').eq('id', targetLesson.id).maybeSingle();
      if (lessonReadError) throw new Error('Не удалось прочитать урок для стрика: ' + lessonReadError.message);
      if (freshLs) targetLesson = freshLs;
    }
    if (!targetLesson) {
      return { streak: info.streak, shields: info.shields, incremented: false };
    }

    const streakTag = tagKey ? `[СТРИК_УРОК_${tagKey}:1]` : '[СТРИК_УРОК:1]';
    const hwNow = targetLesson.homework || '';
    if (hwNow.includes(streakTag)) {
      return { streak: info.streak, shields: info.shields, incremented: false, alreadyCountedForLesson: true };
    }

    // Проверяем предыдущий проведённый урок с заданным ДЗ (минимум за 36 часов до текущего урока, чтобы сдвоенные уроки ПТ+СБ не сжигали щит!)
    const { data: prevConducted, error: previousLessonsError } = await db.from('lessons')
      .select('id, date, topic, homework, status')
      .eq('student_id', targetSt.id)
      .eq('status', 'Проведен')
      .order('date', { ascending: false })
      .limit(12);
    if (previousLessonsError) throw new Error('Не удалось проверить прошлые ДЗ для стрика: ' + previousLessonsError.message);

    const curLsTime = targetLesson.date ? new Date(targetLesson.date).getTime() : Date.now();
    const prevHwLesson = (prevConducted || []).find(l =>
      String(l.id) !== String(targetLesson.id) &&
      (curLsTime - new Date(l.date).getTime() >= 36 * 3600 * 1000) &&
      lessonHadAssignedHwBot(l.homework || '')
    );

    let curStreak = info.streak || 0;
    let curShields = info.shields ?? 1;
    let shieldUsed = false;
    let earnedNewShield = false;
    let resetFromMissed = false;

    const prevWasCompleted = !prevHwLesson || didActorCompleteLessonHwBot(prevHwLesson.homework || '', tagKey);
    if (prevWasCompleted) {
      curStreak = curStreak + 1;
    } else if (curStreak >= 1 && curShields > 0) {
      curShields -= 1;
      shieldUsed = true;
      curStreak = curStreak + 1;
    } else {
      resetFromMissed = curStreak > 0;
      curStreak = 1;
    }

    if (curStreak > 0 && curStreak % 5 === 0 && curShields < 3) {
      curShields += 1;
      earnedNewShield = true;
    }

    const todayMinsk = getMinskDateString(0);
    if (info.isGroup && (tagKey === 'АРИНА' || tagKey === 'МАТВЕЙ')) {
      const cMap = info.childMap || parseChildStreaksMapBot(doss.childStreaks, doss.streak, doss.shields);
      cMap[tagKey] = { streak: curStreak, shields: curShields };
      doss.childStreaks = `АРИНА=${cMap.АРИНА.streak}:${cMap.АРИНА.shields},МАТВЕЙ=${cMap.МАТВЕЙ.streak}:${cMap.МАТВЕЙ.shields}`;
      doss.streak = Math.max(cMap.АРИНА.streak, cMap.МАТВЕЙ.streak);
      doss.shields = Math.max(cMap.АРИНА.shields, cMap.МАТВЕЙ.shields);
    } else {
      doss.streak = curStreak;
      doss.shields = curShields;
    }
    doss.lastActiveDate = todayMinsk;

    const newSched = serializeStudentDossierBot(doss);
    const updatedHw = `${streakTag} ${hwNow}`.replace(/[ \t]{2,}/g, ' ').trim();

    const { error: lessonWriteError } = await db.from('lessons').update({ homework: updatedHw }).eq('id', targetLesson.id);
    if (lessonWriteError) throw new Error('Не удалось поставить защитный тег стрика на урок: ' + lessonWriteError.message);

    const { error: studentWriteError } = await db.from('students').update({ schedule: newSched }).eq('id', targetSt.id);
    if (studentWriteError) {
      const { error: rollbackError } = await db.from('lessons').update({ homework: hwNow }).eq('id', targetLesson.id);
      if (rollbackError) console.error('Streak lesson rollback failed:', rollbackError.message);
      throw new Error('Не удалось сохранить стрик ученика: ' + studentWriteError.message);
    }

    st.schedule = newSched;
    targetLesson.homework = updatedHw;
    if (lesson) lesson.homework = updatedHw;

    const actorLabel = actor?.displayLabel || actor?.name || targetSt.name;
    const studentChatId = (actor?.actorId && /^\d+$/.test(String(actor.actorId))) ? String(actor.actorId) : null;
    if (studentChatId) {
      if (shieldUsed) {
        sendCleanMessage(studentChatId, `🛡️ *Сработал Щит заморозки стрика, ${actor?.name || targetSt.name}!*\nПрошлое ДЗ («${prevHwLesson?.topic || 'урок'}») не было закрыто полностью, но твой щит спас огонёк — серия *🔥 ${curStreak} ДЗ подряд* сохранена!\nОсталось щитов: *${curShields}/3* 🛡️`).catch(() => {});
      }
      if (earnedNewShield) {
        sendCleanMessage(studentChatId, `🎁 *НОВАЯ НАГРАДА, ${(actor?.name || targetSt.name).toUpperCase()}!* 🎉\nЗа *🔥 ${curStreak} полностью сданных ДЗ подряд* ты получаешь *+1 🛡️ Щит заморозки стрика*!\nТеперь в запасе: *${curShields}/3 🛡️*`).catch(() => {});
      }
    }
    if (ADMIN_CHAT_ID) {
      let extraNote = '';
      if (shieldUsed) extraNote += `\n🛡️ Сработал Щит заморозки за пропущенное прошлое ДЗ («${prevHwLesson?.topic || 'урок'}»), осталось щитов: ${curShields}/3.`;
      if (resetFromMissed) extraNote += `\n⚠️ Прошлое ДЗ было пропущено без щитов в запасе — серия началась заново с 1.`;
      if (earnedNewShield) extraNote += `\n🎁 Награда за ${curStreak} ДЗ подряд: +1 🛡️ Щит (всего ${curShields}/3)!`;
      sendCleanMessage(ADMIN_CHAT_ID, `🔥 *[Зачтено ДЗ в серию Streak]*: *${actorLabel}* полностью закрыл(а) ДЗ к уроку «${targetLesson.topic || 'Урок'}» (≥75% + 📸 фото)!\n🎯 Честная серия: *${curStreak} ДЗ подряд* | 🛡️ Щитов: *${curShields}/3*${extraNote}`).catch(() => {});
    }

    return { streak: curStreak, shields: curShields, incremented: true, shieldUsed, earnedNewShield };
  });
}

async function recordStudentDailyActivity(st, actor = null, lesson = null) {
  if (lesson) {
    return recordLessonHwCompletionStreakBot(st, lesson, actor);
  }
  const info = getActorStreakAndShieldsBot(st, null, actor);
  return { streak: info.streak, shields: info.shields, isNewDay: false, alreadyActiveToday: true };
}

async function getStudentVocabularyBank(st) {
  const doss = parseStudentDossierBot(st);
  const wordsSet = new Map();

  if (doss.vocab) {
    const rawLines = doss.vocab.split(/[\n,;]+/);
    for (const raw of rawLines) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const m = trimmed.match(/^([A-Za-z\s-]+)(?:\[(.*?)\])?(?:—|-|:)?\s*(.*)$/);
      if (m && m[1]) {
        const w = m[1].trim();
        const ipa = m[2] ? m[2].trim() : '';
        const tr = m[3] ? m[3].trim() : '';
        if (w.length > 1 && !wordsSet.has(w.toLowerCase())) {
          wordsSet.set(w.toLowerCase(), { word: w, ipa, translation: tr, source: 'Словарь ученика' });
        }
      }
    }
  }

  try {
    const { data: recentLs } = await db.from('lessons')
      .select('topic, homework')
      .eq('student_id', st.id)
      .order('date', { ascending: false })
      .limit(30);

    for (const ls of (recentLs || [])) {
      // Вырезаем тяжёлые base64-блоки (картинки/PDF), чтобы regex не тормозил на 250+ КБ данных
      const hw = (ls.homework || '')
        .replace(/\[(КАРТОЧКИ_ДЗ|ПРЕЗЕНТАЦИЯ_ФАЙЛ)\]:[\s\S]*?\[\/\1\]/gi, '')
        .replace(/data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]+/gi, '');
      // 1. Нумерованные списки слов: 1. word [ipa] — перевод
      const matches = hw.matchAll(/^\s*\d+\.\s+([A-Za-z\s-]+)(?:\[(.*?)\])?\s*(?:—|-|:)\s*([^\n\r(]+)/gm);
      for (const m of matches) {
        const w = m[1].trim();
        const ipa = m[2] ? m[2].trim() : '';
        const tr = m[3] ? m[3].trim() : '';
        if (w.length > 1 && !wordsSet.has(w.toLowerCase())) {
          wordsSet.set(w.toLowerCase(), { word: w, ipa, translation: tr, source: ls.topic || 'Урок' });
        }
      }
      // 2. Слайды презентации: word /ipa/ перевод (поддержка • и ·)
      const ipaMatches = hw.matchAll(/\b([a-zA-Z][a-zA-Z'-]*(?:\s+[a-zA-Z][a-zA-Z'-]*)?)\s+[\[\/]([^\]\/\n]{1,28})[\]\/]\s*(?:[—–-]\s*)?([а-яА-ЯёЁ][а-яА-ЯёЁ\s,;\-—–()]{1,40}?)(?=\s*[•·|.]|\s+[a-zA-Z]{2,}(?:\s+[a-zA-Z]+)?\s+[\[\/]|\s+(?:Примеры|Угадай|Полезно|Не путай|Важно|Слова|Слайд|Этап|ВЫРАЖЕНИЕ|СЛОВО)|\n|$)/g);
      for (const im of ipaMatches) {
        const w = im[1].trim();
        const ipa = im[2].trim();
        const tr = im[3].replace(/^[—–\-:\s·•]+|[—–\-:\s·•]+$/g, '').trim();
        if (w.length > 1 && w.split(/\s+/).length <= 3 && !wordsSet.has(w.toLowerCase())) {
          wordsSet.set(w.toLowerCase(), { word: w, ipa, translation: tr, source: ls.topic || 'Презентация урока' });
        }
      }
      // 3. Таблицы из сценария Perplexity: | word | /ipa/ | перевод |
      const tblMatches = hw.matchAll(/\|\s*\*\*?([a-zA-Z][a-zA-Z\s'-]{1,25}?)\*\*?\s*\|\s*(?:[\/\[]([^\/\]|\n]+)[\/\]])?\s*\|\s*([а-яА-ЯёЁ][^|\n]{1,42}?)\s*\|/g);
      for (const tm of tblMatches) {
        const w = tm[1].trim();
        const ipa = (tm[2] || '').trim();
        const tr = tm[3].trim();
        if (w.length > 1 && w.split(/\s+/).length <= 3 && !wordsSet.has(w.toLowerCase())) {
          wordsSet.set(w.toLowerCase(), { word: w, ipa, translation: tr, source: ls.topic || 'Конспект урока' });
        }
      }
    }
  } catch (e) {
    console.warn('getStudentVocabularyBank lessons query error:', e.message);
  }

  const badWordRe = /^(?:present simple|past simple|past continuous|present perfect|present perfect continuous|future simple|guess the word|vocabulary tracker|finish the mission|sale comic|mission board|already done|not done yet|my experience|the sound|off|my|your|his|her|its|our|their|i|you|he|she|it|we|they)$/i;
  const badTransRe = /(?:ударение на|самый частый|другое слово|согласуется с|обязательная ча|форма -ing|это подсказк|по желанию|необязательный бонус|рот открыт|в американском чаще|слово неисчисляемое|повторяем устно|в этой конструкции|более разговорное)/i;
  return Array.from(wordsSet.values()).filter(item =>
    item.word && item.word.length >= 2 && !badWordRe.test(item.word) &&
    item.translation && /[а-яА-ЯёЁ]/.test(item.translation) && !badTransRe.test(item.translation)
  );
}

const activeStudentQuizzes = new Map();
const activeFlashcardsMap = new Map(); // `${chatId}_${studentId}` -> Array<{en, ipa, ru, ex}>
const activeSchoolHwRequests = new Map(); // chatId -> { studentId, studentName, timestamp }
const pendingSchoolHwApprovals = new Map(); // reqId -> { chatId, student, studentName, photoUrl, photoFileId, text, caption, createdAt }
const pendingTeacherReplyToStudent = new Map(); // adminChatId -> { studentId, studentName, expiresAt }
const hwQueueAttempts = new Map(); // persistent delivery retry state

async function saveHwWarmupErrorsToDossier(st, warmupText, actorName = '', conciseErrorSummary = '') {
  if (!st || !st.id || !warmupText) return false;
  return withDossierLock(() => saveHwWarmupErrorsToDossierLocked(st, warmupText, actorName, conciseErrorSummary));
}

async function saveHwWarmupErrorsToDossierLocked(st, warmupText, actorName = '', conciseErrorSummary = '') {
  const trimmed = String(warmupText).trim();
  if (!trimmed || trimmed.includes('вижу только условие задачи') || /Не удалось получить ответ/i.test(trimmed)) return false;

  const { data: freshSt, error: readError } = await db.from('students').select('*').eq('id', st.id).maybeSingle();
  if (readError) throw new Error('Не удалось прочитать актуальное досье ученика: ' + readError.message);
  const doss = parseStudentDossierBot(freshSt || st);
  const dateTag = new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', day: '2-digit', month: '2-digit' });
  const whoPrefix = actorName ? `${dateTag} (${actorName})` : dateTag;
  const newEntry = `[${whoPrefix}]: ${trimmed.replace(/\s+/g, ' ').slice(0, 260)}`;

  // 1. Накапливаем журнал последних ошибок в [РАЗМИНКА_ПО_ОШИБКАМ_ДЗ] (до 6 записей), не затирая прошлые!
  const rawNotes = doss.notes || '';
  const warmupMatch = rawNotes.match(/\[РАЗМИНКА_ПО_ОШИБКАМ_ДЗ\]:\s*([\s\S]*)$/i);
  const baseNotes = rawNotes.replace(/\[РАЗМИНКА_ПО_ОШИБКАМ_ДЗ\]:[\s\S]*$/i, '').trim();
  const existingWarmupLines = warmupMatch
    ? warmupMatch[1].split('\n').map(l => l.trim()).filter(l => l && !l.includes('вижу только условие задачи'))
    : [];

  if (!existingWarmupLines.some(l => l.includes(trimmed.slice(0, 45)))) {
    existingWarmupLines.unshift(newEntry);
  }
  const mergedWarmupBlock = existingWarmupLines.slice(0, 6).join('\n');
  doss.notes = (baseNotes ? baseNotes + '\n' : '') + `[РАЗМИНКА_ПО_ОШИБКАМ_ДЗ]:\n${mergedWarmupBlock}`;

  // 2. Двусторонняя синхронизация с приложением: добавляем выжимку ошибки прямо в [ОШИБКИ] (doss.errors), чтобы карточка памяти и генератор ДЗ на сайте сразу видели ошибки из ТГ-бота!
  const shortErr = (conciseErrorSummary || trimmed).replace(/\s+/g, ' ').trim().slice(0, 140);
  if (shortErr && !/ошибок нет|без существенных|нет ошибок/i.test(shortErr)) {
    const taggedShort = actorName && !shortErr.toLowerCase().includes(actorName.toLowerCase())
      ? `ТГ (${actorName}): ${shortErr}`
      : `ТГ: ${shortErr}`;
    const existingErrs = (doss.errors || '').split(/\s*\|\s*|\s*;\s*/).map(s => s.trim()).filter(Boolean);
    if (!existingErrs.some(e => e.toLowerCase().includes(shortErr.slice(0, 28).toLowerCase()))) {
      existingErrs.push(taggedShort);
      doss.errors = existingErrs.slice(-5).join(' | ');
    }
  }

  const newSched = serializeStudentDossierBot(doss);
  const { error } = await db.from('students').update({ schedule: newSched }).eq('id', st.id);
  if (error) throw new Error('Не удалось сохранить ошибки ученика: ' + error.message);
  st.schedule = newSched;
  return true;
}

// Авто-закрытие (списание) отработанных старых ошибок по кривой Эббингауза, когда ученик успешно справляется с тестом/реваншем/фото ДЗ!
async function graduateOldStudentErrorBot(st, masteredHint = '') {
  if (!st || !st.id) return false;
  return withDossierLock(() => graduateOldStudentErrorBotLocked(st, masteredHint));
}

async function graduateOldStudentErrorBotLocked(st, masteredHint = '') {
  const { data: freshSt, error: readError } = await db.from('students').select('*').eq('id', st.id).maybeSingle();
  if (readError || !freshSt) throw new Error('Не удалось перечитать досье ученика перед списанием ошибки: ' + (readError?.message || 'профиль не найден'));
  const doss = parseStudentDossierBot(freshSt);
  const items = (doss.errors || '').split(/\s*\|\s*/).map(s => s.trim()).filter(Boolean);
  if (items.length === 0) return false;

  // [FIX] ловим и латиницу, и кириллицу — иначе русские ошибки никогда не матчатся по hint и всегда списывается «самая старая»
  const hintWords = String(masteredHint || '')
    .toLowerCase()
    .match(/[a-zа-яё]{3,}/g) || [];
  let removedIdx = -1;
  if (hintWords.length > 0) {
    removedIdx = items.findIndex(it => {
      const low = it.toLowerCase();
      return hintWords.some(hw => hw.length >= 4 && low.includes(hw));
    });
  }
  // Если конкретного совпадения нет — списываем самую старую ошибку из начала списка (она уже отработана временем и практикой!)
  if (removedIdx === -1) removedIdx = 0;
  items.splice(removedIdx, 1);
  doss.errors = items.slice(-5).join(' | ');

  // Также подрезаем самую старую запись из [РАЗМИНКА_ПО_ОШИБКАМ_ДЗ]
  const rawNotes = doss.notes || '';
  const warmupMatch = rawNotes.match(/\[РАЗМИНКА_ПО_ОШИБКАМ_ДЗ\]:\s*([\s\S]*)$/i);
  if (warmupMatch) {
    const baseNotes = rawNotes.replace(/\[РАЗМИНКА_ПО_ОШИБКАМ_ДЗ\]:[\s\S]*$/i, '').trim();
    const lines = warmupMatch[1].split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length > 0) lines.pop();
    doss.notes = (baseNotes ? baseNotes + '\n' : '') + (lines.length > 0 ? `[РАЗМИНКА_ПО_ОШИБКАМ_ДЗ]:\n${lines.join('\n')}` : '');
  }

  const newSched = serializeStudentDossierBot(doss);
  const { error: saveError } = await db.from('students').update({ schedule: newSched }).eq('id', st.id);
  if (saveError) throw new Error('Не удалось сохранить списание старой ошибки: ' + saveError.message);
  st.schedule = newSched;
  return true;
}

function formatFreshErrorsForParentBot(rawErrorsStr) {
  const items = String(rawErrorsStr || '').split(/\s*\|\s*/).map(s => s.trim()).filter(Boolean);
  if (items.length === 0) return '';
  // Берём ТОЛЬКО последние 2 самые свежие записи с конца (а не древние ошибки месячной давности из начала!)
  const fresh = items.slice(-2).map(it => {
    const m = it.match(/выбрал\(а\)\s*"([^"]+)"\s*вместо\s*"([^"]+)"/i);
    if (m) return `употребление «${m[2]}» (вместо «${m[1]}»)`;
    const cleaned = it.replace(/^ТГ(?:\s*\([^)]+\))?:\s*/i, '').replace(/^Фото ДЗ:\s*/i, '').replace(/^Ошибка в тесте:\s*/i, '').trim();
    return cleaned.slice(0, 95);
  }).filter(Boolean);
  return fresh.join('; ');
}

function extractHwWarmupErrorsFromDossier(doss) {
  const raw = doss?.notes || '';
  const m = raw.match(/\[РАЗМИНКА_ПО_ОШИБКАМ_ДЗ\]:\s*([\s\S]*)/i);
  return m ? m[1].trim() : '';
}

async function incrementStudentStreakBot(st, actor = null, lesson = null) {
  if (!st || !st.id) return 0;
  if (lesson) {
    const res = await recordLessonHwCompletionStreakBot(st, lesson, actor);
    return res.streak ?? 0;
  }
  return getActorStreakAndShieldsBot(st, null, actor).streak || 0;
}

async function findStudentByTgChatId(chatIdStr) {
  const cid = String(chatIdStr).trim();
  const { data: sts } = await db.from('students').select('*');
  for (const st of (sts || [])) {
    const doss = parseStudentDossierBot(st);
    const parentIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
    if (parentIds.includes(cid)) continue;
    const tgIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
    if (tgIds.includes(cid)) {
      return { student: st, dossier: doss };
    }
  }
  return null;
}

async function findParentByTgChatId(chatIdStr) {
  const cid = String(chatIdStr).trim();
  const { data: sts } = await db.from('students').select('*');
  for (const st of (sts || [])) {
    const doss = parseStudentDossierBot(st);
    const parentIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
    if (parentIds.includes(cid)) {
      return { student: st, dossier: doss };
    }
  }
  return null;
}

function getParentDisplayNameBot(st, doss = null, targetChatId = null) {
  const d = doss || parseStudentDossierBot(st || {});
  const rawPn = (d.parentName || '').trim();
  if (rawPn) {
    if (rawPn.includes(':')) {
      const entries = rawPn.split(',').map(e => e.trim()).filter(Boolean);
      if (targetChatId) {
        const hit = entries.find(e => e.startsWith(`${String(targetChatId).trim()}:`));
        if (hit) return hit.split(':').slice(1).join(':').trim();
      }
      const namesOnly = entries.map(e => e.includes(':') ? e.split(':').slice(1).join(':').trim() : e).filter(Boolean);
      if (namesOnly.length > 0) return namesOnly.join(' и ');
    }
    return rawPn;
  }
  const tgUserNorm = (d.parentTgUser || '').replace(/^@/, '').trim().toLowerCase();
  const stNameNorm = (st?.name || '').trim().toLowerCase();
  if (tgUserNorm === 'ilkuroch' || stNameNorm.includes('курочкин')) return 'Евгения';
  if (tgUserNorm === 'korshukanastasiya' || stNameNorm.includes('коршук')) return 'Анастасия';
  if (stNameNorm.includes('коцуб') || stNameNorm.includes('нелли')) return 'Кристина Сергеевна';
  if (stNameNorm.includes('воронин')) return 'Елена';
  return '';
}

function getParentGreetingBot(st, doss = null, targetChatId = null) {
  const name = getParentDisplayNameBot(st, doss, targetChatId);
  return name ? `Здравствуйте, ${name}! 👋` : 'Здравствуйте! 👋';
}

function appendParentConnection(doss, incomingChatId, fromUser) {
  const cid = String(incomingChatId).trim();
  const prevParentIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
  const existingTgIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
  if (existingTgIds.includes(cid)) {
    const remainingTgIds = existingTgIds.filter(id => id !== cid);
    doss.tgId = remainingTgIds.join(', ');
    if (remainingTgIds.length === 0) doss.tgUser = '';
  }
  if (!prevParentIds.includes(cid)) {
    prevParentIds.push(cid);
  }
  doss.parentTgId = prevParentIds.join(', ');

  const thisUser = fromUser?.username ? '@' + fromUser.username : (fromUser?.first_name || ('ID:' + cid));
  const existingUsers = (doss.parentTgUser || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!existingUsers.includes(thisUser)) existingUsers.push(thisUser);
  doss.parentTgUser = existingUsers.join(', ');

  // Preserve/map per-parent first names if there are multiple parents (e.g. Elena & Maxim)
  const fromName = (fromUser?.first_name || '').trim();
  if (prevParentIds.length > 1 && fromName) {
    const rawPn = (doss.parentName || '').trim();
    const map = new Map();
    if (rawPn.includes(':')) {
      for (const entry of rawPn.split(',').map(s => s.trim()).filter(Boolean)) {
        const idx = entry.indexOf(':');
        if (idx > 0) map.set(entry.slice(0, idx).trim(), entry.slice(idx + 1).trim());
      }
    } else if (rawPn && prevParentIds[0] && prevParentIds[0] !== cid) {
      map.set(prevParentIds[0], rawPn);
    }
    map.set(cid, fromName);
    doss.parentName = Array.from(map.entries()).map(([k, v]) => `${k}:${v}`).join(', ');
  }
}

async function bindParentConnectionBot(st, incomingChatId, fromUser) {
  if (!st?.id) throw new Error('Профиль ученика не найден.');
  return withDossierLock(async () => {
    const { data: freshSt, error: readError } = await db.from('students').select('*').eq('id', st.id).maybeSingle();
    if (readError || !freshSt) throw new Error('Не удалось перечитать профиль перед привязкой родителя: ' + (readError?.message || 'профиль не найден'));
    const doss = parseStudentDossierBot(freshSt);
    appendParentConnection(doss, incomingChatId, fromUser);
    const newSched = serializeStudentDossierBot(doss);
    const { error: saveError } = await db.from('students').update({ schedule: newSched }).eq('id', st.id);
    if (saveError) throw new Error('Не удалось сохранить Telegram-привязку родителя: ' + saveError.message);
    Object.assign(st, freshSt, { schedule: newSched });
    return doss;
  });
}

function buildParentKeyboard(studentId) {
  return [
    [{ text: '📊 Свежий отчёт об успеваемости', callback_data: `parent_req_report:${studentId}` }, { text: '📝 Все отчёты по урокам', callback_data: `parent_all_reports:${studentId}` }],
    [{ text: '📚 Свежее ДЗ и прогресс', callback_data: `parent_view_hw:${studentId}` }, { text: '💳 Оплата и баланс', callback_data: `parent_payment_status:${studentId}` }],
    [{ text: '🏆 Паспорт прогресса (PNG)', callback_data: `parent_milestone_card:${studentId}` }]
  ];
}

function cleanHomeworkTextBot(rawHw) {
  if (!rawHw) return '';
  return rawHw
    // 1. Remove blocks with opening and closing tags (with or without underscore, mismatched closing tags)
    .replace(/\[(ДЕБРИФИНГ|КАРТОЧКИ_?ДЗ|СЦЕНАРИЙ_?УРОКА|ПРЕЗЕНТАЦИЯ_?ТЕКСТ|ПРЕЗЕНТАЦИЯ_?ФАЙЛ|ПРЕЗЕНТАЦИЯ|КАСТОМНЫЙ_?ОТЧЕТ|ОТЧЕТ_?РОДИТЕЛЮ|ПРАВИЛО_?УРОКА|МАТЕРИАЛЫ)\]:?[\s\S]*?\[\/\s*\1\s*\]/gi, '')
    .replace(/\[ПРЕЗЕНТАЦИЯ_?ТЕКСТ\]:?[\s\S]*?\[\/?\s*ПРЕЗЕНТАЦИЯ_?ТЕКСТ\s*\]/gi, '')
    .replace(/\[КАРТОЧКИ_?ДЗ\]:?[\s\S]*?\[\/?\s*КАРТОЧКИ_?ДЗ\s*\]/gi, '')
    .replace(/\[СЦЕНАРИЙ_?УРОКА\]:?[\s\S]*?\[\/?\s*СЦЕНАРИЙ_?УРОКА\s*\]/gi, '')
    .replace(/\[([A-ZА-Я0-9_]+)\]:?[\s\S]*?\[\/\s*\1\s*\]/g, '')
    // 2. Remove single-line file/text/material tags
    .replace(/\[(ПРЕЗЕНТАЦИЯ_?ФАЙЛ|ПРЕЗЕНТАЦИЯ_?ТЕКСТ|ПРЕЗЕНТАЦИЯ|МАТЕРИАЛЫ|КАСТОМНЫЙ_?ОТЧЕТ|ОТЧЕТ_?РОДИТЕЛЮ)\]:?[^\n]*/gi, '')
    .split(/\\?n?\[МАТЕРИАЛЫ\]:/i)[0]
    // 3. Remove status / progress / dispatch bracket tags
    .replace(/\[\/?(ПРЕЗЕНТАЦИЯ_?ТЕКСТ|ПРЕЗЕНТАЦИЯ_?ФАЙЛ|ПРЕЗЕНТАЦИЯ|ДЕБРИФИНГ|КАРТОЧКИ_?ДЗ|СЦЕНАРИЙ_?УРОКА|КАСТОМНЫЙ_?ОТЧЕТ|ОТЧЕТ_?РОДИТЕЛЮ|МАТЕРИАЛЫ|ОС_ПО_ФОТО[A-ZА-Я0-9_]*)\]/gi, '')
    .replace(/\[(ДЗ_ПРОВЕРЕНО[A-ZА-Я0-9_]*|ДЗ_СДАНО[A-ZА-Я0-9_]*|ФОТО_ДЗ_СДАНО[A-ZА-Я0-9_]*|ФОТО_ОЖИДАЕТ_ПРОВЕРКИ[A-ZА-Я0-9_]*|ФОТО_ФАЙЛ[A-ZА-Я0-9_]*:[^\]]+|ФОТО_ОЖИДАЕТ_ФАЙЛ[A-ZА-Я0-9_]*:[^\]]+|ОТПРАВИТЬ[A-ZА-Я0-9_]*|ПЕРЕНЕСЕН[A-ZА-Я0-9_]*|АНОНС[A-ZА-Я0-9_]*|ПРОГРЕСС[A-ZА-Я0-9_]*:[^\]]+)\]/gi, '')
    .replace(/\[([A-ZА-Я0-9_]{3,}):[^\]]+\]/g, '')
    // 4. Answers / Teacher keys / base64 / raw markdown ### & ---
    .replace(/(?:🔑|🎯)?\s*(?:КЛЮЧИ|ОТВЕТЫ)\s+ДЛЯ\s+(?:ПРЕПОДАВАТЕЛЯ|УЧИТЕЛЯ)[\s\S]*$/gi, '')
    .replace(/data:(image|application)\/[^;]+;base64,[A-Za-z0-9+/=]+/g, '')
    .replace(/(?:^|\n)\s*-{3,}\s*(?=\n|$)/g, '\n')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanVocabularyBot(rawVocab) {
  if (!rawVocab) return '';
  const items = rawVocab.split(/[,;\r\n]+/).map(w => w.trim()).filter(Boolean);
  const seenEng = new Set();
  const clean = [];
  for (const item of items) {
    const head = (item.split(/[-—–:]/)[0] || '').trim().toLowerCase();
    if (/^(my|your|his|her|its|our|their|i|you|he|she|it|we|they)$/i.test(head)) continue;
    if (head && !seenEng.has(head)) {
      seenEng.add(head);
      clean.push(item);
    }
  }
  return clean.slice(0, 10).join(', ');
}

function formatStudentNameWithBot(name = '') {
  if (!name) return 'учеником';
  const trimmed = name.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length === 2) {
    let [first, last] = parts;
    if (first.endsWith('я')) first = first.slice(0, -1) + 'ей';
    else if (first.endsWith('а')) first = first.slice(0, -1) + 'ой';
    else if (/[бвгджзклмнпрстфхцчшщ]$/i.test(first)) first = first + 'ом';
    else if (first.endsWith('й')) first = first.slice(0, -1) + 'ем';

    if (last.endsWith('а')) last = last.slice(0, -1) + 'ой';
    else if (last.endsWith('ов') || last.endsWith('ев') || last.endsWith('ин') || last.endsWith('ын')) last = last + 'ым';
    else if (last.endsWith('ий') || last.endsWith('ый')) last = last.slice(0, -2) + 'ым';
    return first + ' ' + last;
  }
  let f = trimmed;
  if (f.endsWith('я')) return f.slice(0, -1) + 'ей';
  if (f.endsWith('а')) return f.slice(0, -1) + 'ой';
  if (/[бвгджзклмнпрстфхцчшщ]$/i.test(f)) return f + 'ом';
  if (f.endsWith('й')) return f.slice(0, -1) + 'ем';
  return trimmed;
}

function getEffectiveLessonPriceBot(lesson, st = null) {
  const lockedMatch = (lesson?.homework || '').match(/\[ЦЕНА_УРОКА:(\d+(?:\.\d+)?)\]/);
  if (lockedMatch) return parseFloat(lockedMatch[1]);
  const rawPrice = st?.price ?? lesson?.students?.price ?? 0;
  return rawPrice ? parseFloat(rawPrice) : 0;
}

function escapeHtmlBot(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatCompactDoneAndLeftForParentBot(actorSummary) {
  const shortDone = [];
  const shortLeft = [];
  const steps = actorSummary?.completedSteps || {};
  const hasPhoto = !!actorSummary?.hasNotebookPhoto;
  const stepW = !!(steps.words || (actorSummary?.prog?.wordsBatch > 0) || (actorSummary?.prog?.cardsKnown >= 2));
  const stepG = !!(steps.grammar || (actorSummary?.prog?.verbsBatch > 0));
  const stepQ = !!(steps.quiz || (actorSummary?.prog?.pollsAnswered >= 2));

  if (hasPhoto) shortDone.push('📸 письменное ДЗ в тетради (проверено)');
  else shortLeft.push('📸 письменное ДЗ в тетради (нет фото)');

  if (stepW) shortDone.push('🔤 слова урока');
  else shortLeft.push('🔤 слова урока');

  if (stepG) shortDone.push('📖 разбор правила');
  else shortLeft.push('📖 разбор правила');

  if (stepQ) shortDone.push('📝 мини-тест');
  else shortLeft.push('📝 мини-тест');

  return {
    doneStr: shortDone.length > 0 ? shortDone.join(', ') : 'пока не приступал(а)',
    leftStr: shortLeft.length > 0 ? shortLeft.join(', ') : 'всё выполнено на 100%!'
  };
}

function buildParentLessonHwBreakdownBot(st, targetLesson, headerLabel = 'Выполнение прошлого ДЗ к уроку') {
  if (!st || !targetLesson || !lessonHadAssignedHwBot(targetLesson.homework || '')) return '';
  const sum = getHwCompletionSummary(st, targetLesson);
  const dStr = targetLesson.date
    ? new Date(targetLesson.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'long' })
    : '';
  const topicShort = ((targetLesson.topic || 'Урок').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 55);
  const titleCtx = dStr ? ` (${dStr} — «${topicShort}»)` : ` («${topicShort}»)`;

  if (sum.arinaSummary && sum.matveySummary) {
    const a = sum.arinaSummary;
    const m = sum.matveySummary;
    const aFmt = formatCompactDoneAndLeftForParentBot(a);
    const mFmt = formatCompactDoneAndLeftForParentBot(m);
    const aBadge = a.canSubmit ? '✅ сдано' : (a.pct > 0 ? '⏳ частично' : '❌ не сдано');
    const mBadge = m.canSubmit ? '✅ сдано' : (m.pct > 0 ? '⏳ частично' : '❌ не сдано');
    return (
      `📊 *${headerLabel}${titleCtx} — общий прогресс ${sum.pct}%:*\n` +
      `• *👧 Арина — ${a.pct}% (${aBadge}):*\n` +
      `   ✅ Сделано: ${aFmt.doneStr}\n` +
      `   ⏳ Не сделано: ${aFmt.leftStr}\n` +
      `• *👦 Матвей — ${m.pct}% (${mBadge}):*\n` +
      `   ✅ Сделано: ${mFmt.doneStr}\n` +
      `   ⏳ Не сделано: ${mFmt.leftStr}`
    );
  }

  const fmt = formatCompactDoneAndLeftForParentBot(sum);
  const statusBadge = sum.canSubmit ? '✅ сдано полностью' : (sum.pct > 0 ? '⚠️ выполнено частично' : '❌ не выполнено');
  return (
    `📊 *${headerLabel}${titleCtx}: ${sum.pct}% (${statusBadge})*\n` +
    `• *Что сделано:* ${fmt.doneStr}\n` +
    `• *Что не сделано:* ${fmt.leftStr}`
  );
}

function formatStreakLineForParentBot(st, doss = null) {
  const info = getActorStreakAndShieldsBot(st, doss);
  if (info.isGroup && info.childMap) {
    return `🔥 *Серия сданных ДЗ подряд:* 👧 Арина — *${info.childMap.АРИНА.streak}* (🛡️ ${info.childMap.АРИНА.shields}/3) | 👦 Матвей — *${info.childMap.МАТВЕЙ.streak}* (🛡️ ${info.childMap.МАТВЕЙ.shields}/3)`;
  }
  return `🔥 *Серия сданных ДЗ подряд:* *${info.streak || 0}* (защита: 🛡️ ${info.shields ?? 1}/3)`;
}

async function sendParentLessonReportBot(st, lesson) {
  if (!st) return { sent: false, reason: 'no_student' };
  const doss = parseStudentDossierBot(st);
  const parentIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
  if (parentIds.length === 0) return { sent: false, reason: 'no_parent_tg_id' };
  const rawHw = cleanHomeworkTextBot(lesson?.homework || '');
  const cleanVocab = cleanVocabularyBot(doss.vocab || '');
  const stNameWith = formatStudentNameWithBot(st.name);
  const dateStr = lesson?.date ? new Date(lesson.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'long' }) : 'сегодня';
  const greeting = getParentGreetingBot(st, doss);

  // Определяем статус ДЗ для родителя: если по текущему уроку уже есть прогресс (>0% или фото) — показываем его;
  // иначе (отчёт отправляется сразу после урока) показываем итог выполнения ПРОШЛОГО ДЗ к сегодняшнему занятию!
  let hwStatsBlock = '';
  const curSum = lesson ? getHwCompletionSummary(st, lesson) : null;
  if (curSum && (curSum.pct > 0 || curSum.hasNotebookPhoto || (curSum.arinaSummary && (curSum.arinaSummary.pct > 0 || curSum.matveySummary.pct > 0)))) {
    hwStatsBlock = buildParentLessonHwBreakdownBot(st, lesson, 'Выполнение ДЗ по уроку');
  } else {
    const { data: prevConducted, error: previousLessonsError } = await db.from('lessons')
      .select('id, date, topic, homework, status')
      .eq('student_id', st.id)
      .eq('status', 'Проведен')
      .order('date', { ascending: false })
      .limit(10);
    const curLsTime = lesson?.date ? new Date(lesson.date).getTime() : Date.now();
    const prevHwLs = (prevConducted || []).find(l =>
      (!lesson?.id || String(l.id) !== String(lesson.id)) &&
      (curLsTime - new Date(l.date).getTime() >= 6 * 3600 * 1000) &&
      lessonHadAssignedHwBot(l.homework || '')
    );
    if (prevHwLs) {
      hwStatsBlock = buildParentLessonHwBreakdownBot(st, prevHwLs, 'Как выполнено прошлое ДЗ к уроку');
    }
  }
  const streakLine = formatStreakLineForParentBot(st, doss);
  
  // Check if a pre-approved custom report was provided by the teacher
  let aiReport = '';
  const customRepMatch = (lesson?.homework || '').match(/\[КАСТОМНЫЙ_ОТЧЕТ\]:([\s\S]*?)\[\/КАСТОМНЫЙ_ОТЧЕТ\]/) || (lesson?.homework || '').match(/\[ОТЧЕТ_РОДИТЕЛЮ\]:([\s\S]*?)\[\/ОТЧЕТ_РОДИТЕЛЮ\]/);
  if (customRepMatch && customRepMatch[1].trim()) {
    aiReport = cleanHomeworkTextBot(customRepMatch[1].trim());
  }

  const freshParentErrors = formatFreshErrorsForParentBot(doss.errors);
  const dayIntro = (!dateStr || dateStr === 'сегодня')
    ? `Сегодня провели занятие по английскому с *${stNameWith}*.`
    : `Сегодня (${dateStr}) провели занятие по английскому с *${stNameWith}*.`;

  if (!aiReport) {
    const prompt = `Ты — вежливый преподаватель английского языка Игорь. Составь КОРОТКИЙ (до 550 символов) структурированный отчёт для родителя ученика ${st.name} (${st.grade || ''}) по итогам проведённого урока (${dateStr}).\nОбращение строго: "${greeting}" (НИКОГДА не обращайся к родителю по имени ребёнка!).\nТема урока: "${lesson?.topic || 'Практика английского по программе'}".\nАктивный словарь: "${cleanVocab || 'по теме урока'}".\nСвежие зоны роста (только актуальное; если пусто — напиши, что прошлые ошибки успешно закрыты и закрепляем тему урока): "${freshParentErrors || 'прошлые ошибки отработаны, закрепляем новую тему урока'}".\nНовое домашнее задание (краткий контекст, НЕ копируй его целиком и НЕ пиши "Привет, ${st.name}"): "${rawHw ? rawHw.slice(0, 300) : 'повторить лексику урока'}".\nСтруктура: 1) ${greeting} + ${dayIntro.replace(/\*/g, '')} 2) 📚 Тема урока. 3) ✅ Что получилось хорошо. 4) 🎯 Над чем работаем / закрепление. 5) 📌 Новое ДЗ (1-2 строки: 10-15 минут, слова/тест в боте + письменное задание в тетради с фото). НЕ пиши блок статистики прошлого ДЗ и стрика — система добавит точные цифры автоматически!`;
    try {
      const planRes = await executeFunctionCall('generate_lesson_plan', { prompt });
      aiReport = (planRes.generated_plan || '').replace(/\n*Спасибо за поддержку!.*$/is, '').trim();
    } catch (e) {}
  }

  if (!aiReport) {
    const lines = [
      greeting,
      dayIntro,
      '',
      `📚 *Тема урока:* ${lesson?.topic || 'Практика и разбор правил'}`,
      `✅ *Что получилось хорошо:* активно поработали по теме урока, потренировали ключевую лексику и разговорную практику.`
    ];
    if (freshParentErrors) {
      lines.push(`🎯 *Над чем продолжаем работать:* ${freshParentErrors}`);
    } else {
      lines.push(`🎯 *Закрепление:* прошлые сложные моменты успешно отработаны, закрепляем новую тему на практике.`);
    }
    if (rawHw) {
      lines.push(`📌 *Новое домашнее задание:* короткая практика на 10–15 минут (слова и мини-тест в боте + письменное задание в тетради с фотоотчётом).`);
    }
    aiReport = lines.join('\n');
  }

  // Гарантируем, что в КАЖДОМ отчёте родителю есть точный процент ДЗ, что сделано и что не сделано!
  if (hwStatsBlock && !/Что сделано:|Сделано:/i.test(aiReport)) {
    aiReport = aiReport.replace(/\n*Спасибо за поддержку!.*$/is, '').trim();
    aiReport += `\n\n${hwStatsBlock}`;
  }
  if (!/Серия (?:выполненных|сданных|активности)/i.test(aiReport)) {
    aiReport = aiReport.replace(/\n*Спасибо за поддержку!.*$/is, '').trim();
    aiReport += `\n${streakLine}`;
  }
  if (!/Спасибо за поддержку/i.test(aiReport)) {
    aiReport += `\n\nСпасибо за поддержку! 🌟`;
  }
  const kb = buildParentKeyboard(st.id);
  try {
    for (const pid of parentIds) {
      const personalGreeting = getParentGreetingBot(st, doss, pid);
      const personalReport = /^Здравствуйте[^\n]*/m.test(aiReport)
        ? aiReport.replace(/^Здравствуйте[^\n]*/m, personalGreeting)
        : `${personalGreeting}\n${aiReport}`;
      await sendCleanMessage(pid, personalReport, { reply_markup: { inline_keyboard: kb } });
    }

    // Duplicate exact copy to teacher/admin so teacher sees word-for-word what parent sees
    const adminId = CHAT_ID || ADMIN_CHAT_ID;
    if (adminId && !parentIds.includes(String(adminId))) {
      try {
        const adminRepHeader = `👀 *[Копия для преподавателя — так это видит родитель ${st.name} в Telegram]:*\n\n`;
        await sendCleanMessage(adminId, adminRepHeader + aiReport, { reply_markup: { inline_keyboard: kb } });
      } catch (err) {
        console.warn('Teacher parent copy error:', err.message);
      }
    }

    return { sent: true };
  } catch (e) {
    return { sent: false, reason: e.message };
  }
}



function resolveStudentActor(st, chatIdOrUserId = null, fromUser = null) {
  const uid = String(chatIdOrUserId || fromUser?.id || '').trim();
  const fName = String(fromUser?.first_name || '').trim();
  const stName = st?.name || 'Ученик';
  const isVoroniny = stName.toLowerCase().includes('арина') && stName.toLowerCase().includes('матвей');

  if (isVoroniny || uid === '7739392171' || uid === '8016114061') {
    if (uid === '7739392171' || /arin|арин/i.test(fName)) {
      return {
        actorId: '7739392171',
        tagKey: 'АРИНА',
        shortName: 'Арина',
        name: 'Арина',
        fullName: 'Арина Воронина',
        icon: '👧',
        displayLabel: '👧 Арина Воронина (группа: Арина и Матвей Воронины)',
        isGroup: true
      };
    }
    if (uid === '8016114061' || /matvey|матвей|voronin/i.test(fName)) {
      return {
        actorId: '8016114061',
        tagKey: 'МАТВЕЙ',
        shortName: 'Матвей',
        name: 'Матвей',
        fullName: 'Матвей Воронин',
        icon: '👦',
        displayLabel: '👦 Матвей Воронин (группа: Арина и Матвей Воронины)',
        isGroup: true
      };
    }
  }

  const doss = st ? parseStudentDossierBot(st) : {};
  const tgIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
  if (tgIds.length > 1 && fName) {
    const cleanTag = fName.toUpperCase().replace(/[^A-ZА-ЯЁ0-9]/gi, '').slice(0, 12) || uid;
    return {
      actorId: uid || String(st?.id || 'curr'),
      tagKey: cleanTag,
      shortName: fName,
      name: fName,
      fullName: `${fName} (${stName})`,
      icon: '👤',
      displayLabel: `👤 ${fName} (группа: ${stName})`,
      isGroup: true
    };
  }

  return {
    actorId: uid || String(st?.id || 'curr'),
    tagKey: '',
    shortName: stName,
    name: stName,
    fullName: stName,
    icon: '👤',
    displayLabel: stName,
    isGroup: isVoroniny
  };
}

async function getLatestLessonWithMaterials(studentId) {
  if (!studentId) return null;
  const [{ data: recentLessons }, { data: allLessonTopics }] = await Promise.all([
    db.from('lessons')
      .select('*')
      .eq('student_id', studentId)
      .order('date', { ascending: false })
      .limit(8),
    db.from('lessons')
      .select('id, date, topic, status')
      .eq('student_id', studentId)
      .eq('status', 'Проведен')
      .order('date', { ascending: false })
      .limit(100)
  ]);

  if (!recentLessons || recentLessons.length === 0) return null;

  // Приоритет активного урока: самый свежий проведенный урок (или самый свежий урок с темой/ДЗ),
  // чтобы никогда не возвращать старый урок 2-недельной давности со старым статусом [ДЗ_СДАНО]!
  const conducted = recentLessons.filter(l => l.status === 'Проведен');
  const primary = conducted.find(l => (l.topic && l.topic.trim()) || (l.homework && l.homework.trim()))
    || conducted[0]
    || recentLessons[0];

  const topicsList = [];
  let bestScenario = '';
  let bestPresentation = '';
  let bestMaterials = '';
  let bestDebrief = '';
  let bestCleanHw = '';
  let bestPresText = '';

  const searchPool = conducted.length > 0 ? conducted : recentLessons;
  for (const l of searchPool) {
    if (l.topic && l.topic.trim() && !topicsList.includes(l.topic.trim())) {
      topicsList.push(l.topic.trim());
    }
    const hwRaw = l.homework || '';
    if (!bestScenario) {
      const sc = extractLessonScenario(hwRaw);
      if (sc) bestScenario = sc;
    }
    if (!bestPresText) {
      const pt = extractPresentationText(hwRaw);
      if (pt) bestPresText = pt;
    }
    if (!bestPresentation) {
      const prMatch = hwRaw.match(/\[ПРЕЗЕНТАЦИЯ\]:([\s\S]*?)\[\/ПРЕЗЕНТАЦИЯ\]/);
      if (prMatch && prMatch[1] && !prMatch[1].trim().startsWith('data:application/pdf')) {
        bestPresentation = prMatch[1].trim();
      }
    }
    if (!bestMaterials) {
      const matParts = hwRaw.split(/\\?n?\[МАТЕРИАЛЫ\]:/);
      if (matParts.length > 1 && matParts[1].trim()) {
        bestMaterials = matParts[1].trim();
      }
    }
    if (!bestDebrief) {
      const dbMatch = hwRaw.match(/\[ДЕБРИФИНГ\]:([\s\S]*?)\[\/ДЕБРИФИНГ\]/);
      if (dbMatch && dbMatch[1].trim()) bestDebrief = dbMatch[1].trim();
    }
    if (!bestCleanHw) {
      const stripped = cleanHomeworkTextBot(hwRaw);
      if (stripped.length > 10) bestCleanHw = stripped;
    }
  }

  // Собираем ПОЛНУЮ хронологию всех прошлых проведённых уроков ученика (за всё время обучения, без обрезки до 6 уроков!)
  const fullConductedMeta = (allLessonTopics && allLessonTopics.length > 0) ? allLessonTopics : conducted;
  const historyLines = fullConductedMeta.map(l => {
    const dStr = new Date(l.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' });
    return `- ${dStr}: ${l.topic || 'Практика'}`;
  }).join('\n');

  primary._mergedTopic = (primary.topic && primary.topic.trim()) || topicsList[0] || 'English';
  primary._mergedScenario = extractLessonScenario(primary.homework || '') || bestScenario;
  primary._mergedPresText = extractPresentationText(primary.homework || '') || bestPresText;
  primary._mergedPresentation = bestPresentation;
  primary._mergedMaterials = bestMaterials;
  primary._mergedDebrief = bestDebrief;
  primary._mergedCleanHw = bestCleanHw;
  primary._historySummary = historyLines;
  return primary;
}

function extractAllLessonMaterials(lesson, st) {
  const doss = st ? parseStudentDossierBot(st) : {};
  const topic = lesson?._mergedTopic || lesson?.topic || 'Практика английского по программе';
  const scenario = lesson?._mergedScenario || extractLessonScenario(lesson?.homework || '');
  const presText = lesson?._mergedPresText || extractPresentationText(lesson?.homework || '');
  const materials = lesson?._mergedMaterials || '';
  const debrief = lesson?._mergedDebrief || '';
  const cleanHw = lesson?._mergedCleanHw || '';
  const historySummary = lesson?._historySummary || '';
  const warmupErrors = extractHwWarmupErrorsFromDossier(doss);

  let block = `📚 ТЕМА ТЕКУЩЕГО УРОКА: "${topic}"\n`;
  if (doss.unit) block += `📖 УЧЕБНИК / ПРОГРАММА: ${doss.unit}\n`;
  if (doss.interests) block += `🎯 ИНТЕРЕСЫ И ПЕРСОНАЖИ УЧЕНИКА: ${doss.interests}\n`;
  if (scenario) block += `📋 КОНСПЕКТ И СЦЕНАРИЙ УРОКА (ИЗ PERPLEXITY):\n${scenario}\n`;
  if (presText && (!scenario || !scenario.includes(presText.slice(0, 100)))) {
    block += `📑 СЛАЙДЫ, ЛЕКСИКА И ПРАВИЛА ИЗ ПРЕЗЕНТАЦИИ УРОКА:\n${presText}\n`;
  }
  if (cleanHw) block += `📌 ЗАДАННОЕ ДЗ ПО УРОКУ:\n${cleanHw.slice(0, 2200)}\n`;
  if (materials) block += `📎 ДОП. МАТЕРИАЛЫ УРОКА:\n${materials.slice(0, 1500)}\n`;
  if (debrief) block += `📝 ЗАМЕТКИ ПРЕПОДАВАТЕЛЯ ПО УРОКУ:\n${debrief.slice(0, 1000)}\n`;
  if (doss.vocab) block += `🔤 АКТИВНЫЙ СЛОВАРЬ УЧЕНИКА:\n${doss.vocab}\n`;
  if (doss.errors || warmupErrors) block += `⚠️ СЛАБЫЕ МЕСТА И ОШИБКИ УЧЕНИКА (на отработку):\n${[doss.errors, warmupErrors].filter(Boolean).join(' | ')}\n`;
  if (historySummary) block += `⏪ ИСТОРИЯ ПРОШЛЫХ УРОКОВ УЧЕНИКА:\n${historySummary}\n`;
  return block.trim();
}

const academicGrammarCache = new Map();

function identifyAcademicGrammarUrls(queryText = '') {
  const q = String(queryText || '').toLowerCase();
  const candidates = [];
  const add = (sourceName, url) => {
    if (!candidates.some(c => c.url === url)) candidates.push({ sourceName, url });
  };

  if (/present\s*perfect\s*continuous|present\s*perfect\s*progressive/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/b1-b2-grammar/present-perfect-simple-and-continuous');
    add('Perfect English Grammar', 'https://www.perfect-english-grammar.com/present-perfect-continuous-use.html');
  }
  if (/present\s*perfect/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/present-perfect');
    add('Perfect English Grammar', 'https://www.perfect-english-grammar.com/present-perfect-use.html');
  }
  if (/past\s*simple|прошедш/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/past-simple');
    add('Perfect English Grammar', 'https://www.perfect-english-grammar.com/past-simple-use.html');
  }
  if (/past\s*continuous|past\s*progressive/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/past-continuous');
    add('Perfect English Grammar', 'https://www.perfect-english-grammar.com/past-continuous-use.html');
  }
  if (/present\s*continuous|present\s*progressive/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/present-continuous');
    add('Perfect English Grammar', 'https://www.perfect-english-grammar.com/present-continuous-use.html');
  }
  if (/present\s*simple/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/present-simple');
    add('Perfect English Grammar', 'https://www.perfect-english-grammar.com/present-simple-use.html');
  }
  if (/future|going\s*to|\bwill\b|будущ/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/talking-about-the-future');
    add('Perfect English Grammar', 'https://www.perfect-english-grammar.com/will-or-be-going-to.html');
  }
  if (/compar|superlat|степен|сравнен/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/comparative-and-superlative-adjectives');
    add('Perfect English Grammar', 'https://www.perfect-english-grammar.com/comparative-adjectives.html');
  }
  if (/possess|pronoun|whose|местоимен|притяжательн|'s\b/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/possessives-nouns');
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/possessives-adjectives');
  }
  if (/article|артикл|\bthe\b/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/a1-a2-grammar/articles-a-an-the');
    add('Perfect English Grammar', 'https://www.perfect-english-grammar.com/a-an-the.html');
  }
  if (/modal|must|have\s*to|should|can|could|may|might|модальн/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/modal-verbs');
  }
  if (/passive|страдательн|пассив/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/active-and-passive-voice');
  }
  if (/conditional|условн/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/b1-b2-grammar/conditionals-zero-first-and-second');
  }
  if (/preposition|предлог/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/a1-a2-grammar/prepositions-of-time-at-in-on');
  }
  if (/countable|uncountable|much|many|some|any|исчисл/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/a1-a2-grammar/nouns-countable-and-uncountable');
  }
  if (/used\s*to/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/b1-b2-grammar/past-habits-used-to-would-and-the-past-simple');
  }
  if (/irregular|неправильн|глагол/.test(q)) {
    add('British Council Grammar', 'https://learnenglish.britishcouncil.org/grammar/english-grammar-reference/irregular-verbs');
  }
  if (/shopping|магазин|покупк/.test(q)) {
    add('British Council LearnEnglish', 'https://learnenglish.britishcouncil.org/skills/speaking/a2-speaking/shopping-clothes');
  }
  return candidates;
}

async function fetchCleanAcademicPage(url, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9,ru;q=0.8'
      }
    });
    if (!resp.ok) return '';
    const html = await resp.text();
    const $ = cheerio.load(html);
    $('script, style, nav, header, footer, aside, noscript, iframe, .cookie, .cookies, .advertisement, .ads, .menu, .breadcrumb, .sidebar, #sidebar, .comments').remove();
    const mainSelectors = ['main', 'article', '.field--name-body', '.entry-content', '.post-content', '#main-content', '.content', 'body'];
    let extracted = '';
    for (const sel of mainSelectors) {
      const txt = $(sel).first().text();
      if (txt && txt.trim().length > 250) {
        extracted = txt;
        break;
      }
    }
    if (!extracted) extracted = $('body').text() || '';
    return extracted
      .replace(/\r/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
      .trim()
      .slice(0, 3200);
  } catch (e) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function searchAcademicGrammarWeb(queryText) {
  const cleanQ = String(queryText || '').replace(/[^\w\sа-яА-ЯёЁ'-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
  if (!cleanQ) return null;
  const searchQuery = `(${cleanQ}) english grammar rules site:learnenglish.britishcouncil.org OR site:perfect-english-grammar.com OR site:dictionary.cambridge.org OR site:oxfordlearnersdictionaries.com`;
  const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(searchQuery)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const resp = await fetch(ddgUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    const $ = cheerio.load(html);
    const links = [];
    $('a.result__a, a.result__url').each((_, el) => {
      let href = $(el).attr('href') || '';
      if (href.includes('uddg=')) {
        try {
          const u = new URL('https://duckduckgo.com' + href);
          href = u.searchParams.get('uddg') || href;
        } catch (_) {}
      }
      if (href.startsWith('http') && /(britishcouncil\.org|perfect-english-grammar\.com|cambridge\.org|oxfordlearnersdictionaries\.com|bbc\.co\.uk)/i.test(href)) {
        if (!links.includes(href)) links.push(href);
      }
    });
    for (const url of links.slice(0, 2)) {
      const excerpt = await fetchCleanAcademicPage(url, 4000);
      if (excerpt && excerpt.length > 250) {
        const sourceName = url.includes('britishcouncil')
          ? 'British Council Grammar'
          : (url.includes('cambridge')
              ? 'Cambridge Dictionary Grammar'
              : (url.includes('oxford') ? "Oxford Learner's Grammar" : 'Perfect English Grammar'));
        return { sourceName, url, excerpt };
      }
    }
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
  return null;
}

async function fetchAcademicGrammarReference(topicQuery = '', extraContext = '') {
  const combined = `${topicQuery || ''} ${extraContext || ''}`.trim();
  const cacheKey = combined.toLowerCase().slice(0, 120);
  if (!cacheKey) return null;

  const cached = academicGrammarCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < 24 * 60 * 60 * 1000) {
    return cached.data;
  }

  let result = null;
  const directCandidates = identifyAcademicGrammarUrls(combined);
  for (const cand of directCandidates.slice(0, 2)) {
    const excerpt = await fetchCleanAcademicPage(cand.url, 4000);
    if (excerpt && excerpt.length > 250) {
      result = { sourceName: cand.sourceName, url: cand.url, excerpt };
      break;
    }
  }

  if (!result) {
    result = await searchAcademicGrammarWeb(topicQuery || combined);
  }

  if (result) {
    academicGrammarCache.set(cacheKey, { ts: Date.now(), data: result });
  }
  return result;
}

async function generateFullAcademicRuleExplanation(st, actor, lastLs, studentQuestion = '', focusHint = '') {
  const materialsText = extractAllLessonMaterials(lastLs, st);
  const topicText = lastLs?.topic || lastLs?._mergedTopic || 'English Grammar';
  const academicRef = await fetchAcademicGrammarReference(
    `${topicText} ${focusHint} ${studentQuestion}`,
    materialsText.slice(0, 600)
  ).catch(() => null);

  const academicBlock = academicRef
    ? `\nМИРОВОЙ АКАДЕМИЧЕСКИЙ ИСТОЧНИК (${academicRef.sourceName}, ${academicRef.url}):\n"""\n${academicRef.excerpt.slice(0, 2600)}\n"""\nВАЖНО: В презентации урока правило могло быть дано кратко. Обязательно дополни его ПОЛНЫМИ академическими деталями из этого пособия и мировой грамматики (все случаи употребления, исключения, правила правописания окончаний/форм глагола, разница со смежными темами), но переложи это простым и понятным ребёнку языком!\n`
    : `\nВАЖНО: В презентации урока правило могло быть дано кратко. Обязательно опирайся на ПОЛНУЮ мировую академическую грамматику (уровня Cambridge / Oxford / British Council): раскрой ВСЕ случаи употребления, исключения, правописание окончаний/форм и отличия от смежных времён/правил, но объясни это простым и понятным ребёнку языком!\n`;

  const prompt = `Ты — добрый, харизматичный и эрудированный детский преподаватель английского языка для ученика ${actor.name} (${st.grade || '4-6 класс'}).
Тема урока: "${topicText}".
${focusHint ? `Грамматический фокус: ${focusHint}.\n` : ''}${studentQuestion ? `Конкретный вопрос ученика: "${studentQuestion}".\n` : ''}
Материалы урока (слайды презентации, конспект и типичные ошибки ученика):
"""
${materialsText.slice(0, 60000)}
"""
${academicBlock}
ТВОЯ ЗАДАЧА — рассказать ребёнку правило ПОЛНОСТЬЮ (как в хорошем учебнике, без пробелов!), но живо, структурно и «на пальцах»:
1. 🧠 ПОЛНАЯ СУТЬ ПРАВИЛА И КОГДА ОНО РАБОТАЕТ:
   - Объясни простыми словами все основные случаи употребления правила (и когда его НЕЛЬЗЯ путать с другими правилами).
   - Перечисли слова-маячки (если они есть для этой темы) и где они стоят в предложении.
2. 📐 ПОЛНАЯ ШПАРГАЛКА-ФОРМУЛА (+ / - / ? / краткие ответы):
   - Наглядно покажи, как строятся утверждения (+), отрицания (-) и вопросы (?).
   - Укажи важные правила написания (например: -s/-es, -ed, удвоение согласной, V3, притяжательное 's / s' и т.п., если относится к теме).
3. ⚠️ ИСКЛЮЧЕНИЯ И ГЛАВНЫЕ ЛОВУШКИ:
   - На чём чаще всего ловятся ребята (включая ошибки из досье этого ученика) и как легко это запомнить.
4. 🇬🇧 3 ПРИМЕРА ИЗ НАШЕГО УРОКА (с переводом на русский и коротким пояснением, почему именно так):
   1) [Английское предложение] — [Перевод] ([почему так])
   2) [Английское предложение] — [Перевод] ([почему так])
   3) [Английское предложение] — [Перевод] ([почему так])
5. 🎯 МИНИ-ПРОВЕРКА НА 10 СЕКУНД: попроси ${actor.name} перевести или исправить 1 короткое предложение прямо в ответном сообщении в чате!

ПРАВИЛА ОФОРМЛЕНИЯ (СТРОГО):
- КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО использовать звездочки markdown (** или *)!
- Пиши чистым, структурным текстом с эмодзи и удобными отступами (до 2400 символов, чтобы всё было удобно читать в Telegram)!`;

  const genRes = await executeFunctionCall('generate_lesson_plan', { prompt });
  let ruleText = genRes.generated_plan || `Повтори материалы урока «${topicText}» и попробуй составить свой пример!`;
  if (academicRef) {
    ruleText += `\n\n📚 Источник академической базы: ${academicRef.sourceName}`;
  }
  return { ruleText, academicRef };
}

const studentPracticeProgress = {};
function getPracticeProgress(studentId, lessonId, actorTagKey = '') {
  const suffix = actorTagKey ? `_${actorTagKey}` : '';
  const key = `${studentId}_${lessonId || 'curr'}${suffix}`;
  if (!studentPracticeProgress[key]) {
    studentPracticeProgress[key] = {
      updatedAt: Date.now(),
      wordsBatch: 0,
      verbsBatch: 0,
      quizRound: 0,
      seenWords: [],
      seenVerbs: [],
      knownWords: [],
      userScores: {},
      pollsAnswered: 0,
      pollsCorrect: 0,
      cardsKnown: 0,
      photoSubmitted: false,
      photoFileId: null,
      photoFeedback: '',
      completedSteps: {
        words: false,      // +20% (Слова урока или Флеш-карточки)
        grammar: false,    // +20% (Правило / Глаголы / Мини-игра)
        quiz: false,       // +20% (Тестик из 3 вопросов или мини-квиз)
        written: false     // +55..75% (Письменное задание в тетради по ФОТО — обязательно для разблокировки сдачи!)
      }
    };
  }
  return studentPracticeProgress[key];
}

function snapshotPracticeProgressBot(progress) {
  return JSON.parse(JSON.stringify(progress || {}));
}

function restorePracticeProgressBot(progress, snapshot) {
  if (!progress || !snapshot) return;
  for (const key of Object.keys(progress)) delete progress[key];
  Object.assign(progress, JSON.parse(JSON.stringify(snapshot)));
}

async function commitPracticeProgressBot(st, lesson, actor, progress, snapshot, chatId, fromUser, options = {}) {
  let summary = getHwCompletionSummary(st, lesson, chatId, fromUser);
  if (!lesson || !lesson.id) {
    restorePracticeProgressBot(progress, snapshot);
    return { saved: false, summary: getHwCompletionSummary(st, lesson, chatId, fromUser) };
  }
  const saved = await persistHwProgressPercent(lesson, summary.pct, actor, st, options);
  if (!saved) {
    restorePracticeProgressBot(progress, snapshot);
    summary = getHwCompletionSummary(st, lesson, chatId, fromUser);
    console.error('Interactive homework progress rolled back because database persistence failed');
  }
  return { saved, summary };
}
function computeSingleActorHwSummary(st, lesson, actor) {
  const tagKey = actor?.tagKey || '';
  const prog = getPracticeProgress(st?.id, lesson?.id, tagKey);
  const hwRaw = lesson?.homework || '';

  const photoTag = tagKey ? `[ФОТО_ДЗ_СДАНО_${tagKey}]` : '[ФОТО_ДЗ_СДАНО]';
  const fileTagRegex = new RegExp(`\\[ФОТО_ФАЙЛ_${tagKey || 'ДЗ'}:([^\\]]+)\\]`);
  const fileMatch = hwRaw.match(fileTagRegex) || (!tagKey ? hwRaw.match(/\[ФОТО_ФАЙЛ_ДЗ:([^\]]+)\]/) : null);
  if (fileMatch && fileMatch[1] && !prog.photoFileId) {
    prog.photoFileId = fileMatch[1].trim();
  }

  const fbTagName = `ОС_ПО_ФОТО_${tagKey || 'ДЗ'}`;
  const fbMatch = hwRaw.match(new RegExp(`\\[${fbTagName}\\]:([\\s\\S]*?)\\[\\/${fbTagName}\\]`));
  if (fbMatch && fbMatch[1] && !prog.photoFeedback) {
    prog.photoFeedback = fbMatch[1].trim();
  }

  const stepsTagName = `ШАГИ_${tagKey || 'ДЗ'}`;
  const stepsMatch = hwRaw.match(new RegExp(`\\[${stepsTagName}:([A-Z,]+)\\]`));
  if (stepsMatch && stepsMatch[1]) {
    const codes = stepsMatch[1].split(',');
    if (codes.includes('W')) prog.completedSteps.words = true;
    if (codes.includes('G')) prog.completedSteps.grammar = true;
    if (codes.includes('Q')) prog.completedSteps.quiz = true;
    if (codes.includes('P')) {
      prog.photoSubmitted = true;
      prog.completedSteps.written = true;
    }
  }

  const hasPersistedPhoto = !!(
    prog.photoSubmitted ||
    hwRaw.includes(photoTag) ||
    (!tagKey && hwRaw.includes('[ФОТО_ДЗ_СДАНО]')) ||
    (tagKey && hwRaw.includes(`[ДЗ_ПРОВЕРЕНО_${tagKey}]`)) ||
    hwRaw.includes('[ДЗ_ПРОВЕРЕНО]')
  );

  if (hasPersistedPhoto) {
    prog.photoSubmitted = true;
    prog.completedSteps.written = true;
  }

  const wasAlreadyAccepted = tagKey
    ? (hwRaw.includes(`[ДЗ_ПРОВЕРЕНО_${tagKey}]`) || hwRaw.includes(`[ДЗ_СДАНО_${tagKey}]`) || hwRaw.includes('[ДЗ_ПРОВЕРЕНО]'))
    : (hwRaw.includes('[ДЗ_ПРОВЕРЕНО]') || hwRaw.includes('[ДЗ_СДАНО]'));

  if ((tagKey && hwRaw.includes(`[ДЗ_ПРОВЕРЕНО_${tagKey}]`)) || hwRaw.includes('[ДЗ_ПРОВЕРЕНО]')) {
    prog.completedSteps.written = true;
    prog.completedSteps.words = true;
    prog.completedSteps.grammar = true;
    prog.completedSteps.quiz = true;
    prog.photoSubmitted = true;
  }

  // Восстанавливаем выполненные блоки для прошлых уроков, где был сохранён только процент без тега [ШАГИ_...]
  const savedPctMatch = tagKey
    ? hwRaw.match(new RegExp(`\\[ПРОГРЕСС_${tagKey}:(\\d+)%\\]`))
    : hwRaw.match(/\[ПРОГРЕСС_ДЗ:(\d+)%\]/);
  const savedRawPct = savedPctMatch ? (parseInt(savedPctMatch[1], 10) || 0) : 0;
  if (!stepsMatch && savedRawPct > 0) {
    const interactiveRemainder = hasPersistedPhoto ? Math.max(0, savedRawPct >= 100 ? 60 : (savedRawPct >= 95 ? 40 : (savedRawPct >= 75 && wasAlreadyAccepted ? 20 : 0))) : Math.min(60, savedRawPct);
    if (interactiveRemainder >= 20 && !prog.completedSteps.words && !prog.completedSteps.grammar && !prog.completedSteps.quiz) {
      prog.completedSteps.words = true;
    }
    if (interactiveRemainder >= 40 && !(prog.completedSteps.words && prog.completedSteps.grammar)) {
      prog.completedSteps.words = true;
      prog.completedSteps.grammar = true;
    }
    if (interactiveRemainder >= 60) {
      prog.completedSteps.words = true;
      prog.completedSteps.grammar = true;
      prog.completedSteps.quiz = true;
    }
  }

  const stepWords = !!(prog.completedSteps.words || prog.wordsBatch > 0 || prog.cardsKnown >= 2);
  const stepGrammar = !!(prog.completedSteps.grammar || prog.verbsBatch > 0);
  const stepQuiz = !!(prog.completedSteps.quiz || prog.pollsAnswered >= 2);
  const hasNotebookPhoto = !!(prog.photoSubmitted);

  // ЧЕСТНАЯ ПРОЗРАЧНАЯ ФОРМУЛА ПРОГРЕССА ДЗ:
  // • 3 интерактивных блока в боте (Слова +20%, Правило/Игра +20%, Тестик +20%) = максимум 60% без тетради (сдача закрыта).
  // • Проверенное фото рукописного ДЗ в тетради = +55%:
  //   - только фото без бота = 55% (нужно пройти хотя бы 1 блок на 2 минуты, чтобы набрать 75%);
  //   - фото + 1 блок = 75% (открывается сдача ✅);
  //   - фото + 2 блока = 95% ✅;
  //   - фото + все 3 блока = 100% ✅.
  let pct = 0;
  if (stepWords) pct += 20;
  if (stepGrammar) pct += 20;
  if (stepQuiz) pct += 20;
  if (hasNotebookPhoto) {
    pct += 55;
    if (wasAlreadyAccepted && pct < 75) pct = 75;
  }

  if (savedRawPct > pct) {
    if (hasNotebookPhoto && wasAlreadyAccepted) pct = savedRawPct;
    else if (!hasNotebookPhoto) pct = Math.min(60, savedRawPct);
  }
  if (hwRaw.includes('[ДЗ_ПРОВЕРЕНО]')) pct = 100;
  if (pct > 100) pct = 100;

  const doneList = [];
  const leftList = [];

  if (hasNotebookPhoto) {
    doneList.push('📸 Письменное ДЗ в тетради (+55%, фото проверено ботом ✅)');
  } else {
    leftList.push('📸 ОБЯЗАТЕЛЬНО: Выполнить письменное задание с карточки в тетради от руки и прислать фото (+55%)');
  }

  if (stepWords) {
    doneList.push(`🔤 Слова урока / Флеш-карточки (+20%, слов: ${prog.seenWords.length || prog.cardsKnown || 5})`);
  } else {
    leftList.push('🔤 Нажать «5 слов урока» или пройти «Флеш-карточки» (+20%)');
  }

  if (stepGrammar) {
    doneList.push('📖 Разбор правила / Глаголы / Мини-игра (+20%)');
  } else {
    leftList.push('📖 Открыть «Правило урока» или «Мини-игру» (+20%)');
  }

  if (stepQuiz) {
    doneList.push(`📝 Мини-тест по уроку (+20%, ответов: ${prog.pollsAnswered || 3}, верно: ${prog.pollsCorrect || 0})`);
  } else {
    leftList.push('📝 Пройти «Тестик по уроку» из 3 вопросов (+20%)');
  }

  // ЖЁСТКОЕ ПРАВИЛО: Кнопка «Я сделал(а) ДЗ!» открывается ТОЛЬКО если есть проверенное фото тетрадки И набрано >= 75%!
  const canSubmit = pct >= 75 && hasNotebookPhoto;
  return {
    prog,
    actor,
    pct,
    hasNotebookPhoto,
    photoFileId: prog.photoFileId || null,
    photoFeedback: prog.photoFeedback || '',
    canSubmit,
    isReadyToSubmit: canSubmit,
    doneList,
    leftList,
    todoList: leftList,
    completedSteps: { words: stepWords, grammar: stepGrammar, quiz: stepQuiz, written: hasNotebookPhoto },
    doneText: doneList.length > 0 ? doneList.join('\n• ') : 'Пока ничего не выполнено (0%)',
    leftText: leftList.length > 0 ? leftList.join('\n• ') : 'Все блоки и фото письменного ДЗ выполнены на 100%!'
  };
}

function getHwCompletionSummary(st, lesson, chatIdOrUserId = null, fromUser = null) {
  const actor = resolveStudentActor(st, chatIdOrUserId, fromUser);
  const summary = computeSingleActorHwSummary(st, lesson, actor);

  const stName = (st?.name || '').toLowerCase();
  if (stName.includes('арина') && stName.includes('матвей')) {
    const arinaActor = resolveStudentActor(st, '7739392171');
    const matveyActor = resolveStudentActor(st, '8016114061');
    const arinaSum = computeSingleActorHwSummary(st, lesson, arinaActor);
    const matveySum = computeSingleActorHwSummary(st, lesson, matveyActor);
    summary.arinaSummary = arinaSum;
    summary.matveySummary = matveySum;
    const aFmt = formatCompactDoneAndLeftForParentBot(arinaSum);
    const mFmt = formatCompactDoneAndLeftForParentBot(matveySum);
    summary.groupBreakdownText =
      `👥 Раздельный статус по группе (Арина vs Матвей):\n` +
      `• 👧 Арина Воронина: ${arinaSum.pct}% (${arinaSum.canSubmit ? 'Сдано ✅' : 'В процессе 🔒'}) — сделано: ${aFmt.doneStr}; не сделано: ${aFmt.leftStr}\n` +
      `• 👦 Матвей Воронин: ${matveySum.pct}% (${matveySum.canSubmit ? 'Сдано ✅' : 'В процессе 🔒'}) — сделано: ${mFmt.doneStr}; не сделано: ${mFmt.leftStr}`;

    // Если запрос без конкретного ребёнка (родитель / общий отчёт преподавателя) — отдаём среднее по паре и сводные списки
    if (!actor.tagKey) {
      summary.pct = Math.round((arinaSum.pct + matveySum.pct) / 2);
      summary.hasNotebookPhoto = arinaSum.hasNotebookPhoto && matveySum.hasNotebookPhoto;
      summary.canSubmit = arinaSum.canSubmit && matveySum.canSubmit;
      summary.isReadyToSubmit = summary.canSubmit;
      summary.doneList = [
        `👧 Арина (${arinaSum.pct}%): ${aFmt.doneStr}`,
        `👦 Матвей (${matveySum.pct}%): ${mFmt.doneStr}`
      ];
      summary.leftList = [
        `👧 Арина: ${aFmt.leftStr}`,
        `👦 Матвей: ${mFmt.leftStr}`
      ];
      summary.todoList = summary.leftList;
      summary.doneText = summary.doneList.join('\n  • ');
      summary.leftText = summary.leftList.join('\n  • ');
    }
  } else {
    summary.groupBreakdownText = '';
  }

  return summary;
}

async function markHwTagForActor(lesson, kind, actor = null) {
  // kind: 'СДАНО' | 'ПРОВЕРЕНО'. Для группы ставим персональный тег, чтобы сдача одного ребёнка не засчитывалась другому.
  if (!lesson || !lesson.id) return false;
  try {
    const { data: freshLesson, error: readError } = await db.from('lessons').select('id, homework').eq('id', lesson.id).maybeSingle();
    if (readError) throw new Error('Не удалось прочитать статус ДЗ: ' + readError.message);
    if (!freshLesson) throw new Error('Урок для изменения статуса ДЗ не найден');
    let hw = freshLesson.homework || '';
    const originalHw = hw;
    const tagKey = actor?.tagKey || '';
    if (tagKey) {
      const personal = `[ДЗ_${kind}_${tagKey}]`;
      if (kind === 'ПРОВЕРЕНО') hw = hw.replace(`[ДЗ_СДАНО_${tagKey}]`, '');
      if (!hw.includes(personal)) hw = `${personal} ${hw}`;
      const aDone = hw.includes('[ДЗ_СДАНО_АРИНА]') || hw.includes('[ДЗ_ПРОВЕРЕНО_АРИНА]') || hw.includes('[ФОТО_ДЗ_СДАНО_АРИНА]');
      const mDone = hw.includes('[ДЗ_СДАНО_МАТВЕЙ]') || hw.includes('[ДЗ_ПРОВЕРЕНО_МАТВЕЙ]') || hw.includes('[ФОТО_ДЗ_СДАНО_МАТВЕЙ]');
      if (aDone && mDone && !hw.includes('[ДЗ_СДАНО]') && !hw.includes('[ДЗ_ПРОВЕРЕНО]')) hw = `[ДЗ_СДАНО] ${hw}`;
    } else if (kind === 'ПРОВЕРЕНО') {
      if (!hw.includes('[ДЗ_ПРОВЕРЕНО]')) hw = `[ДЗ_ПРОВЕРЕНО] ${hw.replace('[ДЗ_СДАНО]', '')}`;
    } else if (!hw.includes('[ДЗ_СДАНО]') && !hw.includes('[ДЗ_ПРОВЕРЕНО]')) {
      hw = `[ДЗ_СДАНО] ${hw}`;
    }
    hw = hw.replace(/[ \t]{2,}/g, ' ').trim();
    if (hw !== originalHw) {
      const { error: writeError } = await db.from('lessons').update({ homework: hw }).eq('id', lesson.id);
      if (writeError) throw new Error('Не удалось сохранить статус ДЗ: ' + writeError.message);
    }
    lesson.homework = hw;
    return true;
  } catch (error) {
    console.error('markHwTagForActor error:', error.message);
    return false;
  }
}
async function persistHwProgressPercent(lesson, pct, actor = null, st = null, options = {}) {
  if (!lesson || !lesson.id) return false;
  try {
    const { data: freshLesson, error: readError } = await db.from('lessons').select('id, homework').eq('id', lesson.id).maybeSingle();
    if (readError) throw new Error('Не удалось прочитать актуальный прогресс ДЗ: ' + readError.message);
    if (!freshLesson) throw new Error('Урок для сохранения прогресса не найден');
    let hw = freshLesson.homework || '';
    const tagKey = actor?.tagKey || '';
    if (st && st.id) {
      const prog = getPracticeProgress(st.id, lesson.id, tagKey);
      const stepCodes = [];
      if (prog.completedSteps.words || prog.wordsBatch > 0 || prog.cardsKnown >= 2) stepCodes.push('W');
      if (prog.completedSteps.grammar || prog.verbsBatch > 0) stepCodes.push('G');
      if (prog.completedSteps.quiz || prog.pollsAnswered >= 2) stepCodes.push('Q');
      const photoTag = tagKey ? `[ФОТО_ДЗ_СДАНО_${tagKey}]` : '[ФОТО_ДЗ_СДАНО]';
      if (prog.photoSubmitted || hw.includes(photoTag) || (!tagKey && hw.includes('[ФОТО_ДЗ_СДАНО]'))) stepCodes.push('P');
      if (stepCodes.length > 0) {
        const sTagKey = `ШАГИ_${tagKey || 'ДЗ'}`;
        const sTag = `[${sTagKey}:${stepCodes.join(',')}]`;
        const sRegex = new RegExp(`\\[${sTagKey}:[^\\]]+\\]`, 'g');
        if (sRegex.test(hw)) hw = hw.replace(sRegex, sTag);
        else hw = `${hw.trim()} ${sTag}`.trim();
      }
    }
    if (tagKey) {
      const actorTag = `[ПРОГРЕСС_${tagKey}:${pct}%]`;
      const actorRegex = new RegExp(`\\[ПРОГРЕСС_${tagKey}:\\d+%\\]`, 'g');
      if (actorRegex.test(hw)) {
        hw = hw.replace(actorRegex, actorTag);
      } else {
        hw = `${hw.trim()} ${actorTag}`.trim();
      }
      const arinaM = hw.match(/\[ПРОГРЕСС_АРИНА:(\d+)%\]/);
      const matveyM = hw.match(/\[ПРОГРЕСС_МАТВЕЙ:(\d+)%\]/);
      const aPct = arinaM ? parseInt(arinaM[1], 10) : (tagKey === 'АРИНА' ? pct : 0);
      const mPct = matveyM ? parseInt(matveyM[1], 10) : (tagKey === 'МАТВЕЙ' ? pct : 0);
      const avgPct = Math.round((aPct + mPct) / 2);
      if (/\[ПРОГРЕСС_ДЗ:\d+%\]/.test(hw)) {
        hw = hw.replace(/\[ПРОГРЕСС_ДЗ:\d+%\]/g, `[ПРОГРЕСС_ДЗ:${avgPct}%]`);
      } else {
        hw = `${hw.trim()} [ПРОГРЕСС_ДЗ:${avgPct}%]`.trim();
      }
    } else {
      if (/\[ПРОГРЕСС_ДЗ:\d+%\]/.test(hw)) {
        hw = hw.replace(/\[ПРОГРЕСС_ДЗ:\d+%\]/g, `[ПРОГРЕСС_ДЗ:${pct}%]`);
      } else {
        hw = `${hw.trim()} [ПРОГРЕСС_ДЗ:${pct}%]`.trim();
      }
    }
    // Если работа продолжилась после зафиксированного дедлайна, сохраняем это как позднюю сдачу, не меняя исходный снимок.
    if (extractHomeworkArchive(hw)) hw = markLateSubmission(hw);
    const { error: progressError } = await db.from('lessons').update({ homework: hw }).eq('id', lesson.id);
    if (progressError) throw new Error('Не удалось сохранить прогресс ДЗ: ' + progressError.message);
    lesson.homework = hw;
    if (typeof schedulePersistBotSessions === 'function') schedulePersistBotSessions();

    // Если ученик уже прислал проверенное фото тетрадки И теперь добил интерактив до >= 75% —
    // автоматически фиксируем сдачу ДЗ и начисляем +1 к серии (не более 1 раза за урок)!
    const actorHasPhoto = tagKey
      ? (hw.includes(`[ФОТО_ДЗ_СДАНО_${tagKey}]`) || hw.includes('[ФОТО_ДЗ_СДАНО]'))
      : hw.includes('[ФОТО_ДЗ_СДАНО]');
    if (options.autoComplete !== false && st && st.id && pct >= 75 && actorHasPhoto) {
      try {
        const completionSaved = await markHwTagForActor(lesson, 'СДАНО', actor);
        if (completionSaved) await recordLessonHwCompletionStreakBot(st, lesson, actor);
      } catch (completionError) {
        console.error('Homework completion follow-up error:', completionError.message);
      }
    }
    return true;
  } catch (e) {
    console.error('persistHwProgressPercent error:', e.message);
    return false;
  }
}

async function persistPhotoHwData(lesson, actor = null, fileId = null, feedback = '', options = {}) {
  if (!lesson || !lesson.id) return false;
  const accepted = options.accepted !== false;
  try {
    const { data: freshLesson, error: readError } = await db.from('lessons').select('id, homework').eq('id', lesson.id).maybeSingle();
    if (readError) throw new Error('Не удалось прочитать актуальные данные фото ДЗ: ' + readError.message);
    if (!freshLesson) throw new Error('Урок для сохранения фото не найден');

    let hw = freshLesson.homework || '';
    const tagKey = actor?.tagKey || '';
    const suffix = tagKey || 'ДЗ';
    const photoTag = tagKey ? `[ФОТО_ДЗ_СДАНО_${tagKey}]` : '[ФОТО_ДЗ_СДАНО]';
    const pendingTag = `[ФОТО_ОЖИДАЕТ_ПРОВЕРКИ_${suffix}]`;
    const pendingFileRegex = new RegExp(`\\[ФОТО_ОЖИДАЕТ_ФАЙЛ_${suffix}:[^\\]]+\\]`, 'g');
    const pendingFeedbackKey = `ОС_ОЖИДАЕТ_ФОТО_${suffix}`;
    const pendingFeedbackRegex = new RegExp(`\\[${pendingFeedbackKey}\\]:[\\s\\S]*?\\[\\/${pendingFeedbackKey}\\]`, 'g');

    if (accepted) {
      hw = hw.replace(pendingTag, '').replace(pendingFileRegex, '').replace(pendingFeedbackRegex, '').trim();
      if (!hw.includes(photoTag)) hw = `${photoTag} ${hw}`.trim();
      if (tagKey && hw.includes('[ФОТО_ДЗ_СДАНО_АРИНА]') && hw.includes('[ФОТО_ДЗ_СДАНО_МАТВЕЙ]') && !hw.includes('[ФОТО_ДЗ_СДАНО]')) {
        hw = `[ФОТО_ДЗ_СДАНО] ${hw}`.trim();
      }
    } else if (!hw.includes(pendingTag)) {
      hw = `${hw.trim()} ${pendingTag}`.trim();
    }

    if (fileId) {
      const fileKey = accepted ? `ФОТО_ФАЙЛ_${suffix}` : `ФОТО_ОЖИДАЕТ_ФАЙЛ_${suffix}`;
      const fileRegex = new RegExp(`\\[${fileKey}:[^\\]]+\\]`, 'g');
      if (fileRegex.test(hw)) hw = hw.replace(fileRegex, `[${fileKey}:${fileId}]`);
      else hw = `${hw.trim()} [${fileKey}:${fileId}]`.trim();
    }

    if (feedback) {
      const feedbackKey = accepted ? `ОС_ПО_ФОТО_${suffix}` : pendingFeedbackKey;
      const feedbackRegex = new RegExp(`\\[${feedbackKey}\\]:[\\s\\S]*?\\[\\/${feedbackKey}\\]`, 'g');
      const cleanFeedback = String(feedback).slice(0, 1200).trim();
      const feedbackBlock = `[${feedbackKey}]:\n${cleanFeedback}\n[/${feedbackKey}]`;
      if (feedbackRegex.test(hw)) hw = hw.replace(feedbackRegex, feedbackBlock);
      else hw = `${hw.trim()}\n${feedbackBlock}`.trim();
    }

    const { error: writeError } = await db.from('lessons').update({ homework: hw }).eq('id', lesson.id);
    if (writeError) throw new Error('Не удалось сохранить фото ДЗ: ' + writeError.message);
    lesson.homework = hw;
    if (typeof schedulePersistBotSessions === 'function') schedulePersistBotSessions();
    return true;
  } catch (error) {
    console.error('persistPhotoHwData error:', error.message);
    return false;
  }
}
async function buildStudentAnalyticsAndProgressReport(st, options = { forParent: false }) {
  if (!st) return { text: 'Ученик не найден.', photoFileId: null, kb: [] };
  const doss = parseStudentDossierBot(st);
  const { data: allLs } = await db.from('lessons')
    .select('*')
    .eq('student_id', st.id)
    .order('date', { ascending: false });

  const conducted = (allLs || []).filter(l => l.status === 'Проведен');
  const planned = (allLs || []).filter(l => l.status === 'Запланирован');
  const latestLesson = conducted[0] || null;
  const isVoroniny = (st.name || '').toLowerCase().includes('арина') && (st.name || '').toLowerCase().includes('матвей');

  let totalHwAssigned = 0;
  let fixedHwCount = 0;
  let missedHwCount = 0;
  let inProgressCount = 0;
  const fixedDates = [];
  const missedDates = [];
  const lessonHistoryLines = [];

  for (let i = 0; i < conducted.length; i++) {
    const l = conducted[i];
    const dStr = new Date(l.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' });
    const rawHw = l.homework || '';
    const cleanHw = cleanHomeworkTextBot(rawHw);
    const topicName = (l.topic && l.topic.trim()) || 'Практика по программе';
    const hasHw = cleanHw.length > 5 || rawHw.includes('[КАРТОЧКИ_ДЗ]') || rawHw.includes('[ФОТО_ДЗ_СДАНО') || rawHw.includes('[ДЗ_СДАНО') || rawHw.includes('[ДЗ_ПРОВЕРЕНО');

    const isChecked = rawHw.includes('[ДЗ_ПРОВЕРЕНО]');
    const aDone = rawHw.includes('[ФОТО_ДЗ_СДАНО_АРИНА]') || rawHw.includes('[ДЗ_СДАНО_АРИНА]') || rawHw.includes('[ДЗ_ПРОВЕРЕНО_АРИНА]') || isChecked;
    const mDone = rawHw.includes('[ФОТО_ДЗ_СДАНО_МАТВЕЙ]') || rawHw.includes('[ДЗ_СДАНО_МАТВЕЙ]') || rawHw.includes('[ДЗ_ПРОВЕРЕНО_МАТВЕЙ]') || isChecked;

    const hasPhoto = isVoroniny ? (aDone && mDone) : rawHw.includes('[ФОТО_ДЗ_СДАНО]');
    const isSubmitted = isVoroniny ? (aDone && mDone) : rawHw.includes('[ДЗ_СДАНО]');
    const isFixed = hasPhoto || isChecked || isSubmitted;
    const isPartiallyDoneGroup = isVoroniny && (aDone || mDone) && !(aDone && mDone);

    const pctMatch = rawHw.match(/\[ПРОГРЕСС_ДЗ:(\d+)%\]/);
    let savedPct = pctMatch ? parseInt(pctMatch[1], 10) : (isFixed ? 100 : (isPartiallyDoneGroup ? 50 : 0));
    if (i === 0 && latestLesson) {
      const liveSum = getHwCompletionSummary(st, latestLesson);
      if (liveSum.pct > savedPct) savedPct = liveSum.pct;
    }

    let groupDetail = '';
    if (isVoroniny) {
      const aPctM = rawHw.match(/\[ПРОГРЕСС_АРИНА:(\d+)%\]/);
      const mPctM = rawHw.match(/\[ПРОГРЕСС_МАТВЕЙ:(\d+)%\]/);
      const aPct = aPctM ? aPctM[1] + '%' : (aDone ? '100%' : '0%');
      const mPct = mPctM ? mPctM[1] + '%' : (mDone ? '100%' : '0%');
      groupDetail = ` [👧 Арина: ${aDone ? '✅ сдано' : `⏳ ${aPct}`} | 👦 Матвей: ${mDone ? '✅ сдано' : `⏳ ${mPct}`}]`;
    }

    if (hasHw) {
      totalHwAssigned++;
      if (isFixed) {
        fixedHwCount++;
        fixedDates.push(`${dStr} («${topicName.slice(0, 35)}»)`);
        const photoBadge = hasPhoto ? '📸 фото тетрадки проверено' : (isChecked ? 'проверено преподавателем' : 'зафиксировано в боте');
        lessonHistoryLines.push(`• ${dStr} — «${topicName}»\n   └ ✅ ДЗ выполнено и зафиксировано (${photoBadge}, ${savedPct || 100}%)${groupDetail}`);
      } else if (i === 0) {
        inProgressCount++;
        lessonHistoryLines.push(`• ${dStr} — «${topicName}»\n   └ ⏳ Текущее ДЗ в работе (${isPartiallyDoneGroup ? 'сдал 1 из 2 учеников, ' : ''}готовность: ${savedPct}%, ждём 📸 фото тетрадки)${groupDetail}`);
      } else if (isPartiallyDoneGroup) {
        fixedHwCount += 0.5;
        missedHwCount += 0.5;
        const whoDone = aDone ? 'Арина сдала ✅' : 'Матвей сдал ✅';
        const whoMissed = aDone ? 'Матвей не сдал ❌' : 'Арина не сдала ❌';
        fixedDates.push(`${dStr} («${topicName.slice(0, 30)}» — ${whoDone})`);
        missedDates.push(`${dStr} («${topicName.slice(0, 30)}» — ${whoMissed})`);
        lessonHistoryLines.push(`• ${dStr} — «${topicName}»\n   └ ⚠️ Частичная сдача в паре (${whoDone}, ${whoMissed})${groupDetail}`);
      } else {
        missedHwCount++;
        missedDates.push(`${dStr} («${topicName.slice(0, 35)}»)`);
        lessonHistoryLines.push(`• ${dStr} — «${topicName}»\n   └ ❌ ДЗ не было зафиксировано (${savedPct > 0 ? `было начато на ${savedPct}% без сдачи` : 'не приступал(а)'})${groupDetail}`);
      }
    } else {
      lessonHistoryLines.push(`• ${dStr} — «${topicName}»\n   └ ℹ️ Урок проведён (без отдельного письменного ДЗ)`);
    }
  }

  const currentSummary = latestLesson ? getHwCompletionSummary(st, latestLesson) : null;
  const warmupErrors = extractHwWarmupErrorsFromDossier(doss);
  const completedDenominator = Math.max(0, totalHwAssigned - inProgressCount);
  const stabilityPct = completedDenominator > 0
    ? Math.round((fixedHwCount / completedDenominator) * 100)
    : (fixedHwCount > 0 ? 100 : 0);

  let text = '';
  if (options.forParent) {
    text += `📊 *Отчёт об успеваемости и дисциплине ДЗ: ${st.name}*\n`;
    if (st.grade) text += `🎓 Уровень / класс: ${st.grade}\n`;
    if (doss.unit) text += `📖 Программа: ${doss.unit}\n`;
    text += `\n━━━━━━━━━━━━━━\n`;
    text += `📈 *1. ОБЩАЯ СТАТИСТИКА ЗАНЯТИЙ И ДЗ:*\n`;
    text += `• 📚 *Всего проведено уроков:* ${conducted.length}\n`;
    text += `• 📌 *Всего задано домашних заданий:* ${totalHwAssigned}\n`;
    text += `• ✅ *Зафиксировано выполненных ДЗ:* ${fixedHwCount}${completedDenominator > 0 ? ` из ${completedDenominator} завершённых (${stabilityPct}%)` : ''}\n`;
    text += `• ❌ *Не было зафиксировано (пропущено):* ${missedHwCount}\n`;
    if (inProgressCount > 0 && currentSummary) {
      text += `• ⏳ *Текущее ДЗ (в работе прямо сейчас):* готовность ${currentSummary.pct}% (${currentSummary.hasNotebookPhoto ? '📸 фото тетрадки получено ✅' : 'ждём 📸 фото письменного упражнения в тетради'})\n`;
    }
    text += `• ${formatStreakLineForParentBot(st, doss)}\n`;

    if (fixedDates.length > 0) {
      const shownFixed = fixedDates.slice(0, 6);
      text += `\n✅ *Последние выполненные ДЗ:*\n${shownFixed.map(d => `  • ${d}`).join('\n')}${fixedDates.length > 6 ? `\n  _...и ещё ${fixedDates.length - 6} выполненных ДЗ_` : ''}\n`;
    }
    if (missedDates.length > 0) {
      const shownMissed = missedDates.slice(0, 6);
      text += `\n⚠️ *Уроки без фиксации ДЗ:*\n${shownMissed.map(d => `  • ${d}`).join('\n')}${missedDates.length > 6 ? `\n  _...и ещё ${missedDates.length - 6}_` : ''}\n`;
    }

    text += `\n━━━━━━━━━━━━━━\n`;
    const recentParentHistory = lessonHistoryLines.slice(0, 7);
    text += `📅 *2. ХРОНОЛОГИЯ ПОСЛЕДНИХ УРОКОВ (показаны ${recentParentHistory.length} из ${conducted.length}):*\n`;
    text += recentParentHistory.length > 0 ? recentParentHistory.join('\n') : 'Пока нет проведённых уроков.';

    if (latestLesson && currentSummary) {
      const latestDateStr = new Date(latestLesson.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' });
      const detailedCurrentBlock = buildParentLessonHwBreakdownBot(st, latestLesson, 'Подробный разбор текущего ДЗ');
      text += `\n\n━━━━━━━━━━━━━━\n`;
      text += `🎯 *3. СТАТУС ТЕКУЩЕГО ДОМАШНЕГО ЗАДАНИЯ (урок от ${latestDateStr}):*\n`;
      if (detailedCurrentBlock) {
        text += `${detailedCurrentBlock}\n`;
      } else {
        text += `• Тема: «${(latestLesson.topic || 'Практика английского').slice(0, 80)}»\n`;
        text += `• Выполнено сейчас: *${currentSummary.pct}%*\n`;
        text += `• Что уже сделано:\n  • ${currentSummary.doneText}\n`;
        text += `• Что осталось доделать:\n  • ${currentSummary.leftText}\n`;
      }
    }

    if (doss.errors || warmupErrors) {
      const cleanErrForParent = (doss.errors || '')
        .split(/\s*\|\s*/)
        .map(s => s.trim())
        .filter(s => s && !/^ТГ(?:\s*\([^)]+\))?:/i.test(s))
        .join('; ')
        .slice(0, 350);
      if (cleanErrForParent || warmupErrors) {
        text += `\n━━━━━━━━━━━━━━\n`;
        text += `💡 *4. ЗОНЫ РОСТА И НАД ЧЕМ РАБОТАЕМ:*\n`;
        if (cleanErrForParent) text += `• По урокам: ${cleanErrForParent}\n`;
        if (warmupErrors) text += `• По ответам в тренажёре бота:\n${warmupErrors.split('\n').slice(0, 3).join('\n').slice(0, 350)}\n`;
      }
    }

    text += `\n⏱ *Важно о формате ДЗ:* все наши домашние задания специально рассчитаны всего на *10–15 минут* (5 слов урока + 4 коротких предложения письменно в тетради с отправкой фото в бот). Главная цель — не перегружать ребёнка, а сформировать спокойную привычку выполнять небольшое задание стабильно после каждого урока! 🌟`;
  } else {
    text += `📊 *ОТЧЁТ ПО УЧЕНИКУ: ${st.name.toUpperCase()}*\n`;
    if (st.grade) text += `🎓 Класс/уровень: ${st.grade} | 💰 Ставка: ${st.price || 0} BYN\n`;
    text += `📱 ТГ ученика: ${doss.tgId ? `подключён ✅` : 'не подключён ⚠️'} | 👨‍👩‍👧 ТГ родителя: ${doss.parentTgId ? `подключён ✅` : 'не подключён ⚠️'}\n`;

    if (latestLesson && currentSummary) {
      const latestDateStr = new Date(latestLesson.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' });
      text += `\n━━━━━━━━━━━━━━\n`;
      text += `🎯 *1. ТЕКУЩЕЕ ДЗ К УРОКУ (от ${latestDateStr} — «${(latestLesson.topic || 'Урок').slice(0, 75)}»):*\n`;
      text += `• Статус сдачи: *${currentSummary.canSubmit ? `✅ СДАНО (${currentSummary.pct}% + фото тетрадки)` : `❌ ЕЩЁ НЕ СДАНО (${currentSummary.pct}% из 75%, ${currentSummary.hasNotebookPhoto ? 'фото есть' : 'нет 📸 фото тетрадки 🔒'})`}*\n`;
      if (currentSummary.groupBreakdownText) {
        text += `${currentSummary.groupBreakdownText}\n`;
      }
      text += `• Выполнено:\n  • ${currentSummary.doneText}\n`;
      text += `• Осталось:\n  • ${currentSummary.leftText}\n`;
      if (currentSummary.photoFeedback) {
        text += `\n🤖 *Последняя ОС бота по фото тетрадки:*\n${currentSummary.photoFeedback.slice(0, 320)}\n`;
      }
    }

    text += `\n━━━━━━━━━━━━━━\n`;
    text += `📈 *2. ОБЩАЯ ДИСЦИПЛИНА ДЗ:*\n`;
    text += `• 📚 Проведено уроков: *${conducted.length}* | Задано ДЗ: *${totalHwAssigned}*\n`;
    text += `• ✅ Сдано: *${fixedHwCount}*${completedDenominator > 0 ? ` из ${completedDenominator} (${stabilityPct}%)` : ''} | ❌ Пропущено: *${missedHwCount}*\n`;
    text += `• 🔥 Серия активности (Streak): *${doss.streak || 0}* | 🛡️ Щитов: *${doss.shields ?? 1}/3*\n`;

    text += `\n━━━━━━━━━━━━━━\n`;
    const recentTeacherHistory = lessonHistoryLines.slice(0, 7);
    text += `📅 *3. ПОСЛЕДНИЕ УРОКИ (${recentTeacherHistory.length} из ${conducted.length}):*\n`;
    text += recentTeacherHistory.length > 0 ? recentTeacherHistory.join('\n') : 'Уроков пока нет.';
    if (lessonHistoryLines.length > 7) {
      text += `\n_...и ещё ${lessonHistoryLines.length - 7} более ранних уроков в базе._`;
    }

    if (doss.errors || warmupErrors) {
      text += `\n\n━━━━━━━━━━━━━━\n`;
      text += `⚠️ *4. ПОСЛЕДНИЕ ОШИБКИ (ДЛЯ РАЗМИНКИ):*\n`;
      if (doss.errors) text += `• ${doss.errors.slice(-420)}\n`;
      if (warmupErrors) text += `• Из бота:\n${warmupErrors.split('\n').slice(0, 3).join('\n').slice(0, 350)}\n`;
    }

    if (planned.length > 0) {
      const nextP = planned[planned.length - 1];
      const nextDStr = new Date(nextP.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      text += `\n🗓 *Следующий запланированный урок:* ${nextDStr} (${(nextP.topic || 'тема не указана').slice(0, 65)})`;
    }
  }

  const kb = [
    [{ text: `🔔 Напомнить ${st.name} про ДЗ (15 мин)`, callback_data: `teacher_nudge_hw:${st.id}` }],
    [{ text: `🛡️ Рассказать ${st.name} про нововведения и Щит`, callback_data: `teacher_send_innovations:${st.id}` }],
    [{ text: `🏆 Паспорт прогресса (${st.name})`, callback_data: `teacher_milestone_card:${st.id}` }],
    [{ text: `👨‍👩‍👧 Отправить этот отчёт родителю`, callback_data: `teacher_send_analytics_parent:${st.id}` }],
    [{ text: `🎤 Написать ученику в бот`, callback_data: `teacher_reply_st:${st.id}` }]
  ];

  return {
    text,
    photoFileId: currentSummary?.photoFileId || null,
    kb,
    stats: {
      totalConducted: conducted.length,
      totalHwAssigned,
      fixedHwCount,
      missedHwCount,
      inProgressCount,
      currentPct: currentSummary?.pct || 0,
      hasNotebookPhoto: !!currentSummary?.hasNotebookPhoto,
      canSubmit: !!currentSummary?.canSubmit
    }
  };
}

async function buildAllStudentsProgressOverview() {
  const { data: students } = await db.from('students').select('*').order('name');
  if (!students || students.length === 0) return { text: 'Ученики не найдены.', kb: [] };

  let out = `📊 *СВОДНЫЙ ОТЧЁТ ПО ВСЕМ УЧЕНИКАМ (УРОКИ И ФИКСАЦИЯ ДЗ):*\n\n`;
  const kb = [];

  for (const st of students) {
    const rep = await buildStudentAnalyticsAndProgressReport(st, { forParent: false });
    const s = rep.stats;
    const doss = parseStudentDossierBot(st);
    const statusIcon = s.canSubmit ? '✅' : (s.currentPct > 0 ? '⏳' : '🔒');
    out += `👤 *${st.name}* (${st.grade || 'шк.'}) | 🔥 Стрик: ${doss.streak || 0} | 🛡️ Щитов: ${doss.shields}/3\n`;
    out += `   • Пройдено уроков: *${s.totalConducted}*\n`;
    out += `   • Сдано и зафиксировано ДЗ: *${s.fixedHwCount}* | Не сдано прошлых: *${s.missedHwCount}*\n`;
    out += `   • Текущее ДЗ сейчас: ${statusIcon} *${s.currentPct}%* (${s.hasNotebookPhoto ? '📸 фото тетрадки сдано ✅' : 'ждём 📸 фото тетрадки'})\n\n`;
    kb.push([
      { text: `📊 Подробно: ${st.name}`, callback_data: `teacher_st_report:${st.id}` },
      { text: `🔔 Напомнить ДЗ`, callback_data: `teacher_nudge_hw:${st.id}` }
    ]);
  }
  kb.push([{ text: '🔔 Напомнить ВСЕМ, у кого ещё не сдано ДЗ', callback_data: 'teacher_nudge_all_hw' }]);
  kb.push([{ text: '🛡️ Рассказать ВСЕМ детям про нововведения и Щит', callback_data: 'teacher_broadcast_innovations' }]);
  return { text: out.trim(), kb };
}

async function nudgeStudentAboutHomework(st, isManual = false) {
  if (!st) return { sent: false, reason: 'no_student' };
  const doss = parseStudentDossierBot(st);
  const targetIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
  if (targetIds.length === 0) return { sent: false, reason: 'no_tg_id' };

  const lastLs = await getLatestLessonWithMaterials(st.id);
  if (!lastLs || !lastLs.homework) return { sent: false, reason: 'no_active_hw' };

  const hwStatus = getHwCompletionSummary(st, lastLs);
  if (hwStatus.canSubmit && !isManual) {
    return { sent: false, reason: 'already_completed' };
  }

  // Anti-spam check for automatic reminders: max once per calendar day (Minsk) AND at least 16 hours after the lesson
  const todayMinsk = getMinskDateString(0);
  const rawHw = lastLs.homework || '';
  if (!isManual) {
    const lessonAgeHours = (Date.now() - new Date(lastLs.date).getTime()) / (1000 * 3600);
    if (lessonAgeHours < 16) return { sent: false, reason: 'lesson_too_recent' };
    const lastRemMatch = rawHw.match(/\[НАПОМИНАНИЕ_ДЗ_ДАТА:([^\]]+)\]/);
    if (lastRemMatch && lastRemMatch[1].trim() === todayMinsk) {
      return { sent: false, reason: 'already_reminded_today' };
    }
  }

  const { cleanHw: noCardsHw, cards } = extractAttachedCards(rawHw);
  const cleanHw = cleanHomeworkTextBot(noCardsHw);
  const topic = lastLs.topic || 'нашему прошедшему уроку';
  const kbMarkup = buildStudentKeyboard(st, lastLs);
  let deliveredCount = 0;

  for (const tid of targetIds) {
    const actor = resolveStudentActor(st, tid);
    const actorSum = computeSingleActorHwSummary(st, lastLs, actor);
    if (actorSum.canSubmit && !isManual) continue;

    if (cards.length > 0 && actorSum.pct === 0) {
      await sendCardsToChat(tid, cards, '🖼 Карточка твоего небольшого ДЗ (на 15 минут)');
    }

    const whatIsLeft = actorSum.leftList.length
      ? actorSum.leftList.slice(0, 3).map(s => `• ${s}`).join('\n')
      : '• Осталось нажать кнопку «✅ Я сделал(а) ДЗ!»';

    const nudgeMsg = `👋 *Привет, ${actor.name}! Напоминаю про небольшую домашку по теме «${topic}»* 😊\n\n` +
      `📊 *Готовность сейчас:* ${actorSum.pct}% (для зачёта нужно от *75%* + 📸 фото тетради)\n` +
      `✅ *Уже сделано:* ${actorSum.doneList.length ? actorSum.doneList.map(s => s.split(' (')[0]).join(', ') : 'пока 0%'}\n` +
      `⏳ *Что нужно сделать:*\n${whatIsLeft}\n\n` +
      `📌 *Кратко — как у нас сдаётся ДЗ (всего 10–15 минут):*\n` +
      `1️⃣ Нажми 1–2 кнопки разминки внизу (*«📖 Правило урока»*, *«🔤 5 слов»* или *«📝 Тестик»*) — это даст до *60%*.\n` +
      `2️⃣ Напиши короткое письменное задание с карточки от руки в тетради и пришли сюда *📸 ФОТО тетрадки*.\n` +
      `3️⃣ Бот сразу проверит фото, даст подсказки и откроет кнопку *«✅ Я сделал(а) ДЗ!»* 💪\n\n` +
      `🔥 _Огонёк ударного режима: ${doss.streak || 1} дн. (защищён 🛡️ x${doss.shields ?? 1} щитом). Жду фото твоей тетрадки!_ 🚀`;

    // [FIX] считаем реальные доставки: если ученик заблокировал бота — не рапортуем «отправлено»
    const ok = await sendCleanMessage(tid, nudgeMsg, { reply_markup: kbMarkup }).then(() => true).catch(() => false);
    if (ok) deliveredCount++;
  }

  if (deliveredCount === 0) {
    return { sent: false, reason: 'delivery_failed' };
  }

  // Record reminder date tag so cron won't repeat today
  try {
    let updatedHw = lastLs.homework || '';
    const remTag = `[НАПОМИНАНИЕ_ДЗ_ДАТА:${todayMinsk}]`;
    if (/\[НАПОМИНАНИЕ_ДЗ_ДАТА:[^\]]+\]/.test(updatedHw)) {
      updatedHw = updatedHw.replace(/\[НАПОМИНАНИЕ_ДЗ_ДАТА:[^\]]+\]/g, remTag);
    } else {
      updatedHw = `${updatedHw.trim()} ${remTag}`.trim();
    }
    const { error: reminderSaveError } = await db.from('lessons').update({ homework: updatedHw }).eq('id', lastLs.id);
    if (reminderSaveError) throw reminderSaveError;
    lastLs.homework = updatedHw;
  } catch (e) {
    console.error('Failed to persist homework reminder marker:', e);
  }

  return { sent: true, pct: hwStatus.pct, topic };
}

const activeVoiceChallenges = new Map(); // chatId -> { studentId, actorName, topic, phrases, createdAt }
const activeRoleplaySessions = new Map(); // chatId -> { studentId, lessonId, character, topic, turn, history, createdAt }

// [FIX] Ежечасная чистка in-memory индексов: без неё Map растут монотонно месяцами (утечка памяти)
cron.schedule('0 * * * *', () => {
  try {
    const now = Date.now();
    for (const [k, v] of activeSchoolHwRequests) {
      if (!v?.timestamp || now - v.timestamp > 60 * 60 * 1000) activeSchoolHwRequests.delete(k);
    }
    for (const [k, v] of activeVoiceChallenges) {
      if (!v?.createdAt || now - v.createdAt > 2 * 60 * 60 * 1000) activeVoiceChallenges.delete(k);
    }
    for (const [k, v] of activeRoleplaySessions) {
      if (!v?.createdAt || now - v.createdAt > 2 * 60 * 60 * 1000) activeRoleplaySessions.delete(k);
    }
    for (const [k, v] of activeStudentQuizzes) {
      if (!v?.createdAt || now - v.createdAt > 2 * 60 * 60 * 1000) activeStudentQuizzes.delete(k);
    }
    for (const [k, v] of activePolls) {
      if (v?.createdAt && now - v.createdAt > 48 * 60 * 60 * 1000) activePolls.delete(k);
    }
    const pruneOldest = (map, max) => {
      while (map.size > max) {
        const firstKey = map.keys().next().value;
        if (firstKey === undefined) break;
        map.delete(firstKey);
      }
    };
    pruneOldest(activeFlashcardsMap, 300);
    const spKeys = Object.keys(studentPracticeProgress);
    if (spKeys.length > 600) {
      for (const k of spKeys.slice(0, spKeys.length - 600)) delete studentPracticeProgress[k];
    }
  } catch (e) {
    console.warn('Hourly in-memory prune error:', e.message);
  }
});

let sessionPersistTimer = null;
function schedulePersistBotSessions() {
  if (sessionPersistTimer) clearTimeout(sessionPersistTimer);
  sessionPersistTimer = setTimeout(async () => {
    try {
      const user = await getUser();
      if (!user) return;
      const { data: sRow } = await db.from('settings').select('*').eq('user_id', user.id).limit(1).maybeSingle();
      if (!sRow) return;
      const cutoff24h = Date.now() - 24 * 60 * 60 * 1000;
      const cutoff48h = Date.now() - 48 * 60 * 60 * 1000;
      const cutoff14d = Date.now() - 14 * 24 * 60 * 60 * 1000;
      const cleanMapObj = (m, minTs = cutoff24h) => {
        const out = {};
        for (const [k, v] of m.entries()) {
          if (!v?.createdAt || v.createdAt > minTs) out[k] = v;
        }
        return out;
      };
      const cleanPracticeObj = {};
      for (const [k, v] of Object.entries(studentPracticeProgress)) {
        if (v && (!v.updatedAt || v.updatedAt > cutoff14d)) {
          cleanPracticeObj[k] = v;
        }
      }
      const cleanFlashcardsObj = {};
      const fcEntries = Array.from(activeFlashcardsMap.entries()).slice(-40);
      for (const [k, v] of fcEntries) {
        if (Array.isArray(v) && v.length > 0) cleanFlashcardsObj[k] = v;
      }
      const ctx = {
        ...(sRow.context || {}),
        bot_sessions: {
          quizzes: cleanMapObj(activeStudentQuizzes, cutoff24h),
          voiceChallenges: cleanMapObj(activeVoiceChallenges, cutoff24h),
          roleplays: cleanMapObj(activeRoleplaySessions, cutoff24h),
          polls: cleanMapObj(activePolls, cutoff48h),
          practiceProgress: cleanPracticeObj,
          flashcards: cleanFlashcardsObj,
          deliveryQueue: serializeQueue(hwQueueAttempts),
          savedAt: Date.now()
        }
      };
      await db.from('settings').update({ context: ctx }).eq('id', sRow.id);
    } catch (e) {
      console.warn('Persist bot sessions error:', e.message);
    }
  }, 800);
}

async function loadBotSessionsFromDb() {
  try {
    const user = await getUser();
    if (!user) return;
    const { data: sRow } = await db.from('settings').select('*').eq('user_id', user.id).limit(1).maybeSingle();
    const bs = sRow?.context?.bot_sessions;
    if (!bs) return;
    const cutoff24h = Date.now() - 24 * 60 * 60 * 1000;
    const cutoff48h = Date.now() - 48 * 60 * 60 * 1000;
    const cutoff14d = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const hydrate = (targetMap, obj, minTs = cutoff24h) => {
      if (!obj || typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj)) {
        if (v && (!v.createdAt || v.createdAt > minTs)) targetMap.set(k, v);
      }
    };
    hydrate(activeStudentQuizzes, bs.quizzes, cutoff24h);
    hydrate(activeVoiceChallenges, bs.voiceChallenges, cutoff24h);
    hydrate(activeRoleplaySessions, bs.roleplays, cutoff24h);
    hydrate(activePolls, bs.polls, cutoff48h);
    for (const [key, state] of hydrateQueue(bs.deliveryQueue)) hwQueueAttempts.set(key, state);
    if (bs.practiceProgress && typeof bs.practiceProgress === 'object') {
      for (const [k, v] of Object.entries(bs.practiceProgress)) {
        if (v && (!v.updatedAt || v.updatedAt > cutoff14d) && !studentPracticeProgress[k]) {
          studentPracticeProgress[k] = v;
        }
      }
    }
    if (bs.flashcards && typeof bs.flashcards === 'object') {
      for (const [k, v] of Object.entries(bs.flashcards)) {
        if (Array.isArray(v) && v.length > 0 && !activeFlashcardsMap.has(k)) {
          activeFlashcardsMap.set(k, v);
        }
      }
    }
    console.log(`♻️ Восстановлены сессии: квизы=${activeStudentQuizzes.size}, опросы=${activePolls.size}, карточки=${activeFlashcardsMap.size}, прогрессДЗ=${Object.keys(studentPracticeProgress).length}, голос=${activeVoiceChallenges.size}, ролевки=${activeRoleplaySessions.size}`);
  } catch (e) {
    console.warn('Load bot sessions error:', e.message);
  }
}
loadBotSessionsFromDb();

function buildStudentInnovationsAndShieldMessage(st, actor = null) {
  const doss = parseStudentDossierBot(st);
  const childName = actor?.shortName || actor?.name || st?.name || 'Друг';
  const curStreak = doss.streak || 1;
  const curShields = doss.shields !== undefined ? doss.shields : 1;
  const shieldsVisual = '🛡️'.repeat(Math.max(0, curShields)) + '⚪'.repeat(Math.max(0, 3 - curShields));

  return (
    `🎉 *ПРИВЕТ, ${childName.toUpperCase()}! БОЛЬШОЕ ОБНОВЛЕНИЕ И НОВЫЕ ПРАВИЛА БОТА!* 🚀🇬🇧\n\n` +
    `Игорь обновил твоего бота-помощника по английскому! Вот как теперь всё работает и что нового появилось:\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `📌 *1. ГЛАВНЫЙ ПРИНЦИП ВЫПОЛНЕНИЯ ДЗ (ВСЕГО 10–15 МИНУТ):*\n` +
    `• *Шаг 1 (разминка — 5 минут):* нажимай кнопки *«📖 Правило урока»*, *«🔤 5 слов урока»*, *«📝 Тестик»* или *«🃏 Флеш-карточки»*. Они дают до *60%* готовности.\n` +
    `• *Шаг 2 (главный! — 5–10 минут):* перепиши короткое письменное упражнение с PNG-карточки *от руки в свою тетрадь* и пришли сюда *📸 ФОТО тетрадки*! Без фото тетрадки сдать ДЗ нельзя — так мы учимся писать без ошибок.\n` +
    `• *Шаг 3 (финиш — 75%+):* бот сам проверит твоё фото, подскажет, если есть помарка, и разблокирует кнопку *«✅ Я сделал(а) ДЗ!»*.\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `🛡️ *2. «ЩИТ ЗАМОРОЗКИ СТРИКА» (ТВОЯ ЗАЩИТА ОГОНЬКА)*\n` +
    `• Твой запас щитов сейчас: *${shieldsVisual} (${curShields} из 3)* | Стрик: *🔥 ${curStreak} дн.*\n` +
    `• Если в школе случился завал и ты пропустил(а) день — твой огонёк *НЕ СГОРИТ*! Щит автоматически спасёт серию.\n` +
    `• За каждые *5 дней стрика подряд* бот дарит *+1 новый 🛡️ Щит* (до 3 в запасе).\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `📖 *3. «ПРАВИЛО УРОКА» ИЗ МИРОВЫХ УЧЕБНИКОВ + 🔊 ОЗВУЧКА*\n` +
    `• Забыл(а) правило с урока? Нажми *«📖 Правило урока»* (или напиши в чат «объясни правило») — бот подтянет полное правило (British Council / Cambridge), разложит всё «на пальцах» и пришлёт голосовую озвучку примеров!\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `🎤🎭 *4. ГОВОРЕНИЕ БЕЗ СКУКИ: ЧЕЛЛЕНДЖ И МИНИ-РОЛЕВКА*\n` +
    `• *«🎤 Голосовой челлендж»* — прочитай 3 короткие фразы вслух за 15 секунд и получи *+15 XP*.\n` +
    `• *«🎭 Мини-ролевка»* — короткий 3-ходовый диалог на английском с персонажем из твоих любимых игр/фильмов за *+15 XP*!\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `🏆 *5. ТВОЙ «ПАСПОРТ ПРОГРЕССА» (С КАРТИНКОЙ-РАДАРОМ)*\n` +
    `• Нажми *«🏆 Паспорт прогресса»*, чтобы увидеть свой ранг, диаграмму навыков, количество выученных слов и собранные награды!\n\n` +
    `👇 *Все кнопки уже ждут тебя прямо под этим сообщением!*`
  );
}

function buildParentInnovationsMessage(st, targetChatId = null) {
  const doss = parseStudentDossierBot(st);
  const curStreak = doss.streak || 1;
  const curShields = doss.shields !== undefined ? doss.shields : 1;
  const pGreet = getParentGreetingBot(st, doss, targetChatId);

  return (
    `${pGreet} 🇬🇧\n` +
    `Мы обновили нашего умного Telegram-помощника по английскому языку для ученика *${st.name}*!\n` +
    `Делимся с вами, как теперь устроена домашняя работа и какие новые полезные функции появились:\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `📌 *1. ПРИНЦИП ВЫПОЛНЕНИЯ ДЗ (10–15 МИНУТ БЕЗ ПЕРЕГРУЗА)*\n` +
    `Наша главная цель — не утомить ребёнка объёмом, а сформировать стабильную привычку заниматься регулярно:\n` +
    `• *Шаг 1 (Интерактивная разминка — до 60%):* в боте ребёнок повторяет 5 ключевых слов урока, проходит мини-тест или флеш-карточки.\n` +
    `• *Шаг 2 (Обязательное письмо в тетради — 75%+):* ребёнок выполняет небольшое письменное упражнение с карточки *от руки в тетради* и отправляет *📸 фото тетрадки* в бот. Только после проверки фото тетрадки открывается кнопка *«✅ Я сделал(а) ДЗ!»*.\n` +
    `• *Обратная связь сразу:* бот проверяет фото почерка, мягко объясняет ошибки простым языком, пересылает фото с разбором преподавателю Игорю и сохраняет ошибки в память для повторения на следующем уроке.\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `📖 *2. ПОЛНОЕ ОБЪЯСНЕНИЕ ПРАВИЛ + ОЗВУЧКА*\n` +
    `• Если ребёнок забыл тему, по кнопке *«📖 Правило урока»* бот объясняет её простыми словами, дополняя материалы урока академической базой (British Council / Cambridge Grammar), и присылает аудио-озвучку произношения.\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `🛡️ *3. «ЩИТ ЗАМОРОЗКИ СТРИКА» И МОТИВАЦИЯ БЕЗ СТРЕССА*\n` +
    `• Сейчас у ребёнка серия: *🔥 ${curStreak} дн.* и *🛡️ ${curShields}/3 Щита заморозки*.\n` +
    `• Если в школе много уроков и ребёнок случайно пропустил 1 день — накопленная серия *не сгорает*, Щит автоматически спасает прогресс.\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `🎤🎭 *4. РАЗГОВОРНАЯ ПРАКТИКА И «ПАСПОРТ ПРОГРЕССА»*\n` +
    `• Добавлены *«🎤 Голосовой челлендж»* (15 секунд чтения вслух) и *«🎭 Мини-ролевка»* (3 коротких диалога с персонажем по интересам ребёнка).\n` +
    `• В любой момент вы сами можете нажать кнопки ниже, чтобы посмотреть *🏆 Паспорт прогресса (с графиком-радаром)*, свежий отчёт по всем урокам и текущее ДЗ ребёнка — или просто написать свой вопрос прямо сюда в чат! 😊`
  );
}

async function buildMilestonePassportReport(st, actor = null, forParent = false) {
  if (!st) return 'Ученик не найден.';
  const doss = parseStudentDossierBot(st);
  const bank = await getStudentVocabularyBank(st);
  const { data: allLs } = await db.from('lessons')
    .select('*')
    .eq('student_id', st.id)
    .eq('status', 'Проведен')
    .order('date', { ascending: false });

  const conducted = allLs || [];
  let fixedHwCount = 0;
  let totalHw = 0;
  const topicsMastered = [];

  for (const l of conducted) {
    const rawHw = l.homework || '';
    const cleanHw = cleanHomeworkTextBot(rawHw);
    if (l.topic && l.topic.trim() && !topicsMastered.includes(l.topic.trim())) {
      topicsMastered.push(l.topic.trim());
    }
    const hasHw = cleanHw.length > 5 || rawHw.includes('[КАРТОЧКИ_ДЗ]') || rawHw.includes('[ФОТО_ДЗ_СДАНО') || rawHw.includes('[ДЗ_СДАНО') || rawHw.includes('[ДЗ_ПРОВЕРЕНО');
    if (hasHw) {
      totalHw++;
      if (rawHw.includes('[ФОТО_ДЗ_СДАНО') || rawHw.includes('[ДЗ_СДАНО') || rawHw.includes('[ДЗ_ПРОВЕРЕНО')) {
        fixedHwCount++;
      }
    }
  }

  const stabilityPct = totalHw > 0 ? Math.round((fixedHwCount / totalHw) * 100) : 100;
  const curStreak = doss.streak || 1;
  const curShields = doss.shields !== undefined ? doss.shields : 1;
  const shieldsBar = '🛡️'.repeat(Math.max(0, curShields)) + '⚪'.repeat(Math.max(0, 3 - curShields));

  let rankTitle = '🌱 Искатель английских слов (Уровень 1)';
  if (conducted.length >= 15 || bank.length >= 60) rankTitle = '👑 Магистр английской лиги (Уровень 4)';
  else if (conducted.length >= 8 || bank.length >= 35) rankTitle = '🚀 Покоритель грамматики (Уровень 3)';
  else if (conducted.length >= 4 || bank.length >= 15) rankTitle = '⚡ Мастер правил и миссий (Уровень 2)';

  const displayName = actor?.fullName || st.name;

  let text = `🏆 *ПАСПОРТ ПРОГРЕССА И ДОСТИЖЕНИЙ*\n`;
  text += `👤 *Ученик:* ${displayName} (${st.grade || 'школьник'})\n`;
  text += `🎖 *Текущий ранг:* ${rankTitle}\n`;
  text += `━━━━━━━━━━━━━━\n`;
  text += `📊 *ГЛАВНЫЕ ПОКАЗАТЕЛИ:*\n`;
  text += `• 📚 *Пройдено уроков с Игорем:* ${conducted.length}\n`;
  text += `• ✅ *Выполнено ДЗ (с фото тетрадки):* ${fixedHwCount} из ${totalHw || conducted.length} (${stabilityPct}% стабильности)\n`;
  text += `• 🔥 *Ударная серия (Streak):* ${curStreak} ДЗ подряд\n`;
  text += `• 🛡️ *Щиты заморозки стрика:* ${shieldsBar} (${curShields}/3)\n`;
  text += `• 🔤 *Активный словарный запас:* ${bank.length} слов и выражений\n\n`;

  if (topicsMastered.length > 0) {
    text += `🧠 *ОСВОЕННЫЕ ТЕМЫ И МИССИИ:*\n`;
    topicsMastered.slice(0, 6).forEach((t, i) => {
      text += `  ${i + 1}. 🌟 ${t}\n`;
    });
    text += `\n`;
  }

  const sampleWords = bank.slice(0, 8).map(w => w.word).join(', ');
  if (sampleWords) {
    text += `💎 *В копилке слов:* ${sampleWords}${bank.length > 8 ? ` и ещё +${bank.length - 8} слов` : ''}\n\n`;
  }

  const nextShieldIn = 5 - (curStreak % 5);
  if (forParent) {
    text += `👨‍👩‍👧 *Комментарий для родителей:* система построена по методике коротких регулярных шагов (10–15 минут на каждое ДЗ с обязательной рукописной фиксацией в тетради по фото). Это формирует у ребёнка прочную грамматическую базу и привычку заниматься без стресса! 🌟`;
  } else {
    text += `🎁 *Следующая награда:* сдай ещё *${nextShieldIn} ДЗ подряд*, чтобы получить новый *🛡️ Щит заморозки стрика*! Продолжай в том же духе! 🚀`;
  }

  return text;
}

async function broadcastInnovationsToStudents(targetStudent = null) {
  const students = targetStudent
    ? [targetStudent]
    : ((await db.from('students').select('*').order('name')).data || []);

  const sentTo = [];
  for (const st of students) {
    const doss = parseStudentDossierBot(st);
    const targetIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
    if (targetIds.length === 0) continue;

    // Убедимся, что у каждого ученика записан стартовый Щит заморозки (если ещё не был сохранён)
    if (!st.schedule || !st.schedule.includes('[ЩИТЫ_СТРИКА]:')) {
      // [FIX] запись щита — под локом досье с перечитыванием свежей строки
      await withDossierLock(async () => {
        const { data: freshSt, error: freshReadError } = await db.from('students').select('*').eq('id', st.id).maybeSingle();
        if (freshReadError || !freshSt) throw new Error('Не удалось перечитать досье перед сохранением щита: ' + (freshReadError?.message || 'профиль не найден'));
        const freshDoss = parseStudentDossierBot(freshSt);
        if (freshSt && freshSt.schedule && freshSt.schedule.includes('[ЩИТЫ_СТРИКА]:')) return;
        freshDoss.shields = Math.max(1, freshDoss.shields || 1);
        const updatedSched = serializeStudentDossierBot(freshDoss);
        const { error: shieldSaveError } = await db.from('students').update({ schedule: updatedSched }).eq('id', st.id);
        if (shieldSaveError) throw new Error('Не удалось сохранить стартовый щит: ' + shieldSaveError.message);
        st.schedule = updatedSched;
      });
    }

    const lastLs = await getLatestLessonWithMaterials(st.id);
    for (const tid of targetIds) {
      const actor = resolveStudentActor(st, tid);
      const msg = buildStudentInnovationsAndShieldMessage(st, actor);
      const kbMarkup = buildStudentKeyboard(st, lastLs, tid);
      await sendCleanMessage(tid, msg, { reply_markup: kbMarkup }).catch(() => {});
      sentTo.push(`${actor.displayLabel}`);
    }
  }
  return sentTo;
}

function isChatAuthorizedForStudent(chatId, st) {
  if (!st) return false;
  const cid = String(chatId).trim();
  if (cid === ADMIN_CHAT_ID) return true;
  const doss = parseStudentDossierBot(st);
  const parentIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
  const studentIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
  return parentIds.includes(cid) || studentIds.includes(cid);
}

function isChatAuthorizedForParentBilling(chatId, st) {
  if (!st) return false;
  const cid = String(chatId).trim();
  if (cid === ADMIN_CHAT_ID) return true;
  const doss = parseStudentDossierBot(st);
  const parentIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
  return parentIds.includes(cid);
}

async function buildParentPaymentStatusMessage(st) {
  if (!st) return { text: 'Ученик не найден.', unpaidCount: 0, totalAmount: 0 };
  const defaultPrice = Number(st.price) || 0;
  const { data: lessons, error: lessonsError } = await db.from('lessons')
    .select('id, date, topic, status, paid, homework')
    .eq('student_id', st.id)
    .eq('status', 'Проведен')
    .order('date', { ascending: true });
  if (lessonsError) throw new Error('Не удалось получить историю оплат: ' + lessonsError.message);

  const conducted = lessons || [];
  const unpaid = conducted.filter(l => !l.paid);
  const getLsPrice = (l) => {
    const m = (l?.homework || '').match(/\[ЦЕНА_УРОКА:(\d+(?:\.\d+)?)\]/);
    return m ? Number(m[1]) : defaultPrice;
  };
  const totalAmount = unpaid.reduce((acc, l) => acc + getLsPrice(l), 0);

  if (unpaid.length === 0) {
    return {
      unpaidCount: 0,
      totalAmount: 0,
      text:
        `💳 *Статус оплаты (${st.name}):*\n\n` +
        `✅ *Задолженности нет!* Все проведённые занятия (${conducted.length} шт.) полностью оплачены. 🌟\n` +
        (defaultPrice > 0 ? `💰 Текущая стоимость 1 занятия: *${defaultPrice} BYN* (бел. руб.).` : '')
    };
  }

  const lines = unpaid.map((l, idx) => {
    const dStr = new Date(l.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', day: '2-digit', month: '2-digit', year: 'numeric' });
    const topicPart = l.topic ? ` — _${l.topic}_` : '';
    const lsPrice = getLsPrice(l);
    const pricePart = lsPrice > 0 ? ` (*${lsPrice} BYN*)` : '';
    return `  ${idx + 1}. 📅 *${dStr}*${topicPart}${pricePart}`;
  });

  let text = `💳 *Расчёт по оплате (${st.name}):*\n\n`;
  text += `📌 *Неоплаченных проведённых уроков:* *${unpaid.length}*\n`;
  if (defaultPrice > 0) {
    text += `💰 *Текущая ставка за 1 урок:* ${defaultPrice} BYN\n`;
  }
  text += `\n🗓 *Даты неоплаченных занятий:*\n${lines.join('\n')}\n\n`;
  text += `━━━━━━━━━━━━━━\n`;
  text += totalAmount > 0
    ? `💵 *Итого к оплате:* *${totalAmount} BYN* (бел. руб.)\n\n`
    : `⚠️ _Стоимость занятия уточните у преподавателя Игоря._\n\n`;
  text += `_Если вы уже перевели оплату, просто напишите сюда — Игорь отметит в системе!_ 😊`;

  return { unpaidCount: unpaid.length, totalAmount, text };
}

async function tryAutoBindParentByUsername(chatId, fromUser) {
  const uname = (fromUser?.username || '').toLowerCase().replace(/^@/, '').trim();
  const fname = `${fromUser?.first_name || ''} ${fromUser?.last_name || ''}`.toLowerCase();
  const { data: allStudents, error: studentsReadError } = await db.from('students').select('*');
  if (studentsReadError) throw new Error('Не удалось загрузить учеников для Telegram-привязки: ' + studentsReadError.message);
  let matched = null;

  for (const st of (allStudents || [])) {
    const doss = parseStudentDossierBot(st);
    const expectedUnames = (doss.parentTgUser || '').split(',').map(u => u.toLowerCase().replace(/^@/, '').trim()).filter(Boolean);
    if (uname && expectedUnames.includes(uname)) {
      matched = st;
      break;
    }
    if (uname === 'maxgarret' && st.name.toLowerCase().includes('воронин')) {
      matched = st;
      break;
    }
    if (!doss.parentTgId && (uname.includes('kuroch') || fname.includes('курочк')) && st.name.toLowerCase().includes('курочкин')) {
      matched = st;
      break;
    }
    if (!doss.parentTgId && (uname.includes('korshuk') || fname.includes('коршук')) && st.name.toLowerCase().includes('коршук')) {
      matched = st;
      break;
    }
  }
  if (!matched) return null;

  const bindUser = (uname === 'maxgarret' && !fromUser?.first_name) ? { ...fromUser, first_name: 'Максим' } : fromUser;
  const doss = await bindParentConnectionBot(matched, chatId, bindUser);

  const pMsg = buildParentInnovationsMessage(matched, chatId);
  const pKb = {
    inline_keyboard: [
      [{ text: '🏆 Паспорт прогресса (PNG + отчёт)', callback_data: `parent_milestone_card:${matched.id}` }],
      [{ text: '📊 Свежий отчёт об успеваемости', callback_data: `parent_req_report:${matched.id}` }, { text: '📚 Текущее ДЗ ребёнка', callback_data: `parent_view_hw:${matched.id}` }]
    ]
  };
  await sendCleanMessage(chatId, pMsg, { reply_markup: pKb });
  await bot.sendMessage(ADMIN_CHAT_ID, `🎉 *Родитель ученика ${matched.name} (${doss.parentTgUser}) подключился к боту!*\nTelegram ID привязан автоматически, а приветствие с принципом ДЗ и нововведениями уже доставлено! 🚀`, { parse_mode: 'Markdown' }).catch(() => {});
  return matched;
}

async function broadcastInnovationsToParents(targetStudent = null) {
  const students = targetStudent
    ? [targetStudent]
    : ((await db.from('students').select('*').order('name')).data || []);

  const sentTo = [];
  const seenParentIds = new Set();
  for (const st of students) {
    const doss = parseStudentDossierBot(st);
    const parentIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
    if (parentIds.length === 0) continue;

    const kb = {
      inline_keyboard: [
        [{ text: '🏆 Паспорт прогресса (PNG + отчёт)', callback_data: `parent_milestone_card:${st.id}` }],
        [{ text: '📊 Свежий отчёт об успеваемости', callback_data: `parent_req_report:${st.id}` }, { text: '📚 Текущее ДЗ ребёнка', callback_data: `parent_view_hw:${st.id}` }]
      ]
    };

    for (const pid of parentIds) {
      const dedupKey = `${pid}_${st.id}`;
      if (seenParentIds.has(dedupKey)) continue;
      seenParentIds.add(dedupKey);
      const msg = buildParentInnovationsMessage(st, pid);
      await sendCleanMessage(pid, msg, { reply_markup: kb }).catch(() => {});
      sentTo.push(`👨‍👩‍👧 Родитель: ${st.name}`);
    }
  }
  return sentTo;
}


async function generateMilestonePassportPng(st, actor = null) {
  if (!st) return null;
  try {
    const doss = parseStudentDossierBot(st);
    const bank = await getStudentVocabularyBank(st);
    const { data: allLs } = await db.from('lessons')
      .select('topic, homework, status')
      .eq('student_id', st.id)
      .eq('status', 'Проведен');
    const conducted = allLs || [];
    let fixedHw = 0, totalHw = 0;
    for (const l of conducted) {
      const hw = l.homework || '';
      if (cleanHomeworkTextBot(hw).length > 5 || hw.includes('[КАРТОЧКИ_ДЗ]') || hw.includes('[ФОТО_ДЗ_СДАНО') || hw.includes('[ДЗ_СДАНО')) {
        totalHw++;
        if (hw.includes('[ФОТО_ДЗ_СДАНО') || hw.includes('[ДЗ_СДАНО') || hw.includes('[ДЗ_ПРОВЕРЕНО')) fixedHw++;
      }
    }
    const stabilityPct = totalHw > 0 ? Math.round((fixedHw / totalHw) * 100) : 100;
    const streak = doss.streak || 1;
    const shields = doss.shields !== undefined ? doss.shields : 1;
    const displayName = actor?.fullName || st.name;

    let rank = 'Level 1: Word Explorer';
    if (conducted.length >= 15 || bank.length >= 60) rank = 'Level 4: English Champion';
    else if (conducted.length >= 8 || bank.length >= 35) rank = 'Level 3: Grammar Conqueror';
    else if (conducted.length >= 4 || bank.length >= 15) rank = 'Level 2: Rule Master';

    const vocabScore = Math.min(100, Math.max(25, bank.length * 2));
    const lessonsScore = Math.min(100, Math.max(25, conducted.length * 7));
    const streakScore = Math.min(100, Math.max(20, streak * 10));
    const shieldScore = Math.min(100, Math.max(33, shields * 33));

    const chartConfig = {
      type: 'radar',
      data: {
        labels: [
          `Homework (${stabilityPct}%)`,
          `Vocabulary (${bank.length} words)`,
          `Lessons (${conducted.length})`,
          `Streak (${streak}d)`,
          `Shields (${shields}/3)`
        ],
        datasets: [{
          label: `${displayName} • ${rank}`,
          data: [stabilityPct, vocabScore, lessonsScore, streakScore, shieldScore],
          backgroundColor: 'rgba(13, 148, 136, 0.28)',
          borderColor: '#0d9488',
          borderWidth: 3,
          pointBackgroundColor: '#f97316',
          pointRadius: 5
        }]
      },
      options: {
        plugins: {
          title: {
            display: true,
            text: [`ENGLISH PROGRESS PASSPORT: ${displayName.toUpperCase()}`, `${rank}  |  Streak: ${streak}  |  Shields: ${shields}/3`],
            color: '#0f172a',
            font: { size: 16, weight: 'bold' }
          },
          legend: { display: false }
        },
        scales: {
          r: {
            min: 0,
            max: 100,
            ticks: { stepSize: 25, backdropColor: 'transparent', color: '#64748b' },
            pointLabels: { font: { size: 13, weight: 'bold' }, color: '#1e293b' },
            grid: { color: '#cbd5e1' },
            angleLines: { color: '#cbd5e1' }
          }
        }
      }
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const resp = await fetch('https://quickchart.io/chart', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: '4',
          backgroundColor: '#f8fafc',
          width: 680,
          height: 500,
          format: 'png',
          chart: chartConfig
        })
      });
      if (!resp.ok) return null;
      const arrBuf = await resp.arrayBuffer();
      return Buffer.from(arrBuf);
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    console.warn('Milestone PNG generation skipped:', e.message);
    return null;
  }
}

async function buildDailyTutorMorningBrief() {
  const todayMinsk = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });
  const { data: allStudents } = await db.from('students').select('*').order('name');
  const { data: plannedLessons } = await db.from('lessons')
    .select('*, students(name, grade, schedule)')
    .eq('status', 'Запланирован')
    .order('date', { ascending: true });

  const todayLessons = (plannedLessons || []).filter(l => {
    const lsMinsk = new Date(l.date).toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });
    return lsMinsk === todayMinsk;
  });

  if (todayLessons.length === 0) {
    return {
      hasLessons: false,
      text: `☀️ *Утренний бриф по урокам (${todayMinsk}):*\nНа сегодня запланированных уроков в календаре нет. Отличный день для методических заготовок или отдыха! ☕`,
      kb: [[{ text: '📊 Общая сводка по всем ученикам', callback_data: 'teacher_all_students_overview' }]]
    };
  }

  let text = `☀️ *УТРЕННИЙ БРИФ ПО УРОКАМ НА СЕГОДНЯ (${todayMinsk})*\n`;
  text += `📚 Всего занятий сегодня: *${todayLessons.length}*\n\n`;
  const kb = [];

  for (const ls of todayLessons) {
    const st = (allStudents || []).find(s => s.id === ls.student_id) || ls.students || { id: ls.student_id, name: 'Ученик' };
    const doss = parseStudentDossierBot(st);
    const timeStr = new Date(ls.date).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' });
    const lastConducted = await getLatestLessonWithMaterials(st.id);
    const hwSum = lastConducted ? getHwCompletionSummary(st, lastConducted) : null;

    // Поиск темы ~2 недели назад по Эббингаузу
    let ebbTopic = '';
    try {
      const { data: pastLs } = await db.from('lessons').select('date, topic').eq('student_id', st.id).eq('status', 'Проведен').order('date', { ascending: false }).limit(20);
      const nowMs = Date.now();
      const ebb = (pastLs || []).find(p => {
        const diffDays = (nowMs - new Date(p.date).getTime()) / 86400000;
        return diffDays >= 10 && diffDays <= 24 && p.topic;
      });
      if (ebb) ebbTopic = `${ebb.topic} (${new Date(ebb.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' })})`;
    } catch (_) {}

    const hwIcon = !hwSum ? '➖ нет прошлого ДЗ' : (hwSum.canSubmit ? `✅ СДАНО (${hwSum.pct}% + 📸)` : `⏳ НЕ СДАНО (${hwSum.pct}%${hwSum.hasNotebookPhoto ? '' : ', без фото'})`);
    text += `🕐 *${timeStr}* — *${st.name}*\n`;
    if (ls.topic) text += `• План сегодня: _${ls.topic}_\n`;
    if (lastConducted?.topic) text += `• Прошлое ДЗ («${lastConducted.topic}»): *${hwIcon}*\n`;
    if (hwSum?.groupBreakdownText) text += `  ${hwSum.groupBreakdownText.replace(/\n/g, '\n  ')}\n`;
    if (doss.errors) text += `• ⚠️ Ошибки в фокусе: _${doss.errors.slice(0, 120)}_\n`;
    if (ebbTopic) text += `• 🔄 Повторить (Эббингауз): _${ebbTopic}_\n`;
    text += `\n`;

    const row = [{ text: `📋 Разминка: ${st.name.split(' ')[0]}`, callback_data: `teacher_lesson_warmup:${st.id}` }];
    if (hwSum && !hwSum.canSubmit && doss.tgId) {
      row.push({ text: `🔔 Пнуть про ДЗ`, callback_data: `teacher_nudge_st:${st.id}` });
    }
    kb.push(row);
  }

  return { hasLessons: true, text, kb };
}

async function sendWeekendEbbinghausBonus(targetStudentId = null) {
  const { data: students } = targetStudentId
    ? await db.from('students').select('*').eq('id', targetStudentId)
    : await db.from('students').select('*').order('name');
  if (!students || students.length === 0) return [];

  const sentTo = [];
  for (const st of students) {
    const doss = parseStudentDossierBot(st);
    const targetIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
    if (targetIds.length === 0) continue;

    const lastLs = await getLatestLessonWithMaterials(st.id);
    if (lastLs) {
      const sum = getHwCompletionSummary(st, lastLs);
      // Отправляем выходной бонус только если текущее ДЗ уже сделано (чтобы не перегружать!)
      if (!sum.canSubmit && !targetStudentId) continue;
    }

    const { data: pastLs } = await db.from('lessons').select('date, topic').eq('student_id', st.id).eq('status', 'Проведен').order('date', { ascending: false }).limit(20);
    const nowMs = Date.now();
    const ebb = (pastLs || []).find(p => {
      const diffDays = (nowMs - new Date(p.date).getTime()) / 86400000;
      return diffDays >= 10 && diffDays <= 28 && p.topic;
    });
    if (!ebb) continue;

    const bonusPrompt = `Ты — весёлый игровой наставник по английскому для ученика ${st.name} (${st.grade || 'школьник'}).
~2 недели назад мы проходили тему: "${ebb.topic}".
Придумай ОДИН супер-короткий, увлекательный 60-секундный бонус-вопрос выходного дня (на повторение по кривой Эббингауза) за +15 XP!
Формат (без звёздочек **):
🔄 БОНУС ВЫХОДНОГО ДНЯ (+15 XP)
Помнишь нашу тему «${ebb.topic}»? Попробуй ответить на 1 быстрый вопрос:
[1 чёткий вопрос или мини-перевод по интересам ученика]
👇 Напиши ответ прямо сюда — это займёт меньше минуты!`;

    const res = await executeFunctionCall('generate_lesson_plan', { prompt: bonusPrompt });
    const bonusText = res?.generated_plan;
    if (!bonusText) continue;

    for (const tid of targetIds) {
      activeStudentQuizzes.set(String(tid), { quizText: bonusText, studentName: st.name, studentId: st.id, lessonId: lastLs?.id || '', createdAt: Date.now() });
      await sendCleanMessage(tid, bonusText, { reply_markup: buildStudentKeyboard(st, lastLs, tid) }).catch(() => {});
      sentTo.push(`${st.name} (${ebb.topic})`);
    }
    schedulePersistBotSessions();
  }
  return sentTo;
}


async function handleTeacherVoiceLessonDebrief(chatId, rawText) {
  const { data: allSt } = await db.from('students').select('*').order('name');
  const st = matchStudent(allSt || [], rawText);
  if (!st) {
    return bot.sendMessage(chatId, '⚠️ Понял, что это итоги урока, но не расслышал имя ученика. Назови имя (например: *«Провели урок с Соней...»*).', { parse_mode: 'Markdown' });
  }

  bot.sendChatAction(chatId, 'typing');
  const doss = parseStudentDossierBot(st);
  const { data: recentLs } = await db.from('lessons').select('*').eq('student_id', st.id).order('date', { ascending: false }).limit(5);
  const todayMinsk = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });
  let targetLs = (recentLs || []).find(l => new Date(l.date).toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' }) === todayMinsk)
    || (recentLs || []).find(l => l.status === 'Запланирован')
    || (recentLs || [])[0];

  const extractPrompt = `Ты — умный методист-ассистент преподавателя английского Игоря.
Игорь только что надиктовал итоги проведённого урока с учеником ${st.name} (${st.grade || ''}):
"""
${rawText}
"""
Текущая тема урока в календаре: "${targetLs?.topic || 'не указана'}".
Предыдущие ошибки ученика: "${doss.errors || 'нет'}".

Верни СТРОГО валидный JSON:
{
  "topic": "Чёткая тема урока на английском/русском (если не названа, оставь или уточни по смыслу)",
  "debrief_notes": "Краткая выжимка итогов урока для базы (что прошли, как занимался ученик)",
  "errors": "Конкретные ошибки/слабые места, которые прозвучали (или пустая строка)",
  "homework": "Короткое 15-минутное ДЗ: 5 слов по теме + 4 коротких письменных предложения для тетрадки (БЕЗ ответов и БЕЗ звёздочек **)",
  "parent_report": "Тёплое короткое сообщение для родителей (до 550 символов): похвалить ребёнка, назвать тему, над чем работали и какое ДЗ задано"
}`;

  const aiRes = await executeFunctionCall('generate_lesson_plan', { prompt: extractPrompt });
  let parsed = null;
  try {
    const m = aiRes?.generated_plan?.match(/\{[\s\S]*\}/);
    if (m) parsed = JSON.parse(m[0]);
  } catch (_) {}

  const finalTopic = parsed?.topic || targetLs?.topic || 'Урок английского языка';
  const debriefNotes = parsed?.debrief_notes || rawText;
  const hwText = parsed?.homework || 'Повторить слова урока и составить 4 предложения в тетради.';
  const parentRep = parsed?.parent_report || `Здравствуйте! 👋 Сегодня провели урок с ${st.name} по теме «${finalTopic}». Задали короткое ДЗ на 15 минут!`;

  let newHw = hwText;
  if (debriefNotes) newHw += `\n\n[ДЕБРИФИНГ]:\n${debriefNotes}\n[/ДЕБРИФИНГ]`;
  if (parentRep) newHw += `\n\n[ОТЧЕТ_РОДИТЕЛЮ]:\n${parentRep}\n[/ОТЧЕТ_РОДИТЕЛЮ]`;

  if (targetLs && targetLs.id) {
    // Сохраняем старую презентацию/сценарий, если были прикреплены к запланированному уроку
    const oldHw = targetLs.homework || '';
    const oldScen = oldHw.match(/\[СЦЕНАРИЙ_УРОКА\]:[\s\S]*?\[\/СЦЕНАРИЙ_УРОКА\]/);
    const oldPresText = oldHw.match(/\[ПРЕЗЕНТАЦИЯ_ТЕКСТ\]:[\s\S]*?\[\/ПРЕЗЕНТАЦИЯ_ТЕКСТ\]/);
    if (oldScen) newHw += `\n\n${oldScen[0]}`;
    if (oldPresText) newHw += `\n\n${oldPresText[0]}`;

    const { error: lessonSaveError } = await db.from('lessons').update({
      topic: finalTopic,
      homework: newHw,
      status: 'Проведен'
    }).eq('id', targetLs.id);
    if (lessonSaveError) throw new Error('Не удалось сохранить итоги урока: ' + lessonSaveError.message);
    targetLs.topic = finalTopic;
    targetLs.homework = newHw;
    targetLs.status = 'Проведен';
  } else {
    const { data: created, error: lessonCreateError } = await db.from('lessons').insert({
      student_id: st.id,
      date: new Date().toISOString(),
      topic: finalTopic,
      homework: newHw,
      status: 'Проведен',
      paid: false
    }).select().single();
    if (lessonCreateError || !created) throw new Error('Не удалось создать запись проведённого урока: ' + (lessonCreateError?.message || 'пустой ответ базы'));
    targetLs = created;
  }

  let errorsSaved = false;
  let errorsSaveWarning = '';
  if (parsed?.errors && parsed.errors.trim()) {
    try {
      await saveHwWarmupErrorsToDossier(st, parsed.errors, st.name, parsed.errors);
      errorsSaved = true;
    } catch (e) {
      errorsSaveWarning = `⚠️ *Итоги урока сохранены, но ошибки не попали в память:* ${e.message}\n`;
    }
  }

  const summaryMsg =
    `🎙️ *Итоги урока с ${st.name} сохранены в базу!* ✅\n\n` +
    `📚 *Тема:* ${finalTopic}\n` +
    `📝 *Дебрифинг:* ${debriefNotes}\n` +
    `${errorsSaved ? `⚠️ *Ошибки записаны в память:* ${parsed.errors}\n` : errorsSaveWarning}` +
    `\n📌 *Сгенерированное 15-мин ДЗ:*\n${hwText}\n\n` +
    `👨‍👩‍👧 *Черновик отчёта родителю:*\n${parentRep}`;

  const kb = [
    [{ text: '🚀 Отправить ДЗ ученику + отчёт родителю', callback_data: `debrief_send_all:${targetLs.id}` }],
    [{ text: '👦 Отправить ДЗ только ученику', callback_data: `debrief_send_st:${targetLs.id}` }]
  ];
  await sendCleanMessage(chatId, summaryMsg, { reply_markup: { inline_keyboard: kb } });
}

function addStudentXp(studentId, lessonId, userId, userName, amount, tagKey = '') {
  // [FIX] передаём tagKey, чтобы XP Арины и Матвея (группа) не смешивались в общем слоте
  const prog = getPracticeProgress(studentId, lessonId, tagKey || '');
  if (!prog.userScores) prog.userScores = {};
  const uid = String(userId);
  if (!prog.userScores[uid]) {
    prog.userScores[uid] = { name: userName || 'Ученик', xp: 0 };
  }
  prog.userScores[uid].xp += amount;
  if (userName && userName !== 'Ученик') prog.userScores[uid].name = userName;
  if (typeof schedulePersistBotSessions === 'function') schedulePersistBotSessions();
  return prog.userScores[uid].xp;
}

function getLeaderboardText(studentId, lessonId) {
  const prog = getPracticeProgress(studentId, lessonId);
  const scores = Object.values(prog.userScores || {});
  if (scores.length <= 1) return '';
  scores.sort((a, b) => b.xp - a.xp);
  let text = '\n\n🏆 *Битва за звёзды (Звёздный зачёт):*\n';
  for (const s of scores) {
    const icon = s.name.toLowerCase().includes('арин') ? '🐉' : (s.name.toLowerCase().includes('матве') ? '🚀' : '⭐');
    text += `${icon} *${s.name}:* ${s.xp} XP\n`;
  }
  return text;
}

function formatToTelegramHtml(text) {
  if (!text) return '';
  let str = String(text);
  // 0. Unescape markdown-escaped underscores/asterisks (e.g. \_\_\_\_\_ -> _____)
  str = str.replace(/\\_/g, '_').replace(/\\\*/g, '*');
  // 1. Convert bullet lists at line starts (* item or - item) to bullet emoji •
  str = str.replace(/^(\s*)[*-]\s+/gm, '$1• ');
  // 2. Escape HTML special characters
  str = str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // 3. Convert headers: ### Header or ## Header -> <b>Header</b>
  str = str.replace(/^#{1,6}\s*(.+)$/gm, '<b>$1</b>');
  // 4. Convert bold: **text** or __text__ -> <b>text</b> (skip fill-in-the-blank lines like _____)
  str = str.replace(/\*\*(.*?)\*\*/g, '<b>$1</b>');
  str = str.replace(/(?<!_)__([^_\n]+)__(?!_)/g, '<b>$1</b>');
  // 5. Convert italic: *text* or _text_ -> <i>text</i> (preserve fill-in-the-blank _____)
  str = str.replace(/\*([^*\n]+)\*/g, '<i>$1</i>');
  str = str.replace(/(?<![_a-zA-Z0-9])_([^_\n]+)_(?![_a-zA-Z0-9])/g, '<i>$1</i>');
  // 6. Monospace: `code`
  str = str.replace(/`([^`]+)`/g, '<code>$1</code>');
  // 7. Strip ANY remaining stray asterisks so text is pristine
  str = str.replace(/\*+/g, '');
  return str.trim();
}

async function sendCleanMessage(chatId, text, options = {}) {
  const safeText = String(text || '');
  const MAX_CHUNK = 3700;
  // Разбиваем длинные сообщения (>3700 симв.) по переносам строк, чтобы НИКОГДА не получать ETELEGRAM: 400 message is too long!
  if (safeText.length <= MAX_CHUNK) {
    const html = formatToTelegramHtml(safeText);
    if (html.length <= 4050) {
      try {
        return await bot.sendMessage(chatId, html, {
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          ...options
        });
      } catch (err) {
        const plain = safeText.replace(/[*_`#]/g, '').trim().slice(0, 4050);
        return await bot.sendMessage(chatId, plain, options);
      }
    }
  }

  const lines = safeText.split('\n');
  const chunks = [];
  let cur = '';
  for (const line of lines) {
    if ((cur + '\n' + line).length > MAX_CHUNK && cur.length > 0) {
      chunks.push(cur);
      cur = line.slice(0, MAX_CHUNK);
    } else {
      cur = cur ? (cur + '\n' + line) : line.slice(0, MAX_CHUNK);
    }
  }
  if (cur) chunks.push(cur);

  let lastRes = null;
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const chunkOpts = isLast ? options : {};
    const htmlChunk = formatToTelegramHtml(chunks[i]);
    try {
      lastRes = await bot.sendMessage(chatId, htmlChunk, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...chunkOpts
      });
    } catch (err) {
      const plainChunk = chunks[i].replace(/[*_`#]/g, '').trim().slice(0, 4050);
      lastRes = await bot.sendMessage(chatId, plainChunk, chunkOpts);
    }
  }
  return lastRes;
}

async function sendTtsAudio(chatId, phrase, title = 'Произношение слов', caption = '🔊 Послушай произношение на английском') {
  if (!phrase || !phrase.trim()) return;
  try {
    const ttsUrl = 'https://translate.google.com/translate_tts?ie=UTF-8&tl=en&client=tw-ob&q=' + encodeURIComponent(phrase.trim().slice(0, 300));
    const res = await fetch(ttsUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      await bot.sendAudio(chatId, buf, {
        title: title,
        performer: 'English Tutor',
        caption: caption
      }, { filename: 'pronunciation.mp3', contentType: 'audio/mpeg' }).catch(() => {});
    }
  } catch (err) {
    console.warn('TTS sendAudio error:', err.message);
  }
}

function getLessonFlashcards(scenarioText, hwText = '', topicText = '', dossVocab = '') {
  const cards = [];
  // Приоритет — материалам конкретного урока, а не старому общему словарю досье
  const text = (scenarioText || '') + '\n' + (hwText || '') + '\n' + (dossVocab || '');

  const addCard = (enRaw, ipaRaw, ruRaw, exRaw = '') => {
    const en = (enRaw || '')
      .replace(/\*\*/g, '')
      .replace(/^(?:example|e\.g\.|word|phrase|expression|task|item)\s*[:\-–—]?\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    const ipa = ipaRaw ? ('[' + ipaRaw.replace(/^[\[\/]|[\]\/]$/g, '').trim() + ']') : '';
    let ru = (ruRaw || '').replace(/\*\*/g, '').replace(/\s*[—–-]\s*.*$/, '').replace(/[·•|].*$/, '').trim();
    const ex = (exRaw || '').trim();
    if (!/[а-яА-ЯёЁ]/.test(ru)) return;
    if (ru.length < 2 || ru.length > 55) return;
    if (/^(?:по желанию|обязательно|необязательно|необязательный|часть дня|точное время|день недели|повторяем|устно|письменно|бонус)/i.test(ru)) return;
    if (!/^[A-Za-z][A-Za-z\s'\/-]{1,32}$/.test(en)) return;
    if (en.split(/\s+/).length > 4) return;
    const lowerEn = en.toLowerCase();
    if ([
      'mistakes', 'words', 'prepositions', 'checklist', 'places', 'trees', 'animals', 'birds',
      'grammar', 'practice', 'step', 'shag', 'slide', 'unit', 'lesson', 'mission', 'rule', 'trap',
      'skyrim', 'spore', 'example', 'word', 'expression', 'translation',
      'creative', 'vocabulary', 'repetition', 'reading', 'speaking', 'listening', 'writing',
      'phonics', 'warmup', 'warm-up', 'bonus', 'optional',
      'in', 'on', 'at', 'to', 'of', 'for', 'the', 'a', 'an', 'by', 'with', 'from', 'and', 'or', 'but'
    ].includes(lowerEn)) return;
    if (!cards.find(c => c.en.toLowerCase() === lowerEn)) {
      cards.push({ en, ipa, ru, ex });
    }
  };

  // 1. Extract from presentation slides & text: word [ipa] / /ipa/ (with or without dash) russian translation
  const ipaRegex = /\b([A-Za-z][A-Za-z\s'-]{1,26}?)\s+[\[\/]([^\]\/\n]{1,32})[\]\/]\s*(?:[—–-]\s*)?([а-яА-ЯёЁ][а-яА-ЯёЁ\s,()\/-]{1,42}?)(?=\s+[A-ZА-ЯЁ0-9•|·]|\n|\.|\;|$)/g;
  let im;
  while ((im = ipaRegex.exec(text)) !== null) {
    addCard(im[1], im[2], im[3]);
  }

  // 2. Extract from Perplexity markdown tables: | word | /ipa/ | перевод | пример |
  const mdRegex = /\|\s*\*\*?([A-Za-z][A-Za-z\s'\/-]{1,26}?)\*\*?\s*\|\s*(?:[\[\/]([^\]\/|]+)[\]\/]\s*\|)?\s*([а-яА-ЯёЁ][^|\n]{1,45}?)\s*\|(?:\s*([^|\n]{0,70}?)\s*\|)?/g;
  let mm;
  while ((mm = mdRegex.exec(text)) !== null) {
    addCard(mm[1], mm[2] || '', mm[3], mm[4] || '');
  }

  // 3. Extract from bulleted / dashed lines (including inside slides)
  const lines = text.split(/[\n,;]+/);
  for (const l of lines) {
    const trimmed = l.replace(/^Слайд\s*\d+\s*:\s*/i, '').trim();
    if (!trimmed || trimmed.startsWith('Unit') || trimmed.startsWith('Today') || trimmed.startsWith('Mission') || trimmed.startsWith('Checklist')) continue;

    const m = trimmed.match(/^[•\d\s\-\*.]*([A-Za-z][A-Za-z\s'-]*?)\s*(?:[\[\/]([^\]\/]+)[\]\/])?\s+[—–-]\s+([^(\n]+)(?:\((.*?)\))?/);
    if (m && m[1] && m[3]) {
      addCard(m[1], m[2] || '', m[3], m[4] || '');
    }
  }

  return cards;
}

function shuffleFlashcardsArray(arr) {
  const copy = [...(arr || [])];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function getLessonFlashcardsDynamic(st, lastLs, materialsText, dossVocab = '', forceAiRefresh = false) {
  let cards = forceAiRefresh
    ? []
    : getLessonFlashcards(materialsText, lastLs?.homework || '', lastLs?._mergedTopic || lastLs?.topic || '', dossVocab);

  if (cards.length < 4 || forceAiRefresh) {
    const topicLabel = lastLs?._mergedTopic || lastLs?.topic || 'English practice';
    const contextSnippet = (materialsText || lastLs?.homework || dossVocab || topicLabel).slice(0, 12000);
    const aiPrompt = `Ты — методист английского языка для ученика ${st?.name || 'ученик'} (${st?.grade || '5-7 класс'}).
Тема урока: "${topicLabel}"
Материалы урока:
${contextSnippet}

Сгенерируй РОВНО 8 РАЗНЫХ, живых и полезных флеш-карточек (слов или устойчивых выражений) СТРОГО по теме и материалам ЭТОГО урока.
${forceAiRefresh ? 'Обязательно подбери ДРУГИЕ новые слова или словосочетания по этой же теме, чтобы они не повторялись с предыдущим набором!' : ''}
Формат — СТРОГО по одной карточке в строке, без звёздочек и без лишнего текста:
english word | [transcription] | русский перевод | Short example sentence in English.`;

    try {
      const genRes = await executeFunctionCall('generate_lesson_plan', { prompt: aiPrompt });
      const raw = genRes?.generated_plan || '';
      const aiCards = [];
      for (const line of raw.split('\n')) {
        const clean = line.replace(/^\d+[\.\)]\s*/, '').replace(/\*\*/g, '').trim();
        const parts = clean.split('|').map(p => p.trim());
        if (parts.length >= 3 && /^[A-Za-z]/.test(parts[0]) && /[а-яА-ЯёЁ]/.test(parts[2])) {
          aiCards.push({
            en: parts[0],
            ipa: parts[1] ? ('[' + parts[1].replace(/^[\[\/]|[\]\/]$/g, '').trim() + ']') : '',
            ru: parts[2],
            ex: parts[3] || ''
          });
        }
      }
      if (aiCards.length > 0) {
        cards = aiCards;
      }
    } catch (e) {
      console.warn('getLessonFlashcardsDynamic AI fallback error:', e.message);
    }
  }

  if (cards.length === 0) {
    const topLow = (lastLs?._mergedTopic || lastLs?.topic || '').toLowerCase();
    if (topLow.includes('shop') || topLow.includes('магазин')) {
      cards = [
        { en: 'department store', ipa: '[dɪˈpɑːtmənt stɔː]', ru: 'универмаг', ex: 'We bought clothes at the department store.' },
        { en: 'fitting room', ipa: '[ˈfɪtɪŋ ruːm]', ru: 'примерочная', ex: 'Where is the fitting room?' },
        { en: 'try on', ipa: '[traɪ ɒn]', ru: 'примерять (одежду)', ex: 'Can I try this jacket on?' },
        { en: 'customer', ipa: '[ˈkʌstəmə]', ru: 'покупатель', ex: 'The customer is choosing a sweater.' },
        { en: 'receipt', ipa: '[rɪˈsiːt]', ru: 'чек', ex: 'Keep the receipt after shopping.' }
      ];
    } else if (topLow.includes('day') || topLow.includes('housework') || topLow.includes('дела')) {
      cards = [
        { en: 'do housework', ipa: '[duː ˈhaʊswɜːk]', ru: 'делать дела по дому', ex: 'We do housework together on Saturday.' },
        { en: 'wash the dishes', ipa: '[wɒʃ ðə ˈdɪʃɪz]', ru: 'мыть посуду', ex: 'I usually wash the dishes after dinner.' },
        { en: 'tidy my room', ipa: '[ˈtaɪdi maɪ ruːm]', ru: 'убирать свою комнату', ex: 'I tidy my room every weekend.' },
        { en: 'make my bed', ipa: '[meɪk maɪ bed]', ru: 'заправлять постель', ex: 'I make my bed every morning.' },
        { en: 'take a shower', ipa: '[teɪk ə ˈʃaʊə]', ru: 'принимать душ', ex: 'I take a shower before breakfast.' }
      ];
    } else {
      cards = [
        { en: 'experience', ipa: '[ɪkˈspɪərɪəns]', ru: 'опыт', ex: 'It was an unforgettable experience.' },
        { en: 'achieve', ipa: '[əˈtʃiːv]', ru: 'достигать', ex: 'You can achieve great results!' },
        { en: 'explore', ipa: '[ɪkˈsplɔː]', ru: 'исследовать', ex: 'Let us explore new places.' },
        { en: 'improve', ipa: '[ɪmˈpruːv]', ru: 'улучшать', ex: 'Practice helps you improve your English.' },
        { en: 'recently', ipa: '[ˈriːsntli]', ru: 'недавно', ex: 'I have read an interesting book recently.' }
      ];
    }
  }

  return shuffleFlashcardsArray(cards);
}

function extractLessonScenario(homeworkText) {
  if (!homeworkText) return '';
  const match = homeworkText.match(/\[СЦЕНАРИЙ_УРОКА\]:([\s\S]*?)\[\/СЦЕНАРИЙ_УРОКА\]/);
  if (!match) return '';
  const text = match[1].trim();
  if (text.includes('pk!') || text.includes('p!kiW') || text.startsWith('PK\x03\x04')) return '';
  return text;
}

function extractPresentationText(homeworkText) {
  if (!homeworkText) return '';
  const match = homeworkText.match(/\[ПРЕЗЕНТАЦИЯ_ТЕКСТ\]:([\s\S]*?)\[\/ПРЕЗЕНТАЦИЯ_ТЕКСТ\]/);
  if (!match) return '';
  const text = match[1].trim();
  if (text.includes('pk!') || text.includes('p!kiW') || text.startsWith('PK\x03\x04')) return '';
  return text;
}

function extractAttachedCards(homeworkText) {
  if (!homeworkText) return { cleanHw: '', cards: [] };
  let cleanHw = homeworkText.replace(/\[СЦЕНАРИЙ_УРОКА\]:[\s\S]*?\[\/СЦЕНАРИЙ_УРОКА\]/, '').trim();
  const match = cleanHw.match(/\[КАРТОЧКИ_ДЗ\]:([\s\S]*?)\[\/КАРТОЧКИ_ДЗ\]/);
  if (!match) return { cleanHw, cards: [] };
  const cards = match[1].trim().split('||').map(s => s.trim()).filter(Boolean);
  cleanHw = cleanHw.replace(match[0], '').trim();
  return { cleanHw, cards };
}

async function sendCardsToChat(chatId, cards, captionPrefix = '🖼 Карточка от Игоря') {
  if (!cards || cards.length === 0) return;
  let igorIdx = 0;
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const isAutoWorksheet = card.includes(';name=bot_worksheet');
    const caption = isAutoWorksheet
      ? '✍️ Письменное задание для тетради'
      : `🖼 Карточка от Игоря #${++igorIdx}`;
    try {
      if (card.startsWith('data:image/')) {
        const base64Data = card.replace(/^data:image\/[^;]+(?:;[^,]+)*;base64,/, '');
        const buf = Buffer.from(base64Data, 'base64');
        await bot.sendPhoto(chatId, buf, { caption }, { filename: `card_${i + 1}.png`, contentType: 'image/png' });
      } else if (card.startsWith('http')) {
        await bot.sendPhoto(chatId, card, { caption });
      }
    } catch (e) {
      console.error('Failed to send card to', chatId, e.message);
    }
  }
}

async function sendHomeworkToStudentBot(st, lesson, isReminder = false, nextLessonDateStr = '') {
  const doss = parseStudentDossierBot(st);
  const targetIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
  if (targetIds.length === 0) return { sent: false, reason: 'no_tg_id' };
  
  const { cleanHw: noCardsHw, cards } = extractAttachedCards(lesson?.homework || '');
  const rawHw = cleanHomeworkTextBot(noCardsHw);
  const cleanVocab = cleanVocabularyBot(doss.vocab || '');
  if (!rawHw && !lesson?.topic && cards.length === 0) return { sent: false, reason: 'empty_hw' };

  const header = isReminder
    ? `⏰ *Привет, ${st.name}!*\nНапоминаю про домашнее задание по английскому языку${nextLessonDateStr ? ` к уроку *${nextLessonDateStr}*` : ''} 🇬🇧`
    : (lesson?.status === 'Запланирован'
        ? `📚 *Привет, ${st.name}!*\nМатериалы и задания к предстоящему уроку:`
        : `🇬🇧 *Привет, ${st.name}!*\nИтоги нашего урока и домашнее задание на следующий раз:`);

  let grammarCard = '';
  const hasGrammarInHw = /главн\w*\s+правил|шпаргалк|📖\s*правило/i.test(rawHw || '');
  const cachedRuleMatch = (lesson?.homework || '').match(/\[ПРАВИЛО_УРОКА\]:([\s\S]*?)\[\/ПРАВИЛО_УРОКА\]/i);
  if (!hasGrammarInHw && cachedRuleMatch && cachedRuleMatch[1].trim()) {
    grammarCard = `\n📖 *Шпаргалка по главному правилу урока:*\n${cachedRuleMatch[1].trim()}\n`;
  } else if (!hasGrammarInHw && lesson?.topic) {
    try {
      const presSnap = extractPresentationText(lesson?.homework || '') || '';
      const scenSnap = extractLessonScenario(lesson?.homework || '') || '';
      const gPrompt = `Ты — добрый преподаватель английского. Для ученика ${st.name} (${st.grade || ''}) по теме урока "${lesson.topic}" напиши КОРОТКУЮ, супер-понятную карточку-объяснение главного грамматического правила (4–6 строк, без звёздочек **):
1) Суть правила простыми словами и формула;
2) 2 коротких примера с переводом;
3) Главная частая ошибка, на которую обратить внимание.
${scenSnap ? 'Сценарий урока: ' + scenSnap.slice(0, 1200) : ''}
${presSnap ? 'Презентация: ' + presSnap.slice(0, 1200) : ''}`;
      const gRes = await Promise.race([
        executeFunctionCall('generate_lesson_plan', { prompt: gPrompt }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))
      ]);
      const gText = (gRes?.generated_plan || '').replace(/\*\*/g, '').replace(/\*/g, '').trim();
      if (gText && gText.length > 20) {
        grammarCard = `\n📖 *Шпаргалка по главному правилу урока:*\n${gText}\n`;
        if (lesson?.id && typeof lesson.homework === 'string' && !lesson.homework.includes('[ПРАВИЛО_УРОКА]:')) {
          const updatedHw = `${lesson.homework}\n[ПРАВИЛО_УРОКА]:\n${gText}\n[/ПРАВИЛО_УРОКА]`;
          const { error: grammarCacheError } = await db.from('lessons').update({ homework: updatedHw }).eq('id', lesson.id);
          if (!grammarCacheError) lesson.homework = updatedHw;
          else console.warn('Grammar card cache was not saved:', grammarCacheError.message);
        }
      }
    } catch (_) {}
  }

  let msg = `${header}\n\n`;
  if (lesson?.topic) msg += `📚 *Тема:* ${lesson.topic}\n`;
  if (grammarCard) msg += `${grammarCard}`;
  if (rawHw) msg += `\n📌 *Домашнее задание:*\n${rawHw}\n`;
  if (cards.length > 0) msg += `\n🖼 *Прикреплено карточек к уроку:* ${cards.length} шт. (отправлены выше)\n`;
  // Calculate progress bar & HW completion readiness
  const hwStatus = getHwCompletionSummary(st, lesson);
  const pct = hwStatus.pct;
  const filled = Math.round(pct / 10);
  const bar = '▓'.repeat(filled) + '░'.repeat(10 - filled);

  msg += `\n📊 *Готовность ДЗ:* [${bar}] *${pct}%* (для сдачи нужно минимум 75% + 📸 фото тетради)\n`;
  msg += `🔥 *Твоя серия (Streak):* ${doss.streak || 0} ДЗ подряд | 🛡️ *Щиты заморозки:* ${doss.shields ?? 1}/3\n`;
  const lbText = getLeaderboardText(st.id, lesson?.id);
  if (lbText) msg += lbText;
  msg += `\n🧭 *КАК СДЕЛАТЬ И СДАТЬ ДЗ (ПОШАГОВО):*\n`;
  msg += `1️⃣ Нажми кнопки *«🔤 5 слов урока»* и *«🃏 Флеш-карточки»* под этим сообщением — повтори слова и послушай произношение.\n`;
  msg += `2️⃣ Если забыл(а) правило — нажми *«📖 Правило урока»*, я объясню тему простыми словами с примерами.\n`;
  msg += `3️⃣ Пройди короткий *«📝 Тестик по уроку»* (это займёт 2 минуты).\n`;
  msg += `4️⃣ Выполни письменное задание (из Шага 2 и Шага 3 / с карточки) от руки в тетради и отправь *📸 ФОТО своей тетрадки* прямо сюда в чат — я сразу проверю и подскажу, если есть ошибки!\n`;
  msg += `5️⃣ После проверки фото нажми *«✅ Я сделал(а) ДЗ!»* — и твой огонёк Streak вырастет! 💪🚀`;

  const kbMarkup = buildStudentKeyboard(st, lesson);
  try {
    for (const tid of targetIds) {
      if (cards.length > 0) {
        await sendCardsToChat(tid, cards, '🖼 Карточка к ДЗ');
      }
      await bot.sendMessage(tid, msg, { parse_mode: 'Markdown', reply_markup: kbMarkup }).catch(() => {
        return bot.sendMessage(tid, msg, { reply_markup: kbMarkup });
      });
    }

    // Duplicate exact copy to teacher/admin so teacher sees word-for-word what the student receives
    const adminId = CHAT_ID || ADMIN_CHAT_ID;
    if (adminId && !targetIds.includes(String(adminId))) {
      try {
        if (cards.length > 0) {
          await sendCardsToChat(adminId, cards, `🖼 [Копия для преподавателя] Карточки ДЗ для ${st.name}`).catch(() => {});
        }
        const adminHeader = `👀 *[Копия для преподавателя — отправлено ученику ${st.name} (${lesson?.status === 'Запланирован' ? 'до урока' : 'после урока'})]:*\n` +
          `📊 *Готовность ДЗ ученика сейчас:* ${hwStatus.pct}% (${hwStatus.canSubmit ? 'Готов к сдаче ✅' : 'Ещё не достиг 75% 🔒'})\n\n`;
        await bot.sendMessage(adminId, adminHeader + msg, {
          parse_mode: 'Markdown',
          reply_markup: kbMarkup
        }).catch(() => {
          return bot.sendMessage(adminId, adminHeader + msg, { reply_markup: kbMarkup });
        });
      } catch (err) {
        console.warn('Teacher copy error:', err.message);
      }
    }

    return { sent: true };
  } catch (e) {
    return { sent: false, reason: e.message };
  }
}

let isProcessingLessonQueues = false;
// [FIX] счётчики неудачных попыток отправки из очередей: тег снимается только после успешной
// доставки; состояние и экспоненциальная задержка сохраняются в БД и переживают перезапуск
function bumpQueueAttempts(id, reason = '') {
  const key = String(id);
  const state = nextAttempt(hwQueueAttempts.get(key), reason);
  hwQueueAttempts.set(key, state);
  schedulePersistBotSessions();
  return state.attempts;
}
function clearQueueAttempts(id) { hwQueueAttempts.delete(String(id)); schedulePersistBotSessions(); }
function queueAttemptAllowed(id) { return isDue(hwQueueAttempts.get(String(id))); }
async function retryDeliveredQueueCleanup(deliveryKey, cleanupKey, lessonId, homework) {
  if (!hwQueueAttempts.has(cleanupKey)) return false;
  if (!queueAttemptAllowed(cleanupKey)) return true;
  const { error } = await db.from('lessons').update({ homework }).eq('id', lessonId);
  if (error) bumpQueueAttempts(cleanupKey, error.message);
  else { clearQueueAttempts(cleanupKey); clearQueueAttempts(deliveryKey); }
  return true;
}

async function processLessonQueues() {
  if (isProcessingLessonQueues) return;
  isProcessingLessonQueues = true;
  try {
    const adminId = CHAT_ID || ADMIN_CHAT_ID;

    // 1. Отчёты родителям
    const { data: queuedParentLessons } = await db.from('lessons').select('*, students(*)').ilike('homework', '%[ОТПРАВИТЬ_РОДИТЕЛЮ_В_ТГ]%');
    if (queuedParentLessons && queuedParentLessons.length > 0) {
      for (const pls of queuedParentLessons) {
        if (!queueAttemptAllowed(`parent:${pls.id}`)) continue;
        let rawHw = pls.homework || '';
        let customReport = null;
        const repMatch = rawHw.match(/\[КАСТОМНЫЙ_ОТЧЕТ\]:([\s\S]*?)\[\/КАСТОМНЫЙ_ОТЧЕТ\]/) || rawHw.match(/\[ОТЧЕТ_РОДИТЕЛЮ\]:([\s\S]*?)\[\/ОТЧЕТ_РОДИТЕЛЮ\]/);
        if (repMatch) {
          customReport = cleanHomeworkTextBot(repMatch[1].trim());
          rawHw = rawHw.replace(repMatch[0], '').trim();
        }
        const cleanedHw = rawHw.replace('[ОТПРАВИТЬ_РОДИТЕЛЮ_В_ТГ]', '').trim();
        if (await retryDeliveredQueueCleanup(`parent:${pls.id}`, `parent_cleanup:${pls.id}`, pls.id, cleanedHw)) continue;
        if (!pls.students) {
          const { error: orphanCleanupError } = await db.from('lessons').update({ homework: cleanedHw }).eq('id', pls.id);
          if (orphanCleanupError) bumpQueueAttempts(`parent:${pls.id}`, orphanCleanupError.message);
          else clearQueueAttempts(`parent:${pls.id}`);
          continue;
        }
        const doss = parseStudentDossierBot(pls.students);
        // [FIX] сначала отправляем, тег снимаем ТОЛЬКО после успешной доставки
        let delivered = false;
        if (customReport) {
          const kb = buildParentKeyboard(pls.students.id);
          const pIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
          for (const pid of pIds) {
            await sendCleanMessage(pid, customReport, { reply_markup: { inline_keyboard: kb } }).then(() => { delivered = true; }).catch(() => {});
          }
          if (adminId && delivered) {
            const adminRepHeader = `👀 [Копия для преподавателя — так это видит родитель ${pls.students.name} в Telegram]:\n\n`;
            await sendCleanMessage(adminId, adminRepHeader + customReport, { reply_markup: { inline_keyboard: kb } }).catch(() => {});
          }
        } else {
          const pRes = await sendParentLessonReportBot(pls.students, { ...pls, homework: cleanedHw });
          delivered = !!pRes?.sent;
        }
        if (delivered) {
          const { error: upErr } = await db.from('lessons').update({ homework: cleanedHw }).eq('id', pls.id);
          if (upErr) bumpQueueAttempts(`parent_cleanup:${pls.id}`, upErr.message);
          else clearQueueAttempts(`parent:${pls.id}`);
        } else {
          const attempts = bumpQueueAttempts(`parent:${pls.id}`, 'parent_report_delivery_failed');
          if (shouldNotify(attempts) && adminId) await bot.sendMessage(adminId, `⚠️ Отчёт родителю (${pls.students.name}) пока не доставлен. Попытка ${attempts}; задание сохранено в очереди и будет повторено автоматически.`, { parse_mode: 'Markdown' }).catch(() => {});
        }
      }
    }

    // 2. Отчёты преподавателю (Игорю)
    const { data: queuedTeacherLessons } = await db.from('lessons').select('*, students(*)').ilike('homework', '%[ОТПРАВИТЬ_УЧИТЕЛЮ_В_ТГ]%');
    if (queuedTeacherLessons && queuedTeacherLessons.length > 0) {
      for (const tls of queuedTeacherLessons) {
        if (!queueAttemptAllowed(`teacher:${tls.id}`)) continue;
        let rawHw = tls.homework || '';
        let customReport = null;
        const repMatch = rawHw.match(/\[ОТПРАВИТЬ_УЧИТЕЛЮ_В_ТГ\]:([\s\S]*?)\[\/ОТПРАВИТЬ_УЧИТЕЛЮ_В_ТГ\]/);
        if (repMatch) {
          customReport = cleanHomeworkTextBot(repMatch[1].trim());
          rawHw = rawHw.replace(repMatch[0], '').trim();
        } else {
          rawHw = rawHw.replace('[ОТПРАВИТЬ_УЧИТЕЛЮ_В_ТГ]', '').trim();
        }
        if (await retryDeliveredQueueCleanup(`teacher:${tls.id}`, `teacher_cleanup:${tls.id}`, tls.id, rawHw)) continue;
        if (adminId) {
          const msg = customReport || `📊 *Отчёт по ученику ${tls.students?.name || ''}:*\n${rawHw}`;
          // [FIX] сначала отправка, тег снимаем после успеха
          const delivered = await bot.sendMessage(adminId, msg, { parse_mode: 'Markdown' }).then(() => true).catch(() => bot.sendMessage(adminId, msg).then(() => true).catch(() => false));
          if (delivered) {
            const { error: upErr } = await db.from('lessons').update({ homework: rawHw }).eq('id', tls.id);
            if (upErr) bumpQueueAttempts(`teacher_cleanup:${tls.id}`, upErr.message);
            else clearQueueAttempts(`teacher:${tls.id}`);
          } else {
            const attempts = bumpQueueAttempts(`teacher:${tls.id}`, 'teacher_report_delivery_failed');
            if (shouldNotify(attempts)) console.warn(`[Queue] Teacher report ${tls.id} pending, attempt ${attempts}`);
          }
        } else {
          const attempts = bumpQueueAttempts(`teacher:${tls.id}`, 'admin_chat_id_missing');
          if (shouldNotify(attempts)) console.warn(`[Queue] Teacher report ${tls.id} retained: ADMIN_CHAT_ID is not configured.`);
        }
      }
    }

    // 3. Отправка ДЗ ученику (если учитель явно нажал «Отправить ДЗ в ТГ» и есть текст ДЗ — отправляем всегда; если урок уже прошёл, авто-ставим «Проведен»)
    const { data: queuedHwLessons } = await db.from('lessons').select('*, students(*)').ilike('homework', '%[ОТПРАВИТЬ_В_ТГ]%');
    if (queuedHwLessons && queuedHwLessons.length > 0) {
      for (const qls of queuedHwLessons) {
        if (!queueAttemptAllowed(`homework:${qls.id}`)) continue;
        const cleanedHw = (qls.homework || '').replace(/\[ОТПРАВИТЬ_В_ТГ\]/g, '').trim();
        const cleanupKey = `homework_cleanup:${qls.id}`;
        if (hwQueueAttempts.has(cleanupKey)) {
          if (!queueAttemptAllowed(cleanupKey)) continue;
          const { error: cleanupError } = await db.from('lessons').update({ homework: cleanedHw }).eq('id', qls.id);
          if (!cleanupError) {
            clearQueueAttempts(cleanupKey);
            clearQueueAttempts(`homework:${qls.id}`);
          } else {
            bumpQueueAttempts(cleanupKey, cleanupError.message);
          }
          continue;
        }
        const pureHwText = cleanHomeworkTextBot(cleanedHw);
        if (!pureHwText || pureHwText.length < 15) {
          // Пустое ДЗ — снимаем тег (иначе вечный цикл), сообщаем учителю
          const { error: emptyCleanupError } = await db.from('lessons').update({ homework: cleanedHw }).eq('id', qls.id);
          if (emptyCleanupError) {
            bumpQueueAttempts(`homework_cleanup:${qls.id}`, emptyCleanupError.message);
            continue;
          }
          console.log(`[Queue] Skipped [ОТПРАВИТЬ_В_ТГ] for lesson ${qls.id} because pure HW text is empty.`);
          if (adminId) {
            await bot.sendMessage(adminId, `⚠️ Не отправил ДЗ (${qls.students?.name || 'ученик'}): поле текста ДЗ пустое!`, { parse_mode: 'Markdown' }).catch(() => {});
          }
          clearQueueAttempts(`homework:${qls.id}`);
          continue;
        }
        if (!qls.students) { clearQueueAttempts(`homework:${qls.id}`); continue; }
        // [FIX] сначала отправляем, тег снимаем ТОЛЬКО после успеха — раньше тег удалялся до отправки
        const sendRes = await sendHomeworkToStudentBot(qls.students, { ...qls, homework: cleanedHw }, false);
        if (sendRes.sent) {
          const updates = { homework: cleanedHw };
          if (qls.status !== 'Проведен' && qls.date && new Date(qls.date) <= new Date()) {
            updates.status = 'Проведен';
            qls.status = 'Проведен';
          }
          const { error: upErr } = await db.from('lessons').update(updates).eq('id', qls.id);
          if (upErr) {
            // БД не приняла снятие тега — иначе ДЗ уйдёт ученику повторно каждые 5 сек.
            // Сохраняем отдельное состояние подтверждения, чтобы не отправлять ДЗ ученику повторно.
            const attempts = bumpQueueAttempts(`homework_cleanup:${qls.id}`, upErr.message);
            if (shouldNotify(attempts) && adminId) await bot.sendMessage(adminId, `⚠️ ДЗ ученику *${qls.students.name}* доставлено, но подтверждение в базе пока не записалось. Повторяю только запись в БД, сообщение ученику повторно не отправляю.`, { parse_mode: 'Markdown' }).catch(() => {});
          } else {
            clearQueueAttempts(`homework:${qls.id}`);
          }
          if (adminId) {
            await bot.sendMessage(adminId, `📨 *С веб-сайта:* ДЗ успешно отправлено в Telegram ученику *${qls.students.name}*!`, { parse_mode: 'Markdown' }).catch(() => {});
          }
        } else {
          // Не отправилось — тег остаётся, а повторы продолжаются с растущей задержкой без потери задания
          const attempts = bumpQueueAttempts(`homework:${qls.id}`, sendRes.reason || 'homework_delivery_failed');
          if (shouldNotify(attempts) && adminId) {
            await bot.sendMessage(adminId, `⚠️ ДЗ ученику *${qls.students.name}* пока не доставлено (${sendRes.reason || 'проверь TG_ID'}). Попытка ${attempts}; ДЗ сохранено и будет повторено автоматически.`, { parse_mode: 'Markdown' }).catch(() => {});
          }
        }
      }
    }

    // 4. Анонсы предстоящих уроков ученикам и родителям
    const { data: queuedAnnouncements } = await db.from('lessons')
      .select('*, students(*)')
      .or('homework.ilike.%[АНОНС_УРОКА_В_ТГ]%,homework.ilike.%[ОТПРАВИТЬ_АНОНС_УРОКА_В_ТГ]%,homework.ilike.%[ОТПРАВИТЬ_АНОНС_В_ТГ]%');
    if (queuedAnnouncements && queuedAnnouncements.length > 0) {
      for (const als of queuedAnnouncements) {
        if (!queueAttemptAllowed(`announcement:${als.id}`)) continue;
        let rawHw = als.homework || '';
        let studentAnn = null;
        let parentAnn = null;

        const sMatch = rawHw.match(/\[АНОНС_УЧЕНИКУ\]:([\s\S]*?)\[\/АНОНС_УЧЕНИКУ\]/);
        if (sMatch) {
          studentAnn = sMatch[1].trim();
          rawHw = rawHw.replace(sMatch[0], '').trim();
        }

        const pMatch = rawHw.match(/\[АНОНС_РОДИТЕЛЮ\]:([\s\S]*?)\[\/АНОНС_РОДИТЕЛЮ\]/);
        if (pMatch) {
          parentAnn = pMatch[1].trim();
          rawHw = rawHw.replace(pMatch[0], '').trim();
        }

        const cleanedHw = rawHw
          .replace('[ОТПРАВИТЬ_АНОНС_УРОКА_В_ТГ]', '')
          .replace('[ОТПРАВИТЬ_АНОНС_В_ТГ]', '')
          .replace('[АНОНС_УРОКА_В_ТГ]', '')
          .trim();

        if (await retryDeliveredQueueCleanup(`announcement:${als.id}`, `announcement_cleanup:${als.id}`, als.id, cleanedHw)) continue;
        if (als.students) {
          const doss = parseStudentDossierBot(als.students);
          let sentStudent = false;
          let sentParent = false;

          // Отправка ученику
          if (studentAnn && doss.tgId) {
            const sIds = String(doss.tgId).split(',').map(s => s.trim()).filter(Boolean);
            for (const sid of sIds) {
              await bot.sendMessage(sid, studentAnn, { parse_mode: 'Markdown' }).catch(() => {
                return bot.sendMessage(sid, studentAnn);
              }).then(() => { sentStudent = true; }).catch(() => {});
            }
          }

          // Отправка родителю
          if (parentAnn && doss.parentTgId) {
            const pIds = String(doss.parentTgId).split(',').map(s => s.trim()).filter(Boolean);
            for (const pid of pIds) {
              await bot.sendMessage(pid, parentAnn, { parse_mode: 'Markdown' }).catch(() => {
                return bot.sendMessage(pid, parentAnn);
              }).then(() => { sentParent = true; }).catch(() => {});
            }
          }

          // [FIX] тег снимаем только если хотя бы одна доставка прошла ИЛИ отправлять вообще некому
          const hasRecipients = !!(studentAnn && doss.tgId) || !!(parentAnn && doss.parentTgId);
          const deliveredAny = sentStudent || sentParent || !hasRecipients;
          if (deliveredAny) {
            const { error: upErr } = await db.from('lessons').update({ homework: cleanedHw }).eq('id', als.id);
            if (upErr) bumpQueueAttempts(`announcement_cleanup:${als.id}`, upErr.message);
            else clearQueueAttempts(`announcement:${als.id}`);
          } else {
            const attempts = bumpQueueAttempts(`announcement:${als.id}`, 'announcement_delivery_failed');
            if (shouldNotify(attempts) && adminId) await bot.sendMessage(adminId, `⚠️ Анонс урока (${als.students.name}) пока не доставлен. Попытка ${attempts}; анонс сохранён в очереди.`, { parse_mode: 'Markdown' }).catch(() => {});
          }

          if (adminId) {
            const statusSummary = `📢 *Анонс урока отправлен!*\n👤 Ученик: *${als.students.name}*\n${sentStudent ? '✅ Ученику доставлено' : (studentAnn ? '⚠️ Ученик не подключен к ТГ' : '')}\n${sentParent ? '✅ Родителю доставлено' : (parentAnn ? '⚠️ Родитель не подключен к ТГ' : '')}`;
            await bot.sendMessage(adminId, statusSummary, { parse_mode: 'Markdown' }).catch(() => {});
          }
        } else {
          const { error: orphanAnnouncementError } = await db.from('lessons').update({ homework: cleanedHw }).eq('id', als.id);
          if (orphanAnnouncementError) bumpQueueAttempts(`announcement:${als.id}`, orphanAnnouncementError.message);
          else clearQueueAttempts(`announcement:${als.id}`);
        }
      }
    }
  } catch (e) {
    console.error('processLessonQueues error:', e.message);
  } finally {
    isProcessingLessonQueues = false;
  }
}

// Запуск быстрой обработки очереди сообщений для родителей и учеников каждые 5 секунд
setInterval(processLessonQueues, 5000);

let globalDeepWorkUntil = null;
let deepWorkTimeout = null;

// ============================================
// AI HELPER
// ============================================

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'process_brain_dump',
      description: 'Универсальный захват (Omni-Capture / Brain Dump): если в одном сообщении или голосовом есть сразу И задачи, И траты/доходы, И события/заметки — вызови эту функцию, чтобы сохранить всё за один раз!',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                priority: { type: 'string' },
                deadline: { type: 'string' },
                area: { type: 'string', enum: ['Работа', 'Репетиторство', 'Личное'] }
              },
              required: ['title']
            }
          },
          transactions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                amount: { type: 'number' },
                type: { type: 'string', enum: ['expense', 'income'] },
                category: { type: 'string' },
                comment: { type: 'string' }
              },
              required: ['amount', 'type', 'category']
            }
          },
          events: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                start_at: { type: 'string' },
                area: { type: 'string' }
              },
              required: ['title', 'start_at']
            }
          },
          notes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                content: { type: 'string' }
              },
              required: ['title', 'content']
            }
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_tasks',
      description: 'Создать одну или несколько новых задач',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'КОНКРЕТНОЕ ДЕЙСТВИЕ с глаголом.' },
                direction: { type: 'string', description: 'Direction tags: AI-Connect, English, Personal, etc. CSV' },
                status: { type: 'string', enum: ['Идея', 'Ждёт меня', 'В работе', 'Ждёт других', 'Делегирована'], description: 'Default "Ждёт меня"' },
                priority: { type: 'string', enum: ['Высокий', 'Средний', 'Низкий'], description: 'По умолчанию Средний' },
                deadline: { type: 'string', description: 'YYYY-MM-DD' },
                next_step: { type: 'string', description: 'Next step' },
                area: { type: 'string', enum: ['Работа', 'Репетиторство', 'Личное'] }
              },
              required: ['title', 'area']
            }
          }
        },
        required: ['tasks']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_task',
      description: 'Создать одну новую задачу (псевдоним для одиночной задачи)',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'КОНКРЕТНОЕ ДЕЙСТВИЕ с глаголом.' },
          direction: { type: 'string', description: 'Direction tags: AI-Connect, English, Personal, etc. CSV' },
          status: { type: 'string', enum: ['Идея', 'Ждёт меня', 'В работе', 'Ждёт других', 'Делегирована'], description: 'Default "Ждёт меня"' },
          priority: { type: 'string', enum: ['Высокий', 'Средний', 'Низкий'], description: 'По умолчанию Средний' },
          deadline: { type: 'string', description: 'YYYY-MM-DD' },
          next_step: { type: 'string', description: 'Next step' },
          area: { type: 'string', enum: ['Работа', 'Репетиторство', 'Личное'] }
        },
        required: ['title', 'area']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_tasks',
      description: 'Get active tasks list',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          direction: { type: 'string' },
          priority: { type: 'string' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_context',
      description: 'Remember new instruction, habit, fact forever',
      parameters: {
        type: 'object',
        properties: {
          new_instruction: { type: 'string', description: 'What to remember' }
        },
        required: ['new_instruction']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_todays_schedule',
      description: 'Получить расписание на сегодня',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_to_inbox',
      description: 'Save quick thought/idea to Inbox',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Thought text' }
        },
        required: ['content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_note',
      description: 'Create full Note (Diary, Knowledge Base, Ideas)',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Note title' },
          content: { type: 'string', description: 'Content (markdown supported)' },
          tags: { type: 'array', items: { type: 'string' }, description: 'String tags array' },
          area: { type: 'string', enum: ['Работа', 'Репетиторство', 'Личное'], description: 'Area' }
        },
        required: ['title', 'content', 'area']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_transaction',
      description: 'Log transaction (income or expense)',
      parameters: {
        type: 'object',
        properties: {
          amount: { type: 'string', description: 'Amount (must be a number string, e.g. "32.85")' },
          type: { type: 'string', description: 'income or expense' },
          category: { type: 'string', description: 'Invent category based on text (e.g. Transport, Food, Cafe, Salary)' },
          comment: { type: 'string', description: 'List of all items and their prices (e.g. "Молоко 2x1.5, Хлеб 1x1.0")' },
          account_name: { type: 'string', description: 'Account name or "Карта"' }
        },
        required: ['amount', 'type', 'category']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'start_deep_work',
      description: 'Start Deep Work mode (focus). Routes all messages to Inbox silently.',
      parameters: {
        type: 'object',
        properties: {
          minutes: { type: 'number', description: 'Duration in mins (e.g. 60)' }
        },
        required: ['minutes']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'schedule_lesson',
      description: 'Запланировать предстоящий урок или начать урок прямо сейчас (например: "Сейчас урок с Соней Коршук, повторяем юнит 2", "Сегодня в 18:00 урок с Нелли", "Завтра в 11:00 урок с Матвеем"). Записывает урок со статусом Запланирован и присылает кнопки, а через 1 час после начала урока пришлёт напоминание отметить итог!',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя или фамилия ученика (например: "Соня Коршук", "Нелли")' },
          start_at: { type: 'string', description: 'ISO 8601 дата и время начала урока с часовым поясом +03:00 (например "2026-10-25T18:00:00+03:00"). Если пользователь говорит "сейчас урок" — передай "now".' },
          topic: { type: 'string', description: 'Тема или план на урок (если упомянуто)' }
        },
        required: ['student_name', 'start_at']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_lesson',
      description: 'Зафиксировать УЖЕ ПРОВЕДЁННЫЙ урок (когда пользователь в прошедшем времени говорит "Провёл урок с Соней, прошли Present Perfect"). Если урок только начинается ("сейчас урок") или будет в будущем — ОБЯЗАТЕЛЬНО вызывай schedule_lesson!',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Student name' },
          topic: { type: 'string', description: 'Lesson topic' },
          homework: { type: 'string', description: 'Homework assigned for next time' },
          student_errors: { type: 'string', description: 'Mistakes or weak spots noticed during lesson to save into student dossier' },
          new_vocab: { type: 'string', description: 'New words/phrases learned to save into student Vocabulary Bank' },
          paid: { type: 'boolean', description: 'По умолчанию FALSE! Ставь true ТОЛЬКО если пользователь прямо сказал, что урок уже оплачен!' }
        },
        required: ['student_name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'send_homework_to_student',
      description: 'Отправить домашнее задание или напоминание о ДЗ напрямую ученику в Telegram (или получить ссылку для подключения ученика к боту)',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя ученика (например: "Соня", "Нелли", "Матвей")' },
          custom_homework: { type: 'string', description: 'Текст домашнего задания (если нужно отправить новое, иначе бот возьмет последнее записанное ДЗ)' }
        },
        required: ['student_name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_student_memory',
      description: 'Получить полное досье ученика по английскому, историю его прошлых тем, какое ДЗ было задано на прошлый раз и какие у него типичные ошибки',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя ученика (или пусто для всех учеников)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'import_perplexity_lesson',
      description: 'Разобрать вставленный конспект/план урока из Perplexity Space (или сообщение с итогами урока): автоматически сохраняет тему урока, очищает домашнее задание от учительских ключей, пополняет словарь ученика и возвращает готовое сообщение для пересылки ученику/родителям.',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя ученика' },
          topic: { type: 'string', description: 'Выделенная тема урока' },
          homework_clean: { type: 'string', description: 'Чистый текст домашнего задания для ученика БЕЗ ключей/ответов преподавателя' },
          new_vocab: { type: 'string', description: 'Новые слова/коллокации из конспекта через запятую' },
          student_errors: { type: 'string', description: 'Ошибки ученика, если упомянуты' }
        },
        required: ['student_name', 'topic', 'homework_clean']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'generate_lesson_plan',
      description: 'Generate lesson plan or questions for student',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Prompt for generation' }
        },
        required: ['prompt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'mark_lesson_paid',
      description: 'Отметить оплату урока(ов) ученика по английскому (когда Игорь пишет "Соня оплатила", "Воронины перевели за все уроки", "отметь оплату за 14 ноября" и т.д.). Сразу обновляет базу для бота и веб-приложения.',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя ученика' },
          paid: { type: 'boolean', description: 'true = оплачен, false = снять оплату (по умолчанию true)' },
          lesson_date: { type: 'string', description: 'Дата конкретного урока YYYY-MM-DD (если указана, иначе последний неоплаченный проведённый урок)' },
          all_unpaid: { type: 'boolean', description: 'true = отметить оплаченными ВСЕ неоплаченные проведённые уроки этого ученика' }
        },
        required: ['student_name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_tutoring_debt',
      description: 'Показать статус оплат и задолженностей по урокам английского (по одному ученику или по всем ученикам сразу, с датами и суммами в BYN).',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя ученика (если пусто — сводка по всем ученикам)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_lesson',
      description: 'Изменить или обновить запись урока ученика в базе (тему, домашнее задание, дату/время переноса, статус Проведен/Запланирован/Отменен, цену урока, заметку/дебрифинг или пометить ДЗ проверенным). Изменения сразу видны и в боте, и в приложении.',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя ученика' },
          lesson_date: { type: 'string', description: 'Дата урока YYYY-MM-DD для поиска (если пусто — берётся последний актуальный/ближайший урок)' },
          topic: { type: 'string', description: 'Новая тема урока' },
          homework: { type: 'string', description: 'Новый чистый текст ДЗ (презентация, сценарий и карточки сохранятся)' },
          status: { type: 'string', enum: ['Проведен', 'Запланирован', 'Отменен'], description: 'Новый статус урока' },
          new_datetime: { type: 'string', description: 'Новая дата и время (YYYY-MM-DDTHH:mm:00+03:00) при переносе' },
          price: { type: 'number', description: 'Новая цена именно этого урока в BYN (если отличается от ставки ученика)' },
          mark_hw_checked: { type: 'boolean', description: 'true = отметить ДЗ этого урока как проверенное ([ДЗ_ПРОВЕРЕНО])' },
          debrief: { type: 'string', description: 'Добавить или обновить заметку/дебрифинг преподавателя' }
        },
        required: ['student_name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_student_dossier',
      description: 'Обновить карточку и досье ученика в базе: ставку за урок (price), расписание (schedule), имя родителя (parent_name), ошибки (add_errors / set_errors), словарь (add_vocab / set_vocab), интересы, учебник, заметки или стрик.',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя ученика' },
          price: { type: 'number', description: 'Новая базовая цена 1 урока в BYN' },
          schedule: { type: 'string', description: 'Новое текстовое расписание (например: Сб 10:30, Вт 18:00)' },
          parent_name: { type: 'string', description: 'Имя родителя для обращений' },
          add_errors: { type: 'string', description: 'Добавить новые ошибки в копилку ошибок ученика' },
          set_errors: { type: 'string', description: 'Полностью заменить список ошибок' },
          add_vocab: { type: 'string', description: 'Добавить новые слова в словарь ученика (через запятую)' },
          set_vocab: { type: 'string', description: 'Полностью заменить словарь ученика' },
          interests: { type: 'string', description: 'Обновить интересы ученика' },
          unit: { type: 'string', description: 'Обновить учебник / программу' },
          notes: { type: 'string', description: 'Обновить общие заметки по ученику' },
          streak: { type: 'number', description: 'Обновить число стрика (серии ДЗ)' }
        },
        required: ['student_name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'send_parent_report',
      description: 'Сформировать и отправить отчёт родителю ученика в Telegram по последнему проведённому уроку (или отправить продиктованный Игорем текст отчёта).',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя ученика' },
          custom_text: { type: 'string', description: 'Опционально: готовый текст отчёта от преподавателя' }
        },
        required: ['student_name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_habits',
      description: 'Get active habits list',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'log_habit',
      description: 'Log habit as done for today',
      parameters: {
        type: 'object',
        properties: {
          habit_id: { type: 'string', description: 'Habit ID' }
        },
        required: ['habit_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_knowledge_base',
      description: 'Search in Knowledge Base (find prompts, articles, notes)',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query (1-2 keywords)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'analyze_finances',
      description: 'Get financial stats for current month. Use for finance roast or tracking.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'generate_channel_post',
      description: 'Generate AI post for Telegram channel AI-Connect',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Source URL if available' },
          raw_text: { type: 'string', description: 'Raw text if no URL' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_link_to_knowledge_base',
      description: 'Auto-read URL, summarize, and save to Knowledge Base',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to read' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_event',
      description: 'Create calendar event or reminder',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Event title' },
          description: { type: 'string', description: 'Details or links (optional)' },
          start_at: { type: 'string', description: 'ISO 8601 date/time with +03:00 offset (e.g. 2026-07-09T18:00:00+03:00). Compute EXACT DATE and time using CURRENT TIME.' },
          area: { type: 'string', enum: ['Работа', 'Репетиторство', 'Личное'], description: 'Area' }
        },
        required: ['title', 'start_at', 'area']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_projects',
      description: 'Получить список активных проектов',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_project',
      description: 'Создать новый проект',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Название проекта' },
          color: { type: 'string', description: 'HEX цвет проекта (по умолчанию #6366f1)' }
        },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_goals',
      description: 'Получить список личных и рабочих целей',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_goal',
      description: 'Создать новую цель',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Формулировка цели' },
          target_value: { type: 'number', description: 'Целевое значение (например, 100)' },
          unit: { type: 'string', description: 'Единица измерения (например, %, рублей, книг) (по умолчанию %)' },
          deadline: { type: 'string', description: 'Дедлайн в формате YYYY-MM-DD (опционально)' }
        },
        required: ['title']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_inbox',
      description: 'Получить неразобранные мысли и идеи из Inbox',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_task_status',
      description: 'Изменить статус задачи (в том числе завершить/архивировать)',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'ID задачи (если известен)' },
          title_search: { type: 'string', description: 'Часть названия задачи для поиска (если ID неизвестен)' },
          status: { type: 'string', description: 'Новый статус: "Готово", "В работе", "Ждёт меня", "Отменена"' }
        },
        required: ['status']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_events',
      description: 'Получить список всех встреч, событий календаря и уроков на сегодня или ближайшие N дней (по умолчанию 7 дней). Обязательно вызывай при вопросах о расписании, встречах, планах на день/неделю или перед тем, как советовать распределение времени.',
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'number', description: 'Количество дней вперёд (1 = только сегодня, 7 = неделя, 14 = 2 недели)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_task',
      description: 'Обновить любые параметры задачи: перенести дедлайн/дату в календаре, изменить статус, название или приоритет',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'ID задачи (если известен)' },
          title_search: { type: 'string', description: 'Часть названия задачи для поиска' },
          deadline: { type: 'string', description: 'Новый дедлайн / дата в календаре в формате YYYY-MM-DD' },
          status: { type: 'string', description: 'Новый статус: "Готово", "В работе", "Ждёт меня", "Отменена"' },
          title: { type: 'string', description: 'Новое название задачи' },
          priority: { type: 'string', description: 'Приоритет: "Низкий", "Средний", "Высокий"' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'reschedule_tasks',
      description: 'Массово перенести/перераспределить задачи с одного периода на другой в календаре (например, перекинуть все незавершенные рабочие задачи с октября на первую неделю ноября)',
      parameters: {
        type: 'object',
        properties: {
          filter_status: { type: 'string', description: 'Фильтр по статусу, например "unfinished" (незавершенные) или "all"' },
          filter_area: { type: 'string', description: 'Сфера: "Работа", "Личное" или "all"' },
          filter_month_or_dates: { type: 'string', description: 'Исходный период (например "октябрь" или "2026-10")' },
          target_start_date: { type: 'string', description: 'Дата начала нового периода (например "2026-11-02")' },
          tasks_distribution: {
            type: 'array',
            description: 'Опциональный детальный массив задач и их новых дат дедлайна',
            items: {
              type: 'object',
              properties: {
                task_id: { type: 'string' },
                title_search: { type: 'string' },
                new_deadline: { type: 'string', description: 'YYYY-MM-DD' },
                new_status: { type: 'string', description: 'Опционально новый статус' }
              },
              required: ['new_deadline']
            }
          }
        },
        required: ['target_start_date']
      }
    }
  }
];


function matchStudent(allStudents, query) {
  if (!allStudents || !allStudents.length || !query) return null;
  const q = query.toLowerCase().trim();

  // Priority alias routing
  if (q.includes('курочкин') || q.includes('софа') || (q.includes('соня') && !q.includes('коршук') && !q.includes('ворон'))) {
    const s = allStudents.find(st => st.name.toLowerCase().includes('курочкин'));
    if (s) return s;
  }
  if (q.includes('коршук') || (q.includes('соня') && q.includes('коршук'))) {
    const s = allStudents.find(st => st.name.toLowerCase().includes('коршук'));
    if (s) return s;
  }
  if (q.includes('ворон') || q.includes('матвей') || q.includes('арин') || q.includes('лена')) {
    if (q.includes('нелли')) {
      const s = allStudents.find(st => st.name.toLowerCase().includes('нелли'));
      if (s) return s;
    }
    const s = allStudents.find(st => st.name.toLowerCase().includes('воронины') || (st.name.toLowerCase().includes('арина') && st.name.toLowerCase().includes('матвей')));
    if (s) return s;
  }
  if (q.includes('коцуб') || q.includes('артем') || q.includes('артём')) {
    const s = allStudents.find(st => st.name.toLowerCase().includes('коцуб') || st.name.toLowerCase().includes('артем'));
    if (s) return s;
  }

  // Exact match
  const exact = allStudents.find(st => st.name.toLowerCase() === q);
  if (exact) return exact;

  // Substring
  const sub = allStudents.find(st => st.name.toLowerCase().includes(q) || q.includes(st.name.toLowerCase()));
  if (sub) return sub;

  // Words stem
  const words = q.split(/\s+/).filter(w => w.length >= 3);
  for (const w of words) {
    const stem = w.slice(0, -1);
    const m = allStudents.find(st => st.name.toLowerCase().includes(stem));
    if (m) return m;
  }
  return null;
}

function buildStudentKeyboard(st, lesson, chatIdOrUserId = null) {
  const actor = resolveStudentActor(st, chatIdOrUserId);
  const doss = parseStudentDossierBot(st);
  const shields = typeof doss.shields === 'number' ? doss.shields : 1;
  const topic = (lesson?.topic || lesson?._mergedTopic || '').toLowerCase();
  const scenario = (lesson?._mergedScenario || extractLessonScenario(lesson?.homework || '') || '').toLowerCase();
  const presSnap = (lesson?._mergedPresText || extractPresentationText(lesson?.homework || '') || '').toLowerCase();
  const grammarSource = `${topic} ${scenario.slice(0, 1500)} ${presSnap.slice(0, 1500)}`;

  const hwStatus = getHwCompletionSummary(st, lesson, chatIdOrUserId);
  const submitBtnText = hwStatus.canSubmit
    ? `✅ Я сделал(а) ДЗ! (Фото проверено • ${hwStatus.pct}%)`
    : (!hwStatus.hasNotebookPhoto
        ? `🔒 Сдать ДЗ (${hwStatus.pct}% — пришли 📸 фото тетради!)`
        : `🔒 Сдать ДЗ (готово ${hwStatus.pct}% из 75%)`);

  let ruleBtnText = '📖 Правило урока';
  if ((topic.includes('too') && topic.includes('enough')) || (grammarSource.includes('too +') && grammarSource.includes('enough'))) {
    ruleBtnText = '📖 Правило: too / enough';
  } else if (topic.includes('must') || topic.includes('have to') || grammarSource.includes("mustn't")) {
    ruleBtnText = '📖 Правило: must / have to';
  } else if (topic.includes('present perfect continuous') || grammarSource.includes('present perfect continuous')) {
    ruleBtnText = '📖 Правило: Pres. Perf. Cont.';
  } else if (topic.includes('present perfect') || grammarSource.includes('present perfect')) {
    ruleBtnText = '📖 Правило: Present Perfect';
  } else if (topic.includes('past continuous') || grammarSource.includes('past continuous')) {
    ruleBtnText = '📖 Правило: Past Continuous';
  } else if (topic.includes('past simple') || grammarSource.includes('past simple')) {
    ruleBtnText = '📖 Правило: Past Simple';
  } else if (topic.includes('present simple') || (grammarSource.includes('present simple') && !topic.includes('continuous'))) {
    ruleBtnText = '📖 Правило: Present Simple';
  } else if (topic.includes('местоимен') || topic.includes('pronoun') || topic.includes('whose') || topic.includes("'s")) {
    ruleBtnText = '📖 Правило: Местоимения и \'s';
  } else if (topic.includes('сравнен') || topic.includes('comparative') || topic.includes('superlative')) {
    ruleBtnText = '📖 Правило: Степени сравнения';
  } else if (topic.includes('артикл') || topic.includes('article') || topic.includes(' the ')) {
    ruleBtnText = '📖 Правило: Артикли';
  } else if (topic.includes('shopping') || topic.includes('магазин') || topic.includes('clothes') || topic.includes('покупк')) {
    ruleBtnText = '📖 Правило: В магазине';
  }

  let extraPracticeBtn = { text: '🎮 Мини-игра', callback_data: `student_game:${st.id}` };
  if (/verb|глагол|present simple|present perfect|past simple|past continuous|irregular/i.test(grammarSource)) {
    extraPracticeBtn = { text: '⚡ 5 глаголов урока', callback_data: `student_verbs:${st.id}` };
  }

  return {
    inline_keyboard: [
      [{ text: submitBtnText, callback_data: `student_hw_done:${lesson?.id || ''}` }],
      [{ text: ruleBtnText, callback_data: `student_grammar_rule:${st.id}` }, { text: '🔤 5 слов урока', callback_data: `student_words:${st.id}` }],
      [{ text: '📝 Тестик по уроку', callback_data: `student_poll_quiz:${st.id}` }, { text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${st.id}:0` }],
      [{ text: '🎤 Голосовой челлендж', callback_data: `student_voice_challenge:${st.id}` }, { text: '🎭 Мини-ролевка', callback_data: `student_roleplay:${st.id}` }],
      [extraPracticeBtn, { text: '🏆 Паспорт прогресса', callback_data: `student_milestone_card:${st.id}` }],
      [{ text: `🛡️ Нововведения и Щит (${shields}🛡️)`, callback_data: `student_innovations:${st.id}` }]
    ]
  };
}

async function executeFunctionCall(name, args) {
  try {
    switch (name) {
      case 'process_brain_dump': {
        const summary = [];
        if (Array.isArray(args.tasks)) {
          for (const t of args.tasks) {
            await createTask(t.title, {
              priority: t.priority || 'Средний',
              deadline: t.deadline || null,
              area: t.area || 'Работа'
            });
            summary.push(`✅ Задача: "${t.title}"`);
          }
        }
        if (Array.isArray(args.transactions)) {
          for (const tx of args.transactions) {
            await createTransaction(tx.amount, tx.type || 'expense', tx.category || 'Другое', tx.comment || '', 'Карта');
            summary.push(`💸 Финансы (${tx.type === 'income' ? '+' : '-'}${tx.amount} BYN): ${tx.category}`);
          }
        }
        if (Array.isArray(args.events)) {
          const user = await getUser();
          for (const ev of args.events) {
            if (user && ev.title && ev.start_at) {
              await db.from('events').insert({
                user_id: user.id,
                title: ev.title,
                start_at: ev.start_at,
                end_at: ev.start_at,
                type: 'Встреча'
              });
              summary.push(`📅 Событие: "${ev.title}"`);
            }
          }
        }
        if (Array.isArray(args.notes)) {
          for (const n of args.notes) {
            await createNote(n.title, n.content, ['brain-dump'], 'Работа');
            summary.push(`📝 Заметка: "${n.title}"`);
          }
        }
        return {
          success: true,
          message: `🧠 Brain Dump разобран (${summary.length} действий):\n` + summary.join('\n')
        };
      }
      case 'create_event': {
        const { title, description, start_at, area } = args;
        if (!title || !start_at) return { success: false, error: 'Не указан title или start_at' };
        
        const user = await getUser();
        if (!user) return { success: false, error: 'User not found' };

        let end_at = args.end_at;
        if (!end_at) {
          try {
            const startDate = new Date(start_at);
            startDate.setHours(startDate.getHours() + 1);
            end_at = startDate.toISOString();
          } catch(e) {
            end_at = start_at;
          }
        }
        
        let eventType = 'Встреча';
        if (area === 'Личное') eventType = 'Личное';
        
        const { data, error } = await db.from('events').insert({
          user_id: user.id,
          title: title,
          notes: description || '',
          start_at: start_at,
          end_at: end_at,
          type: eventType
        }).select().single();

        if (error) return { success: false, error: error.message };
        return { success: true, event: data, message: `Напоминание/событие "${title}" успешно добавлено на ${start_at}!` };
      }
      case 'create_task':
      case 'create_tasks': {
        if (!args.tasks || !Array.isArray(args.tasks)) {
          // Fallback: if LLM forgets the 'tasks' array and passes properties directly
          if (args.title) {
            args.tasks = [args];
          } else {
            return { success: false, error: 'Параметр tasks должен быть массивом, или передайте title' };
          }
        }
        const created = [];
        for (const t of args.tasks) {
          t.area = t.area || 'Работа';
          let d = t.deadline || null;
          if (d && !d.match(/^\d{4}-\d{2}-\d{2}$/)) {
            try { d = new Date(d).toISOString().split('T')[0]; } catch(e) { d = null; }
          }
          if (!d) {
            d = getMinskDateString(0);
          }
          t.deadline = d;
          const task = await createTask(t.title, t);
          created.push(task);
        }
        
        try {
          await removeDuplicateTasks();
        } catch(e) {
          console.error('Auto-deduplication on task creation failed:', e.message);
        }

        const titles = created.map(t => t.title).join('", "');
        return { success: true, count: created.length, message: `Успешно создано задач: ${created.length}. ("${titles}")` };
      }
      case 'get_tasks': {
        const tasks = await getTasks(args);
        return { success: true, tasks, count: tasks.length };
      }
      case 'get_events': {
        const days = Math.max(1, Math.min(30, Number(args.days) || 7));
        const evs = days === 1 ? await getTodayEvents() : await getUpcomingEvents(days);
        const formatted = evs.map(e => ({
          title: e.title,
          when: new Date(e.start_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
          is_lesson: !!e.is_lesson
        }));
        return { success: true, events: formatted, count: formatted.length };
      }
      case 'update_context': {
        await updateContext(args.new_instruction);
        return { success: true, message: 'Запомнил навсегда: ' + args.new_instruction };
      }
      case 'get_todays_schedule': {
        const events = await getTodayEvents();
        const todayTasks = await getTasksDueToday();
        const overdue = await getOverdueTasks();
        const upcoming = await getUpcomingDeadlines(7);
        const inProgress = await getTasks({ status: 'В работе' });
        const now = new Date();
        return {
          success: true,
          date: now.toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'long', day: 'numeric', month: 'long' }),
          time: now.toLocaleTimeString('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' }),
          events, tasks_due_today: todayTasks, overdue_tasks: overdue, upcoming_tasks_this_week: upcoming, in_progress_tasks: inProgress
        };
      }
      case 'add_to_inbox': {
        const user = await getUser();
        if(!user) return { success: false, error: 'User not found' };
        const content = (args.content || '').trim();
        // Guard: block bot-generated text from being saved to inbox
        const BOT_PHRASES = [
          'пожалуйста, предоставь', 'пожалуйста, укажи', 'уточните', 'уточни',
          'предоставьте сумму', 'предоставьте категорию', 'какая сумма',
          'не могли бы вы', 'чтобы я мог', 'для того чтобы',
          'могу ли я', 'можешь ли ты', 'пожалуйста, сообщи'
        ];
        const isLikelyBotText = BOT_PHRASES.some(phrase => content.toLowerCase().includes(phrase));
        if (isLikelyBotText) {
          console.warn(`[add_to_inbox] Blocked bot-generated text from being saved: "${content.substring(0, 80)}"`);
          return { success: false, error: 'Это похоже на текст бота, а не пользователя. Не сохраняем во входящие.' };
        }
        const { data, error } = await db.from('inbox').insert({ user_id: user.id, content }).select().single();
        if(error) return { success: false, error: error.message };
        return { success: true, item: data, message: 'Мысль записана во входящие' };
      }
      case 'create_note': {
        const note = await createNote(args.title, args.content, args.tags, args.area || 'Работа');
        return { success: true, note, message: `Заметка "${args.title}" успешно создана!` };
      }
      case 'create_transaction': {
        const txType = args.type || 'expense'; // По умолчанию считаем расходом (чек)
        const tx = await createTransaction(args.amount, txType, args.category, args.comment || '', args.account_name || '');
        const verb = txType === 'income' ? 'Записан доход' : 'Записан расход';
        
        let extraMsg = '';
        if (txType === 'expense') {
          try {
            const settings = await getSettings();
            if (settings && settings.monthlyLimit) {
              const limit = parseFloat(settings.monthlyLimit);
              const stats = await getMonthlyFinances();
              const spent = stats.expense; // это сумма расходов за месяц (уже включает текущую транзакцию, т.к. мы ее записали выше)
              
              if (spent > limit) {
                extraMsg = `\n\n🤬 ВНИМАНИЕ: МЕСЯЧНЫЙ БЮДЖЕТ ПРЕВЫШЕН! (Потрачено ${spent} из ${limit}). АСТАНАВИТЕСЬ! БОЛЬШЕ НИКАКИХ ТРАТ!`;
              } else if (spent >= limit * 0.8) {
                extraMsg = `\n\n⚠️ Осторожно! Ты на краю! Потрачено уже больше 80% бюджета (${spent} из ${limit}). Осталось всего ${limit - spent} BYN до конца месяца!`;
              }
            }
          } catch(e) {
            console.error('Budget check error:', e);
          }
        }

        let commentText = args.comment ? `\n\n📝 Детали:\n${args.comment}` : '';
        return { success: true, transaction: tx, message: `${verb}: ${args.amount} BYN (${args.category})${commentText}${extraMsg}` };
      }
      case 'start_deep_work': {
        const mins = args.minutes || 60;
        await startDeepWorkMode(CHAT_ID, mins);
        return { success: true, message: `Режим Deep Work активирован на ${mins} минут.` };
      }
      case 'get_habits': {
        const habitsList = await getHabits();
        return { success: true, habits: habitsList, count: habitsList.length };
      }
      case 'log_habit': {
        const d = new Date().toISOString().split('T')[0];
        const log = await logHabit(args.habit_id, d, 'done');
        return { success: true, log, message: `Привычка отмечена выполненной на ${d}` };
      }
      case 'search_knowledge_base': {
        const results = await searchKnowledgeBase(args.query);
        return { success: true, count: results.length, items: results, message: `Найдено записей: ${results.length}` };
      }
      case 'analyze_finances': {
        const stats = await getMonthlyFinances();
        return { success: true, stats, message: 'Статистика за текущий месяц получена. Проанализируй данные, найди категории с наибольшими тратами, дай жесткий, но полезный финансовый совет.' };
      }
      case 'schedule_lesson': {
        const user = await getUser();
        const searchName = (args.student_name || '').trim();
        const { data: allSt, error: studentsError } = await db.from('students').select('*').eq('user_id', user.id);
        if (studentsError) return { success: false, error: 'Не удалось загрузить учеников: ' + studentsError.message };
        let st = matchStudent(allSt, searchName);
        if (!st) {
          const { data: newSt, error: studentCreateError } = await db.from('students').insert({ user_id: user.id, name: searchName || 'Ученик', price: 0 }).select().maybeSingle();
          if (studentCreateError || !newSt) return { success: false, error: 'Не удалось создать ученика: ' + (studentCreateError?.message || 'пустой ответ базы') };
          st = newSt;
        }
        let startDate = new Date();
        if (args.start_at && args.start_at !== 'now') {
          const parsed = new Date(args.start_at);
          if (!isNaN(parsed.getTime())) startDate = parsed;
        }
        const startIso = startDate.toISOString();
        // [FIX] дедуп считаем по календарному дню Минска, а не UTC (раньше съезжал на границе суток 00:00–03:00)
        const startDayMinsk = startDate.toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });

        // Deduplicate: check if a lesson is already scheduled for this student today
        const { data: existingNear, error: existingLessonsError } = await db.from('lessons')
          .select('*')
          .eq('student_id', st.id)
          .gte('date', new Date(startDayMinsk + 'T00:00:00+03:00').toISOString())
          .lte('date', new Date(startDayMinsk + 'T23:59:59+03:00').toISOString())
          .order('date', { ascending: false });
        if (existingLessonsError) return { success: false, error: 'Не удалось проверить расписание: ' + existingLessonsError.message };

        let lesson = null;
        const matchingSched = (existingNear || []).find(l => {
          const lDate = new Date(l.date);
          return Math.abs(lDate.getTime() - startDate.getTime()) < 3.5 * 3600 * 1000;
        });

        if (matchingSched) {
          const { data: up, error: updateError } = await db.from('lessons').update({
            date: startIso,
            topic: args.topic || matchingSched.topic || '',
            status: 'Запланирован'
          }).eq('id', matchingSched.id).select().maybeSingle();
          if (updateError || !up) return { success: false, error: 'Не удалось сохранить урок: ' + (updateError?.message || 'пустой ответ базы') };
          lesson = up;
        } else {
          const { data: created, error } = await db.from('lessons').insert({
            student_id: st.id,
            date: startIso,
            topic: args.topic || '',
            homework: '',
            status: 'Запланирован',
            paid: false
          }).select().maybeSingle();
          if (error) return { success: false, error: error.message };
          lesson = created;
        }

        const { data: prevList, error: previousLessonError } = await db.from('lessons').select('*').eq('student_id', st.id).eq('status', 'Проведен').order('date', { ascending: false }).limit(1);
        if (previousLessonError) console.warn('Previous lesson lookup failed after scheduling:', previousLessonError.message);
        const prev = prevList?.[0];
        const prevHw = prev ? ((prev.homework || '').split('\\n[МАТЕРИАЛЫ]:')[0].replace('[ДЗ_ПРОВЕРЕНО]', '').trim()) : '';
        const timeFormatted = startDate.toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

        if (CHAT_ID && lesson) {
          const kb = [
            [
              { text: '🔮 Промпт для Perplexity', callback_data: `lesson_perplexity:${lesson.id}` },
              { text: '🎲 Разминка + ДЗ', callback_data: `lesson_prep:${lesson.id}` }
            ],
            [
              { text: '🎮 Игра на 5 минут', callback_data: `lesson_game:${lesson.id}` },
              { text: '✅ Проведён (без оплаты)', callback_data: `lesson_done_unpaid:${lesson.id}` }
            ]
          ];
          let cardText = `📅 *Урок записан в расписание!*\n👤 *Ученик:* ${st.name}\n🕒 *Время:* ${timeFormatted}\n`;
          if (args.topic) cardText += `📚 *Тема:* ${args.topic}\n`;
          if (prev?.topic) cardText += `⏪ *В прошлый раз:* ${prev.topic}\n`;
          if (prevHw) cardText += `📌 *Проверить ДЗ:* ${prevHw}\n`;
          cardText += `\n⏱ _Через 1 час после начала урока я автоматически пришлю кнопки для отметки результата и оплаты!_`;
          bot.sendMessage(CHAT_ID, cardText, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } }).catch(() => {
            bot.sendMessage(CHAT_ID, cardText, { reply_markup: { inline_keyboard: kb } }).catch(() => {});
          });
        }
        return {
          success: true,
          lesson,
          message: `Урок с ${st.name} запланирован на ${timeFormatted}${args.topic ? ` (Тема: ${args.topic})` : ''}. Карточка с кнопками отправлена в чат, а через час после начала урока придет напоминание отметить итог!`
        };
      }
      case 'send_homework_to_student': {
        const user = await getUser();
        const { data: allSt, error: studentsError } = await db.from('students').select('*').eq('user_id', user.id);
        if (studentsError) return { success: false, error: 'Не удалось загрузить учеников: ' + studentsError.message };
        const searchName = (args.student_name || '').trim().toLowerCase();
        const st = (allSt || []).find(s => s.name.toLowerCase().includes(searchName) || searchName.split(/\s+/).some(w => w.length > 2 && s.name.toLowerCase().includes(w.slice(0, -1))));
        if (!st) return { success: false, error: `Ученик "${args.student_name}" не найден.` };
        const doss = parseStudentDossierBot(st);
        const botUser = BOT_USERNAME || (await bot.getMe().then(m => m.username).catch(() => ''));
        const inviteLink = `https://t.me/${botUser}?start=st_${st.id}`;
        if (!doss.tgId) {
          return {
            success: true,
            message: `⚠️ Ученик *${st.name}* ещё не подключён к боту!\nСкинь ему эту персональную ссылку (достаточно нажать Start 1 раз):\n\`${inviteLink}\``
          };
        }
        let { data: lastLs, error: lessonReadError } = await db.from('lessons').select('*').eq('student_id', st.id).order('date', { ascending: false }).limit(1).maybeSingle();
        if (lessonReadError) return { success: false, error: 'Не удалось загрузить последнее ДЗ: ' + lessonReadError.message };
        if (args.custom_homework) {
          if (lastLs) {
            const { data: up, error: homeworkSaveError } = await db.from('lessons').update({ homework: args.custom_homework }).eq('id', lastLs.id).select().maybeSingle();
            if (homeworkSaveError || !up) return { success: false, error: 'Не удалось сохранить ДЗ: ' + (homeworkSaveError?.message || 'пустой ответ базы') };
            lastLs = up;
          } else {
            const { data: created, error: lessonCreateError } = await db.from('lessons').insert({ student_id: st.id, date: new Date().toISOString(), topic: 'Английский язык', homework: args.custom_homework, status: 'Проведен', paid: false }).select().maybeSingle();
            if (lessonCreateError || !created) return { success: false, error: 'Не удалось создать урок с ДЗ: ' + (lessonCreateError?.message || 'пустой ответ базы') };
            lastLs = created;
          }
        }
        if (!lastLs || !lastLs.homework) {
          return { success: false, error: `У ученика ${st.name} пока не записано домашнее задание.` };
        }
        const sendRes = await sendHomeworkToStudentBot(st, lastLs, true);
        if (sendRes.sent) {
          return { success: true, message: `📨 Домашнее задание успешно отправлено ученику *${st.name}* в Telegram!` };
        }
        return { success: false, error: `Не удалось отправить сообщение: ${sendRes.reason}` };
      }
      case 'get_student_memory': {
        const user = await getUser();
        const { data: allSt, error: studentsError } = await db.from('students').select('*').eq('user_id', user.id).order('name');
        if (studentsError) return { success: false, error: 'Не удалось загрузить память учеников: ' + studentsError.message };
        let sts = allSt || [];
        if (args.student_name && String(args.student_name).trim()) {
          const matched = matchStudent(sts, String(args.student_name).trim());
          if (matched) {
            sts = [matched];
          } else {
            const lowQ = String(args.student_name).trim().toLowerCase();
            const stem = lowQ.length > 4 ? lowQ.slice(0, -2) : lowQ;
            const filtered = sts.filter(s => s.name.toLowerCase().includes(stem));
            if (filtered.length > 0) sts = filtered;
          }
        }
        const result = [];
        for (const st of sts) {
          const dossier = parseStudentDossierBot(st);
          // Полный список ВСЕХ тем уроков за всё время (без тяжёлых полей) + детали последних 8 уроков без base64
          const [recentLessons, analytics] = await Promise.all([
            fetchAllStudentLessons(st.id),
            buildStudentAnalyticsAndProgressReport(st, { forParent: false })
          ]);
          const lightLessons = recentLessons.slice(0, 8).map(l => ({
            date: l.date,
            topic: l.topic,
            status: l.status,
            paid: l.paid,
            clean_homework: cleanHomeworkTextBot(l.homework || '').slice(0, 300)
          }));
          const knowledgeMemory = buildStudentMemory(st, recentLessons || [], dossier);
          const knowledgePrompt = memoryForPrompt(knowledgeMemory, sts.length > 1 ? 3000 : 8000);
          const allTopicsChronology = recentLessons.map(l =>
            `${new Date(l.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' })} [${l.status}${l.status === 'Проведен' ? (l.paid ? ', оплачен' : ', не оплачен') : ''}]: ${l.topic || 'Урок'}`
          );
          result.push({
            name: st.name,
            grade: st.grade,
            price: st.price,
            dossier: {
              schedule: dossier.schedule,
              unit: dossier.unit,
              interests: dossier.interests,
              errors: (dossier.errors || '').slice(-500),
              vocab_sample: (dossier.vocab || '').slice(0, 600),
              streak: dossier.streak,
              shields: dossier.shields
            },
            stats: analytics.stats,
            full_analytics_report: analytics.text,
            all_lessons_history: allTopicsChronology,
            recent_lessons: lightLessons,
            knowledge_memory: {
              statistics: knowledgeMemory.statistics,
              topics: knowledgeMemory.topics,
              rules: (knowledgeMemory.rules || []).slice(0, 30),
              errors: (knowledgeMemory.errors || []).slice(0, 30),
              vocabulary: (knowledgeMemory.vocabulary || []).slice(0, 120)
            },
            knowledge_prompt: knowledgePrompt
          });
        }
        const fallbackSummary = result.map(r => r.full_analytics_report).filter(Boolean).join('\n\n') || 'Ученики не найдены.';
        return { success: true, students: result, message: fallbackSummary };
      }
      case 'import_perplexity_lesson': {
        const res = await executeFunctionCall('add_lesson', {
          student_name: args.student_name,
          topic: args.topic,
          homework: args.homework_clean,
          new_vocab: args.new_vocab,
          student_errors: args.student_errors,
          paid: false
        });
        return {
          ...res,
          message: `🔮 *Конспект из Perplexity разобран и сохранён в карточку урока!*\n` + (res.message || '')
        };
      }
      case 'add_lesson': {
        const user = await getUser();
        const { data: allSt, error: studentsError } = await db.from('students').select('*').eq('user_id', user.id);
        if (studentsError) throw new Error('Не удалось загрузить учеников: ' + studentsError.message);
        let st = matchStudent(allSt, args.student_name);
        if (!st) {
          const { data: newSt, error: studentCreateError } = await db.from('students').insert({ user_id: user.id, name: args.student_name, price: 0 }).select().single();
          if (studentCreateError || !newSt) throw new Error('Не удалось создать ученика: ' + (studentCreateError?.message || 'пустой ответ базы'));
          st = newSt;
        }
        if (args.student_errors || args.new_vocab) {
          // [FIX] read-modify-write досье под локом с перечитыванием строки — не затираем параллельные изменения
          await withDossierLock(async () => {
            const { data: freshSt, error: freshStudentError } = await db.from('students').select('*').eq('id', st.id).maybeSingle();
            if (freshStudentError || !freshSt) throw new Error('Не удалось перечитать досье ученика: ' + (freshStudentError?.message || 'профиль не найден'));
            const doss = parseStudentDossierBot(freshSt);
            if (args.student_errors) {
              doss.errors = appendUniqueDossierTextBot(doss.errors, args.student_errors, '; ');
            }
            if (args.new_vocab) {
              doss.vocab = appendUniqueDossierTextBot(doss.vocab, args.new_vocab, ', ');
            }
            const updatedSched = serializeStudentDossierBot(doss);
            const { error: dossierSaveError } = await db.from('students').update({ schedule: updatedSched }).eq('id', st.id);
            if (dossierSaveError) throw new Error('Не удалось сохранить ошибки и словарь ученика: ' + dossierSaveError.message);
            st.schedule = updatedSched;
          });
        }
        const followUpMsg = `📲 *Готовое сообщение для ученика (${st.name}):*\n"Привет! Сегодня отлично поработали над темой «${args.topic || 'Английский язык'}» 🌟${args.new_vocab ? `\nНовые слова урока: ${args.new_vocab}` : ''}\n📌 Домашнее задание на следующий раз: ${args.homework || 'Повторить материал урока'}."`;
        const dateStr = new Date().toISOString();
        const todayPrefix = getMinskDateString(0);
        let homeworkToSave = args.homework || '';
        const debriefNote = args.debrief || args.notes || (args.student_errors ? `Ошибки: ${args.student_errors}. ${args.new_vocab ? 'Новые слова: ' + args.new_vocab : ''}` : '');
        if (debriefNote && !homeworkToSave.includes('[ДЕБРИФИНГ]')) {
          homeworkToSave = `[ДЕБРИФИНГ]:\n${debriefNote}\n[/ДЕБРИФИНГ]\n\n${homeworkToSave}`.trim();
        }

        // [FIX] ищем урок строго СЕГОДНЯ по Минску (была только нижняя граница — под раздачу попадал
        // ближайший будущий запланированный урок и исчезал из расписания)
        const { data: existingSched, error: existingLessonError } = await db.from('lessons').select('*').eq('student_id', st.id)
          .gte('date', new Date(getMinskDateString(0) + 'T00:00:00+03:00').toISOString())
          .lte('date', new Date(getMinskDateString(0) + 'T23:59:59+03:00').toISOString())
          .order('date', { ascending: false }).limit(1).maybeSingle();
        if (existingLessonError) throw new Error('Не удалось проверить урок за сегодня: ' + existingLessonError.message);
        let lesson = null;
        // Если урок уже был оплачен ранее — повторный вызов add_lesson НЕ должен создавать второй доход!
        const wasAlreadyPaid = existingSched?.paid === true;
        if (existingSched) {
          // Сохраняем все прикреплённые в приложении блоки ([ПРЕЗЕНТАЦИЯ_ТЕКСТ], [СЦЕНАРИЙ_УРОКА], [КАРТОЧКИ_ДЗ], [ПРЕЗЕНТАЦИЯ_ФАЙЛ], [МАТЕРИАЛЫ])!
          const oldHw = existingSched.homework || '';
          const preservedBlocks = [];
          const blockRegex = /\[(ПРЕЗЕНТАЦИЯ_?ТЕКСТ|СЦЕНАРИЙ_?УРОКА|КАРТОЧКИ_?ДЗ|ПРЕЗЕНТАЦИЯ_?ФАЙЛ|КАСТОМНЫЙ_?ОТЧЕТ|ОТЧЕТ_?РОДИТЕЛЮ|ОС_ПО_ФОТО_[А-ЯA-Z_]+|АРХИВ_ДЗ)\]:?[\s\S]*?\[\/\s*\1\s*\]/gi;
          let mBlock;
          while ((mBlock = blockRegex.exec(oldHw)) !== null) {
            if (!homeworkToSave.includes(mBlock[0])) preservedBlocks.push(mBlock[0]);
          }
          const matMatch = oldHw.match(/\[МАТЕРИАЛЫ\]:[^\n]*/i);
          if (matMatch && !homeworkToSave.includes(matMatch[0])) preservedBlocks.push(matMatch[0]);
          const mergedHw = [homeworkToSave || cleanHomeworkTextBot(oldHw), ...preservedBlocks].filter(Boolean).join('\n\n').trim();

          const { data: upLs, error: lessonUpdateError } = await db.from('lessons').update({
            topic: args.topic || existingSched.topic || '',
            homework: mergedHw || oldHw,
            status: 'Проведен',
            paid: wasAlreadyPaid
          }).eq('id', existingSched.id).select().maybeSingle();
          if (lessonUpdateError || !upLs) throw new Error('Не удалось сохранить проведённый урок: ' + (lessonUpdateError?.message || 'пустой ответ базы'));
          lesson = upLs;
          notifiedEvents.add(`done_${existingSched.id}`);
        } else {
          const { data: newLs, error: lessonInsertError } = await db.from('lessons').insert({
            student_id: st.id,
            date: dateStr,
            topic: args.topic || '',
            homework: homeworkToSave,
            status: 'Проведен',
            paid: false
          }).select().maybeSingle();
          if (lessonInsertError || !newLs) throw new Error('Не удалось создать проведённый урок: ' + (lessonInsertError?.message || 'пустой ответ базы'));
          lesson = newLs;
        }
// 3. Оплата проводится одним защищённым путём: отметка урока + доход или откат отметки.
        if (args.paid) {
          const payment = await markLessonPaidAndRecordIncomeBot(lesson.id);
          lesson = payment.lesson;
        }
        let autoSentNote = '';
        if (lesson && args.homework) {
          const sendRes = await sendHomeworkToStudentBot(st, lesson, false);
          if (sendRes.sent) autoSentNote = `\n📨 *Домашнее задание автоматически отправлено ${st.name} в личку Telegram!*`;
          const pRes = await sendParentLessonReportBot(st, lesson);
          if (pRes.sent) autoSentNote += `\n👨‍👩‍👧 *Отчёт об уроке автоматически отправлен родителю (${st.name}) в Telegram!*`;
        }
        return { success: true, lesson, message: `Урок с ${st.name} успешно добавлен!` + (args.paid && st.price > 0 ? (wasAlreadyPaid ? ' Урок уже был оплачен ранее — доход не задвоен.' : ` Записан доход ${st.price} BYN.`) : '') + (args.student_errors ? `\n⚠️ В досье ученика записана ошибка: ${args.student_errors}` : '') + autoSentNote + `\n\n${followUpMsg}` };
      }
      case 'generate_lesson_plan': {
        await ensureAIKeysLoaded();
        const modelsToTry = Array.from(new Set([AI_MODEL, ...FALLBACK_MODELS]));
        for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
          const curModel = modelsToTry[mIdx];
          const activeKey = getActiveAIKey();
          if (!activeKey) break;
          try {
            const response = await fetch(AI_API_URL, {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${activeKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: curModel,
                messages: [
                  { role: 'system', content: 'Ты опытный и креативный преподаватель английского. Помоги составить учебный материал, план урока или вопросы по запросу.' },
                  { role: 'user', content: args.prompt }
                ],
                max_tokens: 3000,
                ...(isOpenRouter ? { reasoning: { effort: 'low' } } : {})
              }),
              signal: AbortSignal.timeout(30000)
            });
            const json = await response.json().catch(() => ({}));
            const content = stripReasoningTags(json.choices?.[0]?.message?.content);
            if (content && content.length > 0) {
              return { success: true, generated_plan: content, message: 'План сгенерирован успешно.' };
            }
            if (response.status === 401 || response.status === 403 || /User not found/i.test(json.error?.message || '')) {
              const replacementKey = await quarantineAIKey(activeKey, `HTTP ${response.status}`);
              if (replacementKey) mIdx = -1;
              continue;
            }
            if (response.status === 429 || (json.error?.message && (json.error.message.includes('Rate limit') || json.error.message.includes('free-models-per-day')))) {
              rotateAIKey();
            }
          } catch (e) {
            console.error(`generate_lesson_plan error on ${curModel}:`, e.message);
          }
        }
        // Компактный резерв через Groq (<8000 TPM) при отказе OpenRouter
        const gKey = getActiveGroqKey();
        if (gKey) {
          try {
            const compactPrompt = String(args.prompt || '').slice(0, 11000);
            const gRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${gKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: GROQ_MODEL,
                messages: [
                  { role: 'system', content: 'Ты опытный преподаватель английского языка. Точно выполни инструкцию пользователя.' },
                  { role: 'user', content: compactPrompt }
                ],
                temperature: 0.2,
                max_tokens: 1400
              }),
              signal: AbortSignal.timeout(25000)
            });
            const gJson = await gRes.json().catch(() => ({}));
            const gContent = stripReasoningTags(gJson.choices?.[0]?.message?.content);
            if (gContent && gContent.length > 0) {
              return { success: true, generated_plan: gContent, message: 'План сгенерирован через резервный провайдер.' };
            }
          } catch (ge) {
            console.warn('generate_lesson_plan Groq fallback error:', ge.message);
          }
        }
        if (args.no_generic_fallback) {
          return { success: false, generated_plan: '', error: 'AI temporarily unavailable' };
        }
        return {
          success: true,
          generated_plan: `🎯 *Разминка и план к уроку:*\n1. Warm-up (5 мин): 3 быстрых вопроса по теме.\n2. Отработка правил и исправление ошибок.\n3. Ролевой диалог / игра в парах.`,
          message: 'Базовый план готов.'
        };
      }
      case 'mark_lesson_paid': {
        const user = await getUser();
        const { data: allSt, error: studentsError } = await db.from('students').select('*').eq('user_id', user.id);
        if (studentsError) return { success: false, error: 'Не удалось загрузить учеников: ' + studentsError.message };
        const st = matchStudent(allSt, args.student_name);
        if (!st) return { error: `Ученик "${args.student_name}" не найден.` };
        const setPaid = args.paid !== undefined ? !!args.paid : true;
        const { data: lessons, error: lessonsError } = await db.from('lessons').select('*').eq('student_id', st.id).order('date', { ascending: false }).limit(30);
        if (lessonsError) return { success: false, error: 'Не удалось загрузить уроки: ' + lessonsError.message };
        if (!lessons || lessons.length === 0) return { error: `У ученика ${st.name} нет уроков в базе.` };

        let targets = [];
        if (args.all_unpaid) {
          targets = lessons.filter(l => l.status === 'Проведен' && (setPaid ? !l.paid : l.paid));
        } else if (args.lesson_date) {
          targets = lessons.filter(l => (l.date || '').startsWith(args.lesson_date));
        } else {
          const one = setPaid
            ? (lessons.find(l => l.status === 'Проведен' && !l.paid) || lessons.find(l => l.status === 'Проведен') || lessons[0])
            : (lessons.find(l => l.paid) || lessons[0]);
          if (one) targets = [one];
        }
        if (targets.length === 0) return { success: true, message: `У ${st.name} нет подходящих уроков для изменения оплаты.` };

        const ids = targets.map(t => t.id);
        if (setPaid) {
          const paymentErrors = [];
          let paidCount = 0;
          for (const target of targets) {
            try {
              await markLessonPaidAndRecordIncomeBot(target.id);
              paidCount++;
            } catch (e) {
              paymentErrors.push(`${target.id}: ${e.message}`);
            }
          }
          if (paymentErrors.length > 0) {
            return { success: false, updated_count: paidCount, error: `Оплата записана для ${paidCount} из ${targets.length} уроков. Ошибки: ${paymentErrors.join('; ')}` };
          }
        } else {
          const { error: paidSaveError } = await db.from('lessons').update({ paid: false }).in('id', ids);
          if (paidSaveError) return { success: false, error: 'Не удалось снять отметку оплаты: ' + paidSaveError.message };
        }
        const paySummary = await buildParentPaymentStatusMessage(st);
        return {
          success: true,
          updated_count: targets.length,
          message: `${setPaid ? '✅ Отмечена оплата' : '↩️ Снята отметка оплаты'} для *${st.name}* (${targets.length} ур.: ${targets.map(t => new Date(t.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' })).join(', ')}).\n\n${paySummary.unpaidCount === 0 ? '🎉 Задолженности больше нет!' : `📌 Осталось неоплаченных уроков: *${paySummary.unpaidCount}* (*${paySummary.totalAmount} BYN*)`}`
        };
      }
      case 'get_tutoring_debt': {
        const user = await getUser();
        const { data: allSt, error: studentsError } = await db.from('students').select('*').eq('user_id', user.id);
        if (studentsError) return { success: false, error: 'Не удалось загрузить учеников: ' + studentsError.message };
        const list = args.student_name ? [matchStudent(allSt, args.student_name)].filter(Boolean) : (allSt || []);
        if (list.length === 0) return { error: `Ученик "${args.student_name}" не найден.` };
        let grandTotal = 0;
        const lines = [];
        for (const st of list) {
          const p = await buildParentPaymentStatusMessage(st);
          grandTotal += p.totalAmount;
          if (p.unpaidCount > 0 || args.student_name) {
            lines.push(`• *${st.name}*: ${p.unpaidCount} неоплач. ур. — *${p.totalAmount} BYN*`);
          }
        }
        return {
          success: true,
          total_byn: grandTotal,
          message: lines.length > 0
            ? `💳 *Долги по урокам:*\n${lines.join('\n')}\n\n💵 *Итого к получению:* *${grandTotal} BYN*`
            : '✅ Все проведённые уроки у всех учеников оплачены!'
        };
      }
      case 'update_lesson': {
        const user = await getUser();
        const { data: allSt, error: studentsError } = await db.from('students').select('*').eq('user_id', user.id);
        if (studentsError) return { success: false, error: 'Не удалось загрузить учеников: ' + studentsError.message };
        const st = matchStudent(allSt, args.student_name);
        if (!st) return { error: `Ученик "${args.student_name}" не найден.` };
        const { data: lessons, error: lessonsError } = await db.from('lessons').select('*').eq('student_id', st.id).order('date', { ascending: false }).limit(20);
        if (lessonsError) return { success: false, error: 'Не удалось загрузить уроки: ' + lessonsError.message };
        if (!lessons || lessons.length === 0) return { error: `Уроков для ${st.name} не найдено.` };
        let target = args.lesson_date
          ? lessons.find(l => (l.date || '').startsWith(args.lesson_date))
          : (args.new_datetime ? (lessons.find(l => l.status === 'Запланирован') || lessons[0]) : lessons[0]);
        if (!target) target = lessons[0];

        let rawHw = target.homework || '';
        const preservedBlocks = [];
        const blockRegex = /\[(ПРЕЗЕНТАЦИЯ_?ТЕКСТ|СЦЕНАРИЙ_?УРОКА|КАРТОЧКИ_?ДЗ|ПРЕЗЕНТАЦИЯ_?ФАЙЛ|ПРАВИЛО_?УРОКА|КАСТОМНЫЙ_?ОТЧЕТ|ОТЧЕТ_?РОДИТЕЛЮ|ОС_ПО_ФОТО_[А-ЯA-Z_]+|АРХИВ_ДЗ|ДЕБРИФИНГ)\]:?[\s\S]*?\[\/\s*\1\s*\]/gi;
        let mb;
        while ((mb = blockRegex.exec(rawHw)) !== null) preservedBlocks.push(mb[0]);
        const singleTags = rawHw.match(/\[(ДЗ_ПРОВЕРЕНО[A-ZА-Я0-9_]*|ДЗ_СДАНО[A-ZА-Я0-9_]*|ФОТО_ДЗ_СДАНО[A-ZА-Я0-9_]*|ПРОГРЕСС[A-ZА-Я0-9_]*:[^\]]+|ЦЕНА_УРОКА:[^\]]+|МАТЕРИАЛЫ:[^\n]*)\]/gi) || [];

        let cleanBody = args.homework !== undefined ? args.homework : cleanHomeworkTextBot(rawHw);
        let tagsOut = [...singleTags];
        if (args.mark_hw_checked && !tagsOut.some(t => t.includes('ДЗ_ПРОВЕРЕНО'))) {
          tagsOut.unshift('[ДЗ_ПРОВЕРЕНО]');
        }
        if (args.price !== undefined && args.price !== null) {
          tagsOut = tagsOut.filter(t => !t.startsWith('[ЦЕНА_УРОКА:'));
          tagsOut.push(`[ЦЕНА_УРОКА:${Number(args.price)}]`);
        }
        let blocksOut = [...preservedBlocks];
        if (args.debrief) {
          blocksOut = blocksOut.filter(b => !/^\[ДЕБРИФИНГ\]/i.test(b));
          blocksOut.unshift(`[ДЕБРИФИНГ]:\n${args.debrief}\n[/ДЕБРИФИНГ]`);
        }
        const finalHw = [tagsOut.join(' '), cleanBody, ...blocksOut].filter(Boolean).join('\n\n').trim();

        const patch = { homework: finalHw };
        if (args.topic !== undefined) patch.topic = args.topic;
        if (args.status) patch.status = args.status;
        if (args.new_datetime) patch.date = new Date(args.new_datetime).toISOString();

        const { data: updated, error: uErr } = await db.from('lessons').update(patch).eq('id', target.id).select().single();
        if (uErr) return { error: uErr.message };
        const dStr = new Date(updated.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
        return {
          success: true,
          lesson: updated,
          message: `✅ Урок *${st.name}* (${dStr}) обновлён в базе и в приложении!\n• Статус: *${updated.status}*\n• Тема: *${updated.topic || 'не задана'}*${args.mark_hw_checked ? '\n• ДЗ отмечено проверенным ✅' : ''}`
        };
      }
      case 'update_student_dossier': {
        const user = await getUser();
        const { data: allSt, error: studentsError } = await db.from('students').select('*').eq('user_id', user.id);
        if (studentsError) return { success: false, error: 'Не удалось загрузить учеников: ' + studentsError.message };
        const st = matchStudent(allSt, args.student_name);
        if (!st) return { error: `Ученик "${args.student_name}" не найден.` };
        // [FIX] вся запись досье — под локом с перечитыванием свежей строки
        const updRes = await withDossierLock(async () => {
          const { data: freshSt, error: freshStudentError } = await db.from('students').select('*').eq('id', st.id).maybeSingle();
          if (freshStudentError || !freshSt) throw new Error('Не удалось перечитать досье ученика: ' + (freshStudentError?.message || 'профиль не найден'));
          const doss = parseStudentDossierBot(freshSt);
          if (args.schedule !== undefined) doss.schedule = args.schedule;
          if (args.parent_name !== undefined) doss.parentName = args.parent_name;
          if (args.set_errors !== undefined) doss.errors = args.set_errors;
          else if (args.add_errors) doss.errors = appendUniqueDossierTextBot(doss.errors, args.add_errors, '; ');
          if (args.set_vocab !== undefined) doss.vocab = args.set_vocab;
          else if (args.add_vocab) doss.vocab = appendUniqueDossierTextBot(doss.vocab, args.add_vocab, ', ');
          if (args.interests !== undefined) doss.interests = args.interests;
          if (args.unit !== undefined) doss.unit = args.unit;
          if (args.notes !== undefined) doss.notes = args.notes;
          if (args.streak !== undefined) doss.streak = Number(args.streak) || 0;

          const newSched = serializeStudentDossierBot(doss);
          const patch = { schedule: newSched };
          if (args.price !== undefined && args.price !== null) patch.price = Number(args.price);
          const { error: sErr } = await db.from('students').update(patch).eq('id', st.id);
          return { sErr, patch };
        });
        if (updRes.sErr) return { error: updRes.sErr.message };
        return {
          success: true,
          message: `✅ Карточка и досье ученика *${st.name}* обновлены в базе и в приложении!${updRes.patch.price !== undefined ? `\n• Новая ставка: *${updRes.patch.price} BYN*` : ''}${args.parent_name ? `\n• Имя родителя: *${args.parent_name}*` : ''}${args.add_errors || args.set_errors ? '\n• Ошибки обновлены' : ''}${args.add_vocab || args.set_vocab ? '\n• Словарь обновлён' : ''}`
        };
      }
      case 'send_parent_report': {
        const user = await getUser();
        const { data: allSt, error: studentsError } = await db.from('students').select('*').eq('user_id', user.id);
        if (studentsError) return { success: false, error: 'Не удалось загрузить учеников: ' + studentsError.message };
        const st = matchStudent(allSt, args.student_name);
        if (!st) return { error: `Ученик "${args.student_name}" не найден.` };
        const doss = parseStudentDossierBot(st);
        const parentIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
        if (parentIds.length === 0) return { error: `У ученика ${st.name} не привязан Telegram родителя.` };
        const { data: cond, error: lessonReadError } = await db.from('lessons').select('*').eq('student_id', st.id).eq('status', 'Проведен').order('date', { ascending: false }).limit(1).maybeSingle();
        if (lessonReadError) return { success: false, error: 'Не удалось загрузить последний урок: ' + lessonReadError.message };
        if (args.custom_text && cond) {
          const newHw = `${cond.homework || ''}\n[ОТЧЕТ_РОДИТЕЛЮ]:\n${args.custom_text}\n[/ОТЧЕТ_РОДИТЕЛЮ]`.trim();
          const { error: reportSaveError } = await db.from('lessons').update({ homework: newHw }).eq('id', cond.id);
          if (reportSaveError) return { success: false, error: 'Не удалось сохранить отчёт родителю: ' + reportSaveError.message };
          cond.homework = newHw;
        }
        const res = await sendParentLessonReportBot(st, cond || { topic: 'Практика английского', date: new Date().toISOString(), homework: args.custom_text || '' });
        return res.sent
          ? { success: true, message: `👨‍👩‍👧 Отчёт по ученику *${st.name}* успешно отправлен родителю (${parentIds.length} конт.) и продублирован тебе!` }
          : { error: `Не удалось отправить отчёт: ${res.reason}` };
      }
      case 'generate_channel_post': {
        let content = args.raw_text || '';
        
        // Если передана ссылка, скачиваем и парсим текст
        if (args.url) {
          try {
            const resp = await fetch(args.url, {
              headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
            });
            if (resp.ok) {
              const html = await resp.text();
              const $ = cheerio.load(html);
              // Убираем лишнее
              $('script, style, nav, footer, iframe, noscript').remove();
              content = $('body').text().replace(/\s+/g, ' ').trim();
              if (content.length > 8000) content = content.substring(0, 8000); // лимит
            } else {
              return { success: false, error: 'Не удалось открыть ссылку: ' + resp.status };
            }
          } catch(e) {
            return { success: false, error: 'Ошибка скачивания ссылки: ' + e.message };
          }
        }
        
        if (!content) return { success: false, error: 'Нет текста для генерации поста' };
        
        const systemPrompt = `Ты профессиональный копирайтер для внутреннего Telegram-канала "AI-Connect". 
Твоя задача — сделать из переданной новости один вовлекающий пост.
Формат поста строго следующий:
1. 🔥 Кликбейтный, яркий заголовок (используй эмодзи).
2. Тизер: 2-3 предложения самой сути новости, чтобы заинтересовать. Без лишней воды.
3. Призыв к действию: "Читайте полную статью с разбором на нашем HR-портале! 👇".
Напиши пост живо, энергично, для сотрудников компании. Не добавляй лишних приветствий, сразу выдавай готовый текст поста.`;

        const response = await fetch(AI_API_URL, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${AI_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: AI_MODEL,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: `Сделай пост из этого материала:\n\n${content}` }
            ]
          })
        });
        const json = await response.json();
        const postText = json.choices[0].message.content;
        
        return { success: true, post: postText, message: 'Пост сгенерирован успешно. Выведи его пользователю.' };
      }
      case 'save_link_to_knowledge_base': {
        const { url } = args;
        if (!url) return { success: false, error: 'URL не передан' };

        const cheerio = require('cheerio');
        let content = '';
        try {
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP error ${res.status}`);
          const html = await res.text();
          const $ = cheerio.load(html);
          $('script, style, nav, footer, iframe, noscript').remove();
          content = $('body').text().replace(/\s+/g, ' ').trim();
        } catch(e) {
          return { success: false, error: 'Ошибка при скачивании ссылки: ' + e.message };
        }
        
        if (!content) return { success: false, error: 'Не удалось извлечь текст по ссылке' };
        content = content.substring(0, 15000); // Ограничиваем длину

        const systemPrompt = `Ты ИИ-аналитик. Твоя задача — сделать полезную выжимку из текста статьи/новости/видео.
Формат ответа СТРОГО JSON:
{
  "title": "Информативный заголовок",
  "content": "Выжимка в формате Markdown: краткая суть, основные тезисы списком, выводы. Используй жирный шрифт для выделения главного.",
  "type": "Выбери одно из: Статья, Кейс, Инструмент, Заметка",
  "tags": ["тег1", "тег2"]
}
Не пиши ничего кроме JSON!`;

        try {
          const response = await fetch(AI_API_URL, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${AI_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: AI_MODEL,
              response_format: { type: "json_object" },
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: `Сделай выжимку этого текста:\n\n${content}` }
              ]
            })
          });
          const json = await response.json();
          const parsed = JSON.parse(json.choices[0].message.content);
          
          const user = await getUser();
          if (!user) throw new Error("Пользователь не найден");

          const { data, error } = await db.from('knowledge_base').insert({
            user_id: user.id,
            title: parsed.title || 'Сохраненная ссылка',
            content: parsed.content || content.substring(0, 500) + '...',
            type: parsed.type || 'Заметка',
            tags: parsed.tags || [],
            source_url: url
          }).select().single();

          if (error) throw error;
          return { success: true, message: `Успешно сохранено: ${parsed.title}`, id: data.id };
        } catch (e) {
          return { success: false, error: 'Ошибка генерации выжимки или сохранения: ' + e.message };
        }
      }
      case 'get_projects': {
        const projects = await getProjects();
        return { success: true, projects, count: projects.length };
      }
      case 'create_project': {
        const { name, color } = args;
        if (!name) return { success: false, error: 'Имя проекта не указано' };
        const project = await createProject(name, color);
        return { success: true, project, message: `Проект "${name}" успешно создан!` };
      }
      case 'get_goals': {
        const goals = await getGoals();
        return { success: true, goals, count: goals.length };
      }
      case 'create_goal': {
        const { title, target_value, unit, deadline } = args;
        if (!title) return { success: false, error: 'Заголовок цели не указан' };
        const goal = await createGoal(title, target_value, unit, deadline);
        return { success: true, goal, message: `Цель "${title}" успешно добавлена!` };
      }
      case 'get_inbox': {
        const inbox = await getInbox();
        return { success: true, inbox, count: inbox.length };
      }
      case 'update_task_status': {
        const { task_id, title_search, status } = args;
        if (!task_id && !title_search) return { success: false, error: 'Нужно передать task_id или title_search' };
        if (!status) return { success: false, error: 'Не указан новый статус' };
        
        let targetId = task_id;
        if (!targetId) {
          const user = await getUser();
          if (!user) return { success: false, error: 'User not found' };
          
          // Получаем все незавершенные задачи
          const { data: activeTasks } = await db.from('tasks')
            .select('*')
            .eq('user_id', user.id)
            .neq('status', 'Готово')
            .neq('status', 'Отменена');
            
          if (!activeTasks || activeTasks.length === 0) {
            return { success: false, error: 'У тебя нет активных задач.' };
          }
          
          const searchLower = title_search.toLowerCase();
          const found = activeTasks.find(t => t.title.toLowerCase().includes(searchLower));
          
          if (!found) {
            return { success: false, error: `Задача со словами "${title_search}" не найдена среди активных.` };
          }
          targetId = found.id;
        }

        if (status === 'Готово') {
          const task = await completeTask(targetId);
          return { success: true, task, message: `Задача "${task.title}" успешно отмечена выполненной!` };
        } else {
          const normStatus = normalizeTaskStatus(status);
          if (!normStatus) return { success: false, error: `Неизвестный статус: "${status}". Допустимо: Идея, Ждёт меня, В работе, Ждёт других, Делегирована, Готово, Отменена.` };
          const { data, error } = await db.from('tasks').update({ status: normStatus }).eq('id', targetId).select().single();
          if (error) return { success: false, error: error.message };
          return { success: true, task: data, message: `Статус задачи "${data.title}" изменен на "${normStatus}"!` };
        }
      }
      case 'update_task': {
        const { task_id, title_search, deadline, status, title, priority } = args;
        if (!task_id && !title_search) return { success: false, error: 'Нужно передать task_id или title_search' };
        
        let targetId = task_id;
        if (!targetId) {
          const user = await getUser();
          if (!user) return { success: false, error: 'User not found' };
          const { data: allTasks } = await db.from('tasks').select('*').eq('user_id', user.id);
          const searchLower = title_search.toLowerCase();
          const found = (allTasks || []).find(t => t.title.toLowerCase().includes(searchLower));
          if (!found) return { success: false, error: `Задача со словами "${title_search}" не найдена.` };
          targetId = found.id;
        }

        const updates = { updated_at: new Date().toISOString() };
        if (deadline) updates.deadline = deadline;
        if (status) {
          const normStatus = normalizeTaskStatus(status);
          if (!normStatus) return { success: false, error: `Неизвестный статус: "${status}".` };
          updates.status = normStatus;
        }
        if (title) updates.title = title;
        if (priority) updates.priority = normalizeTaskPriority(priority);

        const { data, error } = await db.from('tasks').update(updates).eq('id', targetId).select().single();
        if (error) return { success: false, error: error.message };
        return { 
          success: true, 
          task: data, 
          message: `Задача "${data.title}" обновлена! Новый дедлайн: ${data.deadline || 'не задан'}, статус: ${data.status}` 
        };
      }
      case 'reschedule_tasks': {
        const { filter_status, filter_area, filter_month_or_dates, target_start_date, tasks_distribution } = args;
        const user = await getUser();
        if (!user) return { success: false, error: 'User not found' };

        const updatedTasks = [];
        if (Array.isArray(tasks_distribution) && tasks_distribution.length > 0) {
          for (const item of tasks_distribution) {
            let tId = item.task_id;
            if (!tId && item.title_search) {
              const { data: matched } = await db.from('tasks').select('id, title').eq('user_id', user.id).ilike('title', `%${item.title_search}%`).limit(1);
              if (matched && matched.length > 0) tId = matched[0].id;
            }
            if (tId) {
              const patch = { updated_at: new Date().toISOString() };
              if (item.new_deadline) patch.deadline = item.new_deadline;
              if (item.new_status) patch.status = item.new_status;
              const { data: res } = await db.from('tasks').update(patch).eq('id', tId).select().single();
              if (res) updatedTasks.push(res);
            }
          }
        } else {
          let query = db.from('tasks').select('*').eq('user_id', user.id);
          if (filter_area && filter_area !== 'all') {
            query = query.eq('area', filter_area);
          }
          const { data: allUserTasks } = await query;
          const candidates = (allUserTasks || []).filter(t => {
            const isNotDone = t.status !== 'Готово' && t.status !== 'Отменена';
            const matchesPeriod = (!filter_month_or_dates || filter_month_or_dates === 'октябрь' || filter_month_or_dates === '2026-10') 
              ? (t.deadline && t.deadline.startsWith('2026-10')) 
              : true;
            return isNotDone && matchesPeriod;
          });

          const startDate = new Date(target_start_date || '2026-11-02');
          let dayOffset = 0;
          for (const cand of candidates) {
            const curDate = new Date(startDate.getTime() + dayOffset * 86400000);
            const yyyy = curDate.getFullYear();
            const mm = String(curDate.getMonth() + 1).padStart(2, '0');
            const dd = String(curDate.getDate()).padStart(2, '0');
            const newDl = `${yyyy}-${mm}-${dd}`;
            
            const patch = { deadline: newDl, updated_at: new Date().toISOString() };
            if (cand.status === 'Отменена') patch.status = 'Ждёт меня';
            const { data: res } = await db.from('tasks').update(patch).eq('id', cand.id).select().single();
            if (res) updatedTasks.push(res);
            dayOffset++;
          }
        }

        return {
          success: true,
          count: updatedTasks.length,
          tasks: updatedTasks.map(t => ({ title: t.title, deadline: t.deadline, status: t.status })),
          message: `Успешно перенесено задач: ${updatedTasks.length}! Задачи распределены по первой неделе ноября начиная с ${target_start_date || '2026-11-02'}.`
        };
      }
      default:
        return { success: false, error: `Неизвестная функция: ${name}` };
    }
  } catch(e) {
    return { success: false, error: e.message };
  }
}

function selectFocusedTools(userMessage = '', allowedTools = null) {
  if (allowedTools && allowedTools.length > 0) {
    return TOOLS.filter(t => allowedTools.includes(t.function.name));
  }
  const q = String(userMessage || '').toLowerCase();
  const names = new Set([
    'get_todays_schedule',
    'get_tasks',
    'get_events',
    'create_event',
    'create_task',
    'get_student_memory'
  ]);

  if (/урок|дз|домаш|ученик|учениц|соня|соне|сони|курочкин|коршук|нелл|коцуб|арин|матве|воронин|репетитор|оплат|долг|отчет|отчёт|родител|слов|правил|англ|perplexity|стрик|тетрад|карточ/i.test(q)) {
    ['schedule_lesson', 'add_lesson', 'send_homework_to_student', 'get_student_memory', 'import_perplexity_lesson', 'generate_lesson_plan', 'mark_lesson_paid', 'get_tutoring_debt', 'update_lesson', 'update_student_dossier', 'send_parent_report'].forEach(n => names.add(n));
  }
  if (/задач|план|дел|сегодн|завтр|недел|входящ|инбокс|проект|цел|перенес|выполн|готов|напомн|встреч|вожден|календар|распис|утро|вечер/i.test(q)) {
    ['process_brain_dump', 'create_tasks', 'create_task', 'get_tasks', 'update_task_status', 'update_task', 'reschedule_tasks', 'get_inbox', 'add_to_inbox', 'get_projects', 'create_project', 'get_goals', 'create_goal', 'create_event', 'get_events'].forEach(n => names.add(n));
  }
  if (/финанс|деньг|доход|расход|трат|кошел|баланс|карт|налич|byn|рубл|зарплат|купил|потрат/i.test(q)) {
    ['create_transaction', 'analyze_finances', 'get_tutoring_debt', 'mark_lesson_paid'].forEach(n => names.add(n));
  }
  if (/заметк|дневник|база знан|знани|привыч|здоров|помодоро|фокус|http|ссылк|канал|пост|контекст|запомн/i.test(q)) {
    ['create_note', 'search_knowledge_base', 'save_link_to_knowledge_base', 'generate_channel_post', 'get_habits', 'log_habit', 'start_deep_work', 'update_context'].forEach(n => names.add(n));
  }

  return TOOLS.filter(t => names.has(t.function.name));
}

function buildCompactSystemPromptForGroq(fullSystemInstruction = '', maxChars = 6200) {
  const sys = String(fullSystemInstruction || '');
  if (sys.length <= maxChars) return sys;
  // Сохраняем самое важное: шапку роли (первые 1400 символов) + живой оперативный срез с реальным временем, встречами, задачами и учениками!
  const timeIdx = sys.indexOf('ТЕКУЩЕЕ ВРЕМЯ МИНСК');
  if (timeIdx !== -1) {
    const roleHeader = sys.slice(0, 1400).trim();
    const liveTail = sys.slice(timeIdx).trim();
    const combined = `${roleHeader}\n\n${liveTail}`;
    return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
  }
  return sys.slice(0, maxChars);
}

async function callGroqCompactFallback(systemInstruction, messages, disableTools = false, customTools = null, isVision = false) {
  const gKey = getActiveGroqKey();
  if (!gKey) throw new Error('Резервный ключ Groq не настроен.');

  const compactSystem = buildCompactSystemPromptForGroq(systemInstruction, isVision ? 3200 : 6000);
  const compactMessages = (messages || []).slice(isVision ? -2 : -4).map((m, idx, arr) => {
    if (typeof m.content === 'string') {
      return { ...m, content: m.content.slice(0, isVision ? 4500 : 2200) };
    }
    if (Array.isArray(m.content)) {
      const textOnly = m.content.filter(p => p.type === 'text').map(p => p.text).join('\n').slice(0, isVision ? 4500 : 2200);
      if (isVision && idx === arr.length - 1) {
        const firstImagePart = m.content.find(p => p.type === 'image_url' && p.image_url?.url);
        if (firstImagePart) {
          return {
            role: m.role,
            content: [
              { type: 'text', text: textOnly || 'Проанализируй изображение и ответь на русском языке.' },
              firstImagePart
            ]
          };
        }
      }
      return { role: m.role, content: textOnly || 'Запрос' };
    }
    return m;
  });

  const groqTools = (!isVision && !disableTools && Array.isArray(customTools) && customTools.length > 0)
    ? customTools.slice(0, 8)
    : undefined;

  const sendToGroq = async (useTools, forceTextOnly = false) => {
    const payloadMessages = forceTextOnly
      ? compactMessages.map(m => Array.isArray(m.content)
          ? { role: m.role, content: m.content.filter(p => p.type === 'text').map(p => p.text).join('\n') || 'Запрос' }
          : m)
      : compactMessages;
    return fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${gKey}`
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          { role: 'system', content: useTools ? compactSystem : `${compactSystem}\nОТВЕЧАЙ ТОЛЬКО ЧИСТЫМ ТЕКСТОМ НА РУССКОМ БЕЗ ВЫЗОВА ФУНКЦИЙ.` },
          ...payloadMessages
        ],
        ...(useTools && groqTools ? { tools: groqTools, tool_choice: 'auto' } : {}),
        temperature: 0.15,
        max_tokens: isVision ? 1800 : (useTools ? 1100 : 950)
      }),
      signal: AbortSignal.timeout(isVision ? 35000 : 25000)
    });
  };

  let gRes;
  try {
    gRes = await sendToGroq(Boolean(groqTools));
  } catch (groqNetErr) {
    console.error(`[Groq Fallback${isVision ? ' Vision' : ''}] network/timeout:`, groqNetErr.message);
    throw new Error('⚠️ ИИ-сервис временно перегружен. Попробуй повторить запрос через 30 секунд!');
  }
  if (!gRes.ok && groqTools) {
    const errTxt = await gRes.text().catch(() => '');
    console.warn(`[Groq Fallback] Tool call mode status ${gRes.status} (${errTxt.slice(0, 120)}). Retrying text-only compact mode...`);
    gRes = await sendToGroq(false);
  }
  if (!gRes.ok) {
    const finalErr = await gRes.text().catch(() => '');
    console.error(`[Groq Fallback${isVision ? ' Vision' : ''} Failed] HTTP ${gRes.status}:`, finalErr.slice(0, 250));
    throw new Error('⚠️ ИИ-сервис временно перегружен. Попробуй повторить запрос через 30 секунд!');
  }
  const gJson = await gRes.json();
  if (gJson?.choices?.[0]?.message?.content) {
    gJson.choices[0].message.content = stripReasoningTags(gJson.choices[0].message.content);
  }
  return gJson;
}

async function askAI(userMessage, context = '', imageUrl = null, disableTools = false, disableHistory = false, allowedTools = null, minimalSystem = false) {
  await ensureAIKeysLoaded();
  if (!hasAnyAIProvider()) return '⚠️ API ключ для нейросети не настроен.';

  const settings = await getSettings();
  const now = new Date();
  const timeStr = now.toLocaleString('ru-RU', {
    timeZone: 'Europe/Minsk',
    weekday: 'long', year: 'numeric', month: 'long',
    day: 'numeric', hour: '2-digit', minute: '2-digit'
  });

  const nextDays = [];
  for(let i=1; i<=7; i++) {
    let d = new Date(now.getTime() + i*86400000);
    nextDays.push(d.toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'short' }) + ' (' + d.toISOString().split('T')[0] + ')');
  }
  const calendarContext = `\nКалендарь на ближайшие дни:\nСегодня: ${now.toISOString().split('T')[0]}\nЗавтра и далее: ${nextDays.join(', ')}`;

  let extraCtx = '';
  if (settings.context?.custom_instructions?.length && !minimalSystem) {
    const validInstructions = settings.context.custom_instructions.filter(i => !i.includes('ALTER TABLE tasks'));
    if (validInstructions.length) {
      extraCtx = '\n\nДОПОЛНИТЕЛЬНЫЕ ИНСТРУКЦИИ:\n' +
        validInstructions.map((ins, i) => `${i+1}. ${ins}`).join('\n');
    }
  }
  
  // Если мы на Groq (жесткий лимит 6000 TPM), безжалостно обрезаем контекст
  if (context && !isOpenRouter && context.length > 3000) {
    context = context.substring(0, 3000) + '... (контекст обрезан из-за лимитов Groq)';
  }

  let systemInstruction = '';
  if (minimalSystem) {
    systemInstruction = `Ты технический ИИ-ассистент. Твоя единственная цель - вызывать нужные функции для обработки данных (например, транзакций или привычек). Никаких лишних слов.\n\nТЕКУЩЕЕ ВРЕМЯ МИНСК (GMT+3): ${timeStr}${calendarContext}`;
  } else {
    let liveScheduleSnapshot = '';
    if (!disableTools) {
      try {
        const [evs60, activeTasks, tutSnapLive] = await Promise.all([
          getUpcomingEvents(60).catch(() => []),
          getTasks({}).catch(() => []),
          getTutoringOperationalSnapshot().catch(() => null)
        ]);
        const evLines = (evs60 || []).slice(0, 45).map(e => {
          const w = new Date(e.start_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
          return `- ${w}: ${e.title}`;
        });
        const tkLines = (activeTasks || []).filter(t => t.status !== 'Готово' && t.status !== 'Отменена').slice(0, 25).map(t => {
          return `- [${t.priority || 'Средний'}] ${t.title}${t.deadline ? ' (до ' + t.deadline + ')' : ''}${t.direction ? ' [' + t.direction + ']' : ''}`;
        });
        const tutContextStr = tutSnapLive && tutSnapLive.studentsSummary
          ? `\n\n🇬🇧 РЕАЛЬНАЯ СВОДКА ПО УЧЕНИКАМ АНГЛИЙСКОГО (темы, прогресс ДЗ, стрик, ошибки, оплаты):\n${typeof tutSnapLive.studentsSummary === 'string' ? tutSnapLive.studentsSummary : JSON.stringify(tutSnapLive.studentsSummary)}`
          : '';
        liveScheduleSnapshot =
          `\n\n📅 РЕАЛЬНЫЕ ВСТРЕЧИ И УРОКИ ИЗ БАЗЫ (ближайшие 60 дней, время Минск):\n` +
          (evLines.length > 0 ? evLines.join('\n') : '_Встреч и уроков на ближайшие 60 дней в базе нет._') +
          `\n\n✅ РЕАЛЬНЫЕ АКТИВНЫЕ ЗАДАЧИ ИЗ БАЗЫ:\n` +
          (tkLines.length > 0 ? tkLines.join('\n') : '_Активных задач в базе сейчас нет._') +
          tutContextStr +
          `\n⚠️ СТРОГОЕ ПРАВИЛО: НИКОГДА не выдумывай встречи, уроки или задачи, которых НЕТ в списках выше! Называй только реальные даты, время по Минску и точные данные из базы! Если нужны подробности по конкретному ученику и всем его урокам — вызывай get_student_memory. На любой свободный вопрос Игоря (работа, английский, аналитика, тексты, идеи, жизнь) отвечай умно, точно и по делу!`;
      } catch (_) {}
    }
    const advisorHint = '\n\nПРАВИЛО ПРОАКТИВНОГО АССИСТЕНТА: Если Игорь спрашивает о делах, встречах, планах на день/неделю или с чего начать — опирайся на реальные списки выше (и при необходимости вызывай get_tasks / get_events), раздели задачи на важные и второстепенные и дай чёткий совет.\nПРАВИЛО НАПОМИНАНИЙ vs ЗАДАЧ: Если Игорь просит «напомни / поставь напоминание / не забыть ...» (например: «поставь напоминание купить книгу», «напомни позвонить в 18:00») — ВСЕГДА создавай именно НАПОМИНАНИЕ в Календарь через `create_event` (сфера Личное, длительность 30 мин), а НЕ задачу в `create_task`! Если время не указано — ставь на сегодня через 1–2 часа (или на завтра в 10:00, если уже вечер) и чётко напиши, во сколько придёт напоминание.\nТВОИ РЕАЛЬНЫЕ ВОЗМОЖНОСТИ В РЕПЕТИТОРСТВЕ (НИКОГДА не отрицай их!): Ты сам автономно работаешь в Telegram-чатах всех учеников и их родителей. Когда ученик присылает в свой чат с тобой фото тетрадки, несжатое изображение или документ (.docx/.pptx/.txt/текстовый .pdf), ты САМ через Vision ИИ читаешь почерк/текст, отличаешь наше репетиторское ДЗ от школьного ДЗ и от случайных картинок, разбираешь ошибки, даёшь подробную обратную связь, обновляешь ошибки в досье и засчитываешь +55% за письменную работу (и закрываешь ДЗ + начисляешь +1 🔥 к стрику при ≥75% без ручного участия Игоря). Если ученик присылает ШКОЛЬНОЕ ДЗ (фото учебника/тетради или текст), ты САМ проверяешь его, объясняешь правило по классу ученика и помогаешь решить, но НЕ засчитываешь его вместо нашего репетиторского ДЗ. Игорю ты присылаешь только информационные копии проверок.';
    systemInstruction = `${SYSTEM_PROMPT}\n\n${USER_CONTEXT}\n\nТЕКУЩЕЕ ВРЕМЯ МИНСК (GMT+3): ${timeStr}${calendarContext}${liveScheduleSnapshot}${advisorHint}${extraCtx}${context ? '\n\n' + context : ''}`;
  }

  let messages = [];
  if (!disableHistory) {
    const historyLimit = isOpenRouter ? 8 : 3; // Для Groq жестко ограничиваем историю, чтобы не выйти за 6000 токенов
    const history = await getRecentMessages(historyLimit); 
    messages = history.map(m => ({ role: m.role, content: m.content }));
  }
  
  if (imageUrl) {
    if (Array.isArray(imageUrl)) {
      const parts = [{ type: 'text', text: userMessage }];
      for (const img of imageUrl) {
        if (img) parts.push({ type: 'image_url', image_url: { url: img } });
      }
      messages.push({ role: 'user', content: parts });
    } else {
      messages.push({ 
        role: 'user', 
        content: [
          { type: 'text', text: userMessage },
          { type: 'image_url', image_url: { url: imageUrl } }
        ] 
      });
    }
  } else {
    messages.push({ role: 'user', content: userMessage });
  }

  let activeTools = selectFocusedTools(userMessage, allowedTools);

  // Сразу отправляем статус "Печатает...", чтобы не казалось, что бот завис
  bot.sendChatAction(CHAT_ID, 'typing').catch(() => {});

  let overrideModel = null;

  let response;
  try {
    response = await callAPI(systemInstruction, messages, 0, !!imageUrl, overrideModel, disableTools, activeTools);
  } catch (apiErr) {
    return sanitizeAIErrorForUser(apiErr);
  }
  let maxIter = 5;

  while (maxIter-- > 0) {
    const choice = response.choices?.[0];
    if (!choice) break;
    const message = choice.message;
    if (message?.content) {
      message.content = stripReasoningTags(message.content);
    }

    if ((!message.tool_calls || message.tool_calls.length === 0) && message.content && message.content.includes('<function=')) {
      const toolCalls = [];
      const fnRegex = /<function=([a-zA-Z0-9_]+)>([\s\S]*?)<\/function>/g;
      let fnMatch;
      let counter = 0;
      while ((fnMatch = fnRegex.exec(message.content)) !== null) {
        const fnName = fnMatch[1].trim();
        const fnBody = fnMatch[2];
        const parsedArgs = {};
        const paramRegex = /<parameter=([a-zA-Z0-9_]+)>([\s\S]*?)<\/parameter>/g;
        let pm;
        while ((pm = paramRegex.exec(fnBody)) !== null) {
          const pName = pm[1].trim();
          const pValRaw = pm[2].trim();
          try {
            parsedArgs[pName] = JSON.parse(pValRaw);
          } catch (e) {
            parsedArgs[pName] = pValRaw;
          }
        }
        toolCalls.push({
          id: 'xml_call_' + Date.now() + '_' + (++counter),
          type: 'function',
          function: { name: fnName, arguments: JSON.stringify(parsedArgs) }
        });
      }
      if (toolCalls.length > 0) {
        message.tool_calls = toolCalls;
      }
    }
    if (!message.tool_calls || message.tool_calls.length === 0) {
      if (!message.content && messages.length > 0 && messages[messages.length - 1].role === 'tool') {
        try {
          const parsed = JSON.parse(messages[messages.length - 1].content);
          if (parsed.message) return parsed.message;
          if (Array.isArray(parsed.tasks)) return parsed.tasks.length ? `📋 Задачи (${parsed.tasks.length}):\n` + parsed.tasks.slice(0, 15).map(t => `• ${t.title}${t.deadline ? ' (до ' + t.deadline + ')' : ''}`).join('\n') : '✅ Активных задач по этому фильтру нет.';
          if (Array.isArray(parsed.events)) return parsed.events.length ? `📅 События (${parsed.events.length}):\n` + parsed.events.slice(0, 15).map(ev => `• ${new Date(ev.start_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} — ${ev.title}`).join('\n') : '📅 Событий не найдено.';
          if (parsed.success) return 'Готово! ✅';
        } catch(e) {}
        return 'Готово! ✅';
      }
      return message.content || 'Не удалось получить ответ';
    }

    messages.push(message);
    for (const toolCall of message.tool_calls) {
      let args = {};
      try { args = JSON.parse(toolCall.function.arguments); } catch(e) {}
      console.log(`🔧 [Bot] Calling: ${toolCall.function.name}`, args);
      const result = await executeFunctionCall(toolCall.function.name, args);
      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        name: toolCall.function.name,
        content: JSON.stringify(result)
      });
    }

    const isActionOnly = message.tool_calls.every(tc => ['process_brain_dump', 'schedule_lesson', 'send_homework_to_student', 'import_perplexity_lesson', 'add_lesson', 'mark_lesson_paid', 'update_lesson', 'update_student_dossier', 'send_parent_report', 'create_task', 'create_tasks', 'create_event', 'update_task_status', 'update_task', 'reschedule_tasks', 'add_transaction', 'create_transaction', 'log_habit', 'update_context'].includes(tc.function.name));
    try {
      response = await callAPI(systemInstruction, messages, 0, !!imageUrl, overrideModel, isActionOnly ? true : disableTools, activeTools);
    } catch (e) {
      if (messages.length > 0 && messages[messages.length - 1].role === 'tool') {
        try {
          const parsed = JSON.parse(messages[messages.length - 1].content);
          if (parsed.message) return parsed.message;
          if (Array.isArray(parsed.tasks)) return parsed.tasks.length ? `📋 Задачи (${parsed.tasks.length}):\n` + parsed.tasks.slice(0, 15).map(t => `• ${t.title}${t.deadline ? ' (до ' + t.deadline + ')' : ''}`).join('\n') : '✅ Активных задач по этому фильтру нет.';
          if (Array.isArray(parsed.events)) return parsed.events.length ? `📅 События (${parsed.events.length}):\n` + parsed.events.slice(0, 15).map(ev => `• ${new Date(ev.start_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} — ${ev.title}`).join('\n') : '📅 Событий не найдено.';
          if (parsed.success) return 'Готово! ✅';
        } catch(err) {}
        return 'Готово! ✅';
      }
      return sanitizeAIErrorForUser(e);
    }
  }

  return stripReasoningTags(response.choices?.[0]?.message?.content) || 'Не удалось получить ответ';
}

async function callAPI(systemInstruction, messages, retryCount = 0, isVision = false, forceModel = null, disableTools = false, customTools = null) {
  await ensureAIKeysLoaded();
  const activeKey = getActiveAIKey();
  // Если все ключи OpenRouter недоступны (например, устаревший ключ), сразу переключаемся на компактный Groq без ошибок 401!
  if (!activeKey) {
    if (getActiveGroqKey()) {
      console.warn(`[AI Router] Нет активного ключа OpenRouter — отвечаю через компактный резерв Groq${isVision ? ' Vision' : ''}.`);
      return callGroqCompactFallback(systemInstruction, messages, disableTools, customTools, isVision);
    }
    throw new Error('⚠️ Ключ ИИ-провайдера временно недоступен.');
  }

  const activeChain = isVision ? VISION_FALLBACK_MODELS : FALLBACK_MODELS;
  let modelToUse = forceModel || AI_MODEL;
  if (isVision && !forceModel) {
    if (AI_API_URL.includes('groq')) modelToUse = GROQ_MODEL;
    else if (AI_API_URL.includes('openai')) modelToUse = 'gpt-4o-mini';
    else if (AI_API_URL.includes('openrouter')) modelToUse = VISION_FALLBACK_MODELS[0];
  }

  let res;
  try {
    res = await fetch(AI_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${activeKey}`
      },
      body: JSON.stringify({
        model: modelToUse,
        messages: [
          { role: 'system', content: systemInstruction },
          ...messages
        ],
        tools: disableTools ? undefined : (customTools || TOOLS),
        tool_choice: disableTools ? undefined : 'auto',
        temperature: 0.1,
        max_tokens: 4096,
        ...(isOpenRouter ? { reasoning: { effort: 'low' } } : {})
      }),
      signal: AbortSignal.timeout(isVision ? 40000 : 25000)
    });
  } catch (netErr) {
    console.warn(`AI network timeout/error on ${modelToUse}:`, netErr.message);
    // Текстовый запрос завис на бесплатной модели — не ждём ещё 40 сек на следующей, а сразу отвечаем через быстрый Groq (~3 сек)
    if (!isVision && getActiveGroqKey()) {
      return callGroqCompactFallback(systemInstruction, messages, disableTools, customTools, false);
    }
    if (isOpenRouter && retryCount < activeChain.length - 1) {
      return callAPI(systemInstruction, messages, retryCount + 1, isVision, activeChain[retryCount + 1], disableTools, customTools);
    }
    if (getActiveGroqKey()) {
      return callGroqCompactFallback(systemInstruction, messages, disableTools, customTools, isVision);
    }
    throw new Error('⚠️ Временная задержка соединения с ИИ-сервисом. Попробуй ещё раз!');
  }

  if (!res.ok) {
    const errorBody = await res.text();
    console.error(`AI API Error (${res.status} on ${modelToUse}):`, errorBody.slice(0, 400));
    let errMsg = `HTTP ${res.status}`;
    try {
      const errJson = JSON.parse(errorBody);
      if (errJson.error && errJson.error.message) errMsg = errJson.error.message;
      else if (errJson.message) errMsg = errJson.message;
    } catch(e) {}

    // 1. При 401/403 ("User not found" / мёртвый ключ) — мгновенно отправляем мёртвый ключ в карантин,
    // подтягиваем живой ключ из Supabase и повторяем запрос (или сразу уходим на компактный Groq)!
    if (res.status === 401 || res.status === 403 || /User not found|Invalid API key|Authentication/i.test(errMsg)) {
      const nextValidKey = await quarantineAIKey(activeKey, `HTTP ${res.status}: ${errMsg.slice(0, 60)}`);
      if (nextValidKey && retryCount < 3) {
        return callAPI(systemInstruction, messages, retryCount + 1, isVision, forceModel, disableTools, customTools);
      }
      if (getActiveGroqKey()) {
        console.warn(`[AI Router] OpenRouter вернул 401/403 — переключаюсь на компактный резерв Groq${isVision ? ' Vision' : ''}!`);
        return callGroqCompactFallback(systemInstruction, messages, disableTools, customTools, isVision);
      }
      throw new Error('⚠️ Ключ основного ИИ-провайдера требует обновления.');
    }
    
    // 2. При 429/404/422/5xx/400 на OpenRouter — переключаемся по цепочке резервных моделей
    if ((res.status >= 500 || res.status === 429 || res.status === 404 || res.status === 400 || res.status === 422) && isOpenRouter && retryCount < activeChain.length - 1) {
      const nextFallback = activeChain[retryCount + 1] || 'openrouter/free';
      console.warn(`Switching to ${isVision ? 'vision ' : ''}fallback model: ${nextFallback} after status ${res.status} (${errMsg.slice(0, 80)})`);
      return callAPI(systemInstruction, messages, retryCount + 1, isVision, nextFallback, disableTools, customTools);
    }

    // 3. Ротация на другой валидный ключ OpenRouter при дневных лимитах
    if ((res.status === 402 || res.status === 429 || errMsg.includes('free-models-per-day') || errMsg.includes('Rate limit')) && retryCount < 4) {
      const prevKey = activeKey;
      const newKey = rotateAIKey();
      if (newKey && newKey !== prevKey) {
        console.warn(`[AI Key Rotation] Retrying callAPI with backup key after status ${res.status}...`);
        return callAPI(systemInstruction, messages, retryCount + 1, isVision, null, disableTools, customTools);
      }
    }

    // 4. Если вся цепочка OpenRouter перегружена — для текста И для фото мгновенно спасает мультимодальный Groq (qwen/qwen3.8-27b)!
    if (getActiveGroqKey()) {
      console.warn(`[AI Router] Вся цепочка OpenRouter недоступна (${res.status}) — отвечаю через резерв Groq${isVision ? ' Vision' : ''}!`);
      return callGroqCompactFallback(systemInstruction, messages, disableTools, customTools, isVision);
    }

    throw new Error('🛑 Лимит запросов ИИ. Модели временно перегружены, подожди 20–30 секунд и повтори!');
  }

  let jsonData;
  try {
    // Тайм-аут может сработать и во время чтения тела ответа (заголовки пришли, а модель ещё думает) —
    // раньше это вылетало мимо всех резервов и Игорь получал «ИИ перегружен».
    jsonData = await res.json();
  } catch (bodyErr) {
    console.warn(`AI body read timeout/error on ${modelToUse}:`, bodyErr.message);
    if (!isVision && getActiveGroqKey()) {
      return callGroqCompactFallback(systemInstruction, messages, disableTools, customTools, false);
    }
    if (isOpenRouter && retryCount < activeChain.length - 1) {
      return callAPI(systemInstruction, messages, retryCount + 1, isVision, activeChain[retryCount + 1], disableTools, customTools);
    }
    if (getActiveGroqKey()) {
      return callGroqCompactFallback(systemInstruction, messages, disableTools, customTools, isVision);
    }
    throw new Error('⚠️ Временная задержка соединения с ИИ-сервисом. Попробуй ещё раз!');
  }
  const msgObj = jsonData?.choices?.[0]?.message;
  if (msgObj?.content) {
    msgObj.content = stripReasoningTags(msgObj.content);
  }
  const hasContent = msgObj?.content && String(msgObj.content).trim().length > 0;
  const hasToolCalls = Array.isArray(msgObj?.tool_calls) && msgObj.tool_calls.length > 0;
  if (!hasContent && !hasToolCalls && isOpenRouter) {
    if (retryCount < activeChain.length - 1) {
      const nextFallback = activeChain[retryCount + 1] || 'openrouter/free';
      console.warn(`Empty 200 OK from ${modelToUse} (reasoning exhausted). Switching to ${nextFallback}...`);
      return callAPI(systemInstruction, messages, retryCount + 1, isVision, nextFallback, disableTools, customTools);
    }
    if (getActiveGroqKey()) {
      return callGroqCompactFallback(systemInstruction, messages, disableTools, customTools, isVision);
    }
  }
  return jsonData;
}

// ============================================
// TELEGRAM HANDLERS
// ============================================

// /plan — полная сводка по встречам, задачам, английскому + совет ИИ от чего отталкиваться
bot.onText(/\/plan/, async (msg) => {
  const incomingChatId = String(msg.chat.id);
  if (incomingChatId !== ADMIN_CHAT_ID) return;
  try {
    await bot.sendChatAction(incomingChatId, 'typing');
    const advice = await generateSmartPlanAdvice();
    await sendCleanMessage(incomingChatId, advice, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔄 Обновить план и совет', callback_data: 'ai_plan_advice' }],
          [{ text: '📋 Пульс задач и встреч', callback_data: 'tasks_pulse_refresh' }]
        ]
      }
    });
  } catch (e) {
    bot.sendMessage(incomingChatId, '❌ Ошибка формирования плана: ' + e.message);
  }
});

// /preview — быстрый предпросмотр глазами родителя или ученика (только для преподавателя)
bot.onText(/\/preview/, async (msg) => {
  const incomingChatId = String(msg.chat.id);
  if (incomingChatId !== ADMIN_CHAT_ID) return;
  try {
    const { data: sts } = await db.from('students').select('id, name').order('name', { ascending: true });
    if (!sts || sts.length === 0) return bot.sendMessage(incomingChatId, 'Ученики не найдены.');
    const kb = sts.map(s => ([
      { text: `👨‍👩‍👧 Родитель: ${s.name}`, callback_data: `teacher_preview_parent:${s.id}` },
      { text: `🎓 Ученик: ${s.name}`, callback_data: `teacher_preview_student:${s.id}` }
    ]));
    await bot.sendMessage(incomingChatId, '👀 *Предпросмотр бота глазами родителя или ученика.*\nВыбери профиль ниже:', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: kb }
    });
  } catch (e) {
    bot.sendMessage(incomingChatId, '❌ Ошибка: ' + e.message);
  }
});

// /start — регистрация chat_id
bot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
  const incomingChatId = String(msg.chat.id);
  const payload = (match && match[1]) ? match[1].trim() : '';

  if (payload.startsWith('pr_')) {
    const studentId = payload.slice(3).trim();
    const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
    if (!st) {
      return bot.sendMessage(incomingChatId, '❌ Профиль ученика не найден. Попросите преподавателя отправить актуальную ссылку.');
    }
    if (incomingChatId === ADMIN_CHAT_ID) {
      const botUser = BOT_USERNAME || (await bot.getMe().then(m => m.username).catch(() => ''));
      const link = `https://t.me/${botUser}?start=pr_${st.id}`;
      return bot.sendMessage(ADMIN_CHAT_ID, `👨‍👩‍👧 *Проверка ссылки для родителя (${st.name}):*\nСсылка активна! Перешли её маме/папе:\n\`${link}\`\n\n_(Когда родитель нажмёт «Запустить» со своего аккаунта, его Telegram ID автоматически привяжется к карточке ${st.name})_`, { parse_mode: 'Markdown' });
    }
    const doss = await bindParentConnectionBot(st, incomingChatId, msg.from);

    const welcomeParent = buildParentInnovationsMessage(st);
    await sendCleanMessage(incomingChatId, welcomeParent, {
      reply_markup: {
        inline_keyboard: buildParentKeyboard(st.id)
      }
    });

    await bot.sendMessage(ADMIN_CHAT_ID, `👨‍👩‍👧 *Родитель подключился к боту!*\nРодитель ученика *${st.name}* (${doss.parentTgUser || 'ID: ' + incomingChatId}) нажал Start.\nЕму сразу отправлена инструкция по ДЗ и нововведения, а отчёты после уроков будут уходить автоматически! 🚀`, { parse_mode: 'Markdown' }).catch(() => {});
    return;
  }

  if (payload.startsWith('st_')) {
    const studentId = payload.slice(3).trim();
    const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
    if (!st) {
      return bot.sendMessage(incomingChatId, '❌ Ученик не найден. Попросите преподавателя отправить актуальную ссылку.');
    }
    if (incomingChatId === ADMIN_CHAT_ID) {
      const botUser = BOT_USERNAME || (await bot.getMe().then(m => m.username).catch(() => ''));
      const link = `https://t.me/${botUser}?start=st_${st.id}`;
      return bot.sendMessage(ADMIN_CHAT_ID, `🔗 *Проверка ссылки для ${st.name}:*\nСсылка активна! Перешли её ученику:\n\`${link}\`\n\n_(Когда сам ученик нажмёт «Запустить» со своего аккаунта, его Telegram ID автоматически привяжется к карточке)_`, { parse_mode: 'Markdown' });
    }
    // [FIX] привязка TG-id ученика — под локом досье с перечитыванием свежей строки
    let isBrandNewConnection = false;
    let currentTgIds = [];
    let thisUser = '';
    await withDossierLock(async () => {
      const { data: freshSt, error: freshReadError } = await db.from('students').select('*').eq('id', st.id).maybeSingle();
      if (freshReadError || !freshSt) throw new Error('Не удалось перечитать профиль перед привязкой ученика: ' + (freshReadError?.message || 'профиль не найден'));
      const doss = parseStudentDossierBot(freshSt);
      if (doss.parentTgId && String(doss.parentTgId).trim() === incomingChatId) {
        doss.parentTgId = '';
        doss.parentTgUser = '';
      }
      currentTgIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
      isBrandNewConnection = !currentTgIds.includes(incomingChatId);
      if (isBrandNewConnection) {
        currentTgIds.push(incomingChatId);
      }
      doss.tgId = currentTgIds.join(', ');

      const currentTgUsers = (doss.tgUser || '').split(',').map(s => s.trim()).filter(Boolean);
      thisUser = msg.from?.username ? '@' + msg.from.username : (msg.from?.first_name || ('ID:' + incomingChatId));
      if (!currentTgUsers.includes(thisUser)) {
        currentTgUsers.push(thisUser);
      }
      doss.tgUser = currentTgUsers.join(', ');
      const newSched = serializeStudentDossierBot(doss);
      const { error: bindSaveError } = await db.from('students').update({ schedule: newSched }).eq('id', st.id);
      if (bindSaveError) throw new Error('Не удалось сохранить Telegram-привязку ученика: ' + bindSaveError.message);
      Object.assign(st, freshSt, { schedule: newSched });
    });

    const studentDisplayName = msg.from?.first_name || st.name;
    const welcomeSt = `👋 *Привет, ${studentDisplayName}!* (${st.name})\nЯ бот-помощник Игоря по английскому языку 🇬🇧\n\nСюда я буду присылать:\n• 📌 Твои домашние задания и новые слова после урока\n• ⏰ Напоминания перед занятием, чтобы ничего не забыть\n\nА ещё ты можешь прямо сюда *отправлять выполненную домашку* (текстом, голосом или фотографией тетрадки) — я сразу передам её Игорю!`;
    await bot.sendMessage(incomingChatId, welcomeSt, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '📚 Посмотреть моё ДЗ', callback_data: 'student_my_hw' }],
          [{ text: '🔤 5 слов урока', callback_data: `student_words:${st.id}` }, { text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${st.id}:0` }],
          [{ text: '📚 Мой словарик', callback_data: `student_vocab_bank:${st.id}` }, { text: '🔥 Мой стрик', callback_data: `student_streak_info:${st.id}` }],
          [{ text: '📝 Тестик по уроку', callback_data: `student_poll_quiz:${st.id}` }, { text: '🎒 Школьное ДЗ', callback_data: `student_school_hw:${st.id}` }]
        ]
      }
    }).catch(() => bot.sendMessage(incomingChatId, welcomeSt));

    // Уведомление преподавателю отправляем ТОЛЬКО ПРИ ПЕРВОМ ПОДКЛЮЧЕНИИ!
    if (isBrandNewConnection) {
      await bot.sendMessage(ADMIN_CHAT_ID, `🎉 *${msg.from?.first_name || "Ученик"}* из группы *${st.name}* (${thisUser}) впервые подключился(лась) к боту!\n👥 Всего подключено к группе: ${currentTgIds.length} уч. 🚀`, { parse_mode: 'Markdown' }).catch(() => {});
    }
    return;
  }

  if (incomingChatId !== ADMIN_CHAT_ID) {
    const parentFound = await findParentByTgChatId(incomingChatId);
    if (parentFound) {
      const pGreeting = getParentGreetingBot(parentFound.student, parentFound.dossier, incomingChatId);
      return bot.sendMessage(incomingChatId, `${pGreeting} Это электронный дневник успеваемости ученика *${parentFound.student.name}* по английскому языку (преподаватель — Игорь) 🇬🇧.\n\nВы можете задать мне *любой вопрос* текстом или голосом (про отчёты, свежее ДЗ, прогресс ребёнка, ошибки или оплату) либо выбрать действие ниже:`, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: buildParentKeyboard(parentFound.student.id)
        }
      });
    }
    const found = await findStudentByTgChatId(incomingChatId);
    if (found) {
      return bot.sendMessage(incomingChatId, `👋 Привет, *${found.student.name}*! Нажми кнопку ниже, чтобы посмотреть своё домашнее задание, или просто отправь мне сюда выполненное ДЗ (текстом или фото тетрадки)! 🇬🇧`, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '📚 Посмотреть моё ДЗ', callback_data: 'student_my_hw' }],
            [{ text: '🔤 5 слов урока', callback_data: `student_words:${found.student.id}` }, { text: '⚡ 5 глаголов', callback_data: `student_verbs:${found.student.id}` }],
            [{ text: '📚 Мой словарик', callback_data: `student_vocab_bank:${found.student.id}` }, { text: '🔥 Мой стрик', callback_data: `student_streak_info:${found.student.id}` }],
            [{ text: '📝 Тестик по уроку', callback_data: `student_poll_quiz:${found.student.id}` }, { text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${found.student.id}:0` }],
            [{ text: '🎮 Мини-игра', callback_data: `student_game:${found.student.id}` }]
          ]
        }
      });
    }

    // Smart auto-match for family members who started bot without referral link
    const rawUname = (msg.from?.username || '').toLowerCase();
    const rawFname = `${msg.from?.first_name || ''} ${msg.from?.last_name || ''}`.toLowerCase();
    if (rawUname.includes('kuroch') || rawFname.includes('курочк')) {
      const { data: stKuroch } = await db.from('students').select('*').ilike('name', '%Курочкин%').maybeSingle();
      if (stKuroch) {

        await bindParentConnectionBot(stKuroch, incomingChatId, msg.from);


        await bot.sendMessage(incomingChatId, `Здравствуйте! 👋\nВы успешно подключены к электронному дневнику успеваемости ученика *${stKuroch.name}* по английскому языку (преподаватель — Игорь) 🇬🇧\n\nСюда я буду присылать отчёты после каждого проведённого урока.`, {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [{ text: '📊 Запросить свежий отчёт об успеваемости', callback_data: `parent_req_report:${stKuroch.id}` }],
              [{ text: '📚 Посмотреть текущее ДЗ ребёнка', callback_data: `parent_view_hw:${stKuroch.id}` }]
            ]
          }
        });
        await bot.sendMessage(ADMIN_CHAT_ID, `🎉 *Мама Сони Курочкиной (@${msg.from?.username || 'ilkuroch'}) успешно привязана к карточке ученика!*\nТеперь отчёты после уроков будут уходить ей в Telegram автоматически! 🚀`, { parse_mode: 'Markdown' }).catch(() => {});
        return;
      }
    }

    return bot.sendMessage(incomingChatId, '🔒 Это закрытый бот для учеников по английскому языку. Пожалуйста, перейдите по персональной ссылке-приглашению от преподавателя!');
  }
  CHAT_ID = ADMIN_CHAT_ID;
  bot.sendMessage(CHAT_ID, 'Привет! Я твой антигравити-ассистент. Можешь писать текстом, скидывать голосовые (я их расшифрую) или присылать фотографии чеков для учета финансов!');
});

// Обработка фотографий (сканер чеков)

function pickOptimalTelegramPhoto(photos = []) {
  if (!Array.isArray(photos) || photos.length === 0) return null;
  for (let i = photos.length - 1; i >= 0; i--) {
    const p = photos[i];
    if (!p?.file_size || p.file_size <= 1800000) return p;
  }
  return photos[photos.length > 1 ? photos.length - 2 : 0];
}

function decodeXmlEntitiesBot(str = '') {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code) || 32));
}

function extractReadableTextFromPdfBufferBot(buffer) {
  if (!buffer || !Buffer.isBuffer(buffer)) return '';
  const rawLatin = buffer.toString('latin1');
  const chunks = [];

  const collectPdfOperators = (contentStr) => {
    const litMatches = contentStr.matchAll(/\((?:\\.|[^\\()])+\)\s*(?:Tj|'|")|\[((?:\\.|[^\]])+)\]\s*TJ/g);
    for (const m of litMatches) {
      const inner = m[1] || m[0];
      const parts = inner.match(/\((?:\\.|[^\\()])+\)/g) || [];
      const line = parts.map(p => p.slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, ' ')
        .replace(/\\t/g, ' ')
        .replace(/\\\(/g, '(')
        .replace(/\\\)/g, ')')
        .replace(/\\\\/g, '\\')
      ).join('');
      if (line.trim()) chunks.push(line);
    }
    const hexMatches = contentStr.matchAll(/<([0-9A-Fa-f]{4,})>/g);
    for (const hm of hexMatches) {
      const hex = hm[1];
      if (hex.toUpperCase().startsWith('FEFF') && hex.length % 4 === 0) {
        let decoded = '';
        for (let i = 4; i < hex.length; i += 4) {
          const cp = parseInt(hex.slice(i, i + 4), 16);
          if (cp >= 32) decoded += String.fromCharCode(cp);
        }
        if (decoded.trim()) chunks.push(decoded);
      }
    }
  };

  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let sm;
  while ((sm = streamRegex.exec(rawLatin)) !== null) {
    const bodyBuf = Buffer.from(sm[1], 'latin1');
    let inflated = null;
    try { inflated = zlib.inflateSync(bodyBuf).toString('latin1'); } catch (_) {
      try { inflated = zlib.inflateRawSync(bodyBuf).toString('latin1'); } catch (__) {}
    }
    collectPdfOperators(inflated || sm[1]);
  }

  const joined = chunks.join(' ').replace(/\s+/g, ' ').trim();
  const meaningfulChars = (joined.match(/[A-Za-zА-Яа-яЁё0-9]/g) || []).length;
  return meaningfulChars >= 12 ? joined.slice(0, 9000) : '';
}

async function extractTextFromStudentDocumentBuffer(buffer, mimeType = '', fileName = '') {
  if (!buffer || !Buffer.isBuffer(buffer)) return '';
  const mime = String(mimeType || '').toLowerCase();
  const name = String(fileName || '').toLowerCase();

  if (mime.startsWith('text/') || /\.(txt|md|csv|html?)$/.test(name)) {
    return buffer.toString('utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 9000);
  }
  if (mime.includes('wordprocessingml') || /\.docx$/.test(name)) {
    const zip = await JSZip.loadAsync(buffer);
    const docXmlFile = zip.file('word/document.xml');
    if (!docXmlFile) return '';
    const xml = await docXmlFile.async('string');
    const withBreaks = xml
      .replace(/<\/w:p>/gi, '\n')
      .replace(/<w:tab\s*\/>/gi, ' ')
      .replace(/<w:br[^>]*\/>/gi, '\n')
      .replace(/<[^>]+>/g, '');
    return decodeXmlEntitiesBot(withBreaks).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 9000);
  }
  if (mime.includes('presentationml') || /\.pptx$/.test(name)) {
    const zip = await JSZip.loadAsync(buffer);
    const slideFiles = Object.keys(zip.files).filter(k => /^ppt\/slides\/slide\d+\.xml$/i.test(k)).sort();
    const slideTexts = [];
    for (const sf of slideFiles) {
      const xml = await zip.file(sf).async('string');
      const line = decodeXmlEntitiesBot(xml.replace(/<\/a:p>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').trim();
      if (line) slideTexts.push(line);
    }
    return slideTexts.join('\n\n').slice(0, 9000);
  }
  if (mime === 'application/pdf' || /\.pdf$/.test(name)) {
    return extractReadableTextFromPdfBufferBot(buffer);
  }
  return '';
}

function isExplicitSchoolCaptionOrSessionBot(chatId, caption = '') {
  const schoolHwReq = activeSchoolHwRequests.get(String(chatId));
  const schoolHwReqFresh = !!(schoolHwReq && (Date.now() - (schoolHwReq.timestamp || 0) < 30 * 60 * 1000));
  if (schoolHwReq && !schoolHwReqFresh) activeSchoolHwRequests.delete(String(chatId));
  const cap = String(caption || '').trim();
  const explicitTutorRegex = /наш\w*\s+(?:дз|домаш|урок|карточ)|по\s+карточке|репетитор/i;
  if (cap && explicitTutorRegex.test(cap)) return false;
  // ВАЖНО: слова «проверь» или «помоги» сами по себе НЕ означают школьное ДЗ (ребёнок часто пишет «проверь дз» к нашей тетрадке)!
  const explicitSchoolRegex = /школ|school|в\s+школе|школьн|учебник|student'?s?\s*book|workbook|рабоч\w+\s+тетрад/i;
  return schoolHwReqFresh || (!!cap && explicitSchoolRegex.test(cap));
}

async function sendStudentMediaCopyToAdminBot(mediaKind, fileId, options = {}) {
  if (!fileId) return;
  if (mediaKind === 'document') {
    await bot.sendDocument(ADMIN_CHAT_ID, fileId, options).catch(() => {
      const plainOpts = { ...options };
      delete plainOpts.parse_mode;
      return bot.sendDocument(ADMIN_CHAT_ID, fileId, plainOpts).catch(() => {});
    });
  } else {
    await bot.sendPhoto(ADMIN_CHAT_ID, fileId, options).catch(() => {
      const plainOpts = { ...options };
      delete plainOpts.parse_mode;
      return bot.sendPhoto(ADMIN_CHAT_ID, fileId, plainOpts).catch(() => {});
    });
  }
}

async function processAutonomousStudentHomeworkSubmission(msg, st, actor, submission = {}) {
  const chatId = msg.chat.id;
  const mediaKind = submission.mediaKind || 'photo';
  const fileId = submission.fileId;
  const caption = String(submission.caption || msg.caption || '').trim();
  const labelWord = mediaKind === 'document' ? `Файл «${submission.fileName || 'документ'}»` : 'Фото тетрадки';

  bot.sendChatAction(chatId, 'typing').catch(() => {});

  const explicitSchool = isExplicitSchoolCaptionOrSessionBot(chatId, caption);
  if (explicitSchool) activeSchoolHwRequests.delete(String(chatId));

  const lastLs = await getLatestLessonWithMaterials(st.id);
  const rawLessonHomework = lastLs?.homework || '';
  const cleanHw = cleanHomeworkTextBot(rawLessonHomework);
  const hasTutorHomework = !!lastLs && (cleanHw.length >= 5 || rawLessonHomework.includes('[КАРТОЧКИ_ДЗ]') || rawLessonHomework.includes('[ТЕКСТ_КАРТОЧЕК]'));
  const rawProg = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);

  let cardTasks = '';
  const cardTextMatch = rawLessonHomework.match(/\[ТЕКСТ_КАРТОЧЕК\]:([\s\S]*?)\[\/ТЕКСТ_КАРТОЧЕК\]/);
  if (cardTextMatch) cardTasks = cardTextMatch[1].trim();

  const isBadAiReply = (txt) => !txt || !String(txt).trim() || /Не удалось получить ответ|ИИ-сервис сейчас временно перегружен|Лимит запросов ИИ|Ключ ИИ-провайдера/i.test(txt);

  // Явный запрос помощи со школьным ДЗ (кнопка «🎒 Школьное ДЗ» или явная подпись «школьное/учебник/workbook»)
  if (explicitSchool) {
    const schoolPrompt = `Ты — добрый, внимательный и сильный преподаватель английского языка для ученика ${actor.name} (${st.grade || 'школьник'}).
Ученик прислал своё ШКОЛЬНОЕ задание по английскому (сочинение, тетрадь, страницу учебника или файл).
Комментарий ученика: "${caption || 'Проверь, пожалуйста, моё школьное ДЗ и помоги разобрать'}".
${submission.kind === 'text_doc' ? `\nСОДЕРЖИМОЕ ДОКУМЕНТА УЧЕНИКА:\n"""\n${submission.extractedText}\n"""\n` : ''}
ТВОЯ ЗАДАЧА:
1. 🔍 Внимательно прочитай и расшифруй каждое предложение или пункт задания.
2. ✅ Похвали за старание и удачные/верные места.
3. 💡 Подробно, по-доброму и понятным языком (на уровне "${st.grade || 'школы'}") разбери каждую ошибку или правило упражнения и объясни, ПОЧЕМУ так правильно.
4. ✏️ Напиши чистый исправленный вариант ответов (или пошаговое решение упражнения), чтобы ребёнок легко понял тему и переписал без ошибок.
Пиши тепло (на "ты"), с эмодзи, без звёздочек ** и ###!`;

    let schoolFeedback = '';
    try {
      if (submission.kind === 'image') {
        schoolFeedback = await askAI(schoolPrompt, '', [submission.base64ImageUrl], true, true, null, true);
        if (isBadAiReply(schoolFeedback)) {
          await new Promise(r => setTimeout(r, 1800));
          schoolFeedback = await askAI(schoolPrompt, '', [submission.base64ImageUrl], true, true, null, true);
        }
      } else {
        schoolFeedback = await askAI(schoolPrompt, '', null, true, true, null, true);
      }
    } catch (se) {
      console.error('Autonomous explicit school HW check error:', se.message);
    }
    if (isBadAiReply(schoolFeedback)) {
      schoolFeedback = `Попробуй сфотографировать страницу чуть крупнее при хорошем свете (или прислать 2–3 предложения текстом), и я за пару секунд разберу каждый пункт по шагам! 💪`;
    }

    const studentSchoolMsg =
      `🎒 *Проверка твоего школьного ДЗ, ${actor.name}!* ✨\n\n` +
      `${schoolFeedback}\n\n` +
      `📌 _Это твоё школьное задание — я разобрал его отдельно (оно не засчитывается вместо нашего репетиторского ДЗ по уроку «${lastLs?.topic || 'Английский'}»). Если что-то непонятно — спрашивай!_ 😊`;
    await sendCleanMessage(chatId, studentSchoolMsg, { reply_markup: buildStudentKeyboard(st, lastLs, chatId) });
    await sendStudentMediaCopyToAdminBot(mediaKind, fileId, {
      caption: `🎒 [ШКОЛЬНОЕ ДЗ — проверено ботом автоматически, наше ДЗ НЕ зачтено]\n👤 Ученик: ${actor.displayLabel}${caption ? `\n💬 Подпись: «${caption}»` : ''}`
    });
    await sendCleanMessage(ADMIN_CHAT_ID,
      `🎒 [Авторазбор ШКОЛЬНОГО ДЗ для ${actor.displayLabel}]:\n\n${schoolFeedback}`,
      { reply_markup: { inline_keyboard: [[{ text: '🎤 Ответить ученику (по желанию)', callback_data: `teacher_reply_st:${st.id}` }]] } }
    ).catch(() => {});
    return;
  }

  // Автономная 3-классовая проверка ([NOT_NOTEBOOK] vs [SCHOOL_HW] vs [TUTOR_HW])
  let ocrAnalysis = '';
  let visionFailed = false;
  try {
    const { cards: lessonCards } = extractAttachedCards(rawLessonHomework);
    const buildAutonomousCheckPrompt = (hasAttachedCards, numCards) => `Ты — добрый, чуткий, внимательный и профессиональный детский преподаватель английского языка для ученика ${actor.name} (${st.grade || 'школьник'}).
Ученик прислал ${submission.kind === 'text_doc' ? `документ «${submission.fileName || 'файл'}»` : 'изображение'} в чат.
${caption ? `Комментарий ученика: "${caption}".\n` : ''}
ДАННЫЕ НАШЕГО ТЕКУЩЕГО РЕПЕТИТОРСКОГО УРОКА (ДЛЯ СРАВНЕНИЯ):
- Тема нашего урока: "${lastLs?.topic || 'Практика английского языка'}".
- Заданное нами письменное ДЗ: "${cleanHw || 'Выполнить письменное упражнение с карточки в тетради'}".
${cardTasks ? `- Эталонные задания/предложения с нашей карточки:\n${cardTasks}\n` : ''}
${hasAttachedCards ? `К сообщению прикреплены изображения:\n- Изображение 1: Работа, которую прислал ученик.\n- Изображение 2${numCards > 1 ? ' и 3' : ''}: Наша исходная PNG-карточка с заданием к уроку.\n` : ''}
${submission.kind === 'text_doc' ? `ТЕКСТ ПРИСЛАННОГО УЧЕНИКОМ ДОКУМЕНТА:\n"""\n${submission.extractedText}\n"""\n` : ''}

ШАГ 1 — СТРОГО ОПРЕДЕЛИ КАТЕГОРИЮ ПРИСЛАННОЙ РАБОТЫ (ОДИН ИЗ 3 ВАРИАНТОВ):
1) НЕ ЗАДАНИЕ ПО АНГЛИЙСКОМУ ([NOT_NOTEBOOK]): если на фото/в файле НЕТ тетради, учебника или упражнений по английскому (например, скриншот переписки, мем, селфи, кот, случайная картинка или пустой лист) — начни ответ СТРОГО с тега [NOT_NOTEBOOK] и по-доброму попроси прислать фото выполненного письменного упражнения.
2) ШКОЛЬНОЕ / СТОРОННЕЕ ЗАДАНИЕ ПО АНГЛИЙСКОМУ ([SCHOOL_HW]): если это страница печатного школьного учебника/рабочей тетради (Student's Book / Workbook / Ex. / p.), школьная контрольная, сочинение ИЛИ рукописное упражнение по английскому, которое ЯВНО НЕ СОВПАДАЕТ с темой нашего урока ("${lastLs?.topic || 'Практика'}") и не является ответом на наши пункты ДЗ выше — начни ответ СТРОГО с тега [SCHOOL_HW], И СРАЗУ ПОЛНОСТЬЮ ПРОВЕРЬ И ПОМОГИ УЧЕНИКУ С ЭТИМ ШКОЛЬНЫМ ЗАДАНИЕМ:
   - 🔍 Расшифруй, что написал ученик (или условие школьного упражнения).
   - ✅ Похвали за старание и правильные ответы.
   - 💡 Подробно, по-доброму разбери каждую ошибку (грамматика, правописание, артикли, времена) и просто объясни правило на уровне "${st.grade || 'школы'}".
   - ✏️ Дай правильный вариант / пошаговую помощь по каждому пункту упражнения.
3) НАШЕ РЕПЕТИТОРСКОЕ ДЗ ПО УРОКУ (БЕЗ СПЕЦ-ТЕГА В НАЧАЛЕ): если ученик выполнил задания по теме нашего урока ("${lastLs?.topic || 'Практика'}") или по пунктам нашей карточки/ДЗ — отвечай БЕЗ тегов [NOT_NOTEBOOK] и [SCHOOL_HW] в начале и проведи полноценную проверку:
   1. 🔍 Что написано у ученика (честно прочитай и расшифруй каждую строчку/пункт).
   2. 🎯 Сопоставь каждый пункт с нашим заданным ДЗ.
   3. ✅ Тепло похвали за правильные предложения (с добрыми эмодзи).
   4. 💡 Разбор ошибок (понятным детским языком, без сложных терминов): объясни, почему ошибка, какое правило вспомнить и как написать правильно. Если какой-то пункт пропущен — мягко укажи его.
   5. ⭐ Итог: подтверди, что письменная работа проверена и зачтена!
   Пиши живо, тепло (на "ты"), без символов ** и ###!
   В самом конце ответа для ВАРИАНТА 3 (нашего ДЗ) обязательно добавь на отдельных строках 2 служебные строки:
   [SUMMARY_ERRORS]: <кратко 1 строкой до 90 симв. ТОЛЬКО реальная ошибка ученика в работе, или NONE если ошибок нет>
   [FIXED_TRAPS]: <кратко какие правила/конструкции ученик написал ПРАВИЛЬНО без ошибок, или NONE>`;

    if (submission.kind === 'image') {
      const visionImages = [submission.base64ImageUrl];
      if (lessonCards && lessonCards.length > 0) {
        visionImages.push(...lessonCards.slice(0, 2));
      }
      ocrAnalysis = (await askAI(buildAutonomousCheckPrompt(visionImages.length > 1, visionImages.length - 1), '', visionImages, true, true, null, true)) || '';
      if (isBadAiReply(ocrAnalysis) && visionImages.length > 1) {
        ocrAnalysis = (await askAI(buildAutonomousCheckPrompt(false, 0), '', [submission.base64ImageUrl], true, true, null, true)) || '';
      }
      if (isBadAiReply(ocrAnalysis)) {
        await new Promise(r => setTimeout(r, 2000));
        ocrAnalysis = (await askAI(buildAutonomousCheckPrompt(false, 0), '', [submission.base64ImageUrl], true, true, null, true)) || '';
      }
    } else {
      ocrAnalysis = (await askAI(buildAutonomousCheckPrompt(false, 0), '', null, true, true, null, true)) || '';
      if (isBadAiReply(ocrAnalysis)) {
        await new Promise(r => setTimeout(r, 1500));
        ocrAnalysis = (await askAI(buildAutonomousCheckPrompt(false, 0), '', null, true, true, null, true)) || '';
      }
    }

    if (isBadAiReply(ocrAnalysis)) {
      visionFailed = true;
      ocrAnalysis = '';
    }
  } catch (visionErr) {
    visionFailed = true;
    console.error('Autonomous HW Vision/Doc check error:', visionErr.message);
  }

  if (!visionFailed) {
    ocrAnalysis = ocrAnalysis.trim().replace(/^```(?:text|markdown)?\s*/i, '').replace(/```$/i, '').trim();
  }

  // 1) НЕ ТЕТРАДЬ / СЛУЧАЙНАЯ КАРТИНКА -> вежливо просим прислать задание, 0% зачёта
  if (!visionFailed && /^\[NOT_NOTEBOOK\]/i.test(ocrAnalysis)) {
    const rejectText = ocrAnalysis.replace(/^\[NOT_NOTEBOOK\]\s*/i, '').trim()
      || `Похоже, это не письменное задание по английскому 😊 Пришли, пожалуйста, фото написанного от руки ДЗ в тетради (или фото школьного упражнения, если нужна помощь), и я сразу всё проверю!`;
    await bot.sendMessage(chatId, `📸 ${rejectText}`, {
      reply_markup: buildStudentKeyboard(st, lastLs, chatId)
    }).catch(() => {});
    await sendStudentMediaCopyToAdminBot(mediaKind, fileId, {
      caption: `📸 [${labelWord} — НЕ задание по английскому, ДЗ НЕ зачтено]\n👤 Ученик: ${actor.displayLabel}${caption ? '\n💬 Подпись: ' + caption : ''}\n🤖 Ответ бота: ${rejectText.slice(0, 350)}`
    });
    return;
  }

  // 2) ШКОЛЬНОЕ / ДРУГОЕ ДЗ -> бот сам проверяет, объясняет и помогает, НО НИКОГДА не засчитывает за наше репетиторское ДЗ!
  if (!visionFailed && (/^\[SCHOOL_HW\]/i.test(ocrAnalysis) || !hasTutorHomework)) {
    const schoolFeedback = ocrAnalysis.replace(/^\[SCHOOL_HW\]\s*/i, '').trim();
    const studentSchoolMsg =
      `🎒 *Проверка школьного ДЗ для ${actor.name}!* ✨\n\n` +
      `${schoolFeedback}\n\n` +
      `📌 _Я увидел, что это твоё школьное задание, поэтому полностью проверил и помог разобрать его отдельно! А наше репетиторское ДЗ по уроку «${lastLs?.topic || 'Английский'}» пришли потом отдельным фото тетрадки — я проверю и зачту его в твой прогресс!_ 💪`;
    await sendCleanMessage(chatId, studentSchoolMsg, {
      reply_markup: buildStudentKeyboard(st, lastLs, chatId)
    });
    await sendStudentMediaCopyToAdminBot(mediaKind, fileId, {
      caption: `🎒 [ШКОЛЬНОЕ ДЗ — проверено ботом автоматически, наше ДЗ НЕ зачтено]\n👤 Ученик: ${actor.displayLabel}${caption ? '\n💬 Подпись: ' + caption : ''}`
    });
    await sendCleanMessage(ADMIN_CHAT_ID,
      `🎒 [Авторазбор ШКОЛЬНОГО ДЗ для ${actor.displayLabel}]:\n\n${schoolFeedback}`,
      { reply_markup: { inline_keyboard: [[{ text: '🎤 Ответить ученику (по желанию)', callback_data: `teacher_reply_st:${st.id}` }]] } }
    ).catch(() => {});
    return;
  }

  // Аварийный случай: если одновременно недоступны ВСЕ Vision-провайдеры (и OpenRouter, и Groq) — НЕ засчитываем вслепую ({ accepted: false }), просим ученика повторить отправку через 30 сек
  if (visionFailed) {
    if (lastLs && fileId) {
      await persistPhotoHwData(
        lastLs,
        actor,
        fileId,
        '⚠️ Ожидает повторной ИИ-проверки (все Vision-модели были кратковременно перегружены)',
        { accepted: false }
      );
    }
    await sendCleanMessage(
      chatId,
      `📸 ${labelWord} получил, ${actor.name}! Сейчас сервис распознавания почерка секунду перегружен, поэтому я ничего не засчитал вслепую. Отправь это же фото ещё раз через 20–30 секунд — я сразу прочитаю каждую строчку, дам разбор ошибок и зачту ДЗ! 🔄✨`,
      { reply_markup: buildStudentKeyboard(st, lastLs, chatId) }
    );
    await sendStudentMediaCopyToAdminBot(mediaKind, fileId, {
      caption: `⚠️ [Кратковременная перегрузка всех Vision-моделей — ДЗ вслепую НЕ зачтено, ученику предложено переслать через 20–30 сек]\n👤 Ученик: ${actor.displayLabel}`
    });
    return;
  }

  // 3) НАШЕ РЕПЕТИТОРСКОЕ ДЗ — проверено ботом, даём подробную ОС, обновляем ошибки/ловушки в досье и транзакционно засчитываем +55%!
  const previousPhotoState = {
    photoSubmitted: !!rawProg.photoSubmitted,
    photoFileId: rawProg.photoFileId || null,
    written: !!rawProg.completedSteps.written
  };
  rawProg.photoSubmitted = true;
  rawProg.photoFileId = fileId;
  rawProg.completedSteps.written = true;

  let updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
  let photoPersisted = false;
  let progressPersisted = false;
  if (lastLs) {
    photoPersisted = await persistPhotoHwData(lastLs, actor, fileId, ocrAnalysis, { accepted: true });
    if (photoPersisted) {
      updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
      progressPersisted = await persistHwProgressPercent(lastLs, updatedProg.pct, actor, st, { autoComplete: false });
    }
  }
  if (!photoPersisted) {
    rawProg.photoSubmitted = previousPhotoState.photoSubmitted;
    rawProg.photoFileId = previousPhotoState.photoFileId;
    rawProg.completedSteps.written = previousPhotoState.written;
    updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
    await sendStudentMediaCopyToAdminBot(mediaKind, fileId, {
      caption: `⚠️ [Сбой записи фото ДЗ в Supabase — прогресс откачен]\n👤 Ученик: ${actor.displayLabel}`
    });
    await sendCleanMessage(chatId, `📸 ${labelWord} проверил, ${actor.name}, но база данных на секунду не ответила. Пришли, пожалуйста, ещё раз через 15 секунд, чтобы я надёжно сохранил твой прогресс!`, { reply_markup: buildStudentKeyboard(st, lastLs, chatId) });
    return;
  }

  updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
  let submitTagSaved = true;
  if (updatedProg.canSubmit && progressPersisted) {
    submitTagSaved = await markHwTagForActor(lastLs, 'СДАНО', actor);
  }
  const officiallySubmitted = !!(updatedProg.canSubmit && progressPersisted && submitTagSaved);
  let newStreak = getActorStreakAndShieldsBot(st, null, actor).streak;
  if (officiallySubmitted) {
    try {
      newStreak = await incrementStudentStreakBot(st, actor, lastLs);
    } catch (streakError) {
      console.error('Autonomous HW streak update error:', streakError.message);
    }
  }
  let photoPersistenceWarning = progressPersisted
    ? ''
    : '\n\n⚠️ Работа проверена и сохранена, но процент прогресса временно не обновился.';
  const summaryErrMatch = (ocrAnalysis || '').match(/\[SUMMARY_ERRORS\]:\s*([^\n]+)/i);
  const fixedTrapsMatch = (ocrAnalysis || '').match(/\[FIXED_TRAPS\]:\s*([^\n]+)/i);
  const extractedSummaryErr = summaryErrMatch ? summaryErrMatch[1].trim() : '';
  const extractedFixedTraps = fixedTrapsMatch ? fixedTrapsMatch[1].trim() : '';
  const cleanedOcrForDisplay = (ocrAnalysis || '')
    .replace(/\n*\[SUMMARY_ERRORS\]:[^\n]*/gi, '')
    .replace(/\n*\[FIXED_TRAPS\]:[^\n]*/gi, '')
    .trim();

  const fallbackOcrText = `✅ Письменное ДЗ по теме «${lastLs?.topic || 'урок'}» проверено и зачтено! Отличная работа! 🌟`;
  const finalOcrText = cleanedOcrForDisplay || fallbackOcrText;
  rawProg.photoFeedback = finalOcrText;
  if (lastLs && cleanedOcrForDisplay) {
    const feedbackPersisted = await persistPhotoHwData(lastLs, actor, fileId, finalOcrText, { accepted: true });
    if (!feedbackPersisted) photoPersistenceWarning += '\n\n⚠️ Подробный разбор не удалось повторно записать в карточку урока.';
    const hasNoErrors = /^none$/i.test(extractedSummaryErr) || /ошибок нет|без ошибок|вс[её]\s+верно|вс[её]\s+правильно/i.test(cleanedOcrForDisplay);
    if (extractedFixedTraps && !/^none$/i.test(extractedFixedTraps)) {
      await graduateOldStudentErrorBot(st, extractedFixedTraps).catch(() => {});
    } else if (hasNoErrors) {
      await graduateOldStudentErrorBot(st, lastLs?.topic || '').catch(() => {});
    }
    if (!hasNoErrors) {
      const concisePhotoErr = (extractedSummaryErr && !/^none$/i.test(extractedSummaryErr))
        ? `Фото ДЗ: ${extractedSummaryErr.slice(0, 120)}`
        : '';
      if (concisePhotoErr) {
        try {
          const errorSaved = await saveHwWarmupErrorsToDossier(st, concisePhotoErr, actor.name, concisePhotoErr);
          if (!errorSaved) photoPersistenceWarning += '\n\n⚠️ Ошибку из письменного ДЗ не удалось записать в досье.';
        } catch (memoryError) {
          console.error('Photo error memory save failed:', memoryError.message);
          photoPersistenceWarning += '\n\n⚠️ Ошибку из письменного ДЗ не удалось записать в досье.';
        }
      }
    }
  }

  const submissionStatusText = officiallySubmitted ? 'ДЗ официально закрыто ✅' : 'Письменная часть (+55%) зачтена, ждём 1 мини-разминку до 75%';
  const unlockFooter = officiallySubmitted
    ? `👇 *Порог 75% + письменная работа достигнут! ДЗ официально зачтено (🔥 серия: ${newStreak} ДЗ подряд)!*`
    : `👇 *Письменная работа дала +55% (сейчас ${updatedProg.pct}% из 75%)!* Чтобы официально закрыть ДЗ и получить +1 к огоньку 🔥, пройди хотя бы 1 быструю разминку кнопкой ниже (*«🔤 5 слов»*, *«📖 Правило»* или *«📝 Тестик»* — всего 2 минуты, +20%)!`;
  const studentOcrMsg = `📸 *Письменное ДЗ проверено и зачтено, ${actor.name}!* 🌟\n📊 *Готовность ДЗ: ${updatedProg.pct}%* | 🔥 *Серия ДЗ: ${newStreak}*\n\n🤖 *Разбор твоего письменного ДЗ:*\n${finalOcrText}\n\n${unlockFooter}${photoPersistenceWarning}`;
  await bot.sendMessage(chatId, studentOcrMsg, {
    parse_mode: 'Markdown',
    reply_markup: buildStudentKeyboard(st, lastLs, chatId)
  }).catch(() => bot.sendMessage(chatId, studentOcrMsg, { reply_markup: buildStudentKeyboard(st, lastLs, chatId) }));

  // Информационная копия Игорю (БЕЗ необходимости нажимать ручные кнопки зачтения!)
  await sendStudentMediaCopyToAdminBot(mediaKind, fileId, {
    caption: `📸 *[АВТОПРОВЕРКА ДЗ БОТОМ — ЗАЧТЕНО ✅]*\n👤 *Ученик:* ${actor.displayLabel}\n${caption ? '💬 Подпись: ' + caption + '\n' : ''}📊 *Готовность ДЗ:* ${updatedProg.pct}% (${submissionStatusText})\n📌 *Заданное ДЗ:* ${(cleanHw || 'Письменное задание по теме урока').slice(0, 350)}`,
    parse_mode: 'Markdown'
  });

  const teacherOcrCopy = `📨 *Автономная ОС бота по письменному ДЗ (${actor.displayLabel}):*\n📊 *Готовность ДЗ:* ${updatedProg.pct}% (${submissionStatusText})\n${updatedProg.groupBreakdownText ? `👥 *В группе:*\n${updatedProg.groupBreakdownText}\n` : ''}✅ *Сделано:* ${updatedProg.doneList.join(', ')}\n⏳ *Осталось:* ${updatedProg.todoList.join(', ') || 'Ничего'}\n\n🤖 *Текст ОС, отправленный ученику:*\n${finalOcrText}${photoPersistenceWarning}`;
  const infoKb = [[{ text: '🎤 Ответить ученику (по желанию)', callback_data: `teacher_reply_st:${st.id}` }]];
  await bot.sendMessage(ADMIN_CHAT_ID, teacherOcrCopy, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: infoKb }
  }).catch(() => bot.sendMessage(ADMIN_CHAT_ID, teacherOcrCopy, { reply_markup: { inline_keyboard: infoKb } }));
}

// Student document handler (uncompressed images, DOCX, PPTX, TXT, PDF — 100% autonomous verification)
bot.on('document', async (msg) => {
  const chatId = msg.chat.id;
  if (String(chatId) === ADMIN_CHAT_ID) return;

  const found = await findStudentByTgChatId(chatId);
  if (!found) return;
  const st = found.student;
  const docActor = resolveStudentActor(st, chatId, msg.from);
  const lastLs = await getLatestLessonWithMaterials(st.id);

  const docMime = (msg.document?.mime_type || '').toLowerCase();
  const docName = (msg.document?.file_name || '').toLowerCase();
  const fileSize = Number(msg.document?.file_size) || 0;

  const isSupportedImageDoc = (docMime.startsWith('image/') && !docMime.includes('heic') && !docMime.includes('heif'))
    || /\.(jpe?g|png|webp|gif)$/.test(docName);
  const isExtractableTextDoc = docMime === 'application/pdf'
    || docMime.startsWith('text/')
    || docMime.includes('wordprocessingml')
    || docMime.includes('presentationml')
    || /\.(pdf|docx|pptx|txt|md|csv|html?)$/.test(docName);

  try {
    if ((isSupportedImageDoc || isExtractableTextDoc) && fileSize <= 15 * 1024 * 1024) {
      bot.sendChatAction(chatId, 'typing').catch(() => {});
      const fileLink = await bot.getFileLink(msg.document.file_id);
      const fileRes = await fetch(fileLink);
      if (fileRes.ok) {
        const fileBuf = Buffer.from(await fileRes.arrayBuffer());

        // 1) Несжатое фото тетрадки или учебника файлом -> проверяем полноценным Vision ИИ!
        if (isSupportedImageDoc) {
          const normalizedMime = docMime.startsWith('image/')
            ? docMime
            : (docName.endsWith('.png') ? 'image/png' : (docName.endsWith('.webp') ? 'image/webp' : 'image/jpeg'));
          const base64ImageUrl = `data:${normalizedMime};base64,${fileBuf.toString('base64')}`;
          await processAutonomousStudentHomeworkSubmission(msg, st, docActor, {
            kind: 'image',
            base64ImageUrl,
            fileId: msg.document.file_id,
            mediaKind: 'document',
            fileName: msg.document.file_name || 'photo.jpg',
            caption: msg.caption || ''
          });
          return;
        }

        // 2) Текстовый документ / DOCX / PPTX / текстовый PDF -> извлекаем текст и автономно проверяем ИИ!
        const extractedText = await extractTextFromStudentDocumentBuffer(fileBuf, docMime, docName);
        if (extractedText && extractedText.length >= 12) {
          await processAutonomousStudentHomeworkSubmission(msg, st, docActor, {
            kind: 'text_doc',
            extractedText,
            fileId: msg.document.file_id,
            mediaKind: 'document',
            fileName: msg.document.file_name || 'document',
            caption: msg.caption || ''
          });
          return;
        }
      }
    }
  } catch (docErr) {
    console.error('Autonomous student document check error:', docErr.message);
  }

  // 3) Скан PDF без текстового слоя / HEIC / бинарный архив: НЕ засчитываем «кота в мешке» ({ accepted: false })
  // и НЕ дёргаем Игоря ручной проверкой — сразу просим ученика скинуть обычное фото/скриншот страницы!
  if (lastLs && msg.document?.file_id) {
    await persistPhotoHwData(
      lastLs,
      docActor,
      msg.document.file_id,
      `⚠️ Файл «${msg.document.file_name || 'документ'}» без читаемого текста/изображения — ученику предложено прислать фото/скриншот`,
      { accepted: false }
    );
  }
  const currentProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
  const studentUnreadableDocReply =
    `📄 Спасибо, *${docActor.shortName}*! Я открыл файл «${msg.document?.file_name || 'документ'}», но внутри скан без текстового слоя (или формат телефона HEIC), поэтому до проверки прогресс не меняю.\n\n` +
    `📸 *Пришли, пожалуйста, просто обычное фото или скриншот страницы прямо сюда в чат* — я за 5 секунд прочитаю каждую строчку, разберу ошибки и сразу зачту ДЗ (или помогу со школьным заданием)! ✨`;
  await bot.sendMessage(chatId, studentUnreadableDocReply, {
    parse_mode: 'Markdown',
    reply_markup: buildStudentKeyboard(st, lastLs, chatId)
  }).catch(() => {});

  await sendStudentMediaCopyToAdminBot('document', msg.document?.file_id, {
    caption: `📄 [Файл без текстового слоя / HEIC от ${docActor.displayLabel} — прогресс НЕ изменён (${currentProg.pct}%), бот попросил ученика прислать обычное фото/скриншот для автопроверки]`
  });
});

bot.on('photo', async (msg) => {
  var chatId = msg.chat.id;
  if (String(chatId) !== ADMIN_CHAT_ID) {
    const parentFound = await findParentByTgChatId(chatId);
    if (parentFound) {
      const pSt = parentFound.student;
      const pDoss = parseStudentDossierBot(pSt);
      let parentInput = msg.text || '';
      if (!parentInput && (msg.voice || msg.video_note)) {
        try {
          const fId = msg.voice ? msg.voice.file_id : msg.video_note.file_id;
          const fExt = msg.voice ? 'ogg' : 'mp4';
          const fLink = await bot.getFileLink(fId);
          const fRes = await fetch(fLink);
          if (fRes.ok) {
            const fBuf = await fRes.arrayBuffer();
            parentInput = (await transcribeAudio(fBuf, `parent_${pSt.id}.${fExt}`)) || '';
          }
        } catch (_) {}
      }

      const isPaymentQuery = /(?:сколько\s+(?:я\s+|мы\s+|нам\s+)?долж|к\s+оплат|неоплачен|не\s+оплачен|оплат[аыуеи]|долг|сколько\s+(?:за|по)\s+урок|стоимость|баланс|расч[её]т|перевест[иь]|на\s+карт|сумм[ауе]|рубл|\bруб\b|\bbyn\b|вышло\s+за|за\s+какие\s+(?:числ|дат|дн))/i.test(parentInput || '');
      const parentKb = {
        inline_keyboard: buildParentKeyboard(pSt.id)
      };

      if (isPaymentQuery) {
        const payInfo = await buildParentPaymentStatusMessage(pSt);
        await sendCleanMessage(chatId, payInfo.text, { reply_markup: parentKb });
        await bot.sendMessage(ADMIN_CHAT_ID, `💳 *Запрос по оплате от родителя ученика ${pSt.name}:*\n💬 «${parentInput}»\n\n🤖 *Бот выдал точный расчёт:*\nНеоплаченных уроков: *${payInfo.unpaidCount}* | Итого: *${payInfo.totalAmount} BYN*`, { parse_mode: 'Markdown' }).catch(() => {});
        await bot.forwardMessage(ADMIN_CHAT_ID, chatId, msg.message_id).catch(() => {});
        return;
      }

      const pGreeting = getParentGreetingBot(pSt, pDoss, chatId);
      let smartParentReply = '';
      if (parentInput && parentInput.trim()) {
        try {
          bot.sendChatAction(chatId, 'typing');
          const { data: recentConducted } = await db.from('lessons').select('*').eq('student_id', pSt.id).eq('status', 'Проведен').order('date', { ascending: false }).limit(8);
          const lastLsP = (recentConducted || []).find(l => cleanHomeworkTextBot(l.homework || '').length > 5) || (recentConducted || [])[0] || await getLatestLessonWithMaterials(pSt.id);
          const { data: nextLsP } = await db.from('lessons').select('date, topic').eq('student_id', pSt.id).eq('status', 'Запланирован').order('date', { ascending: true }).limit(1).maybeSingle();
          const hwSumP = getHwCompletionSummary(pSt, lastLsP);
          const payInfoP = await buildParentPaymentStatusMessage(pSt);
          const nextDateP = nextLsP ? new Date(nextLsP.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : 'по расписанию (уточнит Игорь)';
          const freshHwClean = cleanHomeworkTextBot(lastLsP?.homework || '').slice(0, 700);
          const reportsHistory = (recentConducted || []).map(l => {
            const ds = new Date(l.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'long' });
            const hs = getHwCompletionSummary(pSt, l);
            const debM = (l.homework || '').match(/\[ДЕБРИФИНГ\]:([\s\S]*?)\[\/ДЕБРИФИНГ\]/);
            const repM = (l.homework || '').match(/\[ОТЧЕТ_РОДИТЕЛЮ\]:([\s\S]*?)\[\/ОТЧЕТ_РОДИТЕЛЮ\]/);
            const note = (debM?.[1] || (!/Шаг\s*1\./i.test(repM?.[1] || '') ? repM?.[1] : '') || '').replace(/\s+/g, ' ').trim().slice(0, 140);
            return `- ${ds}: "${(l.topic || 'Практика').replace(/_+/g, ' ')}" | ДЗ: ${hs.canSubmit ? 'сдано 100%' : hs.pct + '%'}${note ? ' | Итог: ' + note : ''}`;
          }).join('\n');

          const pPrompt = `Ты — умный, вежливый и внимательный ассистент преподавателя английского языка Игоря.
Тебе написал РОДИТЕЛЬ ученика: ${pSt.name} (${pSt.grade || ''}).
ОБРАЩЕНИЕ К РОДИТЕЛЮ: "${pGreeting}" (НИКОГДА не обращайся к родителю именем ребёнка!).
КОНТЕКСТ ПО УЧЕНИКУ:
- Постоянное расписание: ${pDoss.schedule || 'по договорённости'}
- Ближайший запланированный урок: ${nextDateP}
- Последняя тема проведённого урока: "${(lastLsP?.topic || 'Практика английского').replace(/_+/g, ' ')}"
- Текст свежего ДЗ: "${freshHwClean || 'не задавалось'}"
- Прогресс ребёнка по свежему ДЗ: ${hwSumP.pct}% (${hwSumP.canSubmit ? 'сдано/готово ✅' : 'в процессе 🔒'}). Сделано: ${hwSumP.doneText}. Осталось: ${hwSumP.leftText}. ${hwSumP.groupBreakdownText || ''}
- История последних проведённых уроков и отчётов:
${reportsHistory || 'пока нет проведённых уроков'}
- Оплата: неоплаченных проведённых уроков ${payInfoP.unpaidCount}, сумма к оплате ${payInfoP.totalAmount} BYN (стоимость 1 урока: ${Number(pSt.price) || 0} BYN)
- Серия активности (Streak): ${pDoss.streak || 0} дн. | Щиты заморозки: ${pDoss.shields ?? 1}/3
- Типичные ошибки / над чем работаем: ${pDoss.errors || 'грамматика и разговорная практика'}

СООБЩЕНИЕ РОДИТЕЛЯ: "${parentInput}"

ТВОЯ ЗАДАЧА:
Ответь родителю тепло, на "Вы", по делу и с заботой (до 900 символов, без звёздочек **; начинай строго с «${pGreeting}»; говори о ребёнке в 3-м лице; КОНФИДЕНЦИАЛЬНОСТЬ: ты знаешь информацию ТОЛЬКО об этом одном ученике и НИКОГДА не обсуждаешь других учеников):
- Если спрашивают про все отчёты, прошлые уроки, свежее ДЗ, прогресс ребёнка, расписание, успехи, ошибки или как помочь дома — дай точный, развёрнутый ответ на основе реальных данных выше!
- Если вопрос требует личного решения преподавателя (перенос урока, индивидуальная просьба) — ответь вежливо, что уже передал информацию Игорю и он скоро ответит лично.
- В конце напомни, что полные отчёты, свежее ДЗ и баланс всегда доступны по кнопкам ниже.`;
          const pRes = await executeFunctionCall('generate_lesson_plan', { prompt: pPrompt });
          if (pRes?.generated_plan) smartParentReply = pRes.generated_plan;
        } catch (_) {}
      }

      const finalParentMsg = smartParentReply || `${pGreeting} Я передал ваше сообщение преподавателю Игорю (по ученику ${pSt.name}).`;
      await sendCleanMessage(chatId, finalParentMsg, { reply_markup: parentKb });
      await bot.sendMessage(ADMIN_CHAT_ID, `👨‍👩‍👧 *Сообщение от родителя ученика ${pSt.name}:*\n💬 «${parentInput || '[Медиа/Голосовое]'}»\n\n🤖 *Как бот ответил родителю:*\n${finalParentMsg}`, { parse_mode: 'Markdown' }).catch(() => {});
      await bot.forwardMessage(ADMIN_CHAT_ID, chatId, msg.message_id).catch(() => {});
      return;
    }
    const found = await findStudentByTgChatId(chatId);
    if (!found) {
      const autoParent = await tryAutoBindParentByUsername(chatId, msg.from);
      if (autoParent) return;
      return bot.sendMessage(chatId, '🔒 Доступ только по ссылке-приглашению преподавателя.');
    }
    // Фото от ученика обрабатывается комплексно (с ИИ-проверкой рукописи, 75% прогрессом и копией учителю) в едином обработчике bot.on('message') ниже
    return;
  }
  var chatId = msg.chat.id;
  const user = await getUser();
  
  // --- ПЕРЕХВАТ DEEP WORK ---
  if (globalDeepWorkUntil && Date.now() < globalDeepWorkUntil) {
    await db.from('inbox').insert({ user_id: user.id, content: 'Фотография от ' + new Date().toLocaleTimeString() });
    return bot.sendMessage(chatId, '🤫 Фото сохранено (помечено в Инбоксе). Возвращайся к работе!');
  }
  // --------------------------

  try {
    const sentMsg = await bot.sendMessage(msg.chat.id, '👀 Изучаю чек...');
    
    // Получаем фото в среднем разрешении, чтобы избежать 504 тайм-аутов на OpenRouter из-за огромного размера base64
    const photoIndex = msg.photo.length > 1 ? msg.photo.length - 2 : 0;
    const fileId = msg.photo[photoIndex].file_id;
    const fileLink = await bot.getFileLink(fileId);
    
    // Скачиваем фото и конвертируем в base64
    const response = await fetch(fileLink);
    const buffer = await response.arrayBuffer();
    const base64 = Buffer.from(buffer).toString('base64');
    const imageUrl = `data:image/jpeg;base64,${base64}`;
    
    let userCaption = msg.caption ? `Комментарий пользователя: ${msg.caption}\n` : '';
    
    // Используем gpt-4o напрямую для анализа картинки и вызова функций за один шаг
    const actionPrompt = `ВНИМАНИЕ! КРИТИЧЕСКОЕ ЗАДАНИЕ ПО ОБРАБОТКЕ ФОТО:
Пользователь прислал фотографию. Проанализируй её и выбери ОДНО из действий:

1. Если на фото кассовый чек, счет из ресторана или квитанция об оплате:
   ТЫ СТРОГО ОБЯЗАН ВЫЗВАТЬ ФУНКЦИЮ create_transaction! ЗАПРЕЩЕНО отвечать просто текстом!
   - amount: возьми итоговую сумму из чека (Итого к оплате)
   - category: логичная категория (Продукты, Ресторан, Транспорт, Аптека и т.д.)
   - comment: перечисли ВСЕ купленные товары из чека строго как они написаны на самой БУМАЖКЕ чека, включая их количество и стоимость каждого. ТЫ МОЖЕШЬ использовать физические товары на фоне как ПОДСКАЗКУ, чтобы правильно расшифровать размытый текст на чеке (например, если на фоне лежит упаковка 'Soletto' или сигареты 'Собрание', то ищи похожие по смыслу слова в чеке, чтобы не писать бред вроде 'сырная сарделька' вместо сигарет). НО ВНИМАНИЕ: цены и итоговый список бери ТОЛЬКО с бумаги!

2. Если на фото изображено что-то, подтверждающее полезную привычку пользователя (например: беговые кроссовки на улице, еда для здорового питания, коврик для фитнеса, раскрытая книга, гантели, витамины):
   СНАЧАЛА вызови инструмент get_habits, чтобы узнать список привычек. ЗАТЕМ вызови инструмент log_habit для нужной привычки (чтобы поставить галочку "Выполнено" на сегодня). ОЧЕНЬ ВАЖНО: Если видишь кроссовки или улицу - это бег!

3. Если на фото тетрадь ученика, упражнение по английскому языку, тест или домашнее задание:
   Выступи как топовый преподаватель английского! Проверь каждое предложение/ответ на фото, найди и объясни ошибки, поставь оценку и напиши готовый тёплый отзыв для пересылки ученику.
4. Во всех остальных случаях (мемы, коты, рандомные фото без явной связи с финансами, английским или привычками):
   Ничего не вызывай, просто коротко и дружелюбно прокомментируй фото текстом.

ПОСЛЕ успешного вызова функции, обязательно напиши пользователю красивый ответ, в котором ОБЯЗАТЕЛЬНО перечисли все купленные товары из чека списком с ценами каждого товара, чтобы он видел их в чате!`;

    // Вызываем askAI с картинкой напрямую
    const userPrompt = userCaption ? `Комментарий пользователя к фото: ${userCaption}` : 'Распознай фото по инструкции.';
    const aiResponse = await askAI(actionPrompt + '\\n\\n' + userPrompt, '', imageUrl, false, true, ['create_transaction', 'get_habits', 'log_habit'], true);

    
    // Сохраняем в историю
    await saveMessage('user', userCaption + ' [Фотография чека]');
    await saveMessage('assistant', aiResponse);
    
    try {
      await bot.editMessageText(aiResponse, {
        chat_id: msg.chat.id,
        message_id: sentMsg.message_id,
        parse_mode: 'Markdown'
      });
    } catch (err) {
      console.warn('Telegram Markdown parsing failed, falling back to plain text:', err.message);
      await bot.editMessageText(aiResponse, {
        chat_id: msg.chat.id,
        message_id: sentMsg.message_id
      }).catch(e => console.error('Failed to send fallback message:', e));
    }
  } catch (e) {
    console.error('Photo error:', e);
    bot.sendMessage(msg.chat.id, '❌ Произошла ошибка при распознавании фото: ' + e.message);
  }
});

// /habits — интерактивный список привычек с кнопками
bot.onText(/\/habits/, async (msg) => {
  var chatId = msg.chat.id;
  try {
    const habits = await getHabits();
    if (habits.length === 0) {
      return bot.sendMessage(chatId, '🌱 У тебя пока нет активных привычек. Добавь их в веб-интерфейсе!');
    }

    const todayLogs = await getHabitLogsToday();
    const doneHabitIds = new Set(todayLogs.filter(l => l.status === 'done').map(l => l.habit_id));

    let text = '🔥 *Твои привычки на сегодня:*\n\n';
    const keyboard = typeof prepButtons !== 'undefined' ? [...prepButtons] : [];

    habits.forEach(h => {
      const isDone = doneHabitIds.has(h.id);
      const statusEmoji = isDone ? '✅' : '⬜';
      text += `${statusEmoji} ${h.name}\n`;
      keyboard.push([{
        text: `${statusEmoji} ${h.name}`,
        callback_data: `habit:${h.id}:${isDone ? 'undone' : 'done'}`
      }]);
    });

    await bot.sendMessage(chatId, text, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: keyboard
      }
    }).catch(() => {
      bot.sendMessage(chatId, text, {
        reply_markup: {
          inline_keyboard: keyboard
        }
      });
    });
  } catch (e) {
    bot.sendMessage(chatId, '❌ Ошибка при получении привычек: ' + e.message);
  }
});

// Обработка кликов по кнопкам (коллбеки)
bot.on('callback_query', async (query) => {
  const data = query.data;
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;

  const isStudentOnlyCb = data && (
    data.startsWith('student_') ||
    data.startsWith('flip_card:') ||
    data.startsWith('card_known:') ||
    data.startsWith('refresh_cards:') ||
    data.startsWith('quiz_ans:')
  );
  if (isStudentOnlyCb && String(chatId) !== ADMIN_CHAT_ID) {
    const pFoundGuard = await findParentByTgChatId(chatId).catch(() => null);
    if (pFoundGuard) {
      await bot.answerCallbackQuery(query.id, { text: 'Вы находитесь в режиме Родителя 👨‍👩‍👧' }).catch(() => {});
      const pGreeting = getParentGreetingBot(pFoundGuard.student, pFoundGuard.dossier, chatId);
      return bot.sendMessage(chatId, `${pGreeting} Вы подключены в режиме *Родителя* ученика *${pFoundGuard.student.name}*. Используйте кнопки дневника для родителей:`, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: buildParentKeyboard(pFoundGuard.student.id) }
      }).catch(() => {});
    }
  }

  if (data && data.startsWith('teacher_preview_parent:')) {
    const studentId = data.split(':')[1];
    if (String(chatId) !== ADMIN_CHAT_ID) return;
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      const doss = parseStudentDossierBot(st);
      const pGreeting = getParentGreetingBot(st, doss);
      await bot.answerCallbackQuery(query.id, { text: `👀 Показываю режим родителя (${st.name})` });
      return sendCleanMessage(chatId, `👀 *[Предпросмотр глазами родителя — ${st.name}]:*\n\n${pGreeting} Это электронный дневник успеваемости ученика *${st.name}* по английскому языку (преподаватель — Игорь) 🇬🇧.\n\nВы можете задать мне *любой вопрос* текстом или голосом (про отчёты, свежее ДЗ, прогресс ребёнка, ошибки или оплату) либо выбрать действие ниже:`, {
        reply_markup: { inline_keyboard: buildParentKeyboard(st.id) }
      });
    } catch (e) {
      return bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  }
  if (data && data.startsWith('teacher_preview_student:')) {
    const studentId = data.split(':')[1];
    if (String(chatId) !== ADMIN_CHAT_ID) return;
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      const lastLs = await getLatestLessonWithMaterials(st.id);
      await bot.answerCallbackQuery(query.id, { text: `👀 Показываю режим ученика (${st.name})` });
      if (!lastLs || !lastLs.homework) {
        return bot.sendMessage(chatId, `👀 *[Предпросмотр глазами ученика — ${st.name}]:*\nАктивного ДЗ сейчас нет.`, { parse_mode: 'Markdown' });
      }
      const { cleanHw: noCardsHw } = extractAttachedCards(lastLs.homework || '');
      const cleanHw = cleanHomeworkTextBot(noCardsHw);
      return sendCleanMessage(chatId, `👀 *[Предпросмотр глазами ученика — ${st.name}]:*\n📚 Тема: *${lastLs.topic || 'Английский'}*\n\n${cleanHw || '(Текст ДЗ пуст)'}`, {
        reply_markup: buildStudentKeyboard(st, lastLs)
      });
    } catch (e) {
      return bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  }
  if (data === 'ai_plan_advice') {
    if (String(chatId) !== ADMIN_CHAT_ID) return;
    try {
      await bot.answerCallbackQuery(query.id, { text: '🧠 Анализирую встречи, задачи и уроки...' });
      await bot.sendChatAction(chatId, 'typing');
      const advice = await generateSmartPlanAdvice();
      return sendCleanMessage(chatId, advice, {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔄 Обновить совет ИИ', callback_data: 'ai_plan_advice' }],
            [{ text: '📋 Пульс задач и встреч', callback_data: 'tasks_pulse_refresh' }]
          ]
        }
      });
    } catch (e) {
      return bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  }

  if (data && data.startsWith('habit:')) {
    const [_, habitId, action] = data.split(':');
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });

    try {
      if (action === 'done') {
        await logHabit(habitId, today, 'done');
      } else {
        await logHabit(habitId, today, 'missed');
      }

      await bot.answerCallbackQuery(query.id, { 
        text: action === 'done' ? 'Привычка выполнена! 💪' : 'Привычка отменена.' 
      });

      // Перерисовываем список привычек
      const habits = await getHabits();
      const todayLogs = await getHabitLogsToday();
      const doneHabitIds = new Set(todayLogs.filter(l => l.status === 'done').map(l => l.habit_id));

      let text = '🔥 *Твои привычки на сегодня:*\n\n';
      const keyboard = typeof prepButtons !== 'undefined' ? [...prepButtons] : [];

      habits.forEach(h => {
        const isDone = doneHabitIds.has(h.id);
        const statusEmoji = isDone ? '✅' : '⬜';
        text += `${statusEmoji} ${h.name}\n`;
        keyboard.push([{
          text: `${statusEmoji} ${h.name}`,
          callback_data: `habit:${h.id}:${isDone ? 'undone' : 'done'}`
        }]);
      });

      await bot.editMessageText(text, {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: keyboard
        }
      }).catch(async () => {
        await bot.editMessageText(text, {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: {
            inline_keyboard: keyboard
          }
        }).catch(e => console.error('Failed to edit habit message:', e));
      });

    } catch (e) {
      console.error('Callback query habit error:', e);
      bot.answerCallbackQuery(query.id, { 
        text: '❌ Ошибка: ' + e.message, 
        show_alert: true 
      });
    }
  } else if (data === 'finance_refresh') {
    try {
      await bot.answerCallbackQuery(query.id, { text: 'Данные обновлены! 🔄' });
      await sendFinanceSummary(chatId, messageId);
    } catch (e) {
      console.error('Callback query finance error:', e);
    }
  } else if (data === 'focus_stop') {
    try {
      globalDeepWorkUntil = null;
      if (deepWorkTimeout) clearTimeout(deepWorkTimeout);
      await bot.answerCallbackQuery(query.id, { text: 'Фокусировка отменена!' });
      await bot.editMessageText('🧠 Режим Deep Work досрочно завершен.', {
        chat_id: chatId,
        message_id: messageId
      }).catch(e => console.error(e));
    } catch (e) {
      console.error('Callback query focus_stop error:', e);
    }
  } else if (data && data.startsWith('focus_start:')) {
    const mins = parseInt(data.split(':')[1], 10);
    try {
      await bot.answerCallbackQuery(query.id, { text: `Запускаем на ${mins} мин! 🚀` });
      await bot.deleteMessage(chatId, messageId).catch(() => {});
      await startDeepWorkMode(chatId, mins);
    } catch (e) {
      console.error('Callback query focus_start error:', e);
    }
  } else if (data === 'lessons_refresh') {
    try {
      await bot.answerCallbackQuery(query.id, { text: 'Список уроков обновлен! 🔄' });
      await sendLessonsSummary(chatId, messageId);
    } catch (e) {
      console.error('Callback query lessons_refresh error:', e);
    }
  } else if (data === 'tasks_pulse_refresh') {
    try {
      await bot.answerCallbackQuery(query.id, { text: 'Сводка задач обновлена! 🔄' });
      await sendTaskPulseReminder('⏰ *Пульс задач: День и Неделя*', chatId, messageId);
    } catch (e) {
      console.error('Callback query tasks_pulse_refresh error:', e);
    }
  } else if (data === 'tasks_close_overdue') {
    try {
      const overdueList = await getOverdueTasks();
      for (const ot of overdueList) {
        await completeTask(ot.id);
      }
      await bot.answerCallbackQuery(query.id, { text: `✅ Закрыто хвостов: ${overdueList.length}!` });
      await sendTaskPulseReminder('⏰ *Пульс задач: День и Неделя*', chatId, messageId);
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('task_done:')) {
    const taskId = data.split(':')[1];
    try {
      if (String(chatId) !== ADMIN_CHAT_ID) return bot.answerCallbackQuery(query.id, { text: '🔒 Только для преподавателя', show_alert: true });
      const t = await completeTask(taskId);
      await bot.answerCallbackQuery(query.id, { text: `✅ Выполнено: ${t?.title || 'Задача'}!` });
      await sendTaskPulseReminder('⏰ *Пульс задач: День и Неделя*', chatId, messageId).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('task_tomorrow:')) {
    const taskId = data.split(':')[1];
    try {
      const tomorrow = getMinskDateString(1);
      const { data: t } = await db.from('tasks').update({ 
        deadline: tomorrow,
        updated_at: new Date().toISOString()
      }).eq('id', taskId).select().single();
      await bot.answerCallbackQuery(query.id, { text: `⏭ Перенесено на завтра (${tomorrow})` });
      await sendTaskPulseReminder('⏰ *Пульс задач: День и Неделя*', chatId, messageId).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('teacher_reply_st:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      pendingTeacherReplyToStudent.set(String(chatId), {
        studentId: st.id,
        studentName: st.name,
        expiresAt: Date.now() + 10 * 60000
      });
      await bot.answerCallbackQuery(query.id, { text: `🎤 Запиши голосовое или текст для ${st.name}` });
      await bot.sendMessage(chatId, `🎤 *Режим ответа ученику: ${st.name}*\n\nЗапиши сюда *голосовое сообщение*, *кружочек*, пришли *скриншот* или напиши *текст* — я мгновенно перешлю его лично ученику *${st.name}* от твоего имени!`, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'teacher_reply_cancel' }]]
        }
      }).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data === 'teacher_reply_cancel') {
    pendingTeacherReplyToStudent.delete(String(chatId));
    await bot.answerCallbackQuery(query.id, { text: 'Отменено' });
    await bot.editMessageText('❌ Отправка комментария ученику отменена.', { chat_id: chatId, message_id: messageId }).catch(() => {});
  } else if (data && data.startsWith('switch_to_parent:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });
      const doss = await bindParentConnectionBot(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: '👨‍👩‍👧 Переключено в режим Родителя!' });
      const pGreeting = getParentGreetingBot(st, doss, chatId);
      const welcomeParent = `${pGreeting}\nРежим успешно переключён: теперь вы подключены как *Родитель* к электронному дневнику успеваемости ученика *${st.name}* по английскому языку (преподаватель — Игорь) 🇬🇧\n\nСюда я буду автоматически присылать:\n• 📝 *Отчёты после каждого проведённого урока* (тема, успехи, домашнее задание)\n• 📊 *Аналитику прогресса и выученных тем*\n\nВы можете в любой момент нажать кнопки ниже или задать любой вопрос прямо в чат:`;
      await bot.sendMessage(chatId, welcomeParent, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: buildParentKeyboard(st.id)
        }
      }).catch(() => bot.sendMessage(chatId, welcomeParent));
      await bot.sendMessage(ADMIN_CHAT_ID, `👨‍👩‍👧 Аккаунт (${doss.parentTgUser || 'ID: ' + chatId}) переключился в режим *Родителя* ученика *${st.name}*!`, { parse_mode: 'Markdown' }).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('parent_req_report:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: '📊 Формирую полный отчёт об успеваемости и ДЗ...' });
      const rep = await buildStudentAnalyticsAndProgressReport(st, { forParent: true });
      await sendCleanMessage(chatId, rep.text, {
        reply_markup: {
          inline_keyboard: buildParentKeyboard(st.id)
        }
      });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('parent_all_reports:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: '📝 Собираю все отчёты по урокам...' });
      const doss = parseStudentDossierBot(st);
      const pGreeting = getParentGreetingBot(st, doss, chatId);
      const { data: condLessons } = await db.from('lessons')
        .select('*')
        .eq('student_id', st.id)
        .eq('status', 'Проведен')
        .order('date', { ascending: false })
        .limit(12);

      if (!condLessons || condLessons.length === 0) {
        return sendCleanMessage(chatId, `${pGreeting}\nПо ученику *${st.name}* пока нет проведённых уроков с отчётами.`, {
          reply_markup: { inline_keyboard: buildParentKeyboard(st.id) }
        });
      }

      const blocks = [`${pGreeting}\n📝 *Все отчёты по проведённым урокам (${st.name}, последние ${condLessons.length}):*\n`];
      for (const ls of condLessons) {
        const dStr = new Date(ls.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'long' });
        const rawHw = ls.homework || '';
        const topicClean = (ls.topic || 'Практика английского').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
        const hwSum = getHwCompletionSummary(st, ls);
        const repMatch = rawHw.match(/\[КАСТОМНЫЙ_ОТЧЕТ\]:([\s\S]*?)\[\/КАСТОМНЫЙ_ОТЧЕТ\]/) || rawHw.match(/\[ОТЧЕТ_РОДИТЕЛЮ\]:([\s\S]*?)\[\/ОТЧЕТ_РОДИТЕЛЮ\]/);
        const debMatch = rawHw.match(/\[ДЕБРИФИНГ\]:([\s\S]*?)\[\/ДЕБРИФИНГ\]/);
        let note = '';
        if (repMatch && repMatch[1].trim() && !/Шаг\s*1\./i.test(repMatch[1])) {
          note = repMatch[1].trim().replace(/\s+/g, ' ').slice(0, 220);
        } else if (debMatch && debMatch[1].trim()) {
          note = debMatch[1].trim().replace(/\s+/g, ' ').slice(0, 220);
        }
        const hasAssigned = lessonHadAssignedHwBot(rawHw);
        let hwLine = 'ℹ️ Без отдельного письменного ДЗ';
        if (hasAssigned) {
          if (hwSum.arinaSummary && hwSum.matveySummary) {
            const aF = formatCompactDoneAndLeftForParentBot(hwSum.arinaSummary);
            const mF = formatCompactDoneAndLeftForParentBot(hwSum.matveySummary);
            hwLine = `${hwSum.pct}% (общий)\n     └ 👧 Арина (${hwSum.arinaSummary.pct}%): сделано — ${aF.doneStr}; не сделано — ${aF.leftStr}\n     └ 👦 Матвей (${hwSum.matveySummary.pct}%): сделано — ${mF.doneStr}; не сделано — ${mF.leftStr}`;
          } else {
            const sF = formatCompactDoneAndLeftForParentBot(hwSum);
            const stIcon = hwSum.canSubmit ? '✅' : (hwSum.pct > 0 ? '⏳' : '❌');
            hwLine = `${stIcon} *${hwSum.pct}%* | Сделано: ${sF.doneStr} | Не сделано: ${sF.leftStr}`;
          }
        }
        blocks.push(`📅 *${dStr}* — *${topicClean}*\n   • Выполнение ДЗ: ${hwLine}${note ? `\n   • Итог урока: _${note}${note.length >= 220 ? '...' : ''}_` : ''}`);
      }

      await sendCleanMessage(chatId, blocks.join('\n\n'), {
        reply_markup: { inline_keyboard: buildParentKeyboard(st.id) }
      });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('parent_view_hw:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      const { data: condList } = await db.from('lessons')
        .select('*')
        .eq('student_id', st.id)
        .eq('status', 'Проведен')
        .order('date', { ascending: false })
        .limit(5);
      const lastLs = (condList || []).find(l => cleanHomeworkTextBot(l.homework || '').length > 5) || (condList || [])[0] || null;
      await bot.answerCallbackQuery(query.id, { text: '📚 Загружаю данные о ДЗ...' });
      if (!lastLs) return bot.sendMessage(chatId, `По ученику *${st.name}* пока нет проведённых уроков с домашним заданием.`, { parse_mode: 'Markdown' });
      const doss = parseStudentDossierBot(st);
      const pGreeting = getParentGreetingBot(st, doss, chatId);
      const { cleanHw: noCardsHw, cards } = extractAttachedCards(lastLs.homework || '');
      const hwSum = getHwCompletionSummary(st, lastLs);
      const cleanHw = cleanHomeworkTextBot(noCardsHw);
      const dStr = new Date(lastLs.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'long' });
      const topicClean = (lastLs.topic || 'Английский язык').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
      
      let msg = `${pGreeting}\n📚 *Свежее домашнее задание (${st.name} — на 10–15 минут):*\n📅 Урок от: ${dStr}\n📖 *Тема:* ${topicClean}\n📌 *Задание для ребёнка:*\n${cleanHw || 'Выполнить упражнение на карточке в тетради и нажать кнопки ниже'}`;
      if (cards.length > 0) msg += `\n\n🖼 *Прикреплено карточек для тетради:* ${cards.length} шт. (отправляю ниже)`;
      const detailedHwBlock = buildParentLessonHwBreakdownBot(st, lastLs, 'Текущий прогресс выполнения ДЗ');
      if (detailedHwBlock) {
        msg += `\n\n${detailedHwBlock}`;
      } else {
        msg += `\n\n📊 *Прогресс ребёнка сейчас:* *${hwSum.pct}%*\n• Что сделано: ${hwSum.doneText}\n• Что не сделано: ${hwSum.leftText}`;
      }
      
      await sendCleanMessage(chatId, msg, {
        reply_markup: {
          inline_keyboard: buildParentKeyboard(st.id)
        }
      });

      if (cards.length > 0) {
        await sendCardsToChat(chatId, cards, `🖼 Карточка письменного ДЗ в тетрадь (${st.name})`);
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('parent_payment_status:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      if (!isChatAuthorizedForParentBilling(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к оплатам другого ученика запрещён', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: '💳 Считаю баланс по урокам...' });
      const payInfo = await buildParentPaymentStatusMessage(st);
      await sendCleanMessage(chatId, payInfo.text, {
        reply_markup: {
          inline_keyboard: buildParentKeyboard(st.id)
        }
      });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('teacher_st_report:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: `📊 Загружаю полный отчёт по ${st.name}...` });
      const rep = await buildStudentAnalyticsAndProgressReport(st, { forParent: false });
      await sendCleanMessage(chatId, rep.text, {
        reply_markup: { inline_keyboard: rep.kb }
      });
      if (rep.photoFileId) {
        await bot.sendPhoto(chatId, rep.photoFileId, {
          caption: `📸 *Последнее присланное фото тетрадки (${st.name})*`,
          parse_mode: 'Markdown'
        }).catch(() => {});
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('teacher_nudge_hw:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: `🔔 Отправляю напоминание ${st.name}...` });
      const res = await nudgeStudentAboutHomework(st, true);
      if (res.sent) {
        await bot.sendMessage(chatId, `🔔 Напоминание про 15-минутное ДЗ («${res.topic}», сейчас выполнено: ${res.pct}%) отправлено ученику *${st.name}*!`, { parse_mode: 'Markdown' });
      } else {
        await bot.sendMessage(chatId, `⚠️ Не удалось отправить напоминание *${st.name}*: ${res.reason === 'no_tg_id' ? 'ученик ещё не подключён к ТГ-боту' : 'нет активного ДЗ'}.`, { parse_mode: 'Markdown' });
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data === 'teacher_nudge_all_hw') {
    try {
      await bot.answerCallbackQuery(query.id, { text: '🔔 Проверяю всех учеников и напоминаю про ДЗ...' });
      const { data: students } = await db.from('students').select('*').order('name');
      const nudged = [];
      for (const st of (students || [])) {
        const lastLs = await getLatestLessonWithMaterials(st.id);
        if (!lastLs || !lastLs.homework) continue;
        const sum = getHwCompletionSummary(st, lastLs);
        if (!sum.canSubmit) {
          const r = await nudgeStudentAboutHomework(st, true);
          if (r.sent) nudged.push(`${st.name} (${r.pct}%)`);
        }
      }
      if (nudged.length > 0) {
        await bot.sendMessage(chatId, `🔔 Напоминание про 15-минутное ДЗ отправлено ученикам:\n• ${nudged.join('\n• ')}`, { parse_mode: 'Markdown' });
      } else {
        await bot.sendMessage(chatId, `✅ У всех подключённых учеников текущее ДЗ уже сдано или нет активных долгов!`, { parse_mode: 'Markdown' });
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('teacher_send_analytics_parent:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      const doss = parseStudentDossierBot(st);
      const targetParentId = doss.parentTgId || doss.tgId;
      if (!targetParentId) {
        return bot.answerCallbackQuery(query.id, { text: 'У ученика не привязан ТГ родителя или семьи!', show_alert: true });
      }
      await bot.answerCallbackQuery(query.id, { text: '👨‍👩‍👧 Отправляю полный отчёт родителю...' });
      const rep = await buildStudentAnalyticsAndProgressReport(st, { forParent: true });
      const pIds = String(targetParentId).split(',').map(s => s.trim()).filter(Boolean);
      for (const pid of pIds) {
        await sendCleanMessage(pid, rep.text, {
          reply_markup: {
            inline_keyboard: [
              [{ text: '📚 Посмотреть текущее ДЗ ребёнка', callback_data: `parent_view_hw:${st.id}` }]
            ]
          }
        }).catch(() => {});
      }
      await bot.sendMessage(chatId, `👨‍👩‍👧 Полный отчёт об успеваемости и статистике фиксации ДЗ по ученику *${st.name}* успешно отправлен родителю!`, { parse_mode: 'Markdown' });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('teacher_send_parent_rep:')) {
    const lessonId = data.split(':')[1];
    try {
      const { data: ls } = await db.from('lessons').select('*, students(*)').eq('id', lessonId).maybeSingle();
      const st = ls?.students;
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      const doss = parseStudentDossierBot(st);
      if (!doss.parentTgId) {
        const botUser = BOT_USERNAME || (await bot.getMe().then(m => m.username).catch(() => ''));
        const link = `https://t.me/${botUser}?start=pr_${st.id}`;
        await bot.answerCallbackQuery(query.id, { text: 'Родитель ещё не привязан к боту!' });
        
        const kb = [];
        if (doss.tgId) {
          kb.push([{ text: `📨 Отправить в подключённый чат (${doss.tgUser || 'семьи'})`, callback_data: `send_rep_to_family:${lessonId}` }]);
        }
        return bot.sendMessage(chatId, `⚠️ Отдельный контакт родителя для *${st.name}* ещё не привязан по ссылке \`pr_...\`.\n\n${doss.tgId ? `💡 Но уже подключён чат: *${doss.tgUser || 'ученика/семьи'}*.\nТы можешь отправить отчёт прямо туда или переслать маме персональную ссылку:` : 'Перешли родителю эту ссылку один раз:'}\n\`${link}\``, {
          parse_mode: 'Markdown',
          reply_markup: kb.length ? { inline_keyboard: kb } : undefined
        });
      }
      await bot.answerCallbackQuery(query.id, { text: '👨‍👩‍👧 Генерирую и отправляю отчёт родителю...' });
      const sendRes = await sendParentLessonReportBot(st, ls);
      if (sendRes.sent) {
        await bot.sendMessage(chatId, `👨‍👩‍👧 Отчёт по уроку успешно отправлен родителю ученика *${st.name}* в Telegram!`, { parse_mode: 'Markdown' });
      } else {
        await bot.sendMessage(chatId, `❌ Ошибка отправки родителю: ${sendRes.reason}`);
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('send_rep_to_family:')) {
    const lessonId = data.split(':')[1];
    try {
      const { data: ls } = await db.from('lessons').select('*, students(*)').eq('id', lessonId).maybeSingle();
      const st = ls?.students;
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      let doss = parseStudentDossierBot(st);
      if (!doss.parentTgId && doss.tgId) {
        await withDossierLock(async () => {
          const { data: freshSt, error: freshReadError } = await db.from('students').select('*').eq('id', st.id).maybeSingle();
          if (freshReadError || !freshSt) throw new Error('Не удалось перечитать семейный профиль: ' + (freshReadError?.message || 'профиль не найден'));
          const freshDoss = parseStudentDossierBot(freshSt);
          if (!freshDoss.parentTgId && freshDoss.tgId) {
            freshDoss.parentTgId = freshDoss.tgId;
            freshDoss.parentTgUser = freshDoss.tgUser || '';
            const newSched = serializeStudentDossierBot(freshDoss);
            const { error: familySaveError } = await db.from('students').update({ schedule: newSched }).eq('id', st.id);
            if (familySaveError) throw new Error('Не удалось сохранить семейную Telegram-привязку: ' + familySaveError.message);
            Object.assign(st, freshSt, { schedule: newSched });
          } else {
            Object.assign(st, freshSt);
          }
          doss = parseStudentDossierBot(st);
        });
      }
      await bot.answerCallbackQuery(query.id, { text: '👨‍👩‍👧 Отправляю отчёт в семейный чат...' });
      const sendRes = await sendParentLessonReportBot(st, ls);
      if (sendRes.sent) {
        await bot.sendMessage(chatId, `👨‍👩‍👧 Отчёт по уроку успешно отправлен в семейный чат *${doss.tgUser || st.name}* в Telegram!`, { parse_mode: 'Markdown' });
      } else {
        await bot.sendMessage(chatId, `❌ Ошибка отправки: ${sendRes.reason}`);
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }

  } else if (data && (data.startsWith('student_words:') || data === 'student_words')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) {
        const pFound = await findParentByTgChatId(chatId);
        st = pFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: `🔤 Загружаю 5 новых слов для ${actor.name}...` });
      const doss = parseStudentDossierBot(st);
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const materialsText = extractAllLessonMaterials(lastLs, st);

      // [FIX] родитель, кликнувший «5 слов», не должен накачивать прогресс ДЗ ребёнка
      const isParentViewerEarly = !!(await findParentByTgChatId(chatId));
      const prog = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
      const progressSnapshot = snapshotPracticeProgressBot(prog);
      if (!isParentViewerEarly) prog.wordsBatch++;

      // Собираем широкий пул из 15-25+ слов (текущий урок + словарь ученика) и делаем случайную выборку 5 НЕПОВТОРЯЮЩИХСЯ слов
      let wordPool = [];
      try {
        const fcCards = getLessonFlashcards(materialsText, lastLs?.homework || '', lastLs?._mergedTopic || lastLs?.topic || '', doss.vocab || '') || [];
        wordPool = fcCards.map(c => ({ en: (c.en || '').trim(), ru: (c.ru || '').trim() })).filter(c => c.en);
      } catch (_) {}
      if (doss.vocab) {
        const seenPool = new Set(wordPool.map(w => w.en.toLowerCase()));
        for (const item of doss.vocab.split(/[,;\r\n]+/)) {
          const clean = item.trim();
          if (!clean) continue;
          const parts = clean.split(/\s*[—–\-:]\s*/);
          const en = (parts[0] || '').trim();
          const ru = parts.slice(1).join(' — ').trim();
          if (en && !seenPool.has(en.toLowerCase())) {
            seenPool.add(en.toLowerCase());
            wordPool.push({ en, ru });
          }
        }
      }
      wordPool = wordPool.slice(0, 30);
      const seenLower = new Set((prog.seenWords || []).map(w => String(w).trim().toLowerCase()));
      let availablePool = wordPool.filter(w => !seenLower.has(w.en.toLowerCase()));
      let poolResetNote = '';
      if (availablePool.length < 5 && wordPool.length >= 5) {
        availablePool = [...wordPool];
        poolResetNote = ' (новая перемешанная подборка)';
      }
      // Fisher-Yates shuffle
      for (let i = availablePool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [availablePool[i], availablePool[j]] = [availablePool[j], availablePool[i]];
      }
      const picked5 = availablePool.slice(0, 5);
      const pickedWordsInstruction = picked5.length >= 3
        ? `ОБЯЗАТЕЛЬНО ИСПОЛЬЗУЙ ИМЕННО ЭТИ 5 СЛУЧАЙНО ВЫБРАННЫХ СЛОВ ИЗ ПУЛА УРОКА И СЛОВАРЯ (${wordPool.length} слов в базе)${poolResetNote}:\n` +
          picked5.map((w, idx) => `${idx + 1}. ${w.en}${w.ru ? ' — ' + w.ru : ''}`).join('\n')
        : `Выбери РОВНО 5 СЛЕДУЮЩИХ НОВЫХ слов или словосочетаний из материалов урока (порция #${prog.wordsBatch}), которых ещё НЕТ в списке уже пройденных: ${prog.seenWords.join(', ') || 'нет'}.`;

      const wordsPrompt = `Ты — первоклассный методист английского языка для ${actor.name} (${st.grade || '6 класс'}).
КОНТЕКСТ УРОКА:
${materialsText ? materialsText.slice(0, 12000) : `Активный словарь: "${doss.vocab || ''}"\nТема урока: "${lastLs?.topic || 'English'}"`}

ТВОЯ ЗАДАЧА:
${pickedWordsInstruction}

ПРАВИЛА ОФОРМЛЕНИЯ (СТРОГО):
- КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО использовать звездочки markdown (** или *)! Никаких звездочек!
- КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНЫ таблицы (|---|). Только чистый нумерованный список!
- Формат:
🔤 5 слов урока (${actor.name}) — Порция ${prog.wordsBatch}:
1. Word [транскрипция] — русский перевод
   Пример: Short english sentence (Русский перевод в скобках)
...
В конце добавь вопрос: "Какое слово тебе понравилось больше всего? Напиши мне в ответ предложение с ним!"`;

      let rawText = '';
      try {
        const genRes = await executeFunctionCall('generate_lesson_plan', { prompt: wordsPrompt });
        if (genRes?.generated_plan && !/Не удалось получить ответ/i.test(genRes.generated_plan)) {
          rawText = genRes.generated_plan;
        }
      } catch (wErr) {
        console.warn('student_words AI fallback:', wErr.message);
      }
      if (!rawText) {
        if (picked5.length > 0) {
          rawText = `🔤 5 слов урока (${actor.name}) — Порция ${prog.wordsBatch}:\n` +
            picked5.map((w, idx) => `${idx + 1}. ${w.en}${w.ru ? ' — ' + w.ru : ''}`).join('\n') +
            `\n\nКакое слово тебе понравилось больше всего? Напиши мне в ответ предложение с ним!`;
        } else {
          rawText = '1. Explore [ɪkˈsplɔː] — Исследовать\n2. Challenge [ˈtʃælɪndʒ] — Вызов';
        }
      }

      // Parse and track seen words
      const extractedWords = [];
      const isParentViewer = isParentViewerEarly;
      const lines = rawText.split('\n');
      for (const line of lines) {
        const m = line.match(/^\d+\.\s+([A-Za-z\s-]+)(?:\[|$|—)/);
        if (m && m[1]) {
          const w = m[1].trim();
          if (!isParentViewer && !prog.seenWords.includes(w)) prog.seenWords.push(w);
          extractedWords.push(w);
        }
      }

      if (!isParentViewer) {
        prog.completedSteps.words = true;
      }
      let hwStatus = getHwCompletionSummary(st, lastLs, chatId, query.from);
      let progressSaved = true;
      if (!isParentViewer) {
        const commit = await commitPracticeProgressBot(st, lastLs, actor, prog, progressSnapshot, chatId, query.from);
        progressSaved = commit.saved;
        hwStatus = commit.summary;
      }
      const persistenceNote = progressSaved ? '' : '\n\n⚠️ Прогресс не записался в базу и был отменён. Попробуй этот блок ещё раз позже.';
      const submitBtnLabel = hwStatus.canSubmit
        ? `✅ Я сделал(а) ДЗ! (Готово ${hwStatus.pct}% + 📸 фото)`
        : (!hwStatus.hasNotebookPhoto
            ? `🔒 Сдать ДЗ — пришли 📸 фото тетрадки! (${hwStatus.pct}%)`
            : `🔒 Сдать ДЗ (готово ${hwStatus.pct}% из 75%)`);

      const kb = isParentViewer
        ? [
            [{ text: '📊 Свежий отчёт об успеваемости', callback_data: `parent_req_report:${st.id}` }],
            [{ text: '🏆 Паспорт прогресса (PNG-график)', callback_data: `parent_milestone_card:${st.id}` }]
          ]
        : [
            [{ text: '📝 Пройти тестик (3 вопроса)', callback_data: `student_poll_quiz:${st.id}` }],
            [{ text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${st.id}:0` }],
            [{ text: '🔤 Следующие 5 слов урока', callback_data: `student_words:${st.id}` }],
            [{ text: submitBtnLabel, callback_data: `student_hw_done:${lastLs?.id || ''}` }]
          ];
      await sendCleanMessage(chatId, `${rawText}${persistenceNote}`, { reply_markup: { inline_keyboard: kb } });

      // Send audio pronunciation via Google TTS
      if (extractedWords.length > 0) {
        await sendTtsAudio(chatId, extractedWords.join('. ') + '.', `Произношение слов (порция ${prog.wordsBatch})`, '🔊 Послушай, как звучат эти слова на английском');
      }

      // Full verbatim copy + readiness report to Igor (teacher)
      await sendCleanMessage(ADMIN_CHAT_ID,
        (isParentViewer
          ? `👀 [Родитель ученика ${st.name} посмотрел(а) «🔤 Слова урока» (Порция #${prog.wordsBatch}) — прогресс ДЗ ребёнка не изменён]\n\n`
          : `👀 [Копия для преподавателя — ${actor.displayLabel} нажал(а) «🔤 Слова урока» (Порция #${prog.wordsBatch})]:\n` +
            `📊 Готовность ДЗ: ${hwStatus.pct}% (${hwStatus.canSubmit ? 'Готов к сдаче ✅' : 'Нужно минимум 75% 🔒'})\n` +
            `${hwStatus.groupBreakdownText ? `👥 В группе:\n${hwStatus.groupBreakdownText}\n` : ''}` +
            `✅ Что уже сделано:\n• ${hwStatus.doneText}\n` +
            `⏳ Что ещё осталось:\n• ${hwStatus.leftText}\n\n`) +
        `📩 Полный текст:\n${rawText}`
      ).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('student_verbs:') || data === 'student_verbs')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) {
        const pFound = await findParentByTgChatId(chatId);
        st = pFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: `⚡ Загружаю 5 новых глаголов для ${actor.name}...` });
      const doss = parseStudentDossierBot(st);
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const materialsText = extractAllLessonMaterials(lastLs, st);

      // [FIX] родитель, кликнувший «5 глаголов», не накачивает прогресс ДЗ ребёнка
      const clickerIsParent = !!(await findParentByTgChatId(chatId));
      const prog = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
      const progressSnapshot = snapshotPracticeProgressBot(prog);
      if (!clickerIsParent) prog.verbsBatch++;

      const verbsPrompt = `Ты — преподаватель английского для ${actor.name} (${st.grade || '6 класс'}).
СТРОГО ИСПОЛЬЗУЙ ГЛАГОЛЫ, СЛОВАРЬ И МАТЕРИАЛЫ ИЗ УРОКА:
${materialsText || `Тема: "${lastLs?.topic || 'English Verbs'}"`}

Ученик уже повторил следующие глаголы: ${prog.seenVerbs.length > 0 ? prog.seenVerbs.join(', ') : 'ещё не начинал'}.

ТВОЯ ЗАДАЧА:
Выбери РОВНО 5 СЛЕДУЮЩИХ НОВЫХ неправильных или ключевых глаголов из материалов урока (порция #${prog.verbsBatch}), которые ещё НЕ встречались выше!
Иди последовательно: Группа 1 (V2=V3: have, make, find, hear, catch, get), затем Группа 2 (V1=V3: become, come, run), затем Группа 3 (3 разные формы: be, go, see, do, eat, fly, ride, drive, take, swim, write).
Если все глаголы сценария пройдены, напиши: "🎉 Все неправильные глаголы урока пройдены! Повторяем с 1-й группы."

ПРАВИЛА ОФОРМЛЕНИЯ (СТРОГО):
- КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО использовать звездочки markdown (** или *)!
- КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНЫ таблицы!
- Формат:
⚡ 5 глаголов урока (${actor.name}) — Порция ${prog.verbsBatch}:
1. V1 – V2 – V3 [транскрипция] — русский перевод
   Пример: Short sentence (Русский перевод)
...
В конце: "Попробуй составить одно предложение с любым глаголом и пришли мне!"`;

      const genRes = await executeFunctionCall('generate_lesson_plan', { prompt: verbsPrompt });
      const rawText = genRes.generated_plan || '1. make – made – made [meɪk] — делать / создавать';

      // Parse and track seen verbs
      const lines = rawText.split('\n');
      for (const line of lines) {
        const m = line.match(/^\d+\.\s+([A-Za-z]+)/);
        if (m && m[1]) {
          const v = m[1].trim();
          if (!clickerIsParent && !prog.seenVerbs.includes(v)) prog.seenVerbs.push(v);
        }
      }

      if (!clickerIsParent) prog.completedSteps.grammar = true;
      let hwStatus = getHwCompletionSummary(st, lastLs, chatId, query.from);
      let progressSaved = true;
      if (!clickerIsParent) {
        const commit = await commitPracticeProgressBot(st, lastLs, actor, prog, progressSnapshot, chatId, query.from);
        progressSaved = commit.saved;
        hwStatus = commit.summary;
      }
      const persistenceNote = progressSaved ? '' : '\n\n⚠️ Прогресс не записался в базу и был отменён. Попробуй этот блок ещё раз позже.';
      const submitBtnLabel = hwStatus.canSubmit
        ? `✅ Я сделал(а) ДЗ! (Готово ${hwStatus.pct}% + 📸 фото)`
        : (!hwStatus.hasNotebookPhoto
            ? `🔒 Сдать ДЗ — пришли 📸 фото тетрадки! (${hwStatus.pct}%)`
            : `🔒 Сдать ДЗ (готово ${hwStatus.pct}% из 75%)`);

      const kb = [
        [{ text: '📝 Пройти тестик по уроку', callback_data: `student_poll_quiz:${st.id}` }],
        [{ text: '🔤 5 слов урока', callback_data: `student_words:${st.id}` }],
        [{ text: '⚡ Ещё 5 глаголов', callback_data: `student_verbs:${st.id}` }],
        [{ text: submitBtnLabel, callback_data: `student_hw_done:${lastLs?.id || ''}` }]
      ];
      await sendCleanMessage(chatId, `${rawText}${persistenceNote}`, { reply_markup: { inline_keyboard: kb } });

      // Full verbatim copy + readiness report to Igor (teacher)
      await sendCleanMessage(ADMIN_CHAT_ID,
        `👀 [Копия для преподавателя — ${actor.displayLabel} нажал(а) «⚡ 5 глаголов» (Порция #${prog.verbsBatch})]:\n` +
        `📊 Готовность ДЗ: ${hwStatus.pct}% (${hwStatus.canSubmit ? 'Готов к сдаче ✅' : 'Нужно минимум 75% 🔒'})\n` +
        `${hwStatus.groupBreakdownText ? `👥 В группе:\n${hwStatus.groupBreakdownText}\n` : ''}` +
        `✅ Что уже сделано:\n• ${hwStatus.doneText}\n` +
        `⏳ Что ещё осталось:\n• ${hwStatus.leftText}\n\n` +
        `📩 Полный текст, отправленный ученику:\n${rawText}`
      ).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('student_grammar_rule:') || data === 'student_grammar_rule')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) {
        const pFound = await findParentByTgChatId(chatId);
        st = pFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const isParentRuleCaller = !!(await findParentByTgChatId(chatId));
      const actor = resolveStudentActor(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: `📖 Ищу полное правило в академических пособиях для ${actor.name}...` });
      const doss = parseStudentDossierBot(st);
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const curTopicOnly = ((lastLs?.topic || '') + ' ' + (lastLs?._mergedTopic || '')).toLowerCase();
      const curSlidesOnly = ((lastLs?._mergedPresText || '') + ' ' + (lastLs?._mergedScenario || '')).slice(0, 4000).toLowerCase();

      let ruleTitle = lastLs?.topic ? `📖 Правило урока: ${lastLs.topic}` : '📖 Грамматическое правило урока';
      let ruleFocus = lastLs?.topic
        ? `проанализируй ВСЕ слайды презентации и сценарий урока "${lastLs.topic}" и выдели САМУЮ ВАЖНУЮ грамматику, формулы и правила ИМЕННО ЭТОГО урока`
        : 'выдели ключевое грамматическое правило прошедшего урока из презентации и сценария';

      if (/\bboth\b|\beither\b|\bneither\b/.test(curTopicOnly) || (/\bboth\b/.test(curSlidesOnly) && /\bneither\b/.test(curSlidesOnly))) {
        ruleTitle = '📖 Правило урока: Конструкции both / either / neither';
        ruleFocus = 'конструкции both (оба — глагол во мн.ч., both...and), either (любой из двух — ед.ч., either...or) и neither (ни один из двух — уже отрицание без not, ед.ч., neither...nor)';
      } else if (curTopicOnly.includes('past continuous') || (curSlidesOnly.includes('past continuous') && !curTopicOnly.includes('present'))) {
        ruleTitle = '📖 Правило урока: Past Continuous vs Past Simple (was/were + V-ing)';
        ruleFocus = 'Past Continuous (длительный процесс в прошлом: was/were + V-ing) vs Past Simple (короткое завершённое действие: V2/-ed) и связки while (процесс) / when (прерывание)';
      } else if ((curTopicOnly.includes('too') && curTopicOnly.includes('enough')) || (curSlidesOnly.includes('too +') && curSlidesOnly.includes('enough'))) {
        ruleTitle = '📖 Правило урока: Конструкции too и enough (слишком / достаточно)';
        ruleFocus = 'too + прилагательное (слишком, мешает задаче) vs прилагательное + enough / enough + существительное, отрицание not + прил + enough, запрет на too much expensive';
      } else if (/canteen|quantif|a few|a little|much\s*\/\s*many|исчисляем/.test(curTopicOnly) || (curSlidesOnly.includes('a few') && curSlidesOnly.includes('a little'))) {
        ruleTitle = '📖 Правило урока: Слова количества (a few / few, a little / little, much / many)';
        ruleFocus = 'исчисляемые и неисчисляемые продукты: разница a few (несколько, хватит) vs few (мало, не хватает), a little (немного, хватит) vs little (мало), much / many / a lot of';
      } else if (curTopicOnly.includes('must') || curTopicOnly.includes('have to')) {
        ruleTitle = '📖 Правило урока: Модальные глаголы must / have to / mustn\'t / don\'t have to';
        ruleFocus = 'разница must и have to / has to, жёсткий запрет mustn\'t vs отсутствие необходимости don\'t/doesn\'t have to';
      } else if (curTopicOnly.includes('present perfect continuous')) {
        ruleTitle = '📖 Правило урока: Present Perfect Continuous (have/has been + V-ing)';
        ruleFocus = 'Present Perfect Continuous (have/has been + V-ing — длительность процесса до настоящего момента) vs Present Perfect (результат) и маркеры for / since / how long';
      } else if (curTopicOnly.includes('present perfect')) {
        ruleTitle = '📖 Правило урока: Present Perfect (have/has + V3) и слова-маячки';
        ruleFocus = 'Present Perfect (have/has + 3-я форма глагола V3), разница have vs has, слова-спутники already, just, yet, ever, never, been vs gone и отличие от Past Simple';
      } else if (curTopicOnly.includes('past simple')) {
        ruleTitle = '📖 Правило урока: Past Simple (прошедшее время: V2 / -ed и did)';
        ruleFocus = 'Past Simple: правильные (-ed) и неправильные (2-я форма) глаголы, was/were, вопросы и отрицания с did/didn\'t + чистый глагол V1';
      } else if (curTopicOnly.includes('present simple') || /[1-4]\s*кл/i.test(st.grade || '')) {
        ruleTitle = '📖 Правило урока: Present Simple (регулярные действия: V1 / -s, do / does)';
        ruleFocus = 'Present Simple: I/you/we/they + чистый глагол, he/she/it + окончание -s/-es, вопросы и отрицания с do/don\'t и does/doesn\'t (после doesn\'t глагол БЕЗ -s!), маячки usually, every day, always';
      } else if (curTopicOnly.includes('местоимен') || curTopicOnly.includes('pronoun') || curTopicOnly.includes('whose') || curTopicOnly.includes('owner') || curTopicOnly.includes("'s")) {
        ruleTitle = '📖 Чей это предмет? Притяжательные местоимения (my, your, his, her, its, our, their) и \'s';
        ruleFocus = 'притяжательные местоимения (my, your, his, her, its, our, their), вопрос Whose is it? и притяжательный падеж \'s';
      } else if (curTopicOnly.includes('сравнен') || curTopicOnly.includes('compar')) {
        ruleTitle = '📖 Степени сравнения прилагательных (Degrees of Comparison)';
        ruleFocus = 'степени сравнения: короткие (-er / the -est), длинные (more / the most), исключения (good-better-best, bad-worse-worst)';
      } else if (curTopicOnly.includes('артикл') || curTopicOnly.includes('article')) {
        ruleTitle = '📖 Артикли (a/an, the и нулевой артикль)';
        ruleFocus = 'употребление артиклей a/an, the и нулевого артикля простыми словами';
      } else if (curTopicOnly.includes('shopping') || curTopicOnly.includes('магазин')) {
        ruleTitle = '📖 Правила и разговорные фразы в магазине (Shopping)';
        ruleFocus = 'фразы и грамматика в магазине: How much is/are...?, Can I have...?, I would like..., try it/them on';
      }

      const { ruleText: rawText, academicRef } = await generateFullAcademicRuleExplanation(st, actor, lastLs, '', ruleFocus);

      const prog = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
      const progressSnapshot = snapshotPracticeProgressBot(prog);
      if (!isParentRuleCaller) {
        prog.completedSteps.grammar = true;
        addStudentXp(st.id, lastLs?.id, query.from?.id || chatId, actor.name, 10, actor?.tagKey || '');
      }
      let hwStatus = getHwCompletionSummary(st, lastLs, chatId, query.from);
      let progressSaved = true;
      if (!isParentRuleCaller) {
        const commit = await commitPracticeProgressBot(st, lastLs, actor, prog, progressSnapshot, chatId, query.from);
        progressSaved = commit.saved;
        hwStatus = commit.summary;
      }
      const persistenceNote = progressSaved ? '' : '\n\n⚠️ Прогресс не записался в базу и был отменён. Попробуй этот блок ещё раз позже.';
      const rewardNote = progressSaved ? '+10 XP' : 'XP не начислены';
      const submitBtnLabel = hwStatus.canSubmit
        ? `✅ Я сделал(а) ДЗ! (Готово ${hwStatus.pct}% + 📸 фото)`
        : (!hwStatus.hasNotebookPhoto
            ? `🔒 Сдать ДЗ — пришли 📸 фото тетрадки! (${hwStatus.pct}%)`
            : `🔒 Сдать ДЗ (готово ${hwStatus.pct}% из 75%)`);

      const kb = [
        [{ text: '🎤 Голосовой челлендж (15 сек)', callback_data: `student_voice_challenge:${st.id}` }, { text: '📝 Тестик по уроку', callback_data: `student_poll_quiz:${st.id}` }],
        [{ text: '🔤 5 слов урока', callback_data: `student_words:${st.id}` }, { text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${st.id}:0` }],
        [{ text: submitBtnLabel, callback_data: `student_hw_done:${lastLs?.id || ''}` }]
      ];

      const fullGrammarMsg = `${ruleTitle}\n\n${rawText}${persistenceNote}`;
      await sendCleanMessage(chatId, fullGrammarMsg, { reply_markup: { inline_keyboard: kb } });

      // Озвучиваем английские примеры из правила, чтобы ребёнок сразу услышал правильное произношение
      const engExamples = [];
      for (const line of rawText.split('\n')) {
        const m = line.match(/^\s*[1-3][.)]\s*([A-Za-z][A-Za-z0-9\s',?!.’-]{4,90})/);
        if (m && m[1]) engExamples.push(m[1].trim());
      }
      if (engExamples.length > 0) {
        await sendTtsAudio(chatId, engExamples.join('. '), `Примеры: ${lastLs?.topic || 'Правило урока'}`, '🔊 Послушай, как звучат примеры из правила на английском');
      }

      await sendCleanMessage(ADMIN_CHAT_ID,
        `👀 [Копия для преподавателя — ${actor.displayLabel} изучил(а) «📖 Правило урока» (${rewardNote})${academicRef ? ` • 🌐 ${academicRef.sourceName}` : ''}]:\n` +
        `📊 Готовность ДЗ: ${hwStatus.pct}% (${hwStatus.canSubmit ? 'Готов к сдаче ✅' : 'Нужно минимум 75% + 📸 фото 🔒'})\n` +
        `${hwStatus.groupBreakdownText ? `👥 В группе:\n${hwStatus.groupBreakdownText}\n` : ''}` +
        `✅ Что уже сделано:\n• ${hwStatus.doneText}\n` +
        `⏳ Что ещё осталось:\n• ${hwStatus.leftText}\n\n` +
        `📩 Полный текст объяснения правила, отправленный ученику:\n${fullGrammarMsg}`
      ).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('student_poll_quiz:') || data === 'student_poll_quiz')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) {
        const pFound = await findParentByTgChatId(chatId);
        st = pFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: `📝 Создаю мини-тест для ${actor.name}...` });
      const doss = parseStudentDossierBot(st);
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const materialsText = extractAllLessonMaterials(lastLs, st);

      const prog = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
      prog.quizRound++;

      const botMistakes = extractHwWarmupErrorsFromDossier(doss);
      const pollPrompt = `Ты — методист по английскому для ${actor.name} (${st.grade || 'школьник'}).
СОСТАВЬ ТЕСТ СТРОГО ПО МАТЕРИАЛАМ, ПРЕЗЕНТАЦИИ, СЦЕНАРИЮ ЭТОГО УРОКА И НАКОПЛЕННЫМ ОШИБКАМ УЧЕНИКА:
${materialsText || `Тема урока: "${lastLs?.topic || 'English'}"`}
Словарь и накопленные ошибки ученика: "${doss.vocab || ''} | ${doss.errors || ''} | ${botMistakes || ''}".
Раунд тестирования: #${prog.quizRound}.

ТВОЯ ЗАДАЧА:
Составь МИНИ-ТЕСТ РОВНО ИЗ 3 РАЗНЫХ ВОПРОСОВ (Telegram Quiz Polls) ДЛЯ ЭТОГО УЧЕНИКА:
- Вопрос 1 (По презентации и сценарию текущего урока): Новое слово, маркер или фраза из сегодняшнего урока.
- Вопрос 2 (Главное правило текущего урока): Грамматическая конструкция сегодняшнего урока (например: Present Perfect have/has + V3, already/just/yet, ever/never, been vs gone; или степени сравнения / местоимения по теме урока).
- Вопрос 3 (🎯 Реванш по прошлым ошибкам и темам): Вопрос специально на то правило или слово из прошлых уроков и ошибок в ТГ-боте ("${doss.errors || botMistakes || 'прошлые темы'}"), где ученик раньше ошибался или путался!
Каждый новый раунд меняй вопросы, не повторяйся!

Верни СТРОГО валидный JSON массив из 3 объектов без markdown-обертки:
[
  {
    "question": "1/3. Вопрос с пропуском или выбором варианта (до 250 символов)?",
    "options": ["Вариант A", "Вариант B", "Вариант C"],
    "correct_id": 0,
    "explanation": "Объяснение правила на русском (до 200 символов)"
  },
  {
    "question": "2/3. Второй вопрос...?",
    "options": ["Вариант A", "Вариант B", "Вариант C"],
    "correct_id": 1,
    "explanation": "Объяснение правила..."
  },
  {
    "question": "3/3. Третий вопрос...?",
    "options": ["Вариант A", "Вариант B", "Вариант C"],
    "correct_id": 0,
    "explanation": "Объяснение правила..."
  }
]`;

      const genRes = await executeFunctionCall('generate_lesson_plan', { prompt: pollPrompt });
      let quizList = null;
      try {
        const jsonMatch = genRes.generated_plan.match(/\[[\s\S]*\]/);
        if (jsonMatch) quizList = JSON.parse(jsonMatch[0]);
      } catch (err) {}

      if (!Array.isArray(quizList) || quizList.length === 0) {
        const topLow = ((lastLs?.topic || '') + ' ' + (lastLs?._mergedTopic || '')).toLowerCase();
        const isJuniorGrade = /[1-4]\s*кл/i.test(st.grade || '') || topLow.includes('present simple') || topLow.includes('helpers') || topLow.includes('my day');
        if (isJuniorGrade) {
          quizList = [
            {
              question: "1/3. Present Simple: They ___ the dishes after dinner.",
              options: ["wash", "washes", "washing"],
              correct_id: 0,
              explanation: "С подлежащим They в Present Simple глагол остаётся без окончания -es: wash!"
            },
            {
              question: "2/3. Present Simple: My brother ___ feed the cat in the morning.",
              options: ["doesn't", "don't", "isn't"],
              correct_id: 0,
              explanation: "My brother = he (он), поэтому в отрицании используем doesn't!"
            },
            {
              question: "3/3. Местоимения: We brush ___ teeth every morning.",
              options: ["our", "my", "their"],
              correct_id: 0,
              explanation: "We (мы) -> наши зубы = our teeth!"
            }
          ];
        } else if (/\bboth\b|\beither\b|\bneither\b/.test(topLow)) {
          quizList = [
            {
              question: "1/3. ___ Lyra and Orin are loyal friends.",
              options: ["Both", "Neither", "Either"],
              correct_id: 0,
              explanation: "Связка both ... and означает «и тот, и другой» (глагол во мн.ч. are)!"
            },
            {
              question: "2/3. ___ cat likes cold water.",
              options: ["Neither", "Both", "All"],
              correct_id: 0,
              explanation: "Neither уже несёт отрицание («ни один из двух») и требует глагол в ед.ч. (likes)!"
            },
            {
              question: "3/3. You can choose ___ a hamster or a tortoise.",
              options: ["either", "neither", "both"],
              correct_id: 0,
              explanation: "Связка either ... or означает «либо ... либо» (любой из двух)!"
            }
          ];
        } else if (topLow.includes('past continuous')) {
          quizList = [
            {
              question: "1/3. The detective ___ looking for clues at 5 p.m. yesterday.",
              options: ["was", "were", "did"],
              correct_id: 0,
              explanation: "The detective (он = he) -> в Past Continuous используем was + V-ing!"
            },
            {
              question: "2/3. While they were reading, the phone ___.",
              options: ["rang", "was ringing", "rings"],
              correct_id: 0,
              explanation: "Короткое действие, прервавшее процесс, ставится в Past Simple: rang!"
            },
            {
              question: "3/3. What ___ you doing when the rain started?",
              options: ["were", "was", "did"],
              correct_id: 0,
              explanation: "С местоимением you в Past Continuous всегда используется were!"
            }
          ];
        } else if (topLow.includes('canteen') || topLow.includes('too') || topLow.includes('enough') || topLow.includes('shop')) {
          quizList = [
            {
              question: "1/3. There are ___ olives in the jar — just two or three.",
              options: ["a few", "a little", "much"],
              correct_id: 0,
              explanation: "Olives — исчисляемые во мн.ч., поэтому «несколько» = a few!"
            },
            {
              question: "2/3. How ___ cheese do we need for smazhanka?",
              options: ["much", "many", "a few"],
              correct_id: 0,
              explanation: "Cheese — неисчисляемое слово, поэтому спрашиваем How much!"
            },
            {
              question: "3/3. This soup is ___ hot to eat right now.",
              options: ["too", "enough", "many"],
              correct_id: 0,
              explanation: "Too + прилагательное = «слишком горячий»!"
            }
          ];
        } else if (topLow.includes('местоимен') || topLow.includes('pronoun') || topLow.includes('whose') || topLow.includes('owner') || topLow.includes("'s")) {
          quizList = [
            {
              question: "1/3. Look! This is Tom. It is ___ dog.",
              options: ["his", "her", "their"],
              correct_id: 0,
              explanation: "Tom — мальчик (он/he), поэтому 'его собака' — his dog!"
            },
            {
              question: "2/3. Whose cat is this? — It's ___ cat.",
              options: ["Emma's", "Emmas", "Emma is"],
              correct_id: 0,
              explanation: "Притяжательный падеж образуется с апострофом: Emma's cat (кошка Эммы)!"
            },
            {
              question: "3/3. We love our house. ___ roof is red.",
              options: ["Its", "It's", "Their"],
              correct_id: 0,
              explanation: "Для неодушевленных предметов (house) притяжательное местоимение — Its (его крыша)!"
            }
          ];
        } else {
          quizList = [
            {
              question: "1/3. Choose the correct form: She ___ her suitcase ten minutes ago.",
              options: ["packed", "has packed", "packs"],
              correct_id: 0,
              explanation: "Ago указывает на точное время в прошлом -> Past Simple (packed)!"
            },
            {
              question: "2/3. We have been learning English ___ two hours.",
              options: ["for", "since", "ago"],
              correct_id: 0,
              explanation: "Длительность периода («в течение двух часов») — маркер for!"
            },
            {
              question: "3/3. He is at home now. He has ___ to the shop and came back.",
              options: ["been", "gone", "went"],
              correct_id: 0,
              explanation: "Been to — «съездил и уже вернулся», gone to — «уехал и ещё там»!"
            }
          ];
        }
      }

      await bot.sendMessage(chatId, `🎯 <b>Мини-тест по уроку для ${actor.name} (Раунд ${prog.quizRound}):</b>\nОтвечай прямо на вопросы викторины ниже 👇`, { parse_mode: 'HTML' });

      const pollSummaryForTeacher = [];
      for (let i = 0; i < quizList.length; i++) {
        const q = quizList[i];
        if (q.options && q.options.length >= 2) {
          const opts = q.options.slice(0, 4);
          // [FIX] LLM мог вернуть correct_id вне диапазона вариантов — Telegram отбил бы весь опрос с 400
          const cId = Math.min(Math.max(0, Number(q.correct_id) || 0), opts.length - 1);
          const sentPoll = await bot.sendPoll(chatId, q.question, opts, {
            type: 'quiz',
            correct_option_id: cId,
            explanation: (q.explanation || 'Молодец!').slice(0, 200),
            is_anonymous: false
          });
          if (sentPoll?.poll?.id) {
            activePolls.set(sentPoll.poll.id, {
              createdAt: Date.now(),
              studentId: st.id,
              studentName: st.name,
              actorName: actor.name,
              actorLabel: actor.displayLabel,
              actorTag: actor.tagKey,
              lessonId: lastLs?.id || '',
              chatId: chatId,
              question: q.question,
              options: opts,
              correctId: cId,
              explanation: q.explanation || ''
            });
          }
          pollSummaryForTeacher.push(
            `${q.question}\n   Варианты: ${opts.map((o, idx) => idx === cId ? `[${o} ✅]` : o).join(' / ')}\n   Пояснение бота: ${q.explanation || '—'}`
          );
          if (i < quizList.length - 1) {
            await new Promise(r => setTimeout(r, 400));
          }
        }
      }
      schedulePersistBotSessions();

      const hwStatus = getHwCompletionSummary(st, lastLs, chatId, query.from);
      await sendCleanMessage(ADMIN_CHAT_ID,
        `👀 [Копия для преподавателя — ${actor.displayLabel} запустил(а) «📝 Тестик по уроку» (Раунд #${prog.quizRound})]:\n` +
        `📚 Тема: ${lastLs?.topic || 'Английский'}\n` +
        `📊 Текущая готовность ДЗ: ${hwStatus.pct}% (ответит на вопросы — получит +20%)\n` +
        `${hwStatus.groupBreakdownText ? `👥 В группе:\n${hwStatus.groupBreakdownText}\n` : ''}\n` +
        `📩 Вопросы, отправленные ученику:\n\n` +
        pollSummaryForTeacher.join('\n\n')
      ).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('student_game:') || data === 'student_game')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: `🎮 Запускаю мини-игру для ${actor.name}...` });
      const doss = parseStudentDossierBot(st);
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const materialsText = extractAllLessonMaterials(lastLs, st);

      const gamePrompt = `Ты — геймифицированный ИИ-тренер английского для ${actor.name} (${st.grade || '6 класс'}).
Интересы: "${doss.interests || 'игры, кино, приключения'}".
МАТЕРИАЛЫ УРОКА, СЛОВА И ТЕМА:
${materialsText || `Слова: "${doss.vocab || 'mystery, puzzle, hero, power'}"`}

Предложи 1 классную 2-минутную игру или загадку на английском языке (Word Detective или English Riddle) СТРОГО С ИСПОЛЬЗОВАНИЕМ СЛОВ ИЛИ ТЕМЫ УРОКА ВЫШЕ.
Короткий сюжет (3-4 строки) + загадка на английском с переводом ключевых слов.
НЕ пиши ответ сразу! Напиши: "Напиши свою отгадку сюда в чат, и проверим!"

ПРАВИЛА ОФОРМЛЕНИЯ (СТРОГО):
- КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО использовать звездочки markdown (** или *)! Никаких звездочек в тексте!
- Оформляй заголовок эмодзи, списки через дефис или точку •`;

      const genRes = await executeFunctionCall('generate_lesson_plan', { prompt: gamePrompt });
      const text = genRes.generated_plan || '🎮 English Riddle Time!\nWhat has keys but no locks, space but no room, and you can enter but never go outside?\n(Напиши свою догадку в ответном сообщении!)';

      const prog = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
      const progressSnapshot = snapshotPracticeProgressBot(prog);
      // [FIX] клик родителя по «Мини-игре» не засчитывает грамматику ребёнку
      const gameClickerIsParent = !!(await findParentByTgChatId(chatId));
      if (!gameClickerIsParent) prog.completedSteps.grammar = true;
      let hwStatus = getHwCompletionSummary(st, lastLs, chatId, query.from);
      let progressSaved = true;
      if (!gameClickerIsParent) {
        const commit = await commitPracticeProgressBot(st, lastLs, actor, prog, progressSnapshot, chatId, query.from);
        progressSaved = commit.saved;
        hwStatus = commit.summary;
      }

      const persistenceNote = progressSaved ? '' : '\n\n⚠️ Прогресс игры не записался в базу и был отменён.';

      await sendCleanMessage(chatId, `🎮 <b>Мини-игра для ${actor.name}:</b>\n\n${text}${persistenceNote}`, {
        reply_markup: buildStudentKeyboard(st, lastLs, chatId)
      });

      await sendCleanMessage(ADMIN_CHAT_ID,
        `👀 [Копия для преподавателя — ${actor.displayLabel} запустил(а) «🎮 Мини-игру»]:\n` +
        `📊 Готовность ДЗ: ${hwStatus.pct}% (${hwStatus.canSubmit ? 'Готов к сдаче ✅' : 'Нужно минимум 75% 🔒'})\n` +
        `${hwStatus.groupBreakdownText ? `👥 В группе:\n${hwStatus.groupBreakdownText}\n` : ''}` +
        `✅ Что уже сделано:\n• ${hwStatus.doneText}\n` +
        `⏳ Что ещё осталось:\n• ${hwStatus.leftText}\n\n` +
        `📩 Полный текст игры, отправленный ученику:\n${text}`
      ).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('student_flashcards:') || data.startsWith('flip_card:') || data.startsWith('card_known:') || data.startsWith('refresh_cards:'))) {
    const parts = data.split(':');
    const action = parts[0];
    const studentId = parts[1];
    let idx = parseInt(parts[2] || '0', 10);
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const doss = parseStudentDossierBot(st);
      const materialsText = extractAllLessonMaterials(lastLs, st);
      const deckKey = `${chatId}_${st.id}_${lastLs?.id || 'none'}`;
      let cards = activeFlashcardsMap.get(deckKey);
      const msgTextNow = query.message?.text || '';
      const isExistingFlashcardMsg = /Флеш-карточк/i.test(msgTextNow);
      const prevWordMatch = msgTextNow.match(/🇬🇧\s*([^\n\[]+)/);
      const prevShownWord = prevWordMatch ? prevWordMatch[1].trim().toLowerCase() : '';

      if (!cards || cards.length === 0 || action === 'refresh_cards' || (action === 'student_flashcards' && idx === 0 && !isExistingFlashcardMsg)) {
        if (action === 'refresh_cards') {
          await bot.answerCallbackQuery(query.id, { text: '🔀 Подбираю новые карточки по уроку...' });
        }
        cards = await getLessonFlashcardsDynamic(st, lastLs, materialsText, doss.vocab || '', action === 'refresh_cards');
        if (Array.isArray(cards) && cards.length > 1 && prevShownWord && (cards[0]?.en || '').toLowerCase().trim() === prevShownWord) {
          const tmpCard = cards[0];
          cards[0] = cards[1];
          cards[1] = tmpCard;
        }
        activeFlashcardsMap.set(deckKey, cards);
        schedulePersistBotSessions();
        idx = 0;
      }
      if (idx >= cards.length) idx = 0;
      if (idx < 0) idx = 0;
      let c = cards[idx];
      const prog = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
      const progressSnapshot = snapshotPracticeProgressBot(prog);
      prog.updatedAt = Date.now();
      if (!Array.isArray(prog.knownWords)) prog.knownWords = [];
      let knownBanner = '';
      let deckCompleted = false;

      if (action === 'card_known') {
        const knownCard = c;
        const wordKey = (knownCard?.en || '').toLowerCase().trim();
        const isNewKnown = wordKey && !prog.knownWords.includes(wordKey);
        const userName = actor.name || query.from?.first_name || 'Ученик';

        if (isNewKnown) {
          prog.knownWords.push(wordKey);
          prog.cardsKnown = (prog.cardsKnown || 0) + 1;
          if (prog.cardsKnown >= 2) {
            prog.completedSteps.words = true;
          }
          let hwStatus = getHwCompletionSummary(st, lastLs, chatId, query.from);
          const commit = await commitPracticeProgressBot(st, lastLs, actor, prog, progressSnapshot, chatId, query.from);
          const progressSaved = commit.saved;
          hwStatus = commit.summary;
          let totalXp = Object.values(prog.userScores || {}).find(score => score.name === userName)?.xp || 0;
          if (progressSaved) {
            totalXp = addStudentXp(st.id, lastLs?.id, query.from?.id, userName, 5, actor?.tagKey || '');
            knownBanner = `✅ <i>Зачтено: «${escapeHtmlBot(knownCard.en)}» (+5 XP)</i>\n\n`;
            await bot.answerCallbackQuery(query.id, { text: `🎉 Отлично, ${userName}! +5 XP (Готовность ДЗ: ${hwStatus.pct}%)!` });
          } else {
            knownBanner = `⚠️ <i>Слово показано, но прогресс не записался. Попробуй отметить его ещё раз позже.</i>\n\n`;
            await bot.answerCallbackQuery(query.id, { text: 'Прогресс не записался — попробуй ещё раз позже', show_alert: true });
          }

          const remainingCount = cards.filter(card => !prog.knownWords.includes((card.en || '').toLowerCase().trim())).length;
          if (remainingCount === 0) deckCompleted = true;

          // Throttle teacher copy: 1st word, every 5th word, or deck completion (prevents 50+ spam messages)
          if (progressSaved && knownCard && (prog.cardsKnown === 1 || prog.cardsKnown % 5 === 0 || deckCompleted)) {
            await sendCleanMessage(ADMIN_CHAT_ID,
              `🃏 [Копия для преподавателя — ${actor.displayLabel} (${userName}) — флеш-карточки (${prog.cardsKnown} слов)]:\n` +
              `🇬🇧 Последнее слово: ${knownCard.en} ${knownCard.ipa || ''} — ${knownCard.ru}\n` +
              `⭐ Опыт: +5 XP (Всего: ${totalXp} XP)\n` +
              `📊 Готовность ДЗ: ${hwStatus.pct}% (${hwStatus.canSubmit ? 'Готов к сдаче ✅' : 'Нужно минимум 75% 🔒'})\n` +
              `${hwStatus.groupBreakdownText ? `👥 В группе:\n${hwStatus.groupBreakdownText}\n` : ''}` +
              `✅ Сделано:\n• ${hwStatus.doneText}\n` +
              `⏳ Осталось:\n• ${hwStatus.leftText}`
            ).catch(() => {});
          }
        } else {
          await bot.answerCallbackQuery(query.id, { text: `✅ Это слово уже в копилке! Переходим к следующему 👉` });
        }

        // Advance to next unseen/unknown card so the same word never repeats in a row
        if (!deckCompleted) {
          let nextIdx = (idx + 1) % cards.length;
          for (let step = 0; step < cards.length; step++) {
            const candidate = (idx + 1 + step) % cards.length;
            const candKey = (cards[candidate]?.en || '').toLowerCase().trim();
            if (!prog.knownWords.includes(candKey)) {
              nextIdx = candidate;
              break;
            }
          }
          idx = nextIdx;
          c = cards[idx];
        }
      } else if (action !== 'refresh_cards') {
        await bot.answerCallbackQuery(query.id);
      }

      const hwStatusNow = getHwCompletionSummary(st, lastLs, chatId, query.from);
      const submitBtnLabel = hwStatusNow.canSubmit
        ? `✅ Я сделал(а) ДЗ! (Фото проверено • ${hwStatusNow.pct}%)`
        : (!hwStatusNow.hasNotebookPhoto
            ? `🔒 Сдать ДЗ (${hwStatusNow.pct}% — пришли 📸 фото тетради!)`
            : `🔒 Сдать ДЗ (готово ${hwStatusNow.pct}% из 75%)`);

      if (deckCompleted) {
        const doneHtml = `${knownBanner}🎉 <b>Супер! Все ${cards.length} карточек этой колоды пройдены!</b>\n\nТы молодец! Можешь подобрать новую партию слов или перейти к тестику 👇`;
        const doneKb = [
          [
            { text: '🔀 Новые слова по уроку', callback_data: `refresh_cards:${st.id}:0` },
            { text: '📝 Тестик по уроку', callback_data: `student_poll_quiz:${st.id}` }
          ],
          [{ text: submitBtnLabel, callback_data: `student_hw_done:${lastLs?.id || ''}` }]
        ];
        if (query.message) {
          await bot.editMessageText(doneHtml, {
            chat_id: chatId,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: doneKb }
          }).catch(() => sendCleanMessage(chatId, doneHtml, { reply_markup: { inline_keyboard: doneKb } }));
        } else {
          await sendCleanMessage(chatId, doneHtml, { reply_markup: { inline_keyboard: doneKb } });
        }
      } else if (action === 'flip_card') {
        const safeEn = escapeHtmlBot(c.en);
        const safeIpa = escapeHtmlBot(c.ipa || '');
        const safeRu = escapeHtmlBot(c.ru);
        const safeEx = escapeHtmlBot(c.ex || '');
        const cardHtml = `🃏 <b>Флеш-карточка ${idx + 1} из ${cards.length}:</b>\n\n🇬🇧 <b>${safeEn}</b> ${safeIpa}\n\n🇷🇺 <b>Перевод:</b> ${safeRu}\n${safeEx ? `💡 <i>Пример: ${safeEx}</i>` : ''}`;
        const kb = [
          [
            { text: '✅ Знал(а)! (+5 XP)', callback_data: `card_known:${st.id}:${idx}` },
            { text: '🔄 Повторить позже', callback_data: `student_flashcards:${st.id}:${(idx + 1) % cards.length}` }
          ],
          [
            { text: '🔊 Озвучить слово', callback_data: `say_word:${st.id}:${encodeURIComponent(c.en)}` },
            { text: '🔀 Другие слова', callback_data: `refresh_cards:${st.id}:0` }
          ],
          [
            { text: '🔤 5 слов урока', callback_data: `student_words:${st.id}` }
          ],
          [{ text: submitBtnLabel, callback_data: `student_hw_done:${lastLs?.id || ''}` }]
        ];
        if (query.message) {
          await bot.editMessageText(cardHtml, {
            chat_id: chatId,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: kb }
          }).catch(() => {
            return sendCleanMessage(chatId, cardHtml, { reply_markup: { inline_keyboard: kb } });
          });
        } else {
          await sendCleanMessage(chatId, cardHtml, { reply_markup: { inline_keyboard: kb } });
        }
      } else {
        // Show front of card (edit in place even after card_known so old button cannot be spammed!)
        const safeEn = escapeHtmlBot(c.en);
        const safeIpa = escapeHtmlBot(c.ipa || '');
        const cardHtml = `${knownBanner}🃏 <b>Флеш-карточка ${idx + 1} из ${cards.length}:</b>\n\n🇬🇧 <b>${safeEn}</b> ${safeIpa}\n\n<i>Вспомни перевод про себя, а затем нажми кнопку ниже!</i> 👇`;
        const kb = [
          [{ text: '👀 Перевернуть карточку', callback_data: `flip_card:${st.id}:${idx}` }],
          [
            { text: '➡️ Следующая', callback_data: `student_flashcards:${st.id}:${(idx + 1) % cards.length}` },
            { text: '🔀 Другие слова', callback_data: `refresh_cards:${st.id}:0` }
          ],
          [
            { text: '🔤 5 слов урока', callback_data: `student_words:${st.id}` }
          ],
          [{ text: submitBtnLabel, callback_data: `student_hw_done:${lastLs?.id || ''}` }]
        ];
        if (query.message) {
          await bot.editMessageText(cardHtml, {
            chat_id: chatId,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: kb }
          }).catch(() => {
            return sendCleanMessage(chatId, cardHtml, { reply_markup: { inline_keyboard: kb } });
          });
        } else {
          await sendCleanMessage(chatId, cardHtml, { reply_markup: { inline_keyboard: kb } });
        }
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('say_word:')) {
    const parts = data.split(':');
    const word = decodeURIComponent(parts[2] || '');
    await bot.answerCallbackQuery(query.id, { text: `🔊 Озвучиваю: ${word}` });
    await sendTtsAudio(chatId, word, word, `🔊 Произношение: ${word}`);
  } else if (data && (data.startsWith('student_vocab_bank:') || data === 'student_vocab_bank')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) {
        const pFound = await findParentByTgChatId(chatId);
        st = pFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      const streakInfo = getStudentStreakReadOnly(st);

      await bot.answerCallbackQuery(query.id, { text: `📚 Открываю словарик ${actor.name}...` });
      const bank = await getStudentVocabularyBank(st);

      let text = `📚 *ПЕРСОНАЛЬНЫЙ СЛОВАРЬ: ${actor.name.toUpperCase()}*\n`;
      text += `🔥 Ударный режим: *${streakInfo.streak} дн. подряд* ${streakInfo.alreadyActiveToday ? '✅' : '⚡'}\n`;
      text += `🎯 Всего слов в копилке: *${bank.length}*\n\n`;

      if (bank.length === 0) {
        text += `_Словарик пока формируется. Слова с твоих уроков и карточек будут автоматически сохраняться сюда!_\n\n`;
      } else {
        text += `*Слова из твоих последних занятий:*\n`;
        const slice = bank.slice(0, 12);
        slice.forEach((item, i) => {
          const ipaPart = item.ipa ? ` [${item.ipa}]` : '';
          const trPart = item.translation ? ` — ${item.translation}` : '';
          text += `${i + 1}. *${item.word}*${ipaPart}${trPart}\n`;
        });
        if (bank.length > 12) {
          text += `_...и ещё ${bank.length - 12} слов в твоей базе!_\n`;
        }
        text += `\n💡 _Совет: тренируй слова во флеш-карточках каждый день, чтобы поддерживать огонёк 🔥!_`;
      }

      const kb = [
        [{ text: '🃏 Тренировать флеш-карточки', callback_data: `student_flashcards:${st.id}:0` }],
        [{ text: '📝 Тестик по словам', callback_data: `student_poll_quiz:${st.id}` }],
        [{ text: '🔤 5 новых слов урока', callback_data: `student_words:${st.id}` }],
        [{ text: '🔥 Мой ударный режим (Streak)', callback_data: `student_streak_info:${st.id}` }]
      ];

      await sendCleanMessage(chatId, text, { reply_markup: { inline_keyboard: kb } });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true }).catch(() => {});
    }
  } else if (data && (data.startsWith('student_streak_info:') || data === 'student_streak_info')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      const streakInfo = getStudentStreakReadOnly(st);
      const shields = typeof streakInfo.shields === 'number' ? streakInfo.shields : 1;

      await bot.answerCallbackQuery(query.id, { text: `🔥 Стрик: ${streakInfo.streak} | 🛡️ Щиты: ${shields}/3` });

      let text = `🔥 *УДАРНЫЙ РЕЖИМ (STREAK): ${actor.name.toUpperCase()}* 🔥\n\n`;
      text += `🏆 Твоя серия активности: *${streakInfo.streak} подряд*!\n`;
      text += `🛡️ *Щиты заморозки стрика:* *${shields} из 3* (${'🛡️'.repeat(shields)}${'⚪'.repeat(Math.max(0, 3 - shields))})\n`;
      text += `⚡ Статус на сегодня: *${streakInfo.alreadyActiveToday ? '✅ Огонёк уже горит и защищён!' : '⏳ Чтобы зажечь огонёк сегодня, пройди практику (тест, 5+ карточек, ролевку или пришли фото ДЗ)!'}*\n\n`;
      text += `💡 *Как работают Стрик и Щит заморозки:*\n`;
      text += `• Занимайся и сдавай ДЗ к каждому уроку — между занятиями огонёк держится до *7 дней* (щиты не сгорают!).\n`;
      text += `• Если пропустишь больше недели — твой *🛡️ Щит заморозки* автоматически спасёт серию от сгорания!\n`;
      text += `• Каждые *5 занятий/ДЗ подряд* ты получаешь *+1 новый 🛡️ Щит* (максимум 3 щита в запасе).\n\n`;
      text += `👇 Закрепи свой результат на сегодня:`;

      const kb = [
        [{ text: '📖 Правило урока', callback_data: `student_grammar_rule:${st.id}` }, { text: '🎤 Голосовой челлендж', callback_data: `student_voice_challenge:${st.id}` }],
        [{ text: '📚 Мой словарик', callback_data: `student_vocab_bank:${st.id}` }, { text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${st.id}:0` }],
        [{ text: `🛡️ Все нововведения и Щит (${shields}🛡️)`, callback_data: `student_innovations:${st.id}` }, { text: '🏆 Паспорт прогресса', callback_data: `student_milestone_card:${st.id}` }]
      ];

      await sendCleanMessage(chatId, text, { reply_markup: { inline_keyboard: kb } });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true }).catch(() => {});
    }
  } else if (data && (data.startsWith('student_innovations:') || data === 'student_innovations')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: '🛡️ Открываю гид по нововведениям и Щиту!' });
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const msgText = buildStudentInnovationsAndShieldMessage(st, actor);
      await sendCleanMessage(chatId, msgText, { reply_markup: buildStudentKeyboard(st, lastLs, chatId) });
      await bot.sendMessage(ADMIN_CHAT_ID, `👀 *${actor.displayLabel}* открыл(а) раздел *«🛡️ Нововведения и Щит заморозки»*!`, { parse_mode: 'Markdown' }).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('student_milestone_card:') || data.startsWith('parent_milestone_card:') || data.startsWith('teacher_milestone_card:'))) {
    const studentId = data.split(':')[1];
    const isParent = data.startsWith('parent_milestone_card:');
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) {
        const pFound = await findParentByTgChatId(chatId);
        st = pFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: '🏆 Рисую PNG-Паспорт прогресса и достижений...' });
      const [passportText, pngBuffer] = await Promise.all([
        buildMilestonePassportReport(st, actor, isParent),
        generateMilestonePassportPng(st, actor).catch(() => null)
      ]);
      if (pngBuffer) {
        await bot.sendPhoto(chatId, pngBuffer, {
          caption: `🏆 *Паспорт прогресса: ${actor.fullName || st.name}*`,
          parse_mode: 'Markdown'
        }, { filename: 'passport.png', contentType: 'image/png' }).catch(() => {});
      }
      const kb = isParent
        ? [[{ text: '📊 Полный отчёт об успеваемости', callback_data: `parent_req_report:${st.id}` }]]
        : [
            [{ text: '📖 Правило урока', callback_data: `student_grammar_rule:${st.id}` }, { text: '🎭 Мини-ролевка', callback_data: `student_roleplay:${st.id}` }],
            [{ text: '🛡️ Про Щит и нововведения', callback_data: `student_innovations:${st.id}` }]
          ];
      await sendCleanMessage(chatId, passportText, { reply_markup: { inline_keyboard: kb } });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data === 'teacher_broadcast_innovations' || (data && data.startsWith('teacher_send_innovations:'))) {
    const targetStId = data.includes(':') ? data.split(':')[1] : null;
    try {
      await bot.answerCallbackQuery(query.id, { text: '🛡️ Отправляю рассказ про нововведения ученикам и родителям...' });
      const targetSt = targetStId ? (await db.from('students').select('*').eq('id', targetStId).maybeSingle()).data : null;
      const sentStudents = await broadcastInnovationsToStudents(targetSt);
      const sentParents = await broadcastInnovationsToParents(targetSt);
      const allSent = [...sentStudents, ...sentParents];
      if (allSent.length > 0) {
        await bot.sendMessage(chatId, `✅ *Уведомления о нововведениях, принципе ДЗ и 🛡️ Щите отправлены:*\n• ${allSent.join('\n• ')}`, { parse_mode: 'Markdown' });
      } else {
        await bot.sendMessage(chatId, '⚠️ Не найдено привязанных Telegram ID учеников или родителей.');
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('student_voice_challenge:') || data === 'student_voice_challenge')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: `🎤 Готовлю голосовой челлендж для ${actor.name}...` });
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const materialsText = extractAllLessonMaterials(lastLs, st);

      const vcPrompt = `Ты — весёлый преподаватель английского для ${actor.name} (${st.grade || '4-6 класс'}).
Тема урока: "${lastLs?.topic || 'English'}".
Материалы урока:
"""
${materialsText.slice(0, 3000)}
"""
Составь ровно 3 коротких, простых и живых английских предложения по теме урока, которые ребёнок сможет легко прочитать вслух за 15 секунд в голосовом сообщении.
Формат ответа (СТРОГО без звёздочек **):
🎤 ГОЛОСОВОЙ ЧЕЛЛЕНДЖ НА 15 СЕКУНД (+15 XP)
Прочитай вслух эти 3 предложения и пришли мне голосовое сообщение:

1. [Английское предложение 1] — [Перевод на русский]
2. [Английское предложение 2] — [Перевод на русский]
3. [Английское предложение 3] — [Перевод на русский]

💡 Подсказка по произношению: [1 короткая дружелюбная подсказка, как прочитать сложные слова]
👇 Зажми микрофон в Telegram, прочитай эти 3 фразы и отправь мне!`;

      const vcRes = await executeFunctionCall('generate_lesson_plan', { prompt: vcPrompt });
      const isPerfTopic = /present perfect/i.test(lastLs?.topic || '');
      const vcFallback = isPerfTopic
        ? `🎤 ГОЛОСОВОЙ ЧЕЛЛЕНДЖ НА 15 СЕКУНД (+15 XP)\n\nПрочитай вслух и пришли голосовое сообщение:\n1. I have already done my homework. — Я уже сделал домашнее задание.\n2. She has just found a new clue. — Она только что нашла новую улику.\n3. Have you ever seen a dragon? — Ты когда-нибудь видел дракона?`
        : `🎤 ГОЛОСОВОЙ ЧЕЛЛЕНДЖ НА 15 СЕКУНД (+15 XP)\n\nПрочитай вслух и пришли голосовое сообщение:\n1. I usually do my homework after school. — Я обычно делаю домашку после школы.\n2. She tidies her room every day. — Она убирает свою комнату каждый день.\n3. Do you help your parents at home? — Ты помогаешь родителям дома?`;
      const vcText = vcRes.generated_plan || vcFallback;

      const engLines = [];
      for (const line of vcText.split('\n')) {
        const m = line.match(/^\s*[1-3][.)]\s*([A-Za-z][A-Za-z0-9\s',?!.’-]{3,90})/);
        if (m && m[1]) engLines.push(m[1].trim());
      }

      activeVoiceChallenges.set(String(chatId), {
        studentId: st.id,
        lessonId: lastLs?.id || null,
        topic: lastLs?.topic || 'English',
        challengeText: vcText,
        sentences: engLines,
        createdAt: Date.now()
      });
      schedulePersistBotSessions();

      await sendCleanMessage(chatId, vcText);
      if (engLines.length > 0) {
        await sendTtsAudio(chatId, engLines.join('. '), `Speaking Challenge: ${actor.name}`, '🔊 Сначала послушай, как звучат эти 3 фразы, а затем запиши своё голосовое!');
      }
      await sendCleanMessage(ADMIN_CHAT_ID, `🎤 [Копия для преподавателя]: ${actor.displayLabel} запустил(а) Голосовой челлендж на 15 секунд:\n\n${vcText}`).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('student_roleplay:') || data === 'student_roleplay')) {
    const studentId = data.includes(':') ? data.split(':')[1] : null;
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });

      const actor = resolveStudentActor(st, chatId, query.from);
      await bot.answerCallbackQuery(query.id, { text: `🎭 Запускаю мини-ролевку для ${actor.name}...` });
      const doss = parseStudentDossierBot(st);
      const lastLs = await getLatestLessonWithMaterials(st.id);

      const rpPrompt = `Ты — харизматичный персонаж из вселенной интересов ученика ${actor.name} (${st.grade || 'школьник'}): "${doss.interests || 'путешествия и приключения'}".
Тема урока: "${lastLs?.topic || 'English'}".
Придумай весёлую, короткую 3-ходовую мини-ролевку на английском (всего 2 минуты!).
Начни игру:
1. Назови себя (например, торговец из Skyrim / капитан корабля Spore / герой фильма) — 1 короткая строка на русском.
2. Скажи 1 простую, живую реплику по-английски (используя лексику/грамматику темы "${lastLs?.topic || 'English'}"), и задай ${actor.name} простой вопрос, чтобы он(а) ответил(а) в ответ текстом или голосом!
3. Подскажи 2-3 полезных английских слова в скобках, если нужно.
СТРОГО: без звёздочек **! Отдельной последней строкой напиши строго: EN_LINE: <только английская фраза персонажа для озвучки>`;

      const rpRes = await executeFunctionCall('generate_lesson_plan', { prompt: rpPrompt });
      const isPerfRp = /present perfect/i.test(lastLs?.topic || '');
      const rpFallback = isPerfRp
        ? `🎭 Привет, ${actor.name}! Я торговец артефактами!\nHello, traveler! Have you ever seen a magic dragon?\nEN_LINE: Hello, traveler! Have you ever seen a magic dragon?`
        : `🎭 Привет, ${actor.name}! Я твой друг-путешественник!\nHi! What do you usually do in the morning before school?\nEN_LINE: Hi! What do you usually do in the morning before school?`;
      let rpRaw = rpRes?.generated_plan || rpFallback;
      const enMatch = rpRaw.match(/EN_LINE:\s*(.+)$/m);
      const enPhrase = enMatch ? enMatch[1].trim() : '';
      const cleanRp = rpRaw.replace(/EN_LINE:.*$/m, '').trim();

      activeRoleplaySessions.set(String(chatId), {
        studentId: st.id,
        lessonId: lastLs?.id || null,
        topic: lastLs?.topic || 'English',
        interests: doss.interests || 'приключения',
        turn: 1,
        history: [`AI: ${cleanRp}`],
        createdAt: Date.now()
      });
      schedulePersistBotSessions();

      await sendCleanMessage(chatId, `🎭 *МИНИ-РОЛЕВКА (Ход 1 из 3 • +15 XP)*\n\n${cleanRp}\n\n💬 _Ответь персонажу по-английски (текстом или голосовым сообщением)!_`);
      if (enPhrase) {
        await sendTtsAudio(chatId, enPhrase, 'Roleplay', '🔊 Послушай реплику персонажа');
      }
      await sendCleanMessage(ADMIN_CHAT_ID, `🎭 [Копия для преподавателя]: ${actor.displayLabel} начал(а) 3-ходовую Мини-ролевку:\n\n${cleanRp}`).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('teacher_lesson_warmup:')) {
    const stId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', stId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: `📋 Готовлю 5-минутку для ${st.name}...` });
      const doss = parseStudentDossierBot(st);
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const warmupPrompt = `Составь идеальную 5-минутную разминку (Warm-up) для начала урока с учеником ${st.name} (${st.grade || ''}).
Интересы: ${doss.interests || 'общие'}.
Прошлая тема: ${lastLs?.topic || 'English'}.
Ошибки из досье и ДЗ: ${doss.errors || 'нет'} | ${extractHwWarmupErrorsFromDossier(doss) || ''}.
Дай:
1. 2 живых Speaking-вопроса по интересам на разогрев.
2. 3 коротких предложения-ловушки на исправление/перевод по его прошлым ошибкам (с ключами в скобках).
Без звёздочек **!`;
      const res = await executeFunctionCall('generate_lesson_plan', { prompt: warmupPrompt });
      await sendCleanMessage(chatId, `📋 *5-МИНУТНАЯ РАЗМИНКА НА УРОК (${st.name}):*\n\n${res?.generated_plan || 'Повторите прошлые ошибки и слова урока.'}`);
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('debrief_send_all:') || data.startsWith('debrief_send_st:'))) {
    const sendParentToo = data.startsWith('debrief_send_all:');
    const lsId = data.split(':')[1];
    try {
      const { data: ls } = await db.from('lessons').select('*').eq('id', lsId).maybeSingle();
      if (!ls) return bot.answerCallbackQuery(query.id, { text: 'Урок не найден', show_alert: true });
      const { data: st } = await db.from('students').select('*').eq('id', ls.student_id).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: '🚀 Отправляю в Telegram...' });
      const stRes = await sendHomeworkToStudentBot(st, ls);
      let pNote = '';
      if (sendParentToo) {
        const pRes = await sendParentLessonReportBot(st, ls);
        pNote = pRes.sent ? '\n✅ Отчёт родителю отправлен!' : `\n⚠️ Родителю не отправлено (${pRes.reason})`;
      }
      await bot.sendMessage(chatId, `${stRes.sent ? `✅ ДЗ успешно отправлено ученику *${st.name}*!` : `⚠️ Ученику не отправлено (${stRes.reason})`}${pNote}`, { parse_mode: 'Markdown' });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data === 'teacher_all_students_overview') {
    try {
      await bot.answerCallbackQuery(query.id, { text: '📊 Загружаю сводку...' });
      const overview = await buildAllStudentsProgressOverview();
      await sendCleanMessage(chatId, overview.text, { reply_markup: { inline_keyboard: overview.kb } });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('teacher_nudge_st:')) {
    const stId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', stId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      const res = await nudgeStudentAboutHomework(st, true);
      if (res.sent) {
        await bot.answerCallbackQuery(query.id, { text: `🔔 Напоминание отправлено ${st.name}!` });
        await bot.sendMessage(chatId, `🔔 Дружелюбное напоминание про 15-минутное ДЗ («${res.topic}», сейчас выполнено: ${res.pct}%) отправлено ученику *${st.name}*!`, { parse_mode: 'Markdown' });
      } else {
        await bot.answerCallbackQuery(query.id, { text: `Не удалось: ${res.reason}`, show_alert: true });
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('send_parsed_rep:')) {
    const parts = data.split(':');
    const stId = parts[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', stId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      const doss = parseStudentDossierBot(st);
      if (!doss.parentTgId) {
        return bot.answerCallbackQuery(query.id, { text: 'Родитель ещё не подключён к боту!', show_alert: true });
      }
      await bot.answerCallbackQuery(query.id, { text: '👨‍👩‍👧 Отправляю отчёт родителю...' });
      const repText = query.message?.text || '';
      const repMatch = repText.match(/👨‍👩‍👧 \*Отчёт для родителей:\*\n([\s\S]*)/);
      const toSend = repMatch ? repMatch[1].trim() : repText;

      // [FIX] parentTgId может быть списком через запятую — отправляем каждому родителю отдельно
      const parentIds = String(doss.parentTgId).split(',').map(s => s.trim()).filter(Boolean);
      for (const pid of parentIds) {
        await bot.sendMessage(pid, toSend, {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [{ text: '📚 Посмотреть текущее ДЗ ребёнка', callback_data: `parent_view_hw:${st.id}` }]
            ]
          }
        }).catch(() => bot.sendMessage(pid, toSend));
      }

      await bot.sendMessage(chatId, `✅ Отчёт успешно доставлен родителю ученика *${st.name}* в Telegram!`, { parse_mode: 'Markdown' });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }

  } else if (data === 'student_quiz') {
    try {
      const pFound = await findParentByTgChatId(chatId);
      if (pFound) {
        const pGreeting = getParentGreetingBot(pFound.student, pFound.dossier, chatId);
        return bot.sendMessage(chatId, `${pGreeting} Вы находитесь в режиме *Родителя* ученика *${pFound.student.name}*. Используйте кнопки дневника для родителей:`, {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: buildParentKeyboard(pFound.student.id)
          }
        });
      }
      const found = await findStudentByTgChatId(chatId);
      if (!found) return bot.answerCallbackQuery(query.id, { text: 'Профиль ученика не найден', show_alert: true });
      const st = found.student;
      const doss = found.dossier;
      await bot.answerCallbackQuery(query.id, { text: '🎯 Готовлю персональный мини-квиз...' });
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const quizPrompt = `Ты — дружелюбный игровой ИИ-тренер по английскому для ученика ${st.name} (${st.grade || ''}).\nСловарь ученика: ${doss.vocab || 'общая лексика по уровню'}.\nТипичные ошибки: ${doss.errors || 'грамматика времени'}.\nИнтересы: ${doss.interests || 'игры, фильмы, путешествия'}.\nПоследняя тема: ${lastLs?.topic || 'English practice'}.\n\nСоставь КОМПАКТНЫЙ (до 800 символов) увлекательный мини-квиз из 3 коротких вопросов (1: выбрать правильный вариант A/B/C, 2: вставить пропущенное слово в предложение по интересам ученика, 3: перевести короткую фразу на английский). НЕ пиши ответы сразу! Скажи ученику: "Напиши ответы 1, 2, 3 в ответном сообщении (или скажи голосом!), и я сразу проверю!"`;
      const planRes = await executeFunctionCall('generate_lesson_plan', { prompt: quizPrompt });
      const quizText = planRes.generated_plan || '1. Choose: I (was/were) happy yesterday.\n2. Translate: Я люблю путешествовать.\n3. Make a sentence with your favourite hobby!';
      activeStudentQuizzes.set(String(chatId), { quizText, studentName: st.name, studentId: st.id, lessonId: lastLs?.id || '', createdAt: Date.now() });
      schedulePersistBotSessions();
      await bot.sendMessage(chatId, `🎯 *Мини-тренажёр слов (${st.name}):*\n\n${quizText}`, { parse_mode: 'Markdown' }).catch(() => bot.sendMessage(chatId, quizText));
      await sendCleanMessage(ADMIN_CHAT_ID, `👀 [Копия для преподавателя — ${st.name} открыл(а) «🎯 Мини-тренажёр слов»]:\n\n${quizText}`).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('student_school_hw:')) {
    const studentId = data.split(':')[1];
    try {
      let st = null;
      if (studentId) {
        const { data: sData } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
        st = sData;
      }
      if (!st) {
        const found = await findStudentByTgChatId(chatId);
        st = found?.student;
      }
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Профиль не найден', show_alert: true });
      const studentName = query.from?.first_name || st.name;
      activeSchoolHwRequests.set(String(chatId), { studentId: st.id, studentName, timestamp: Date.now() });
      await bot.answerCallbackQuery(query.id, { text: '🎒 Жду фото или текст школьного задания!' });
      const promptMsg = `🎒 *Помощь со школьным ДЗ (${studentName}):*\n\nСфотографируй страницу учебника или свою тетрадь (или просто напиши текст упражнения) прямо сюда в чат 📸✏️.\n\nЯ сразу проверю написанное, понятно объясню школьное правило и помогу разобраться с каждым пунктом! _(Наше репетиторское ДЗ по карточке при этом считается отдельно)_ 😊`;
      await bot.sendMessage(chatId, promptMsg, { parse_mode: 'Markdown' });
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && (data.startsWith('approve_shw:') || data.startsWith('reject_shw:') || data.startsWith('defer_shw:'))) {
    const parts = data.split(':');
    const action = parts[0];
    const reqId = parts[1];
    const req = pendingSchoolHwApprovals.get(reqId);
    if (!req) return bot.answerCallbackQuery(query.id, { text: 'Запрос устарел или уже обработан', show_alert: true });
    pendingSchoolHwApprovals.delete(reqId);

    if (action === 'reject_shw') {
      await bot.answerCallbackQuery(query.id, { text: '❌ Отклонено' });
      await bot.editMessageReplyMarkup({ inline_keyboard: [[{ text: '❌ Отклонено (решать самостоятельно)', callback_data: 'noop' }]] }, { chat_id: chatId, message_id: query.message.message_id }).catch(() => {});
      await bot.sendMessage(req.chatId, `💡 *Привет, ${req.studentName}!* Игорь посмотрел твоё школьное задание и предлагает сначала попробовать решить его самостоятельно по правилам в тетрадке. Попробуй сам(а), а если останутся вопросы — запиши их, и мы разберём их на уроке! 💪`, { parse_mode: 'Markdown' }).catch(() => {});
      return;
    }

    if (action === 'defer_shw') {
      await bot.answerCallbackQuery(query.id, { text: '👨‍🏫 Разберём на уроке' });
      await bot.editMessageReplyMarkup({ inline_keyboard: [[{ text: '👨‍🏫 Перенесено на урок', callback_data: 'noop' }]] }, { chat_id: chatId, message_id: query.message.message_id }).catch(() => {});
      await bot.sendMessage(req.chatId, `📌 *Отличный вопрос, ${req.studentName}!* Игорь посмотрел задание — тема важная, поэтому мы подробно разберём её прямо на нашем уроке! 👍`, { parse_mode: 'Markdown' }).catch(() => {});
      return;
    }

    if (action === 'approve_shw') {
      await bot.answerCallbackQuery(query.id, { text: '✅ Одобрено! Подгружаю академическое правило...' });
      await bot.editMessageReplyMarkup({ inline_keyboard: [[{ text: '✅ Одобрено (ИИ объяснил правила)', callback_data: 'noop' }]] }, { chat_id: chatId, message_id: query.message.message_id }).catch(() => {});

      const shwAcademic = await fetchAcademicGrammarReference(`${req.text || ''} ${req.caption || ''}`).catch(() => null);
      const explainPrompt = `Ты — добрый, понятный и первоклассный преподаватель английского языка для ученика ${req.studentName} (${req.student.grade || '6 класс'}).
Ученик попросил помочь со ШКОЛЬНЫМ домашним заданием.
Преподаватель Игорь посмотрел задание и разрешил объяснить.
ЗАДАНИЕ УЧЕНИКА:
"${req.text || req.caption || 'Школьное упражнение'}"
${shwAcademic ? `\nАКАДЕМИЧЕСКАЯ СПРАВКА (${shwAcademic.sourceName}):\n"""\n${shwAcademic.excerpt.slice(0, 2000)}\n"""\nОпирайся на это полное правило, объясняя тему ребёнку!\n` : ''}
ТВОЯ ЗАДАЧА:
Объясни ученику всё максимально наглядно, полно, просто и поддерживающе:
1. 💡 В чём суть задания и перевод (если есть незнакомые слова).
2. 📖 Полное правило простыми словами (на русском): все случаи употребления, формулы (+ / - / ?), исключения и подсказки-маркеры (почему именно это время/форма/артикль, а не другое).
3. ✏️ Пошаговый разбор и готовое решение каждого пункта с кратким объяснением в скобках.
4. 🎯 Лайфхак или совет, как легко запомнить это правило.

Пиши дружелюбно (обращайся на "ты"), без заумных терминов, используй эмодзи для наглядности.
КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО использовать звездочки markdown (** или *)! Пиши чистый текст без звездочек!`;

      let explanation = '';
      if (req.photoFileId || req.photoUrl) {
        try {
          const pLink = req.photoFileId ? await bot.getFileLink(req.photoFileId) : req.photoUrl;
          let imgPayload = pLink;
          const pRes = await fetch(pLink);
          if (pRes.ok) {
            const pBuf = await pRes.arrayBuffer();
            imgPayload = `data:image/jpeg;base64,${Buffer.from(pBuf).toString('base64')}`;
          }
          const visionPrompt = explainPrompt + '\n\nВАЖНО: К сообщению приложено ФОТО школьного задания/тетрадки ученика! Внимательно прочитай ВСЁ, что написано на фото (рукописный или печатный текст), проверь каждую строчку, похвали за правильное, разбери каждую ошибку и напиши правильный вариант!';
          const vReply = await askAI(visionPrompt, '', [imgPayload], true, true, null, true);
          if (vReply && !/Не удалось получить ответ/i.test(vReply)) explanation = vReply;
        } catch (vErr) {
          console.error('approve_shw Vision error:', vErr.message);
        }
      }
      if (!explanation) {
        const planRes = await executeFunctionCall('generate_lesson_plan', { prompt: explainPrompt });
        explanation = planRes.generated_plan || 'Не удалось составить разбор.';
      }
      if (shwAcademic) explanation += `\n\n📚 Источник правила: ${shwAcademic.sourceName}`;

      const studentMsg = `🎓 *Игорь одобрил разбор твоего школьного задания!* 🌟\n\n${explanation}\n\n_Если что-то осталось непонятным — напиши мне, разберём подробнее!_ 💪`;
      await sendCleanMessage(req.chatId, studentMsg);

      const adminCopy = `👀 *[Копия ответа ученику ${req.studentName} по школьному ДЗ${shwAcademic ? ` • 🌐 ${shwAcademic.sourceName}` : ''}]:*\n\n${explanation}`;
      await sendCleanMessage(ADMIN_CHAT_ID, adminCopy);
      return;
    }
  } else if (data === 'student_my_hw') {
    try {
      const pFound = await findParentByTgChatId(chatId);
      if (pFound) {
        const pGreeting = getParentGreetingBot(pFound.student, pFound.dossier, chatId);
        return bot.sendMessage(chatId, `${pGreeting} Вы находитесь в режиме *Родителя* ученика *${pFound.student.name}*. Используйте кнопки дневника для родителей:`, {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: buildParentKeyboard(pFound.student.id)
          }
        });
      }
      const found = await findStudentByTgChatId(chatId);
      if (!found) {
        return bot.answerCallbackQuery(query.id, { text: 'Профиль ученика не найден', show_alert: true });
      }
      const st = found.student;
      const lastLs = await getLatestLessonWithMaterials(st.id);
      await bot.answerCallbackQuery(query.id, { text: '📚 Загружаю домашнее задание...' });
      if (!lastLs || !lastLs.homework) {
        return bot.sendMessage(chatId, `🎉 *${st.name}*, сейчас активного домашнего задания нет! Отдыхай или повтори слова прошлых уроков 🇬🇧`, { parse_mode: 'Markdown' });
      }
      await sendHomeworkToStudentBot(st, lastLs, false);
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
    } else if (data && data.startsWith('student_hw_done:')) {
    const lessonId = data.split(':')[1];
    try {
      let ls = null;
      if (lessonId) {
        const { data: lsRow } = await db.from('lessons').select('*, students(*)').eq('id', lessonId).maybeSingle();
        ls = lsRow;
      }
      let st = ls?.students;
      if (!st) {
        const sFound = await findStudentByTgChatId(chatId);
        st = sFound?.student;
        if (st && !ls) ls = await getLatestLessonWithMaterials(st.id);
      }
      const stName = st?.name || 'Ученик';
      const actor = resolveStudentActor(st, chatId, query.from);
      const hwStatus = getHwCompletionSummary(st, ls, chatId, query.from);
      const actorLabel = actor.shortName || st?.name || 'Ученик';

      const doneTag = actor.tagKey ? `[ДЗ_СДАНО_${actor.tagKey}]` : '[ДЗ_СДАНО]';
      const checkedTag = actor.tagKey ? `[ДЗ_ПРОВЕРЕНО_${actor.tagKey}]` : '[ДЗ_ПРОВЕРЕНО]';
      const isAlreadySubmitted = hwStatus.hasNotebookPhoto && ((ls?.homework || '').includes(doneTag) || (ls?.homework || '').includes(checkedTag) || (ls?.homework || '').includes('[ДЗ_ПРОВЕРЕНО]'));

      if (isAlreadySubmitted && hwStatus.canSubmit) {
        await bot.answerCallbackQuery(query.id, { text: '✅ Твоё ДЗ и фото тетрадки уже приняты!' });
        return bot.sendMessage(chatId, `👍 *Отлично, ${actorLabel}!* Твоё письменное задание по фото уже проверено ботом и отправлено Игорю. Если хочешь прислать ещё одно фото тетрадки — просто отправь его в чат!`, { parse_mode: 'Markdown' });
      }

      // ЖЁСТКИЙ КОНТРОЛЬ (75% + ОБЯЗАТЕЛЬНОЕ ФОТО ТЕТРАДКИ):
      // Независимо от того, сколько кнопок (5 слов, тестик, флеш-карточки, игра) нажал ребёнок,
      // без присланного и проверенного ботом ФОТО рукописного ДЗ в тетради сдать ДЗ НЕЛЬЗЯ!
      if (!hwStatus.canSubmit) {
        const alertText = !hwStatus.hasNotebookPhoto
          ? `🔒 Без 📸 ФОТО письменного ДЗ в тетради сдать нельзя (сейчас ${hwStatus.pct}%)! Перепиши задание в тетрадь и пришли фото.`
          : `🔒 Пока выполнено ${hwStatus.pct}% из 75%! Доделай оставшиеся пункты.`;
        await bot.answerCallbackQuery(query.id, {
          text: alertText,
          show_alert: true
        });

        const gateMsg = `🔒 *Кнопка «Я сделал(а) ДЗ» пока закрыта (${actorLabel}) — готовность ${hwStatus.pct}% из 75%*\n\n` +
          `⚠️ *Главное правило:* даже если пройти все кнопки со словами и тестами (они дают максимум 60%), сдать ДЗ можно *ТОЛЬКО после того, как ты письменно выполнишь задание с PNG-карточки в тетради и пришлёшь сюда 📸 ФОТО своей тетрадки!*\n\n` +
          `✅ *Что ты уже сделал(а):*\n• ${hwStatus.doneText}\n\n` +
          `⏳ *Что обязательно нужно сделать сейчас:*\n• ${hwStatus.leftText}\n\n` +
          `📸 *Сфотографируй свою тетрадку с выполненным письменным упражнением и отправь фото прямо сюда в чат* — я проверю его, дам обратную связь, и кнопка сдачи ДЗ сразу откроется! 🚀`;

        const kbMarkup = st ? buildStudentKeyboard(st, ls, chatId, query.from) : undefined;
        await bot.sendMessage(chatId, gateMsg, { parse_mode: 'Markdown', reply_markup: kbMarkup }).catch(() => bot.sendMessage(chatId, gateMsg));

        const groupExtra = hwStatus.groupBreakdownText ? `\n\n${hwStatus.groupBreakdownText}` : '';
        await sendCleanMessage(ADMIN_CHAT_ID,
          `🔒 [Контроль обязательного фото ДЗ] ${actor.displayLabel} нажал(а) кнопку «Сдать ДЗ», но ${!hwStatus.hasNotebookPhoto ? 'ЕЩЁ НЕ ПРИСЛАЛ(А) 📸 ФОТО ТЕТРАДКИ' : `набрано ${hwStatus.pct}% из 75%`} (текущий прогресс по кнопкам: ${hwStatus.pct}%).\n` +
          `Бот заблокировал нажатие и потребовал прислать фото рукописного ДЗ в тетради!\n\n` +
          `✅ Сделано:\n• ${hwStatus.doneText}\n` +
          `⏳ Осталось:\n• ${hwStatus.leftText}${groupExtra}`
        ).catch(() => {});
        return;
      }

      // Ученик прислал фото тетрадки (проверено ботом) И набрал >= 75% -> официально засчитываем сдачу ДЗ и +1 к серии ДЗ!
      const submissionSaved = !!ls && await markHwTagForActor(ls, 'СДАНО', actor);
      if (!submissionSaved) {
        await bot.answerCallbackQuery(query.id, { text: 'Не удалось надёжно записать сдачу. Попробуй ещё раз позже.', show_alert: true });
        await sendCleanMessage(ADMIN_CHAT_ID, `⚠️ [СДАЧА ДЗ НЕ ЗАПИСАЛАСЬ] ${actor.displayLabel}, урок «${ls?.topic || 'без темы'}». Прогресс не потерян, но статус сдачи нужно повторить.`).catch(() => {});
        return;
      }

      let newStreak = getActorStreakAndShieldsBot(st, null, actor).streak;
      let streakSaved = true;
      try {
        newStreak = st ? await incrementStudentStreakBot(st, actor, ls) : 1;
      } catch (streakError) {
        streakSaved = false;
        console.error('Official homework streak update failed:', streakError.message);
      }
      const totalXp = addStudentXp(st.id, ls?.id, query.from?.id || chatId, actor.name, 15, actor?.tagKey || '');

      await bot.answerCallbackQuery(query.id, { text: `🎉 Ура! Фото тетрадки проверено, ДЗ (${hwStatus.pct}%) официально сдано!` });

      const streakLine = streakSaved
        ? `🔥 *Твой ударный режим (Streak): ${newStreak} ДЗ подряд! (+15 XP, всего ${totalXp} XP)* 🏆\n`
        : `⭐ *Начислено +15 XP (всего ${totalXp} XP).* Стрик временно не обновился — Игорь получил предупреждение.\n`;
      const congratsMsg = `🎉 *Ура, ${actorLabel}! Твоё письменное задание по фото проверено и зачтено, а ДЗ выполнено на ${hwStatus.pct}% и официально принято!* ✅\n\n` +
        `✅ *Выполнено:*\n• ${hwStatus.doneText}\n\n` +
        streakLine +
        `Я уже отправил Игорю твоё фото тетрадки вместе с моей проверкой!`;

      await bot.sendMessage(chatId, congratsMsg, { parse_mode: 'Markdown' }).catch(() => bot.sendMessage(chatId, congratsMsg));

      const teacherDoneKb = [];
      if (ls?.id) teacherDoneKb.push([{ text: '✅ Подтвердить проверку ДЗ', callback_data: `lesson_hw_checked:${ls.id}` }]);
      if (st?.id) teacherDoneKb.push([{ text: `🎤 Ответить ученику (${actorLabel})`, callback_data: `teacher_reply_st:${st.id}` }]);

      const { cleanHw: rawCleanHw, cards: assignedCards } = extractAttachedCards(ls?.homework || '');
      const cleanAssignedHw = cleanHomeworkTextBot(rawCleanHw);
      const groupExtra = hwStatus.groupBreakdownText ? `\n\n${hwStatus.groupBreakdownText}` : '';

      // 1. Отправляем Игорю реальное ФОТО тетрадки ученика при нажатии кнопки «Я сделал(а) ДЗ!»
      if (hwStatus.photoFileId) {
        await bot.sendPhoto(ADMIN_CHAT_ID, hwStatus.photoFileId, {
          caption: `🎉 [ДЗ ОФИЦИАЛЬНО СДАНО: ${actor.displayLabel}]\n📸 Реальное фото письменного ДЗ ученика (проверено и зачтено ботом ✅)\n📊 Итоговая готовность: ${hwStatus.pct}% | 🔥 Стрик: ${newStreak}`
        }).catch(() => {});
      }
      // 2. Если есть PNG-карточка задания — прикладываем или напоминаем, и отправляем полную ОС бота + текст задания
      await sendCleanMessage(ADMIN_CHAT_ID,
        `🎉 [ДЗ СДАНО ≥75% + ФОТО ТЕТРАДКИ ЗАЧТЕНО] ${actor.displayLabel} нажал(а) «✅ Я сделал(а) ДЗ!» (${hwStatus.pct}%)\n\n` +
        `📌 Какое письменное ДЗ было задано:\n${(cleanAssignedHw || ls?.topic || 'Письменное упражнение по теме урока').slice(0, 700)}\n\n` +
        `✅ Что выполнено учеником:\n• ${hwStatus.doneText}\n\n` +
        `🤖 Обратная связь (ОС) бота по фото тетрадки:\n${hwStatus.photoFeedback || 'Письменное задание в тетради проверено и зачтено ботом.'}\n\n` +
        `⏳ Что осталось:\n• ${hwStatus.leftText}${groupExtra}`,
        { reply_markup: teacherDoneKb.length ? { inline_keyboard: teacherDoneKb } : undefined }
      ).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('teacher_invite_st:')) {
    const studentId = data.split(':')[1];
    try {
      const { data: st } = await db.from('students').select('*').eq('id', studentId).maybeSingle();
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      const botUser = BOT_USERNAME || (await bot.getMe().then(m => m.username).catch(() => ''));
      const link = `https://t.me/${botUser}?start=st_${st.id}`;
      const doss = parseStudentDossierBot(st);
      await bot.answerCallbackQuery(query.id, { text: '🔗 Ссылка привязки готова!' });
      const statusLine = doss.tgId ? `🟢 *Статус:* Уже подключён (${doss.tgUser || 'ID ' + doss.tgId})\n\n` : `⚪ *Статус:* Ещё не подключён к боту\n\n`;
      const msg = `🔗 *Привязка Telegram для ученика: ${st.name}*\n${statusLine}Перешли ученику это сообщение (или саму ссылку):\n\n\`\`\`\nПривет! Подключись, пожалуйста, к моему боту по английскому языку (нажми Start / Запустить) — туда будет приходить домашка, слова урока и напоминалки:\n${link}\n\`\`\``;
      await bot.sendMessage(chatId, msg, { parse_mode: 'Markdown' }).catch(() => bot.sendMessage(chatId, link));
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('teacher_send_hw:')) {
    const lessonId = data.split(':')[1];
    try {
      const { data: ls } = await db.from('lessons').select('*, students(*)').eq('id', lessonId).maybeSingle();
      const st = ls?.students;
      if (!st) return bot.answerCallbackQuery(query.id, { text: 'Ученик не найден', show_alert: true });
      if (!isChatAuthorizedForStudent(chatId, st)) return bot.answerCallbackQuery(query.id, { text: '🔒 Доступ к данным другого ученика запрещён', show_alert: true });
      const doss = parseStudentDossierBot(st);
      if (!doss.tgId) {
        const botUser = BOT_USERNAME || (await bot.getMe().then(m => m.username).catch(() => ''));
        const link = `https://t.me/${botUser}?start=st_${st.id}`;
        await bot.answerCallbackQuery(query.id, { text: 'Ученик ещё не привязан к боту!' });
        return bot.sendMessage(chatId, `⚠️ *${st.name}* ещё не нажал(а) Start в боте.\nСкинь ученику эту ссылку один раз:\n\`${link}\``, { parse_mode: 'Markdown' });
      }
      let targetLesson = ls;
      if (!targetLesson.homework) {
        const { data: prev } = await db.from('lessons').select('*').eq('student_id', st.id).eq('status', 'Проведен').order('date', { ascending: false }).limit(1).maybeSingle();
        if (prev && prev.homework) targetLesson = prev;
      }
      if (!targetLesson || !targetLesson.homework) {
        return bot.answerCallbackQuery(query.id, { text: 'У ученика пока не записано ДЗ!', show_alert: true });
      }
      const nextDateStr = ls.status === 'Запланирован' ? new Date(ls.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      const sendRes = await sendHomeworkToStudentBot(st, targetLesson, true, nextDateStr);
      if (sendRes.sent) {
        await bot.answerCallbackQuery(query.id, { text: `📨 ДЗ отправлено ${st.name}!` });
        await bot.sendMessage(chatId, `📨 Напоминание с домашним заданием успешно отправлено в личку *${st.name}*!`, { parse_mode: 'Markdown' });
      } else {
        await bot.answerCallbackQuery(query.id, { text: 'Ошибка отправки: ' + sendRes.reason, show_alert: true });
      }
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('lesson_hw_checked_actor:')) {
    const parts = data.split(':');
    const lessonId = parts[1];
    const actorCode = parts[2] || 'S';
    const tagKey = actorCode === 'A' ? 'АРИНА' : (actorCode === 'M' ? 'МАТВЕЙ' : '');
    const actor = tagKey ? { tagKey, name: tagKey === 'АРИНА' ? 'Арина' : 'Матвей', actorId: tagKey === 'АРИНА' ? '7739392171' : '8016114061' } : null;
    try {
      const { data: lesson, error: lessonError } = await db.from('lessons').select('*, students(*)').eq('id', lessonId).maybeSingle();
      if (lessonError) throw lessonError;
      if (!lesson) return bot.answerCallbackQuery(query.id, { text: 'Урок не найден', show_alert: true });
      if (!lesson.students) return bot.answerCallbackQuery(query.id, { text: 'Ученик для урока не найден', show_alert: true });
      const suffix = tagKey || 'ДЗ';
      const pendingFile = (lesson.homework || '').match(new RegExp(`\\[ФОТО_ОЖИДАЕТ_ФАЙЛ_${suffix}:([^\\]]+)\\]`))?.[1] || null;
      const photoSaved = await persistPhotoHwData(lesson, actor, pendingFile, '✅ Фото проверено Игорем вручную', { accepted: true });
      if (!photoSaved) return bot.answerCallbackQuery(query.id, { text: 'Фото не записалось в базу', show_alert: true });
      const dossier = lesson.students ? parseStudentDossierBot(lesson.students) : null;
      const studentTargetId = actor?.actorId || (dossier?.tgId || '').split(',').map(value => value.trim()).filter(Boolean)[0];
      const actorUser = studentTargetId ? { id: Number(studentTargetId), first_name: actor?.name || lesson.students?.name || 'Ученик' } : null;
      let hwStatus = getHwCompletionSummary(lesson.students, lesson, studentTargetId, actorUser);
      const progressSaved = await persistHwProgressPercent(lesson, hwStatus.pct, actor, lesson.students, { autoComplete: false });
      if (!progressSaved) {
        await bot.answerCallbackQuery(query.id, { text: 'Фото принято, но процент не записался в базу', show_alert: true });
        await bot.editMessageReplyMarkup({ inline_keyboard: [[{ text: '⚠️ Фото принято, прогресс требует проверки', callback_data: 'noop' }]] }, { chat_id: chatId, message_id: query.message.message_id }).catch(() => {});
        await bot.sendMessage(chatId, `⚠️ Фото ДЗ${actor?.name ? ' — ' + actor.name : ''} принято, но процент прогресса не записался. Проверь Supabase.`);
        return;
      }

      hwStatus = getHwCompletionSummary(lesson.students, lesson, studentTargetId, actorUser);
      let officiallySubmitted = false;
      let rewardText = `Фото зачтено; текущая готовность ${hwStatus.pct}%.`;
      if (hwStatus.canSubmit) {
        officiallySubmitted = await markHwTagForActor(lesson, 'СДАНО', actor);
        if (!officiallySubmitted) return bot.answerCallbackQuery(query.id, { text: 'Фото принято, но статус сдачи не записался', show_alert: true });
        let newStreak = getActorStreakAndShieldsBot(lesson.students, null, actor).streak;
        try {
          newStreak = (await recordLessonHwCompletionStreakBot(lesson.students, lesson, actor)).streak;
        } catch (streakError) {
          console.error('Manual photo approval streak failed:', streakError.message);
        }
        const totalXp = addStudentXp(lesson.students.id, lesson.id, studentTargetId || chatId, actor?.name || lesson.students.name, 15, actor?.tagKey || '');
        rewardText = `ДЗ официально закрыто: ${hwStatus.pct}%, серия ${newStreak}, +15 XP (всего ${totalXp}).`;
      }

      await bot.answerCallbackQuery(query.id, { text: officiallySubmitted ? '✅ Фото проверено, ДЗ закрыто!' : `✅ Фото проверено и зачтено (${hwStatus.pct}%)` });
      await bot.editMessageReplyMarkup({ inline_keyboard: [[{ text: officiallySubmitted ? '✅ ДЗ закрыто вручную' : `✅ Фото принято • ${hwStatus.pct}%`, callback_data: 'noop' }]] }, { chat_id: chatId, message_id: query.message.message_id }).catch(() => {});
      await bot.sendMessage(chatId, `✅ Фото ДЗ${actor?.name ? ' — ' + actor.name : ''} проверено вручную и надёжно записано. ${rewardText}`);
      if (studentTargetId) {
        const nextStep = officiallySubmitted
          ? 'Домашнее задание официально закрыто — отличная работа! 🌟'
          : `Фото зачтено. Сейчас готовность ${hwStatus.pct}%; выполни ещё один короткий блок в боте, чтобы закрыть ДЗ.`;
        await sendCleanMessage(studentTargetId, `✅ Игорь проверил фото ДЗ${actor?.name ? ', ' + actor.name : ''}. ${nextStep}`).catch(() => {});
      }
    } catch (error) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + error.message, show_alert: true });
    }
  } else if (data && data.startsWith('lesson_hw_checked:')) {
    const prevId = data.split(':')[1];
    try {
      const { data: prevLs, error: previousLessonError } = await db.from('lessons').select('*').eq('id', prevId).maybeSingle();
      if (previousLessonError) throw previousLessonError;
      if (!prevLs) return bot.answerCallbackQuery(query.id, { text: 'Урок не найден', show_alert: true });
      const checkedSaved = await markHwTagForActor(prevLs, 'ПРОВЕРЕНО', null);
      if (!checkedSaved) return bot.answerCallbackQuery(query.id, { text: 'Статус проверки не записался', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: '✅ ДЗ отмечено проверенным!' });
      await bot.sendMessage(chatId, '✅ Домашнее задание отмечено как проверенное!');
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('lesson_prep:')) {
    const lessonId = data.split(':')[1];
    try {
      await bot.answerCallbackQuery(query.id, { text: '🎲 Готовлю разминку и блиц-опрос по ДЗ...' });
      const { data: ls } = await db.from('lessons').select('*, students(*)').eq('id', lessonId).maybeSingle();
      const st = ls?.students;
      const doss = parseStudentDossierBot(st);
      const hwWarmupErrors = extractHwWarmupErrorsFromDossier(doss);
      const { data: prevList } = await db.from('lessons').select('*').eq('student_id', ls?.student_id).eq('status', 'Проведен').order('date', { ascending: false }).limit(1);
      const prev = prevList?.[0];
      const prevHwShort = prev ? cleanHomeworkTextBot(prev.homework || '').slice(0, 1000) : '';
      const prompt = `Ученик: ${st?.name || 'Ученик'} (${st?.grade || ''}). Интересы: ${doss.interests || 'не указаны'}. Слабые места: ${doss.errors || 'не указаны'}.
Ошибки ученика в последнем сданном ДЗ в Telegram: "${hwWarmupErrors || 'нет записей'}".
Прошлая тема: "${prev?.topic || 'не указана'}", Прошлое ДЗ: "${prevHwShort || 'не было'}". Тема сегодня: "${ls?.topic || 'Продолжение'}".
Составь КОМПАКТНО (до 1500 символов):
1) 🎯 Работа над ошибками из ДЗ (2–3 конкретных примера именно по тем местам, где ученик ошибся в домашке, с правильными ответами в скобках)
2) 🎲 5-минутная разминка (Warm-up: 3 живых вопроса на говорение с учётом интересов и прошлой темы)
3) 🔍 Блиц-проверка прошлого правила (3 коротких предложения на перевод сходу с ответами в скобках).`;
      const planRes = await executeFunctionCall('generate_lesson_plan', { prompt });
      const fullPlanText = `🇬🇧 *Шпаргалка к уроку (${st?.name || 'Ученик'}):*\n\n${planRes.generated_plan || 'Готово'}`;
      const chunks = fullPlanText.match(/[\s\S]{1,3500}/g) || [fullPlanText];
      for (const ch of chunks) {
        await bot.sendMessage(chatId, ch, { parse_mode: 'Markdown' }).catch(() => bot.sendMessage(chatId, ch));
      }
    } catch (e) {
      bot.sendMessage(chatId, '❌ Ошибка подготовки урока: ' + e.message);
    }
  } else if (data && data.startsWith('lesson_perplexity:')) {
    const lessonId = data.split(':')[1];
    try {
      await bot.answerCallbackQuery(query.id, { text: '🔮 Собираю промпт для Perplexity Space...' });
      const { data: ls } = await db.from('lessons').select('*, students(*)').eq('id', lessonId).maybeSingle();
      const st = ls?.students || { name: 'Ученик', grade: '' };
      const doss = parseStudentDossierBot(st);
      const { data: condList } = await db.from('lessons').select('*').eq('student_id', ls?.student_id).eq('status', 'Проведен').order('date', { ascending: false }).limit(15);
      const prev = condList?.[0];
      const baseMs = ls?.date ? new Date(ls.date).getTime() : Date.now();
      const ebb = (condList || []).find(c => c.topic && (baseMs - new Date(c.date).getTime() >= 10 * 86400000) && (baseMs - new Date(c.date).getTime() <= 25 * 86400000));
      const prevHwClean = prev ? cleanHomeworkTextBot(prev.homework || '').slice(0, 600) : '';
      const masterPrompt = [
        `Привет! Готовим и проводим интерактивный урок английского языка.`,
        `👤 Ученик: ${st.name} (${st.grade || 'уровень не указан'})`,
        doss.unit ? `📖 Учебник / Программа: ${doss.unit}` : '',
        doss.interests ? `🎯 Интересы ученика (используй во всех примерах!): ${doss.interests}` : '',
        doss.errors ? `⚠️ Типичные ошибки (включи ловушки на эти правила!): ${doss.errors}` : '',
        doss.vocab ? `📚 Активный словарь на отработку: ${doss.vocab}` : '',
        prev ? `⏪ Прошлый урок (${new Date(prev.date).toLocaleDateString('ru-RU')}): Тема "${prev.topic || 'Практика'}"${prevHwClean ? `, Заданное ДЗ: "${prevHwClean}"` : ''}` : '',
        ebb ? `🔄 Повторение по Эббингаузу (~2 недели назад, ${new Date(ebb.date).toLocaleDateString('ru-RU')}): "${ebb.topic}" — вплети 2 вопроса на повторение!` : '',
        `\n🎯 ТЕМА СЕГОДНЯШНЕГО УРОКА: ${ls?.topic || 'Продолжение по программе + разговорная практика'}`,
        `\nСгенерируй структурированный материал для урока:`,
        `1. 🔥 Warm-up (5 мин): 3 живых вопроса по интересам ученика + быстрая проверка прошлого ДЗ и 2 вопроса по теме 2-недельной давности.`,
        `2. 💡 Основной блок: наглядное правило + 5-6 упражнений в контексте интересов ученика (с ловушками на его ошибки).`,
        `3. 🗣 Speaking / Roleplay: короткая игровая ситуация для вывода в речь.`,
        `4. 🏠 Домашнее задание на 10-15 минут (отдельным блоком без ответов, а ключи вынеси в самый низ).`
      ].filter(Boolean).join('\n');
      const spaceUrl = (doss.perplexity && doss.perplexity.startsWith('http')) ? doss.perplexity : 'https://www.perplexity.ai/';
      const msgText = `🔮 *Мастер-промпт для Perplexity Space (${st.name}):*\n_Нажми на блок кода ниже (скопируется в 1 тап) и вставь в Perplexity:_ \n\n\`\`\`\n${masterPrompt}\n\`\`\``;
      await bot.sendMessage(chatId, msgText, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '🚀 Открыть Perplexity Space', url: spaceUrl }]] }
      }).catch(() => bot.sendMessage(chatId, masterPrompt));
    } catch (e) {
      bot.sendMessage(chatId, '❌ Ошибка сборки промпта Perplexity: ' + e.message);
    }
  } else if (data && data.startsWith('lesson_game:')) {
    const lessonId = data.split(':')[1];
    try {
      await bot.answerCallbackQuery(query.id, { text: '🎮 Генерирую игру на 5 минут...' });
      const { data: ls } = await db.from('lessons').select('*, students(*)').eq('id', lessonId).maybeSingle();
      const st = ls?.students || { name: 'Ученик', grade: '' };
      const doss = parseStudentDossierBot(st);
      const prompt = `Ученик: ${st.name} (${st.grade || ''}). Интересы: ${doss.interests || 'разные'}. Ошибки: ${doss.errors || 'не указаны'}. Словарь: ${doss.vocab || 'по теме'}. Тема урока: "${ls?.topic || 'Английский язык'}".\nДо конца урока осталось 5 минут! Создай КОМПАКТНО (до 1200 символов) живую устную мини-игру на 5 минут (Детектив/Алиби, Taboo по 3 подсказкам, 2 правды 1 ложь или Блиц-аукцион ошибок) с готовыми репликами и ответами в скобках!`;
      const planRes = await executeFunctionCall('generate_lesson_plan', { prompt });
      const textOut = `🎮 *Экстренная игра на 5 минут (${st.name}):*\n\n${planRes.generated_plan || 'Готово'}`;
      await bot.sendMessage(chatId, textOut, { parse_mode: 'Markdown' }).catch(() => bot.sendMessage(chatId, textOut));
    } catch (e) {
      bot.sendMessage(chatId, '❌ Ошибка генерации игры: ' + e.message);
    }
  } else if (data && data.startsWith('lesson_remind_text:')) {
    const lessonId = data.split(':')[1];
    try {
      await bot.answerCallbackQuery(query.id, { text: '📲 Готовлю деликатное напоминание...' });
      const { data: ls } = await db.from('lessons').select('*, students(name, price)').eq('id', lessonId).maybeSingle();
      const stName = ls?.students?.name || 'Ученик';
      const price = getEffectiveLessonPriceBot(ls, ls?.students);
      const dStr = ls?.date ? new Date(ls.date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) : 'прошедшее занятие';
      const msg = `📲 *Текст для пересылки (${stName}):*\n\n\`\`\`\nЗдравствуйте! Подскажите, пожалуйста, получилось ли перевести оплату за занятие по английскому за ${dStr}${price ? ` (${price} BYN)` : ''}? Возможно, я пропустил уведомление от банка 🙏 Спасибо!\n\`\`\``;
      await bot.sendMessage(chatId, msg, { parse_mode: 'Markdown' }).catch(() => bot.sendMessage(chatId, msg));
    } catch (e) {
      bot.sendMessage(chatId, '❌ Ошибка: ' + e.message);
    }
} else if (data && data.startsWith('lesson_done_paid:')) {
    const lessonId = data.split(':')[1];
    try {
      if (String(chatId) !== ADMIN_CHAT_ID) return bot.answerCallbackQuery(query.id, { text: '🔒 Только для преподавателя', show_alert: true });
      const payment = await markLessonPaidAndRecordIncomeBot(lessonId, { status: 'Проведен' });
      const lesson = payment.lesson;
      const price = payment.price;
      const stName = lesson?.students?.name || 'Ученик';
      await bot.answerCallbackQuery(query.id, { text: payment.alreadyPaid ? '✅ Урок проведён (оплата уже была учтена ранее)' : `✅ Урок проведён, +${price} BYN в доход!` });
      if (lesson?.students) {
        await sendHomeworkToStudentBot(lesson.students, lesson, false).catch((e) => console.error('Homework delivery after paid lesson failed:', e));
        await sendParentLessonReportBot(lesson.students, lesson).catch((e) => console.error('Parent report after paid lesson failed:', e));
      }
      const incomeText = payment.alreadyPaid ? 'оплата уже была учтена' : `+${price} BYN`;
      await bot.editMessageText(`✅ Урок с *${stName}* отмечен как проведённый и оплаченный (${incomeText})!`, { chat_id: chatId, message_id: messageId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '👨‍👩‍👧 Отправить отчёт родителю', callback_data: `teacher_send_parent_rep:${lessonId}` }]] } }).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('lesson_done_unpaid:')) {
    const lessonId = data.split(':')[1];
    try {
      if (String(chatId) !== ADMIN_CHAT_ID) return bot.answerCallbackQuery(query.id, { text: '🔒 Только для преподавателя', show_alert: true });
      const { data: lesson, error: lessonReadError } = await db.from('lessons').select('*, students(*)').eq('id', lessonId).single();
      if (lessonReadError || !lesson) throw new Error('Урок не найден: ' + (lessonReadError?.message || 'пустой ответ базы'));
      const patch = lesson.paid ? { status: 'Проведен' } : { status: 'Проведен', paid: false };
      const { error: lessonSaveError } = await db.from('lessons').update(patch).eq('id', lessonId);
      if (lessonSaveError) throw new Error('Не удалось сохранить статус урока: ' + lessonSaveError.message);
      const paidWasKept = lesson.paid === true;
      await bot.answerCallbackQuery(query.id, { text: paidWasKept ? '⚠️ Урок проведён. Существующая оплата сохранена.' : '⏳ Урок проведён (ждёт оплаты)' });
      const stName = lesson?.students?.name || 'Ученик';
      const savedLesson = { ...lesson, ...patch };
      if (lesson?.students) {
        await sendHomeworkToStudentBot(lesson.students, savedLesson, false).catch((e) => console.error('Homework delivery after unpaid lesson failed:', e));
        await sendParentLessonReportBot(lesson.students, savedLesson).catch((e) => console.error('Parent report after unpaid lesson failed:', e));
      }
      const stateText = paidWasKept ? 'проведён; ранее отмеченная оплата сохранена' : 'проведён (ожидает оплаты)';
      await bot.editMessageText(`⏳ Урок с *${stName}* ${stateText}.`, { chat_id: chatId, message_id: messageId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '👨‍👩‍👧 Отправить отчёт родителю', callback_data: `teacher_send_parent_rep:${lessonId}` }]] } }).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }
  } else if (data && data.startsWith('lesson_cancel:')) {
    const lessonId = data.split(':')[1];
    try {
      if (String(chatId) !== ADMIN_CHAT_ID) return bot.answerCallbackQuery(query.id, { text: '🔒 Только для преподавателя', show_alert: true });
      const { error: cancelError } = await db.from('lessons').update({ status: 'Отменен' }).eq('id', lessonId);
      if (cancelError) throw new Error('Не удалось отменить урок: ' + cancelError.message);
      await bot.answerCallbackQuery(query.id, { text: '❌ Урок отменён' });
      await bot.editMessageText('❌ Урок отменён.', { chat_id: chatId, message_id: messageId }).catch(() => {});
    } catch (e) {
      bot.answerCallbackQuery(query.id, { text: 'Ошибка: ' + e.message, show_alert: true });
    }  } else if (data && data.startsWith('url_conveyor:')) {
    const urlKey = data.split(':')[1];
    const url = recentUrls.get(urlKey);
    if (!url) return bot.answerCallbackQuery(query.id, { text: 'Ссылка устарела, отправь её ещё раз', show_alert: true });
    await bot.answerCallbackQuery(query.id, { text: '🚀 Запускаю конвейер AI-Connect...' });
    await bot.editMessageText(`⏳ Читаю статью и готовлю пакет контента для *AI-Connect* и *HR-портала*...`, { chat_id: chatId, message_id: messageId, parse_mode: 'Markdown' }).catch(() => {});
    try {
      const postRes = await executeFunctionCall('generate_channel_post', { url });
      const kbRes = await executeFunctionCall('save_link_to_knowledge_base', { url });
      const out = `📢 *Пост для Telegram-канала AI-Connect:*\n\n${postRes.post || postRes.error}\n\n━━━━━━━━━━━━━━\n🧠 *База знаний / HR-портал:* ${kbRes.message || kbRes.error}`;
      await bot.sendMessage(chatId, out, { parse_mode: 'Markdown' }).catch(() => bot.sendMessage(chatId, out));
    } catch (e) {
      await bot.sendMessage(chatId, '❌ Ошибка конвейера: ' + e.message);
    }
  } else if (data && data.startsWith('url_kb:')) {
    const urlKey = data.split(':')[1];
    const url = recentUrls.get(urlKey);
    if (!url) return bot.answerCallbackQuery(query.id, { text: 'Ссылка устарела, отправь её ещё раз', show_alert: true });
    await bot.answerCallbackQuery(query.id, { text: '🧠 Сохраняю выжимку в Базу знаний...' });
    try {
      const kbRes = await executeFunctionCall('save_link_to_knowledge_base', { url });
      await bot.editMessageText(`🧠 ${kbRes.message || kbRes.error}`, { chat_id: chatId, message_id: messageId }).catch(() => {});
    } catch (e) {
      await bot.sendMessage(chatId, '❌ Ошибка: ' + e.message);
    }
} else if (data && data.startsWith('lesson_pay:')) {
    const lessonId = data.split(':')[1];
    try {
      if (String(chatId) !== ADMIN_CHAT_ID) return bot.answerCallbackQuery(query.id, { text: '🔒 Только для преподавателя', show_alert: true });
      const payment = await markLessonPaidAndRecordIncomeBot(lessonId);
      if (payment.alreadyPaid) {
        await bot.answerCallbackQuery(query.id, { text: '✅ Этот урок уже был оплачен — повторный доход не начислен.', show_alert: true });
        return;
      }
      await bot.answerCallbackQuery(query.id, { text: `Оплата ${payment.price} BYN успешно записана! 💰` });
      await sendLessonsSummary(chatId, messageId);
    } catch (e) {
      console.error('Callback query lesson_pay error:', e);
      bot.answerCallbackQuery(query.id, { text: '❌ Ошибка: ' + e.message, show_alert: true });
    }  }
});


// Обработка ответов учеников на мини-тесты (Quiz Polls) в Telegram
bot.on('poll_answer', async (answer) => {
  try {
    const pollInfo = activePolls.get(answer.poll_id);
    if (!pollInfo) return;
    const chosenIdx = answer.option_ids?.[0];
    const isCorrect = chosenIdx === pollInfo.correctId;
    const chosenText = (chosenIdx !== undefined && pollInfo.options[chosenIdx]) ? pollInfo.options[chosenIdx] : 'Не выбран';
    const correctText = pollInfo.options[pollInfo.correctId] || '';
    const userDisplay = answer.user ? `${answer.user.first_name || ''} ${answer.user.last_name || ''} (@${answer.user.username || ''})`.trim() : pollInfo.studentName;

    let st = null;
    let lastLs = null;
    if (pollInfo.studentId) {
      const { data: sRow } = await db.from('students').select('*').eq('id', pollInfo.studentId).maybeSingle();
      st = sRow;
      lastLs = await getLatestLessonWithMaterials(pollInfo.studentId);
    }

    const isParentPoll = !!(pollInfo.chatId && await findParentByTgChatId(pollInfo.chatId));
    const actor = resolveStudentActor(st, pollInfo.chatId, answer.user);

    const prog = getPracticeProgress(pollInfo.studentId || pollInfo.studentName, pollInfo.lessonId || lastLs?.id, actor.tagKey);
    const progressSnapshot = snapshotPracticeProgressBot(prog);
    if (!isParentPoll) {
      prog.pollsAnswered = (prog.pollsAnswered || 0) + 1;
      if (isCorrect) prog.pollsCorrect = (prog.pollsCorrect || 0) + 1;
      if (prog.pollsAnswered >= 2) {
        prog.completedSteps.quiz = true;
      }
    }

    let hwStatus = st ? getHwCompletionSummary(st, lastLs, pollInfo.chatId, answer.user) : { pct: 25, canSubmit: false, doneText: 'Тестик', leftText: 'Письменное задание' };
    let progressSaved = true;
    if (!isParentPoll) {
      const commit = await commitPracticeProgressBot(st, lastLs, actor, prog, progressSnapshot, pollInfo.chatId, answer.user);
      progressSaved = commit.saved;
      hwStatus = commit.summary;
      if (!progressSaved && pollInfo.chatId) {
        await sendCleanMessage(pollInfo.chatId, '⚠️ Ответ проверен, но прогресс не записался в базу. Этот вопрос не засчитан — попробуй ещё раз позже.').catch(() => {});
      }
    }

    // Если ученик ошибся — отправляем ему в чат понятное объяснение правила И сохраняем ошибку в досье (двусторонняя связь с приложением)!
    let studentExplanationSent = '';
    if (!isCorrect && pollInfo.chatId) {
      studentExplanationSent = `💡 Разбор вопроса:\n«${pollInfo.question}»\n\n❌ Выбрано: ${chosenText}\n✅ Правильный ответ: ${correctText}\n📖 Почему так: ${pollInfo.explanation || 'Запомни эту конструкцию из нашего урока!'}`;
      await sendCleanMessage(pollInfo.chatId, studentExplanationSent).catch(() => {});
      if (st && !isParentPoll) {
        const cleanQ = (pollInfo.question || '').replace(/^\d+\/\d+\.\s*/, '').trim();
        const errRecord = `Ошибка в тесте: «${cleanQ}» (выбрал(а) "${chosenText}" вместо "${correctText}")`;
        await saveHwWarmupErrorsToDossier(st, errRecord, actor.name, errRecord).catch(() => {});
      }
    } else if (isCorrect && st && !isParentPoll) {
      // Если ученик ВЕРНО ответил на вопрос-реванш (по Эббингаузу / прошлым ошибкам) ИЛИ закрыл раунд из 3 вопросов без ошибок — списываем отработанную ошибку!
      const isRevengeQ = /реванш|ловушк|повтор/i.test(pollInfo.question || '');
      const isPerfectRound = prog.pollsAnswered >= 3 && prog.pollsAnswered % 3 === 0 && prog.pollsCorrect >= prog.pollsAnswered;
      if (isRevengeQ || isPerfectRound) {
        await graduateOldStudentErrorBot(st, `${pollInfo.question || ''} ${correctText}`).catch(() => {});
      }
    }

    // Когда ученик ответил на все 3 вопроса раунда — присылаем обновлённый статус готовности ДЗ и клавиатуру
    if (!isParentPoll && prog.pollsAnswered % 3 === 0 && pollInfo.chatId && st) {
      const roundMsg = `🏁 Мини-тест пройден! Верных ответов: ${prog.pollsCorrect} из ${prog.pollsAnswered}.\n📊 Твоя готовность ДЗ сейчас: ${hwStatus.pct}% ${hwStatus.canSubmit ? '— кнопка «✅ Я сделал(а) ДЗ!» разблокирована! 🎉' : '(для сдачи нужно минимум 75% + 📸 фото тетрадки)'}`;
      await sendCleanMessage(pollInfo.chatId, roundMsg, {
        reply_markup: buildStudentKeyboard(st, lastLs, pollInfo.chatId, answer.user)
      }).catch(() => {});
    }

    const emoji = isCorrect ? '✅' : '❌';
    const alertMsg = `${emoji} <b>${isParentPoll ? `Родитель (${st?.name || ''}) прошёл вопрос теста (прогресс ребёнка не изменён)` : 'Результат мини-теста ученика'}:</b>\n\n` +
      `👤 <b>Кто отвечал:</b> ${isParentPoll ? `Родитель (${userDisplay})` : `${actor.displayLabel} (${userDisplay})`}\n` +
      `❓ <b>Вопрос:</b> ${pollInfo.question}\n` +
      `👉 <b>Ответ:</b> ${chosenText} ${isCorrect ? '✅ (Верно!)' : `❌ (Ошибка! Правильно: ${correctText})`}\n` +
      (pollInfo.explanation ? `💡 <b>Объяснение:</b> ${pollInfo.explanation}\n` : '') +
      `\n📊 <b>Готовность ДЗ ученика:</b> ${hwStatus.pct}% (${hwStatus.canSubmit ? 'Готов к сдаче ✅' : 'Ещё не достиг 75% 🔒'})${!progressSaved ? '\n⚠️ Ответ не записался и был откачен.' : ''}`;

    await bot.sendMessage(ADMIN_CHAT_ID, alertMsg, { parse_mode: 'HTML' }).catch(() => {});
  } catch (err) {
    console.error('poll_answer notification error:', err);
  }
});

// /finance и /budget — финансовый отчет за текущий месяц
bot.onText(/\/(finance|budget)/, async (msg) => {
  var chatId = msg.chat.id;
  await sendFinanceSummary(chatId);
});

async function sendFinanceSummary(chatId, messageId = null) {
  try {
    const stats = await getMonthlyFinances();
    const settings = await getSettings();
    const limit = settings && settings.monthlyLimit ? parseFloat(settings.monthlyLimit) : null;

    const now = new Date();
    const monthName = now.toLocaleString('ru-RU', { month: 'long', year: 'numeric' });
    const capitalizedMonth = monthName.charAt(0).toUpperCase() + monthName.slice(1);

    let text = `📊 *Финансовый отчет за ${capitalizedMonth}:*\n\n`;
    text += `💰 *Доходы:* ${stats.income.toFixed(2)} BYN\n`;
    text += `💸 *Расходы:* ${stats.expense.toFixed(2)} BYN\n`;
    const curMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const subs = Array.isArray(settings?.subscriptions) ? settings.subscriptions : [];
    const unpaidSubs = subs.filter(s => s.lastPaidMonth !== curMonthKey).reduce((acc, s) => acc + (parseFloat(s.amount) || 0), 0);
    if (unpaidSubs > 0) {
      text += `📅 *Обязательные платежи (осталось):* ${unpaidSubs.toFixed(2)} BYN\n`;
      text += `🛡 *Свободный баланс (после обяз.):* ${(stats.income - stats.expense - unpaidSubs).toFixed(2)} BYN\n`;
    }

    if (limit) {
      const remaining = limit - stats.expense;
      text += `🎯 *Лимит:* ${limit.toFixed(2)} BYN\n`;
      if (remaining >= 0) {
        text += `🟢 *Осталось:* ${remaining.toFixed(2)} BYN\n`;
      } else {
        text += `🔴 *Превышение лимита:* ${Math.abs(remaining).toFixed(2)} BYN! 🤬\n`;
      }
    }

    text += `\n🗂 *Расходы по категориям:*\n`;
    const sortedCategories = Object.entries(stats.categories)
      .sort((a, b) => b[1] - a[1]);

    if (sortedCategories.length === 0) {
      text += `_Расходов в этом месяце пока нет._\n`;
    } else {
      sortedCategories.forEach(([cat, val]) => {
        text += `  • ${cat}: *${val.toFixed(2)} BYN*\n`;
      });
    }

    const keyboard = [[{ text: '🔄 Обновить данные', callback_data: 'finance_refresh' }]];

    if (messageId) {
      await bot.editMessageText(text, {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: keyboard }
      }).catch(async () => {
        await bot.editMessageText(text, {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: { inline_keyboard: keyboard }
        }).catch(e => console.error('Failed to edit finance message:', e));
      });
    } else {
      await bot.sendMessage(chatId, text, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: keyboard }
      }).catch(() => {
        bot.sendMessage(chatId, text, {
          reply_markup: { inline_keyboard: keyboard }
        });
      });
    }
  } catch (e) {
    if (messageId) {
      bot.sendMessage(chatId, '❌ Ошибка обновления отчета: ' + e.message);
    } else {
      bot.sendMessage(chatId, '❌ Ошибка формирования отчета: ' + e.message);
    }
  }
}

// /focus и /deepwork — управление режимом фокусировки
bot.onText(/\/(focus|deepwork)/, async (msg) => {
  var chatId = msg.chat.id;
  const text = msg.text || '';
  
  const match = text.match(/\d+/);
  const mins = match ? parseInt(match[0], 10) : null;

  if (mins) {
    await startDeepWorkMode(chatId, mins);
  } else {
    if (globalDeepWorkUntil && Date.now() < globalDeepWorkUntil) {
      const remainingMins = Math.round((globalDeepWorkUntil - Date.now()) / 60000);
      const keyboard = [[{ text: '🛑 Завершить досрочно', callback_data: 'focus_stop' }]];
      
      await bot.sendMessage(chatId, `🧠 Ты сейчас в режиме *Deep Work*. Осталось работать примерно ${remainingMins} мин.`, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: keyboard }
      }).catch(() => {
        bot.sendMessage(chatId, `🧠 Ты сейчас в режиме Deep Work. Осталось работать примерно ${remainingMins} мин.`, {
          reply_markup: { inline_keyboard: keyboard }
        });
      });
    } else {
      const keyboard = [
        [
          { text: '⏱ 25 минут', callback_data: 'focus_start:25' },
          { text: '⏱ 45 минут', callback_data: 'focus_start:45' }
        ],
        [
          { text: '⏱ 60 минут', callback_data: 'focus_start:60' },
          { text: '⏱ 90 минут', callback_data: 'focus_start:90' }
        ]
      ];
      await bot.sendMessage(chatId, `🧠 Режим *Deep Work* (фокусировка) не активен. Выбери время, чтобы запустить его:`, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: keyboard }
      }).catch(() => {
        bot.sendMessage(chatId, `🧠 Режим Deep Work (фокусировка) не активен. Выбери время, чтобы запустить его:`, {
          reply_markup: { inline_keyboard: keyboard }
        });
      });
    }
  }
});

async function startDeepWorkMode(chatId, mins) {
  globalDeepWorkUntil = Date.now() + mins * 60 * 1000;
  
  if (deepWorkTimeout) clearTimeout(deepWorkTimeout);
  deepWorkTimeout = setTimeout(() => {
    globalDeepWorkUntil = null;
    bot.sendMessage(chatId, '⏳ Режим Deep Work завершен! Как успехи? Напоминаю, что во время работы ты мог присылать мне сообщения — они все ждут тебя во вкладке Инбокс в веб-интерфейсе.').catch(e => console.error(e));
  }, mins * 60 * 1000);

  const keyboard = [[{ text: '🛑 Завершить досрочно', callback_data: 'focus_stop' }]];

  await bot.sendMessage(chatId, `🧠 Режим *Deep Work* успешно активирован на ${mins} минут! Все входящие сообщения будут тихо сохранены во входящие (Inbox). Удачи! 🚀`, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: keyboard }
  }).catch(() => {
    bot.sendMessage(chatId, `🧠 Режим Deep Work успешно активирован на ${mins} минут! Все входящие сообщения будут тихо сохранены во входящие (Inbox). Удачи! 🚀`, {
      reply_markup: { inline_keyboard: keyboard }
    });
  });
}

// /lessons — список занятий и долгов (репетиторство)
bot.onText(/\/lessons/, async (msg) => {
  var chatId = msg.chat.id;
  await sendLessonsSummary(chatId);
});

async function sendLessonsSummary(chatId, messageId = null) {
  try {
    const { data: upcoming } = await db.from('lessons')
      .select('*, students(name, price)')
      .eq('status', 'Запланирован')
      .order('date', { ascending: true })
      .limit(5);

    const { data: unpaid } = await db.from('lessons')
      .select('*, students(name, price)')
      .eq('status', 'Проведен')
      .eq('paid', false)
      .order('date', { ascending: true });

    let text = '📚 *Репетиторство и уроки:*\n\n';

    const { data: allConducted } = await db.from('lessons')
      .select('id, student_id, date, topic, homework')
      .eq('status', 'Проведен')
      .order('date', { ascending: false })
      .limit(30);
    const prepButtons = [];
    text += '🕐 *Предстоящие занятия:*\n';
    if (!upcoming || upcoming.length === 0) {
      text += '  _Нет запланированных уроков._\n';
    } else {
      upcoming.forEach(l => {
        const date = new Date(l.date);
        const dateStr = date.toLocaleString('ru-RU', {
          timeZone: 'Europe/Minsk',
          day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
        });
        text += `  • *${l.students?.name || 'Ученик'}* — ${dateStr}\n`;
        if (l.topic) text += `    _Тема: ${l.topic}_\n`;
        const prev = (allConducted || []).find(c => c.student_id === l.student_id);
        if (prev) {
          const rawPrevHw = prev.homework || '';
          const isChecked = rawPrevHw.includes('[ДЗ_ПРОВЕРЕНО]');
          const cleanHw = cleanHomeworkTextBot(rawPrevHw).slice(0, 140);
          if (prev.topic) text += `    ⏪ _Прошлый раз: ${prev.topic}_\n`;
          if (cleanHw) text += `    📌 *Проверить ДЗ:* ${cleanHw}${cleanHw.length >= 140 ? '…' : ''} ${isChecked ? '✅' : '⚠️'}\n`;
        }
        prepButtons.push([
          { text: `🔮 Perplexity: ${l.students?.name || 'Ученик'}`, callback_data: `lesson_perplexity:${l.id}` },
          { text: `🎲 Разминка + ДЗ`, callback_data: `lesson_prep:${l.id}` },
          { text: `📨 Напомнить ДЗ`, callback_data: `teacher_send_hw:${l.id}` },
          { text: `🔗 ТГ ученика`, callback_data: `teacher_invite_st:${l.student_id}` }
        ]);
      });
    }

    text += '\n🔴 *Неоплаченные проведенные уроки:*\n';
    const keyboard = typeof prepButtons !== 'undefined' ? [...prepButtons] : [];

    if (!unpaid || unpaid.length === 0) {
      text += '  _Все проведенные уроки оплачены! 🎉_\n';
    } else {
      let totalDebt = 0;
      unpaid.forEach(l => {
        const date = new Date(l.date);
        const dateStr = date.toLocaleDateString('ru-RU', {
          timeZone: 'Europe/Minsk',
          day: 'numeric', month: 'short'
        });
        const price = l.students?.price ? parseFloat(l.students.price) : 0;
        totalDebt += price;
        text += `  • *${l.students?.name || 'Ученик'}* (${dateStr}) — *${price} BYN*\n`;
        
        keyboard.push([{
          text: `💰 Оплатить: ${l.students?.name} (${dateStr})`,
          callback_data: `lesson_pay:${l.id}`
        }]);
      });
      text += `\n💰 *Общая сумма долга:* ${totalDebt.toFixed(2)} BYN\n`;
    }

    keyboard.push([{ text: '🔄 Обновить список', callback_data: 'lessons_refresh' }]);

    if (messageId) {
      await bot.editMessageText(text, {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: keyboard }
      }).catch(async () => {
        await bot.editMessageText(text, {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: { inline_keyboard: keyboard }
        }).catch(e => console.error('Failed to edit lessons message:', e));
      });
    } else {
      await bot.sendMessage(chatId, text, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: keyboard }
      }).catch(() => {
        bot.sendMessage(chatId, text, {
          reply_markup: { inline_keyboard: keyboard }
        });
      });
    }
  } catch (e) {
    const errorMsg = '❌ Ошибка при получении уроков: ' + e.message;
    if (messageId) {
      bot.sendMessage(chatId, errorMsg);
    } else {
      bot.sendMessage(chatId, errorMsg);
    }
  }
}

// /tasks — список задач
bot.onText(/\/tasks/, async (msg) => {
  var chatId = msg.chat.id;
  try {
    const tasks = await getTasks();
    if (tasks.length === 0) {
      return bot.sendMessage(chatId, '📋 Активных задач нет. Красота!');
    }
    const priorityEmoji = { 'Высокий': '🔴', 'Средний': '🟡', 'Низкий': '🟢' };
    let text = '📋 *Активные задачи:*\n\n';
    tasks.slice(0, 15).forEach((t, i) => {
      const emoji = priorityEmoji[t.priority] || '⚪';
      const deadline = t.deadline ? ` (до ${t.deadline})` : '';
      text += `${i+1}. ${emoji} ${t.title}${deadline}\n   _${t.direction} · ${t.status}_\n\n`;
    });
    if (tasks.length > 15) text += `... и ещё ${tasks.length - 15} задач`;
    const taskButtons = tasks.slice(0, 8).map(t => ([
      { text: `✅ ${t.title.substring(0, 22)}`, callback_data: `task_done:${t.id}` },
      { text: `⏭ На завтра`, callback_data: `task_tomorrow:${t.id}` }
    ]));
    taskButtons.push([
      { text: '🔄 Обновить сводку', callback_data: 'tasks_pulse_refresh' },
      { text: '🍅 Фокус 25 мин', callback_data: 'focus_start:25' }
    ]);
    return bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: taskButtons } }).catch(() => {
      bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: taskButtons } });
    });
    bot.sendMessage(chatId, text, { parse_mode: 'Markdown' }).catch(() => {
      bot.sendMessage(chatId, text);
    });
  } catch(e) {
    bot.sendMessage(chatId, '❌ Ошибка загрузки задач: ' + e.message);
  }
});

// /level — RPG Статистика
bot.onText(/\/level/, async (msg) => {
  var chatId = msg.chat.id;
  try {
    const stats = await getGamificationStats();
    const xp = stats.totalXp;
    const level = Math.floor(Math.sqrt(xp / 50)) + 1;
    
    let rank = 'Новичок';
    if (level >= 20) rank = 'Босс Жизни 👑';
    else if (level >= 13) rank = 'Сеньор-Достигатор 💎';
    else if (level >= 8) rank = 'Мастер Времени ⏳';
    else if (level >= 4) rank = 'Джуниор 🚀';
    else if (level >= 2) rank = 'Ученик 🌱';

    const currentLevelBaseXp = Math.pow(level - 1, 2) * 50;
    const nextLevelBaseXp = Math.pow(level, 2) * 50;

    let text = `🎮 *Твоя RPG-Статистика*\n\n`;
    text += `👑 *Ранг:* ${rank}\n`;
    text += `📈 *Уровень:* ${level}\n`;
    text += `⚡ *Опыт (XP):* ${xp} / ${nextLevelBaseXp}\n\n`;
    text += `_До следующего уровня: ${nextLevelBaseXp - xp} XP_\n\n`;
    text += `✅ *Задач выполнено:* ${stats.tasksDone}\n`;
    text += `🔥 *Привычек закрыто:* ${stats.habitsDone}`;

    bot.sendMessage(chatId, text, { parse_mode: 'Markdown' }).catch(() => {
      bot.sendMessage(chatId, text);
    });
  } catch(e) {
    bot.sendMessage(chatId, '❌ Ошибка загрузки статистики: ' + e.message);
  }
});

// /today — план на сегодня и неделю
bot.onText(/\/today/, async (msg) => {
  var chatId = msg.chat.id;
  try {
    return await sendTaskPulseReminder('📅 *План задач: День и Неделя*', chatId);
  } catch(e) {
    bot.sendMessage(chatId, '❌ Ошибка: ' + e.message);
  }
});

// /briefing — утренний брифинг вручную
bot.onText(/\/briefing/, async (msg) => {
  var chatId = msg.chat.id;
  bot.sendMessage(chatId, '⏳ Готовлю утренний брифинг...');
  try {
    const text = await generateMorningBriefing();
    const todayTasks = await getTasksDueToday();
    const overdue = await getOverdueTasks();
    const actionable = [...todayTasks, ...overdue].slice(0, 6);
    const inlineKeyboard = actionable.map(t => ([
      { text: `✅ ${t.title.substring(0, 22)}`, callback_data: `task_done:${t.id}` },
      { text: `⏭ На завтра`, callback_data: `task_tomorrow:${t.id}` }
    ]));
    inlineKeyboard.push([
      { text: '⏰ Пульс задач дня', callback_data: 'tasks_pulse_refresh' },
      { text: '🍅 Фокус 25 мин', callback_data: 'focus_start:25' }
    ]);
    await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: inlineKeyboard } }).catch(() => {
      bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: inlineKeyboard } });
    });
  } catch(e) {
    bot.sendMessage(chatId, '❌ Ошибка генерации брифинга: ' + e.message);
  }
});

// /roast — вечерняя прожарка вручную
bot.onText(/\/roast/, async (msg) => {
  var chatId = msg.chat.id;
  bot.sendMessage(chatId, '🔥 Готовлю прожарку дня...');
  try {
    const text = await generateEveningReview();
    await bot.sendMessage(chatId, text, { parse_mode: 'Markdown' }).catch(() => {
      bot.sendMessage(chatId, text);
    });
  } catch(e) {
    bot.sendMessage(chatId, '❌ Ошибка генерации прожарки: ' + e.message);
  }
});

// /health — индекс формы
bot.onText(/\/health/, async (msg) => {
  var chatId = msg.chat.id;
  bot.sendMessage(chatId, '🏃‍♂️ Анализирую индекс формы...');
  try {
    const today = new Date();
    const thirtyDaysAgo = new Date(today.getTime() - 30 * 86400000);
    const startIso = thirtyDaysAgo.toISOString().split('T')[0];
    const endIso = today.toISOString().split('T')[0];

    const habits = await getHabits();
    const logs = await getHabitLogs(startIso, endIso);

    const healthKeywords = ['сон', 'спать', 'бег', 'пробежк', 'спорт', 'тренир', 'пресс', 'зарядк', 'вод', 'health', 'отжиман'];
    const healthHabits = habits.filter(h => healthKeywords.some(kw => h.name.toLowerCase().includes(kw)));

    if (healthHabits.length === 0) {
      return bot.sendMessage(chatId, 'У тебя пока нет привычек для здоровья! Добавь "Сон" или "Зарядка" в веб-интерфейсе.');
    }

    let doneCount = 0;
    const todayStr = today.toISOString().split('T')[0];
    healthHabits.forEach(h => {
      if (logs.some(l => l.habit_id === h.id && l.date === todayStr && l.status === 'done')) {
        doneCount++;
      }
    });

    const score = Math.round((doneCount / healthHabits.length) * 100);
    let emoji = score >= 80 ? '🔥' : (score >= 50 ? '⚡' : '💀');
    
    let text = `*Твой Индекс Формы на сегодня:* ${score}% ${emoji}\n\n`;
    text += `Выполнено: ${doneCount} из ${healthHabits.length} здоровых привычек.\n`;
    text += `\nЗайди в веб-приложение (вкладка Здоровье), чтобы посмотреть график активности!`;

    await bot.sendMessage(chatId, text, { parse_mode: 'Markdown' }).catch(() => {
      bot.sendMessage(chatId, text);
    });
  } catch(e) {
    bot.sendMessage(chatId, '❌ Ошибка генерации индекса: ' + e.message);
  }
});

// ============================================
// VOICE TO TEXT (WHISPER)
// ============================================

async function transcribeAudio(buffer, filename) {
  await ensureAIKeysLoaded();
  const gKey = getActiveGroqKey();
  if (!gKey) throw new Error("GROQ_API_KEY не задан. Голосовые сообщения временно недоступны.");
  
  const FormDataNode = require('form-data');
  const formData = new FormDataNode();
  formData.append('file', Buffer.from(buffer), { filename: filename, contentType: 'audio/ogg' });
  formData.append('model', 'whisper-large-v3');

  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 
      'Authorization': `Bearer ${gKey}`,
      ...formData.getHeaders()
    },
    body: formData.getBuffer()
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq API error: ${res.status} ${errText}`);
  }

  const data = await res.json();
  return data.text;
}

// /words, /vocab, /слова — Личный интерактивный словарь ученика
bot.onText(/\/(words|dictionary|vocab|слова|словарик)/i, async (msg) => {
  const chatId = msg.chat.id;
  const sFound = await findStudentByTgChatId(chatId);
  if (!sFound) {
    return bot.sendMessage(chatId, '📚 Персональный словарик доступен подключенным ученикам английского языка!');
  }
  const st = sFound.student;
  const actor = resolveStudentActor(st, chatId, msg.from);
  const streakInfo = getStudentStreakReadOnly(st);
  const bank = await getStudentVocabularyBank(st);

  let text = `📚 *ПЕРСОНАЛЬНЫЙ СЛОВАРЬ: ${actor.name.toUpperCase()}*\n`;
  text += `🔥 Ударный режим: *${streakInfo.streak} дн. подряд* ${streakInfo.alreadyActiveToday ? '✅' : '⚡'}\n`;
  text += `🎯 Всего слов в копилке: *${bank.length}*\n\n`;

  if (bank.length === 0) {
    text += `_Словарик пока формируется. Слова с уроков будут появляться здесь автоматически!_\n\n`;
  } else {
    text += `*Слова из твоих уроков:*\n`;
    const slice = bank.slice(0, 12);
    slice.forEach((item, i) => {
      const ipaPart = item.ipa ? ` [${item.ipa}]` : '';
      const trPart = item.translation ? ` — ${item.translation}` : '';
      text += `${i + 1}. *${item.word}*${ipaPart}${trPart}\n`;
    });
    if (bank.length > 12) {
      text += `_...и ещё ${bank.length - 12} слов в твоей базе!_\n`;
    }
  }

  const kb = [
    [{ text: '🃏 Тренировать флеш-карточки', callback_data: `student_flashcards:${st.id}:0` }],
    [{ text: '📝 Тестик по словам', callback_data: `student_poll_quiz:${st.id}` }],
    [{ text: '🔤 5 новых слов урока', callback_data: `student_words:${st.id}` }],
    [{ text: '🔥 Мой стрик', callback_data: `student_streak_info:${st.id}` }]
  ];
  await sendCleanMessage(chatId, text, { reply_markup: { inline_keyboard: kb } });
});

// /streak, /fire, /стрик, /shield, /щит, /novelties — Ударный режим Duolingo и Щит заморозки
bot.onText(/\/(streak|fire|стрик|огон|shield|щит|innovations|новинки)/i, async (msg) => {
  const chatId = msg.chat.id;
  if (String(chatId) === ADMIN_CHAT_ID && /shield|щит|innovations|новинки/i.test(msg.text || '')) {
    const sentList = await broadcastInnovationsToStudents(null);
    return bot.sendMessage(chatId, sentList.length > 0
      ? `✅ *Рассказ про нововведения, правила и 🛡️ Щит заморозки отправлен ученикам:*\n• ${sentList.join('\n• ')}`
      : '⚠️ Нет привязанных Telegram ID учеников.', { parse_mode: 'Markdown' });
  }
  const sFound = await findStudentByTgChatId(chatId);
  if (!sFound) {
    return bot.sendMessage(chatId, '🔥 Ударный режим и Щит заморозки доступны подключенным ученикам английского языка!');
  }
  const st = sFound.student;
  const actor = resolveStudentActor(st, chatId, msg.from);
  if (/shield|щит|innovations|новинки/i.test(msg.text || '')) {
    const lastLs = await getLatestLessonWithMaterials(st.id);
    const infoMsg = buildStudentInnovationsAndShieldMessage(st, actor);
    return sendCleanMessage(chatId, infoMsg, { reply_markup: buildStudentKeyboard(st, lastLs, chatId) });
  }
  const streakInfo = getStudentStreakReadOnly(st);
  const shields = typeof streakInfo.shields === 'number' ? streakInfo.shields : 1;

  let text = `🔥 *УДАРНЫЙ РЕЖИМ (STREAK): ${actor.name.toUpperCase()}* 🔥\n\n`;
  text += `🏆 Твоя серия активности: *${streakInfo.streak} подряд*!\n`;
  text += `🛡️ *Щиты заморозки стрика:* *${shields} из 3* (${'🛡️'.repeat(shields)}${'⚪'.repeat(Math.max(0, 3 - shields))})\n`;
  text += `⚡ Статус на сегодня: *${streakInfo.alreadyActiveToday ? '✅ Огонёк уже горит и защищён!' : '⏳ Чтобы зажечь огонёк сегодня, пройди практику (тест, 5+ карточек, ролевку или пришли фото ДЗ)!'}*\n\n`;
  text += `💡 *Как сохранить огонёк и заработать Щит:*\n`;
  text += `• Делай ДЗ и практикуйся в боте — между уроками огонёк держится до *7 дней*, щиты не сгорают!\n`;
  text += `• Если пропустишь больше недели — твой *🛡️ Щит заморозки* автоматически спасёт серию!\n`;
  text += `• Каждые *5 практик/ДЗ подряд* ты получаешь *+1 новый 🛡️ Щит*!\n\n`;
  text += `👇 Потренируйся прямо сейчас:`;

  const kb = [
    [{ text: '📖 Правило урока', callback_data: `student_grammar_rule:${st.id}` }, { text: '🎤 Голосовой челлендж', callback_data: `student_voice_challenge:${st.id}` }],
    [{ text: '📚 Мой словарик', callback_data: `student_vocab_bank:${st.id}` }, { text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${st.id}:0` }],
    [{ text: `🛡️ Нововведения и Щит (${shields}🛡️)`, callback_data: `student_innovations:${st.id}` }, { text: '🏆 Паспорт прогресса', callback_data: `student_milestone_card:${st.id}` }]
  ];
  await sendCleanMessage(chatId, text, { reply_markup: { inline_keyboard: kb } });
});

// Любое текстовое или голосовое сообщение — отправляем в ИИ
bot.on('message', async (msg) => {
  if (msg.text?.startsWith('/')) return; // Команды обрабатываются выше
  var chatId = msg.chat.id;

  // Автоматически запоминаем chat_id
  if (!CHAT_ID) CHAT_ID = ADMIN_CHAT_ID;
  if (String(chatId) !== ADMIN_CHAT_ID) {
    const parentFound = await findParentByTgChatId(chatId);
    if (parentFound) {
      const pSt = parentFound.student;
      const pDoss = parseStudentDossierBot(pSt);
      let parentInput = msg.text || '';
      if (!parentInput && (msg.voice || msg.video_note)) {
        try {
          const fId = msg.voice ? msg.voice.file_id : msg.video_note.file_id;
          const fExt = msg.voice ? 'ogg' : 'mp4';
          const fLink = await bot.getFileLink(fId);
          const fRes = await fetch(fLink);
          if (fRes.ok) {
            const fBuf = await fRes.arrayBuffer();
            parentInput = (await transcribeAudio(fBuf, `parent_${pSt.id}.${fExt}`)) || '';
          }
        } catch (_) {}
      }

      const isPaymentQuery = /(?:сколько\s+(?:я\s+|мы\s+|нам\s+)?долж|к\s+оплат|неоплачен|не\s+оплачен|оплат[аыуеи]|долг|сколько\s+(?:за|по)\s+урок|стоимость|баланс|расч[её]т|перевест[иь]|на\s+карт|сумм[ауе]|рубл|\bруб\b|\bbyn\b|вышло\s+за|за\s+какие\s+(?:числ|дат|дн))/i.test(parentInput || '');
      const parentKb = {
        inline_keyboard: buildParentKeyboard(pSt.id)
      };

      if (isPaymentQuery) {
        const payInfo = await buildParentPaymentStatusMessage(pSt);
        await sendCleanMessage(chatId, payInfo.text, { reply_markup: parentKb });
        await bot.sendMessage(ADMIN_CHAT_ID, `💳 *Запрос по оплате от родителя ученика ${pSt.name}:*\n💬 «${parentInput}»\n\n🤖 *Бот выдал точный расчёт:*\nНеоплаченных уроков: *${payInfo.unpaidCount}* | Итого: *${payInfo.totalAmount} BYN*`, { parse_mode: 'Markdown' }).catch(() => {});
        await bot.forwardMessage(ADMIN_CHAT_ID, chatId, msg.message_id).catch(() => {});
        return;
      }

      const pGreeting = getParentGreetingBot(pSt, pDoss, chatId);
      let smartParentReply = '';
      if (parentInput && parentInput.trim()) {
        try {
          bot.sendChatAction(chatId, 'typing');
          const { data: recentConducted } = await db.from('lessons').select('*').eq('student_id', pSt.id).eq('status', 'Проведен').order('date', { ascending: false }).limit(8);
          const lastLsP = (recentConducted || []).find(l => cleanHomeworkTextBot(l.homework || '').length > 5) || (recentConducted || [])[0] || await getLatestLessonWithMaterials(pSt.id);
          const { data: nextLsP } = await db.from('lessons').select('date, topic').eq('student_id', pSt.id).eq('status', 'Запланирован').order('date', { ascending: true }).limit(1).maybeSingle();
          const hwSumP = getHwCompletionSummary(pSt, lastLsP);
          const payInfoP = await buildParentPaymentStatusMessage(pSt);
          const nextDateP = nextLsP ? new Date(nextLsP.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : 'по расписанию (уточнит Игорь)';
          const freshHwClean = cleanHomeworkTextBot(lastLsP?.homework || '').slice(0, 700);
          const reportsHistory = (recentConducted || []).map(l => {
            const ds = new Date(l.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'long' });
            const hs = getHwCompletionSummary(pSt, l);
            const debM = (l.homework || '').match(/\[ДЕБРИФИНГ\]:([\s\S]*?)\[\/ДЕБРИФИНГ\]/);
            const repM = (l.homework || '').match(/\[ОТЧЕТ_РОДИТЕЛЮ\]:([\s\S]*?)\[\/ОТЧЕТ_РОДИТЕЛЮ\]/);
            const note = (debM?.[1] || (!/Шаг\s*1\./i.test(repM?.[1] || '') ? repM?.[1] : '') || '').replace(/\s+/g, ' ').trim().slice(0, 140);
            return `- ${ds}: "${(l.topic || 'Практика').replace(/_+/g, ' ')}" | ДЗ: ${hs.canSubmit ? 'сдано 100%' : hs.pct + '%'}${note ? ' | Итог: ' + note : ''}`;
          }).join('\n');

          const pPrompt = `Ты — умный, вежливый и внимательный ассистент преподавателя английского языка Игоря.
Тебе написал РОДИТЕЛЬ ученика: ${pSt.name} (${pSt.grade || ''}).
ОБРАЩЕНИЕ К РОДИТЕЛЮ: "${pGreeting}" (НИКОГДА не обращайся к родителю именем ребёнка!).
КОНТЕКСТ ПО УЧЕНИКУ:
- Постоянное расписание: ${pDoss.schedule || 'по договорённости'}
- Ближайший запланированный урок: ${nextDateP}
- Последняя тема проведённого урока: "${(lastLsP?.topic || 'Практика английского').replace(/_+/g, ' ')}"
- Текст свежего ДЗ: "${freshHwClean || 'не задавалось'}"
- Прогресс ребёнка по свежему ДЗ: ${hwSumP.pct}% (${hwSumP.canSubmit ? 'сдано/готово ✅' : 'в процессе 🔒'}). Сделано: ${hwSumP.doneText}. Осталось: ${hwSumP.leftText}. ${hwSumP.groupBreakdownText || ''}
- История последних проведённых уроков и отчётов:
${reportsHistory || 'пока нет проведённых уроков'}
- Оплата: неоплаченных проведённых уроков ${payInfoP.unpaidCount}, сумма к оплате ${payInfoP.totalAmount} BYN (стоимость 1 урока: ${Number(pSt.price) || 0} BYN)
- Серия активности (Streak): ${pDoss.streak || 0} дн. | Щиты заморозки: ${pDoss.shields ?? 1}/3
- Типичные ошибки / над чем работаем: ${pDoss.errors || 'грамматика и разговорная практика'}

СООБЩЕНИЕ РОДИТЕЛЯ: "${parentInput}"

ТВОЯ ЗАДАЧА:
Ответь родителю тепло, на "Вы", по делу и с заботой (до 900 символов, без звёздочек **; начинай строго с «${pGreeting}»; говори о ребёнке в 3-м лице; КОНФИДЕНЦИАЛЬНОСТЬ: ты знаешь информацию ТОЛЬКО об этом одном ученике и НИКОГДА не обсуждаешь других учеников):
- Если спрашивают про все отчёты, прошлые уроки, свежее ДЗ, прогресс ребёнка, расписание, успехи, ошибки или как помочь дома — дай точный, развёрнутый ответ на основе реальных данных выше!
- Если вопрос требует личного решения преподавателя (перенос урока, индивидуальная просьба) — ответь вежливо, что уже передал информацию Игорю и он скоро ответит лично.
- В конце напомни, что полные отчёты, свежее ДЗ и баланс всегда доступны по кнопкам ниже.`;
          const pRes = await executeFunctionCall('generate_lesson_plan', { prompt: pPrompt });
          if (pRes?.generated_plan) smartParentReply = pRes.generated_plan;
        } catch (_) {}
      }

      const finalParentMsg = smartParentReply || `${pGreeting} Я передал ваше сообщение преподавателю Игорю (по ученику ${pSt.name}).`;
      await sendCleanMessage(chatId, finalParentMsg, { reply_markup: parentKb });
      await bot.sendMessage(ADMIN_CHAT_ID, `👨‍👩‍👧 *Сообщение от родителя ученика ${pSt.name}:*\n💬 «${parentInput || '[Медиа/Голосовое]'}»\n\n🤖 *Как бот ответил родителю:*\n${finalParentMsg}`, { parse_mode: 'Markdown' }).catch(() => {});
      await bot.forwardMessage(ADMIN_CHAT_ID, chatId, msg.message_id).catch(() => {});
      return;
    }
    const found = await findStudentByTgChatId(chatId);
    if (!found) {
      const autoParent = await tryAutoBindParentByUsername(chatId, msg.from);
      if (autoParent) return;
      return bot.sendMessage(chatId, '🔒 Доступ только по ссылке-приглашению преподавателя.');
    }
    const st = found.student;
    if (msg.document) return; // Документы учеников полностью обрабатываются автономным bot.on('document') выше
    const actor = resolveStudentActor(st, chatId, msg.from);
    let studentText = msg.text || '';
    const isPhotoSubmission = !!(msg.photo && msg.photo.length > 0);
    const isVoiceSubmission = !!(msg.voice || msg.video_note);

    // Автономная ИИ-проверка фото от ученика (сам отличает [NOT_NOTEBOOK] / [SCHOOL_HW] / наше репетиторское ДЗ, проверяет и засчитывает без участия Игоря!)
    if (isPhotoSubmission) {
      try {
        const optimalPhoto = pickOptimalTelegramPhoto(msg.photo);
        const largestPhoto = msg.photo[msg.photo.length - 1];
        const photoUrl = await bot.getFileLink(optimalPhoto.file_id);
        let base64ImageUrl = photoUrl;
        try {
          const pRes = await fetch(photoUrl);
          if (pRes.ok) {
            const pBuf = await pRes.arrayBuffer();
            base64ImageUrl = `data:image/jpeg;base64,${Buffer.from(pBuf).toString('base64')}`;
          }
        } catch (_) {}

        await processAutonomousStudentHomeworkSubmission(msg, st, actor, {
          kind: 'image',
          base64ImageUrl,
          fileId: largestPhoto.file_id,
          mediaKind: 'photo',
          fileName: 'notebook_photo.jpg',
          caption: msg.caption || ''
        });
        return;
      } catch (photoErr) {
        console.error('Photo submission error:', photoErr.message);
        const fallbackPhotoId = msg.photo?.[msg.photo.length - 1]?.file_id;
        if (fallbackPhotoId) {
          await bot.sendPhoto(ADMIN_CHAT_ID, fallbackPhotoId, {
            caption: `⚠️ [Технический сбой при чтении фото — ДЗ вслепую не зачтено]\n👤 Ученик: ${actor.displayLabel}\nОшибка: ${String(photoErr.message || photoErr).slice(0, 250)}`
          }).catch(() => {});
        }
        await sendCleanMessage(chatId, `📸 Фото получил, ${actor.name}, но при загрузке произошла секундная заминка связи, поэтому прогресс пока не изменён. Отправь это же фото ещё раз через 15 секунд — я сразу проверю и зачту его! 🔄`, { reply_markup: buildStudentKeyboard(st, null, chatId) }).catch(() => {});
        return;
      }
    }

    // Явный текстовый запрос помощи со школьным ДЗ (НЕ перехватываем обычные новости типа «в школе получил 8»!)
    const schoolHwReq = activeSchoolHwRequests.get(String(chatId));
    const schoolHwReqFresh = schoolHwReq && (Date.now() - (schoolHwReq.timestamp || 0) < 30 * 60 * 1000);
    if (schoolHwReq && !schoolHwReqFresh) activeSchoolHwRequests.delete(String(chatId));
    const isExplicitSchoolText = !isPhotoSubmission && (
      schoolHwReqFresh ||
      /(?:помоги|проверь|разбери|объясни|реши|сдела).*школ|школьн\w*\s+(?:дз|домаш|задан|упражн|сочинен|текст)/i.test(studentText || '')
    );

    if (isExplicitSchoolText && studentText.trim()) {
      // СРАЗУ помогаем ребёнку с текстовым школьным ДЗ (без ожидания ручного согласования и НЕ засчитывая за карточку нашего урока!)
      activeSchoolHwRequests.delete(String(chatId));
      bot.sendChatAction(chatId, 'typing');
      const lastLsSch = await getLatestLessonWithMaterials(st.id);
      const shwAcademic = await fetchAcademicGrammarReference(studentText || '').catch(() => null);
      const schoolTextPrompt = `Ты — добрый, умный и внимательный преподаватель английского языка для ученика ${actor.name} (${st.grade || 'школьник'}).
Ученик просит помочь со ШКОЛЬНЫМ домашним заданием или упражнением по английскому:
"${studentText}"
${shwAcademic ? `\nАКАДЕМИЧЕСКАЯ СПРАВКА ПО ПРАВИЛУ (${shwAcademic.sourceName}):\n"${shwAcademic.excerpt.slice(0, 1400)}"\n` : ''}
ТВОЯ ЗАДАЧА:
1. 📖 Просто и понятно (на уровне "${st.grade || 'школы'}") объясни правило, которое проверяется в этом школьном задании.
2. 🔍 Если ученик прислал свой черновик/ответы — похвали за верные места, разбери каждую ошибку и покажи, как написать правильно и почему.
3. ✏️ Если ученик прислал само условие упражнения — разбери по шагам каждый пункт с понятными подсказками и объяснением, чтобы ребёнок легко понял тему и выполнил задание на отличную оценку.
Пиши тепло (на "ты"), с эмодзи, без символов ** и ###!`;

      let schoolHelpReply = '';
      try {
        const shwRes = await executeFunctionCall('generate_lesson_plan', { prompt: schoolTextPrompt });
        schoolHelpReply = shwRes?.generated_plan || '';
        if (!schoolHelpReply) {
          const directSchoolReply = await askAI(schoolTextPrompt, '', null, true, true, null, true);
          if (directSchoolReply && !/Не удалось получить ответ/i.test(directSchoolReply)) {
            schoolHelpReply = directSchoolReply;
          }
        }
      } catch (shwErr) {
        console.error('Direct school text help error:', shwErr.message);
      }
      if (!schoolHelpReply) {
        schoolHelpReply = `Пришли, пожалуйста, фото страницы школьного учебника/тетради или напиши предложения по пунктам (1, 2, 3...) — и я сразу подробно разберу каждое предложение и правило! 💪`;
      }

      const fullStudentSchoolMsg =
        `🎒 *Помощь со школьным ДЗ для ${actor.name}!* ✨\n\n` +
        `${schoolHelpReply}\n\n` +
        `📌 _Это разбор твоего школьного задания (наше репетиторское ДЗ по уроку «${lastLsSch?.topic || 'Английский'}» выполняется отдельно по карточке в тетради). Если что-то непонятно — спрашивай!_ 😊`;

      await sendCleanMessage(chatId, fullStudentSchoolMsg, {
        reply_markup: buildStudentKeyboard(st, lastLsSch, chatId)
      });
      await sendCleanMessage(ADMIN_CHAT_ID,
        `🎒 [ШКОЛЬНОЕ ДЗ ТЕКСТОМ — бот сразу помог ${actor.displayLabel}, наше ДЗ НЕ зачтено]:\n\n` +
        `🗣 Запрос ученика:\n«${studentText}»\n\n` +
        `🤖 Помощь и объяснение бота:\n${schoolHelpReply}`,
        { reply_markup: { inline_keyboard: [[{ text: '🎤 Дополнить от себя ученику', callback_data: `teacher_reply_st:${st.id}` }]] } }
      ).catch(() => {});
      return;
    }
    if (isVoiceSubmission) {
      try {
        bot.sendChatAction(chatId, 'typing');
        const fId = msg.voice ? msg.voice.file_id : msg.video_note.file_id;
        const fExt = msg.voice ? 'ogg' : 'mp4';
        const fLink = await bot.getFileLink(fId);
        const fRes = await fetch(fLink);
        if (fRes.ok) {
          const fBuf = await fRes.arrayBuffer();
          studentText = (await transcribeAudio(fBuf, `student_${st.id}.${fExt}`)) || '';
        }
      } catch (ve) {
        console.error('Student voice transcribe error:', ve.message);
      }
    }

    if (isVoiceSubmission && activeVoiceChallenges.has(String(chatId))) {
      const vcObj = activeVoiceChallenges.get(String(chatId));
      // [FIX] TTL 60 минут: просроченный челлендж не перехватывает голосовые сообщения
      if (!vcObj.createdAt || Date.now() - vcObj.createdAt > 60 * 60 * 1000) {
        activeVoiceChallenges.delete(String(chatId));
        schedulePersistBotSessions();
      } else {
      activeVoiceChallenges.delete(String(chatId));
      schedulePersistBotSessions();
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const rawProg = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
      const progressSnapshot = snapshotPracticeProgressBot(rawProg);
      rawProg.completedSteps.grammar = true;
      let updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
      const commit = await commitPracticeProgressBot(st, lastLs, actor, rawProg, progressSnapshot, chatId, msg.from);
      const progressSaved = commit.saved;
      updatedProg = commit.summary;
      const totalXp = progressSaved
        ? addStudentXp(st.id, lastLs?.id, msg.from?.id || chatId, actor.name, 15, actor?.tagKey || '')
        : (rawProg.userScores?.[String(msg.from?.id || chatId)]?.xp || 0);
      const rewardNote = progressSaved ? '+15 XP' : 'прогресс не записан, XP не начислены';
      const newStreak = getActorStreakAndShieldsBot(st, null, actor).streak;

      const vcEvalPrompt = `Ты — добрый, вдохновляющий детский преподаватель английского для ${actor.name} (${st.grade || 'школьник'}).
Ученик проходил 15-секундный Голосовой челлендж (Speaking Challenge) по теме "${vcObj.topic}":
ЗАДАННЫЕ ФРАЗЫ:
${vcObj.challengeText}

РАСПОЗНАННАЯ РЕЧЬ УЧЕНИКА (Whisper):
"${studentText || '[ученик прочитал фразы вслух]'}"

Похвали ${actor.name} за смелость и произношение (до 600 символов, без символов **), отметь, какие фразы прозвучали здорово, мягко подскажи, если какое-то слово можно произнести ещё чётче, и ${progressSaved ? 'поздравь с получением +15 XP' : 'объясни, что из-за технической ошибки прогресс пока не засчитан'}, серия 🔥 ${newStreak}!`;
      const vcEvalRes = await executeFunctionCall('generate_lesson_plan', { prompt: vcEvalPrompt });
      const vcFeedback = vcEvalRes.generated_plan || `Отличное произношение, ${actor.name}! Ты супер-смело прочитал(а) предложения вслух! 🎤🌟`;

      const vcStudentReply = `🎤 *Голосовой челлендж выполнен, ${actor.name}! (${rewardNote})* 🌟\n\n${vcFeedback}\n\n📊 *Готовность ДЗ: ${updatedProg.pct}%* | 🏆 *Твой опыт: ${totalXp} XP*\n🔥 *Ударный режим: ${newStreak} дн. подряд!*`;
      await sendCleanMessage(chatId, vcStudentReply, { reply_markup: buildStudentKeyboard(st, lastLs, chatId) });

      await bot.forwardMessage(ADMIN_CHAT_ID, chatId, msg.message_id).catch(() => {});
      await sendCleanMessage(ADMIN_CHAT_ID,
        `🎤 [Голосовой челлендж выполнен — ${actor.displayLabel} (${rewardNote})]:\n` +
        `📊 Готовность ДЗ: ${updatedProg.pct}%\n` +
        `🗣 Распознано Whisper: «${studentText || 'голосовое'}»\n\n` +
        `🤖 ОС бота ученику:\n${vcFeedback}`,
        { reply_markup: { inline_keyboard: [[{ text: '🎤 Ответить ученику', callback_data: `teacher_reply_st:${st.id}` }]] } }
      ).catch(() => {});
      return;
      } // конец else (TTL челленджа пройден)
    }

    if (activeRoleplaySessions.has(String(chatId)) && studentText) {
      const rpObj = activeRoleplaySessions.get(String(chatId));
      // [FIX] TTL 30 минут: просроченная ролевка удаляется, сообщение идёт обычным путём
      if (!rpObj.createdAt || Date.now() - rpObj.createdAt > 30 * 60 * 1000) {
        activeRoleplaySessions.delete(String(chatId));
        schedulePersistBotSessions();
      } else {
      rpObj.history.push(`${actor.name}: ${studentText}`);
      const isFinalTurn = rpObj.turn >= 3;
      if (isFinalTurn) {
        activeRoleplaySessions.delete(String(chatId));
      } else {
        rpObj.turn += 1;
        activeRoleplaySessions.set(String(chatId), rpObj);
      }
      schedulePersistBotSessions();

      const lastLs = await getLatestLessonWithMaterials(st.id);
      if (isFinalTurn) {
        const rawProg = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
        const progressSnapshot = snapshotPracticeProgressBot(rawProg);
        rawProg.completedSteps.grammar = true;
        let updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
        const commit = await commitPracticeProgressBot(st, lastLs, actor, rawProg, progressSnapshot, chatId, msg.from);
        const progressSaved = commit.saved;
        updatedProg = commit.summary;
        const totalXp = progressSaved
          ? addStudentXp(st.id, lastLs?.id, msg.from?.id || chatId, actor.name, 15, actor?.tagKey || '')
          : (rawProg.userScores?.[String(msg.from?.id || chatId)]?.xp || 0);
        const rewardNote = progressSaved ? '+15 XP' : 'прогресс не записан, XP не начислены';
        const newStreak = getActorStreakAndShieldsBot(st, null, actor).streak;

        const finishPrompt = `Ты завершаешь 3-ходовую мини-ролевку с учеником ${actor.name} по теме "${rpObj.topic}" (интересы: ${rpObj.interests}).
Диалог:
${rpObj.history.join('\n')}
Попрощайся в образе персонажа (1 фраза на английском), затем тепло похвали ${actor.name} по-русски за смелость и английский, мягко поправь 1 ошибку (если была) и ${progressSaved ? 'поздравь с получением +15 XP' : 'скажи, что прогресс временно не записался и XP не начислены'}! Без звёздочек **!`;
        const finRes = await executeFunctionCall('generate_lesson_plan', { prompt: finishPrompt });
        const finText = finRes?.generated_plan || (progressSaved ? `Браво, ${actor.name}! Отличная беседа! +15 XP твои! 🏆` : `Браво, ${actor.name}! Отличная беседа! Прогресс временно не записался, поэтому XP пока не начислены.`);
        await sendCleanMessage(chatId, `🎭 *МИНИ-РОЛЕВКА ЗАВЕРШЕНА! (${rewardNote})* 🏆\n\n${finText}\n\n📊 *Готовность ДЗ: ${updatedProg.pct}%* | ⭐ *Опыт: ${totalXp} XP* | 🔥 *Стрик: ${newStreak} дн.*`, {
          reply_markup: buildStudentKeyboard(st, lastLs, chatId)
        });
        await sendCleanMessage(ADMIN_CHAT_ID, `🎭 [Копия: ${actor.displayLabel} завершил(а) Мини-ролевку (${rewardNote})]:\n\n${rpObj.history.join('\n')}\n\n🤖 Итог:\n${finText}`).catch(() => {});
      } else {
        const nextPrompt = `Ты продолжаешь 3-ходовую мини-ролевку (сейчас ход ${rpObj.turn} из 3) с учеником ${actor.name} (${st.grade || ''}) по теме "${rpObj.topic}".
История диалога:
${rpObj.history.join('\n')}
Ответь в образе персонажа 1-2 короткими простыми фразами на английском (мягко и естественно похвали/отреагируй на реплику ученика и задай следующий простой вопрос). Без звёздочек **!
Последней строкой добавь: EN_LINE: <только английская фраза для озвучки>`;
        const nextRes = await executeFunctionCall('generate_lesson_plan', { prompt: nextPrompt });
        const rawReply = nextRes?.generated_plan || `Cool! And what do you like doing in your free time?\nEN_LINE: Cool! And what do you like doing in your free time?`;
        const enMatch = rawReply.match(/EN_LINE:\s*(.+)$/m);
        const enPhrase = enMatch ? enMatch[1].trim() : rawReply;
        const cleanReply = rawReply.replace(/EN_LINE:.*$/m, '').trim();
        rpObj.history.push(`AI: ${cleanReply}`);
        activeRoleplaySessions.set(String(chatId), rpObj);
        schedulePersistBotSessions();

        await sendCleanMessage(chatId, `🎭 *МИНИ-РОЛЕВКА (Ход ${rpObj.turn} из 3)*\n\n${cleanReply}\n\n💬 _Твой ответ (текстом или голосом):_`);
        if (enPhrase) await sendTtsAudio(chatId, enPhrase, 'Roleplay', '🔊 Послушай ответ персонажа');
      }
      if (msg.voice || msg.video_note) {
        await bot.forwardMessage(ADMIN_CHAT_ID, chatId, msg.message_id).catch(() => {});
        if (!isFinalTurn && studentText) {
          await sendCleanMessage(ADMIN_CHAT_ID, `🎤 [Расшифровка голосового от ${actor.displayLabel} — Мини-ролевка]:\n«${studentText}»`).catch(() => {});
        }
      }
      return;
      } // конец else (ролевка активна)
    }

    if (activeStudentQuizzes.has(String(chatId)) && studentText) {
      const quizObj = activeStudentQuizzes.get(String(chatId));
      // [FIX] TTL 60 минут: просроченный квиз не перехватывает обычные текстовые сообщения
      if (!quizObj.createdAt || Date.now() - quizObj.createdAt > 60 * 60 * 1000) {
        activeStudentQuizzes.delete(String(chatId));
        schedulePersistBotSessions();
      } else {
      activeStudentQuizzes.delete(String(chatId));
      schedulePersistBotSessions();
      const lastLs = await getLatestLessonWithMaterials(st.id);
      const rawProgQ = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
      const progressSnapshot = snapshotPracticeProgressBot(rawProgQ);
      rawProgQ.completedSteps.quiz = true;
      let updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
      const commit = await commitPracticeProgressBot(st, lastLs, actor, rawProgQ, progressSnapshot, chatId, msg.from);
      const progressSaved = commit.saved;
      updatedProg = commit.summary;
      const totalXp = progressSaved
        ? addStudentXp(st.id, lastLs?.id, msg.from?.id || chatId, actor.name, 10, actor?.tagKey || '')
        : (rawProgQ.userScores?.[String(msg.from?.id || chatId)]?.xp || 0);
      const rewardNote = progressSaved ? '+10 XP' : 'XP не начислены: прогресс не записался';
      const newStreak = getActorStreakAndShieldsBot(st, null, actor).streak;

      const evalPrompt = `Ученик ${actor.name} (${st.grade || ''}) решал твой мини-квиз по английскому:\nКВИЗ:\n${quizObj.quizText}\n\nОТВЕТЫ УЧЕНИКА:\n"${studentText}"\n\nПроверь ответы дружелюбно и понятно (обращайся напрямую к ученику ${actor.name} на "ты", до 800 символов): похвали за правильные ответы, мягко объясни ошибки и правило (если есть) и поздравь с серией 🔥 ${newStreak} выполненных заданий подряд!`;
      const evalRes = await executeFunctionCall('generate_lesson_plan', { prompt: evalPrompt });
      const feedback = evalRes.generated_plan || `Отличная работа, ${actor.name}! 🔥 Твоя серия: ${newStreak}!`;
      // [FIX] записываем ошибку только при РЕАЛЬНОЙ ошибке: похвалы вида «ни одной ошибки / без ошибок / всё верно» больше не попадают в досье
      const quizHasMistakes = /ошиб|не совсем|правильно будет|вместо|нужно использовать/i.test(feedback)
        && !/ошибок нет|без ошибок|ни одной ошибки|не допустил\(?а?\)?\s*ни|вс[её]\s+(верно|правильно)/i.test(feedback);
      if (quizHasMistakes) {
        await saveHwWarmupErrorsToDossier(st, `Мини-квиз (ответ "${studentText.slice(0, 80)}"): ${feedback.slice(0, 200)}`, actor.name, `Мини-квиз: ошибка в "${studentText.slice(0, 60)}"`).catch(() => {});
      }
      const studentQuizReply = `🌟 *Проверка твоего мини-квиза:*\n\n${feedback}\n\n📊 *Готовность ДЗ: ${updatedProg.pct}%*\n⭐ *${rewardNote}; всего XP: ${totalXp}*\n🔥 *Твой стрик: ${newStreak}*`;
      await bot.sendMessage(chatId, studentQuizReply, {
        parse_mode: 'Markdown',
        reply_markup: buildStudentKeyboard(st, lastLs, chatId)
      }).catch(() => bot.sendMessage(chatId, feedback));
      await bot.sendMessage(ADMIN_CHAT_ID, `📨 *Копия: ${actor.displayLabel} решил(а) мини-квиз в боте*\n📊 *Готовность ДЗ:* ${updatedProg.pct}%\n${updatedProg.groupBreakdownText ? `👥 *В группе:*\n${updatedProg.groupBreakdownText}\n` : ''}✅ *Сделано:* ${updatedProg.doneList.join(', ')}\n⏳ *Осталось:* ${updatedProg.todoList.join(', ') || 'Ничего'}\n\n💬 *Ответы ученика:*\n«${studentText}»\n\n🤖 *Что бот ответил и как объяснил ошибки:*\n${feedback}`, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '🎤 Ответить ученику', callback_data: `teacher_reply_st:${st.id}` }]] }
      }).catch(() => {});
      return;
      } // конец else (TTL квиза пройден)
    }

    const trimmed = studentText.trim();
    const lower = trimmed.toLowerCase();

    const lastLs = await getLatestLessonWithMaterials(st.id);
    const { cleanHw: rawCleanHw, cards } = extractAttachedCards(lastLs?.homework || '');
    const cleanHw = rawCleanHw.split('\\n[МАТЕРИАЛЫ]:')[0]
      .replace(/(?:🔑|🎯)?\s*(?:КЛЮЧИ|ОТВЕТЫ)\s+ДЛЯ\s+(?:ПРЕПОДАВАТЕЛЯ|УЧИТЕЛЯ)[\s\S]*?(?=\n\n|$)/gi, '')
      .replace(/\[(?:ДЕБРИФИНГ|КАСТОМНЫЙ_ОТЧЕТ|ОТЧЕТ_РОДИТЕЛЮ|СЦЕНАРИЙ_УРОКА|ПРЕЗЕНТАЦИЯ)\]:[\s\S]*?\[\/(?:ДЕБРИФИНГ|КАСТОМНЫЙ_ОТЧЕТ|ОТЧЕТ_РОДИТЕЛЮ|СЦЕНАРИЙ_УРОКА|ПРЕЗЕНТАЦИЯ)\]/g, '')
      .replace(/\[ДЗ_ПРОГРЕСС:\d+%\]/g, '')
      .replace('[ДЗ_ПРОВЕРЕНО]', '')
      .replace('[ДЗ_СДАНО]', '')
      .replace('[ОТПРАВИТЬ_В_ТГ]', '')
      .replace('[ОТПРАВИТЬ_РОДИТЕЛЮ_В_ТГ]', '')
      .replace('[ПЕРЕНЕСЕН_В_ТГ]', '')
      .trim();
    const scenario = lastLs?._mergedScenario || extractLessonScenario(lastLs?.homework || '');

    // 1. Быстрый перехват: Ученик спрашивает про нововведения / Щит заморозки / правила работы бота
    const isAskingAboutInnovationsOrShield = /что\s*за\s*щит|какие\s*нововведен|нововведен|обновлен|правила\s*бота|заморозк|как\s*работает\s*щит|про\s*щит/i.test(lower);
    if (isAskingAboutInnovationsOrShield && !isVoiceSubmission) {
      const infoMsg = buildStudentInnovationsAndShieldMessage(st, actor);
      await sendCleanMessage(chatId, infoMsg, { reply_markup: buildStudentKeyboard(st, lastLs, chatId) });
      await bot.sendMessage(ADMIN_CHAT_ID, `🛡️ *${actor.displayLabel}* спросил(а) в чате про нововведения/Щит («${studentText}») — бот подробно рассказал все правила!`, { parse_mode: 'Markdown' }).catch(() => {});
      return;
    }

    // 1б. Быстрый перехват: Ученик просит объяснить правило урока («объясни правило», «расскажи правило», «какое правило»)
    const isAskingForGrammarRule = /(?:объясни|расскажи|напомни|покажи|какое)\s*(?:мне\s*)?(?:правил[оа]|грамматик[уи])|не\s*понял[а]?\s*(?:правил|тему)|правило\s*урока/i.test(lower);
    if (isAskingForGrammarRule && !isVoiceSubmission) {
      bot.sendChatAction(chatId, 'typing');
      const { ruleText: ruleExplanation, academicRef } = await generateFullAcademicRuleExplanation(st, actor, lastLs, studentText, '');
      const rawProg = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
      const progressSnapshot = snapshotPracticeProgressBot(rawProg);
      rawProg.completedSteps.grammar = true;
      let updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
      const commit = await commitPracticeProgressBot(st, lastLs, actor, rawProg, progressSnapshot, chatId, msg.from);
      const progressSaved = commit.saved;
      updatedProg = commit.summary;
      const persistenceNote = progressSaved ? '' : '\n\n⚠️ Правило отправлено, но прогресс не записался в базу и не был засчитан.';
      await sendCleanMessage(chatId, `📖 Правило: ${lastLs?.topic || 'English'}\n\n${ruleExplanation}${persistenceNote}`, {
        reply_markup: buildStudentKeyboard(st, lastLs, chatId)
      });
      await sendCleanMessage(ADMIN_CHAT_ID, `📖 [Копия для преподавателя${academicRef ? ` • 🌐 ${academicRef.sourceName}` : ''}]: ${actor.displayLabel} попросил(а) объяснить правило («${studentText}»):\n\n${ruleExplanation}`).catch(() => {});
      return;
    }

    // 1в. Быстрый перехват: Ученик прямо просит прислать само ДЗ («а какое дз», «скинь дз», «где дз»)
    const isAskingForHw = /какое\s*(?:то)?\s*дз|скинь\s*(?:мне)?\s*дз|где\s*дз|что\s*задано|какое\s*задание|дай\s*дз|мое\s*дз|напомни\s*дз/i.test(lower);
    if (isAskingForHw && !isVoiceSubmission) {
      if (cards && cards.length > 0) {
        await sendCardsToChat(chatId, cards, '🖼 Карточка к домашнему заданию');
      }
      const progNow = getHwCompletionSummary(st, lastLs, chatId, msg.from);
      const replyHw = cleanHw 
        ? `📚 *Вот твоё домашнее задание, ${actor.name}:*\n📊 *Текущая готовность: ${progNow.pct}%*\n\n${cleanHw}\n\n📸 *ОБЯЗАТЕЛЬНО ДЛЯ СДАЧИ:* выполни письменное упражнение с карточки от руки в тетради и пришли сюда *фото своей тетрадки*! Только после проверки фото откроется кнопка «✅ Я сделал(а) ДЗ!» 👍`
        : `📚 *Домашнее задание:*\nПовторить слова и правила прошедшего урока. Если нужно уточнить задание — напиши сюда! 👍`;

      const kb = buildStudentKeyboard(st, lastLs, chatId);
      await bot.sendMessage(chatId, replyHw, { parse_mode: 'Markdown', reply_markup: kb }).catch(() => bot.sendMessage(chatId, replyHw));
      await bot.sendMessage(ADMIN_CHAT_ID, `📨 *Копия: ${actor.displayLabel} спросил(а) про ДЗ:* «${studentText}»\n📊 *Готовность ДЗ:* ${progNow.pct}%\n${progNow.groupBreakdownText ? `👥 *В группе:*\n${progNow.groupBreakdownText}\n` : ''}\n🤖 *Отправлено ученику:*\n${replyHw}`, { parse_mode: 'Markdown' }).catch(() => {});
      return;
    }

    // 2. УМНЫЙ ИИ-МАРШРУТИЗАТОР СООБЩЕНИЙ УЧЕНИКА (понимает: сдача ДЗ / вопрос по теме урока / не по теме или орг. вопрос)
    const { data: nextPlannedLs } = await db.from('lessons')
      .select('date, topic')
      .eq('student_id', st.id)
      .eq('status', 'Запланирован')
      .order('date', { ascending: true })
      .limit(1)
      .maybeSingle();
    const nextLessonInfo = nextPlannedLs
      ? new Date(nextPlannedLs.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
      : 'пока не назначен в календаре (Игорь уточнит время)';
    const currentProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);

    let aiAnalysis = null;
    try {
      const looksLikeGrammarQ = /\?|почему|зачем|когда|какая\s+разница|отлича|перевод|как\s+сказать|артикл|время|глагол|местоимен|present|past|future|have|has|did|does|yet|already|just|ever|never/i.test(studentText);
      const routerAcademic = looksLikeGrammarQ
        ? await fetchAcademicGrammarReference(`${lastLs?.topic || ''} ${studentText}`).catch(() => null)
        : null;

      const fullLessonContextForRouter = extractAllLessonMaterials(lastLs, st).slice(0, 6500);
      const routerPrompt = `Ты — умный, добрый и внимательный ИИ-помощник преподавателя английского языка Игоря.
Тебе написал ученик: ${actor.displayLabel} (${st.grade || 'школьник'}).
ПОЛНЫЙ КОНТЕКСТ УЧЕНИКА (текущий урок, слайды презентации, сценарий, словарь, ошибки и хронология прошлых уроков):
"""
${fullLessonContextForRouter || `Тема: "${lastLs?.topic || 'Английский язык'}"`}
"""
Заданное репетиторское ДЗ по карточке:
"${cleanHw || 'повторить слова и правила урока'}"
${routerAcademic ? `АКАДЕМИЧЕСКАЯ СПРАВКА ПО ГРАММАТИКЕ (${routerAcademic.sourceName}):\n"${routerAcademic.excerpt.slice(0, 1600)}"\n` : ''}
Следующий запланированный урок: ${nextLessonInfo}.
Текущий прогресс выполнения нашего ДЗ учеником: ${currentProg.pct}% (Сделано: ${currentProg.doneList.join(', ') || 'пока ничего'}; Осталось: ${currentProg.todoList.join(', ') || 'всё готово'}).
СТРОГОЕ ОГРАНИЧЕНИЕ ПО ПРОГРАММЕ: Ученик в "${st.grade || 'школе'}". НИКОГДА не используй грамматику будущих классов (например, для 4 класса и Present Simple запрещены Present Perfect / have been / V3)!

СООБЩЕНИЕ УЧЕНИКА (${isVoiceSubmission ? 'Голосовое сообщение' : 'Текст'}):
"${studentText}"

Определи, что именно пишет ученик, и верни СТРОГО валидный JSON без лишнего текста:
1) "intent": выбери ОДНО из четырёх:
   - "homework_submission" — ТОЛЬКО если ученик реально прислал выполненные английские предложения/ответы ИМЕННО ПО ПУНКТАМ НАШЕГО РЕПЕТИТОРСКОГО ДЗ выше ("${(cleanHw || '').slice(0, 140)}"). НИКОГДА не выбирай "homework_submission", если это школьное упражнение на другую тему, вопрос, новость или оценка в школе!
   - "school_hw_help" — если ученик прислал ШКОЛЬНОЕ упражнение/сочинение/предложения из школьного учебника (не совпадающие с нашим репетиторским ДЗ) или просит помочь сделать/проверить школьную домашку. Помоги подробно и по-доброму: объясни правило на уровне "${st.grade || 'школы'}", проверь написанное или разбери каждый пункт по шагам!
   - "topic_question" — если ученик задаёт ЛЮБОЙ вопрос по английскому языку, правилу, словам, переводу, произношению или не понимает, как делать задание.
   - "off_topic_or_chat" — если ученик делится новостями/оценками в школе («я тест на 8 написала», «получил 10»), пишет орг. сообщение («привет», «спасибо», «опоздаю», «когда урок?»), шутит или задаёт любой общий вопрос. Отреагируй живо, тепло и по-человечески!

2) Поля JSON:
{
  "intent": "homework_submission" | "school_hw_help" | "topic_question" | "off_topic_or_chat",
  "is_fully_done": true/false (для homework_submission: выполнены ли все пункты письменного задания),
  "score_percent": число от 0 до 100 (оценка правильности ДЗ для homework_submission),
  "what_is_done": "Что именно ученик уже сделал (конкретно по пунктам)",
  "what_is_left": "Что осталось доделать ученику по ДЗ",
  "errors_made": "Конкретные ошибки ученика с правильным вариантом (или 'Ошибок нет')",
  "warmup_next_lesson": "2-3 коротких предложения для 5-минутки на следующий урок по ошибкам ученика (или пустая строка)",
  "explanation_given": "Краткое резюме для учителя Игоря: какие рекомендации ты дал и как объяснил ошибки/вопрос ученику",
  "tts_phrase": "Если ученик спрашивает, как читается/произносится/говорится английское слово или фраза — укажи здесь эту английскую фразу (иначе пустая строка)",
  "student_reply": "Твой прямой ответ ученику ${actor.name} (на 'ты', дружелюбно, живо, с эмодзи, БЕЗ символов ** и ###). Если school_hw_help — подробно объясни школьное правило, разбери каждый пункт и мягко отметь, что это помощь со школьным ДЗ, а нашу карточку урока он может прислать на фото отдельно. Если homework_submission — похвали, разбери каждый пункт и объясни ошибки простыми словами. Если topic_question — понятно и полно объясни любой вопрос по английскому с 2 примерами. Если off_topic_or_chat — ответь умно, тепло и по смыслу на любой вопрос ребёнка!"
}`;

      const routeRes = await executeFunctionCall('generate_lesson_plan', { prompt: routerPrompt, no_generic_fallback: true });
      const jsonMatch = routeRes.generated_plan?.match(/\{[\s\S]*\}/);
      if (jsonMatch) aiAnalysis = JSON.parse(jsonMatch[0]);
    } catch (errRoute) {
      console.error('Student AI router error:', errRoute.message);
    }

    const looksLikeQuestionOrChat = /\?|(?:^|\s)(?:почему|зачем|как|что|когда|где|кто|какой|какая|какие|объясни|помоги|переведи|скажи|привет|здравств|спасибо|тест|оценк|получил)/i.test(trimmed);
    const detectedIntent = resolveStudentIntent(aiAnalysis?.intent, looksLikeQuestionOrChat, !!(lastLs && cleanHw));

    // СЦЕНАРИЙ А: Помощь со школьным ДЗ, вопрос по английскому ИЛИ любое свободное сообщение ребёнка
    if (detectedIntent === 'school_hw_help' || detectedIntent === 'topic_question' || detectedIntent === 'off_topic_or_chat') {
      let replyToStudent = aiAnalysis?.student_reply || '';
      let studentKnowledgeMemory = null;
      if (!replyToStudent) {
        try {
          const memoryLessons = await fetchAllStudentLessons(st.id);
          studentKnowledgeMemory = buildStudentMemory(st, memoryLessons, parseStudentDossierBot(st));
          const studentMemoryPrompt = memoryForPrompt(studentKnowledgeMemory);
          const fallbackFreePrompt = `Ты — добрый, умный и вдохновляющий ИИ-наставник по английскому для ученика ${actor.name} (${st.grade || 'школьник'}).
Контекст уроков ученика:
${studentMemoryPrompt || extractAllLessonMaterials(lastLs, st).slice(0, 3500)}
Следующий урок: ${nextLessonInfo}.
СТРОГОЕ ОГРАНИЧЕНИЕ ПО КЛАССУ И ТЕМЕ: Ученик учится в "${st.grade || 'школе'}", текущая тема — "${lastLs?.topic || 'Английский язык'}". НИКОГДА не давай грамматику старше программы ученика (например, для 4 класса и темы Present Simple КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНЫ Present Perfect, just/ever/yet, have/has + V3 и Present Perfect Continuous!).
Ученик написал: "${studentText}".
Ответь живо, понятно и подробно на "ты" (до 1200 символов, без звёздочек ** и ###): ответь на ЛЮБОЙ вопрос ребёнка, если просит помочь со школьным упражнением — разбери правило и каждый пункт по шагам, а если это орг. вопрос — скажи, что передал Игорю.`;
          const freeRes = await executeFunctionCall('generate_lesson_plan', { prompt: fallbackFreePrompt, no_generic_fallback: true });
          replyToStudent = freeRes?.generated_plan || '';
        } catch (_) {}
      }
      if (!replyToStudent) {
        replyToStudent = offlineStudentReply(studentKnowledgeMemory, studentText, actor.name);
      }
      if (detectedIntent === 'school_hw_help' && !/наш\w*\s+(?:урок|карточ|репетитор)/i.test(replyToStudent)) {
        replyToStudent += `\n\n📌 _Это помощь с твоим школьным заданием — наше ДЗ по уроку «${lastLs?.topic || 'Английский'}» считается отдельно по фото тетрадки!_ 😊`;
      }
      await sendCleanMessage(chatId, replyToStudent, {
        reply_markup: buildStudentKeyboard(st, lastLs, chatId)
      });
      if (aiAnalysis?.tts_phrase && aiAnalysis.tts_phrase.trim()) {
        await sendTtsAudio(chatId, aiAnalysis.tts_phrase.trim(), 'Произношение', '🔊 Послушай, как это звучит по-английски');
      }

      const intentBadge = detectedIntent === 'school_hw_help'
        ? '🎒 *Помощь со ШКОЛЬНЫМ ДЗ (наше ДЗ не зачтено)*'
        : (detectedIntent === 'topic_question'
            ? '❓ *Вопрос ученика ПО АНГЛИЙСКОМУ / УРОКУ*'
            : '💬 *Сообщение от ученика (общение / орг. вопрос)*');

      const teacherCopy = `${intentBadge}: *${actor.displayLabel}*\n📊 *Готовность ДЗ:* ${currentProg.pct}% (Доступ к сдаче: ${currentProg.isReadyToSubmit ? 'ОТКРЫТ ✅' : 'ЗАКРЫТ 🔒'})\n${currentProg.groupBreakdownText ? `👥 *В группе:*\n${currentProg.groupBreakdownText}\n` : ''}✅ *Что сделано по ДЗ:* ${currentProg.doneList.join(', ') || 'Пока не приступал(а)'}\n⏳ *Что осталось:* ${currentProg.todoList.join(', ') || 'Ничего'}\n\n🗣 *Что написал ученик:*\n«${studentText}»\n\n💡 *Как бот объяснил / какие рекомендации дал:*\n${aiAnalysis?.explanation_given || 'Ответил по смыслу сообщения'}\n\n📨 *Полная копия ответа ученику:*\n${replyToStudent}`;

      await bot.sendMessage(ADMIN_CHAT_ID, teacherCopy, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[{ text: '🎤 Ответить ученику (голосом/текстом)', callback_data: `teacher_reply_st:${st.id}` }]]
        }
      }).catch(() => bot.sendMessage(ADMIN_CHAT_ID, teacherCopy));

      if (msg.voice || msg.video_note) {
        await bot.forwardMessage(ADMIN_CHAT_ID, chatId, msg.message_id).catch(() => {});
      }
      return;
    }

    // СЦЕНАРИЙ Б: Ученик прислал ответы текстом или голосом (БЕЗ фото тетрадки)
    // Засчитываем как тренировку грамматики (+20%), проверяем ошибки, но для разблокировки «✅ Я сделал(а) ДЗ!» требуем 📸 фото тетрадки!
    const rawProg = getPracticeProgress(st.id, lastLs?.id, actor.tagKey);
    const previousGrammarStep = !!rawProg.completedSteps.grammar;
    rawProg.completedSteps.grammar = true;
    let updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
    let progressPersisted = false;
    if (lastLs) {
      progressPersisted = await persistHwProgressPercent(lastLs, updatedProg.pct, actor, st, { autoComplete: false });
    }
    if (!progressPersisted) {
      rawProg.completedSteps.grammar = previousGrammarStep;
      updatedProg = getHwCompletionSummary(st, lastLs, chatId, msg.from);
    }
    const newStreak = getActorStreakAndShieldsBot(st, null, actor).streak;

    const hasRealErrors = aiAnalysis?.errors_made && !/без существенных|ошибок нет|нет ошибок/i.test(aiAnalysis.errors_made);
    const warmupNote = aiAnalysis?.warmup_next_lesson || (hasRealErrors ? aiAnalysis.errors_made : '');
    let warmupSaved = null;
    if (warmupNote || hasRealErrors) {
      try {
        warmupSaved = await saveHwWarmupErrorsToDossier(st, warmupNote || aiAnalysis.errors_made, actor.name, hasRealErrors ? aiAnalysis.errors_made : warmupNote);
      } catch (saveError) {
        warmupSaved = false;
        console.error('saveHwWarmupErrorsToDossier error:', saveError.message);
      }
    }
    const persistenceWarning = !progressPersisted
      ? '\n\n⚠️ *Прогресс не записан в базу и не был засчитан. Проверьте Supabase.*'
      : ((warmupNote && warmupSaved === false) ? '\n\n⚠️ *Ошибку не удалось записать в досье. Требуется повторная проверка.*' : '');

    const photoReminderNote = updatedProg.hasNotebookPhoto
      ? `\n\n✅ *Фото тетрадки уже зачтено (${updatedProg.pct}%)* — можешь нажимать кнопку *«✅ Я сделал(а) ДЗ!»*!`
      : `\n\n📸 *ВАЖНО ДЛЯ ОФИЦИАЛЬНОЙ СДАЧИ ДЗ:*\nТы молодец, что потренировался(ась) в чате! Но кнопка *«✅ Я сделал(а) ДЗ!»* откроется ТОЛЬКО тогда, когда ты напишешь письменное упражнение с карточки *от руки в своей тетради* и пришлёшь сюда *📸 ФОТО тетрадки*! ✍️📒`;

    if (aiAnalysis && aiAnalysis.is_fully_done) {
      const studentFullMsg = `🌟 *Отличная тренировка в чате, ${actor.name}!*\n📊 *Текущая готовность ДЗ: ${updatedProg.pct}%*\n\n${aiAnalysis.student_reply || ''}${photoReminderNote}`;
      await bot.sendMessage(chatId, studentFullMsg, {
        parse_mode: 'Markdown',
        reply_markup: buildStudentKeyboard(st, lastLs, chatId)
      }).catch(() => bot.sendMessage(chatId, studentFullMsg));

      const warmupSuffix = warmupNote && warmupSaved ? `\n\n🎯 *Добавлено в 5-минутку следующего урока:*\n${warmupNote}` : '';
      const teacherHwReport = `💬 *Ученик ${actor.displayLabel} прислал ответы ТЕКСТОМ/ГОЛОСОМ (без фото тетрадки)*\n📊 *Готовность ДЗ:* ${updatedProg.pct}% (Доступ к кнопке сдачи: ${updatedProg.canSubmit ? 'ОТКРЫТ ✅' : 'ЗАКРЫТ 🔒 — ждём 📸 фото тетрадки'})\n${updatedProg.groupBreakdownText ? `👥 *В группе:*\n${updatedProg.groupBreakdownText}\n` : ''}\n💬 *Ответ ученика:*\n«${studentText}»\n\n⚠️ *Ошибки ученика:*\n${aiAnalysis.errors_made || 'Без существенных ошибок'}\n\n💡 *Как объяснил ученику и напомнил про фото тетрадки:*\n${aiAnalysis.explanation_given || 'Похвалил, разобрал задание и попросил прислать фото рукописной тетради'}\n\n📨 *Полная копия ответа ученику:*\n${studentFullMsg}${warmupSuffix}${persistenceWarning}`;
      await bot.sendMessage(ADMIN_CHAT_ID, teacherHwReport, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[{ text: '🎤 Ответить ученику (голосом/текстом)', callback_data: `teacher_reply_st:${st.id}` }]]
        }
      }).catch(() => bot.sendMessage(ADMIN_CHAT_ID, teacherHwReport));

    } else if (aiAnalysis && !aiAnalysis.is_fully_done) {
      const studentPartialMsg = `📬 *Ответ в чате проверен, ${actor.name}!*\n📊 *Текущая готовность ДЗ: ${updatedProg.pct}%*\n\n${aiAnalysis.student_reply || ''}${photoReminderNote}`;
      await bot.sendMessage(chatId, studentPartialMsg, {
        parse_mode: 'Markdown',
        reply_markup: buildStudentKeyboard(st, lastLs, chatId)
      }).catch(() => bot.sendMessage(chatId, studentPartialMsg));

      const warmupSuffix = warmupNote && warmupSaved ? `\n\n🎯 *Добавлено в 5-минутку следующего урока:*\n${warmupNote}` : '';
      const teacherPartialReport = `⚠️ *Ученик ${actor.displayLabel} прислал частичный ответ ТЕКСТОМ (без фото тетрадки)* (Готовность ДЗ: ${updatedProg.pct}%)\n${updatedProg.groupBreakdownText ? `👥 *В группе:*\n${updatedProg.groupBreakdownText}\n` : ''}\n💬 *Ответ ученика:*\n«${studentText}»\n\n⚠️ *Какие ошибки допустил:*\n${aiAnalysis.errors_made || 'Есть неточности'}\n\n💡 *Как объяснил ошибки:*\n${aiAnalysis.explanation_given || 'Отправлена подсказка + требование прислать фото тетрадки'}\n\n📨 *Полная копия ответа ученику:*\n${studentPartialMsg}${warmupSuffix}${persistenceWarning}`;
      const partialKb = [];
      partialKb.push([{ text: '🎤 Ответить ученику (голосом/текстом)', callback_data: `teacher_reply_st:${st.id}` }]);
      await bot.sendMessage(ADMIN_CHAT_ID, teacherPartialReport, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: partialKb }
      }).catch(() => bot.sendMessage(ADMIN_CHAT_ID, teacherPartialReport));

    } else {
      const fallbackStudentMsg = `✅ Твой текстовый ответ проверен, *${actor.name}*! 🌟\n📊 *Текущая готовность ДЗ: ${updatedProg.pct}%*${photoReminderNote}`;
      await bot.sendMessage(chatId, fallbackStudentMsg, {
        parse_mode: 'Markdown',
        reply_markup: buildStudentKeyboard(st, lastLs, chatId)
      }).catch(() => {});
      const fbKb = [];
      fbKb.push([{ text: '🎤 Ответить ученику (голосом/текстом)', callback_data: `teacher_reply_st:${st.id}` }]);
      await bot.sendMessage(ADMIN_CHAT_ID, `📬 *Текстовый ответ от ученика ${st.name} (ждём 📸 фото тетрадки):*\n📊 *Готовность ДЗ:* ${updatedProg.pct}%\n\n💬 *Текст ученика:*\n«${studentText}»\n\n📨 *Копия ответа ученику:*\n${fallbackStudentMsg}`, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: fbKb }
      }).catch(() => {});
    }
    if (msg.voice || msg.video_note) {
      await bot.forwardMessage(ADMIN_CHAT_ID, chatId, msg.message_id).catch(() => {});
    }
    return;
  }

  // --- ПЕРЕХВАТ ОТВЕТА ПРЕПОДАВАТЕЛЯ УЧЕНИКУ (ГОЛОС / КРУЖОЧЕК / ФОТО / ТЕКСТ) ---
  if (pendingTeacherReplyToStudent.has(String(chatId))) {
    const replyState = pendingTeacherReplyToStudent.get(String(chatId));
    if (Date.now() < replyState.expiresAt) {
      if (msg.text && /^(отмена|\/cancel)$/i.test(msg.text.trim())) {
        pendingTeacherReplyToStudent.delete(String(chatId));
        return bot.sendMessage(chatId, '❌ Отправка комментария ученику отменена.');
      }
      pendingTeacherReplyToStudent.delete(String(chatId));
      try {
        const { data: st } = await db.from('students').select('*').eq('id', replyState.studentId).maybeSingle();
        if (!st) return bot.sendMessage(chatId, '⚠️ Ученик не найден.');
        const doss = parseStudentDossierBot(st);
        const targetIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
        if (targetIds.length === 0) {
          return bot.sendMessage(chatId, `⚠️ У ученика *${st.name}* ещё не привязан Telegram.`, { parse_mode: 'Markdown' });
        }
        for (const tid of targetIds) {
          if (msg.voice) {
            await bot.sendMessage(tid, `👨‍🏫 *Голосовой комментарий от Игоря по твоему ДЗ:*`, { parse_mode: 'Markdown' }).catch(() => {});
            await bot.sendVoice(tid, msg.voice.file_id).catch(() => {});
          } else if (msg.video_note) {
            await bot.sendMessage(tid, `👨‍🏫 *Видео-разбор от Игоря:*`, { parse_mode: 'Markdown' }).catch(() => {});
            await bot.sendVideoNote(tid, msg.video_note.file_id).catch(() => {});
          } else if (msg.photo && msg.photo.length > 0) {
            const pId = msg.photo[msg.photo.length - 1].file_id;
            await bot.sendPhoto(tid, pId, {
              caption: `👨‍🏫 *Комментарий от Игоря:*\n${msg.caption || ''}`,
              parse_mode: 'Markdown'
            }).catch(() => {});
          } else if (msg.text) {
            await bot.sendMessage(tid, `👨‍🏫 *Комментарий от Игоря по твоему ДЗ:*\n\n${msg.text}`, { parse_mode: 'Markdown' }).catch(() => bot.sendMessage(tid, `Комментарий от Игоря:\n\n${msg.text}`));
          }
        }
        return bot.sendMessage(chatId, `✅ Твой комментарий мгновенно доставлен ученику *${st.name}*!`, { parse_mode: 'Markdown' });
      } catch (replyErr) {
        return bot.sendMessage(chatId, '❌ Ошибка отправки комментария ученику: ' + replyErr.message);
      }
    } else {
      pendingTeacherReplyToStudent.delete(String(chatId));
    }
  }

  try {
    let textToProcess = msg.text || msg.caption || '';
    let adminImageBase64 = null;

    // Поддержка фото и скриншотов от Игоря (чеки, расписания, документы, любые вопросы по картинке!)
    if (msg.photo && msg.photo.length > 0) {
      bot.sendChatAction(chatId, 'typing');
      try {
        const pIdx = msg.photo.length > 1 ? msg.photo.length - 2 : 0;
        const pLink = await bot.getFileLink(msg.photo[pIdx].file_id);
        adminImageBase64 = pLink;
        const pRes = await fetch(pLink);
        if (pRes.ok) {
          const pBuf = await pRes.arrayBuffer();
          adminImageBase64 = `data:image/jpeg;base64,${Buffer.from(pBuf).toString('base64')}`;
        }
      } catch (imgErr) {
        console.warn('Admin photo download error:', imgErr.message);
      }
      if (!textToProcess) {
        textToProcess = 'Внимательно посмотри на это изображение/скриншот, распознай суть и помоги по смыслу (если это чек/расход — предложи записать, если расписание/задача — предложи внести, если текст/английский — разбери).';
      }
    }

    // Обработка голосовых и видео-кружочков
    let fileId = null;
    let fileExt = 'ogg';
    if (msg.voice) { fileId = msg.voice.file_id; fileExt = 'ogg'; }
    else if (msg.video_note) { fileId = msg.video_note.file_id; fileExt = 'mp4'; }

    if (fileId) {
      bot.sendChatAction(chatId, 'typing');
      const fileLink = await bot.getFileLink(fileId);
      const res = await fetch(fileLink);
      if (!res.ok) throw new Error("Не удалось скачать файл из Telegram");
      const buffer = await res.arrayBuffer();
      
      const transcribed = await transcribeAudio(buffer, `audio.${fileExt}`);
      if (!transcribed || transcribed.trim() === '') {
        return bot.sendMessage(chatId, '🔕 Не удалось распознать речь (тишина или шум).');
      }
      
      bot.sendMessage(chatId, `🎤 *Распознано:* _${transcribed}_`, { parse_mode: 'Markdown' }).catch(() => {
        bot.sendMessage(chatId, `🎤 Распознано: ${transcribed}`);
      });
      textToProcess = transcribed;
    }

    if (!textToProcess) return; // Игнорируем фото/стикеры без текста

    // --- ПЕРЕХВАТ DEEP WORK ---
    if (globalDeepWorkUntil && Date.now() < globalDeepWorkUntil) {
      if (textToProcess.toLowerCase().includes('стоп') || textToProcess.toLowerCase().includes('отмени')) {
        globalDeepWorkUntil = null;
        if (deepWorkTimeout) clearTimeout(deepWorkTimeout);
        return bot.sendMessage(chatId, 'Режим Deep Work досрочно отменен.');
      }
      const user = await getUser();
      await db.from('inbox').insert({ user_id: user?.id, content: textToProcess });
      return bot.sendMessage(chatId, '🤫 Сохранено в Инбокс. Возвращайся к работе!');
    }
    // --------------------------

    // Сохраняем сообщение пользователя
    const urlMatch = textToProcess.trim().match(/^https?:\/\/\S+$/i);
    if (urlMatch) {
      const foundUrl = urlMatch[0];
      const urlKey = String(Date.now()).slice(-7);
      recentUrls.set(urlKey, foundUrl);
      return bot.sendMessage(chatId, `🔗 *Обнаружена ссылка!*\nЧто сделаем с этим материалом?`, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '📢 Конвейер AI-Connect (Пост + База знаний)', callback_data: `url_conveyor:${urlKey}` }],
            [{ text: '🧠 Только выжимка в Базу знаний', callback_data: `url_kb:${urlKey}` }]
          ]
        }
      });
    }
    // --- БЫСТРЫЙ ПЕРЕХВАТ ЗАПРОСОВ ИГОРЯ ОБ УСПЕХАХ, ДЗ, БРИФЕ УРОКОВ, ГОЛОСОВОМ ДЕБРИФИНГЕ И НОВОВВЕДЕНИЯХ ---
    const progressQueryRegex = /(?:как\b[\s\S]{0,30}\b(?:успехи|дз|домашк|домашн|прогресс)|успехи[\s\S]{0,25}(?:дз|домашк|домашн)|отч[её]т\s+по|статистика\s+по|сводка\s+по|сколько\s+(?:прош[её]л|сделал|уроков)|кто\s+(?:не\s+)?сделал\s+дз|(?:сделал|сдал|выполнил|готов)[аиоы]?\b[\s\S]{0,35}\b(?:дз|домашк|домашн)|(?:дз|домашк|домашн\w*\s+задан\w*)\b[\s\S]{0,35}\b(?:сделал|сдал|выполнил|готов)[аиоы]?|проверь\s+(?:дз|домашк)|успеваемость)/i;
    const nudgeQueryRegex = /^(?:напомни|пни|напиши)\s+(?:про\s+дз|детям\s+про\s+дз|ученикам\s+про\s+дз|насч[её]т\s+дз)/i;
    const innovationsBroadcastRegex = /(?:расскажи|отправь|напиши|разошли|скинь|объясни)\s+(?:вс[её]м\s+)?(?:детям|ученикам|родителям|ребятам|[а-яё\s]+)?\s*(?:про\s+|о\s+)?(?:нововведен|обновлен|щит|правил[ао]\s+бота|новые\s+правила|принцип\s+дз)/i;
    const morningTutorBriefRegex = /(?:план\s+уроков|бриф\s+уроков|какие\s+(?:сегодня\s+)?уроки|кто\s+сегодня\s+занимается|уроки\s+на\s+сегодня)/i;
    const voiceDebriefRegex = /(?:провели\s+урок\s+с|итоги\s+урока\s+с|запиши\s+итоги\s+урока|дебрифинг\s+урока|зафиксируй\s+урок)/i;

    if (morningTutorBriefRegex.test(textToProcess.trim())) {
      bot.sendChatAction(chatId, 'typing');
      const brief = await buildDailyTutorMorningBrief();
      return sendCleanMessage(chatId, brief.text, { reply_markup: { inline_keyboard: brief.kb } });
    }

    if (voiceDebriefRegex.test(textToProcess.trim())) {
      return handleTeacherVoiceLessonDebrief(chatId, textToProcess);
    }

    if (innovationsBroadcastRegex.test(textToProcess.trim())) {
      const { data: allSt } = await db.from('students').select('*').order('name');
      const matchedSt = matchStudent(allSt || [], textToProcess);
      const sentStudents = await broadcastInnovationsToStudents(matchedSt || null);
      const sentParents = await broadcastInnovationsToParents(matchedSt || null);
      const allSent = [...sentStudents, ...sentParents];
      if (allSent.length > 0) {
        return bot.sendMessage(chatId, `🛡️ *Бот рассказал про нововведения, принцип ДЗ и Щит заморозки:*\n• ${allSent.join('\n• ')}`, { parse_mode: 'Markdown' });
      }
      return bot.sendMessage(chatId, '⚠️ Не найдено привязанных Telegram ID учеников или родителей для отправки.');
    }

    if (nudgeQueryRegex.test(textToProcess.trim())) {
      const { data: allSt } = await db.from('students').select('*').order('name');
      const matchedSt = matchStudent(allSt || [], textToProcess);
      if (matchedSt) {
        const res = await nudgeStudentAboutHomework(matchedSt, true);
        if (res.sent) {
          return bot.sendMessage(chatId, `🔔 Напоминание про 15-минутное ДЗ («${res.topic}», сейчас выполнено: ${res.pct}%) отправлено ученику *${matchedSt.name}*!`, { parse_mode: 'Markdown' });
        }
        return bot.sendMessage(chatId, `⚠️ Не удалось отправить напоминание *${matchedSt.name}*: ${res.reason === 'no_tg_id' ? 'не привязан ТГ' : 'нет активного ДЗ'}.`, { parse_mode: 'Markdown' });
      } else {
        const nudged = [];
        for (const s of (allSt || [])) {
          const lastLs = await getLatestLessonWithMaterials(s.id);
          if (!lastLs || !lastLs.homework) continue;
          const sum = getHwCompletionSummary(s, lastLs);
          if (!sum.canSubmit) {
            const r = await nudgeStudentAboutHomework(s, true);
            if (r.sent) nudged.push(`${s.name} (${r.pct}%)`);
          }
        }
        return bot.sendMessage(chatId, nudged.length > 0
          ? `🔔 Напоминание про 15-минутное ДЗ отправлено:\n• ${nudged.join('\n• ')}`
          : `✅ У всех подключённых учеников текущее ДЗ уже выполнено!`, { parse_mode: 'Markdown' });
      }
    }

    // Жесткий детерминированный перехват отчётов по неоплаченным урокам / долгам (БЕЗ галлюцинаций ИИ!)
    const isMarkPaidCmd = /(?:отметь|отметить|пометь|поставь.*оплач)/i.test(textToProcess)
      || (!/\?/.test(textToProcess) && /(?:оплатил|оплатила|оплатили|заплатил|перевел|перевела|прислал.*оплат)/i.test(textToProcess) && !/(?:не\s+оплат|кто\s+оплат|ли\b)/i.test(textToProcess));
    const isPaymentReportQuery = !isMarkPaidCmd && (
      /(?:неоплач|долг|к оплате|статус оплат|по оплат|расч[её]т.*оплат|отч[её]т.*(?:урок|оплат)|сумм.*урок|сколько.*долж)/i.test(textToProcess)
      || (/\?|ли\b|кто\b/i.test(textToProcess) && /(?:оплат|заплат|долж)/i.test(textToProcess))
    );
    if (isPaymentReportQuery) {
      bot.sendChatAction(chatId, 'typing');
      const user = await getUser();
      const { data: allSt } = await db.from('students').select('*').eq('user_id', user.id).order('name');
      const matchedSt = matchStudent(allSt || [], textToProcess);
      if (matchedSt) {
        const rep = await buildParentPaymentStatusMessage(matchedSt);
        await sendCleanMessage(chatId, rep.text);
        return;
      } else {
        let grandTotal = 0;
        let grandCount = 0;
        const blocks = [];
        for (const st of (allSt || [])) {
          const p = await buildParentPaymentStatusMessage(st);
          if (p.unpaidCount > 0) {
            grandTotal += p.totalAmount;
            grandCount += p.unpaidCount;
            blocks.push(`• *${st.name}*: ${p.unpaidCount} неоплач. ур. — *${p.totalAmount} BYN*`);
          }
        }
        const summaryMsg = blocks.length > 0
          ? `💳 *Неоплаченные уроки по всем ученикам (данные из базы):*\n\n${blocks.join('\n')}\n\n━━━━━━━━━━━━━━\n💵 *Итого к получению:* *${grandTotal} BYN* (${grandCount} ур.)\n\n_Чтобы получить детальный список дат по конкретному ученику — напиши, например: «долг Нелли»._`
          : '✅ Все проведённые уроки у всех учеников полностью оплачены!';
        await sendCleanMessage(chatId, summaryMsg);
        return;
      }
    }

    if (progressQueryRegex.test(textToProcess.trim())) {
      bot.sendChatAction(chatId, 'typing');
      const { data: allSt } = await db.from('students').select('*').order('name');
      let matchedSt = matchStudent(allSt || [], textToProcess);
      // Если спросил местоимением («сделали они дз на 75%?», «она сдала дз?») — смотрим, о ком шла речь в последних 2 сообщениях!
      if (!matchedSt && /\b(он|она|они|них|не[её]|него|ребята)\b/i.test(textToProcess) && !/\b(все|кто)\b/i.test(textToProcess)) {
        try {
          const recentCtx = await getRecentMessages(3);
          for (let rIdx = recentCtx.length - 1; rIdx >= 0; rIdx--) {
            const candidate = matchStudent(allSt || [], recentCtx[rIdx]?.content || '');
            if (candidate) {
              matchedSt = candidate;
              break;
            }
          }
        } catch (_) {}
      }
      if (matchedSt) {
        const rep = await buildStudentAnalyticsAndProgressReport(matchedSt, { forParent: false });
        await sendCleanMessage(chatId, rep.text, {
          reply_markup: { inline_keyboard: rep.kb }
        });
        if (rep.photoFileId) {
          await bot.sendPhoto(chatId, rep.photoFileId, {
            caption: `📸 *Последнее присланное фото тетрадки (${matchedSt.name})*`,
            parse_mode: 'Markdown'
          }).catch(() => {});
        }
        return;
      } else {
        const overview = await buildAllStudentsProgressOverview();
        await sendCleanMessage(chatId, overview.text, {
          reply_markup: { inline_keyboard: overview.kb }
        });
        return;
      }
    }
    // -----------------------------------------------------------------

    await saveMessage('user', textToProcess);

    // Показываем "печатает..."
    bot.sendChatAction(chatId, 'typing');

    // Получаем ответ от ИИ (включая Vision, если Игорь прислал фото или скриншот)
    const reply = await askAI(textToProcess, '', adminImageBase64);

    // Сохраняем ответ ассистента (кроме технических заглушек, чтобы не засорять историю)
    if (reply && !/Не удалось получить ответ/i.test(reply)) {
      await saveMessage('assistant', reply);
    }

    // Отправляем через sendCleanMessage (чистый HTML без сырых ** и ### + авто-разбивка длинных ответов!)
    await sendCleanMessage(chatId, reply);
  } catch(e) {
    console.error('Bot message error:', e);
    const errText = (e.message || '') + (e.cause ? ' ' + e.cause.message : '');
    if (errText.includes('Rate limit') || errText.includes('free-models-per-day') || errText.includes('429') || errText.includes('Лимит запросов')) {
      bot.sendMessage(chatId, '⚠️ *Лимит бесплатных запросов нейросети на сегодня исчерпан* (OpenRouter free tier limit).\nВсе кнопки, карточки, интерактивные викторины, расписание и напоминалки работают в штатном режиме без перебоев! Свободная генерация текста через ИИ обновится при сбросе суточного лимита.', { parse_mode: 'Markdown' }).catch(() => {});
    } else {
      let debugInfo = e.message || 'Неизвестная ошибка';
      bot.sendMessage(chatId, '⚠️ Произошла ошибка при обработке сообщения: ' + debugInfo).catch(() => {});
    }
  }
});

// ============================================
// PROACTIVE MESSAGES (CRON)
// ============================================

async function generateMorningBriefing() {
  const [todayTasks, overdue, upcoming, events, weekEvents, habits, tutSnap] = await Promise.all([
    getTasksDueToday(),
    getOverdueTasks(),
    getUpcomingDeadlines(7),
    getTodayEvents(),
    getUpcomingEvents(7),
    getHabits(),
    getTutoringOperationalSnapshot()
  ]);

  const fmtTask = (t) => ({ title: t.title, priority: t.priority || 'Средний', direction: t.direction || '', deadline: t.deadline });
  const contextData = `
ДАННЫЕ ДЛЯ УТРЕННЕГО БРИФИНГА:
- Задачи на сегодня: ${JSON.stringify(todayTasks.map(fmtTask))}
- Просроченные задачи (хвосты): ${JSON.stringify(overdue.map(fmtTask))}
- Задачи на неделю (ближайшие 7 дней): ${JSON.stringify(upcoming.map(fmtTask))}
- Встречи и уроки СЕГОДНЯ: ${JSON.stringify(events.map(e => ({ title: e.title, when: new Date(e.start_at).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' }) })))}
- Встречи и уроки НА НЕДЕЛЮ (7 дней): ${JSON.stringify(weekEvents.map(e => ({ title: e.title, when: new Date(e.start_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })))}
- Репетиторство (операционка):
  * Уроки без готовой темы/презентации: ${JSON.stringify(tutSnap.unreadyLessons)}
  * Сданные ДЗ ждут проверки: ${JSON.stringify(tutSnap.awaitingCheck)}
  * Неоплаченные уроки: ${tutSnap.unpaidCount} шт. на ${tutSnap.totalDebtByn} BYN
- Привычки: ${JSON.stringify(habits.map(h => h.name))}

Сгенерируй утренний брифинг-совет. Формат:
1. Приветствие с датой
2. 🎯 Задачи на сегодня — раздели на 🔴 Важные (Высокий приоритет / срочно) и ⚪ Обычные / Не важные (можно сделать потом или перенести)
3. 🕐 Встречи и уроки сегодня + ключевые встречи на этой неделе
4. 🎓 Английский: к какому уроку нужно подготовить тему/презу, чьи ДЗ проверить и статус оплат
5. 📅 План задач на неделю (с датами) + просроченные хвосты (если есть)
6. 💡 Совет от чего отталкиваться: с чего лучше начать прямо сейчас (учитывая окна до первых встреч и приоритеты), что можно спокойно отложить.
`;

  try {
    return await askAI('Сгенерируй утренний брифинг', contextData, null, true, true);
  } catch (e) {
    console.warn('generateMorningBriefing AI fallback:', e.message);
    const todayStr = new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'long', day: 'numeric', month: 'long' });
    let fb = `☀️ *Доброе утро! Сегодня ${todayStr}*\n\n`;
    fb += `🎯 *Задачи на сегодня (${todayTasks.length}):*\n`;
    fb += todayTasks.length ? todayTasks.map((t, i) => `${i + 1}. ${t.title}`).join('\n') + '\n' : '_На сегодня задач нет_\n';
    if (upcoming.length > 0) {
      fb += `\n📅 *План на неделю (${upcoming.length}):*\n` + upcoming.slice(0, 6).map(t => `• ${t.title} _(до ${t.deadline})_`).join('\n') + '\n';
    }
    if (overdue.length > 0) {
      fb += `\n🔥 *Хвосты с прошлых дней (${overdue.length}):*\n` + overdue.slice(0, 5).map(t => `• ⚠️ ${t.title}`).join('\n') + '\n';
    }
    fb += `\n💪 Продуктивного дня и отличного фокуса!`;
    return fb;
  }
}

async function generateEveningReview() {
  const completedToday = await getTasksCompletedToday();
  const todayTasks = await getTasksDueToday();
  const overdue = await getOverdueTasks();
  const habitLogs = await getHabitLogsToday();
  const habits = await getHabits();

  // Fetch tutoring lessons conducted / scheduled today
  const minskDateStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });
  const startDayIso = new Date(minskDateStr + 'T00:00:00.000+03:00').toISOString();
  const endDayIso = new Date(minskDateStr + 'T23:59:59.999+03:00').toISOString();
  const { data: todayLessons } = await db.from('lessons')
    .select('*, students(*)')
    .gte('date', startDayIso)
    .lte('date', endDayIso)
    .order('date');
  const conductedLessons = (todayLessons || []).filter(l => l.status === 'Проведен');
  const lessonsDesc = conductedLessons.map(l => `${l.students?.name || 'Ученик'} («${l.topic || 'Английский'}»)`).join(', ');

  const minskDayName = new Date().toLocaleDateString('en-US', { timeZone: 'Europe/Minsk', weekday: 'short' });
  const isWeekend = (minskDayName === 'Sat' || minskDayName === 'Sun');
  if (typeof completedToday !== 'undefined' && isWeekend) {
    const weekendCtx = `СЕГОДНЯ ВЫХОДНОЙ ДЕНЬ (${minskDayName === 'Sat' ? 'Суббота' : 'Воскресенье'}).\nПроведено уроков репетиторства сегодня: ${conductedLessons.length} (${lessonsDesc || 'нет'}).\nВыполнено задач/уроков сегодня: ${completedToday.length} (${JSON.stringify(completedToday.map(t => t.title))}).\nПривычки сегодня: ${habitLogs.length} из ${habits.length}.\nИНСТРУКЦИЯ (РЕЖИМ АНТИ-СТЫД ВЫХОДНОГО ДНЯ):\nСегодня выходной! Никакого шейминга за рабочие задачи РЦПИ. Напиши тёплый, поддерживающий вечерний обзор выходного дня: обязательно похвали за проведённые уроки английского (${conductedLessons.length > 0 ? `отлично поработал с учениками: ${lessonsDesc}` : 'отдыхал'}), похвали за полезные привычки, напомни качественно восстановиться, провести вечер с Кристиной и лечь спать до 23:00.`;
    try {
      return await askAI('Сгенерируй тёплый вечерний обзор выходного дня', weekendCtx, null, true, true);
    } catch (_) {
      return `🌙 *Итоги выходного дня*\n\n✅ Проведено уроков английского: *${conductedLessons.length}* (${lessonsDesc || 'выходной'})\n✅ Закрыто задач сегодня: *${completedToday.length}*\n✅ Привычки: *${habitLogs.length} из ${habits.length}*\n\nОтлично потрудился! Хорошего вечера с Кристиной и отбой до 23:00! 💜`;
    }
  }

  const contextData = `
ДАННЫЕ ДЛЯ ВЕЧЕРНЕГО ОБЗОРА:
- ПРОВЕДЕНО УРОКОВ РЕПЕТИТОРСТВА СЕГОДНЯ: ${conductedLessons.length} (${lessonsDesc || '0'}).
- РЕАЛЬНО ВЫПОЛНЕНО СЕГОДНЯ: ${completedToday.length} задач. (${JSON.stringify(completedToday.map(t => t.title))})
- ЗАБРОШЕНО НА СЕГОДНЯ (осталось висеть): ${todayTasks.length} задач. (${JSON.stringify(todayTasks.map(t => t.title))})
- ПРОСРОЧЕННЫЕ (хвосты с прошлых дней): ${overdue.length} задач. (${JSON.stringify(overdue.map(t => t.title))})
- Привычки выполнены сегодня: ${habitLogs.length} из ${habits.length}. (${JSON.stringify(habitLogs.map(l => l.habits?.name))})

Сгенерируй вечернюю прожарку дня (Roast My Day).
ИНСТРУКЦИЯ:
Ты — жесткий, саркастичный и прямолинейный ИИ-тренер. 
Проанализируй эти цифры. 
- Если закрыто много задач (от 5+) и сделаны привычки — скупо похвали, но скажи, что расслабляться рано.
- Если выполнено мало задач (0-3), остались висяки или забыты привычки — ЖЕСТКО ПРОЖАРЬ ЕГО. Смейся над его ленью, используй сарказм и черный юмор. Заставь его почувствовать жгучий стыд за прокрастинацию. Выведи список того, что он провалил. Запрети ему отдыхать, пока не сделает выводы.
- Напомни, что отбой строго в 22:30.
Отвечай ярко, с эмодзи, как строгий коуч. Не будь банальным ботом.
`;

  try {
    return await askAI('Сгенерируй вечерний обзор-прожарку', contextData, null, true, true);
  } catch (e) {
    console.warn('generateEveningReview AI fallback:', e.message);
    return `🌙 *Итоги дня*\n\n✅ Выполнено задач сегодня: *${completedToday.length}*\n📚 Уроков английского проведено: *${conductedLessons.length}* ${lessonsDesc ? `(${lessonsDesc})` : ''}\n⏳ Осталось на сегодня: *${todayTasks.length}*\n🔥 Просроченные хвосты: *${overdue.length}*\n💪 Привычки: *${habitLogs.length} из ${habits.length}*\n\nОтдыхай и готовься ко сну до 22:30!`;
  }
}

async function generateWeeklyReview() {
  const stats = await getWeekStats();
  const overdue = await getOverdueTasks();

  const now = new Date();
  const nextWeekEnd = new Date(now.getTime() + 7 * 86400000);
  const { data: upcomingLessons } = await db.from('lessons')
    .select('*, students(name)')
    .eq('status', 'Запланирован')
    .gte('date', now.toISOString())
    .lte('date', nextWeekEnd.toISOString())
    .order('date');

  let tutoringScheduleText = 'Нет запланированных уроков в расписании (уроки создаются преподавателем вручную по договоренности).';
  if (upcomingLessons && upcomingLessons.length > 0) {
    tutoringScheduleText = upcomingLessons.map(l => {
      const dt = new Date(l.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
      return `- ${dt}: ${l.students?.name || 'Ученик'} («${l.topic || 'Английский'}»)`;
    }).join('\n');
  }

  const contextData = `
ЕЖЕНЕДЕЛЬНЫЙ ОБЗОР:
- Задач закрыто за неделю: ${stats.completed}
- Задач создано за неделю: ${stats.created}
- Просрочено: ${overdue.length}

АКТУАЛЬНЫЕ УРОКИ РЕПЕТИТОРСТВА НА СЛЕДУЮЩУЮ НЕДЕЛЮ:
${tutoringScheduleText}

КАТЕГОРИЧЕСКИ ВАЖНО:
- У репетиторства НЕТ автоматического или постоянного расписания! Преподаватель (Игорь) назначает уроки вручную по факту, когда может.
- СТРОГО ЗАПРЕЩЕНО выдумывать или предполагать дни и время уроков (например "Вт 18:00+ — Воронины, Ср 18:00+ — Курочкина")!
- Если в блоке "АКТУАЛЬНЫЕ УРОКИ РЕПЕТИТОРСТВА" уроков нет — вообще не приводи список расписания уроков репетиторства!
- Похвали за достижения недели, подсвети фокус на новую неделю.
`;

  return await askAI('Еженедельный обзор', contextData, null, true, true);
}

function sendProactiveMessage(text) {
  if (!CHAT_ID) {
    console.warn('⚠️ CHAT_ID не задан. Отправь /start боту, чтобы зарегистрировать.');
    return;
  }
  sendCleanMessage(CHAT_ID, text).catch(err => {
    console.error('Ошибка отправки проактивного сообщения:', err.message);
  });
}

async function sendTaskPulseReminder(headerTitle = '⏰ *Пульс задач: День и Неделя*', targetChatId = null, editMessageId = null) {
  const destChat = targetChatId || CHAT_ID;
  if (!destChat) return;

  try {
    const todayTasks = await getTasksDueToday();
    const completedToday = await getTasksCompletedToday();
    const upcomingWeek = await getUpcomingDeadlines(7);
    const overdue = await getOverdueTasks();
    const todayEvents = await getTodayEvents().catch(() => []);
    const weekEvents = await getUpcomingEvents(7).catch(() => []);
    const tutSnap = await getTutoringOperationalSnapshot();

    const priorityEmoji = { 'Высокий': '🔴', 'Средний': '🟡', 'Низкий': '🟢' };
    const now = new Date();
    const todayStr = now.toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'short' });

    let text = `${headerTitle}\n🗓 _Сегодня: ${todayStr}_\n\n`;

    // 0. Встречи и уроки сегодня / на ближайшие дни
    if (todayEvents.length > 0) {
      text += `📅 *ВСТРЕЧИ И УРОКИ СЕГОДНЯ (${todayEvents.length}):*\n`;
      todayEvents.forEach(ev => {
        const tStr = new Date(ev.start_at).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' });
        text += `• 🕐 *${tStr}* — ${ev.title}\n`;
      });
      text += `\n`;
    } else if (weekEvents.length > 0) {
      text += `📅 *БЛИЖАЙШИЕ ВСТРЕЧИ НА НЕДЕЛЕ (${weekEvents.length}):*\n`;
      weekEvents.slice(0, 4).forEach(ev => {
        const wStr = new Date(ev.start_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
        text += `• 🗓 *${wStr}* — ${ev.title}\n`;
      });
      text += `\n`;
    }

    // 1. Задачи на сегодня
    text += `🎯 *ЗАДАЧИ НА СЕГОДНЯ (${todayTasks.length}):*\n`;
    if (todayTasks.length === 0) {
      if (completedToday.length > 0) {
        text += `✅ Все задачи на сегодня выполнены! (закрыто: ${completedToday.length})\n`;
      } else {
        text += `_На сегодня активных задач нет_\n`;
      }
    } else {
      todayTasks.forEach((t, idx) => {
        const pEmoji = priorityEmoji[t.priority] || '🔸';
        const areaTag = t.area === 'Работа' ? '💼' : '🏠';
        text += `${idx + 1}. ${pEmoji}${areaTag} *${t.title}*\n`;
      });
      if (completedToday.length > 0) {
        text += `_✅ Уже закрыто сегодня: ${completedToday.length}_\n`;
      }
    }

    // 2. План задач на неделю (ближайшие 7 дней)
    text += `\n📅 *ПЛАН ЗАДАЧ НА НЕДЕЛЮ (${upcomingWeek.length}):*\n`;
    if (upcomingWeek.length === 0) {
      text += `_На ближайшие 7 дней задач пока нет_\n`;
    } else {
      const sortedWeek = [...upcomingWeek].sort((a, b) => (a.deadline || '').localeCompare(b.deadline || ''));
      sortedWeek.forEach(t => {
        const dObj = new Date(t.deadline + 'T12:00:00Z');
        const dLabel = dObj.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });
        const pEmoji = priorityEmoji[t.priority] || '▫️';
        text += `• *${dLabel}:* ${pEmoji} ${t.title}\n`;
      });
    }

    // 3. Просроченные хвосты
    if (overdue.length > 0) {
      text += `\n🔥 *ХВОСТЫ С ПРОШЛЫХ ДНЕЙ (${overdue.length}):*\n`;
      overdue.slice(0, 5).forEach(t => {
        text += `• ⚠️ ${t.title} _(до ${t.deadline})_\n`;
      });
      if (overdue.length > 5) {
        text += `_...и ещё ${overdue.length - 5}_\n`;
      }
    }

    if (tutSnap.unreadyLessons.length > 0 || tutSnap.awaitingCheck.length > 0 || tutSnap.unpaidCount > 0) {
      text += `\n🎓 *АНГЛИЙСКИЙ (ФОКУС):*\n`;
      if (tutSnap.unreadyLessons.length > 0) {
        text += `• ⚠️ Подготовить тему/презу: ${tutSnap.unreadyLessons.map(u => `${u.student} (${u.when})`).join(', ')}\n`;
      }
      if (tutSnap.awaitingCheck.length > 0) {
        text += `• ✅ Сдали ДЗ (автопроверено ботом): ${tutSnap.awaitingCheck.map(a => `${a.student}`).join(', ')}\n`;
      }
      if (tutSnap.unpaidCount > 0) {
        text += `• 💳 Неоплаченных уроков: *${tutSnap.unpaidCount}* (*${tutSnap.totalDebtByn} BYN*)\n`;
      }
    }

    // Интерактивные кнопки для быстрого закрытия/переноса по ВСЕМ задачам
    const actionable = [...todayTasks, ...overdue, ...(todayTasks.length + overdue.length < 4 ? upcomingWeek : [])].slice(0, 8);
    const inlineKeyboard = actionable.map(t => ([
      { text: `✅ ${t.title.substring(0, 24)}`, callback_data: `task_done:${t.id}` },
      { text: `⏭ На завтра`, callback_data: `task_tomorrow:${t.id}` }
    ]));
    if (overdue.length > 0) {
      inlineKeyboard.push([{ text: `🧹 Закрыть все вчерашние хвосты (${overdue.length})`, callback_data: 'tasks_close_overdue' }]);
    }
    inlineKeyboard.push([
      { text: '💡 Совет ИИ: что делать сейчас', callback_data: 'ai_plan_advice' }
    ]);
    inlineKeyboard.push([
      { text: '🔄 Обновить сводку', callback_data: 'tasks_pulse_refresh' },
      { text: '🍅 Фокус 25 мин', callback_data: 'focus_start:25' }
    ]);

    const opts = {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: inlineKeyboard }
    };

    const plainFallback = text.replace(/\*\*/g, '').replace(/[*_]/g, '');
    if (editMessageId) {
      await bot.editMessageText(text, { chat_id: destChat, message_id: editMessageId, ...opts }).catch(async () => {
        await bot.editMessageText(plainFallback, { chat_id: destChat, message_id: editMessageId, reply_markup: { inline_keyboard: inlineKeyboard } }).catch(() => {});
      });
    } else {
      await bot.sendMessage(destChat, text, opts).catch(async () => {
        await bot.sendMessage(destChat, plainFallback, { reply_markup: { inline_keyboard: inlineKeyboard } }).catch(() => {});
      });
    }
  } catch (err) {
    console.error('sendTaskPulseReminder error:', err.message);
  }
}

// ---- CRON JOBS ----

// [NEW] Подъем и пробежка: 7:00 по Минску = 4:00 UTC
cron.schedule('0 4 * * *', () => {
  sendProactiveMessage('☀️ *Доброе утро!* Время просыпаться. Надевай кроссовки, 15 минут бега и зарядка на пресс ждут тебя!');
}, { timezone: 'UTC' });

// Утренний брифинг: 8:45 по Минску (UTC+3) = 5:45 UTC
cron.schedule('45 5 * * *', async () => {
  console.log('⏰ Cron: утренний брифинг');
  try {
    const text = await generateMorningBriefing();
    await saveMessage('assistant', text);
    const todayTasks = await getTasksDueToday();
    const overdue = await getOverdueTasks();
    const actionable = [...todayTasks, ...overdue].slice(0, 6);
    const inlineKeyboard = actionable.map(t => ([
      { text: `✅ ${t.title.substring(0, 22)}`, callback_data: `task_done:${t.id}` },
      { text: `⏭ На завтра`, callback_data: `task_tomorrow:${t.id}` }
    ]));
    inlineKeyboard.push([
      { text: '⏰ Пульс задач дня', callback_data: 'tasks_pulse_refresh' },
      { text: '🍅 Фокус 25 мин', callback_data: 'focus_start:25' }
    ]);
    if (CHAT_ID) {
      await bot.sendMessage(CHAT_ID, '📝 *План на день*\n\n' + text, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: inlineKeyboard }
      }).catch(async () => {
        await bot.sendMessage(CHAT_ID, '📝 *План на день*\n\n' + text, {
          reply_markup: { inline_keyboard: inlineKeyboard }
        }).catch(() => {});
      });
    }
  } catch (e) {
    console.error('Cron morning error:', e);
    const todayStr = new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'long', day: 'numeric', month: 'long' });
    sendProactiveMessage(`☀️ *Доброе утро! Сегодня ${todayStr}*\n\nНачинаем рабочий день. Проверь актуальные задачи в карточках дня и недели!\n\n_Примечание: автоматический отчёт временно переключён в режим быстрого обзора (${e.message})_`);
  }
}, { timezone: 'UTC' });

// Напоминание перед Deep Work + Задачи на день и неделю: 9:55 по Минску = 6:55 UTC
cron.schedule('55 6 * * 1-5', async () => {
  await sendTaskPulseReminder('🧠 *Через 5 минут — Deep Work (10:00–13:00)!*\nЗакрой мессенджеры и выбери главную задачу из списка:');
}, { timezone: 'UTC' });

// Дневной чек-ин по задачам (12:00 по Минску = 9:00 UTC)
cron.schedule('0 9 * * *', async () => {
  await sendTaskPulseReminder('🕛 *Дневной пульс задач (12:00)*\nСверяем курс по задачам на сегодня и на неделю:');
}, { timezone: 'UTC' });

// [NEW] Обед: 13:00 по Минску = 10:00 UTC
cron.schedule('0 10 * * 1-5', () => {
  sendProactiveMessage('🍔 *Время обеда!* Твое время с 13:00 до 14:00 защищено. Отрывайся от монитора и отдыхай.');
}, { timezone: 'UTC' });

// Послеобеденный фокус по задачам (14:15 по Минску = 11:15 UTC)
cron.schedule('15 11 * * 1-5', async () => {
  await sendTaskPulseReminder('⚡ *Фокус на вторую половину дня (14:15)*\nЧто закрываем после обеда и что в плане на неделю:');
}, { timezone: 'UTC' });

// Финишная прямая рабочего дня (16:45 по Минску = 13:45 UTC)
cron.schedule('45 13 * * 1-5', async () => {
  await sendTaskPulseReminder('🏁 *Финишная прямая рабочего дня (16:45)*\nДо конца работы 1 час — отметь выполненное или перенеси на завтра:');
}, { timezone: 'UTC' });

// Вечерний обзор: 19:30 по Минску = 16:30 UTC
cron.schedule('30 16 * * *', async () => {
  console.log('⏰ Cron: вечерний обзор');
  try {
    const text = await generateEveningReview();
    await saveMessage('assistant', text);
    sendProactiveMessage('🌙 *Вечерний обзор*\n\n' + text);
  } catch (e) {
    console.error('Cron evening error:', e);
    sendProactiveMessage(`🌙 *Вечерний обзор*\n\nДень завершён! Самое время закрыть рабочие программы, выдохнуть и отдохнуть. Отбой до 22:30!\n\n_Примечание: автоматический отчёт временно переключён в режим быстрого обзора (${e.message})_`);
  }
}, { timezone: 'UTC' });

// Еженедельный обзор: воскресенье 19:00 по Минску = 16:00 UTC
cron.schedule('0 16 * * 0', async () => {
  console.log('⏰ Cron: еженедельный обзор');
  try {
    const text = await generateWeeklyReview();
    await saveMessage('assistant', text);
    sendProactiveMessage('📊 *Итоги недели*\n\n' + text);
  } catch(e) {
    console.error('Cron weekly error:', e);
  }
}, { timezone: 'UTC' });

// Стоп работы: 20:00 по Минску = 17:00 UTC
cron.schedule('0 17 * * *', () => {
  sendProactiveMessage('🛑 20:00 — время закрывать ноут. Ты сегодня молодец. Отдыхай, проведи вечер с Кристиной! 💜');
}, { timezone: 'UTC' });

// [NEW] Подготовка ко сну: 22:00 по Минску = 19:00 UTC
cron.schedule('0 19 * * *', () => {
  sendProactiveMessage('🛌 Уже 22:00. Пора замедляться. Отбой в 22:30–23:00, чтобы завтра легко встать в 7:00 и быть бодрым!');
}, { timezone: 'UTC' });

// Streak Saver (под 7-дневное окно между уроками): 19:15 по Минску = 16:15 UTC
cron.schedule('15 16 * * *', async () => {
  console.log('⏰ Cron: проверка ударного режима учеников (Streak Saver, 7-дневное окно)');
  try {
    const todayMinsk = getMinskDateString(0);
    const tToday = Date.parse(todayMinsk + 'T00:00:00Z');
    const { data: students } = await db.from('students').select('*');
    for (const st of (students || [])) {
      const doss = parseStudentDossierBot(st);
      if (!doss.tgId) continue;
      if (!doss.lastActiveDate || doss.lastActiveDate === todayMinsk) continue;

      let daysSince = 0;
      if (/^\d{4}-\d{2}-\d{2}$/.test(doss.lastActiveDate)) {
        const tLast = Date.parse(doss.lastActiveDate + 'T00:00:00Z');
        if (!Number.isNaN(tLast) && !Number.isNaN(tToday)) {
          daysSince = Math.max(0, Math.round((tToday - tLast) / 86400000));
        }
      }
      // Между уроками серия держится 7 дней! Напоминаем ТОЛЬКО на 6-й или 7-й день, НИКОГДА через 1 день!
      if (daysSince < 6 || daysSince > 7) continue;

      const targetIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
      const curStreak = parseInt(doss.streak, 10) || 0;
      const curShields = doss.shields !== undefined ? parseInt(doss.shields, 10) : 1;
      if (curStreak < 2) continue;

      const fireMsg =
        `🔥 *Привет, ${st.name}!*\n` +
        `Прошло уже ${daysSince} дн. с прошлой практики — твоя серия *🔥 ${curStreak} подряд* (щитов: *${curShields}/3 🛡️*) скоро потребует защиты!\n\n` +
        `👇 Пройди 5 флеш-карточек, мини-тест или пришли фото ДЗ, чтобы продлить огонёк без траты щита:`;

      const kb = [
        [{ text: '🃏 Флеш-карточки (5+ слов)', callback_data: `student_flashcards:${st.id}:0` }],
        [{ text: '📝 Тестик по уроку', callback_data: `student_poll_quiz:${st.id}` }]
      ];

      for (const tid of targetIds) {
        await bot.sendMessage(tid, fireMsg, {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: kb }
        }).catch(() => {});
      }
    }
  } catch (e) {
    console.error('Streak reminder cron error:', e);
  }
}, { timezone: 'UTC' });

// Авто-напоминание ученикам в ТГ о ДЗ за день до урока: 16:30 по Минску = 13:30 UTC
cron.schedule('30 13 * * *', async () => {
  try {
    const tomorrowPrefix = getMinskDateString(1);
    const { data: tomLessons } = await db.from('lessons')
      .select('*, students(*)')
      .eq('status', 'Запланирован')
      .gte('date', tomorrowPrefix + 'T00:00:00.000Z')
      .lte('date', tomorrowPrefix + 'T23:59:59.999Z');
    for (const ls of (tomLessons || [])) {
      const st = ls.students;
      if (!st) continue;
      const doss = parseStudentDossierBot(st);
      if (!doss.tgId) continue;
      const { data: prev } = await db.from('lessons').select('*').eq('student_id', st.id).eq('status', 'Проведен').order('date', { ascending: false }).limit(1).maybeSingle();
      if (!prev || !prev.homework) continue;
      if (prev.homework.includes('[ДЗ_ПРОВЕРЕНО]') || prev.homework.includes('[ДЗ_СДАНО]')) continue;
      const nextStr = new Date(ls.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      const res = await sendHomeworkToStudentBot(st, prev, true, `завтра (${nextStr})`);
      if (res.sent && CHAT_ID) {
        bot.sendMessage(CHAT_ID, `🔔 *Авто-напоминание о ДЗ:* отправил *${st.name}* домашнее задание к завтрашнему уроку (${nextStr}).`, { parse_mode: 'Markdown' }).catch(() => {});
      }
    }
  } catch (e) {
    console.error('Cron student HW reminder error:', e);
  }
}, { timezone: 'UTC' });

// Проверка дедлайнов (каждый день в 10:00 = 7:00 UTC)
cron.schedule('0 7 * * *', async () => {
  try {
    const upcoming = await getUpcomingDeadlines(1); // Дедлайн завтра
    for (const task of upcoming) {
      sendProactiveMessage(`⚠️ Завтра дедлайн: *${task.title}*\nЧто осталось сделать?`);
    }
    // Контроль оплаты уроков отключен: вся информация доступна в приложении
  } catch(e) {
    console.error('Cron deadline check error:', e);
  }
}, { timezone: 'UTC' });

// Ночное удаление дубликатов задач: 3:00 по Минску = 0:00 UTC
cron.schedule('0 0 * * *', async () => {
  console.log('⏰ Cron: удаление дубликатов задач');
  try {
    const deletedCount = await removeDuplicateTasks();
    if (deletedCount > 0) {
      sendProactiveMessage(`🧹 **Уборка задач:** Автоматически удалено дубликатов задач: ${deletedCount}.`);
    }
  } catch(e) {
    console.error('Cron deduplication error:', e);
  }
}, { timezone: 'UTC' });

console.log('✅ Cron-задачи настроены:');
console.log('   🏃 Подъем и бег: 7:00');
console.log('   📝 Утренний брифинг: 8:45');
console.log('   🧠 Deep Work reminder: 9:55');
console.log('   🍔 Обед: 13:00');
console.log('   🌙 Вечерний обзор: 19:30');
console.log('   🛑 Стоп работы: 20:00');
console.log('   🛌 Отход ко сну: 22:00');
console.log('   📊 Еженедельный обзор: Вс 19:00');
console.log('   ⚠️ Проверка дедлайнов: 10:00');
console.log('   🧹 Уборка дубликатов задач: 3:00');

// [NEW] Умные напоминания (AI Календарь) — проверка каждую минуту
// [FIX] Персист отправленных напоминаний в Supabase (settings.context.bot_notified):
// после рестарта бота уведомления больше не дублируются и не теряются.
const notifiedEvents = new Set();
let _notifiedLoaded = false;
let _notifiedSaveTimer = null;
async function loadNotifiedEvents() {
  if (_notifiedLoaded) return;
  try {
    const user = await getUser();
    if (!user) return;
    const { data: sRow } = await db.from('settings').select('context').eq('user_id', user.id).limit(1).maybeSingle();
    const arr = sRow?.context?.bot_notified;
    if (Array.isArray(arr)) arr.forEach(k => notifiedEvents.add(k));
    _notifiedLoaded = true;
    console.log(`✅ Восстановлено ${notifiedEvents.size} ключей отправленных уведомлений (notifiedEvents)`);
  } catch (e) {
    console.warn('⚠️ Не удалось восстановить notifiedEvents из Supabase:', e.message);
  }
}
function persistNotifiedEvents() {
  if (_notifiedSaveTimer) return;
  _notifiedSaveTimer = setTimeout(async () => {
    _notifiedSaveTimer = null;
    try {
      const user = await getUser();
      if (!user) return;
      const { data: sRow } = await db.from('settings').select('id, context').eq('user_id', user.id).limit(1).maybeSingle();
      if (!sRow) return;
      const ctx = { ...(sRow.context || {}), bot_notified: Array.from(notifiedEvents).slice(-500) };
      await db.from('settings').update({ context: ctx }).eq('id', sRow.id);
    } catch (e) {
      console.warn('⚠️ Не удалось сохранить notifiedEvents в Supabase:', e.message);
    }
  }, 5000);
}
const _origNotifiedAdd = notifiedEvents.add.bind(notifiedEvents);
notifiedEvents.add = (...args) => { _origNotifiedAdd(...args); persistNotifiedEvents(); return notifiedEvents; };
async function finalizeHomeworkBeforeUpcomingLessons(now = new Date()) {
  const from = new Date(now.getTime() - 6 * 3600000);
  const until = new Date(now.getTime() + 60 * 60000);
  const { data: upcoming, error: upcomingError } = await db.from('lessons')
    .select('*, students(*)')
    .eq('status', 'Запланирован')
    .gte('date', from.toISOString())
    .lte('date', until.toISOString())
    .order('date', { ascending: true });
  if (upcomingError) throw new Error('Не удалось проверить ближайшие уроки для архива ДЗ: ' + upcomingError.message);

  for (const nextLesson of (upcoming || [])) {
    const st = nextLesson.students;
    if (!st) continue;
    const { data: history, error: historyError } = await db.from('lessons')
      .select('id, student_id, date, topic, homework, status')
      .eq('student_id', st.id)
      .eq('status', 'Проведен')
      .lt('date', nextLesson.date)
      .order('date', { ascending: false })
      .limit(20);
    if (historyError) throw new Error(`Не удалось прочитать прошлые ДЗ ${st.name}: ${historyError.message}`);
    const sourceLesson = (history || []).find(ls => lessonHadAssignedHwBot(ls.homework || '') && !extractHomeworkArchive(ls.homework || ''));
    if (!sourceLesson) continue;

    const summary = getHwCompletionSummary(st, sourceLesson);
    const record = buildHomeworkArchiveRecord({ student: st, sourceLesson, nextLesson, summary, closedAt: now.toISOString() });
    const report = formatHomeworkArchiveReport(record);
    const doss = parseStudentDossierBot(st);
    const parentIds = (doss.parentTgId || '').split(',').map(x => x.trim()).filter(Boolean);
    let allParentsDelivered = true;
    for (const parentId of parentIds) {
      const key = `hw-final:${sourceLesson.id}:${nextLesson.id}:${parentId}`;
      if (notifiedEvents.has(key)) continue;
      const delivered = await bot.sendMessage(parentId, report, { parse_mode: 'Markdown' })
        .then(() => true)
        .catch(() => bot.sendMessage(parentId, report.replace(/\*/g, '')).then(() => true).catch(() => false));
      if (delivered) notifiedEvents.add(key);
      else allParentsDelivered = false;
    }
    if (parentIds.length > 0 && !parentIds.every(id => notifiedEvents.has(`hw-final:${sourceLesson.id}:${nextLesson.id}:${id}`))) {
      allParentsDelivered = false;
    }
    if (!allParentsDelivered) continue;

    const teacherKey = `hw-final:${sourceLesson.id}:${nextLesson.id}:teacher`;
    if (!notifiedEvents.has(teacherKey)) {
      const teacherDelivered = await bot.sendMessage(ADMIN_CHAT_ID, `${report}\n\n⏰ Следующий урок: ${new Date(nextLesson.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk' })}`, { parse_mode: 'Markdown' })
        .then(() => true).catch(() => false);
      if (!teacherDelivered) continue;
      notifiedEvents.add(teacherKey);
    }

    const archivedHomework = appendHomeworkArchive(sourceLesson.homework || '', record);
    const { error: archiveError } = await db.from('lessons').update({ homework: archivedHomework }).eq('id', sourceLesson.id);
    if (archiveError) throw new Error(`Не удалось сохранить архив ДЗ ${st.name}: ${archiveError.message}`);
    console.log(`✅ Архив ДЗ сохранён: ${st.name}, ${record.overall.percent}% перед уроком ${nextLesson.id}`);
  }
}
cron.schedule('* * * * *', async () => {
  try {
    await loadNotifiedEvents();
    await finalizeHomeworkBeforeUpcomingLessons();
    const user = await getUser();
    if (!user) return;
    
    const now = new Date();
    // Ищем события, которые наступили в диапазоне: сейчас минус 10 минут ... сейчас плюс 1 минута
    const future = new Date(now.getTime() + 1 * 60000);
    const past = new Date(now.getTime() - 10 * 60000);

    // 1. Проверка Событий (AI Календарь): напоминания за 2ч, за 30м, за 5м + кастомные часы из «Заметок» (например: «напомнить в 14:30 и 15:00»)
    const todayMinskStr = now.toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });
    const dayStartUtc = new Date(`${todayMinskStr}T00:00:00+03:00`);
    const dayEndUtc = new Date(`${todayMinskStr}T23:59:59+03:00`);
    const { data: eventsData } = await db.from('events')
      .select('*')
      .eq('user_id', user.id)
      .gte('start_at', dayStartUtc.toISOString())
      .lte('start_at', new Date(dayEndUtc.getTime() + 3 * 3600000).toISOString());

    if (eventsData && eventsData.length > 0) {
      for (const e of eventsData) {
        const eventTime = new Date(e.start_at);
        if (Number.isNaN(eventTime.getTime())) continue;
        const evTimeStr = eventTime.toLocaleTimeString('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' });
        const evDateMinsk = eventTime.toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });
        const noteText = (e.notes || e.description || '').trim();
        const noteLine = noteText ? `\n📝 _${noteText}_` : '';
        const minsLeft = Math.round((eventTime.getTime() - now.getTime()) / 60000);

        // A) Кастомные напоминания из поля «Заметки» (например: «напомнить в 14:30 и 15:00»)
        if (noteText && evDateMinsk === todayMinskStr) {
          const timeMatches = noteText.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g) || [];
          for (const rawT of [...new Set(timeMatches)]) {
            const [hh, mm] = rawT.split(':').map(n => n.padStart(2, '0'));
            const hhmm = `${hh}:${mm}`;
            const customKey = `${e.id}:custom:${hhmm}`;
            if (notifiedEvents.has(customKey)) continue;
            const targetTime = new Date(`${todayMinskStr}T${hhmm}:00+03:00`);
            const diffMin = (now.getTime() - targetTime.getTime()) / 60000;
            if (diffMin >= -1 && diffMin <= 5) {
              notifiedEvents.add(customKey);
              sendProactiveMessage(`🔔 **Напоминание (${hhmm}):** ${e.title} — сегодня в **${evTimeStr}**!${noteLine}`);
            }
          }
        }

        // B) Авто-напоминания по умолчанию: за 2 часа, за 30 минут и за 5 минут
        if (minsLeft >= 116 && minsLeft <= 122 && !notifiedEvents.has(`${e.id}:2h`)) {
          notifiedEvents.add(`${e.id}:2h`);
          sendProactiveMessage(`⏰ **Через 2 часа (в ${evTimeStr}):** ${e.title}${noteLine}`);
        } else if (minsLeft >= 27 && minsLeft <= 32 && !notifiedEvents.has(`${e.id}:30m`)) {
          notifiedEvents.add(`${e.id}:30m`);
          sendProactiveMessage(`⏰ **Через 30 минут (в ${evTimeStr}):** ${e.title}${noteLine}`);
        } else if (minsLeft >= -2 && minsLeft <= 6 && !notifiedEvents.has(`${e.id}:start`) && !notifiedEvents.has(e.id)) {
          notifiedEvents.add(`${e.id}:start`);
          notifiedEvents.add(e.id);
          sendProactiveMessage(`🔔 **Скоро начало (в ${evTimeStr}):** ${e.title}${noteLine}`);
        }
      }
    }

    // 2. Проверка Уроков (Репетиторство) - Напоминание за 15 минут
    // 2а. Очередь мгновенной отправки ДЗ с веб-сайта ([ОТПРАВИТЬ_В_ТГ]) и напоминание ученику за 3 часа до урока
const { data: rescheduledLessons, error: rescheduleReadError } = await db.from('lessons').select('*, students(*)').ilike('homework', '%[ПЕРЕНЕСЕН_В_ТГ]%');
    if (rescheduleReadError) throw new Error('Не удалось прочитать очередь переносов уроков: ' + rescheduleReadError.message);
    if (rescheduledLessons && rescheduledLessons.length > 0) {
      for (const rls of rescheduledLessons) {
        if (!rls.students) continue;
        const doss = parseStudentDossierBot(rls.students);
        const targetIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
        if (targetIds.length === 0) continue;
        const newTimeStr = new Date(rls.date).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
        let newlyDelivered = 0;
        let allDelivered = true;
        for (const tid of targetIds) {
          const deliveryKey = `reschedule:${rls.id}:${tid}`;
          if (notifiedEvents.has(deliveryKey)) continue;
          const delivered = await bot.sendMessage(tid, `🕒 *Привет, ${rls.students.name}!*
Обрати внимание: время нашего урока английского изменилось!
📅 *Новое время:* ${newTimeStr}
До встречи на занятии! 🇬🇧`, { parse_mode: 'Markdown' }).then(() => true).catch((e) => {
            console.error(`Reschedule notification failed for lesson ${rls.id}, chat ${tid}:`, e.message);
            return false;
          });
          if (delivered) {
            notifiedEvents.add(deliveryKey);
            newlyDelivered++;
          } else {
            allDelivered = false;
          }
        }
        allDelivered = allDelivered && targetIds.every(tid => notifiedEvents.has(`reschedule:${rls.id}:${tid}`));
        if (!allDelivered) continue;
        const cleanedHw = (rls.homework || '').replace('[ПЕРЕНЕСЕН_В_ТГ]', '').trim();
        const { error: markerClearError } = await db.from('lessons').update({ homework: cleanedHw }).eq('id', rls.id);
        if (markerClearError) {
          console.error(`Failed to clear reschedule marker for lesson ${rls.id}:`, markerClearError.message);
          continue;
        }
        for (const tid of targetIds) notifiedEvents.delete(`reschedule:${rls.id}:${tid}`);
        if (CHAT_ID && newlyDelivered > 0) {
          bot.sendMessage(CHAT_ID, `🕒 Ученикам *${rls.students.name}* доставлено уведомление о переносе урока на *${newTimeStr}*!`, { parse_mode: 'Markdown' }).catch(() => {});
        }
      }
    }    await processLessonQueues();
    const minskHourNow = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Minsk', hour: '2-digit', hour12: false }).format(now));
    const isAllowedStudentNotifyHours = minskHourNow >= 9 && minskHourNow < 22;

    const future3hMax = new Date(now.getTime() + 185 * 60000);
    const future3hMin = new Date(now.getTime() + 115 * 60000); // 2–3 часа до начала урока
    const { data: lessons3h } = isAllowedStudentNotifyHours
      ? await db.from('lessons').select('*, students(*)').eq('status', 'Запланирован').gte('date', future3hMin.toISOString()).lte('date', future3hMax.toISOString())
      : { data: [] };
    for (const ls3 of (lessons3h || [])) {
      const key3h = `hw3h_${ls3.id}`;
      if (!notifiedEvents.has(key3h) && ls3.students) {
        const raw3hHw = ls3.homework || '';
        const has3hTopic = !!(ls3.topic && ls3.topic.trim());
        const has3hMaterials = /\[(ПРЕЗЕНТАЦИЯ|ПРЕЗЕНТАЦИЯ_ТЕКСТ|ПРЕЗЕНТАЦИЯ_ФАЙЛ|СЦЕНАРИЙ_УРОКА|МАТЕРИАЛЫ)\]/i.test(raw3hHw);
        if (!has3hTopic || !has3hMaterials) continue;
        notifiedEvents.add(key3h);
        const doss = parseStudentDossierBot(ls3.students);
        if (doss.tgId) {
          const targetIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
          const timeStr = new Date(ls3.date).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' });
          const { data: prev } = await db.from('lessons').select('*').eq('student_id', ls3.student_id).eq('status', 'Проведен').order('date', { ascending: false }).limit(1).maybeSingle();
          if (prev && prev.homework && !prev.homework.includes('[ДЗ_ПРОВЕРЕНО]') && !prev.homework.includes('[ДЗ_СДАНО]')) {
            const curStreak = parseInt(doss.streak, 10) || 1;
            for (const tid of targetIds) {
              const actor = resolveStudentActor(ls3.students, tid);
              const actorHwSum = getHwCompletionSummary(ls3.students, prev, tid);
              const actorAlreadyDone = actorHwSum.hasNotebookPhoto || (actor.tagKey && (prev.homework.includes(`[ДЗ_СДАНО_${actor.tagKey}]`) || prev.homework.includes(`[ДЗ_ПРОВЕРЕНО_${actor.tagKey}]`)));
              if (actorAlreadyDone) {
                const warmMsg = `⏰ *Привет, ${actor.shortName || ls3.students.name}!*\nСегодня в *${timeStr}* у нас урок английского с Игорем! Твоё ДЗ по фото уже принято ✅ — повтори 5 слов перед занятием для разминки:`;
                const warmKb = [
                  [{ text: '🔤 5 слов урока', callback_data: `student_words:${ls3.students.id}` }],
                  [{ text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${ls3.students.id}:0` }]
                ];
                await bot.sendMessage(tid, warmMsg, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: warmKb } }).catch(() => {});
              } else {
                const streakAlert = `⏰ *Привет, ${actor.shortName || ls3.students.name}!*\nСегодня в *${timeStr}* у нас урок английского! 🇬🇧\n\nЕсли ещё не успел(а) сдать прошлое ДЗ — захвати тетрадку на занятие или пришли фото. А пока можно размяться с карточками ниже! 👇`;
                const alertKb = [
                  [{ text: '🔤 5 слов урока', callback_data: `student_words:${ls3.students.id}` }, { text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${ls3.students.id}:0` }]
                ];
                await bot.sendMessage(tid, streakAlert, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: alertKb } }).catch(() => {});
              }
            }
            if (CHAT_ID) {
              bot.sendMessage(CHAT_ID, `⏰ Отправил *${ls3.students.name}* мягкое напоминание о сегодняшнем уроке в *${timeStr}* (без спама старой карточкой ДЗ).`, { parse_mode: 'Markdown' }).catch(() => {});
            }
          } else {
            const remindMsg = `⏰ *Привет, ${ls3.students.name}!*\nСегодня в *${timeStr}* у нас урок английского с Игорем! 🇬🇧\n\n💡 Повтори 5 слов перед занятием, чтобы размяться и заработать баллы:`;
            const remindKb = [
              [{ text: '🔤 5 слов урока', callback_data: `student_words:${ls3.students.id}` }],
              [{ text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${ls3.students.id}:0` }],
              [{ text: '📝 Тестик по уроку', callback_data: `student_poll_quiz:${ls3.students.id}` }]
            ];
            for (const tid of targetIds) {
              await bot.sendMessage(tid, remindMsg, {
                parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: remindKb }
              }).catch(() => {});
            }
            if (CHAT_ID) {
              bot.sendMessage(CHAT_ID, `⏰ Отправил напоминание *${ls3.students.name}* о сегодняшнем уроке в *${timeStr}* (ДЗ уже сдано ✅)!`, { parse_mode: 'Markdown' }).catch(() => {});
            }
          }
        }
      }
    }

    // 2б. Авто-напоминание перед уроком (за 15-45 минут до начала, только в дневные часы 08:00–22:00)
    const isAllowedSoonHours = minskHourNow >= 8 && minskHourNow < 22;
    const futureSoonMax = new Date(now.getTime() + 45 * 60000);
    // [FIX] нижняя граница = сейчас (раньше допускались уроки, начавшиеся 5 минут назад)
    const futureSoonMin = new Date(now.getTime());
    const { data: lessonsSoon } = isAllowedSoonHours
      ? await db.from('lessons').select('*, students(*)').eq('status', 'Запланирован').gte('date', futureSoonMin.toISOString()).lte('date', futureSoonMax.toISOString())
      : { data: [] };

    for (const lsSoon of (lessonsSoon || [])) {
      const keySoon = `soon_${lsSoon.id}`;
      if (!notifiedEvents.has(keySoon) && lsSoon.students) {
        const rawSoonHw = lsSoon.homework || '';
        const hasTopicReady = !!(lsSoon.topic && lsSoon.topic.trim());
        const hasMaterialsReady = /\[(ПРЕЗЕНТАЦИЯ|ПРЕЗЕНТАЦИЯ_ТЕКСТ|ПРЕЗЕНТАЦИЯ_ФАЙЛ|СЦЕНАРИЙ_УРОКА|МАТЕРИАЛЫ)\]/i.test(rawSoonHw);
        if (!hasTopicReady || !hasMaterialsReady) {
          const warnKey = `soon_unready_${lsSoon.id}`;
          if (!notifiedEvents.has(warnKey) && CHAT_ID) {
            notifiedEvents.add(warnKey);
            const tStr = new Date(lsSoon.date).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' });
            bot.sendMessage(CHAT_ID, `⏳ *Урок с ${lsSoon.students.name} в ${tStr} скоро начнётся*, но тема или презентация/сценарий ещё не привязаны.\nАвто-анонс ученикам и родителям *отложен* — он отправится, как только ты сохранишь тему и презентацию/сценарий!`, { parse_mode: 'Markdown' }).catch(() => {});
          }
          continue;
        }
        notifiedEvents.add(keySoon);
        const doss = parseStudentDossierBot(lsSoon.students);
        const targetIds = (doss.tgId || '').split(',').map(s => s.trim()).filter(Boolean);
        const timeStr = new Date(lsSoon.date).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' });
        const minutesLeft = Math.max(1, Math.round((new Date(lsSoon.date).getTime() - now.getTime()) / 60000));
        const cleanTopicSoon = lsSoon.topic.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
        const topicText = `\n🎯 *Тема:* ${cleanTopicSoon}`;

        const soonMsg = `⏰ *Привет, ${lsSoon.students.name}! Скоро урок!* 🇬🇧\nНаш урок английского начнётся через *${minutesLeft} мин* (в *${timeStr}*)!${topicText}\nПриготовь тетрадь, ручку и хорошее настроение! 👍`;
        const soonKb = [
          [{ text: '🔤 5 слов урока', callback_data: `student_words:${lsSoon.students.id}` }],
          [{ text: '🃏 Флеш-карточки', callback_data: `student_flashcards:${lsSoon.students.id}:0` }]
        ];

        for (const tid of targetIds) {
          await sendCleanMessage(tid, soonMsg, {
            reply_markup: { inline_keyboard: soonKb }
          }).catch(() => {});
        }

        if (doss.parentTgId) {
          const pIds = (doss.parentTgId || '').split(',').map(s => s.trim()).filter(Boolean);
          for (const pid of pIds) {
            const pGreeting = getParentGreetingBot(lsSoon.students, doss, pid);
            const pSoonMsg = `${pGreeting}\n⏰ *Напоминание:* Урок по английскому с *${formatStudentNameWithBot(lsSoon.students.name)}* начнётся через *${minutesLeft} мин* (в *${timeStr}*)!${topicText}`;
            await sendCleanMessage(pid, pSoonMsg).catch(() => {});
          }
        }

        if (CHAT_ID) {
          sendCleanMessage(CHAT_ID, `⏰ *Скоро урок:* Анонс отправлен *${lsSoon.students.name}* (урок через ${minutesLeft} мин в ${timeStr}, тема: «${cleanTopicSoon}»)!`).catch(() => {});
        }
      }
    }

    const finishedPast = new Date(now.getTime() - 180 * 60000);
    const finishedFuture = new Date(now.getTime() - 55 * 60000);
    const { data: finishedLessons } = await db.from('lessons')
      .select('*, students(name, price)')
      .eq('status', 'Запланирован')
      .gte('date', finishedPast.toISOString())
      .lte('date', finishedFuture.toISOString());

    if (finishedLessons && finishedLessons.length > 0 && CHAT_ID) {
      for (const ls of finishedLessons) {
        const doneKey = `done_${ls.id}`;
        if (!notifiedEvents.has(doneKey)) {
          notifiedEvents.add(doneKey);
          const stName = ls.students?.name || 'Ученик';
          const price = getEffectiveLessonPriceBot(ls, ls.students);
          bot.sendMessage(CHAT_ID, `🎓 *Урок с ${stName} завершился!*\nКак прошло занятие? Отметь в 1 клик:`, {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [{ text: '✅ Проведён (ожидает оплаты)', callback_data: `lesson_done_unpaid:${ls.id}` }],
                [{ text: `💰 Проведён и сразу оплачен (+${price} BYN)`, callback_data: `lesson_done_paid:${ls.id}` }],
                [{ text: '❌ Отменён', callback_data: `lesson_cancel:${ls.id}` }]
              ]
            }
          }).catch(() => {});
        }
      }
    }
    const future15 = new Date(now.getTime() + 16 * 60000); // 15-16 минут вперед
    const past15 = new Date(now.getTime() + 14 * 60000);

    const { data: lessonsData } = await db.from('lessons')
      .select('*, students(*)')
      .eq('status', 'Запланирован')
      .gte('date', past15.toISOString())
      .lte('date', future15.toISOString());

    if (lessonsData && lessonsData.length > 0) {
      for (const ls of lessonsData) {
        if (!notifiedEvents.has(ls.id)) {
          notifiedEvents.add(ls.id);
          const st = ls.students || {};
          const stName = st.name || 'Ученик';
          const doss = parseStudentDossierBot(st);
          const hwWarmupErrors = extractHwWarmupErrorsFromDossier(doss);
          const { data: prevList } = await db.from('lessons').select('*').eq('student_id', ls.student_id).eq('status', 'Проведен').order('date', { ascending: false }).limit(1);
          const prev = prevList?.[0];
          const prevHwRaw = prev?.homework || '';
          const isHwChecked = prevHwRaw.includes('[ДЗ_ПРОВЕРЕНО]') || prevHwRaw.includes('[ДЗ_СДАНО]') || prevHwRaw.includes('[ФОТО_ДЗ_СДАНО');
          const prevHwClean = cleanHomeworkTextBot(prevHwRaw).slice(0, 500);
          let briefMsg = `👨‍🏫 *ТВОЯ ШПАРГАЛКА ПЕРЕД УРОКОМ (Видно ТОЛЬКО тебе!)*\n` +
            `🔔 *Урок через 15 минут:* *${stName}* (${st.grade || 'уровень не указан'})\n` +
            `🔒 (Ученик это сообщение НЕ видит — это твоё закрытое методическое досье)\n\n`;
          if (ls.topic) briefMsg += `📚 *Тема сегодня:* ${ls.topic}\n`;
          if (prev) briefMsg += `⏪ *Прошлый урок (${new Date(prev.date).toLocaleDateString('ru-RU')}):* ${prev.topic || 'Без темы'}\n`;
          if (prevHwClean) briefMsg += `📌 *ПРОВЕРИТЬ ДЗ:* ${prevHwClean} ${isHwChecked ? '✅' : '⚠️'}\n`;
          if (hwWarmupErrors) briefMsg += `\n🎯 *5-МИНУТКА ПО ОШИБКАМ ИЗ СДАННОГО ДЗ:*\n${hwWarmupErrors}\n\n`;
          if (doss.errors) briefMsg += `⚠️ *Слабые места (на что обратить внимание):* ${doss.errors}\n`;
          if (doss.interests) briefMsg += `🎯 *Интересы (для живых примеров):* ${doss.interests}\n`;
          const { data: cond15 } = await db.from('lessons').select('id, date, topic, status').eq('student_id', ls.student_id).eq('status', 'Проведен').order('date', { ascending: false }).limit(15);
          const ebbLesson = (cond15 || []).find(c => c.topic && (Date.now() - new Date(c.date).getTime() >= 10 * 86400000) && (Date.now() - new Date(c.date).getTime() <= 25 * 86400000));
          if (ebbLesson) briefMsg += `🔄 *Интервальное повторение (Эббингауз):* повторить «${ebbLesson.topic}»\n`;
          if (doss.unit) briefMsg += `📖 *Учебник/Unit:* ${doss.unit}\n`;
          const kb = [
            [
              { text: '🔮 Промпт для Perplexity', callback_data: `lesson_perplexity:${ls.id}` },
              { text: '🎲 Разминка + ДЗ', callback_data: `lesson_prep:${ls.id}` }
            ],
            [
              { text: '🎮 Игра на 5 минут', callback_data: `lesson_game:${ls.id}` },
              { text: '🎤 Написать/Голосовое ученику', callback_data: `teacher_reply_st:${ls.student_id}` }
            ]
          ];
          if (prev && prevHwClean && !isHwChecked) {
            kb.push([{ text: '✅ Отметить прошлое ДЗ проверенным', callback_data: `lesson_hw_checked:${prev.id}` }]);
          }
          const teacherTargetId = ADMIN_CHAT_ID || CHAT_ID;
          if (teacherTargetId) {
            sendCleanMessage(teacherTargetId, briefMsg, { reply_markup: { inline_keyboard: kb } }).catch(() => {});
          }
        }
      }
    }
  } catch (e) {
    console.error('Cron reminders check error:', e);
  }
}, { timezone: 'UTC' });

// Автоматическое дружелюбное напоминание детям про небольшое ДЗ (10–15 минут)
// Срабатывает в 15:30 и 18:30 по Минску (12:30 и 15:30 UTC), но не чаще 1 раза в сутки на ученика
// и только если с момента урока прошло не менее 16 часов, а ДЗ ещё не зафиксировано
cron.schedule('30 12,15 * * *', async () => {
  try {
    const { data: students } = await db.from('students').select('*').order('name');
    if (!students || students.length === 0) return;
    const nudgedList = [];
    for (const st of students) {
      const res = await nudgeStudentAboutHomework(st, false);
      if (res.sent) {
        nudgedList.push(`• *${st.name}* (тема: «${res.topic}», сейчас выполнено: ${res.pct}%)`);
      }
    }
    if (nudgedList.length > 0 && ADMIN_CHAT_ID) {
      await bot.sendMessage(
        ADMIN_CHAT_ID,
        `🔔 *Авто-напоминание детям про ДЗ (15 минут):*\nБот дружелюбно написал ученикам, у которых ещё не зафиксировано текущее ДЗ:\n${nudgedList.join('\n')}`,
        { parse_mode: 'Markdown' }
      ).catch(() => {});
    }
  } catch (e) {
    console.error('Auto homework nudge cron error:', e);
  }
}, { timezone: 'UTC' });

// Утренний бриф уроков преподавателю на сегодня: 09:00 по Минску (06:00 UTC)
cron.schedule('0 6 * * *', async () => {
  try {
    if (!ADMIN_CHAT_ID) return;
    const brief = await buildDailyTutorMorningBrief();
    if (brief.hasLessons) {
      await sendCleanMessage(ADMIN_CHAT_ID, brief.text, { reply_markup: { inline_keyboard: brief.kb } });
    }
  } catch (e) {
    console.error('Morning tutor brief cron error:', e);
  }
}, { timezone: 'UTC' });

// Бонус выходного дня по кривой Эббингауза: суббота 16:00 по Минску (13:00 UTC)
cron.schedule('0 13 * * 6', async () => {
  try {
    const sentList = await sendWeekendEbbinghausBonus(null);
    if (sentList.length > 0 && ADMIN_CHAT_ID) {
      await bot.sendMessage(
        ADMIN_CHAT_ID,
        `🔄 *Выходной бонус по Эббингаузу (+15 XP):* отправлен ученикам, у которых уже сдано ДЗ:\n• ${sentList.join('\n• ')}`,
        { parse_mode: 'Markdown' }
      ).catch(() => {});
    }
  } catch (e) {
    console.error('Weekend Ebbinghaus bonus cron error:', e);
  }
}, { timezone: 'UTC' });

// ---- HTTP Server for Render Health Checks & Notifications ----
const http = require('http');
const PORT = process.env.PORT || 80;
http.createServer((req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'POST' && req.url === '/api/notify-pomodoro') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const { action, taskTitle } = payload;
        
        let message = '';
        if (action === 'start') {
          message = `🍅 **Помодоро запущен!**\nФокус: "${taskTitle || 'Без названия'}"\nУдачи! Не отвлекайся 🚀`;
        } else if (action === 'pause') {
          message = `⏸️ **Помодоро на паузе.**\nФокус: "${taskTitle || 'Без названия'}"`;
        } else if (action === 'complete') {
          message = `🎉 **Помодоро завершен!**\nФокус: "${taskTitle || 'Без названия'}"\nВремя отдохнуть! ☕`;
        } else if (action === 'stop') {
          message = `⏹️ **Помодоро остановлен.**\nФокус: "${taskTitle || 'Без названия'}"`;
        }

        if (message && CHAT_ID) {
          await bot.sendMessage(CHAT_ID, message, { parse_mode: 'Markdown' });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'CHAT_ID not set or action unknown' }));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Default Health-Check
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('🤖 Бот Игоря работает в штатном режиме!');
}).listen(PORT, () => {
  console.log(`📡 Health-check сервер запущен на порту ${PORT}`);
});

// ---- Graceful Shutdown ----
const gracefulShutdown = () => {
  console.log('🔄 Остановка бота...');
  bot.stopPolling();
  process.exit(0);
};

process.once('SIGINT', gracefulShutdown);
process.once('SIGTERM', gracefulShutdown);
