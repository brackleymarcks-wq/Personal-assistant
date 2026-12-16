'use strict';

const ARCHIVE_OPEN = '[АРХИВ_ДЗ]:';
const ARCHIVE_CLOSE = '[/АРХИВ_ДЗ]';

function compactSummary(summary = {}) {
  return {
    percent: Math.max(0, Math.min(100, Number(summary.pct) || 0)),
    status: summary.canSubmit ? 'completed' : ((Number(summary.pct) || 0) > 0 ? 'partial' : 'missed'),
    notebook_photo: !!summary.hasNotebookPhoto,
    completed: Array.isArray(summary.doneList) ? summary.doneList : [],
    missing: Array.isArray(summary.leftList) ? summary.leftList : [],
    photo_file_id: summary.photoFileId || null,
    photo_feedback: summary.photoFeedback || ''
  };
}

function buildHomeworkArchiveRecord({ student, sourceLesson, nextLesson, summary, closedAt }) {
  const record = {
    version: 1,
    student_id: student.id,
    student_name: student.name || 'Ученик',
    source_lesson_id: sourceLesson.id,
    source_lesson_date: sourceLesson.date,
    source_lesson_topic: sourceLesson.topic || 'Урок',
    next_lesson_id: nextLesson.id,
    next_lesson_date: nextLesson.date,
    closed_at: closedAt || new Date().toISOString(),
    late_submission_at: null
  };
  if (summary.arinaSummary && summary.matveySummary) {
    record.children = { arina: compactSummary(summary.arinaSummary), matvey: compactSummary(summary.matveySummary) };
    record.overall = compactSummary(summary);
  } else record.overall = compactSummary(summary);
  return record;
}

function extractHomeworkArchive(rawHomework = '') {
  const start = rawHomework.indexOf(ARCHIVE_OPEN);
  if (start < 0) return null;
  const payloadStart = start + ARCHIVE_OPEN.length;
  const end = rawHomework.indexOf(ARCHIVE_CLOSE, payloadStart);
  if (end < 0) return null;
  try { return JSON.parse(rawHomework.slice(payloadStart, end).trim()); }
  catch (_) { return null; }
}

function appendHomeworkArchive(rawHomework = '', record) {
  if (extractHomeworkArchive(rawHomework)) return rawHomework;
  return `${rawHomework.trim()}\n\n${ARCHIVE_OPEN}\n${JSON.stringify(record)}\n${ARCHIVE_CLOSE}`.trim();
}

function markLateSubmission(rawHomework = '', submittedAt) {
  const record = extractHomeworkArchive(rawHomework);
  if (!record || record.late_submission_at) return rawHomework;
  record.late_submission_at = submittedAt || new Date().toISOString();
  const start = rawHomework.indexOf(ARCHIVE_OPEN);
  const end = rawHomework.indexOf(ARCHIVE_CLOSE, start) + ARCHIVE_CLOSE.length;
  return `${rawHomework.slice(0, start)}${ARCHIVE_OPEN}\n${JSON.stringify(record)}\n${ARCHIVE_CLOSE}${rawHomework.slice(end)}`;
}

function archiveStatusLabel(item) {
  if (item.status === 'completed') return '✅ выполнено';
  if (item.status === 'partial') return '⚠️ выполнено частично';
  return '❌ не выполнено';
}

function formatHomeworkArchiveReport(record) {
  const date = new Date(record.source_lesson_date).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'long' });
  const lines = ['📋 *Итог домашнего задания перед следующим уроком*', `👤 *Ученик:* ${record.student_name}`, `📚 *ДЗ после урока ${date}:* «${record.source_lesson_topic}»`];
  const add = (name, item) => {
    lines.push(`\n*${name}: ${item.percent}% — ${archiveStatusLabel(item)}*`);
    lines.push(`✅ Сделано: ${item.completed.length ? item.completed.join('; ') : 'ничего не отмечено'}`);
    lines.push(`⏳ Не сделано: ${item.missing.length ? item.missing.join('; ') : 'всё выполнено'}`);
  };
  if (record.children) {
    add('Арина', record.children.arina);
    add('Матвей', record.children.matvey);
  } else add(record.student_name, record.overall);
  lines.push('\nЭтот результат сохранён в архиве занятий для дальнейшей статистики.');
  return lines.join('\n');
}

module.exports = { buildHomeworkArchiveRecord, extractHomeworkArchive, appendHomeworkArchive, markLateSubmission, formatHomeworkArchiveReport };
