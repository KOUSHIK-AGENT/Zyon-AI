export const languages = ['en-IN', 'hi-IN', 'te-IN'] as const;
export type VoiceLanguage = typeof languages[number];
export const speakers = {
  'en-IN': { simran_en_customer: 'Simran · Conversational', shubh_enhi_ads: 'Shubh · Expressive' },
  'hi-IN': { aparna_hi_customer: 'Aparna · Conversational', shubh_hi_customer: 'Shubh · Conversational' },
  'te-IN': { ishita: 'Ishita · Bulbul v3', shubh: 'Shubh · Bulbul v3' },
};
export interface SpeechPreferences {
  speechProvider: 'sarvam' | 'browser';
  speechVolume: number;
  sarvamLanguage: VoiceLanguage;
  sarvamSpeaker: string;
  sarvamRate: number;
}
export const speechDefaults: SpeechPreferences = {
  speechProvider: 'sarvam', speechVolume: 1, sarvamLanguage: 'en-IN',
  sarvamSpeaker: 'simran_en_customer', sarvamRate: 1,
};

export function firstSpeaker(language: VoiceLanguage) {
  return Object.keys(speakers[language])[0];
}

export function speakerName(language: VoiceLanguage, speaker: string) {
  return Object.entries(speakers[language]).find(([id]) => id === speaker)?.[1].split(' · ')[0] ?? 'server voice';
}

// The server only returns these codes. Never display provider bodies or credentials.
export const voiceIssues = {
  key: 'Set SARVAM_API_KEY in the .env file beside package.json. Restart Zyon and refresh this page.',
  origin: 'Open Zyon from the localhost address printed by npm run dev.',
  auth: 'Sarvam rejected the key or denied access. Check SARVAM_API_KEY and your account’s speech access, then restart Zyon.',
  credit: 'Sarvam reported insufficient credit. Check the balance for this key.',
  limit: 'Speech requests are temporarily limited. Wait a minute and try again.',
  voice: 'Sarvam could not use this voice. Check the speaker, language and model settings.',
  network: 'Could not reach Sarvam. Check the server’s internet connection and try again.',
  timeout: 'Sarvam took too long to respond. Try again.',
  api: 'The speech server is unavailable. Run npm run dev in the Zyon folder and open the printed address.',
  playback: 'This browser could not play the audio. Allow sound for this site and try Preview again.',
  unavailable: 'Sarvam speech is temporarily unavailable. Try again shortly.',
} as const;
export type VoiceIssue = keyof typeof voiceIssues;

export function validSpeaker(language: VoiceLanguage, speaker: string, configured?: SpeechPreferences) {
  return Object.hasOwn(speakers[language], speaker) ||
    (configured?.sarvamLanguage === language && configured.sarvamSpeaker === speaker);
}
