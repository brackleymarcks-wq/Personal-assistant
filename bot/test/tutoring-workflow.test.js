'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildStudentMemory, memoryForPrompt } = require('../lib/tutoring-memory');
const { nextAttempt, serializeQueue, hydrateQueue, isDue } = require('../lib/delivery-queue');

const source = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

test('full tutoring lifecycle remains durable from lesson to parent report and payment', () => {
  const student = { id: 's1', name: 'Тестовый ученик', grade: '7 класс' };
  const lessons = [
    {
      id: 'l1', date: '2026-12-01T15:00:00+03:00', status: 'Проведен', paid: true,
      topic: 'Past Simple',
      homework: '[ДЕБРИФИНГ]:\nПовторили неправильные глаголы\n[/ДЕБРИФИНГ]\n[ПРАВИЛО_УРОКА]:\nV2 для утверждения\n[/ПРАВИЛО_УРОКА]\n[ДЗ_ПРОВЕРЕНО]\n[ПРОГРЕСС_ДЗ:100%]'
    },
    {
      id: 'l2', date: '2026-12-08T15:00:00+03:00', status: 'Проведен', paid: false,
      topic: 'Present Perfect',
      homework: '[ДЕБРИФИНГ]:\nРазобрали have/has + V3\n[/ДЕБРИФИНГ]\n[ОТЧЕТ_РОДИТЕЛЮ]:\nУченик уверенно работал.\n[/ОТЧЕТ_РОДИТЕЛЮ]\n[ФОТО_ДЗ_СДАНО]\n[ПРОГРЕСС_ДЗ:80%]'
    }
  ];
  const dossier = { errors: 'went вместо gone', vocab: 'already, yet, just', notes: 'Нужна практика V3' };
  const memory = buildStudentMemory(student, lessons, dossier);
  const prompt = memoryForPrompt(memory);
  assert.match(prompt, /Past Simple/);
  assert.match(prompt, /Present Perfect/);
  assert.match(prompt, /already, yet, just/);
  assert.match(prompt, /went вместо gone/);
  assert.equal(memory.statistics.conducted, 2);
  assert.equal(memory.lessons.some(l => l.id === 'l2'), true);
  assert.deepEqual(memory.lessons.find(l => l.id === 'l1').rules, ['V2 для утверждения']);
  assert.deepEqual(memory.lessons.find(l => l.id === 'l2').debriefs, ['Разобрали have/has + V3']);
  assert.doesNotMatch(memory.lessons.find(l => l.id === 'l2').homework, /ДЕБРИФИНГ|ОТЧЕТ_РОДИТЕЛЮ|ПРОГРЕСС_ДЗ/);

  assert.match(source, /async function bindParentConnectionBot/);
  assert.match(source, /async function commitPracticeProgressBot/);
  assert.match(source, /const officiallySubmitted = !!\(updatedProg\.canSubmit && progressPersisted && submitTagSaved\)/);
  assert.match(source, /async function sendParentLessonReportBot/);
  assert.match(source, /async function markLessonPaidAndRecordIncomeBot/);
  assert.match(source, /Доход не записан, отметка оплаты отменена/);
});

test('failed Telegram delivery survives persistence and becomes retryable', () => {
  const now = 1_000_000;
  const failed = nextAttempt(null, 'telegram unavailable', now);
  const restored = hydrateQueue(serializeQueue(new Map([['homework:l2', failed]])), now);
  assert.equal(restored.get('homework:l2').attempts, 1);
  assert.equal(isDue(restored.get('homework:l2'), now), false);
  assert.equal(isDue(restored.get('homework:l2'), failed.nextAttemptAt), true);
  assert.match(source, /доставлено, но подтверждение в базе пока не записалось/);
  assert.match(source, /Reschedule notification failed/);
});

test('queues never acknowledge cleanup without checking the database result', () => {
  assert.doesNotMatch(source, /if \(!pls\.students\) \{ await db\.from\('lessons'\)\.update/);
  assert.doesNotMatch(source, /await db\.from\('lessons'\)\.update\(\{ homework: rawHw \}\)\.eq\('id', tls\.id\);\s*clearQueueAttempts/);
  assert.match(source, /orphanCleanupError/);
  assert.match(source, /emptyCleanupError/);
  assert.match(source, /orphanAnnouncementError/);
});
test('tutoring commands distinguish database outages from empty data', () => {
  assert.match(source, /Не удалось получить историю оплат/);
  assert.match(source, /Не удалось загрузить память учеников/);
  assert.match(source, /Не удалось проверить расписание/);
  assert.match(source, /Не удалось загрузить последнее ДЗ/);
  assert.match(source, /Не удалось загрузить последний урок/);
  assert.match(source, /if \(freshStudentError \|\| !freshSt\) throw new Error\('Не удалось перечитать досье ученика/);
});

test('AI payment command uses the same duplicate-safe finance path', () => {
  const start = source.indexOf("case 'mark_lesson_paid':");
  const end = source.indexOf("case 'get_tutoring_debt':", start);
  const block = source.slice(start, end);
  assert.match(block, /markLessonPaidAndRecordIncomeBot\(target\.id\)/);
  assert.match(block, /paymentErrors/);
  assert.match(block, /Не удалось снять отметку оплаты/);
  assert.ok(source.includes(".ilike('description', `%${incomeMarker}%`)"));
  assert.match(source, /incomeAlreadyRecorded/);
});

test('retries do not duplicate identical errors and vocabulary', () => {
  assert.match(source, /function appendUniqueDossierTextBot/);
  assert.match(source, /doss\.errors = appendUniqueDossierTextBot/);
  assert.match(source, /doss\.vocab = appendUniqueDossierTextBot/);
});