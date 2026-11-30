"use client";

import { useState, useRef, useCallback } from "react";
import { Room, RoomEvent, Track } from "livekit-client";
import styles from "./TakeOverButton.module.css";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface TakeOverButtonProps {
  roomName: string;
  staffToken: string;
  onStateChange: (active: boolean) => void;
}

export default function TakeOverButton({ roomName, staffToken, onStateChange }: TakeOverButtonProps) {
  const [active, setActive] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState("");
  const roomRef = useRef<Room | null>(null);

  const activate = useCallback(async () => {
    setConnecting(true);
    setError("");
    try {
      const res = await fetch(API_BASE + "/api/token?room=" + encodeURIComponent(roomName), {
        method: "POST", headers: { Authorization: "Bearer " + staffToken }, signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) throw new Error("Could not get a call token.");
      const { token, url } = await res.json();

      const room = new Room();
      roomRef.current = room;
      room.on(RoomEvent.Disconnected, () => { setActive(false); onStateChange(false); });
      room.on(RoomEvent.TrackUnsubscribed, (track) => track.detach().forEach((el) => el.remove()));

      room.on(RoomEvent.TrackSubscribed, (track) => {
        if (track && track.kind === Track.Kind.Audio) {
          const el = track.attach();
          document.body.appendChild(el);
        }
      });

      await room.connect(url, token);
      await room.localParticipant.setMicrophoneEnabled(true);
      setActive(true);
      onStateChange(true);
    } catch {
      const room = roomRef.current;
      roomRef.current = null;
      await room?.disconnect().catch(() => {});
      setError("Takeover failed. Check the microphone and try again.");
      setActive(false);
      onStateChange(false);
    } finally {
      setConnecting(false);
    }
  }, [roomName, staffToken, onStateChange]);

  const deactivate = useCallback(async () => {
    try {
      await roomRef.current?.disconnect();
    } finally {
      roomRef.current = null;
      setActive(false);
      onStateChange(false);
    }
  }, [onStateChange]);

  if (active) {
    return (
      <button className={`${styles.button} ${styles.active}`} onClick={deactivate}>
        <span className={styles.liveDot} />
        Release Control
      </button>
    );
  }

  return (
    <div>
      <button className={styles.button} onClick={activate} disabled={connecting || !roomName}>
        {connecting ? "Connecting..." : "Take Over Call"}
      </button>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
