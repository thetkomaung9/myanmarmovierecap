import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Loader2,
  Mic,
  MicOff,
  PhoneOff,
  Radio,
  Send,
  Film,
  Square,
  Volume2,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { MovieRecapProject } from '../data/recapCatalog';
import {
  formatShortTime,
  getProjectSyncWindow,
  recalculateSmartSyncUnits,
} from '../utils/smartSyncEngine';

interface LiveVoiceStudioModalProps {
  isOpen: boolean;
  project: MovieRecapProject;
  onClose: () => void;
  onUpdateProject: (updated: MovieRecapProject) => void;
}

type LiveVoicePersona = 'Zephyr' | 'Kore' | 'Puck' | 'Charon' | 'Fenrir';
type DirectorMode = 'narrator_coach' | 'story_analyst' | 'live_interpreter';

interface TranscriptTurn {
  id: string;
  role: 'user' | 'model' | 'system';
  text: string;
  timestamp: string;
}

const VOICE_OPTIONS: Array<{
  id: LiveVoicePersona;
  label: string;
  tone: string;
}> = [
  { id: 'Zephyr', label: 'Zephyr', tone: 'Balanced Studio Director' },
  { id: 'Kore', label: 'Kore', tone: 'Warm Narrative Coach' },
  { id: 'Charon', label: 'Charon', tone: 'Deep Cinematic Baritone' },
  { id: 'Fenrir', label: 'Fenrir', tone: 'Dramatic Thriller Tone' },
  { id: 'Puck', label: 'Puck', tone: 'Fast-Paced Dynamic' },
];

const MODE_OPTIONS: Array<{
  id: DirectorMode;
  label: string;
  subtitle: string;
}> = [
  {
    id: 'narrator_coach',
    label: 'Burmese Narrator Coach',
    subtitle: 'Spoken မြန်မာနောက်ခံစကားပြော pacing & dramatic hook coaching',
  },
  {
    id: 'live_interpreter',
    label: 'Live EN → MM Interpreter',
    subtitle: 'Speak English recap lines & hear natural spoken Burmese translation',
  },
  {
    id: 'story_analyst',
    label: 'Story Context Analyst',
    subtitle: 'Character name consistency, plot state & timeline Q&A',
  },
];

// Manual 16-bit PCM little-endian encoder (Float32 -> base64 PCM 16kHz)
function float32ToPcm16Base64(float32Samples: Float32Array): string {
  const int16 = new Int16Array(float32Samples.length);
  for (let i = 0; i < float32Samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32Samples[i]));
    int16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return window.btoa(binary);
}

// Manual 16-bit PCM little-endian decoder (base64 PCM 24kHz -> Float32Array)
function pcm16Base64ToFloat32(base64: string): Float32Array {
  const binary = window.atob(base64);
  const byteLength = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 32768.0;
  }
  return float32;
}

function nowTimeStr(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

export const LiveVoiceStudioModal: React.FC<LiveVoiceStudioModalProps> = ({
  isOpen,
  project,
  onClose,
  onUpdateProject,
}) => {
  const [selectedVoice, setSelectedVoice] =
    useState<LiveVoicePersona>('Zephyr');
  const [directorMode, setDirectorMode] =
    useState<DirectorMode>('narrator_coach');
  const [selectedSegmentId, setSelectedSegmentId] = useState<number>(
    project.units[0]?.id || 1
  );

  const [connectionState, setConnectionState] = useState<
    'idle' | 'connecting' | 'connected' | 'error'
  >('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isMicMuted, setIsMicMuted] = useState<boolean>(false);
  const [isModelSpeaking, setIsModelSpeaking] = useState<boolean>(false);
  const [sessionSeconds, setSessionSeconds] = useState<number>(0);
  const [micLevel, setMicLevel] = useState<number>(0);
  const [outputLevel, setOutputLevel] = useState<number>(0);
  const [turns, setTurns] = useState<TranscriptTurn[]>([]);
  const [promptInput, setPromptInput] = useState<string>('');
  const [appliedTurnId, setAppliedTurnId] = useState<string | null>(null);

  // Refs for audio contexts, WebSocket, and gapless playback scheduling (to avoid stale closures)
  const wsRef = useRef<WebSocket | null>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourceNodesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const isMicMutedRef = useRef<boolean>(false);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    isMicMutedRef.current = isMicMuted;
  }, [isMicMuted]);

  useEffect(() => {
    if (project.units.length > 0) {
      setSelectedSegmentId(project.units[0].id);
    }
  }, [project.id]);

  // Session elapsed timer
  useEffect(() => {
    if (connectionState !== 'connected') {
      setSessionSeconds(0);
      return;
    }
    const interval = window.setInterval(() => {
      setSessionSeconds((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(interval);
  }, [connectionState]);

  // Auto-scroll transcript
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns]);

  const stopAllOutputPlayback = useCallback(() => {
    activeSourceNodesRef.current.forEach((src) => {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already stopped sources
      }
    });
    activeSourceNodesRef.current.clear();
    if (outputAudioCtxRef.current) {
      nextStartTimeRef.current = outputAudioCtxRef.current.currentTime;
    } else {
      nextStartTimeRef.current = 0;
    }
    setIsModelSpeaking(false);
    setOutputLevel(0);
  }, []);

  const cleanupLiveSession = useCallback(() => {
    stopAllOutputPlayback();

    if (processorRef.current) {
      try {
        processorRef.current.onaudioprocess = null;
        processorRef.current.disconnect();
      } catch {}
      processorRef.current = null;
    }

    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }

    if (inputAudioCtxRef.current) {
      inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
    }

    if (outputAudioCtxRef.current) {
      outputAudioCtxRef.current.close().catch(() => {});
      outputAudioCtxRef.current = null;
    }

    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {}
      wsRef.current = null;
    }

    setMicLevel(0);
    setOutputLevel(0);
    setIsModelSpeaking(false);
  }, [stopAllOutputPlayback]);

  useEffect(() => {
    if (!isOpen) {
      cleanupLiveSession();
      setConnectionState('idle');
    }
    return () => {
      cleanupLiveSession();
    };
  }, [isOpen, cleanupLiveSession]);

  // Schedule 24kHz PCM chunk for gapless playback
  const scheduleOutputPcmChunk = useCallback((base64Pcm: string) => {
    const outCtx = outputAudioCtxRef.current;
    if (!outCtx) return;

    const floatSamples = pcm16Base64ToFloat32(base64Pcm);
    if (floatSamples.length === 0) return;

    // Compute RMS output meter level
    let sumSq = 0;
    for (let i = 0; i < floatSamples.length; i += 8) {
      sumSq += floatSamples[i] * floatSamples[i];
    }
    const rms = Math.sqrt(sumSq / Math.max(1, floatSamples.length / 8));
    setOutputLevel(Math.min(100, Math.round(rms * 340)));

    const audioBuffer = outCtx.createBuffer(1, floatSamples.length, 24000);
    audioBuffer.getChannelData(0).set(floatSamples);

    const sourceNode = outCtx.createBufferSource();
    sourceNode.buffer = audioBuffer;
    sourceNode.connect(outCtx.destination);

    const now = outCtx.currentTime;
    const startTime = Math.max(now, nextStartTimeRef.current);
    nextStartTimeRef.current = startTime + audioBuffer.duration;

    activeSourceNodesRef.current.add(sourceNode);
    setIsModelSpeaking(true);

    sourceNode.onended = () => {
      activeSourceNodesRef.current.delete(sourceNode);
      if (activeSourceNodesRef.current.size === 0) {
        setIsModelSpeaking(false);
        setOutputLevel(0);
      }
    };

    sourceNode.start(startTime);
  }, []);

  const appendOrMergeTranscript = useCallback(
    (role: 'user' | 'model' | 'system', deltaText: string) => {
      const cleaned = deltaText.trim();
      if (!cleaned) return;

      setTurns((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.role === role && role !== 'system') {
          const updatedLast: TranscriptTurn = {
            ...last,
            text: `${last.text} ${cleaned}`.replace(/\s+/g, ' ').trim(),
          };
          return [...prev.slice(0, -1), updatedLast];
        }
        return [
          ...prev,
          {
            id: `turn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role,
            text: cleaned,
            timestamp: nowTimeStr(),
          },
        ];
      });
    },
    []
  );

  const startLiveVoiceSession = async () => {
    if (connectionState === 'connecting' || connectionState === 'connected') {
      return;
    }

    cleanupLiveSession();
    setErrorMessage(null);
    setConnectionState('connecting');

    try {
      // 1. Initialize 16kHz input AudioContext & 24kHz output AudioContext
      const inputAudioCtx = new AudioContext({ sampleRate: 16000 });
      const outputAudioCtx = new AudioContext({ sampleRate: 24000 });
      inputAudioCtxRef.current = inputAudioCtx;
      outputAudioCtxRef.current = outputAudioCtx;
      nextStartTimeRef.current = outputAudioCtx.currentTime;

      // 2. Request user microphone stream
      let micStream: MediaStream | null = null;
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            sampleRate: 16000,
            echoCancellation: true,
            noiseSuppression: true,
          },
        });
        mediaStreamRef.current = micStream;
      } catch {
        // Allow session to still connect in text-to-voice mode if microphone permission is unavailable
        setIsMicMuted(true);
        isMicMutedRef.current = true;
      }

      // 3. Connect WebSocket to /live on our Express + HTTP server
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const params = new URLSearchParams({
        voice: selectedVoice,
        mode: directorMode,
        projectTitle: project.englishTitle,
        myanmarTitle: project.myanmarTitle,
      });
      const wsUrl = `${proto}//${window.location.host}/live?${params.toString()}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        // Setup 16kHz PCM mic streaming once socket opens
        if (micStream && inputAudioCtxRef.current) {
          const source =
            inputAudioCtxRef.current.createMediaStreamSource(micStream);
          const processor = inputAudioCtxRef.current.createScriptProcessor(
            4096,
            1,
            1
          );
          processorRef.current = processor;

          source.connect(processor);
          processor.connect(inputAudioCtxRef.current.destination);

          processor.onaudioprocess = (e) => {
            if (isMicMutedRef.current) {
              setMicLevel(0);
              return;
            }
            const channelData = e.inputBuffer.getChannelData(0);
            let sumSq = 0;
            for (let i = 0; i < channelData.length; i += 8) {
              sumSq += channelData[i] * channelData[i];
            }
            const rms = Math.sqrt(sumSq / Math.max(1, channelData.length / 8));
            setMicLevel(Math.min(100, Math.round(rms * 380)));

            if (ws.readyState === WebSocket.OPEN) {
              const base64Audio = float32ToPcm16Base64(channelData);
              ws.send(JSON.stringify({ audio: base64Audio }));
            }
          };
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);

          if (msg.status === 'connected') {
            setConnectionState('connected');
            appendOrMergeTranscript(
              'system',
              `Connected to gemini-4-live (${msg.voiceName} voice · 16kHz Mic / 24kHz Audio). Speak into your microphone or send a segment below.`
            );

            // Send initial concise project story context to prime the Live session
            const activeUnit =
              project.units.find((u) => u.id === selectedSegmentId) ||
              project.units[0];
            if (ws.readyState === WebSocket.OPEN && activeUnit) {
              ws.send(
                JSON.stringify({
                  text: `Context loaded for movie "${project.englishTitle}" (${project.myanmarTitle}). Characters: ${project.storyContext.characters.join(', ')}. Active segment #${activeUnit.id}: "${activeUnit.source_text}". Greet the director briefly in 1 short sentence.`,
                })
              );
            }
          }

          if (msg.audio) {
            scheduleOutputPcmChunk(msg.audio);
          }

          if (msg.inputTranscript) {
            appendOrMergeTranscript('user', msg.inputTranscript);
          }

          if (msg.outputTranscript) {
            appendOrMergeTranscript('model', msg.outputTranscript);
          } else if (msg.modelText) {
            appendOrMergeTranscript('model', msg.modelText);
          }

          if (msg.interrupted) {
            stopAllOutputPlayback();
          }

          if (msg.error) {
            setErrorMessage(String(msg.error));
            setConnectionState('error');
          }

          if (msg.status === 'disconnected') {
            cleanupLiveSession();
            setConnectionState('idle');
          }
        } catch {
          // Ignore malformed WS message
        }
      };

      ws.onerror = () => {
        setErrorMessage(
          'WebSocket connection to /live encountered an error. Please retry.'
        );
        setConnectionState('error');
      };

      ws.onclose = () => {
        cleanupLiveSession();
        setConnectionState((prev) => (prev === 'error' ? 'error' : 'idle'));
      };
    } catch (err: unknown) {
      cleanupLiveSession();
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Failed to start Gemini Live voice session.'
      );
      setConnectionState('error');
    }
  };

  const handleSendTextToLive = (textToSend: string) => {
    const clean = textToSend.trim();
    if (!clean) return;
    if (
      !wsRef.current ||
      wsRef.current.readyState !== WebSocket.OPEN ||
      connectionState !== 'connected'
    ) {
      setErrorMessage(
        'Please click "Start Live Voice Session" first to connect to gemini-4-live.'
      );
      return;
    }

    appendOrMergeTranscript('user', clean);
    wsRef.current.send(JSON.stringify({ text: clean }));
    setPromptInput('');
  };

  const activeUnit =
    project.units.find((u) => u.id === selectedSegmentId) || project.units[0];

  const handleApplyTurnToSegment = (turn: TranscriptTurn) => {
    if (!activeUnit) return;
    const nextUnits = project.units.map((u) =>
      u.id === activeUnit.id
        ? { ...u, translation: turn.text, auditStatus: 'VERIFIED' as const }
        : u
    );
    onUpdateProject({
      ...project,
      units: recalculateSmartSyncUnits(nextUnits, {
        edgeRatePercent: project.edgeRatePercent,
        shortPauses: project.overlays.shortPauses,
        maxVideoSpeed: project.maxVideoSpeed,
        maxVideoSlow: project.maxVideoSlow,
        recapMode: project.jobMode !== 'translate',
        ...getProjectSyncWindow(project),
      }),
    });
    setAppliedTurnId(turn.id);
    window.setTimeout(() => setAppliedTurnId(null), 2000);
  };

  if (!isOpen) return null;

  const formatSessionTimer = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-2.5 sm:p-4">
      <div className="w-full max-w-4xl studio-panel rounded-lg overflow-hidden shadow-[0_12px_32px_rgba(0,0,0,0.55)] flex flex-col max-h-[94vh]">
        {/* Top Broadcast Console Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-[#2C2F34] bg-[#17181B]">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`w-2 h-2 rounded-full shrink-0 ${
                connectionState === 'connected'
                  ? 'bg-[#3FB37F]'
                  : connectionState === 'connecting'
                  ? 'bg-[#D9A23A]'
                  : 'bg-[#6B7079]'
              }`}
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[14px] font-semibold text-[#E8E9EB]">
                  Live voice director
                </h2>
                <span className="text-xs font-mono-tabular text-[#9A9EA6]">
                  16kHz / 24kHz PCM
                </span>
              </div>
              <p className="text-xs text-[#9A9EA6] font-myanmar truncate">
                {project.englishTitle} — {project.myanmarTitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 ml-auto">
            {connectionState === 'connected' && (
              <div className="px-2.5 py-1 rounded-md bg-[#1F2125] border border-[#3FB37F]/50 text-xs font-mono-tabular text-[#3FB37F] flex items-center gap-1.5">
                <Radio className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>Live · {formatSessionTimer(sessionSeconds)}</span>
              </div>
            )}

            <button
              onClick={() => {
                cleanupLiveSession();
                onClose();
              }}
              className="studio-btn-ghost p-1 cursor-pointer"
              aria-label="Close"
            >
              <X className="w-4 h-4" strokeWidth={1.75} />
            </button>
          </div>
        </div>

        {/* Main 2-Column Studio Body */}
        <div className="grid grid-cols-1 lg:grid-cols-12 flex-1 overflow-y-auto lg:overflow-hidden">
          {/* LEFT PANE (5 cols): Live Audio Visualizer, Voice/Mode Setup & Active Segment Cue */}
          <div className="lg:col-span-5 border-b lg:border-b-0 lg:border-r border-[#2C2F34] bg-[#0F1012] p-4 space-y-4 lg:overflow-y-auto">
            {/* Primary Connect / Disconnect Call Control */}
            <div className="studio-panel p-4 space-y-3.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[#E8E9EB]">
                  Voice channel
                </span>
                <span className="text-[11px] font-mono-tabular text-[#9A9EA6]">
                  {connectionState === 'connected'
                    ? isModelSpeaking
                      ? 'Speaking (24kHz)'
                      : isMicMuted
                      ? 'Mic muted'
                      : 'Listening (16kHz)'
                    : 'Standby'}
                </span>
              </div>

              {/* Dual 16-Bar Studio Level Meters */}
              <div className="space-y-2.5 bg-[#0F1012] border border-[#2C2F34] rounded-md p-3">
                {/* Mic Input Meter */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] font-mono-tabular">
                    <span className="text-[#9A9EA6] flex items-center gap-1.5">
                      <Mic className="w-3 h-3 text-[#3FB37F]" strokeWidth={1.75} />
                      <span>Mic in</span>
                    </span>
                    <span className="text-[#9A9EA6]">
                      {isMicMuted ? 'Muted' : `${micLevel}%`}
                    </span>
                  </div>
                  <div className="grid grid-cols-16 gap-1 h-1.5">
                    {Array.from({ length: 16 }).map((_, idx) => {
                      const threshold = ((idx + 1) / 16) * 100;
                      const active =
                        connectionState === 'connected' &&
                        !isMicMuted &&
                        micLevel >= threshold;
                      return (
                        <div
                          key={idx}
                          className={`rounded-xs transition-colors duration-75 ${
                            active
                              ? idx > 12
                                ? 'bg-[#D9A23A]'
                                : 'bg-[#3FB37F]'
                              : 'bg-[#1F2125]'
                          }`}
                        />
                      );
                    })}
                  </div>
                </div>

                {/* Output Meter */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] font-mono-tabular">
                    <span className="text-[#9A9EA6] flex items-center gap-1.5">
                      <Volume2 className="w-3 h-3 text-[#E8833A]" strokeWidth={1.75} />
                      <span>Monitor out</span>
                    </span>
                    <span className="text-[#E8833A]">
                      {isModelSpeaking ? 'Active' : 'Idle'}
                    </span>
                  </div>
                  <div className="grid grid-cols-16 gap-1 h-1.5">
                    {Array.from({ length: 16 }).map((_, idx) => {
                      const threshold = ((idx + 1) / 16) * 100;
                      const active =
                        connectionState === 'connected' &&
                        isModelSpeaking &&
                        Math.max(25, outputLevel) >= threshold;
                      return (
                        <div
                          key={idx}
                          className={`rounded-xs transition-colors duration-75 ${
                            active ? 'bg-[#E8833A]' : 'bg-[#1F2125]'
                          }`}
                        />
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Start / Stop & Mute Controls */}
              <div className="flex items-center gap-2">
                {connectionState !== 'connected' ? (
                  <button
                    type="button"
                    onClick={startLiveVoiceSession}
                    disabled={connectionState === 'connecting'}
                    className="studio-btn-primary flex-1 py-2 px-4 text-xs flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                  >
                    {connectionState === 'connecting' ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.75} />
                        <span>Connecting...</span>
                      </>
                    ) : (
                      <>
                        <Mic className="w-4 h-4" strokeWidth={1.75} />
                        <span>Start voice session</span>
                      </>
                    )}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setIsMicMuted((m) => !m)}
                      className={`px-3 py-2 rounded-md border text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors ${
                        isMicMuted
                          ? 'bg-[#1F2125] border-[#E5534B]/60 text-[#E5534B]'
                          : 'bg-[#1F2125] border-[#2C2F34] text-[#E8E9EB] hover:bg-[#26292D]'
                      }`}
                    >
                      {isMicMuted ? (
                        <>
                          <MicOff className="w-3.5 h-3.5" strokeWidth={1.75} />
                          <span>Unmute</span>
                        </>
                      ) : (
                        <>
                          <Mic className="w-3.5 h-3.5 text-[#3FB37F]" strokeWidth={1.75} />
                          <span>Mute</span>
                        </>
                      )}
                    </button>

                    {isModelSpeaking && (
                      <button
                        type="button"
                        onClick={stopAllOutputPlayback}
                        className="studio-btn-secondary px-3 py-2 text-xs flex items-center gap-1.5 cursor-pointer"
                      >
                        <Square className="w-3 h-3" strokeWidth={1.75} />
                        <span>Interrupt</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        cleanupLiveSession();
                        setConnectionState('idle');
                      }}
                      className="flex-1 py-2 px-3 bg-[#E5534B] hover:bg-[#E5534B]/90 text-white text-xs font-semibold rounded-md flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                    >
                      <PhoneOff className="w-3.5 h-3.5" strokeWidth={1.75} />
                      <span>End session</span>
                    </button>
                  </>
                )}
              </div>

              {errorMessage && (
                <div className="studio-panel border-l-[3px] border-l-[#E5534B] p-2.5 text-xs text-[#E8E9EB]">
                  {errorMessage}
                </div>
              )}
            </div>

            {/* Voice Persona & Director Mode Configuration */}
            <div className="studio-panel p-4 space-y-3">
              <div>
                <label className="block text-xs font-semibold text-[#E8E9EB] mb-1.5">
                  Voice preset
                </label>
                <div className="grid grid-cols-5 gap-1 p-1 bg-[#0F1012] border border-[#2C2F34] rounded-md">
                  {VOICE_OPTIONS.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      disabled={connectionState === 'connected'}
                      onClick={() => setSelectedVoice(v.id)}
                      className={`py-1.5 px-1.5 rounded text-xs font-medium cursor-pointer transition-colors disabled:opacity-60 ${
                        selectedVoice === v.id
                          ? 'bg-[#E8833A] text-[#120E0B]'
                          : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                      }`}
                    >
                      {v.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#E8E9EB] mb-1.5">
                  Coaching mode
                </label>
                <div className="space-y-1.5">
                  {MODE_OPTIONS.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      disabled={connectionState === 'connected'}
                      onClick={() => setDirectorMode(m.id)}
                      className={`w-full text-left p-2.5 rounded-md border transition-colors cursor-pointer disabled:opacity-60 ${
                        directorMode === m.id
                          ? 'bg-[#1F2125] border-[#E8833A] text-[#E8E9EB]'
                          : 'bg-[#0F1012] border-[#2C2F34] text-[#9A9EA6] hover:text-[#E8E9EB]'
                      }`}
                    >
                      <div className="text-xs font-semibold">{m.label}</div>
                      <div className="text-[11px] text-[#9A9EA6] font-myanmar">
                        {m.subtitle}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Active Segment Cue Card */}
            {activeUnit && (
              <div className="studio-panel p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#E8E9EB]">
                    Target line
                  </span>
                  <select
                    value={selectedSegmentId}
                    onChange={(e) =>
                      setSelectedSegmentId(Number(e.target.value))
                    }
                    className="studio-select px-2 py-1 text-xs font-mono-tabular"
                  >
                    {project.units.map((u) => (
                      <option key={u.id} value={u.id}>
                        ID {String(u.id).padStart(5, '0')} (
                        {formatShortTime(u.start)}–{formatShortTime(u.end)})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="p-2.5 rounded-md bg-[#0F1012] border border-[#2C2F34] space-y-1">
                  <div className="text-[11px] text-[#9A9EA6]">
                    EN: &ldquo;{activeUnit.source_text}&rdquo;
                  </div>
                  <div className="text-xs text-[#E8E9EB] font-myanmar">
                    MM: {activeUnit.translation || '—'}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() =>
                    handleSendTextToLive(
                      `Please give me a dramatic spoken Burmese movie narrator translation (မြန်မာနောက်ခံစကားပြော) for Segment #${activeUnit.id}: "${activeUnit.source_text}" that fits a ${(
                        activeUnit.end - activeUnit.start
                      ).toFixed(1)}s window.`
                    )
                  }
                  className="studio-btn-secondary w-full py-2 px-3 text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                  <span>Rehearse line #{activeUnit.id}</span>
                </button>
              </div>
            )}
          </div>

          {/* RIGHT PANE (7 cols): Real-Time Live Voice Transcript & Interactive Cues */}
          <div className="lg:col-span-7 flex flex-col bg-[#17181B] h-[520px] lg:h-auto">
            {/* Quick Voice Conversation Prompts */}
            <div className="px-4 py-2.5 border-b border-[#2C2F34] bg-[#1F2125] flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-[#9A9EA6] mr-1">
                Quick cues:
              </span>
              <button
                type="button"
                onClick={() =>
                  handleSendTextToLive(
                    `How can we make the opening Burmese hook for "${project.englishTitle}" (${project.myanmarTitle}) more suspenseful?`
                  )
                }
                className="studio-btn-secondary px-2.5 py-1 text-[11px] cursor-pointer"
              >
                Opening hook
              </button>
              <button
                type="button"
                onClick={() =>
                  handleSendTextToLive(
                    `Check our character name consistency rules: ${project.storyContext.name_consistency.join('; ')}. Read them aloud in Burmese.`
                  )
                }
                className="studio-btn-secondary px-2.5 py-1 text-[11px] cursor-pointer"
              >
                Cast names
              </button>
              <button
                type="button"
                onClick={() =>
                  handleSendTextToLive(
                    `Give me a 1-sentence cliffhanger ending in spoken Burmese for Episode 1 of "${project.myanmarTitle}".`
                  )
                }
                className="studio-btn-secondary px-2.5 py-1 text-[11px] cursor-pointer"
              >
                Episode cliffhanger
              </button>
            </div>

            {/* Live Streaming Transcript Feed */}
            <div className="flex-1 p-5 space-y-3 overflow-y-auto">
              {turns.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center px-6 py-12 space-y-2.5">
                  <Film className="w-5 h-5 text-[#6B7079]" strokeWidth={1.75} />
                  <p className="text-xs text-[#9A9EA6] max-w-sm leading-relaxed">
                    Start a voice session on the left to rehearse Burmese narration lines, adjust pacing, or check story continuity.
                  </p>
                </div>
              ) : (
                turns.map((turn) => (
                  <div
                    key={turn.id}
                    className={`flex flex-col ${
                      turn.role === 'user'
                        ? 'items-end'
                        : turn.role === 'system'
                        ? 'items-center'
                        : 'items-start'
                    }`}
                  >
                    {turn.role === 'system' ? (
                      <div className="px-3 py-1.5 rounded-md bg-[#0F1012] border border-[#2C2F34] text-[11px] font-mono-tabular text-[#9A9EA6]">
                        {turn.text}
                      </div>
                    ) : (
                      <div
                        className={`max-w-[85%] rounded-lg p-3 space-y-2 border ${
                          turn.role === 'user'
                            ? 'bg-[#1F2125] border-[#E8833A]/50 text-[#E8E9EB]'
                            : 'bg-[#0F1012] border-[#2C2F34] text-[#E8E9EB]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-4 text-[10px] font-mono-tabular text-[#9A9EA6]">
                          <span>
                            {turn.role === 'user'
                              ? 'You'
                              : `Director (${selectedVoice})`}
                          </span>
                          <span>{turn.timestamp}</span>
                        </div>

                        <p className="text-xs font-myanmar leading-relaxed whitespace-pre-wrap">
                          {turn.text}
                        </p>

                        {turn.role === 'model' && activeUnit && (
                          <div className="pt-1 flex justify-end">
                            <button
                              type="button"
                              onClick={() => handleApplyTurnToSegment(turn)}
                              className="studio-btn-secondary px-2.5 py-1 text-[11px] flex items-center gap-1 cursor-pointer"
                            >
                              {appliedTurnId === turn.id ? (
                                <>
                                  <Check className="w-3 h-3 text-[#3FB37F]" strokeWidth={1.75} />
                                  <span className="text-[#3FB37F]">
                                    Applied to #{activeUnit.id}
                                  </span>
                                </>
                              ) : (
                                <span>
                                  Apply to line #{activeUnit.id}
                                </span>
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))
              )}
              <div ref={transcriptEndRef} />
            </div>

            {/* Bottom Text-to-Live Voice Input Bar */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSendTextToLive(promptInput);
              }}
              className="p-3.5 border-t border-[#2C2F34] bg-[#0F1012] flex items-center gap-2.5"
            >
              <input
                type="text"
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                placeholder={
                  connectionState === 'connected'
                    ? 'Speak into your mic or type a cue...'
                    : 'Start a voice session to speak or send cues...'
                }
                className="studio-input flex-1 px-3 py-2 text-xs font-myanmar"
              />
              <button
                type="submit"
                disabled={!promptInput.trim()}
                className="studio-btn-primary px-4 py-2 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
              >
                <Send className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>Send</span>
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};
