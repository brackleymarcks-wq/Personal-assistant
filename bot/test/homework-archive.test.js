'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildHomeworkArchiveRecord, extractHomeworkArchive, appendHomeworkArchive,
  markLateSubmission, formatHomeworkArchiveReport
} = require('../lib/homework-archive');

const student = { id: 's1', name: 'Арина и Матвей' };
const sourceLesson = { id: 'old', date: '2026-12-14T15:00:00+03:00', topic: 'Present Perfect' };
const nextLesson = { id: 'next', date: '2026-12-18T15:00:00+03:00' };

test('archives separate immutable snapshots for a group', () => {
  const summary = {
    pct: 50, canSubmit: false, doneList: [], leftList: [],
    arinaSummary: { pct: 100, canSubmit: true, hasNotebookPhoto: true, doneList: ['слова'], leftList: [] },
    matveySummary: { pct: 0, canSubmit: false, hasNotebookPhoto: false, doneList: [], leftList: ['слова'] }
  };
  const record = buildHomeworkArchiveRecord({ student, sourceLesson, nextLesson, summary, closedAt: '2026-12-18T11:00:00Z' });
  assert.equal(record.children.arina.status, 'completed');
  assert.equal(record.children.matvey.status, 'missed');
  const stored = appendHomeworkArchive('Текст ДЗ', record);
  assert.deepEqual(extractHomeworkArchive(stored), record);
  assert.equal(appendHomeworkArchive(stored, { bad: true }), stored);
  assert.match(formatHomeworkArchiveReport(record), /Арина: 100%/);
  assert.match(formatHomeworkArchiveReport(record), /Матвей: 0%/);
});

test('late submission keeps original percentage and only adds timestamp', () => {
  const record = buildHomeworkArchiveRecord({
    student: { id: 's2', name: 'Соня' }, sourceLesson, nextLesson,
    summary: { pct: 20, canSubmit: false, doneList: ['слова'], leftList: ['фото'] },
    closedAt: '2026-12-18T11:00:00Z'
  });
  const stored = appendHomeworkArchive('ДЗ', record);
  const late = markLateSubmission(stored, '2026-12-18T14:00:00Z');
  const parsed = extractHomeworkArchive(late);
  assert.equal(parsed.overall.percent, 20);
  assert.equal(parsed.late_submission_at, '2026-12-18T14:00:00Z');
  assert.equal(markLateSubmission(late, '2026-12-19T14:00:00Z'), late);
});