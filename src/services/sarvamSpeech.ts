import { voiceIssues, type SpeechPreferences, type VoiceIssue } from '../../shared/voice';
import type { AudioMeterSnapshot } from './liveConversationEngine';

// Keep a sentence intact when possible. A long OCR line still has a hard limit.
export function segments(text: string) {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > 480) {
    const prefix = rest.slice(0, 480);
    const boundaries = Array.from(prefix.matchAll(/[.!?]["')]*\s+/g));
    // Start long answers at the first useful pause while buffering the next group.
    const end = parts.length ? boundaries.at(-1) : boundaries.find(m => m.index! >= 55) ?? boundaries.at(-1);
    let cut = end ? end.index! + end[0].length : prefix.lastIndexOf(' ');
    if (cut < 1) cut = /[\uD800-\uDBFF]$/.test(prefix) ? 479 : 480;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

let context: AudioContext | undefined;
let meter: AnalyserNode | undefined;
let samples = new Float32Array(0);
let spectrum = new Uint8Array(0);
const signal: AudioMeterSnapshot = { rms: 0, bands: Array(24).fill(0), isTrackLive: true };

export function prepareVoiceAudio() {
  if (typeof window === 'undefined' || !window.AudioContext) return;
  try {
    context ??= new window.AudioContext({ latencyHint: 'interactive' });
    if (context.state === 'suspended') void context.resume().catch(() => {});
  } catch { /* Plain HTML audio is still available. */ }
}

export function outputMeter() {
  if (!meter || context?.state !== 'running') return null;
  meter.getFloatTimeDomainData(samples);
  meter.getByteFrequencyData(spectrum);
  let power = 0;
  for (const x of samples) power += x * x;
  signal.rms = Math.sqrt(power / samples.length);
  for (let i = 0; i < 24; i++) signal.bands[i] = spectrum[i * 3] / 255;
  return signal;
}

function event(target: EventTarget, name: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const clear = () => {
      target.removeEventListener(name, ok);
      target.removeEventListener('error', fail);
      signal.removeEventListener('abort', fail);
    };
    const ok = () => { clear(); resolve(); };
    const fail = () => { clear(); reject(Error('Audio interrupted')); };
    if (signal.aborted) return fail();
    target.addEventListener(name, ok);
    target.addEventListener('error', fail);
    signal.addEventListener('abort', fail);
  });
}

async function pump(source: MediaSource, response: Response, signal: AbortSignal) {
  const buffer = source.addSourceBuffer('audio/mpeg');
  const reader = response.body!.getReader();
  let first = true;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    if (first) { markVoice('first-byte'); first = false; }
    signal.throwIfAborted();
    buffer.appendBuffer(value.slice());
    await event(buffer, 'updateend', signal);
  }
  if (first) throw Error('Empty speech');
  source.endOfStream();
}

// Bounded timing marks contain no speech, transcripts or personal identifiers.
export function markVoice(stage: string) {
  if (typeof performance === 'undefined' || !performance.mark) return;
  const name = 'zyon:' + stage;
  performance.clearMarks(name);
  performance.mark(name);
}

interface Hooks {
  start: () => void;
  blocked?: () => void;
  end: () => void;
  pause: () => void;
  resume: () => void;
  fallback: (remaining: string, issue: VoiceIssue) => void;
}

class VoiceRequestError extends Error {
  readonly issue: VoiceIssue;
  constructor(issue: VoiceIssue) {
    super(voiceIssues[issue]);
    this.issue = issue;
  }
}

export function playSarvam(text: string, prefs: SpeechPreferences, hooks: Hooks) {
  const abort = new AbortController();
  const { signal } = abort;
  const audio = new Audio();
  audio.preload = 'auto';
  audio.volume = prefs.speechVolume;
  const parts = segments(text);
  let node: MediaElementAudioSourceNode | undefined;
  let analyser: AnalyserNode | undefined;
  let paused = false, started = false, playedPart = false, index = 0;
  let currentUrl = '';
  let watchdog: number | undefined;
  let expire: (error: Error) => void;
  const timeout = new Promise<never>((_, reject) => { expire = reject; });
  function arm(ms = 7000) {
    window.clearTimeout(watchdog);
    if (!paused) watchdog = window.setTimeout(() => expire(new VoiceRequestError('timeout')), ms);
  }
  function reset() {
    window.clearTimeout(watchdog);
    audio.onplaying = audio.onwaiting = audio.ontimeupdate = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (currentUrl) URL.revokeObjectURL(currentUrl);
    currentUrl = '';
  }
  function stop() {
    if (signal.aborted) return;
    abort.abort();
    reset();
    node?.disconnect();
    analyser?.disconnect();
    if (meter === analyser) meter = undefined;
  }
  async function request(part: string) {
    markVoice('tts-request');
    const res = await fetch('/api/tts', {
      signal, method:'POST', cache:'no-store', redirect:'error', credentials:'same-origin',
      headers:{'Content-Type':'application/json','X-Zyon-Voice':'1'},
      body:JSON.stringify({text:part, speaker:prefs.sarvamSpeaker, language:prefs.sarvamLanguage, pace:prefs.sarvamRate}),
    }).catch(() => { throw new VoiceRequestError('api'); });
    if (!res.ok || !res.headers.get('content-type')?.startsWith('audio/mpeg')) {
      const reply = await res.json().catch(() => null);
      const issue = reply?.issue;
      throw new VoiceRequestError(typeof issue === 'string' && Object.hasOwn(voiceIssues, issue)
        ? issue as VoiceIssue : 'api');
    }
    return res;
  }
  async function run() {
    prepareVoiceAudio();
    let next: Promise<Response | Error> | undefined;
    for (; index < parts.length; index++) {
      playedPart = false;
      arm(15000);
      const response = await (next ?? request(parts[index]));
      next = undefined;
      signal.throwIfAborted();
      if (response instanceof Error) throw response;
      if (!node && context?.state === 'running') {
        analyser = context.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = .55;
        samples = new Float32Array(analyser.fftSize);
        spectrum = new Uint8Array(analyser.frequencyBinCount);
        node = context.createMediaElementSource(audio);
        node.connect(analyser).connect(context.destination);
      }
      audio.onplaying = () => {
        if (signal.aborted || paused) return;
        arm();
        if (playedPart) return;
        playedPart = true;
        meter = analyser;
        if (!started) { started = true; markVoice('playing'); hooks.start(); }
        // At most one following sentence group is in flight.
        if (!signal.aborted && parts[index+1]) next = request(parts[index+1]).catch(error => error);
      };
      audio.onwaiting = () => arm();
      audio.ontimeupdate = () => { if (audio.currentTime > 0) arm(); };
      const play = async (feed?: Promise<void>) => {
        arm();
        await Promise.all([event(audio, 'ended', signal), feed, audio.play()]);
      };
      const buffered = async (result: Response) => {
        const blob = await result.blob();
        signal.throwIfAborted();
        if (!blob.size) throw Error('Empty audio');
        markVoice('buffered');
        audio.src = currentUrl = URL.createObjectURL(blob);
        await play();
      };
      if (window.MediaSource?.isTypeSupported?.('audio/mpeg') && response.body) {
        // Some browsers advertise MP3 streaming but reject the source buffer.
        // Reuse the same MP3 as a normal file without a second synthesis call.
        const backup = response.clone();
        try {
          const media = new MediaSource();
          currentUrl = URL.createObjectURL(media);
          const opening = event(media, 'sourceopen', signal);
          audio.src = currentUrl;
          await play(opening.then(() => pump(media, response, signal)));
        } catch (error) {
          if (signal.aborted || playedPart || (error as Error)?.name === 'NotAllowedError') throw error;
          audio.pause();
          URL.revokeObjectURL(currentUrl);
          await buffered(backup);
        } finally {
          if (!backup.bodyUsed) void backup.body?.cancel().catch(() => {});
        }
      } else {
        await buffered(response);
      }
      reset();
    }
  }
  // The provider can stall before headers arrive, including on a prefetched part.
  void Promise.race([run(), timeout]).then(() => {
    if (signal.aborted) return;
    stop();
    hooks.end();
  }, (error) => {
    if (signal.aborted) return;
    // Autoplay policy is local. Keep the selected cloud speaker available
    // for the user's next gesture instead of starting a provider cooldown.
    if (!started && error?.name === 'NotAllowedError' && hooks.blocked) {
      stop();
      hooks.blocked();
      return;
    }
    const remaining = parts.slice(index + Number(playedPart)).join(' ');
    stop();
    hooks.fallback(remaining, error instanceof VoiceRequestError ? error.issue : 'playback');
  });
  return {
    stop,
    pause() {
      if (signal.aborted || !started || paused) return false;
      paused = true;
      audio.pause();
      window.clearTimeout(watchdog);
      hooks.pause();
      return true;
    },
    resume() {
      if (signal.aborted || !paused) return false;
      paused = false;
      prepareVoiceAudio();
      arm();
      void audio.play().catch(() => audio.dispatchEvent(new Event('error')));
      hooks.resume();
      return true;
    },
  };
}
