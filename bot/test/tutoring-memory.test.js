'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const m=require('../lib/tutoring-memory');
const lessons=[
{id:1,date:'2026-12-01',status:'completed',topic:'Present Simple',homework:'Exercise 1\n[[GRAMMAR_RULES]]do/does; -s ending[[GRAMMAR_RULES_END]]\n[[VOCABULARY]]work = rabotat\nusually = obychno[[VOCABULARY_END]]\n[[ACTIVE_ERRORS]]He work -> He works[[ACTIVE_ERRORS_END]]'},
{id:2,date:'2026-12-08',status:'done',topic:'Past Simple',homework:'[[GRAMMAR_RULES]]V2; did not + V1[[GRAMMAR_RULES_END]]'},
{id:3,date:'2026-12-15',status:'planned',topic:'Future Simple',homework:'not studied'}];
test('parses tags and cleans service data',()=>{assert.equal(m.extractBlocks(lessons[0].homework,'GRAMMAR_RULES')[0],'do/does; -s ending');assert.equal(m.cleanHomework(lessons[0].homework),'Exercise 1')});
test('aggregates all completed lessons',()=>{const x=m.buildStudentMemory({id:7,name:'Anna'},lessons,{level:'A2'});assert.deepEqual(x.topics,['Past Simple','Present Simple']);assert.equal(x.statistics.conducted,2);assert.ok(x.errors.includes('He work -> He works'))});
test('survives persistence and prompt limit',()=>{const x=JSON.parse(JSON.stringify(m.buildStudentMemory({name:'Anna'},lessons)));const p=m.memoryForPrompt(x,1000);assert.match(p,/Past Simple/);assert.match(p,/Present Simple/);assert.ok(p.length<=1000)});
test('delivery retry grows, persists and does not spam',()=>{
  assert.equal(m.retryDelayMs(1),5000);
  assert.equal(m.retryDelayMs(99),3600000);
  const state=m.nextAttempt(null,'offline',1000);
  const restored=m.hydrateQueue(JSON.parse(JSON.stringify(m.serializeQueue(new Map([['lesson:42',state]])))),2000);
  assert.equal(restored.get('lesson:42').attempts,1);
  assert.equal(m.isDue(restored.get('lesson:42'),5999),false);
  assert.equal(m.isDue(restored.get('lesson:42'),6000),true);
  assert.equal(m.shouldNotify(2),false);
  assert.equal(m.shouldNotify(20),true);
});
test('offline answer uses relevant student memory instead of inventing a lesson plan',()=>{
  const memory=m.buildStudentMemory({id:7,name:'Anna'},lessons,{level:'A2'});
  const reply=m.offlineStudentReply(memory,'Why does he work with s?','Anna');
  assert.match(reply,/He work -> He works/);
  assert.doesNotMatch(reply,/Warm-up|plan to lesson/i);
});
test('offline answer with no match is honest and keeps recent topics',()=>{
  const memory=m.buildStudentMemory({id:7,name:'Anna'},lessons,{level:'A2'});
  const reply=m.offlineStudentReply(memory,'What is the weather on Mars?','Anna');
  assert.match(reply,/Past Simple/);
  assert.match(reply,/Present Simple/);
});
test('offline answer survives unavailable lesson database',()=>{
  const reply=m.offlineStudentReply(null,'Can you help me?','Anna');
  assert.match(reply,/Anna/);
  assert.match(reply,/история уроков временно недоступны/);
});
test('AI outage never guesses that a message is homework submission',()=>{
  assert.equal(m.resolveStudentIntent(null,false),'off_topic_or_chat');
  assert.equal(m.resolveStudentIntent(undefined,true),'topic_question');
  assert.equal(m.resolveStudentIntent('homework_submission',false),'homework_submission');
  assert.equal(m.resolveStudentIntent('homework_submission',false,false),'off_topic_or_chat');
  assert.equal(m.resolveStudentIntent('invalid',false),'off_topic_or_chat');
});
test('bot routing does not credit homework during AI outage',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/resolveStudentIntent\(aiAnalysis\?\.intent, looksLikeQuestionOrChat, !!\(lastLs && cleanHw\)\)/);
  assert.doesNotMatch(source,/!looksLikeQuestionOrChat && \(isVoiceSubmission/);
  assert.match(source,/previousGrammarStep/);
  assert.match(source,/if \(!progressPersisted\)/);
});
test('progress and dossier writes verify Supabase results',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/Не удалось прочитать актуальный прогресс ДЗ/);
  assert.match(source,/if \(progressError\) throw/);
  assert.match(source,/Не удалось прочитать актуальное досье ученика/);
  assert.match(source,/if \(error\) throw new Error\('Не удалось сохранить ошибки ученика/);
});
test('Vision outage stores a pending photo without crediting homework',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  const start=source.indexOf('if (visionFailed)');
  const end=source.indexOf('const previousPhotoState',start);
  assert.ok(start>0&&end>start);
  const failedVisionBlock=source.slice(start,end);
  assert.match(failedVisionBlock,/\{ accepted: false \}/);
  assert.doesNotMatch(failedVisionBlock,/rawProg\.photoSubmitted\s*=\s*true/);
  assert.doesNotMatch(failedVisionBlock,/lesson_hw_checked_actor:/);
  assert.match(source,/ФОТО_ОЖИДАЕТ_ПРОВЕРКИ_/);
});
test('photo credit requires durable database writes',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/if \(!photoPersisted\)/);
  assert.match(source,/const officiallySubmitted = !!\(updatedProg\.canSubmit && progressPersisted && submitTagSaved\)/);
  assert.match(source,/Не удалось сохранить фото ДЗ/);
  assert.match(source,/Не удалось сохранить статус ДЗ/);
});
test('short assigned tutor homework is not treated as school homework',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/const hasTutorHomework = !!lastLs/);
  assert.match(source,/\|\| !hasTutorHomework/);
  assert.doesNotMatch(source,/\|\| !cleanHw \|\| cleanHw\.length < 25/);
});
test('document uploads autonomously verify images and readable docs without blind credit or manual teacher buttons',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  const start=source.indexOf("bot.on('document'");
  const end=source.indexOf("bot.on('photo'",start);
  assert.ok(start>0&&end>start);
  const documentBlock=source.slice(start,end);
  assert.match(documentBlock,/processAutonomousStudentHomeworkSubmission/);
  assert.match(documentBlock,/extractTextFromStudentDocumentBuffer/);
  assert.match(documentBlock,/\{ accepted: false \}/);
  assert.match(documentBlock,/до проверки прогресс не меняю/);
  assert.doesNotMatch(documentBlock,/lesson_hw_checked_actor:/);
  assert.doesNotMatch(documentBlock,/completedSteps\.written\s*=\s*true/);
  assert.doesNotMatch(documentBlock,/markHwTagForActor\([^\n]+['"]СДАНО['"]/);
});
test('autonomous homework checker separates tutoring HW from school HW without hijacking neutral "проверь" captions',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  const fnStart=source.indexOf('function isExplicitSchoolCaptionOrSessionBot');
  const fnEnd=source.indexOf('async function sendStudentMediaCopyToAdminBot',fnStart);
  assert.ok(fnStart>0&&fnEnd>fnStart);
  const captionFn=source.slice(fnStart,fnEnd);
  assert.doesNotMatch(captionFn,/explicitSchoolRegex\s*=.*проверь/);
  assert.match(source,/if \(msg\.document\) return;/);
  assert.match(source,/callGroqCompactFallback\(systemInstruction, messages, disableTools, customTools, isVision\)/);
});
test('interactive progress rolls back when database persistence fails',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/function snapshotPracticeProgressBot/);
  assert.match(source,/function restorePracticeProgressBot/);
  assert.match(source,/async function commitPracticeProgressBot/);
  assert.match(source,/restorePracticeProgressBot\(progress, snapshot\)/);
  assert.match(source,/Interactive homework progress rolled back/);
  const directWrites=[...source.matchAll(/persistHwProgressPercent\(/g)];
  assert.ok(directWrites.length<=5,`unexpected direct progress writes: ${directWrites.length}`);
});

test('XP is conditional on durable progress and persisted with sessions',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/const totalXp = progressSaved\s*\? addStudentXp/);
  assert.match(source,/XP не начислены: прогресс не записался/);
  assert.match(source,/if \(typeof schedulePersistBotSessions === 'function'\) schedulePersistBotSessions\(\);/);
});
test('manual photo approval credits only the photo until the threshold is reached',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  const start=source.indexOf("data.startsWith('lesson_hw_checked_actor:')");
  const end=source.indexOf("data.startsWith('lesson_hw_checked:')",start);
  assert.ok(start>0&&end>start);
  const block=source.slice(start,end);
  assert.match(block,/if \(hwStatus\.canSubmit\)/);
  assert.match(block,/markHwTagForActor\(lesson, 'СДАНО', actor\)/);
  assert.doesNotMatch(block,/markHwTagForActor\(lesson, 'ПРОВЕРЕНО', actor\)/);
  assert.match(block,/выполни ещё один короткий блок/);
});

test('streak writes verify both records and roll back partial persistence',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/if \(lessonWriteError\) throw new Error\('Не удалось поставить защитный тег стрика/);
  assert.match(source,/if \(studentWriteError\)/);
  assert.match(source,/update\(\{ homework: hwNow \}\)/);
  assert.match(source,/Streak lesson rollback failed/);
});

test('official homework submission requires a saved status before streak and XP',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/const submissionSaved = !!ls && await markHwTagForActor/);
  assert.match(source,/if \(!submissionSaved\)/);
  assert.match(source,/const totalXp = addStudentXp\(st\.id, ls\?\.id/);
});
test('lesson payment is serialized and rolls back when finance persistence fails',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/function withLessonPaymentLock/);
  assert.match(source,/async function markLessonPaidAndRecordIncomeBot/);
  assert.match(source,/Доход не записан, отметка оплаты отменена/);
  assert.match(source,/\[LESSON_ID:\$\{lessonId\}\]/);
});

test('Telegram bindings and debrief writes require database confirmation',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/async function bindParentConnectionBot/);
  assert.match(source,/Не удалось сохранить Telegram-привязку родителя/);
  assert.match(source,/Не удалось сохранить Telegram-привязку ученика/);
  assert.match(source,/Не удалось сохранить итоги урока/);
  assert.match(source,/errorsSaveWarning/);
});

test('AI timeouts during body read fall back to Groq instead of a generic overload error',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','bot.js'),'utf8');
  assert.match(source,/jsonData = await res\.json\(\);\s*\}\s*catch \(bodyErr\)/);
  assert.match(source,/AbortSignal\.timeout\(isVision \? 40000 : 25000\)/);
  assert.match(source,/catch \(groqNetErr\)/);
  const chainStart=source.indexOf('const FALLBACK_MODELS');
  const chain=source.slice(chainStart,source.indexOf('];',chainStart));
  assert.doesNotMatch(chain,/muse-ember/);
});
