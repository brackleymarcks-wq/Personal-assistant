'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const q=require('../lib/delivery-queue');
test('retry delay grows and caps at one hour',()=>{assert.equal(q.retryDelayMs(1),5000);assert.equal(q.retryDelayMs(2),10000);assert.equal(q.retryDelayMs(99),3600000)});
test('failure state survives restart',()=>{const state=q.nextAttempt(null,'offline',1000),saved=q.serializeQueue(new Map([['lesson:42',state]])),restored=q.hydrateQueue(JSON.parse(JSON.stringify(saved)),2000);assert.equal(restored.get('lesson:42').attempts,1);assert.equal(restored.get('lesson:42').lastError,'offline');assert.equal(q.isDue(restored.get('lesson:42'),5999),false);assert.equal(q.isDue(restored.get('lesson:42'),6000),true)});
test('notifications are sparse',()=>{assert.equal(q.shouldNotify(1),true);assert.equal(q.shouldNotify(2),false);assert.equal(q.shouldNotify(5),true);assert.equal(q.shouldNotify(20),true);assert.equal(q.shouldNotify(24),true)});
