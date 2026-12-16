'use strict';
const MAX_DELAY_MS=60*60*1000;
function retryDelayMs(attempts){const n=Math.max(1,Number(attempts)||1);return Math.min(MAX_DELAY_MS,5000*(2**Math.min(n-1,10)))}
function nextAttempt(previous,error,now=Date.now()){const attempts=Math.max(0,Number(previous?.attempts)||0)+1;return{attempts,lastAttemptAt:now,nextAttemptAt:now+retryDelayMs(attempts),lastError:String(error||previous?.lastError||'').slice(0,500)}}
function isDue(state,now=Date.now()){return !state||!state.nextAttemptAt||Number(state.nextAttemptAt)<=now}
function serializeQueue(map,maxEntries=500){return Object.fromEntries(Array.from(map.entries()).slice(-maxEntries))}
function hydrateQueue(value,now=Date.now()){const map=new Map();if(!value||typeof value!=='object')return map;for(const [key,state] of Object.entries(value)){if(!state||typeof state!=='object')continue;map.set(String(key),{attempts:Math.max(0,Number(state.attempts)||0),lastAttemptAt:Number(state.lastAttemptAt)||0,nextAttemptAt:Math.min(Number(state.nextAttemptAt)||now,now+MAX_DELAY_MS),lastError:String(state.lastError||'').slice(0,500)})}return map}
function shouldNotify(attempts){return[1,5,20].includes(Number(attempts))||(Number(attempts)>20&&Number(attempts)%24===0)}
module.exports={hydrateQueue,isDue,nextAttempt,retryDelayMs,serializeQueue,shouldNotify};
