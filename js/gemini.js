// ============================================
// AI agent with function calling (Groq / Llama 3)
// ============================================

// Defaults, will be overridden by Config
const DEFAULT_API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b:free';


// Function declarations in OpenAI format
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_tasks',
      description: 'Получить список задач пользователя с фильтрами',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'Статус: Идея/Ждёт меня/В работе/Ждёт других/Делегирована/Готово/Отменена' },
          direction: { type: 'string', description: 'Направления (можно несколько через запятую): Митап AI-Connect/ТГ AI-Connect/Учись и применяй/ИИ Дайджест/Задача от руководителя/Банк промтов/Smart-запрос/ответ/Операционная задача/Английский/Личное' },
          priority: { type: 'string', description: 'Приоритет: Высокий/Средний/Низкий' },
          search: { type: 'string', description: 'Поиск по названию задачи' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_task',
      description: 'Создать новую задачу',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Название задачи' },
          direction: { type: 'string', description: 'Направления (можно несколько через запятую): Митап AI-Connect/ТГ AI-Connect/Учись и применяй/ИИ Дайджест/Задача от руководителя/Банк промтов/Smart-запрос/ответ/Операционная задача/Английский/Личное' },
          status: { type: 'string', description: 'Статус задачи (по умолч. "Ждёт меня")' },
          priority: { type: 'string', description: 'Приоритет: Высокий/Средний/Низкий' },
          deadline: { type: 'string', description: 'Дедлайн в формате YYYY-MM-DD' },
          next_step: { type: 'string', description: 'Следующее конкретное действие' }
        },
        required: ['title']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_tasks',
      description: 'Массовое создание нескольких задач (используй для генерации расписания, декомпозиции и т.д.)',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: 'Список задач',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'Название задачи' },
                direction: { type: 'string', description: 'Направления (можно несколько через запятую)' },
                status: { type: 'string', description: 'Статус задачи (по умолч. "Ждёт меня")' },
                priority: { type: 'string', description: 'Приоритет: Высокий/Средний/Низкий' },
                deadline: { type: 'string', description: 'Дедлайн в формате YYYY-MM-DD' },
                next_step: { type: 'string', description: 'Следующее конкретное действие' },
                area: { type: 'string', description: 'Сфера: Работа / Репетиторство / Личное' }
              },
              required: ['title']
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
      name: 'update_task',
      description: 'Обновить задачу по ID',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'ID задачи' },
          title: { type: 'string' },
          direction: { type: 'string', description: 'Направления (через запятую)' },
          status: { type: 'string' },
          priority: { type: 'string' },
          deadline: { type: 'string' },
          next_step: { type: 'string' }
        },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_projects',
      description: 'Получить список проектов',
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
          description: { type: 'string', description: 'Описание' },
          status: { type: 'string', description: 'Активный/Пауза/Завершён' },
          deadline: { type: 'string', description: 'Дедлайн YYYY-MM-DD' }
        },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_todays_schedule',
      description: 'Получить расписание на сегодня: события и задачи с дедлайном сегодня',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_event',
      description: 'Создать событие в календаре',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Название события' },
          start_at: { type: 'string', description: 'Начало ISO 8601' },
          end_at: { type: 'string', description: 'Конец ISO 8601' },
          type: { type: 'string', description: 'Встреча/Урок/Дедлайн/Личное' },
          notes: { type: 'string', description: 'Заметки к событию' }
        },
        required: ['title', 'start_at', 'end_at']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_to_knowledge_base',
      description: 'Сохранить заметку, промт или информацию в базу знаний',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Заголовок записи' },
          type: { type: 'string', description: 'Промт/Инструмент/Статья/Кейс/Урок/Заметка' },
          content: { type: 'string', description: 'Содержимое в Markdown' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Теги' }
        },
        required: ['title', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_knowledge_base',
      description: 'Поиск информации в Базе Знаний пользователя. Используй этот инструмент, когда нужно найти документы, инструкции, статьи или сохраненные знания пользователя по ключевым словам.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Поисковый запрос (ключевые слова)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_state_snapshot',
      description: 'Получить текущий контекст пользователя: активные задачи, состояние, открытые вопросы',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_reminder',
      description: 'Создать напоминание',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Текст напоминания' },
          remind_at: { type: 'string', description: 'Время напоминания ISO 8601' },
          task_id: { type: 'string', description: 'ID связанной задачи (опционально)' }
        },
        required: ['message', 'remind_at']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_habits',
      description: 'Получить список привычек пользователя и историю их выполнения за последние 7 дней',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'log_habit',
      description: 'Отметить выполнение (или пропуск) привычки на определенную дату YYYY-MM-DD',
      parameters: {
        type: 'object',
        properties: {
          habit_id: { type: 'string', description: 'ID привычки' },
          date: { type: 'string', description: 'Дата YYYY-MM-DD' },
          status: { type: 'string', description: 'done или missed (по умолчанию done)' }
        },
        required: ['habit_id', 'date']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_goals',
      description: 'Получить список стратегических целей (OKR / SMART) пользователя',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_goal',
      description: 'Создать новую стратегическуюческую цель',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Формулировка цели' },
          description: { type: 'string', description: 'Критерии успеха / Key Results' },
          target_date: { type: 'string', description: 'Срок достижения в формате YYYY-MM-DD' }
        },
        required: ['title']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_to_inbox',
      description: 'Записать быструю мысль или идею во входящие (Inbox buffer) для последующего разбора',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Текст мысли/идеи' }
        },
        required: ['content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_inbox',
      description: 'Получить список необработанных мыслей из входящих',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_uploaded_files',
      description: 'Получить список всех загруженных пользователем файлов (название, дата)',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_uploaded_file',
      description: 'Прочитать содержимое конкретного загруженного файла по его ID',
      parameters: {
        type: 'object',
        properties: {
          file_id: { type: 'string', description: 'ID файла' }
        },
        required: ['file_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_transaction',
      description: 'Добавить финансовую транзакцию (доход или расход)',
      parameters: {
        type: 'object',
        properties: {
          amount: { type: 'number', description: 'Сумма' },
          type: { type: 'string', description: 'income или expense' },
          category: { type: 'string', description: 'Категория (Зарплата, Продукты и т.д.)' },
          date: { type: 'string', description: 'Дата YYYY-MM-DD' },
          description: { type: 'string', description: 'Описание (опционально)' }
        },
        required: ['amount', 'type', 'category', 'date']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_context',
      description: 'Обновить или дополнить информацию в контексте пользователя (новые инструкции, привычки, ученики и т.д.)',
      parameters: {
        type: 'object',
        properties: {
          new_instruction: { type: 'string', description: 'Новая информация для сохранения' }
        },
        required: ['new_instruction']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_tutoring_overview',
      description: 'Получить полную сводку по всем ученикам английского языка: расписание, темы уроков, прогресс текущего ДЗ в Telegram-боте (%), стрики, ошибки, словарь и неоплаченные уроки (долги)',
      parameters: {
        type: 'object',
        properties: {
          student_name: { type: 'string', description: 'Имя или фамилия ученика (необязательно — если пусто, вернёт по всем ученикам)' }
        }
      }
    }
  }
];

// Execute a function call
async function executeFunctionCall(name, args) {
  try {
    switch (name) {
      case 'get_tasks': {
        const tasks = await DB.getTasks(args);
        return { success: true, tasks, count: tasks.length };
      }
      case 'create_task': {
        const task = await DB.createTask({
          title: args.title,
          direction: args.direction || 'Личное',
          status: args.status || 'Ждёт меня',
          priority: args.priority || 'Средний',
          deadline: args.deadline || null,
          next_step: args.next_step || ''
        });
        window.App && App.refreshTasksBadge();
        return { success: true, task, message: `Задача "${task.title}" создана` };
      }
      case 'create_tasks': {
        if (!args.tasks || !Array.isArray(args.tasks)) {
          return { success: false, error: 'Параметр tasks должен быть массивом' };
        }
        const created = [];
        for (const t of args.tasks) {
          // Sanitize deadline
          let d = t.deadline || null;
          if (d && !d.match(/^\d{4}-\d{2}-\d{2}$/)) {
            try { d = new Date(d).toISOString().split('T')[0]; } catch(e) { d = null; }
          }
          const task = await DB.createTask({
            title: t.title,
            direction: t.direction || 'Личное',
            status: t.status || 'Ждёт меня',
            priority: t.priority || 'Средний',
            deadline: d,
            next_step: t.next_step || '',
            area: t.area || null
          });
          created.push(task);
        }
        window.App && App.refreshTasksBadge();
        return { success: true, count: created.length, message: `Успешно создано задач: ${created.length}` };
      }
      case 'update_task': {
        const { id, ...updates } = args;
        const task = await DB.updateTask(id, updates);
        return { success: true, task, message: `Задача обновлена` };
      }
      case 'get_projects': {
        const projects = await DB.getProjects();
        return { success: true, projects, count: projects.length };
      }
      case 'create_project': {
        const project = await DB.createProject({
          name: args.name,
          description: args.description || '',
          status: args.status || 'Активный',
          deadline: args.deadline || null
        });
        return { success: true, project, message: `Проект "${project.name}" создан` };
      }
      case 'get_todays_schedule': {
        const events = await DB.getTodayEvents();
        const { today, overdue, upcoming, in_progress } = await DB.getTasksForContext();
        const now = new Date();
        return {
          success: true,
          date: now.toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'long', day: 'numeric', month: 'long' }),
          time: now.toLocaleTimeString('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' }),
          events,
          tasks_due_today: today,
          overdue_tasks: overdue,
          upcoming_tasks_this_week: upcoming,
          in_progress_tasks: in_progress
        };
      }
      case 'create_event': {
        const event = await DB.createEvent(args);
        return { success: true, event, message: `Событие "${event.title}" добавлено` };
      }
      case 'save_to_knowledge_base': {
        const item = await DB.createKnowledge({
          title: args.title,
          type: args.type || 'Заметка',
          content: args.content,
          tags: args.tags || []
        });
        return { success: true, item, message: `Сохранено в базу знаний: "${item.title}"` };
      }
      case 'get_state_snapshot': {
        const snapshot = await DB.getLatestSnapshot();
        const { active, overdue } = await DB.getTasksForContext();
        return {
          success: true,
          snapshot: snapshot?.snapshot || null,
          active_tasks_count: active.length,
          overdue_count: overdue.length,
          overdue_tasks: overdue.slice(0, 5)
        };
      }
      case 'create_reminder': {
        const reminder = await DB.createReminder(args);
        return { success: true, reminder, message: `Напоминание установлено` };
      }
      case 'get_habits': {
        const habits = await DB.getHabits();
        const today = new Date();
        const start = new Date();
        start.setDate(today.getDate() - 7);
        const logs = await DB.getHabitLogs(start.toISOString().split('T')[0], today.toISOString().split('T')[0]);
        return { success: true, habits, logs };
      }
      case 'log_habit': {
        const log = await DB.logHabit(args.habit_id, args.date, args.status || 'done');
        return { success: true, log, message: 'Выполнение привычки отмечено' };
      }
      case 'get_goals': {
        const goals = await DB.getGoals();
        return { success: true, goals, count: goals.length };
      }
      case 'create_goal': {
        const goal = await DB.createGoal(args);
        return { success: true, goal, message: `Цель "${goal.title}" добавлена` };
      }
      case 'add_to_inbox': {
        const item = await DB.addToInbox(args.content);
        return { success: true, item, message: 'Мысль записана во входящие' };
      }
      case 'get_inbox': {
        const inbox = await DB.getInbox(true);
        return { success: true, inbox, count: inbox.length };
      }
      case 'get_uploaded_files': {
        const files = await DB.getUploadedFiles();
        return { success: true, files, count: files.length };
      }
      case 'read_uploaded_file': {
        const files = await DB.getUploadedFiles();
        const file = files.find(f => f.id === args.file_id || f.filename === args.file_id);
        if (file) {
          return { success: true, filename: file.filename, content: file.text_content };
        }
        return { success: false, error: 'Файл не найден' };
      }
      case 'search_knowledge_base': {
        const results = await DB.getKnowledge({ search: args.query });
        const limited = results.slice(0, 5).map(item => ({
          id: item.id,
          title: item.title,
          type: item.type,
          tags: item.tags,
          content: item.content
        }));
        return { success: true, count: limited.length, items: limited };
      }
      case 'add_transaction': {
        const tx = await DB.createTransaction(args);
        return { success: true, tx, message: 'Транзакция добавлена' };
      }
      case 'update_context': {
        const settings = await DB.getSettings() || {};
        const context = settings.context || {};
        if (!context.custom_instructions) context.custom_instructions = [];
        context.custom_instructions.push(args.new_instruction);
        await DB.saveSettings({ context });
        return { success: true, message: 'Новая инструкция сохранена в контексте пользователя' };
      }
      case 'get_tutoring_overview': {
        const [students, lessons] = await Promise.all([DB.getStudents(), DB.getLessons()]);
        const q = String(args?.student_name || '').trim().toLowerCase();
        const stem = q.length > 4 ? q.slice(0, -2) : q;
        const filteredSt = stem
          ? (students || []).filter(s => s.name.toLowerCase().includes(stem))
          : (students || []);
        const targetList = filteredSt.length > 0 ? filteredSt : (students || []);
        const overview = targetList.map(st => {
          const stLessons = (lessons || []).filter(l => l.student_id === st.id).sort((a, b) => new Date(b.date) - new Date(a.date));
          const conducted = stLessons.filter(l => l.status === 'Проведен');
          const unpaid = conducted.filter(l => !l.paid);
          const unpaidByn = unpaid.reduce((sum, l) => {
            const m = (l.homework || '').match(/\[ЦЕНА_УРОКА:(\d+(?:\.\d+)?)\]/);
            return sum + (m ? Number(m[1]) : (Number(st.price) || 0));
          }, 0);
          const lastLs = conducted[0] || stLessons[0] || null;
          const hwRaw = lastLs?.homework || '';
          const pct = hwRaw.includes('[ДЗ_ПРОВЕРЕНО]') ? 100 : (Number(hwRaw.match(/\[ПРОГРЕСС_ДЗ:(\d+)%\]/)?.[1]) || (hwRaw.includes('[ФОТО_ДЗ_СДАНО]') ? 100 : 0));
          const doss = (window.TutoringPage && typeof TutoringPage.parseStudentDossier === 'function')
            ? TutoringPage.parseStudentDossier(st)
            : { schedule: st.schedule || '', errors: '', streak: 0, shields: 1 };
          return {
            name: st.name,
            grade: st.grade,
            price_byn: st.price,
            schedule: doss.schedule,
            streak: doss.streak,
            shields: doss.shields,
            active_errors: (doss.errors || '').slice(-400),
            unpaid_lessons_count: unpaid.length,
            unpaid_total_byn: unpaidByn,
            latest_lesson_date: lastLs ? new Date(lastLs.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' }) : null,
            latest_lesson_topic: lastLs?.topic || null,
            current_hw_progress_pct: pct,
            recent_topics: conducted.slice(0, 10).map(l => `${new Date(l.date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' })}: ${l.topic}`)
          };
        });
        return { success: true, students: overview };
      }
      default:
        return { success: false, error: `Неизвестная функция: ${name}` };
    }
  } catch (e) {
    console.error(`Function ${name} error:`, e);
    return { success: false, error: e.message };
  }
}

const Gemini = {
  async buildSystemContext() {
    const settings = await DB.getSettings() || {};
    // Промт из настроек пользователя — высший приоритет; window.SYSTEM_PROMPT (вшитый) — фолбэк
    let systemPrompt = settings.system_prompt || window.SYSTEM_PROMPT || '';
    let userContext = window.USER_CONTEXT || '';

    try {
      // Относительные пути: работают и при деплое в подкаталог
      if (!settings.system_prompt) {
        const promptRes = await fetch('./SYSTEM_PROMPT.md');
        if (promptRes.ok) systemPrompt = await promptRes.text();
      }
      const ctxRes = await fetch('./CONTEXT.md');
      if (ctxRes.ok) userContext = await ctxRes.text();
    } catch(e) {
      console.warn('Работаем без локального сервера, используем вшитые промты (file:// fallback)');
    }

    const rhythm = settings.rhythm || DEFAULT_SETTINGS.rhythm;
    const now = new Date();
    const timeStr = now.toLocaleString('ru-RU', {
      timeZone: 'Europe/Minsk',
      weekday: 'long', year: 'numeric', month: 'long',
      day: 'numeric', hour: '2-digit', minute: '2-digit'
    });

    const yyyymmdd = now.toLocaleDateString('en-CA', { timeZone: 'Europe/Minsk' });

    let extraContext = '';
    if (settings.context?.custom_instructions?.length) {
      const validInstructions = settings.context.custom_instructions.filter(i => !i.includes('ALTER TABLE tasks'));
      if (validInstructions.length) {
        extraContext = `\n\nДОПОЛНИТЕЛЬНЫЕ ИНСТРУКЦИИ:\n` + validInstructions.map((ins, i) => `${i+1}. ${ins}`).join('\n');
      }
    }

    return `${systemPrompt}\n\n${userContext}\n\nТЕКУЩЕЕ ВРЕМЯ: ${timeStr} (формат YYYY-MM-DD: ${yyyymmdd})\n\nРИТМ ДНЯ:\n- Подъём: ${rhythm.wake}\n- Deep Work: ${rhythm.deep_work_start}–${rhythm.deep_work_end}\n- Обед: ${rhythm.lunch_start}–${rhythm.lunch_end}\n- Стоп работы: ${rhythm.work_stop}\n- Сон: ${rhythm.sleep}${extraContext}`;
  },

  async chat(userMessage, historyMessages = []) {
    const apiKey = Config.geminiKey;
    if (!apiKey) throw new Error('API ключ не настроен');

    const systemContext = await this.buildSystemContext();

    const messages = [];
    
    const recentHistory = historyMessages.slice(-10);
    for (const msg of recentHistory) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        messages.push({
          role: msg.role,
          content: msg.content
        });
      }
    }

    messages.push({
      role: 'user',
      content: userMessage
    });

    let response = await this._callAPI(apiKey, systemContext, messages);
    let maxIter = 5;

    while (maxIter-- > 0) {
      const choice = response.choices?.[0];
      if (!choice) break;

      const message = choice.message;
      
      // Normalize legacy function_call from some OpenRouter models
      if (message.function_call && (!message.tool_calls || message.tool_calls.length === 0)) {
        message.tool_calls = [{
          id: 'call_' + Math.random().toString(36).substr(2, 9),
          type: 'function',
          function: message.function_call
        }];
      }

      if ((!message.tool_calls || message.tool_calls.length === 0) && message.content && message.content.includes('<function=')) {
        const fnMatch = message.content.match(/<function=([a-zA-Z0-9_]+)>([\s\S]*?)<\/function>/);
        if (fnMatch) {
          const fnName = fnMatch[1].trim();
          const fnBody = fnMatch[2];
          const parsedArgs = {};
          const paramRegex = /<parameter=([a-zA-Z0-9_]+)>([\s\S]*?)<\/parameter>/g;
          let pm;
          while ((pm = paramRegex.exec(fnBody)) !== null) {
            const pName = pm[1].trim();
            const pValRaw = pm[2].trim();
            try { parsedArgs[pName] = JSON.parse(pValRaw); } catch (e) { parsedArgs[pName] = pValRaw; }
          }
          message.tool_calls = [{
            id: 'xml_call_' + Date.now(),
            type: 'function',
            function: { name: fnName, arguments: JSON.stringify(parsedArgs) }
          }];
        }
      }
      if (!message.tool_calls || message.tool_calls.length === 0) {
        if (!message.content && messages.some(m => m.role === 'tool')) {
          const lastTool = messages[messages.length - 1];
          try {
            const res = JSON.parse(lastTool.content);
            return res.message || res.error || 'Готово!';
          } catch(e) { return 'Готово!'; }
        }
        return message.content || 'Не удалось получить ответ';
      }

      messages.push(message);

      for (const toolCall of message.tool_calls) {
        const name = toolCall.function.name;
        let args = {};
        try {
          args = JSON.parse(toolCall.function.arguments);
        } catch(e) {}
        
        console.log(`🔧 Calling function: ${name}`, args);
        const result = await executeFunctionCall(name, args);
        
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          name: name,
          content: JSON.stringify(result)
        });
      }

      response = await this._callAPI(apiKey, systemContext, messages);
    }

    return response.choices?.[0]?.message?.content || 'Не удалось получить ответ';
  },

  _activeKeyIndex: 0,
  _providerKeysCache: null,
  _providerKeysLoadedAt: 0,
  async _getProviderKeys() {
    if (this._providerKeysCache && (Date.now() - this._providerKeysLoadedAt < 5 * 60 * 1000)) {
      return this._providerKeysCache;
    }
    try {
      const settings = await DB.getSettings();
      const k = settings?.context?.ai_provider_keys || {};
      this._providerKeysCache = {
        openrouterKey: k.openrouter_key || Config.geminiKey || '',
        groqKey: k.groq_key || settings?.groq_key || ''
      };
      this._providerKeysLoadedAt = Date.now();
    } catch (_) {
      this._providerKeysCache = { openrouterKey: Config.geminiKey || '', groqKey: '' };
    }
    return this._providerKeysCache;
  },
  async _callGroqFallback(systemInstruction, messages, isVision = false) {
    const { groqKey } = await this._getProviderKeys();
    if (!groqKey || !groqKey.startsWith('gsk_')) return null;
    const compactSys = String(systemInstruction || '').slice(0, isVision ? 3200 : 5500);
    const compactMsgs = (messages || []).slice(isVision ? -2 : -4).map((m, idx, arr) => {
      if (Array.isArray(m.content)) {
        const txt = m.content.filter(p => p.type === 'text').map(p => p.text).join('\n').slice(0, 4500);
        if (isVision && idx === arr.length - 1) {
          const img = m.content.find(p => p.type === 'image_url' && p.image_url?.url);
          if (img) return { role: m.role, content: [{ type: 'text', text: txt || 'Проанализируй изображение' }, img] };
        }
        return { role: m.role, content: txt || 'Продолжи' };
      }
      return { role: m.role, content: String(m.content || '').slice(0, 4500) };
    });
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${groqKey}` },
      body: JSON.stringify({
        model: 'qwen/qwen3.8-27b',
        messages: [
          { role: 'system', content: `${compactSys}\nОТВЕЧАЙ ЧИСТЫМ ТЕКСТОМ НА РУССКОМ БЕЗ ТЕГОВ <think>.` },
          ...compactMsgs
        ],
        temperature: 0.2,
        max_tokens: 1800
      }),
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.choices?.[0]?.message?.content) {
      data.choices[0].message.content = data.choices[0].message.content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    }
    return data;
  },
  _getAllKeys() {
    const primary = Config.geminiKey;
    const backups = Array.isArray(window.ENV_CONFIG?.backupKeys) ? window.ENV_CONFIG.backupKeys : [];
    return [primary, ...backups].filter(Boolean);
  },
  _getCurrentKey() {
    const keys = this._getAllKeys();
    if (keys.length === 0) return Config.geminiKey || '';
    return keys[this._activeKeyIndex % keys.length];
  },
  _rotateKey() {
    const keys = this._getAllKeys();
    if (keys.length > 1) {
      this._activeKeyIndex = (this._activeKeyIndex + 1) % keys.length;
      console.warn(`[AI Key Rotation] Switched to key #${this._activeKeyIndex + 1} (${keys[this._activeKeyIndex].slice(0, 12)}...)`);
      return keys[this._activeKeyIndex];
    }
    return null;
  },

  async _callAPI(arg1, arg2, arg3, arg4 = 0, arg5 = null, arg6 = false, _retryDepth = 0) {
    const isExtendedSig = Array.isArray(arg5);
    const passedKey = (isExtendedSig ? arg2 : arg1);
    const apiKey = passedKey || this._getCurrentKey() || Config.geminiKey;
    const systemInstruction = isExtendedSig ? arg4 : arg2;
    const messages = isExtendedSig ? arg5 : (Array.isArray(arg3) ? arg3 : []);
    const retryCount = _retryDepth || (isExtendedSig ? 0 : (typeof arg4 === 'number' ? arg4 : 0));
    const disableTools = isExtendedSig ? !!arg6 : (typeof arg6 === 'boolean' ? arg6 : false);
    const apiUrl = Config.aiApiUrl || DEFAULT_API_URL;
    const configuredModel = Config.aiModel || DEFAULT_MODEL;
    const deadModels = ['baidu/ernie-5.5-flash-preview:free', 'cohere/north-mini-code:free', 'dots-studio/dots-3-note-preview:free', 'recursive/flint-v1.0:free', 'google/gemma-3-27b-it:free', 'qwen/qwen3-235b-a22b:free', 'gpt-4o'];
    const primaryModel = deadModels.includes(configuredModel) ? 'nvidia/nemotron-3-ultra-550b-a55b:free' : configuredModel;
    const FALLBACK_MODELS = Array.from(new Set([
      'nvidia/nemotron-3.5-super-vl:free',
      primaryModel,
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'openrouter/free'
    ]));
    const model = FALLBACK_MODELS[Math.min(retryCount, FALLBACK_MODELS.length - 1)];

    // Ensure messages don't pass raw giant base64 data URLs into text models
    const sanitizedMessages = messages.map(m => {
      if (Array.isArray(m.content)) {
        const textParts = m.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
        return { role: m.role, content: textParts || 'Продолжи' };
      }
      return m;
    });

    let res;
    try {
      res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: model,
          messages: [
            { role: 'system', content: systemInstruction },
            ...sanitizedMessages
          ],
          tools: disableTools ? undefined : TOOLS,
          temperature: 0.7,
          max_tokens: 4096,
          ...(apiUrl.includes('openrouter') ? { reasoning: { effort: 'low' } } : {})
        }),
        signal: AbortSignal.timeout(25000)
      });
    } catch (netErr) {
      const groqData = await this._callGroqFallback(systemInstruction, sanitizedMessages, false).catch(() => null);
      if (groqData) return groqData;
      if (retryCount < FALLBACK_MODELS.length - 1) {
        console.warn(`AI network/timeout error on ${model}, switching to fallback #${retryCount + 1}...`);
        return this._callAPI(apiUrl, apiKey, model, systemInstruction, messages, disableTools, retryCount + 1);
      }
      throw netErr;
    }

    if (!res.ok) {
      let err;
      try { err = await res.json(); } catch(e) { err = await res.text(); }
      
      let errMsg = `API error ${res.status}`;
      if (Array.isArray(err) && err[0]?.error?.message) {
        errMsg = err[0].error.message;
      } else if (err?.error?.message) {
        errMsg = err.error.message;
      } else if (typeof err === 'string') {
        errMsg = err;
      } else {
        errMsg = `API error ${res.status}: ` + JSON.stringify(err);
      }
      
      // Check if key is rate limited and we can rotate to a backup key
      if ((res.status === 429 || errMsg.includes('free-models-per-day') || errMsg.includes('Rate limit')) && retryCount < FALLBACK_MODELS.length) {
        const newKey = this._rotateKey();
        if (newKey && newKey !== apiKey) {
          console.warn('Rotated to backup key on 429 rate limit. Retrying immediately...');
          return this._callAPI(apiUrl, newKey, model, systemInstruction, messages, disableTools, retryCount + 1);
        }
      }

      // Fallback chain across models on 404/429/422/5xx
      if ((res.status === 429 || res.status === 404 || res.status === 422 || res.status >= 500 || res.status === 400) && retryCount < FALLBACK_MODELS.length - 1) {
        console.warn(`AI API status ${res.status} on ${model}. Switching to fallback model #${retryCount + 1}...`);
        await new Promise(r => setTimeout(r, 600));
        return this._callAPI(apiUrl, apiKey, model, systemInstruction, messages, disableTools, retryCount + 1);
      }

      const groqData = await this._callGroqFallback(systemInstruction, sanitizedMessages, false).catch(() => null);
      if (groqData) return groqData;
      
      throw new Error(errMsg);
    }

    const jsonData = await res.json();
    const msgObj = jsonData?.choices?.[0]?.message;
    const hasContent = msgObj?.content && String(msgObj.content).trim().length > 0;
    const hasToolCalls = Array.isArray(msgObj?.tool_calls) && msgObj.tool_calls.length > 0;

    // Если модель вернула 200 OK, но пустой content (как бывает у reasoning-моделей на OpenRouter) — сразу переключаемся на следующую модель!
    if (!hasContent && !hasToolCalls && retryCount < FALLBACK_MODELS.length - 1) {
      console.warn(`AI model ${model} returned empty content (null). Switching to fallback model #${retryCount + 1}...`);
      return this._callAPI(apiUrl, apiKey, model, systemInstruction, messages, disableTools, retryCount + 1);
    }

    return jsonData;
  },

  async parseInboxItem(text) {
    const apiKey = Config.geminiKey;
    const apiUrl = Config.aiApiUrl;
    const model = Config.aiModel;
    if (!apiKey) throw new Error('API ключ не настроен (нужен для ИИ)');

    const prompt = `Ты — умный парсер входящих мыслей по системе GTD. 
Твоя задача — проанализировать текст и вернуть массив объектов в формате JSON.
Текст: "${text}"

Возможные типы объектов:
- "task": { "type": "task", "title": "Название", "deadline": "YYYY-MM-DD", "priority": "Средний" (Низкий/Средний/Высокий) }
- "event": { "type": "event", "title": "Название", "start_at": "ISO 8601", "end_at": "ISO 8601", "notes": "" }
- "note": { "type": "note", "title": "Заголовок", "content": "Текст заметки", "tags": [] }
- "project": { "type": "project", "name": "Название проекта", "deadline": "YYYY-MM-DD" или null }
- "finance": { "type": "finance", "tx_type": "expense" или "income", "amount": 45, "category": "Продукты/Кафе/Транспорт/Репетиторство", "comment": "Описание" }

Сегодняшняя дата (локальная): ${new Date().toLocaleString('ru-RU')}
Текущая дата ISO: ${new Date().toISOString()}
ВАЖНО: Если для ЗАДАЧИ в тексте не указан срок, обязательно ставь deadline как сегодняшнюю дату (в формате YYYY-MM-DD). Не используй null для дедлайнов задач.

Верни ТОЛЬКО валидный JSON массив без Markdown разметки. Если мысль одна, верни массив из одного объекта. Пример:
[
  { "type": "task", "title": "Купить молоко", "deadline": "${new Date().toISOString().split('T')[0]}", "priority": "Низкий" }
]`;

    const data = await this._callAPI(
      apiUrl,
      apiKey,
      model,
      'Ты возвращаешь только валидный JSON. Никакого Markdown.',
      [{ role: 'user', content: prompt }],
      true
    );
    let jsonStr = data.choices?.[0]?.message?.content?.trim() || '[]';
    
    if (jsonStr.startsWith('```')) {
      jsonStr = jsonStr.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    }
    const firstBracket = jsonStr.indexOf('[');
    const lastBracket = jsonStr.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket !== -1) {
      jsonStr = jsonStr.slice(firstBracket, lastBracket + 1);
    }
    
    return JSON.parse(jsonStr);
  },

  async assistWithNote(content, userPrompt, type) {
    const apiKey = Config.geminiKey;
    const apiUrl = Config.aiApiUrl;
    const model = Config.aiModel;
    if (!apiKey) throw new Error('API ключ не настроен (нужен для ИИ)');

    let systemPrompt = '';
    
    if (type === 'rewrite') {
      systemPrompt = `Ты — эксперт-редактор. Твоя задача — взять черновик пользователя и переписать его в красивый, связный и структурированный текст. 
Сохрани смысл, но сделай текст профессиональным и легким для чтения. Форматируй текст абзацами и списками, если нужно.
Верни ТОЛЬКО улучшенный текст, без вводных фраз вроде "Вот улучшенный вариант:".`;
    } else {
      systemPrompt = `Ты — личный наставник и ИИ-ассистент. Пользователь показывает тебе свои заметки/идеи и задает вопрос или просит совета. 
Твоя задача — проанализировать текст заметки и дать полезный, конструктивный и практичный ответ или совет на основе запроса пользователя.
Отвечай лаконично, структурированно, без лишней воды.`;
    }

    const messages = [];
    if (type === 'rewrite') {
      messages.push({ role: 'user', content: `Текст для улучшения:\n\n${content}` });
    } else {
      messages.push({ role: 'user', content: `Вот моя текущая заметка/идея:\n\n${content}\n\n--- КОНЕЦ ЗАМЕТКИ ---\n\nМой запрос/вопрос: ${userPrompt}` });
    }

    const data = await this._callAPI(apiUrl, apiKey, model, systemPrompt, messages, true);
    return data.choices?.[0]?.message?.content?.trim() || '';
  },

  async autoFillKnowledge(content) {
    const apiKey = Config.geminiKey;
    const apiUrl = Config.aiApiUrl;
    const model = Config.aiModel;
    if (!apiKey) throw new Error('API ключ не настроен (нужен для ИИ)');

    const systemPrompt = `Ты — умный ассистент, который помогает структурировать базу знаний пользователя. 
Пользователь передаст тебе текст документа. Твоя задача — сгенерировать подходящий Заголовок, определить Тип и придумать 3-5 Тегов.
Доступные типы (выбери один строго из списка): Промт, Инструмент, Статья, Кейс, Урок, Заметка.
Верни ТОЛЬКО валидный JSON без маркдаун-блоков. Формат: { "title": "...", "type": "...", "tags": ["tag1", "tag2"] }`;

    const data = await this._callAPI(
      apiUrl,
      apiKey,
      model,
      systemPrompt,
      [{ role: 'user', content: content.substring(0, 4000) }],
      true
    );
    let jsonStr = data.choices?.[0]?.message?.content?.trim() || '{}';
    if (jsonStr.startsWith('```')) {
      jsonStr = jsonStr.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    }
    const fb = jsonStr.indexOf('{');
    const lb = jsonStr.lastIndexOf('}');
    if (fb !== -1 && lb !== -1) jsonStr = jsonStr.slice(fb, lb + 1);
    
    return JSON.parse(jsonStr);
  },

  async generateTutoringAI(mode, studentCtx, currentLesson = {}, prevLesson = null, allLessons = []) {
    const settings = await DB.getSettings();
    const apiKey = Config.geminiKey || settings?.api_key;
    const apiUrl = Config.aiApiUrl || settings?.api_url || DEFAULT_API_URL;
    const model = Config.aiModel || settings?.model || DEFAULT_MODEL;
    if (!apiKey) throw new Error('API ключ не настроен.');

    const cleanPrevHw = prevLesson?.homework
      ? String(prevLesson.homework).replace(/\[(ДЕБРИФИНГ|КАРТОЧКИ_?ДЗ|СЦЕНАРИЙ_?УРОКА|ПРЕЗЕНТАЦИЯ_?ТЕКСТ|ПРЕЗЕНТАЦИЯ_?ФАЙЛ|ПРЕЗЕНТАЦИЯ|КАСТОМНЫЙ_?ОТЧЕТ|ОТЧЕТ_?РОДИТЕЛЮ|МАТЕРИАЛЫ)\]:?[\s\S]*?\[\/\s*\1\s*\]/gi, '').replace(/\[[^\]]+\]/g, '').trim().slice(0, 400)
      : '';

    const dossierText = [
      `Ученик: ${studentCtx.name || 'Ученик'}`,
      `Уровень/Класс: ${studentCtx.grade || 'Не указан'}`,
      studentCtx.unit ? `Учебник / Программа: ${studentCtx.unit}` : '',
      studentCtx.interests ? `Интересы, персонажи и хобби ученика: ${studentCtx.interests}` : '',
      studentCtx.errors ? `Типичные ошибки / слабые места и выводы по прошлым урокам: ${studentCtx.errors}` : '',
      studentCtx.vocab ? `Активный словарь (Vocabulary Bank): ${studentCtx.vocab}` : '',
      studentCtx.notes ? `Заметки учителя: ${studentCtx.notes}` : '',
      prevLesson ? `Предыдущий проведённый урок (${new Date(prevLesson.date).toLocaleDateString('ru-RU')}): Тема "${prevLesson.topic || 'не указана'}", Заданное ДЗ: "${cleanPrevHw || 'не было'}"` : '',
      studentCtx.historySummary ? `История прошлых уроков ученика (хронология тем и прогресса):\n${studentCtx.historySummary}` : ''
    ].filter(Boolean).join('\n');

    let prompt = '';
    if (mode === 'warmup') {
      prompt = `Создай 5-минутную разминку (Warm-up) для начала урока английского (в стиле платформы Twee).\nТекущая тема: "${currentLesson.topic || 'Повторение и разговорная практика'}".\nВключи:\n1. 3 живых вопроса для обсуждения (Speaking), вплетая интересы ученика и лексику/грамматику прошлого урока.\n2. Короткую мини-игру на 2 минуты (например: Find the mistake / Two truths and a lie / Word association) по слабым местам ученика.\nПиши компактно, сразу к делу.`;
    } else if (mode === 'blitz_check') {
      prompt = `Создай 2-минутную блиц-проверку (Blitz Homework Check), чтобы быстро проверить, как ученик усвоил тему прошлого урока и сам ли он делал ДЗ.\nДай 3 устных контрольных вопроса или коротких предложения на перевод "сходу" (с правильными ответами в скобках для преподавателя), бьющих точно по прошлому ДЗ и типичным ошибкам ученика.`;
    } else if (mode === 'homework') {
      const hasScenario = currentLesson.scenario && currentLesson.scenario.trim().length > 20;
      const hasDebrief = currentLesson.debrief && currentLesson.debrief.trim().length > 5;
      const hasCards = currentLesson.cards && currentLesson.cards.length > 0;
      const hasMaterials = currentLesson.materials && currentLesson.materials.trim().length > 3;

      let presSummary = (currentLesson.presentationText || '').trim();
      if (!presSummary && currentLesson.presentation) {
        const rawP = String(currentLesson.presentation).trim();
        if (rawP.startsWith('http') || (!rawP.startsWith('data:') && rawP.length < 3000)) {
          presSummary = rawP;
        } else if (rawP.startsWith('data:application/pdf;base64,')) {
          try {
            const b64 = rawP.split(',')[1] || '';
            const bin = atob(b64.slice(0, 120000));
            const matches = bin.match(/\(([A-Za-z0-9\s.,?!'"\-:;]{4,})\)/g) || [];
            const extracted = matches.map(m => m.slice(1, -1)).join(' ').replace(/\s+/g, ' ').slice(0, 2000);
            if (extracted.length > 20) presSummary = extracted;
          } catch (e) {}
        }
      }

      let materialsBlock = '';
      if (hasScenario) materialsBlock += `\n📋 СЦЕНАРИЙ И КОНСПЕКТ УРОКА (ИЗ PERPLEXITY):\n"""\n${currentLesson.scenario}\n"""\n`;
      if (presSummary) materialsBlock += `\n📑 МАТЕРИАЛЫ И СЛАЙДЫ ПРЕЗЕНТАЦИИ УРОКА:\n"""\n${presSummary}\n"""\n`;
      if (hasMaterials) materialsBlock += `\nДОПОЛНИТЕЛЬНЫЕ МАТЕРИАЛЫ / ССЫЛКИ УРОКА:\n"""\n${currentLesson.materials}\n"""\n`;
      if (hasDebrief) materialsBlock += `\nИТОГИ УРОКА И ЗАМЕЧАНИЯ ПРЕПОДАВАТЕЛЯ (ДЕБРИФИНГ):\n"""\n${currentLesson.debrief}\n"""\n`;
      if (hasCards) materialsBlock += `\nПРИКРЕПЛЁННЫЕ PNG-КАРТОЧКИ / СКРИНШОТЫ УПРАЖНЕНИЙ: Преподаватель прикрепил ${currentLesson.cards.length} карточек (переданы во вложении). Обязательно считай слова и упражнения с этих карточек и построй ДЗ вокруг них!\n`;
      if (studentCtx.errors || studentCtx.notes) {
        materialsBlock += `\n⚠️ НАКОПЛЕННЫЕ ОШИБКИ УЧЕНИКА (ИЗ ПРОШЛЫХ УРОКОВ И ОТВЕТОВ В ТГ-БОТЕ):\n"""\n${[studentCtx.errors, studentCtx.notes].filter(Boolean).join('\n')}\n"""\n`;
      }
      if (studentCtx.ebbinghausTopic) {
        materialsBlock += `\n🔄 ИНТЕРВАЛЬНОЕ ПОВТОРЕНИЕ ПО КРИВОЙ ЭББИНГАУЗА (тема ~2 недели назад${studentCtx.ebbinghausDate ? ', ' + studentCtx.ebbinghausDate : ''}): "${studentCtx.ebbinghausTopic}"\n`;
      }
      if (studentCtx.historySummary) {
        materialsBlock += `\n⏪ ХРОНОЛОГИЯ ПРОШЛЫХ УРОКОВ УЧЕНИКА (ЧТО УЖЕ ПРОХОДИЛИ):\n"""\n${studentCtx.historySummary}\n"""\n`;
      }

      prompt = `Ты — первоклассный, заботливый методист и преподаватель английского языка.
Ученик: ${studentCtx.name || 'Ученик'} (${studentCtx.grade || 'уровень по программе'}).
Тема текущего урока: "${currentLesson.topic || 'Английский язык'}".
${materialsBlock || 'Тема урока: "' + (currentLesson.topic || 'Общий английский') + '".'}

ТВОЯ ЗАДАЧА:
Сформировать идеальное, понятное и живое домашнее задание НАПРЯМУЮ ДЛЯ УЧЕНИКА, объединяющее 4 источника:
1. ПРЕЗЕНТАЦИЯ УРОКА И СЦЕНАРИЙ ИЗ PERPLEXITY — ГЛАВНАЯ ОСНОВА (70% задания):
   - Опирайся НАПРЯМУЮ на слайды прикреплённой презентации и сценарий из Perplexity!
   - Используй конкретные правила, маркеры, слова и сюжеты/персонажей из презентации и сценария этого урока (например, если в уроке были Арина и Матвей, Skyrim / Spore, Present Perfect и маркеры already/just/yet, ever/never, for/since, been/gone — строй предложения именно на них!).
2. ПОВТОРЕНИЕ ПО КРИВОЙ ЭББИНГАУЗА И РАБОТА НАД ОШИБКАМИ (20–30% задания):
   - Обязательно включи отдельный шаг «🎯 Шаг 3. Реванш по прошлым ловушкам (кривая Эббингауза + работа над ошибками)» на 1–2 коротких предложения: 1 предложение на повторение темы ~2-недельной давности по Эббингаузу (если она передана) и/или 1 предложение на частую ошибку ученика из ТГ-бота.
   - ВАЖНО: повторение по Эббингаузу идёт ТОЛЬКО в Шаге 3 и НЕ должно подменять основную тему урока (Шаг 1 и Шаг 2 — строго по презентации и сценарию этого урока)!
3. ОБЯЗАТЕЛЬНОЕ ТРЕБОВАНИЕ (НЕ ПЕРЕГРУЖАТЬ РЕБЁНКА!):
   - Главная цель — приучить ребёнка СТАБИЛЬНО и регулярно выполнять домашку без стресса!
   - Всё ДЗ должно занимать СТРОГО 10–15 МИНУТ (максимум 15–20 минут)! Никаких огромных простыней текста!
   - Письменная часть в тетради должна состоять ровно из 4–5 КОРОТКИХ, посильных предложений (3–4 предложения по сегодняшней теме + 1–2 предложения-реванша по прошлым ошибкам).
4. Пиши простым, понятным детским языком (на «ты»). Обращайся по имени к ученику (${studentCtx.name || 'Ученик'})!

СТРУКТУРА ДОМАШНЕГО ЗАДАНИЯ (КОМПАКТНО НА 15 МИНУТ):
📖 Главное правило урока (понятная шпаргалка, 4–6 строк):
- Объясни простым детским языком главное грамматическое правило этого урока (формула, когда используется, 2 коротких примера прямо по теме презентации и на что обратить внимание, чтобы не попасться в ловушку).
Шаг 1. 🔤 5 ключевых слов урока (2–3 минуты):
- Перечисли 5 главных слов/маркеров прямо из презентации и сценария этого урока с переводом (прочитать вслух и потренировать по кнопке «🔤 Слова урока» в боте).
Шаг 2. ✍️ Небольшая миссия в тетрадке по новой теме (3–4 коротких предложения, 8–10 минут):
- Дай 3–4 коротких, понятных предложения строго по правилам, лексике и сюжетам СЕГОДНЯШНЕЙ презентации и конспекта Perplexity (Тема: "${currentLesson.topic || 'Английский язык'}").
- Формат каждого пункта: либо предложение на русском для перевода (БЕЗ английского перевода в скобках!), либо английское предложение с пропуском и начальной формой глагола в скобках (например: «I _____ (make) my bed every morning.»).
Шаг 3. 🎯 Реванш по прошлым ловушкам (1–2 коротких предложения, 3 минуты):
- Дай 1–2 коротких предложения с «ловушкой» специально на правило из прошлых уроков или ошибку из ТГ-бота (БЕЗ готового перевода/ответа в скобках!).
Шаг 4. 📸 ОБЯЗАТЕЛЬНОЕ УСЛОВИЕ СДАЧИ ДЗ (Фото тетрадки):
- Напиши: «⚠️ ОБЯЗАТЕЛЬНО: 1) Повтори слова по кнопкам «🔤 5 слов урока» и «🃏 Флеш-карточки»; 2) Пройди «📝 Тестик по уроку»; 3) Запиши предложения от руки в тетрадь, сфотографируй тетрадку и отправь ФОТО прямо сюда в чат! Без фото письменного ДЗ кнопка «✅ Я сделал(а) ДЗ!» не откроется. После проверки фото бот подскажет ошибки и откроет кнопку сдачи! 🔥🚀»

КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО:
- НИКОГДА не пиши готовый перевод на английский или готовый ответ в скобках рядом с заданием! (Например, СТРОГО ЗАПРЕЩЕНО писать: «1. Я заправляю постель каждое утро. (I make my bed every morning.)» — это сразу выдаёт ученику готовый ответ! Если даёшь перевод — пиши ТОЛЬКО русское предложение!).
- НЕ добавляй никаких ключей для преподавателя или готовых ответов! Задание читает сам ученик!
- СТРОГО опирайся ТОЛЬКО на переданную тему ("${currentLesson.topic || ''}"), презентацию и сценарий ЭТОГО урока! Никакой левой грамматики!
- Запрещены методические термины для учителей: «орально», «дебрифинг», «алгоритм», «тренажёр X vs Y», «ключи для учителя», «квантификатор» (пиши просто: «слово количества» или «правильное слово»)! НИКОГДА не смешивай английские и русские буквы внутри одного слова!
- КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНЫ таблицы markdown (|---|---|), заголовки ###, разделители --- и звёздочки markdown (** или *). Оформляй эмодзи, нумерацией (1, 2, 3...) и абзацами.`;
    } else if (mode === 'lesson_announcement') {
      const timeStr = currentLesson.date ? new Date(currentLesson.date).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '17:00';
      const dateStr = currentLesson.date ? new Date(currentLesson.date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) : 'сегодня';
      prompt = `Составь два чистых, красивых анонса предстоящего занятия:
Ученик: ${studentCtx.name || 'Ученик'} (${studentCtx.grade || ''})
Тема урока: "${currentLesson.topic || 'Английский язык'}"
Дата и время: ${dateStr} в ${timeStr}

1. Для УЧЕНИКА: Дружелюбный, бодрый анонс с эмодзи в Telegram (время, тема, интригующее задание/квест). Если есть прошлое ДЗ — напомни доделать перед уроком.
2. Для РОДИТЕЛЯ: Вежливое, короткое напоминание (Здравствуйте! Напоминаю, что сегодня занятие в такое-то время, тема такая-то. После урока пришлю отчёт и ДЗ).

СТРОГО ЗАПРЕЩЕНО: не упоминай никаких хобби, бальных танцев, названий файлов учебников или внутренних заметок!

Ответь СТРОГО в формате JSON:
{
  "announcement_student": "...",
  "announcement_parent": "..."
}`;
    } else if (mode === 'parent_msg') {
      const cleanHw = (currentLesson.homework || 'Небольшое письменное задание в тетради на 10–15 минут').replace(/\[(ПРЕЗЕНТАЦИЯ|МАТЕРИАЛЫ|СЦЕНАРИЙ_УРОКА|КАРТОЧКИ_ДЗ)\]:[\s\S]*?\[\/\1\]/g, '').replace(/data:application\/[^;]+;base64,[A-Za-z0-9+/=]+/g, '').slice(0, 500).trim();
      const pGreet = studentCtx.parentName ? `Здравствуйте, ${studentCtx.parentName}!` : 'Здравствуйте!';
      prompt = `Напиши готовый, тёплый и профессиональный ОТЧЁТ ДЛЯ РОДИТЕЛЯ (НЕ для ребёнка!) в Telegram по итогам сегодняшнего урока.\n` +
        `Ученик: ${studentCtx.name || 'ученик'}.\n` +
        `Приветствие в начале: "${pGreet} 👋" (НИКОГДА не обращайся к родителю именем ребёнка!).\n` +
        `Тема урока: "${currentLesson.topic || 'Практика английского'}".\n` +
        `${studentCtx.errors ? `Зоны роста / ошибки ученика: "${studentCtx.errors.slice(0, 300)}".\n` : ''}` +
        `${studentCtx.hwReportBlock ? `Фактическая сводка выполнения ДЗ (ОБЯЗАТЕЛЬНО включи эти цифры — процент, что сделано и что не сделано):\n${studentCtx.hwReportBlock}\n` : ''}` +
        `Что задано на дом (краткая суть для родителя): "${cleanHw}".\n\n` +
        `СТРУКТУРА ОТЧЁТА (чётко, без звёздочек ** и таблиц, до 850 символов):\n` +
        `1. Приветствие родителю ("${pGreet} 👋") и итоги урока с ${studentCtx.name || 'учеником'} (что изучили сегодня).\n` +
        `2. 🌟 Что получилось хорошо (за что можно похвалить ребёнка).\n` +
        `3. 📈 Зоны роста (над чем ещё продолжаем работать простыми словами).\n` +
        `4. 📊 Выполнение прошлого ДЗ (если передана сводка выше — укажи точный %, что сделано и что не сделано).\n` +
        `5. 📌 Кратко по новому домашнему заданию (в 1–2 строчках: формат 10–15 минут, слова + несколько предложений в тетрадь с фото в бот; НЕ копируй текст задания «Привет, Соня!»).\n` +
        `В конце — тёплое завершение ("Спасибо за поддержку! 🌟").`;
    } else if (mode === 'monthly_report') {
      const conductedAll = (allLessons || []).slice().sort((a, b) => new Date(b.date) - new Date(a.date));
      let doneHwCount = 0;
      let missedHwCount = 0;
      const historyLines = conductedAll.map(l => {
        const raw = l._rawHomework || l.homework || '';
        const cleanHw = (l.homework || '—').replace(/\[(ПРЕЗЕНТАЦИЯ|МАТЕРИАЛЫ|СЦЕНАРИЙ_УРОКА|КАРТОЧКИ_ДЗ)\]:[\s\S]*?\[\/\1\]/g, '').replace(/data:application\/[^;]+;base64,[A-Za-z0-9+/=]+/g, '').trim();
        const isFixed = raw.includes('[ФОТО_ДЗ_СДАНО]') || raw.includes('[ДЗ_ПРОВЕРЕНО]') || raw.includes('[ДЗ_СДАНО]');
        if (cleanHw && cleanHw !== '—') {
          if (isFixed) doneHwCount++;
          else missedHwCount++;
        }
        const dStr = new Date(l.date).toLocaleDateString('ru-RU');
        const hwMark = isFixed ? '✅ ДЗ выполнено и зафиксировано' : (cleanHw && cleanHw !== '—' ? '❌ ДЗ не зафиксировано' : 'без ДЗ');
        return `- ${dStr}: ${l.topic || 'Практика'} (${hwMark})`;
      }).join('\n');
      prompt = `Составь подробный, доброжелательный "📊 Отчёт об успеваемости и дисциплине ДЗ" для родителей ученика ${studentCtx.name || 'ученика'}.\n` +
        `Всего проведено занятий: ${conductedAll.length}.\n` +
        `Зафиксировано выполненных ДЗ: ${doneHwCount}, не зафиксировано/пропущено: ${missedHwCount}.\n` +
        `Полная хронология уроков и фиксации ДЗ:\n${historyLines || 'Нет записанных тем'}\n\n` +
        `Структура отчёта (обязательно включи точные цифры и даты!):\n` +
        `1. 📚 Общая статистика: сколько всего уроков пройдено (${conductedAll.length}), сколько домашних заданий зафиксировано как выполненные (${doneHwCount}) и сколько не было сдано (${missedHwCount}), с перечислением дат и тем.\n` +
        `2. 🌟 Главные достижения и усвоенные темы.\n` +
        `3. 📈 Точки роста (над какими правилами/ошибками работаем) и важность регулярного выполнения наших небольших 15-минутных ДЗ в тетради (с отправкой фото в бот).\n` +
        `Пиши тепло, структурно, с эмодзи, без символов **!`;
    } else if (mode === 'game_5min') {
      prompt = `До конца урока осталось 5-7 минут! Создай живую, увлекательную устную мини-игру на 5 минут по теме "${currentLesson.topic || 'Повторение и лексика'}", используя активный словарь, типичные ошибки и интересы ученика.\nВыбери один из форматов: "Детективное расследование / Алиби", "Угадай слово по 3 подсказкам (Taboo)", "2 правды и 1 ложь с ловушками на грамматику" или "Блиц-аукцион ошибок".\nПиши сразу готовый сценарий и реплики для преподавателя (с правильными ответами в скобках)!`;
    }

    const sysInstruction = `Ты — топовый методист и ИИ-ассистент преподавателя английского языка (Twee + Lesson Mate AI).\nДОСЬЕ УЧЕНИКА:\n${dossierText}`;
    let out = '';
    try {
      const data = await this._callAPI(apiUrl, apiKey, model, sysInstruction, [{ role: 'user', content: prompt }], true);
      out = data.choices?.[0]?.message?.content?.trim() || '';
    } catch (apiErr) {
      console.warn('generateTutoringAI API error, retrying with compact prompt:', apiErr.message);
      if (mode === 'homework') {
        try {
          const compactPrompt = prompt.length > 7500 ? (prompt.slice(0, 5500) + '\n...\n' + prompt.slice(-2000)) : prompt;
          const retryData = await this._callAPI(apiUrl, apiKey, 'openrouter/free', sysInstruction.slice(0, 1500), [{ role: 'user', content: compactPrompt }], true);
          out = retryData.choices?.[0]?.message?.content?.trim() || '';
        } catch (retryErr) {
          console.warn('generateTutoringAI compact retry also failed, using smart fallback:', retryErr.message);
        }
      } else {
        throw apiErr;
      }
    }
    if (mode === 'homework') {
      out = out
        .replace(/\*\*/g, '')
        .replace(/\*/g, '')
        .replace(/^#{1,4}\s+/gm, '')
        .replace(/^\s*---+\s*$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (!out || out.length < 40) {
        out = this.buildSmartFallbackHomework(studentCtx, currentLesson, prevLesson);
      } else if (!/Я сделал\(а\) ДЗ/i.test(out)) {
        // Если модель оборвала концовку на полуслове (например, на "сфотографиру"), аккуратно заменяем оборванный Шаг 4 на полный
        out = out.replace(/\n*Шаг\s*4\.[\s\S]*$/i, '').trim();
        out += '\n\nШаг 4. 📸 ОБЯЗАТЕЛЬНОЕ УСЛОВИЕ СДАЧИ ДЗ (Фото тетрадки):\n⚠️ ОБЯЗАТЕЛЬНО: 1) Нажми кнопки «🔤 5 слов урока», «🃏 Флеш-карточки» и пройди «📝 Тестик по уроку»; 2) Запиши предложения от руки в тетрадь, сфотографируй тетрадку и отправь ФОТО прямо сюда в чат! Без фото письменного ДЗ кнопка «✅ Я сделал(а) ДЗ!» не откроется. После проверки фото бот подскажет ошибки и откроет кнопку сдачи! 🔥🚀';
      }
    }
    return out;
  },

  buildSmartFallbackHomework(studentCtx = {}, currentLesson = {}, prevLesson = null) {
    const stName = studentCtx.name || 'Ученик';
    const topic = currentLesson.topic || 'Практика английского языка';
    const tLow = topic.toLowerCase();
    const gLow = String(studentCtx.grade || '').toLowerCase();
    const rawVocab = (studentCtx.vocab || '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
    const seenV = new Set();
    const vocabItems = [];
    for (const v of rawVocab) {
      if (!/[A-Za-z]/.test(v) || !/[а-яА-ЯёЁ]/.test(v)) continue;
      if (/guess the word|это подсказк|а не |по желанию|обязательно|vocabulary tracker/i.test(v)) continue;
      const k = v.split(/[—–-]/)[0].trim().toLowerCase();
      if (!k || seenV.has(k)) continue;
      seenV.add(k);
      vocabItems.push(v);
      if (vocabItems.length >= 6) break;
    }
    const prevTopic = prevLesson?.topic || '';
    const errorsText = studentCtx.errors || '';

    const vocabLine = vocabItems.length > 0
      ? vocabItems.map(v => `• ${v}`).join('\n')
      : '• Повтори ключевые слова из слайдов сегодняшней презентации';

    let exLines;
    let step3Line;
    if (tLow.includes('present perfect continuous')) {
      exLines = [
        `1. Она учит английский уже 2 часа. (use: has been + V-ing, for)`,
        `2. Мы играем в эту игру с 5 часов. (use: have been + V-ing, since)`,
        `3. Он только что закончил задание. (use: has just + V3)`
      ];
      step3Line = prevTopic ? `4. Повтори тему «${prevTopic}»: составь 1 короткое предложение со словом из словаря.` : `4. Проверь разницу for (период) и since (начальная точка) в 1 примере.`;
    } else if (tLow.includes('present perfect')) {
      exLines = [
        `1. Я только что выполнил(а) задание (use: just + V3).`,
        `2. Ты когда-нибудь видел(а) этот замок? (use: ever).`,
        `3. Мы ещё не проверили словарь (use: yet).`
      ];
      step3Line = prevTopic ? `4. Повтори тему «${prevTopic}»${errorsText ? ` (${errorsText.slice(0, 60)})` : ''}: составь 1 предложение в Past Simple с маркером yesterday / last week.` : `4. Напиши 1 предложение в Past Simple (что делал(а) вчера).`;
    } else if (tLow.includes('past continuous')) {
      exLines = [
        `1. Вчера в 5 часов я делал(а) домашку. (was/were + V-ing)`,
        `2. Они играли во дворе, когда пошёл дождь. (Past Continuous + Past Simple)`,
        `3. Она не спала в 9 вечера. (wasn't + V-ing)`
      ];
      step3Line = `4. Повтори 2-ю форму неправильных глаголов из урока и составь 1 предложение.`;
    } else if (tLow.includes('past simple')) {
      exLines = [
        `1. Вчера я ходил(а) в школу и сделал(а) домашку. (V2 / went, did)`,
        `2. На прошлых выходных мы не смотрели телевизор. (didn't + V1)`,
        `3. Ты читал(а) эту книгу вчера? (Did + ... + V1?)`
      ];
      step3Line = `4. Напиши 1 предложение о том, что ты делал(а) прошлым летом (last summer).`;
    } else if (tLow.includes('too') && tLow.includes('enough')) {
      exLines = [
        `1. Эта сумка слишком тяжёлая для меня. (too + прил.)`,
        `2. Этот рюкзак достаточно лёгкий. (прил. + enough)`,
        `3. Ботинки недостаточно дешёвые. (not + прил. + enough)`
      ];
      step3Line = `4. Запиши 1 предложение со словом из урока (quality, price, size или fit).`;
    } else if (tLow.includes('must') || tLow.includes('have to')) {
      exLines = [
        `1. Мы должны поднимать руку на уроке. (must / have to)`,
        `2. Ученики не должны опаздывать в школу. (mustn't)`,
        `3. В субботу нам не нужно идти в школу. (don't have to)`
      ];
      step3Line = `4. Напиши 1 своё школьное правило на английском.`;
    } else {
      // По умолчанию (включая 4 класс, Present Simple, My Day, School и т.д.) — строго Present Simple и слова урока!
      const isYoung = /[1-4]\s*кл/i.test(gLow) || tLow.includes('present simple') || tLow.includes('my day') || tLow.includes('morning');
      exLines = isYoung ? [
        `1. Я обычно делаю домашнее задание после школы. (usually, Present Simple)`,
        `2. Мы убираем нашу комнату каждый день. (Present Simple)`,
        `3. Он не моет посуду утром. (doesn't + глагол без -s)`
      ] : [
        `1. Составь утвердительное предложение по теме «${topic}» со словом из Шага 1.`,
        `2. Составь отрицательное предложение по теме «${topic}».`,
        `3. Задай вопрос по теме «${topic}».`
      ];
      step3Line = prevTopic
        ? `4. Повтори тему «${prevTopic}»: напиши 1 короткое предложение (вопрос или отрицание) с любым словом из урока.`
        : `4. Напиши 1 вопрос другу на английском по теме «${topic}».`;
    }

    return [
      `Привет, ${stName}! 🇬🇧 Вот твоя небольшая миссия по уроку «${topic}» (всего на 15 минут!):`,
      ``,
      `🔤 Шаг 1. 5 слов урока (2 минуты):`,
      vocabLine,
      `Прочитай их вслух и потренируй по кнопке «🔤 Слова урока» ниже!`,
      ``,
      `✍️ Шаг 2. Небольшое письменное задание в тетрадке (8–10 минут):`,
      `Запиши в тетрадь перевод или раскрой скобки по правилу урока («${topic}»):`,
      ...exLines,
      ``,
      `🎯 Шаг 3. Мини-реванш по прошлым ловушкам (2 минуты):`,
      step3Line,
      ``,
      `📸 Шаг 4. ОБЯЗАТЕЛЬНОЕ УСЛОВИЕ СДАЧИ ДЗ (Фото тетрадки):`,
      `⚠️ Запиши предложения 1–4 от руки в свою тетрадь (это займёт всего 10–15 минут!), сфоткай тетрадку и пришли ФОТО прямо сюда в чат! Без фото письменного задания в тетради кнопка «✅ Я сделал(а) ДЗ!» не откроется (даже если нажать все кнопки со словами и тестами). Бот проверит твоё фото, даст обратную связь и разблокирует сдачу ДЗ! 🔥🚀`
    ].join('\n');
  },

  async parsePerplexityLesson(rawText, studentName = 'Ученик') {
    const settings = await DB.getSettings();
    const apiKey = Config.geminiKey || settings?.api_key;
    const apiUrl = Config.aiApiUrl || settings?.api_url || DEFAULT_API_URL;
    const model = Config.aiModel || settings?.model || DEFAULT_MODEL;
    if (!apiKey) throw new Error('API ключ не настроен.');

    const sysPrompt = `Ты — ИИ-парсер конспектов уроков английского из Perplexity Spaces.
Преподаватель вставляет сырой текст (ответ Perplexity с планом урока, упражнениями, словами или конспектом).
Твоя задача — извлечь структурированные данные и вернуть СТРОГО валидный JSON без markdown-обертки:
{
  "topic": "Краткая и емкая тема урока (например: Past Simple vs Past Continuous + Travel Vocab)",
  "homework": "Готовое домашнее задание для ученика БЕЗ ответов/ключей преподавателя (чистый текст, который можно отправить ученику)",
  "new_vocab": "Новые слова и фразы из этого урока через запятую (английское слово — русский перевод, до 10-12 штук)",
  "verbs": "Неправильные глаголы урока если есть (например: see - saw - seen, buy - bought - bought)",
  "grammar_rule": "Краткое правило грамматики урока в 1-2 предложениях",
  "parent_msg": "Готовое дружелюбное сообщение для ученика/родителей в Telegram по итогам урока (с темой и домашним заданием без ответов)"
}`;
    const data = await this._callAPI(
      apiUrl,
      apiKey,
      model,
      sysPrompt,
      [{ role: 'user', content: `Ученик: ${studentName}\n\nТекст из Perplexity:\n${rawText}` }],
      true
    );
    let jsonStr = data.choices?.[0]?.message?.content?.trim() || '{}';
    if (jsonStr.startsWith('```')) {
      jsonStr = jsonStr.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    }
    const firstBrace = jsonStr.indexOf('{');
    const lastBrace = jsonStr.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1) {
      jsonStr = jsonStr.slice(firstBrace, lastBrace + 1);
    }
    return JSON.parse(jsonStr);
  },

  async parseTeacherDebrief(rawDebrief, studentCtx) {
    const settings = await DB.getSettings();
    const apiKey = Config.geminiKey || settings?.api_key;
    const apiUrl = Config.aiApiUrl || settings?.api_url || DEFAULT_API_URL;
    const model = Config.aiModel || settings?.model || DEFAULT_MODEL;
    if (!apiKey) throw new Error('API ключ не настроен.');

    const sysPrompt = `Ты — профессиональный методист и персональный ассистент преподавателя английского языка Игоря.
Преподаватель надиктовал или записал живой, честный разбор прошедшего урока (что прошли, где ученик путался, какие старые ошибки ученик уже исправил и закрыл, за что похвалить, что задано).
Твоя задача — проанализировать эти мысли и вернуть СТРОГО валидный JSON без markdown-обертки:
{
  "new_errors": "Кратко через символ ' | ' ТОЛЬКО новые свежие ошибки этого урока для добавления в Error Log (например: путает was/were | забывает the перед морями). Если новых ошибок нет — пустая строка",
  "resolved_errors": "Через символ ' | ' ключевые слова или темы старых ошибок из списка текущих слабых мест, которые ученик УСПЕШНО ИСПРАВИЛ и больше не допускает (или пустая строка)",
  "new_vocab": "Новые английские слова и фразы урока через запятую строго в формате 'english — перевод' для добавления в Vocabulary Bank",
  "homework": "Чёткое домашнее задание для ученика (если преподаватель упоминал)",
  "parent_report": "Тёплый, честный, вежливый и дипломатичный отчёт для родителей. Структура: Приветствие, успехи и за что похвалили ${studentCtx.name || 'ученика'}, честно над какими СВЕЖИМИ ошибками сейчас работаем (без упоминания давно закрытых старых тем!), понятная стратегия на следующие уроки и домашнее задание.",
  "teacher_strategy": "Короткий стратегический совет для преподавателя на следующий урок (с учётом кривой Эббингауза и этих ошибок, на что обратить внимание)"
}`;
    const data = await this._callAPI(
      apiUrl,
      apiKey,
      model,
      sysPrompt,
      [{ role: 'user', content: `Ученик: ${studentCtx.name || 'Ученик'} (${studentCtx.grade || ''})\nТекущие слабые места: ${studentCtx.errors || 'нет'}\nСловарь: ${studentCtx.vocab || 'нет'}\n\nСырой дебрифинг преподавателя:\n${rawDebrief}` }],
      true
    );
    let jsonStr = data.choices?.[0]?.message?.content?.trim() || '{}';
    if (jsonStr.startsWith('```')) {
      jsonStr = jsonStr.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    }
    const firstBrace = jsonStr.indexOf('{');
    const lastBrace = jsonStr.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1) {
      jsonStr = jsonStr.slice(firstBrace, lastBrace + 1);
    }
    return JSON.parse(jsonStr);
  },

  async generateHomework(studentName, grade, topic, extraContext = {}) {
    const settings = await DB.getSettings();
    const apiKey = Config.geminiKey || settings?.api_key;
    const apiUrl = Config.aiApiUrl || settings?.api_url || DEFAULT_API_URL;
    const model = Config.aiModel || settings?.model || DEFAULT_MODEL;

    if (!apiKey) throw new Error('API ключ не настроен. Перейдите в настройки.');

    const systemPrompt = `Ты — опытный, креативный и дружелюбный преподаватель английского языка. 
Твоя задача: составить интересное и полезное домашнее задание.
Ученик: ${studentName}.
Класс/Уровень: ${grade || 'Не указан'}.
Тема урока: ${topic}.

Напиши 3-4 небольших практических задания (например: вставить слово, перевести, ответить на вопрос или придумать историю), чтобы ученик закрепил материал.
Пиши задания на английском, а пояснения (если нужно) на русском.
ДЗ должно быть рассчитано на 10-15 минут выполнения. Никаких лишних слов, сразу выдавай готовый текст домашки!`;

    const data = await this._callAPI(
      apiUrl,
      apiKey,
      model,
      systemPrompt,
      [{ role: 'user', content: `Составь домашку по теме "${topic}".` }],
      true
    );
    let out = data.choices?.[0]?.message?.content?.trim() || '';
    return out.replace(/\*\*/g, '').replace(/\*/g, '').replace(/^#{1,6}\s+/gm, '').replace(/^\s*-{3,}\s*$/gm, '').trim();
  },

  async recognizeLessonImage(base64Image, studentCtx = {}) {
    const settings = await DB.getSettings();
    const apiKey = Config.geminiKey || settings?.api_key;
    if (!apiKey) throw new Error('API ключ не настроен (Settings → API ключ).');
    const apiUrl = 'https://openrouter.ai/api/v1/chat/completions';
    const VISION_MODELS = [
      'nvidia/nemotron-3.5-super-vl:free',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
      'google/gemma-4-26b-a4b-it:free',
      'google/gemma-4-31b-it:free',
      'openrouter/free'
    ];

    let imageUrl = base64Image;
    if (!imageUrl.startsWith('data:')) {
      imageUrl = `data:image/png;base64,${imageUrl}`;
    }

    const studentInfo = studentCtx.name ? `Ученик: ${studentCtx.name} (${studentCtx.grade || ''})` : '';

    const systemPrompt = `Ты — первоклассный методист и преподаватель английского языка.
Твоя задача — детально проанализировать прикреплённое изображение материалов урока (страница учебника, упражнения, карточка или конспект).
${studentInfo}

Определи и сформируй:
1. Тему урока (topic): ёмко, понятно (например: "Detective Owner: Whose pet is this? / Possessive 's").
2. Краткий сценарий и ключевые задания со страницы (scenario): грамматические правила, упражнения, последовательность работы.
3. Новые слова и выражения со страницы (vocabulary): список слов с переводом на русский через дефис, через запятую.
4. Дружелюбный, бодрый анонс урока для УЧЕНИКА в Telegram (announcement_student): с эмодзи, интригой ("Сегодня будем расследовать..."), темой и временем. Если есть прошлое не сданное ДЗ — напомни доделать перед уроком.
5. Вежливый, четкий анонс урока для РОДИТЕЛЯ в Telegram (announcement_parent): дата, время, тема урока и ключевые цели.

СТРОГОЕ ПРАВИЛО: В текстах анонсов КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО упоминать хобби (бальные танцы и т.д.), технические имена файлов или учебников! Только тема, дата, время и понятная цель урока!

Ответь СТРОГО в формате валидного JSON:
{
  "topic": "Название темы",
  "scenario": "Подробный сценарий и упражнения",
  "vocabulary": "word1 - перевод, word2 - перевод",
  "announcement_student": "Привет! 🕵️ Сегодня в 17:00...",
  "announcement_parent": "Здравствуйте! Сегодня в 17:00..."
}`;

    let lastErr = null;
    for (const visionModel of VISION_MODELS) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 25000);
      try {
        const res = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
          },
          signal: controller.signal,
          body: JSON.stringify({
            model: visionModel,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: systemPrompt },
                  { type: 'image_url', image_url: { url: imageUrl } }
                ]
              }
            ],
            temperature: 0.1,
            max_tokens: 3500,
            reasoning: { effort: 'low' }
          })
        });
        clearTimeout(timeoutId);

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error?.message || `Ошибка ${res.status}`);
        }

        const data = await res.json();
        let content = data.choices?.[0]?.message?.content?.trim() || '{}';
        if (content.startsWith('```')) {
          content = content.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
        }
        const firstBrace = content.indexOf('{');
        const lastBrace = content.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace !== -1) {
          return JSON.parse(content.slice(firstBrace, lastBrace + 1));
        }
        return JSON.parse(content);
      } catch (err) {
        clearTimeout(timeoutId);
        console.warn(`Vision model ${visionModel} failed:`, err.message);
        lastErr = err;
      }
    }
    // Резерв Groq Vision (qwen/qwen3.8-27b), если все OpenRouter Vision-модели временно перегружены
    try {
      const groqVis = await this._callGroqFallback('Верни строго валидный JSON.', [{ role: 'user', content: [{ type: 'text', text: systemPrompt }, { type: 'image_url', image_url: { url: imageUrl } }] }], true);
      let content = groqVis?.choices?.[0]?.message?.content?.trim() || '';
      if (content) {
        if (content.startsWith('```')) content = content.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
        const fb = content.indexOf('{');
        const lb = content.lastIndexOf('}');
        if (fb !== -1 && lb !== -1) return JSON.parse(content.slice(fb, lb + 1));
      }
    } catch (_) {}
    throw new Error(lastErr?.message || 'Не удалось распознать изображение через Vision API');
  },

  async recognizeSlideBatch(slideImages = [], onProgress = null) {
    if (!Array.isArray(slideImages) || slideImages.length === 0) return [];
    const settings = await DB.getSettings();
    const apiKey = Config.geminiKey || settings?.api_key;
    if (!apiKey) throw new Error('API ключ не настроен (Settings → API ключ).');
    const apiUrl = 'https://openrouter.ai/api/v1/chat/completions';
    const VISION_MODELS = [
      'nvidia/nemotron-3.5-super-vl:free',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
      'google/gemma-4-26b-a4b-it:free',
      'google/gemma-4-31b-it:free',
      'openrouter/free'
    ];

    const results = [];
    const BATCH_SIZE = 5;
    for (let i = 0; i < slideImages.length; i += BATCH_SIZE) {
      const batch = slideImages.slice(i, i + BATCH_SIZE);
      if (typeof onProgress === 'function') {
        try { onProgress(i + 1, Math.min(i + BATCH_SIZE, slideImages.length), slideImages.length); } catch (_) {}
      }
      const slideNumsList = batch.map(b => b.slideNum).join(', ');
      const promptText = `Ты — точный OCR-методист английского языка. На прикреплённых изображениях — слайды презентации урока (номера по порядку: ${slideNumsList}).
Считай ВЕСЬ текст с каждого слайда: заголовки, грамматические правила и формулы, новые слова с переводом, примеры предложений и все задания/упражнения (пропуски сохраняй как ___).
Верни СТРОГО валидный JSON без markdown-обёртки:
{
  "slides": [
    { "num": ${batch[0].slideNum}, "text": "Весь текст и задания этого слайда через ' · '" }
  ]
}`;
      const contentArr = [{ type: 'text', text: promptText }];
      for (const item of batch) {
        contentArr.push({ type: 'image_url', image_url: { url: item.dataUrl } });
      }

      let parsedBatch = null;
      for (const visionModel of VISION_MODELS) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 35000);
        try {
          const res = await fetch(apiUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${apiKey}`
            },
            signal: controller.signal,
            body: JSON.stringify({
              model: visionModel,
              messages: [{ role: 'user', content: contentArr }],
              temperature: 0.1,
              max_tokens: 3500,
              reasoning: { effort: 'low' }
            })
          });
          clearTimeout(timeoutId);
          if (!res.ok) continue;
          const data = await res.json();
          let raw = data.choices?.[0]?.message?.content?.trim() || '{}';
          if (raw.startsWith('```')) raw = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
          const fb = raw.indexOf('{');
          const lb = raw.lastIndexOf('}');
          if (fb !== -1 && lb !== -1) raw = raw.slice(fb, lb + 1);
          const json = JSON.parse(raw);
          if (Array.isArray(json.slides) && json.slides.length > 0) {
            parsedBatch = json.slides;
            break;
          }
        } catch (_) {
          clearTimeout(timeoutId);
        }
      }

      if (parsedBatch) {
        for (let k = 0; k < batch.length; k++) {
          const matchObj = parsedBatch.find(s => Number(s.num) === batch[k].slideNum) || parsedBatch[k];
          const txt = (matchObj?.text || '').replace(/\s+/g, ' ').trim();
          if (txt) results.push(`Слайд ${batch[k].slideNum}: ${txt}`);
        }
      }
    }
    return results;
  },

  async transcribeAudio(audioBlob) {
    const settings = await DB.getSettings();
    const providerKeys = await this._getProviderKeys();
    const apiKey = providerKeys?.groqKey || settings?.context?.ai_provider_keys?.groq_key || settings?.groq_key || settings?.api_key || Config.geminiKey;
    const apiUrl = 'https://api.groq.com/openai/v1/audio/transcriptions';

    if (!apiKey) throw new Error('API ключ не настроен. Перейдите в настройки.');
    // Groq принимает только свои ключи (gsk_...): ключ OpenRouter (sk-or-v1-...) даёт 401 —
    // честно сообщаем, что в этом браузере голосовой ввод недоступен, вместо крипто-ошибки.
    if (!apiKey.startsWith('gsk_')) {
      throw new Error('Голосовой ввод недоступен: нужен ключ Groq (gsk_...), а указан ключ другой платформы.');
    }

    const formData = new FormData();
    formData.append('file', audioBlob, 'audio.webm');
    formData.append('model', 'whisper-large-v3');

    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      },
      body: formData
    });

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error?.message || `API error ${res.status}`);
    }

    const data = await res.json();
    return data.text?.trim() || '';
  }
};
