"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import {
  Room,
  RoomEvent,
  createAudioAnalyser,
  createLocalAudioTrack,
  TrackPublishOptions,
  type LocalAudioTrack,
  Track,
  RemoteTrackPublication,
  RemoteParticipant,
  ConnectionState,
} from "livekit-client";
import styles from "./page.module.css";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface TranscriptEntry {
  role: "user" | "agent";
  text: string;
  ts: number;
}

export default function CallPage() {
  const [connectionState, setConnectionState] = useState<"idle" | "connecting" | "connected" | "disconnected">("idle");
  const [callError, setCallError] = useState("");
  const [callWarning, setCallWarning] = useState("");
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState("default");
  const [micLevel, setMicLevel] = useState(0);
  const [switchingMic, setSwitchingMic] = useState(false);
  const [micTest, setMicTest] = useState<"idle" | "testing" | "heard" | "silent">("idle");
  const previewTrack = useRef<LocalAudioTrack | null>(null);
  const realSignal = useRef(false);
  const micTestTimeout = useRef<number | null>(null);
  const micCleanup = useRef<(() => void) | null>(null);

  const stopMicMeter = useCallback(() => {
    micCleanup.current?.();
    micCleanup.current = null;
  }, []);

  const stopPreview = useCallback(() => {
    if (micTestTimeout.current !== null) window.clearTimeout(micTestTimeout.current);
    micTestTimeout.current = null;
    stopMicMeter();
    previewTrack.current?.stop();
    previewTrack.current = null;
  }, [stopMicMeter]);

  useEffect(() => stopPreview, [stopPreview]);

  const captureMic = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone access is unavailable here. Open VoiceDesk directly in Chrome or Edge.");
    }
    return createLocalAudioTrack({ deviceId: micId === "default" ? undefined : { exact: micId } });
  };

  const refreshMicList = async () => {
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    setMics(devices.filter((device) => device.kind === "audioinput" && device.deviceId));
  };

  const describeMicError = (err: unknown) => {
    if (err instanceof Error) {
      if (err.name === "NotAllowedError") return "Microphone access was denied. Allow it in this browser’s site permissions.";
      if (err.name === "NotReadableError") return "Windows could not start the selected microphone. Close other apps using it or select another microphone.";
      if (err.name === "NotFoundError" || err.name === "OverconstrainedError") return "This microphone is unavailable. Choose another input.";
      return err.message;
    }
    return "VoiceDesk could not open the microphone.";
  };

  const watchMic = (track: LocalAudioTrack) => {
    stopMicMeter();
    try {
      const { calculateVolume, analyser, cleanup } = createAudioAnalyser(track);
      if (analyser.context instanceof AudioContext) void analyser.context.resume().catch(() => {});
      const timer = window.setInterval(() => {
        const level = calculateVolume();
        if (level > 0.02) realSignal.current = true;
        setMicLevel(Math.round(Math.min(1, level * 4) * 100));
      }, 120);
      micCleanup.current = () => {
        window.clearInterval(timer);
        void cleanup().catch(() => {});
      };
    } catch {
      setMicLevel(0);
    }
  };
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [agentState, setAgentState] = useState<string>("idle");
  const [agentPresent, setAgentPresent] = useState(false);
  const [allowPlayback, setAllowPlayback] = useState(true);
  const [monitorOnline, setMonitorOnline] = useState(false);
  const [monitorKey, setMonitorKey] = useState<string | null>(null);
  const [agentWaitExpired, setAgentWaitExpired] = useState(false);
  const roomRef = useRef<Room | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);

  const scrollToBottom = useCallback(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, []);

  useEffect(scrollToBottom, [transcript, scrollToBottom]);

  useEffect(() => {
    if (!monitorKey) return;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      if (stopped) return;
      const ws = new WebSocket(`${API_BASE.replace(/^http/, "ws")}/ws/monitor`, "voicedesk-call." + monitorKey);
      wsRef.current = ws;
      ws.onopen = () => {
        if (stopped) return;
        setTranscript([]); // the server replays only this call
        setMonitorOnline(true);
      };
      ws.onmessage = (event) => {
        if (stopped) return;
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "transcript" && typeof msg.data?.text === "string") {
            setTranscript((prev) => [...prev.slice(-299), { ...msg.data, ts: msg.ts }]);
          } else if (msg.type === "agent_state") {
            setAgentState(msg.data.state);
          } else if (msg.type === "call_warning" && typeof msg.data?.message === "string") {
            setCallWarning(msg.data.message);
          }
        } catch { /* Ignore malformed monitor frames. */ }
      };
      ws.onclose = () => {
        if (stopped) return;
        setMonitorOnline(false);
        retry = setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [monitorKey]);

  useEffect(() => {
    if (connectionState !== "connected" || agentPresent) return;
    const timer = window.setTimeout(() => setAgentWaitExpired(true), 18000);
    return () => window.clearTimeout(timer);
  }, [connectionState, agentPresent]);

  const testMic = async () => {
    stopPreview();
    setCallError("");
    setMicLevel(0);
    setMicTest("testing");
    realSignal.current = false;
    try {
      const track = await captureMic();
      previewTrack.current = track;
      watchMic(track);
      await refreshMicList();
      micTestTimeout.current = window.setTimeout(() => {
        setMicTest(realSignal.current ? "heard" : "silent");
        stopPreview();
        setMicLevel(0);
      }, 4500);
    } catch (err) {
      stopPreview();
      setMicTest("idle");
      setCallError(describeMicError(err));
    }
  };

  const startCall = async () => {
    stopPreview();
    setMicTest("idle");
    setCallError("");
    setTranscript([]);
    setCallWarning("");
    setAgentPresent(false);
    setAgentWaitExpired(false);
    setAllowPlayback(true);
    setMonitorOnline(false);
    setConnectionState("connecting");
    let captured: LocalAudioTrack | undefined;

    try {
      captured = await captureMic();
      const res = await fetch(`${API_BASE}/api/calls`, {
        method: "POST",
        signal: AbortSignal.timeout(8000),
      }).catch(() => {
        throw new Error("Cannot reach the VoiceDesk backend on port 8000.");
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(typeof body?.detail === "string" ? body.detail : "VoiceDesk could not start the call.");
      }
      const { token, url, monitor_key } = await res.json();
      if (typeof token !== "string" || !token || typeof url !== "string" || !url) {
        throw new Error("VoiceDesk did not return a LiveKit room URL and token.");
      }

      if (typeof monitor_key !== "string") throw new Error("VoiceDesk did not return a call session.");
      setMonitorKey(monitor_key);
      const room = new Room();
      roomRef.current = room;
      const updateAgent = () => setAgentPresent(
        [...room.remoteParticipants.values()].some((participant) => participant.isAgent),
      );
      room.on(RoomEvent.ParticipantConnected, updateAgent);
      room.on(RoomEvent.ParticipantDisconnected, updateAgent);
      room.on(RoomEvent.AudioPlaybackStatusChanged, () => setAllowPlayback(room.canPlaybackAudio));
      room.on(RoomEvent.TrackUnsubscribed, (track) => track.detach().forEach((el) => el.remove()));
      void room.startAudio().catch(() => setAllowPlayback(false));

      room.on(RoomEvent.TrackSubscribed, (track: RemoteTrackPublication["track"]) => {
        if (track && track.kind === Track.Kind.Audio) {
          const el = track.attach();
          document.body.appendChild(el);
        }
      });

      room.on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
        if (state === ConnectionState.Disconnected) {
          captured?.stop();
          stopMicMeter();
          setMonitorKey(null);
          setConnectionState("disconnected");
        }
      });

      await room.connect(url, token);
      updateAgent();
      const options: TrackPublishOptions = { source: Track.Source.Microphone };
      await room.localParticipant.publishTrack(captured, options);
      setMicLevel(0);
      watchMic(captured);
      await refreshMicList();
      setConnectionState("connected");
    } catch (err) {
      stopMicMeter();
      const failedRoom = roomRef.current;
      roomRef.current = null;
      await failedRoom?.disconnect().catch(() => {});
      captured?.stop();
      setMonitorKey(null);
      setCallError(describeMicError(err));
      setConnectionState("idle");
    }
  };

  const changeMic = async (deviceId: string) => {
    const room = roomRef.current;
    if (!room) return;
    setSwitchingMic(true);
    setCallError("");
    try {
      if (!await room.switchActiveDevice("audioinput", deviceId, true)) {
        throw new Error("The selected microphone could not be opened.");
      }
      const track = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.audioTrack;
      if (!track) throw new Error("The microphone did not publish audio.");
      setMicId(deviceId);
      watchMic(track);
    } catch {
      setCallError("Could not switch microphones. Check browser microphone permission and try another input.");
    } finally {
      setSwitchingMic(false);
    }
  };

  const endCall = async () => {
    if (roomRef.current) {
      await roomRef.current.disconnect();
      roomRef.current = null;
    }
    setConnectionState("disconnected");
  };

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.logo}>
          <div className={styles.logoIcon}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2z" fill="url(#g1)" />
              <path d="M9 9l3 3-3 3" stroke="white" strokeWidth="2" strokeLinecap="round" />
              <path d="M15 9v6" stroke="white" strokeWidth="2" strokeLinecap="round" />
              <defs>
                <linearGradient id="g1" x1="2" y1="2" x2="22" y2="22">
                  <stop stopColor="#6366f1" />
                  <stop offset="1" stopColor="#8b5cf6" />
                </linearGradient>
              </defs>
            </svg>
          </div>
          <span>VoiceDesk</span>
        </div>
        <a href="/monitor" className={styles.monitorLink}>
          Open Monitor →
        </a>
      </header>

      <main className={styles.main}>
        <div className={styles.callSection}>
          <div className={styles.agentAvatar}>
            <div className={`${styles.avatarRing} ${connectionState === "connected" ? styles.active : ""}`} />
            <div className={styles.avatarInner}>
              <svg width="40" height="40" viewBox="0 0 24 24" fill="none">
                <path d="M12 2a3 3 0 00-3 3v6a3 3 0 006 0V5a3 3 0 00-3-3z" fill="currentColor" opacity="0.8" />
                <path d="M19 10v1a7 7 0 01-14 0v-1" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                <line x1="12" y1="19" x2="12" y2="22" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
            </div>
            {connectionState === "connected" && (
              <span className={`badge ${agentState === "speaking" ? "badge-indigo" : agentState === "thinking" ? "badge-amber" : "badge-green"}`} style={{ position: "absolute", bottom: "-8px" }}>
                {agentPresent ? agentState : agentWaitExpired ? "Agent unavailable" : "Waiting for Alex"}
              </span>
            )}
          </div>

          <h2 className={styles.agentName}>Alex — VoiceDesk Health</h2>
          <p className={styles.agentDesc}>AI Receptionist</p>
          {callWarning && connectionState === "connected" && <p role="status">{callWarning}</p>}
          {callError && <p role="alert" style={{ color: "#fca5a5", marginTop: 12 }}>{callError}</p>}

          {connectionState === "idle" && (
            <button className="btn btn-primary" onClick={startCall} disabled={micTest === "testing"} style={{ marginTop: 24, padding: "14px 40px", fontSize: 16 }}>
              Start Call
            </button>
          )}
          {connectionState === "connecting" && (
            <button className="btn btn-primary" disabled style={{ marginTop: 24 }}>
              Connecting...
            </button>
          )}
          {(connectionState === "idle" || connectionState === "connected") && (
            <div style={{ marginTop: 16, display: "grid", gap: 6, minWidth: 220, maxWidth: "100%" }}>
              <label htmlFor="voice-mic">Microphone</label>
              <select id="voice-mic" value={micId} disabled={switchingMic || micTest === "testing"}
                onChange={(event) => {
                  if (connectionState === "connected") void changeMic(event.target.value);
                  else { setMicId(event.target.value); setMicTest("idle"); }
                }}
                style={{ background: "#171a2b", color: "#fff", padding: 8, borderRadius: 6 }}>
                <option value="default">System default</option>
                {mics.filter((mic) => mic.deviceId !== "default").map((mic, i) => (
                  <option key={mic.deviceId} value={mic.deviceId}>{mic.label || "Microphone " + (i + 1)}</option>
                ))}
              </select>
              <progress value={micLevel} max={100} aria-label="Microphone input level" style={{ width: "100%" }} />
              {connectionState === "idle" && (
                <button type="button" className="btn btn-outline" onClick={() => void testMic()} disabled={micTest === "testing"}>
                  {micTest === "testing" ? "Listening on this device…" : "Test microphone"}
                </button>
              )}
              <small role="status">
                {micTest === "testing" ? "Speak now. This check stays in your browser." :
                  micTest === "heard" ? "Microphone picked up sound. You can start a call." :
                  micTest === "silent" ? "No sound detected. Pick another microphone and test again." :
                  "Speak and check that the input bar moves."}
              </small>
            </div>
          )}
          {connectionState === "connected" && !allowPlayback && (
            <button type="button" className="btn btn-outline" onClick={() => {
              void roomRef.current?.startAudio().catch(() => setCallError("The browser did not enable sound."));
            }}>Enable sound</button>
          )}
          {connectionState === "connected" && (!agentPresent || !monitorOnline) && (
            <small role="status" style={{ marginTop: 10 }}>
              {!agentPresent
                ? (agentWaitExpired ? "Alex did not join. End the call and try again." : "Connecting to Alex…")
                : "Transcript temporarily disconnected. Reconnecting…"}
            </small>
          )}
          {connectionState === "connected" && (
            <button className="btn btn-danger" onClick={endCall} style={{ marginTop: 24 }}>
              End Call
            </button>
          )}
          {connectionState === "disconnected" && (
            <div className={styles.endedBanner}>
              <p>Call ended</p>
              <button className="btn btn-outline" onClick={() => { setConnectionState("idle"); setTranscript([]); }}>
                New Call
              </button>
            </div>
          )}
        </div>

        <div className={`card ${styles.transcriptPanel}`}>
          <div className={styles.panelHeader}>
            <h3>Live Transcript</h3>
            <span className={styles.entryCount}>{transcript.length} messages</span>
          </div>
          <div className={styles.transcriptBody}>
            {transcript.length === 0 && (
              <p className={styles.emptyState}>
                {connectionState === "connected" ? "Waiting for conversation..." : "Start a call to see the transcript"}
              </p>
            )}
            {transcript.map((entry, i) => (
              <div key={i} className={`${styles.entry} ${styles[entry.role]} animate-fade-in`}>
                <span className={styles.entryRole}>{entry.role === "agent" ? "Alex" : "Caller"}</span>
                <p className={styles.entryText}>{entry.text}</p>
              </div>
            ))}
            <div ref={transcriptEndRef} />
          </div>
        </div>
      </main>
    </div>
  );
}
