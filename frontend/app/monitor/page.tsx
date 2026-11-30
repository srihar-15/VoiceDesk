"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import Transcript from "@/components/Transcript";
import AgentStatus from "@/components/AgentStatus";
import TakeOverButton from "@/components/TakeOverButton";
import CallSummary from "@/components/CallSummary";
import styles from "./monitor.module.css";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface TranscriptEntry {
  role: "user" | "agent";
  text: string;
  ts: number;
}

const DEMO_START = Date.UTC(2026, 0, 5, 9, 30) / 1000;
const DEMO_TRANSCRIPT: TranscriptEntry[] = [
  { role: "agent", text: "Hi, this is Alex at VoiceDesk. How can I help?", ts: DEMO_START },
  { role: "user", text: "I’d like to book a routine appointment on Tuesday morning.", ts: DEMO_START + 4 },
  { role: "agent", text: "In this demo, the 10:30 slot is available. Shall I reserve it?", ts: DEMO_START + 7 },
  { role: "user", text: "Yes, please.", ts: DEMO_START + 10 },
  { role: "agent", text: "You’re all set for Tuesday at 10:30 AM.", ts: DEMO_START + 13 },
];

function DemoMonitor({ openStaff }: { openStaff: () => void }) {
  const [visible, setVisible] = useState(DEMO_TRANSCRIPT.length);

  useEffect(() => {
    if (visible >= DEMO_TRANSCRIPT.length) return;
    const timer = window.setTimeout(() => setVisible(visible + 1), 950);
    return () => window.clearTimeout(timer);
  }, [visible]);

  const complete = visible === DEMO_TRANSCRIPT.length;

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <a href="/" className={styles.backLink}>← Back</a>
          <h1 className={styles.title}>VoiceDesk Monitor</h1>
        </div>
        <button type="button" className={`btn ${styles.demoButton}`} onClick={openStaff}>Staff sign-in</button>
      </header>
      <div className={styles.demoBanner}>
        <div>
          <span className={styles.signInTag}>DEMO MODE</span>
          <p>Sample call only. No live calls or real appointments are shown or changed.</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setVisible(0)}
          disabled={!complete}>{complete ? "Replay sample call" : "Playing sample…"}</button>
      </div>
      <main className={`${styles.grid} ${styles.demoGrid}`}>
        <section className={`card ${styles.transcriptCard}`}>
          <div className={styles.cardHeader}>
            <h2>Sample Transcript</h2>
            <span className={styles.count}>{visible}</span>
          </div>
          <Transcript entries={DEMO_TRANSCRIPT.slice(0, visible)} />
        </section>
        <div className={styles.sidebar}>
          <section className={`card ${styles.statusCard}`}>
            <div className={styles.cardHeader}><h2>Sample Agent Status</h2></div>
            <AgentStatus state={complete ? "idle" : visible % 2 ? "listening" : "speaking"}
              intent={visible >= 2 ? "Appointment booking" : null}
              action={complete ? "Sample booking confirmed" : null} />
          </section>
          <section className={`card ${styles.dataCard}`}>
            <div className={styles.cardHeader}><h2>Sample Call Data</h2></div>
            {complete ? (
              <CallSummary summary="The sample caller chose a Tuesday morning appointment. Nothing was booked."
                appointmentData={{ name: "Sample Caller", date_time: "Tuesday, 10:30 AM", status: "confirmed" }} />
            ) : <p className={styles.emptyData}>The sample summary appears when the call ends.</p>}
          </section>
        </div>
      </main>
    </div>
  );
}

export default function MonitorPage() {
  const [staffView, setStaffView] = useState(false);
  const [connected, setConnected] = useState(false);
  const [staffToken, setStaffToken] = useState("");
  const [password, setPassword] = useState("");
  const [signInError, setSignInError] = useState("");
  const [signingIn, setSigningIn] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const signIn = async () => {
    if (signingIn || !password.trim()) return;
    setSigningIn(true);
    setSignInError("");
    try {
      const response = await fetch(API_BASE + "/api/staff/login", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({password: password.trim()}), signal: AbortSignal.timeout(6000),
      });
      if (response.status === 401 || response.status === 403) {
        setSignInError("Incorrect staff password. Use your VoiceDesk password, not your Supabase password.");
        return;
      }
      if (response.status === 429) {
        setSignInError("Too many attempts. Wait a moment before trying again.");
        return;
      }
      const data = await response.json();
      if (!response.ok || typeof data.session !== "string") {
        setSignInError("Sign-in is unavailable. Check that the VoiceDesk backend is running.");
        return;
      }
      setStaffToken(data.session);
      setPassword("");
      setShowPassword(false);
    } catch {
      setSignInError("Could not reach the sign-in service. Check that the VoiceDesk backend is running.");
    } finally {
      setSigningIn(false);
    }
  };
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [agentState, setAgentState] = useState("idle");
  const [callStatus, setCallStatus] = useState("waiting");
  const [intent, setIntent] = useState<string | null>(null);
  const [action, setAction] = useState<string | null>(null);
  const [appointmentData, setAppointmentData] = useState<Record<string, string> | null>(null);
  const [callSummary, setCallSummary] = useState<string | null>(null);
  const [takeoverActive, setTakeoverActive] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const currentRoom = useRef("");
  const [roomName, setRoomName] = useState("");

  const connectWebSocket = useCallback(() => {
    if (!staffToken) return;
    if (wsRef.current) {
      wsRef.current.close();
    }
    const wsUrl = API_BASE.replace(/^http/, "ws");
    const ws = new WebSocket(`${wsUrl}/ws/monitor`, "voicedesk-staff." + staffToken);

    ws.onopen = () => {
      setConnected(true);
      setTranscript([]); // clear transcript on connect because backend sends full history
    };

    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === "call_status" && msg.data?.status === "connected" && typeof msg.room === "string" && msg.room !== currentRoom.current) {
        currentRoom.current = msg.room;
        setRoomName(msg.room);
        setTranscript([]);
        setCallSummary(null);
        setAppointmentData(null);
      }
      if (msg.room && msg.room !== currentRoom.current) return;

      switch (msg.type) {
        case "transcript":
          setTranscript((prev) => [...prev, { ...msg.data, ts: msg.ts }]);
          break;
        case "agent_state":
          setAgentState(msg.data.state);
          break;
        case "call_status":
          setCallStatus(msg.data.status);
          break;
        case "intent_detected":
          setIntent(msg.data.intent);
          break;
        case "action_update":
          setAction(msg.data.action);
          break;
        case "appointment_data":
          setAppointmentData((prev) => ({ ...prev, ...msg.data }));
          break;
        case "call_summary":
          setCallSummary(msg.data.summary);
          break;
      }
    };

    ws.onclose = (event) => {
      setConnected(false);
      if (wsRef.current === ws) {
        if (event.code === 1008) { setStaffToken(""); setSignInError("Your session expired. Sign in again."); }
        else setTimeout(() => { if (wsRef.current === ws) connectWebSocket(); }, 2000);
      }
    };

    wsRef.current = ws;
  }, [staffToken]);

  useEffect(() => {
    connectWebSocket();
    return () => {
      if (wsRef.current) {
        const ws = wsRef.current;
        wsRef.current = null;
        ws.close();
      }
    };
  }, [connectWebSocket]);

  if (!staffView && !staffToken) return <DemoMonitor openStaff={() => setStaffView(true)} />;

  if (!staffToken) return (
    <div className={styles.page}>
      <main className={styles.signInCard} aria-labelledby="staff-heading">
        <button type="button" className={styles.demoBack} disabled={signingIn} onClick={() => {
          setPassword(""); setShowPassword(false); setSignInError(""); setStaffView(false);
        }}>← Back to demo monitor</button>
        <div className={styles.signInIntro}>
          <span className={styles.signInTag}>VOICE DESK OPERATIONS</span>
          <h1 id="staff-heading">Staff sign-in</h1>
          <p>Sign in to view live calls, transcripts, and appointment controls.</p>
        </div>
        <form className={styles.signInForm} onSubmit={(event) => { event.preventDefault(); void signIn(); }}>
          <label htmlFor="staff-password">Staff password</label>
          <div className={styles.passwordField}>
            <input id="staff-password" name="password" type={showPassword ? "text" : "password"}
              autoComplete="current-password" aria-describedby="staff-hint" required
              value={password} onChange={(event) => { setPassword(event.target.value); setSignInError(""); }} />
            <button type="button" aria-controls="staff-password" onClick={() => setShowPassword(!showPassword)}>
              {showPassword ? "Hide" : "Show"}
            </button>
          </div>
          <p id="staff-hint">Use the staff password set up for VoiceDesk. Your Supabase password won’t work here.</p>
          {signInError && <p className={styles.signInError} role="alert">{signInError}</p>}
          <button type="submit" className={`btn btn-primary ${styles.signInSubmit}`} disabled={signingIn}
            aria-busy={signingIn}>{signingIn ? "Signing in…" : "Sign in"}</button>
        </form>
      </main>
    </div>
  );

  const statusColor = {
    waiting: "var(--text-muted)",
    connected: "var(--accent-green)",
    transferring: "var(--accent-amber)",
    transferred: "var(--accent-teal)",
    ended: "var(--text-muted)",
  }[callStatus] || "var(--text-muted)";

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <a href="/" className={styles.backLink}>← Back</a>
          <h1 className={styles.title}>Live Monitor</h1>
        </div>
        <div className={styles.headerRight}>
          <div className={styles.wsStatus}>
            <div className={styles.wsDot} style={{ background: connected ? "var(--accent-green)" : "var(--accent-rose)" }} />
            <span>{connected ? "Connected" : "Reconnecting..."}</span>
          </div>
          <div className={styles.callStatusBadge} style={{ borderColor: statusColor, color: statusColor }}>
            {callStatus}
          </div>
        </div>
      </header>

      <main className={styles.grid}>
        <div className={`card ${styles.transcriptCard}`}>
          <div className={styles.cardHeader}>
            <h2>Transcript</h2>
            <span className={styles.count}>{transcript.length}</span>
          </div>
          <Transcript entries={transcript} />
        </div>

        <div className={styles.sidebar}>
          <div className={`card ${styles.statusCard}`}>
            <div className={styles.cardHeader}>
              <h2>Agent Status</h2>
            </div>
            <AgentStatus state={agentState} intent={intent} action={action} />
          </div>

          <div className={`card ${styles.controlCard}`}>
            <div className={styles.cardHeader}>
              <h2>Controls</h2>
            </div>
            <div className={styles.controlBody}>
              <TakeOverButton
                roomName={callStatus === "connected" ? roomName : ""}
                staffToken={staffToken}
                onStateChange={setTakeoverActive}
              />
              {takeoverActive && (
                <p className={styles.takeoverNotice}>
                  You are speaking directly to the caller. The AI agent is paused.
                </p>
              )}
            </div>
          </div>

          <div className={`card ${styles.dataCard}`}>
            <div className={styles.cardHeader}>
              <h2>Call Data</h2>
            </div>
            <CallSummary summary={callSummary} appointmentData={appointmentData} />
            {!callSummary && !appointmentData && (
              <p className={styles.emptyData}>Data will appear as the conversation progresses</p>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
