import { useCallback, useEffect, useRef, useState } from 'react';

// The Web Speech API is still vendor-prefixed in some browsers and is not
// included in every TypeScript DOM library.
interface SpeechRecognitionAlternative {
  readonly transcript: string;
}

interface SpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionResultList {
  readonly length: number;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionEvent extends Event {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultList;
}

interface SpeechRecognitionErrorEvent extends Event {
  readonly error: string;
  readonly message?: string;
}

interface SpeechRecognitionInstance extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null;
  onstart: (() => void) | null;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstance;

function getSpeechRecognition(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const speechWindow = window as Window & {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition ?? null;
}

function recognitionErrorMessage(error: string, detail?: string): string {
  if (error === 'not-allowed' || error === 'service-not-allowed') {
    return 'Microphone access was denied. Allow microphone access in the browser and try again.';
  }
  if (error === 'audio-capture') return 'No working microphone was found.';
  if (error === 'network') return 'Voice recognition could not reach the browser speech service.';
  if (error === 'no-speech') return 'No speech was detected. Try again when you are ready.';
  return detail?.trim() || `Voice recognition stopped with an error (${error}).`;
}

export type VoiceInputStatus = 'idle' | 'requesting' | 'listening' | 'error';

interface UseVoiceInputOptions {
  onFinalTranscript: (text: string) => void;
  maxDurationMs?: number;
}

export function useVoiceInput({ onFinalTranscript, maxDurationMs = 60_000 }: UseVoiceInputOptions) {
  const [status, setStatus] = useState<VoiceInputStatus>('idle');
  const [interimText, setInterimText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const generationRef = useRef(0);
  const durationTimerRef = useRef<number | null>(null);
  const stopFallbackTimerRef = useRef<number | null>(null);
  const onFinalTranscriptRef = useRef(onFinalTranscript);
  onFinalTranscriptRef.current = onFinalTranscript;

  const isSupported = getSpeechRecognition() !== null;
  const isSecureContext = typeof window !== 'undefined' && window.isSecureContext === true;
  const isActive = status === 'requesting' || status === 'listening';

  const clearTimers = useCallback(() => {
    if (durationTimerRef.current !== null) {
      window.clearTimeout(durationTimerRef.current);
      durationTimerRef.current = null;
    }
    if (stopFallbackTimerRef.current !== null) {
      window.clearTimeout(stopFallbackTimerRef.current);
      stopFallbackTimerRef.current = null;
    }
  }, []);

  // Abort invalidates the instance before asking the browser to stop it. Some
  // implementations emit result/end callbacks after abort(); the generation
  // check below makes those callbacks harmless.
  const abort = useCallback(() => {
    generationRef.current += 1;
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    clearTimers();
    setInterimText('');
    setStatus('idle');
    if (recognition) {
      try {
        recognition.abort();
      } catch {
        // The browser may already have ended the instance.
      }
    }
  }, [clearTimers]);

  const stop = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    if (status === 'requesting') {
      abort();
      return;
    }
    clearTimers();
    const generation = generationRef.current;
    stopFallbackTimerRef.current = window.setTimeout(() => {
      if (recognitionRef.current === recognition && generationRef.current === generation) abort();
    }, 1_500);
    try {
      // A deliberate stop lets the browser publish any final result it already
      // recognized. External cancellation paths use abort() instead.
      recognition.stop();
    } catch {
      abort();
    }
  }, [abort, clearTimers, status]);

  const start = useCallback(() => {
    if (recognitionRef.current) return;
    const Recognition = getSpeechRecognition();
    if (!Recognition || typeof window === 'undefined' || !window.isSecureContext) {
      setStatus('error');
      setError(typeof window !== 'undefined' && !window.isSecureContext
        ? 'Voice input requires a secure HTTPS connection.'
        : 'Voice input is not available in this browser.');
      return;
    }

    let recognition: SpeechRecognitionInstance;
    try {
      recognition = new Recognition();
    } catch (constructorError) {
      setStatus('error');
      setError(constructorError instanceof Error
        ? `Could not create voice input: ${constructorError.message}`
        : 'Could not create voice input.');
      return;
    }
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    recognitionRef.current = recognition;
    const committedResultIndexes = new Set<number>();

    const isCurrent = () => (
      recognitionRef.current === recognition && generationRef.current === generation
    );

    const fail = (message: string) => {
      if (!isCurrent()) return;
      generationRef.current += 1;
      recognitionRef.current = null;
      clearTimers();
      setInterimText('');
      setError(message);
      setStatus('error');
      try {
        recognition.abort();
      } catch {
        // The recognition service may already have stopped.
      }
    };

    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-US';

    recognition.onstart = () => {
      if (!isCurrent()) return;
      setStatus('listening');
      durationTimerRef.current = window.setTimeout(() => {
        fail('Dictation stopped after 60 seconds. Review the draft before sending.');
      }, maxDurationMs);
    };

    recognition.onresult = (event: SpeechRecognitionEvent) => {
      if (!isCurrent()) return;
      const finalParts: string[] = [];
      let interim = '';

      for (let index = 0; index < event.results.length; index += 1) {
        const result = event.results[index];
        const text = result[0]?.transcript ?? '';
        if (result.isFinal) {
          if (!committedResultIndexes.has(index)) {
            committedResultIndexes.add(index);
            if (text.trim()) finalParts.push(text.trim());
          }
        } else {
          interim += text;
        }
      }

      setInterimText(interim.trim());
      if (finalParts.length > 0) onFinalTranscriptRef.current(finalParts.join(' '));
    };

    recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
      if (!isCurrent()) return;
      fail(recognitionErrorMessage(event.error, event.message));
    };

    recognition.onend = () => {
      if (!isCurrent()) return;
      recognitionRef.current = null;
      clearTimers();
      setInterimText('');
      setStatus('idle');
    };

    setError(null);
    setInterimText('');
    setStatus('requesting');
    try {
      recognition.start();
    } catch (startError) {
      fail(startError instanceof Error
        ? `Could not start voice input: ${startError.message}`
        : 'Could not start voice input.');
    }
  }, [clearTimers, maxDurationMs]);

  const toggle = useCallback(() => {
    if (status === 'requesting') abort();
    else if (recognitionRef.current) stop();
    else start();
  }, [status, abort, start, stop]);

  const clearError = useCallback(() => {
    setError(null);
    setStatus(current => current === 'error' ? 'idle' : current);
  }, []);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) abort();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      abort();
    };
  }, [abort]);

  return {
    status,
    isActive,
    isListening: status === 'listening',
    isSupported,
    isSecureContext,
    interimText,
    error,
    toggle,
    start,
    stop,
    abort,
    clearError,
  };
}
