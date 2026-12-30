import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {serveSpeech, speechStatus} from '../server/services/sarvamTTSService.ts';
import {BRAND} from '../shared/brand.ts';
import {speechDefaults} from '../shared/voice.ts';
import {segments, playSarvam} from '../src/services/sarvamSpeech.ts';
import {configureSpeech, speakText, stopSpeaking, attemptAutoSpeak, previewSpeech, getVoiceNotice} from '../src/services/speech.ts';
import {wakeBlocked} from '../src/services/voiceInputPolicy.ts';
import {locateForMemory} from '../server/services/visionService.ts';

const realFetch = fetch;
let app, origin;
const fakeKey = 'isolated-test-credential';
before(async () => {
  for (const name in process.env) if (/^(SARVAM_|VERCEL|ZYON_PROTECTED_ORIGIN)/.test(name)) delete process.env[name];
  const api = express();
  api.use(express.json());
  api.post('/api/tts', serveSpeech);
  app = api.listen(0, '127.0.0.1');
  await once(app,'listening');
  origin = 'http://127.0.0.1:' + app.address().port;
  globalThis.fetch = () => { throw Error('Only local requests allowed'); };
});
after(async () => {
  globalThis.fetch = realFetch;
  app.closeAllConnections();
  await app[Symbol.asyncDispose]();
});
function post(data, headers={}, signal) {
  return realFetch(origin + '/api/tts', {method:'POST',signal,
    headers:{origin,'Content-Type':'application/json','X-Zyon-Voice':'1',...headers},body:JSON.stringify(data)});
}
const bytes = new Uint8Array([255,243,100,1,32,66,0,1]);
function provider(t, callback) {
  process.env.SARVAM_API_KEY = fakeKey;
  t.mock.method(globalThis, 'fetch', callback);
}
test('cloud route refuses missing keys, cross-site calls, public hosts and oversized or malformed requests', async () => {
  const good = {text:'Hello'};
  assert.equal((await post(good)).status,503);
  assert.equal((await post(good,{origin:'https://invalid.example'})).status,403);
  assert.equal((await post(good,{'X-Zyon-Voice':'0'})).status,403);
  assert.equal((await post(good,{'x-forwarded-for':'10.0.0.1'})).status,403);
  for(const body of [{text:' '},{text:'a'.repeat(1201)},{...good,pace:99},
    {...good,speaker:'unknown'},{...good,url:'test'},{...good,language:'XX'}]) {
    assert.equal((await post(body)).status,400);
  }
});
test('the voice status identifies a missing key without exposing it', () => {
  const req = {headers:{host:'localhost:3000'},socket:{remoteAddress:'127.0.0.1'}};
  assert.equal(speechStatus(req).issue,'key');
  assert.equal(speechStatus({...req,headers:{host:'untrusted.invalid'}}).issue,'origin');
});
test('Simran shorthand with legacy Bulbul v3 selects the working English voice', async t => {
  process.env.SARVAM_TTS_SPEAKER = 'Simran';
  process.env.SARVAM_TTS_MODEL = 'bulbul:v3';
  t.after(()=>{delete process.env.SARVAM_TTS_SPEAKER; delete process.env.SARVAM_TTS_MODEL;});
  let sent;
  provider(t,async (_,init)=>{
    sent=JSON.parse(init.body);
    return new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}});
  });
  const response = await post({text:'Voice check'});
  assert.equal(response.status,200);
  await response.arrayBuffer();
  assert.equal(sent.speaker,'simran_en_customer');
  assert.equal(sent.language_code,'en-IN');
  assert.equal(sent.model,'bulbul:v4-flash');
});
test('stream forwards the requested contract and starts before the final chunk', async t => {
  let complete;
  provider(t, async (url,opts) => {
    assert.equal(url,'https://api.sarvam.ai/text-to-speech/stream');
    assert.equal(opts.headers['api-subscription-key'],fakeKey);
    assert.deepEqual(JSON.parse(opts.body),{model:'bulbul:v4-flash',text:'Hey Zai-on',speaker:'simran_en_customer',
      language_code:'en-IN',pitch:0,pace:1,speech_sample_rate:24000,output_audio_codec:'mp3'});
    return new Response(new ReadableStream({start(c){
      c.enqueue(bytes);
      complete = () => {c.enqueue(bytes);c.close();};
    }}),{headers:{'Content-Type':'audio/mpeg'}});
  });
  const response = await post({text:'Hey Zyon'});
  assert.equal(response.status,200);
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  const reader = response.body.getReader();
  assert.deepEqual((await reader.read()).value,bytes);
  complete();
  assert.deepEqual((await reader.read()).value,bytes);
  assert.ok((await reader.read()).done);
});
test('the selected Telugu speaker uses its supported model and language',async t=>{
  let sent;
  provider(t,async (_,init)=>{
    sent=JSON.parse(init.body);
    return new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}});
  });
  const r=await post({text:'Test',language:'te-IN',speaker:'ishita',pace:1});
  assert.equal(r.status,200);
  assert.equal(sent.model,'bulbul:v3');
  assert.equal(sent.language_code,'te-IN');
  assert.equal(sent.speaker,'ishita');
});
test('only exact public phrases are reused, separated by pace and speaker', async t => {
  let calls = 0;
  provider(t, async () => {calls++;return new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}});});
  for(const [text,pace] of [[BRAND.camera,1],[BRAND.camera,1],[BRAND.camera,1.2],['Private note',1],['Private note',1]]) {
    const r = await post({text,pace});
    assert.equal(r.status,200);
    await r.arrayBuffer();
  }
  assert.equal(calls,4);
});
test('authentication, credit, rate limit, network and malformed audio errors are redacted', async t => {
  let status;
  provider(t, async () => {
    if (!status) throw Error(fakeKey);
    return Response.json({error:fakeKey},{status});
  });
  for(status of [401,402,429,500,200,0]){
    const r = await post({text:'Private turn'});
    assert.equal(r.status,status===429?429:502);
    const body = await r.text();
    assert.ok(!body.includes(fakeKey));
    assert.equal(JSON.parse(body).issue,({401:'auth',402:'credit',429:'limit',0:'network'})[status]??'unavailable');
  }
});
test('closing the downstream connection cancels upstream synthesis', async t => {
  let canceled;
  const stopped = new Promise(resolve => {canceled=resolve;});
  provider(t,async (_,options) => {
    options.signal.addEventListener('abort',canceled);
    return new Response(new ReadableStream({start(c){c.enqueue(bytes);}}),{headers:{'Content-Type':'audio/mpeg'}});
  });
  const ac = new AbortController();
  const r = await post({text:'Cancel this'}, {}, ac.signal);
  await r.body.getReader().read();
  ac.abort();
  await Promise.race([stopped,new Promise((_,reject) => setTimeout(()=>reject(Error('Cancellation timeout')),1800).unref())]);
});
test('long speech is ordered and bounded, public greetings stay together', () => {
  const text = 'One sentence. '.repeat(90).trim();
  assert.deepEqual(segments(BRAND.welcome),[BRAND.welcome]);
  assert.equal(segments(text).join(' '),text);
  assert.ok(segments(text).every(p=>p.length<=480&&p.endsWith('.')));
  assert.equal(segments('a'.repeat(4000)).join('').length,4000);
});
function playback(t) {
  const spoken=[],players=[];
  class Player extends EventTarget {
    constructor(){super();players.push(this);}
    async play(){this.onplaying?.();}
    pause(){}
    load(){}
    removeAttribute(){}
  }
  const synth = { cancel(){}, speak(u){spoken.push(u);u.onstart();} };
  const win = Object.assign(new EventTarget(),{speechSynthesis:synth,setTimeout,clearTimeout});
  Object.assign(globalThis,{window:win,Audio:Player,SpeechSynthesisUtterance:class {constructor(text){this.text=text;}}});
  configureSpeech(speechDefaults,true);
  t.after(()=>{
    stopSpeaking();
    configureSpeech(speechDefaults,false);
    delete globalThis.Audio;
    delete globalThis.window;
    delete globalThis.SpeechSynthesisUtterance;
  });
  return {spoken,players};
}
const tick = () => new Promise(resolve=>setImmediate(resolve));
test('a failed Simran preview reports the error without pretending the browser voice is Simran',async t=>{
  const {spoken,players}=playback(t);
  let rejected=true;
  const calls=t.mock.method(globalThis,'fetch',async()=>rejected
    ? Response.json({issue:'auth',error:fakeKey},{status:502})
    : new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}}));
  const preview=()=>previewSpeech(speechDefaults,()=>speakText('Voice check'));
  preview();
  await tick();
  assert.match(getVoiceNotice(),/rejected the key/);
  assert.ok(!getVoiceNotice().includes(fakeKey));
  assert.equal(spoken.length,0);
  assert.equal(wakeBlocked(),false);
  rejected=false;
  preview();
  await tick();
  assert.equal(calls.mock.callCount(),2);
  assert.match(getVoiceNotice(),/playback started with Simran/);
  players.at(-1).dispatchEvent(new Event('ended'));
  await tick();
  assert.equal(wakeBlocked(),false);
});

test('unsupported MP3 streaming retries the same audio as a file without a second request',async t=>{
  const {spoken,players}=playback(t);
  class IncompatibleMedia extends EventTarget {
    static isTypeSupported(){return true;}
    addSourceBuffer(){throw Error('Codec unavailable');}
  }
  window.MediaSource=globalThis.MediaSource=IncompatibleMedia;
  t.after(()=>{delete globalThis.MediaSource;});
  const create=URL.createObjectURL;
  t.mock.method(URL,'createObjectURL',input=>{
    if(input instanceof IncompatibleMedia){
      queueMicrotask(()=>input.dispatchEvent(new Event('sourceopen')));
      return 'blob:stream';
    }
    return create(input);
  });
  t.mock.method(Audio.prototype,'play',async function(){
    if(this.src!=='blob:stream')this.onplaying?.();
  });
  const calls=t.mock.method(globalThis,'fetch',async()=>new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}}));
  assert.equal(await attemptAutoSpeak('Voice check'),'started');
  assert.equal(calls.mock.callCount(),1);
  assert.equal(spoken.length,0);
  assert.notEqual(players[0].src,'blob:stream');
  players[0].dispatchEvent(new Event('ended'));
  await tick();
  assert.equal(wakeBlocked(),false);
});

test('a manual Sarvam preview bypasses the cooldown after a rejected automatic greeting',async t=>{
  const {spoken,players}=playback(t);
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>++calls===1
    ? Response.json({issue:'network'},{status:502})
    : new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}}));
  speakText('First welcome');
  await tick();
  assert.equal(spoken.length,1);
  assert.match(getVoiceNotice(),/reach Sarvam/);
  spoken[0].onend();
  previewSpeech(speechDefaults,()=>speakText('Simran'));
  await tick();
  assert.equal(calls,2);
  assert.equal(spoken.length,1);
  assert.match(getVoiceNotice(),/Simran/);
  players.at(-1).dispatchEvent(new Event('ended'));
  await tick();
});
test('browser-only choice sends no cloud request and blocked autoplay can be retried', async t => {
  const {spoken}=playback(t);
  configureSpeech({...speechDefaults,speechProvider:'browser'},true);
  const spy=t.mock.method(globalThis,'fetch',async()=>{throw Error('not allowed');});
  assert.equal(await attemptAutoSpeak(BRAND.welcome),'started');
  assert.equal(spy.mock.callCount(),0);
  spoken[0].onend();
  window.speechSynthesis.speak = u=>u.onerror();
  assert.equal(await attemptAutoSpeak(BRAND.returning),'blocked');
  assert.ok(!wakeBlocked());
});
test('a blocked autoplay keeps Sarvam available on the very next click', async t => {
  const {spoken,players} = playback(t);
  provider(t,async()=>new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}}));
  const play = Audio.prototype.play;
  Audio.prototype.play = async () => { throw new DOMException('Requires a gesture','NotAllowedError'); };
  assert.equal(await attemptAutoSpeak(BRAND.welcome),'blocked');
  assert.equal(wakeBlocked(),false);
  Audio.prototype.play = play;
  assert.equal(await attemptAutoSpeak(BRAND.welcome),'started');
  assert.equal(players.length,2);
  assert.equal(spoken.length,0);
  players.at(-1).dispatchEvent(new Event('ended'));
  await tick();
  assert.equal(wakeBlocked(),false);
});

test('provider rejection switches to browser once and keeps wake blocked during the introduction', async t => {
  const {spoken}=playback(t);
  provider(t,async()=>new Response(null,{status:401}));
  speakText(BRAND.welcome);
  assert.ok(wakeBlocked());
  await tick();
  assert.equal(spoken.length,1);
  assert.match(spoken[0].text,/^Hi, I'm Zai-on\./);
  assert.ok(spoken[0].text.endsWith("Say 'Open camera' for assistance, or say 'Stop' to stop me."));
  spoken[0].onend();
  assert.ok(!wakeBlocked());
});
test('buffered audio supports pause, resume and stop and suppresses late fallback after cancellation', async t => {
  const {spoken,players}=playback(t);
  provider(t,async()=>new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}}));
  const log=[];
  const handle=playSarvam('Hello',speechDefaults,{start:()=>log.push('start'),end:()=>log.push('end'),
    pause:()=>log.push('pause'),resume:()=>log.push('resume'),fallback:()=>log.push('fallback')});
  await tick();
  assert.ok(handle.pause());
  assert.ok(handle.resume());
  handle.stop();
  players[0].dispatchEvent(new Event('ended'));
  await tick();
  assert.deepEqual(log,['start','pause','resume']);
  assert.deepEqual(spoken,[]);
});
test('a failure during speech never repeats the already started segment', async t => {
  const {players}=playback(t);
  provider(t,async()=>new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}}));
  const message='First sentence with some words. '.repeat(22).trim();
  const remaining=[];
  playSarvam(message,speechDefaults,{start(){},end(){},pause(){},resume(){},fallback:s=>remaining.push(s)});
  await tick();
  players[0].dispatchEvent(new Event('error'));
  await tick();
  assert.deepEqual(remaining,[segments(message).slice(1).join(' ')]);
});
test('a final segment playback interruption leaves the next reply on Sarvam', async t => {
  const {spoken,players}=playback(t);
  provider(t,async()=>new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}}));
  speakText('Interrupted message');
  await tick();
  players[0].dispatchEvent(new Event('error'));
  await tick();
  assert.equal(wakeBlocked(),false);
  speakText('Next message');
  await tick();
  assert.equal(players.length,2);
  assert.equal(spoken.length,0);
});
test('a new turn aborts an old speech request before any delayed audio can start', async t => {
  const {spoken}=playback(t);
  let signal;
  provider(t,(_,options)=>new Promise((_,reject)=>{
    signal=options.signal;
    signal.addEventListener('abort',()=>reject(Error('cancelled')));
  }));
  speakText('Old message');
  const first=signal;
  speakText('New message');
  assert.ok(first.aborted);
  stopSpeaking();
  await tick();
  assert.ok(signal.aborted);
  assert.deepEqual(spoken,[]);
  assert.ok(!wakeBlocked());
});
test('location consent needs visible evidence and never uses the command as an observation',async t=>{
  process.env.AICREDITS_API_KEY='isolated-test';
  let result={visible:false};
  provider(t,async()=>Response.json({choices:[{message:{content:JSON.stringify(result)}}]}));
  const locate=()=>locateForMemory('Remember where I kept my bottle.','a'.repeat(60));
  assert.equal(await locate(),null);
  result={visible:true,objectLabel:'bottle',locationHint:'beside the desk',description:'A bottle is beside the desk.'};
  assert.equal((await locate()).source,'ai_observed');
});
test('instance quota stops excessive synthesis',async t=>{
  provider(t,async()=>new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}}));
  let status;
  for(let i=0;i<15;i++){
    const response=await post({text:'x'.repeat(1200)});
    status=response.status;
    await response.arrayBuffer();
    if(status===429)break;
  }
  assert.equal(status,429);
});
