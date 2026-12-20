import { useCallback, useEffect, useRef, useState } from 'react';
import { SpeechLang } from '../types';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((e: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstance;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function getLanguageDisplayName(code: SpeechLang): string {
  if (code === 'kn-IN') return 'Kannada';
  if (code === 'hi-IN') return 'Hindi';
  return 'English';
}

export interface UseVoiceRecognitionOptions {
  speechLang: SpeechLang;
  onFinalTranscript: (transcript: string) => void;
  continuous?: boolean;
}

export function useVoiceRecognition({
  speechLang,
  onFinalTranscript,
  continuous = true,
}: UseVoiceRecognitionOptions) {
  const [isSupported] = useState(() => Boolean(getSpeechRecognitionCtor()));
  const [isListening, setIsListening] = useState(false);
  const [interimText, setInterimText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const callbackRef = useRef(onFinalTranscript);
  const speechLangRef = useRef(speechLang);
  const lastInterimRef = useRef('');
  const emittedFinalIndicesRef = useRef<Set<number>>(new Set());
  const emittedAnyFinalRef = useRef(false);
  const isListeningRef = useRef(false);

  callbackRef.current = onFinalTranscript;
  speechLangRef.current = speechLang;

  const flushPendingInterim = useCallback(() => {
    const pending = lastInterimRef.current.trim();
    lastInterimRef.current = '';
    setInterimText('');
    if (pending && !emittedAnyFinalRef.current) {
      callbackRef.current(pending);
    }
  }, []);

  const stopListening = useCallback(() => {
    const active = recognitionRef.current;
    // Flush any spoken phrase that had not yet been marked final before clearing
    flushPendingInterim();
    recognitionRef.current = null;
    isListeningRef.current = false;
    setIsListening(false);
    if (active) {
      try {
        active.stop();
      } catch {
        try {
          active.abort();
        } catch {
          // Ignore already-stopped state
        }
      }
    }
  }, [flushPendingInterim]);

  const startListening = useCallback(
    (langOverride?: SpeechLang) => {
      const targetLang = langOverride ?? speechLangRef.current;
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        setError(
          'Voice typing is not supported in this browser. Please use Google Chrome or Microsoft Edge, or type your list below.'
        );
        return;
      }

      if (typeof window !== 'undefined' && !window.isSecureContext) {
        setError(
          'Voice typing requires a secure HTTPS connection. Please open the site over https:// or type your list below.'
        );
        return;
      }

      setError(null);
      setInterimText('');
      lastInterimRef.current = '';
      emittedFinalIndicesRef.current = new Set();
      emittedAnyFinalRef.current = false;

      // Detach and abort any previous instance first so its async onend/onerror cannot clobber the new session
      const previous = recognitionRef.current;
      recognitionRef.current = null;
      if (previous) {
        try {
          previous.abort();
        } catch {
          // Ignore abort errors
        }
      }

      const recognition = new Ctor();
      recognition.lang = targetLang;
      recognition.continuous = continuous;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;

      recognitionRef.current = recognition;

      recognition.onstart = () => {
        if (recognitionRef.current !== recognition) return;
        isListeningRef.current = true;
        setIsListening(true);
      };

      recognition.onresult = (event: SpeechRecognitionEventLike) => {
        if (recognitionRef.current !== recognition) return;

        let interim = '';
        let finalChunk = '';
        const startIdx = Math.max(0, event.resultIndex || 0);

        for (let i = startIdx; i < event.results.length; i++) {
          const res = event.results[i];
          const text = (res?.[0]?.transcript ?? '').trim();
          if (!text) continue;

          if (res.isFinal) {
            if (!emittedFinalIndicesRef.current.has(i)) {
              emittedFinalIndicesRef.current.add(i);
              finalChunk += (finalChunk ? ' ' : '') + text;
            }
          } else {
            interim += (interim ? ' ' : '') + text;
          }
        }

        if (finalChunk.trim()) {
          emittedAnyFinalRef.current = true;
          lastInterimRef.current = '';
          setInterimText(interim);
          callbackRef.current(finalChunk.trim());
        } else {
          lastInterimRef.current = interim;
          setInterimText(interim);
        }
      };

      recognition.onerror = (event: SpeechRecognitionErrorEventLike) => {
        if (recognitionRef.current !== recognition) return;

        const code = event.error || '';
        if (code === 'aborted') {
          return;
        }

        flushPendingInterim();
        recognitionRef.current = null;
        isListeningRef.current = false;
        setIsListening(false);

        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setError(
            'Microphone access is blocked. Click the lock/site icon in your browser address bar, allow Microphone permission, and tap Voice Typing again.'
          );
        } else if (code === 'no-speech') {
          setError(
            'No speech detected. Tap Voice Typing and speak clearly into your microphone.'
          );
        } else if (code === 'audio-capture') {
          setError(
            'No working microphone was found on this device. Please connect a mic or type your list below.'
          );
        } else if (code === 'language-not-supported') {
          setError(
            `${getLanguageDisplayName(targetLang)} voice typing is not supported by this browser. Try switching to EN (English) or using Google Chrome.`
          );
        } else if (code === 'network') {
          setError(
            'Browser speech service could not connect (common on some Edge/network setups). Try Google Chrome, switch language to EN, or type/upload your list.'
          );
        } else {
          setError(
            `Voice typing stopped (${code || 'unknown error'}). Please tap Voice Typing to retry.`
          );
        }
      };

      recognition.onend = () => {
        if (recognitionRef.current !== recognition) return;
        flushPendingInterim();
        recognitionRef.current = null;
        isListeningRef.current = false;
        setIsListening(false);
      };

      try {
        recognition.start();
      } catch (err) {
        if (recognitionRef.current === recognition) {
          recognitionRef.current = null;
        }
        isListeningRef.current = false;
        setIsListening(false);
        const msg = err instanceof Error ? err.message : '';
        if (msg.toLowerCase().includes('already started')) {
          setError('Microphone is busy. Please wait a second and tap Voice Typing again.');
        } else {
          setError('Could not start microphone. Please allow mic permission and retry.');
        }
      }
    },
    [continuous, flushPendingInterim]
  );

  // If the user switches language while actively listening, seamlessly restart with the new language
  useEffect(() => {
    if (isListeningRef.current && recognitionRef.current) {
      startListening(speechLang);
    }
  }, [speechLang, startListening]);

  useEffect(() => {
    return () => {
      const active = recognitionRef.current;
      recognitionRef.current = null;
      isListeningRef.current = false;
      if (active) {
        try {
          active.abort();
        } catch {
          // Ignore cleanup errors
        }
      }
    };
  }, []);

  return {
    isSupported,
    isListening,
    interimText,
    error,
    clearError: () => setError(null),
    startListening: () => startListening(),
    stopListening,
    toggleListening: () => {
      if (isListeningRef.current) stopListening();
      else startListening();
    },
  };
}
