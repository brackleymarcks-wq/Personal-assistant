// ============================================
// GLOBAL FLOATING CHAT WIDGET
// ============================================

window.ChatWidget = {
  isOpen: false,
  isTyping: false,
  messages: [],
  historyLoaded: false,
  mediaRecorder: null,
  audioChunks: [],
  isRecording: false,

  init() {
    this.bindEvents();
    
    // Auto-load history in background
    setTimeout(() => {
      this.loadHistory();
    }, 2000);
  },

  bindEvents() {
    const fab = document.getElementById('global-chat-fab');
    const panel = document.getElementById('global-chat-panel');
    const closeBtn = document.getElementById('global-chat-close');
    const input = document.getElementById('global-chat-input');
    const sendBtn = document.getElementById('global-chat-send');
    const micBtn = document.getElementById('global-chat-mic');

    if (!fab || !panel) return;

    fab.addEventListener('click', () => this.toggle());
    closeBtn.addEventListener('click', () => this.close());
    const expandBtn = document.getElementById('global-chat-expand');
    if (expandBtn) {
      expandBtn.addEventListener('click', () => {
        const isFull = panel.dataset.fullscreen === 'true';
        if (isFull) {
          panel.dataset.fullscreen = 'false';
          panel.style.top = '';
          panel.style.left = '';
          panel.style.right = '';
          panel.style.bottom = '';
          panel.style.width = '';
          panel.style.height = '';
          panel.style.maxWidth = '';
          panel.style.maxHeight = '';
          expandBtn.innerHTML = '<i data-lucide="maximize-2" style="width: 16px; height: 16px;"></i>';
        } else {
          panel.dataset.fullscreen = 'true';
          panel.style.top = '16px';
          panel.style.left = '16px';
          panel.style.right = '16px';
          panel.style.bottom = '16px';
          panel.style.width = 'calc(100vw - 32px)';
          panel.style.height = 'calc(100vh - 32px)';
          panel.style.maxWidth = 'none';
          panel.style.maxHeight = 'none';
          expandBtn.innerHTML = '<i data-lucide="minimize-2" style="width: 16px; height: 16px;"></i>';
        }
        if (window.lucide) window.lucide.createIcons();
      });
    }

    if (micBtn) {
      micBtn.addEventListener('click', () => this.toggleRecording());
    }

    // Auto-resize textarea
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 120) + 'px';
      sendBtn.disabled = !input.value.trim();
    });

    // Send on Enter (Shift+Enter = newline)
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (!sendBtn.disabled) this.sendMessage();
      }
    });

    sendBtn.addEventListener('click', () => this.sendMessage());
  },

  toggle() {
    if (this.isOpen) {
      this.close();
    } else {
      this.open();
    }
  },

  async toggleRecording() {
    if (this.isRecording) {
      this.stopRecording();
    } else {
      await this.startRecording();
    }
  },

  async startRecording() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    const activeKey = (window.Config && Config.geminiKey) || '';
    // Используем встроенное браузерное распознавание речи, если ключ от OpenRouter (sk-or-v1-...), чтобы микрофон работал мгновенно и без ошибки 401 от Groq
    if (SpeechRec && (!activeKey || activeKey.startsWith('sk-or-'))) {
      try {
        const rec = new SpeechRec();
        rec.lang = 'ru-RU';
        rec.continuous = false;
        rec.interimResults = false;
        const micBtn = document.getElementById('global-chat-mic');
        rec.onstart = () => {
          this.isRecording = true;
          if (micBtn) micBtn.classList.add('recording');
          UI.toast('🎤 Слушаю... говорите', 'info');
        };
        rec.onresult = (event) => {
          const transcript = event.results?.[0]?.[0]?.transcript?.trim() || '';
          if (transcript) {
            const input = document.getElementById('global-chat-input');
            input.value += (input.value ? ' ' : '') + transcript;
            input.style.height = 'auto';
            input.style.height = Math.min(input.scrollHeight, 120) + 'px';
            document.getElementById('global-chat-send').disabled = false;
            this.sendMessage();
          }
        };
        rec.onerror = (ev) => {
          this.isRecording = false;
          if (micBtn) micBtn.classList.remove('recording');
          if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
            UI.toast('Ошибка голосового ввода: ' + ev.error, 'warning');
          }
        };
        rec.onend = () => {
          this.isRecording = false;
          this._speechRec = null;
          if (micBtn) micBtn.classList.remove('recording');
        };
        this._speechRec = rec;
        rec.start();
        return;
      } catch (srErr) {
        console.warn('SpeechRecognition fallback to MediaRecorder:', srErr);
      }
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      this.mediaRecorder = new MediaRecorder(stream);
      this.audioChunks = [];

      this.mediaRecorder.ondataavailable = e => {
        if (e.data.size > 0) this.audioChunks.push(e.data);
      };

      this.mediaRecorder.onstop = async () => {
        const audioBlob = new Blob(this.audioChunks, { type: 'audio/webm' });
        // Release mic
        stream.getTracks().forEach(track => track.stop());

        const micBtn = document.getElementById('global-chat-mic');
        if (micBtn) {
          micBtn.classList.remove('recording');
          micBtn.innerHTML = '<i data-lucide="loader-2" class="spin" style="width:18px;height:18px;"></i>';
          if (window.lucide) window.lucide.createIcons();
        }

        try {
          UI.toast('Распознаем речь (Whisper)...', 'info');
          const transcribedText = await Gemini.transcribeAudio(audioBlob);
          if (transcribedText) {
            const input = document.getElementById('global-chat-input');
            input.value += (input.value ? ' ' : '') + transcribedText;
            input.style.height = 'auto';
            input.style.height = Math.min(input.scrollHeight, 120) + 'px';
            document.getElementById('global-chat-send').disabled = false;
            
            // Auto-send the message as proposed
            this.sendMessage();
          } else {
            UI.toast('Не удалось распознать речь', 'warning');
          }
        } catch (e) {
          console.error('Transcription error:', e);
          UI.toast(`Ошибка микрофона: ${e.message}`, 'error');
        } finally {
          if (micBtn) {
            micBtn.innerHTML = '<i data-lucide="mic" style="width: 18px; height: 18px;"></i>';
            if (window.lucide) window.lucide.createIcons();
          }
        }
      };

      this.mediaRecorder.start();
      this.isRecording = true;
      const micBtn = document.getElementById('global-chat-mic');
      if (micBtn) {
        micBtn.classList.add('recording');
      }
    } catch (e) {
      console.error('Mic access denied:', e);
      UI.toast('Доступ к микрофону запрещен', 'error');
    }
  },

  stopRecording() {
    if (this._speechRec) {
      try { this._speechRec.stop(); } catch (_) {}
      this._speechRec = null;
      this.isRecording = false;
      return;
    }
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
      this.isRecording = false;
    }
  },

  open() {
    const panel = document.getElementById('global-chat-panel');
    const fab = document.getElementById('global-chat-fab');
    if (!panel || !fab) return;
    
    panel.classList.add('open');
    fab.classList.add('active');
    this.isOpen = true;
    
    setTimeout(() => {
      document.getElementById('global-chat-input').focus();
    }, 300);

    if (!this.historyLoaded) {
      this.loadHistory();
    }
  },

  close() {
    const panel = document.getElementById('global-chat-panel');
    const fab = document.getElementById('global-chat-fab');
    if (!panel || !fab) return;

    panel.classList.remove('open');
    fab.classList.remove('active');
    this.isOpen = false;
  },

  async loadHistory() {
    if (this.historyLoaded) return;
    this.historyLoaded = true;

    try {
      this.messages = await DB.getMessages(30);
      const container = document.getElementById('global-chat-messages');
      container.innerHTML = '';
      
      if (this.messages.length === 0) {
        container.innerHTML = `
          <div style="text-align:center; padding: 20px; color: var(--text-muted); font-size: 13px;">
            <i data-lucide="bot" style="width: 32px; height: 32px; color: var(--accent); margin-bottom: 8px;"></i>
            <div>Привет! Я твой ИИ-ассистент. Я могу помочь с задачами, проектами и вижу, что у тебя сейчас открыто.</div>
          </div>
        `;
        if (window.lucide) window.lucide.createIcons();
      } else {
        this.messages.forEach(msg => {
          if (msg.role === 'user' || msg.role === 'assistant') {
            this.appendMessage(msg.role, msg.content, new Date(msg.created_at), false);
          }
        });
        this.scrollToBottom();
      }
    } catch (e) {
      console.error('Chat history error:', e);
    }
  },

  getContext() {
    let contextStr = '';
    
    // 1. Check if PeekView is open (topmost modal)
    if (typeof window.PeekView !== 'undefined' && window.PeekView.isOpen) {
      // Find title and text inside peek modal
      const body = document.getElementById('peek-modal-body');
      const text = body ? body.innerText : '';
      if (text) {
        contextStr += `[КОНТЕКСТ: Пользователь сейчас читает карточку во всплывающем окне.\nТекст карточки:\n${text.substring(0, 4000)}\n]\n\n`;
      }
    }
    // 2. Check if NotesPage is open and a note is being edited
    else if (typeof NotesPage !== 'undefined' && NotesPage.activeNoteId && NotesPage.toastEditor) {
      const title = document.getElementById('editor-title')?.value || 'Без названия';
      const content = NotesPage.toastEditor.getMarkdown().trim();
      if (content) {
        contextStr += `[КОНТЕКСТ: Пользователь сейчас редактирует Заметку "${title}". Текст заметки:\n${content.substring(0, 4000)}\n]\n\n`;
      }
    }
    // 3. Fallback to old KnowledgePage logic just in case
    else if (typeof App !== 'undefined' && App.currentPage === 'knowledge' && typeof KnowledgePage !== 'undefined') {
      if (KnowledgePage.activeItemId && KnowledgePage.editorInstance) {
        const title = document.getElementById('kb-editor-title')?.value || 'Без названия';
        const content = KnowledgePage.editorInstance.getMarkdown().trim();
        if (content) {
          contextStr += `[КОНТЕКСТ: Пользователь читает Базу Знаний "${title}". Текст:\n${content.substring(0, 4000)}\n]\n\n`;
        }
      }
    }
    
    // 4. Tutoring page live context (students, HW progress, unpaid lessons)
    else if (typeof TutoringPage !== 'undefined' && Array.isArray(TutoringPage.students) && TutoringPage.students.length > 0) {
      const stLines = TutoringPage.students.map(s => {
        const doss = TutoringPage.parseStudentDossier ? TutoringPage.parseStudentDossier(s) : {};
        const unpaid = (TutoringPage.lessons || []).filter(l => l.student_id === s.id && l.status === 'Проведен' && !l.paid).length;
        const lastLs = (TutoringPage.lessons || []).filter(l => l.student_id === s.id && l.status === 'Проведен').sort((a, b) => new Date(b.date) - new Date(a.date))[0];
        const tel = (lastLs && TutoringPage.parseHomeworkBotTelemetry) ? TutoringPage.parseHomeworkBotTelemetry(lastLs.homework || '', s.name) : { pct: 0 };
        return `- ${s.name} (${s.grade || ''}, ${s.price} BYN): тема "${lastLs?.topic || '—'}", ДЗ в ТГ ${tel.pct}%, стрик 🔥${doss.streak || 0}, неоплачено ур.: ${unpaid}`;
      }).join('\n');
      contextStr += `[КОНТЕКСТ РЕПЕТИТОРСТВА:\n${stLines}\n]\n\n`;
    }
    
    return contextStr;
  },

  async sendMessage() {
    const input = document.getElementById('global-chat-input');
    const text = input.value.trim();
    if (!text || this.isTyping) return;

    input.value = '';
    input.style.height = 'auto';
    document.getElementById('global-chat-send').disabled = true;

    // Clear welcome message if it's the first message
    if (this.messages.length === 0) {
      document.getElementById('global-chat-messages').innerHTML = '';
    }

    this.appendMessage('user', text);
    await DB.addMessage('user', text);
    this.messages.push({ role: 'user', content: text });

    this.showTyping();
    this.isTyping = true;

    try {
      const context = this.getContext();
      let promptToSend = text;
      
      // Inject context secretly into the latest message sent to LLM
      if (context) {
        promptToSend = `${context}Пользователь пишет: ${text}`;
      }

      // Create a temporary messages array to send to Gemini
      const messagesToSend = this.messages.map(m => ({ ...m }));
      messagesToSend[messagesToSend.length - 1].content = promptToSend; // overwrite the last user message with the context-injected one

      const reply = await Gemini.chat(text, messagesToSend.filter(m => m.role !== 'system'));

      this.hideTyping();
      this.appendMessage('assistant', reply);
      await DB.addMessage('assistant', reply);
      this.messages.push({ role: 'assistant', content: reply });

    } catch (e) {
      this.hideTyping();
      console.error('Chat error:', e);
      const errMsg = `Ошибка: ${e.message}.`;
      this.appendMessage('assistant', errMsg);
    } finally {
      this.isTyping = false;
    }
  },

  appendMessage(role, content, time = new Date(), animate = true) {
    const container = document.getElementById('global-chat-messages');
    const isUser = role === 'user';
    const timeStr = time.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

    let parsedContent = isUser ? this.escapeHtml(content) : this.renderMarkdown(content);

    const html = `
      <div class="chat-widget-msg ${isUser ? 'user' : 'assistant'}" ${animate ? '' : 'style="animation:none"'}>
        <div class="chat-widget-bubble">${parsedContent}</div>
        <div class="chat-widget-time">${timeStr}</div>
      </div>
    `;

    container.insertAdjacentHTML('beforeend', html);
    this.scrollToBottom();
  },

  showTyping() {
    const container = document.getElementById('global-chat-messages');
    container.insertAdjacentHTML('beforeend', `
      <div class="chat-widget-msg assistant typing-indicator" id="global-chat-typing">
        <div class="chat-widget-bubble">
          <div class="typing-dot"></div>
          <div class="typing-dot"></div>
          <div class="typing-dot"></div>
        </div>
      </div>
    `);
    this.scrollToBottom();
  },

  hideTyping() {
    document.getElementById('global-chat-typing')?.remove();
  },

  scrollToBottom() {
    const container = document.getElementById('global-chat-messages');
    if (container) container.scrollTop = container.scrollHeight;
  },

  renderMarkdown(text) {
    try {
      const html = marked.parse(text, { breaks: true, gfm: true });
      // marked пропускает сырой HTML — санитайзим, чтобы ответ модели/заметка не исполнили скрипт
      return window.DOMPurify ? DOMPurify.sanitize(html) : html;
    } catch {
      return this.escapeHtml(text).replace(/\\n/g, '<br>');
    }
  },

  escapeHtml(text) {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/\\n/g, '<br>');
  }
};
