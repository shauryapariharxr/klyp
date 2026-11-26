"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes } from "@/lib/format";
import { localEngine, type LocalEngineState, type LocalPeer, type TransferProgress } from "@/lib/local-engine";

/**
 * klyp Local — same-Wi-Fi peer-to-peer transfers. Presence and the WebRTC
 * handshake go through the /api/local/* signaling endpoints; file bytes flow
 * directly between the two browsers over a DataChannel and never touch the
 * server. See lib/local-engine.ts.
 */

/** Average throughput over the elapsed time on the fly. */
function formatRate(bytes: number, ms: number): string {
  if (ms <= 0 || bytes <= 0) return "";
  const perSecond = (bytes / ms) * 1000;
  if (perSecond < 1024) return `${Math.round(perSecond)} B/s`;
  if (perSecond < 1024 * 1024) return `${(perSecond / 1024).toFixed(1)} KB/s`;
  return `${(perSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

/**
 * Coarse time-to-finish. Only offered once enough bytes have moved for the
 * estimate to mean anything — a wildly wrong ETA is worse than none. */
function formatEta(progress: TransferProgress): string | null {
  const elapsed = Date.now() - progress.startedAt;
  if (elapsed < 500 || progress.sentBytes <= 0) return null;
  const msLeft = (progress.fileSize - progress.sentBytes) / (progress.sentBytes / elapsed);
  if (msLeft <= 0) return null;
  if (msLeft < 60_000) return `${Math.max(1, Math.round(msLeft / 1000))}s left`;
  return `${Math.round(msLeft / 60_000)} min left`;
}

/** Best-effort device name suggestion from the user agent. */
function suggestedName(): string {
  if (typeof navigator === "undefined") return "";
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua)
    ? "Android"
    : /iPhone|iPad|iPod/i.test(ua)
      ? "iPhone"
      : /Mac/i.test(ua)
        ? "Mac"
        : /Windows/i.test(ua)
          ? "Windows"
          : /Linux/i.test(ua)
            ? "Linux"
            : "Device";
  const adjective = ["Blue", "Swift", "Quiet", "Amber", "Nova", "Calm", "Bright"][
    Math.floor(Math.random() * 7)
  ];
  return `${adjective} ${os}`.slice(0, 24);
}

/** Stable pseudo-random position for a device's blip on the nearby map. */
function blipTransform(id: string): { left: string; top: string } {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  const angle = (hash % 360) * (Math.PI / 180);
  const radiusPct = 20 + ((hash >>> 9) % 15);
  return {
    left: `${50 + radiusPct * Math.cos(angle)}%`,
    top: `${50 + radiusPct * Math.sin(angle)}%`,
  };
}

export default function LocalPage() {
  const [state, setState] = useState<LocalEngineState | null>(null);
  const stateRef = useRef<LocalEngineState | null>(null);
  /** Used only when this browser has no remembered name — see below. */
  const [fallbackName] = useState(() => {
    try {
      return localStorage.getItem("klyp-local-name") ?? suggestedName();
    } catch {
      return suggestedName();
    }
  });
  const [error, setError] = useState<string | null>(null);
  /** Guards the one-shot auto-join against React's double-invoked effects. */
  const autoJoinStarted = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** null = single-target picker │ "ONE:<peerId>" (one device) │ "ALL" (every device). */
  const sendTargetRef = useRef<string | null>(null);
  /** A file is being dragged over the card (desktop drag-and-drop send). */
  const [dragOver, setDragOver] = useState(false);
  /** Peer row currently hovered with a dragged file. */
  const [dropPeerId, setDropPeerId] = useState<string | null>(null);
  /** Send whose offer is pending acceptance — gets a Cancel chip, no card. */
  const [waitingPeer, setWaitingPeer] = useState<string | null>(null);
  /** Open device spaces — one card per device the user selected. */
  const [spaces, setSpaces] = useState<string[]>([]);
  /** The nearby-devices graph stays hidden; it only opens from the
      "Connect another device" button and collapses when a device connects. */
  const [showDevices, setShowDevices] = useState(false);
  /** Ticking clock so transfer rate/ETA stay live between chunk events. */
  const [now, setNow] = useState(0);
  const dragDepth = useRef(0);

  useEffect(() => {
    const unsubscribe = localEngine.subscribe((next) => {
      stateRef.current = next;
      setState(next);
      // A settled transfer card for the pending peer also retires the chip.
      setWaitingPeer((cur) =>
        cur && next.progresses.some((p) => p.peerId === cur) ? cur : null,
      );
      // Incoming transfers open a space card even if this device was never
      // selected — the receiver's story needs somewhere to live.
      setSpaces((cur) => {
        const missing = next.progresses
          .filter((p) => p.direction === "receive" && p.peerId)
          .map((p) => p.peerId as string)
          .filter((id) => !cur.includes(id));
        return missing.length > 0 ? [...cur, ...missing] : cur;
      });
    });
    // AirDrop-style entry: there is no name form. Resume a live session if one
    // exists; otherwise join silently with the remembered name — or the
    // generated one, which join() persists for next time. The user is never
    // asked anything.
    void (async () => {
      if (autoJoinStarted.current) return;
      autoJoinStarted.current = true;
      const resumed = await localEngine.resume();
      if (resumed) return;
      let remembered = false;
      try {
        remembered = localStorage.getItem("klyp-local-name") !== null;
      } catch {
        remembered = false;
      }
      try {
        await localEngine.join(fallbackName, { rejoining: remembered });
      } catch (err: unknown) {
        setError(
          err instanceof Error ? err.message : "Could not join the nearby room.",
        );
      }
    })();
    // Debug/test hook: drive a transfer without the native file picker.
    const globalWindow = window as unknown as {
      __klypLocal?: {
        state: () => LocalEngineState | null;
        engine: typeof localEngine;
        sendToPeerName: (peerName: string, file: File) => Promise<void>;
        lastFileUrl: string | null;
      };
    };
    globalWindow.__klypLocal = {
      state: () => stateRef.current,
      engine: localEngine,
      sendToPeerName: (peerName, file) => {
        const peer = stateRef.current?.peers.find((p) => p.name === peerName);
        if (!peer) return Promise.reject(new Error(`No nearby device named “${peerName}”.`));
        return localEngine.sendTo(peer.id, file);
      },
      lastFileUrl: null,
    };
    return () => {
      unsubscribe();
    };
  }, [fallbackName]);

  // Rate and ETA need a clock tick between chunk events to stay honest. The
  // first tick lands 500ms in; until then the rate reads as an em dash.
  const hasProgress = (state?.progresses?.length ?? 0) > 0;
  useEffect(() => {
    if (!hasProgress) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [hasProgress]);

  const retryJoin = useCallback(async () => {
    setError(null);
    try {
      await localEngine.join(fallbackName, { rejoining: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join the nearby room.");
    }
  }, [fallbackName]);

  const openPickerFor = useCallback((peerId: string) => {
    sendTargetRef.current = `ONE:${peerId}`;
    fileInputRef.current?.click();
  }, []);

  /** Selecting a device opens (or focuses) its own transfer space card;
      the nearby-graph section collapses as soon as a device connects. */
  const openSpace = useCallback((peerId: string) => {
    setSpaces((cur) => (cur.includes(peerId) ? cur : [...cur, peerId]));
    setShowDevices(false);
  }, []);

  /** "Connect another device" reveals the nearby-devices graph to pick from. */
  const openDevices = useCallback(() => {
    setShowDevices(true);
  }, []);

  const sendFilesToTarget = useCallback(
    (target: string | null, files: File[]) => {
      if (!target || files.length === 0) return;
      const peerId = target.startsWith("ONE:") ? target.slice(4) : null;
      if (!peerId) return;
      setWaitingPeer(peerId);
      void localEngine
        .sendTo(peerId, files[0], files.slice(1))
        .catch((err: unknown) =>
          setError(err instanceof Error ? err.message : "Could not start the transfer."),
        );
    },
    [],
  );

  const sendFile = useCallback(
    (peerId: string, file: File, more?: File[]) => {
      setWaitingPeer(peerId);
      void localEngine
        .sendTo(peerId, file, more)
        .catch((err: unknown) =>
          setError(err instanceof Error ? err.message : "Could not start the transfer."),
        );
    },
    [],
  );

  const onFilePicked = useCallback(
    (list: FileList | null) => {
      const target = sendTargetRef.current;
      sendTargetRef.current = null;
      const files: File[] = [];
      if (list) {
        for (let i = 0; i < list.length && files.length < 10; i++) {
          const picked = list.item(i);
          if (picked) files.push(picked);
        }
      }
      if (!target || files.length === 0) return;
      sendFilesToTarget(target, files);
    },
    [sendFilesToTarget],
  );

  if (state === null) return null;

  if (state.status === "joining") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-4 py-16">
        <p className="font-display accent-text text-lg font-semibold">
          {state.rejoining ? "Rejoining the room…" : "Looking for nearby devices…"}
        </p>
      </div>
    );
  }

  if (state.status === "offline" || state.status === "error") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-4 py-16">
        <div className="w-full max-w-md">
          <h1 className="font-display text-center text-3xl font-extrabold tracking-tight sm:text-4xl">
            klyp Local.
            <br />
            <span className="accent-text">Same Wi-Fi, zero cloud.</span>
          </h1>
          <p className="mx-auto mt-4 max-w-sm text-center text-sm text-slate-400">
            This page joins your Wi-Fi room automatically — no account, no setup. Devices that
            share your network show up here, and files travel straight between them.
          </p>

          <div className="glass-strong-tinted mt-10 rounded-3xl p-6 text-center sm:p-8">
            {state.status === "error" ? (
              <>
                <p className="text-sm font-semibold text-red-300">
                  Couldn&apos;t reach the nearby-device room
                </p>
                <p className="mt-1.5 text-xs text-slate-500">
                  {error ?? "Check that this device is online and try again."}
                </p>
                <button
                  type="button"
                  onClick={() => void retryJoin()}
                  className="mt-6 flex h-12 w-full items-center justify-center rounded-full bg-white text-sm font-semibold text-slate-950 shadow-[0_0_28px_rgba(165,180,252,0.35)] transition-shadow hover:shadow-[0_0_40px_rgba(165,180,252,0.55)]"
                >
                  Try again
                </button>
              </>
            ) : (
              <>
                <p className="text-sm font-semibold">Looking for nearby devices…</p>
                <p className="mt-1.5 text-xs text-slate-500">
                  You&apos;ll join as <span className="text-slate-300">{fallbackName}</span> — no
                  need to name this device.
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  const incoming = state.incomingRequest;
  const progresses = state.progresses ?? [];
  const busy = progresses.length > 0;

  /** Receivers stay clickable; only peers already in a transfer are locked. */
  const sendDisabledFor = (peerId: string): boolean =>
    incoming !== null ||
    waitingPeer !== null ||
    progresses.some((p) => p.peerId === peerId);

  /** Renders one device blip row (list) with the connecting state. */
  const renderPeerRow = (peer: LocalPeer) => {
    const connecting =
      (state.activeSendPeers ?? []).includes(peer.id) ||
      progresses.some((p) => p.peerId === peer.id) ||
      incoming?.peerId === peer.id;
    return (
      <li
        key={peer.id}
        onClick={() => openSpace(peer.id)}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setDropPeerId(peer.id);
        }}
        onDragLeave={() => setDropPeerId((cur) => (cur === peer.id ? null : cur))}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          dragDepth.current = 0;
          setDragOver(false);
          setDropPeerId(null);
          const files = e.dataTransfer?.files;
          if (!files || files.length === 0) return;
          const list: File[] = [];
          for (let i = 0; i < files.length && list.length < 10; i++) {
            const picked = files.item(i);
            if (picked) list.push(picked);
          }          if (list.length > 0) {
            openSpace(peer.id);
            sendFile(peer.id, list[0], list.slice(1));
          }
        }}
        className={`glass flex cursor-pointer items-center justify-between rounded-xl px-4 py-3 transition-all ${
          dropPeerId === peer.id
            ? "border border-cyan-300/70 bg-cyan-300/10 shadow-[0_0_36px_rgba(103,232,249,0.25)]"
            : ""
        } ${connecting ? "ring-1 ring-cyan-300/50" : ""}`
      }
      >
        <span className="flex min-w-0 items-center gap-3">
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            {connecting ? (
              <>
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-300 opacity-70" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-amber-300" />
              </>
            ) : (
              <>
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400" />
              </>
            )}
          </span>
          <span className="min-w-0 truncate text-sm">{peer.name}</span>
          {connecting && (
            <span className="shrink-0 rounded-full bg-amber-300/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
              Connecting
            </span>
          )}
        </span>
        <button
          type="button"
          onClick={() => openSpace(peer.id)}
          disabled={sendDisabledFor(peer.id)}
          className="relative z-10 ml-4 shrink-0 rounded-full bg-white/10 px-3.5 py-1.5 text-xs font-semibold text-slate-100 transition-colors hover:bg-white/20 disabled:opacity-40"
        >
          Connect
        </button>
      </li>
    );
  };

  return (
    <div className="flex flex-1 flex-col items-center justify-center px-4 py-16">
      <div
        className={`w-full ${
          spaces.length >= 2 || showDevices ? "max-w-4xl" : "max-w-md"
        }`}
      >
        <h1 className="font-display text-center text-3xl font-extrabold tracking-tight sm:text-4xl">
          Nearby devices.
          <br />
          <span className="accent-text">Tap one to connect.</span>
        </h1>
        <p className="mx-auto mt-4 max-w-sm text-center text-sm text-slate-400">
          You are visible as{" "}
          <span className="font-medium text-slate-200">{state.selfName}</span>. Transfers go
          device-to-device over your Wi-Fi and never touch the cloud.
        </p>

        {showDevices && (
        <div
          className={`glass-strong-tinted mx-auto mt-10 rounded-3xl p-6 transition-shadow sm:p-8 ${
            dragOver && state.peers.length > 0
              ? "shadow-[0_0_48px_rgba(103,232,249,0.28)] ring-1 ring-cyan-300/60"
              : ""
          }`}
          onDragEnter={() => {
            dragDepth.current += 1;
            setDragOver(true);
          }}
          onDragLeave={() => {
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (dragDepth.current === 0) setDragOver(false);
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            dragDepth.current = 0;
            setDragOver(false);
            setDropPeerId(null);
            const files = e.dataTransfer?.files;
            if (!files || files.length === 0) return;
            const list: File[] = [];
            for (let i = 0; i < files.length && list.length < 10; i++) {
              const picked = files.item(i);
              if (picked) list.push(picked);
            }
            const peer = state.peers.length === 1 ? state.peers[0] : null;
            if (peer) sendFile(peer.id, list[0], list.slice(1));
            else if (state.peers.length > 1)
              setError("Drop the file onto a device to send it.");
          }}
        >
          <div className="mb-4 flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">
              Devices nearby
            </span>
            <button
              type="button"
              onClick={() => void localEngine.refresh()}
              disabled={state.refreshing}
              className="flex h-8 items-center gap-1.5 rounded-full border border-white/15 px-3 text-xs font-medium text-slate-300 transition-colors hover:bg-white/10 hover:text-white disabled:opacity-50"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
                className={`h-3.5 w-3.5 ${state.refreshing ? "animate-spin" : ""}`}
              >
                <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
                <path d="M21 3v5h-5" />
                <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
                <path d="M8 16H3v5" />
              </svg>
              {state.refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </div>

          {state.peers.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/20 px-6 py-10 text-center">
              <div className="relative mx-auto h-24 w-24" aria-hidden>
                <div className="radar-ring" />
                <div className="radar-ring" style={{ animationDelay: "-0.93s" }} />
                <div className="radar-ring" style={{ animationDelay: "-1.87s" }} />
                <div className="radar-sweep" />
                <div className="absolute left-1/2 top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-cyan-300 shadow-[0_0_16px_rgba(103,232,249,0.9)]" />
              </div>
              <p className="mt-5 text-sm font-semibold">Searching for nearby devices…</p>
              <p className="mt-1 text-xs text-slate-500">
                Open klyp Local on another device connected to the same Wi-Fi.
              </p>
            </div>
          ) : (
            <>
              {/* Devices first appear on the map: this device at the center,
                  nearby devices as blips whose position is stable per id and
                  pulse amber while that device is being connected. */}
              <div
                className="relative mx-auto h-56 w-56 overflow-hidden rounded-full border border-white/10 bg-white/[0.03]"
                aria-label="Nearby devices map"
              >
                <div className="radar-ring" />
                <div className="radar-ring" style={{ animationDelay: "-1.4s" }} />
                <div className="radar-sweep" />
                <span className="absolute left-1/2 top-1/2 flex h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-cyan-300 shadow-[0_0_16px_rgba(103,232,249,0.9)]" />
                {/* crosshair */}
                <span className="absolute left-1/2 top-0 h-full w-px -translate-x-1/2 bg-white/5" />
                <span className="absolute left-0 top-1/2 h-px w-full -translate-y-1/2 bg-white/5" />

                {state.peers.map((peer) => {
                  const connecting =
                    (state.activeSendPeers ?? []).includes(peer.id) ||
                    progresses.some((p) => p.peerId === peer.id) ||
                    incoming?.peerId === peer.id;
                  const pos = blipTransform(peer.id);
                  const spaced = spaces.includes(peer.id);
                  return (
                    <button
                      key={peer.id}
                      type="button"
                      onClick={() => openSpace(peer.id)}
                      title={spaced ? `${peer.name} — space open` : `Connect to ${peer.name}`}
                      disabled={sendDisabledFor(peer.id)}
                      className="group absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center focus:outline-none disabled:opacity-50"
                      style={pos}
                    >
                      <span
                        className={`relative flex h-3 w-3 items-center justify-center rounded-full transition-colors ${
                          connecting ? "bg-amber-300" : spaced ? "bg-cyan-300" : "bg-emerald-400"
                        }`}
                      >
                        <span
                          className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${
                            connecting ? "bg-amber-300" : spaced ? "bg-cyan-300" : "bg-emerald-400"
                          }`}
                        />
                      </span>
                      <span
                        className={`mt-1 max-w-[84px] truncate rounded-full px-1.5 text-[10px] font-medium transition-colors ${
                          connecting
                            ? "bg-amber-300/15 text-amber-200"
                            : spaced
                              ? "bg-cyan-300/15 text-cyan-200"
                              : "bg-slate-950/60 text-slate-300 group-hover:text-cyan-200"
                        }`}
                      >
                        {peer.name}
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="mb-3 text-center text-xs text-slate-500">
                {state.peers.length === 1
                  ? "1 device in range — tap a blip or a row to connect."
                  : `${state.peers.length} devices in range — tap a blip or a row to connect.`}
              </p>

              <ul className="space-y-2">{state.peers.map(renderPeerRow)}</ul>

            </>
          )}

          {dragOver && state.peers.length > 0 && (
            <p className="mt-3 text-center text-xs text-cyan-300">
              {state.peers.length === 1
                ? `Release to send to ${state.peers[0].name}.`
                : "Release on a device to send the file."}
            </p>
          )}
        </div>
        )}

        {/* Connected devices become standalone cards — one per user, laid
            side by side like the playing-card reference and equal in size.
            Files can be dropped straight onto a device's card. */}
        {spaces.length > 0 && (
          <div
            className={`mt-5 grid items-stretch gap-4 ${
              spaces.length === 1 ? "" : "sm:grid-cols-2 lg:grid-cols-3"
            }`}
          >
            {spaces.map((spaceId) => {
            const spacePeer = state.peers.find((p) => p.id === spaceId);
            if (!spacePeer) return null;
            const spaceProgress = progresses.filter((p) => p.peerId === spaceId);
            const spaceWaiting = waitingPeer === spaceId && spaceProgress.length === 0;
            const connecting =
              (state.activeSendPeers ?? []).includes(spaceId) ||
              spaceProgress.length > 0 ||
              incoming?.peerId === spaceId;
            const spaceReceipt = state.receipt?.peerId === spaceId ? state.receipt : null;
            const spaceTrusted = (state.trusted ?? []).some(
              (t) => t.name === spacePeer.name,
            );
            return (
              <div
                key={spaceId}
                className={`glass-strong-tinted rise-in rounded-3xl p-6 transition-shadow ${
                  dropPeerId === spaceId
                    ? "shadow-[0_0_48px_rgba(103,232,249,0.28)] ring-1 ring-cyan-300/60"
                    : ""
                }`}
                onDragEnter={() => {
                  dragDepth.current += 1;
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDropPeerId(spaceId);
                }}
                onDragLeave={() => {
                  dragDepth.current = Math.max(0, dragDepth.current - 1);
                  if (dragDepth.current === 0) setDropPeerId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  dragDepth.current = 0;
                  setDropPeerId(null);
                  const files = e.dataTransfer?.files;
                  if (!files || files.length === 0) return;
                  const list: File[] = [];
                  for (let i = 0; i < files.length && list.length < 10; i++) {
                    const picked = files.item(i);
                    if (picked) list.push(picked);
                  }
                  if (list.length > 0) sendFile(spaceId, list[0], list.slice(1));
                }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <p className="text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">
                      Device space
                    </p>
                    {spaceTrusted && (
                      <button
                        type="button"
                        onClick={() => localEngine.forgetTrusted(spacePeer.name)}
                        title="Files from this device are accepted automatically. Click to forget it."
                        className="shrink-0 rounded-full bg-emerald-400/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300 transition-colors hover:bg-emerald-400/20"
                      >
                        Trusted
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSpaces((cur) => cur.filter((id) => id !== spaceId))}
                    disabled={spaceProgress.length > 0 || spaceWaiting}
                    aria-label="Close space"
                    title={
                      spaceProgress.length > 0 || spaceWaiting
                        ? "Wait for the transfer to end before closing."
                        : "Close this space"
                    }
                    className="shrink-0 rounded-full p-1.5 text-slate-500 transition-colors hover:bg-white/10 hover:text-slate-200 disabled:opacity-40 disabled:hover:border-transparent"
                  >
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden
                      className="h-3.5 w-3.5"
                    >
                      <path d="M18 6 6 18" />
                      <path d="m6 6 12 12" />
                    </svg>
                  </button>
                </div>

                <div className="mt-2 flex min-w-0 items-center gap-2 text-sm">
                  <span className="truncate font-medium text-slate-100">
                    {state.selfName}
                  </span>
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden
                    className="h-4 w-4 shrink-0 text-cyan-300"
                  >
                    <path d="M8 7h12m0 0-3-3m3 3-3 3M16 17H4m0 0 3 3m-3-3 3-3" />
                  </svg>
                  <span className="truncate font-medium text-slate-100">
                    {spacePeer.name}
                  </span>
                  {connecting && (
                    <span className="shrink-0 rounded-full bg-amber-300/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                      Connecting
                    </span>
                  )}
                </div>

                {spaceProgress.length === 0 && !spaceWaiting && (
                  <p className="mt-3 text-xs text-slate-500">
                    Choose or drop up to 10 files to send to
                    <span className="text-slate-300"> {spacePeer.name}</span>.
                  </p>
                )}

                {spaceProgress.length === 0 && (
                  <button
                    type="button"
                    onClick={() => openPickerFor(spaceId)}
                    disabled={sendDisabledFor(spaceId)}
                    className="mt-3 flex h-10 w-full items-center justify-center gap-2 rounded-full bg-white/10 px-4 text-xs font-semibold text-slate-100 transition-colors hover:bg-white/20 disabled:opacity-40"
                  >
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden
                      className="h-4 w-4 text-cyan-300"
                    >
                      <path d="M12 19V5m0 0-6 6m6-6 6 6" />
                    </svg>
                    Choose files
                  </button>
                )}

                {spaceWaiting && (
                  <div className="rise-in mt-4 flex items-center justify-between gap-3 rounded-2xl border border-amber-300/20 bg-amber-300/[0.06] px-4 py-3">
                    <span className="flex min-w-0 items-center gap-2 text-xs text-amber-200">
                      <span className="relative flex h-2 w-2 shrink-0">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-300 opacity-70" />
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-300" />
                      </span>
                      <span className="truncate">Waiting for {spacePeer.name} to accept…</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        localEngine.cancelSend(spaceId);
                        setWaitingPeer(null);
                      }}
                      className="shrink-0 rounded-full border border-amber-300/30 px-3 py-1 text-[11px] font-semibold text-amber-200 transition-colors hover:bg-amber-300/10"
                    >
                      Cancel
                    </button>
                  </div>
                )}

                {spaceProgress.map((p) => {
                  const pPct =
                    p.fileSize > 0
                      ? Math.min(100, Math.round((p.sentBytes / p.fileSize) * 100))
                      : 0;
                  return (
                    <div key={p.fileName} className="rise-in mt-4 rounded-2xl border border-white/10 bg-white/[0.04] p-4">
                      <div className="flex items-center justify-between gap-3 text-xs">
                        <span className="flex min-w-0 items-center gap-1.5 text-slate-400">
                          <svg
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden
                            className={`h-3.5 w-3.5 shrink-0 ${
                              p.direction === "send" ? "text-violet-300" : "text-cyan-300"
                            }`}
                          >
                            {p.direction === "send" ? (
                              <path d="M12 19V5m0 0-6 6m6-6 6 6" />
                            ) : (
                              <path d="M12 5v14m0 0 6-6m-6 6-6-6" />
                            )}
                          </svg>
                          <span className="truncate">
                            {p.direction === "send" ? "Sending" : "Receiving"}
                            {p.fileCount && p.fileCount > 1
                              ? ` · file ${p.fileIndex}/${p.fileCount}`
                              : ""}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-2">
                          <span className="text-sm font-semibold tabular-nums text-cyan-300">
                            {pPct}%
                          </span>
                          {p.direction === "send" && (
                            <button
                              type="button"
                              onClick={() => localEngine.cancelSend(spaceId)}
                              aria-label="Cancel transfer"
                              className="rounded-full p-1.5 text-slate-500 transition-colors hover:bg-white/10 hover:text-red-300"
                            >
                              <svg
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden
                                className="h-3.5 w-3.5"
                              >
                                <path d="M18 6 6 18" />
                                <path d="m6 6 12 12" />
                              </svg>
                            </button>
                          )}
                        </span>
                      </div>
                      <p className="mt-1.5 truncate text-xs text-slate-500">“{p.fileName}”</p>

                      <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-white/10">
                        <div
                          className="shimmer-bar relative h-full overflow-hidden rounded-full bg-gradient-to-r from-violet-400 via-indigo-400 to-cyan-300 shadow-[0_0_16px_rgba(165,180,252,0.55)] transition-[width] duration-200 ease-out"
                          style={{ width: `${pPct}%` }}
                        />
                      </div>

                      <div className="mt-2 flex items-center justify-between text-[11px] tabular-nums text-slate-500">
                        <span>
                          {formatBytes(p.sentBytes)} of {formatBytes(p.fileSize)}
                        </span>
                        <span>
                          {p.direction === "send" && p.sentBytes > 0 && now > p.startedAt
                            ? formatRate(p.sentBytes, now - p.startedAt)
                            : "—"}
                          {formatEta(p) ? ` · ${formatEta(p)}` : ""}
                        </span>
                      </div>
                    </div>
                  );
                })}

                {spaceReceipt && (
                  <div className="rise-in mt-4 flex items-center justify-between gap-3 rounded-2xl border border-emerald-400/20 bg-emerald-400/[0.07] px-4 py-3">
                    <span className="flex min-w-0 items-center gap-3">
                      <span className="check-pop flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-emerald-400/15">
                        <svg
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden
                          className="h-4 w-4 text-emerald-300"
                        >
                          <path d="M20 6 9 17l-5-5" />
                        </svg>
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-slate-100">
                          {spaceReceipt.direction === "send" ? "Sent" : "Received"} “{
                            spaceReceipt.fileName
                          }”
                        </span>
                        <span className="block text-xs text-slate-500">
                          {formatBytes(spaceReceipt.fileSize)}
                        </span>
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => localEngine.dismissReceipt()}
                      aria-label="Dismiss"
                      className="shrink-0 rounded-full p-1.5 text-slate-500 transition-colors hover:bg-white/10 hover:text-slate-200"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden
                        className="h-3.5 w-3.5"
                      >
                        <path d="M18 6 6 18" />
                        <path d="m6 6 12 12" />
                      </svg>
                    </button>
                  </div>
                )}
              </div>
            );
            })}
            </div>
          )}

          <button
            type="button"
            onClick={openDevices}
            className={`flex h-10 w-full items-center justify-center gap-2 rounded-full bg-white/10 px-4 text-xs font-semibold text-slate-100 transition-colors hover:bg-white/20 ${
              spaces.length > 0 ? "mt-5" : ""
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
              className="h-4 w-4 text-cyan-300"
            >
              <path d="M12 5v14m-7-7h14" />
            </svg>
            Connect another device
          </button>
          {spaces.length === 0 && (
            <p className="mt-2 text-center text-xs text-slate-500">
              No device spaces yet — connect one and its card appears here.
            </p>
          )}
          {state.lastEvent && !busy && !state.receipt && (
            <p className="mt-5 text-center text-xs text-slate-400">{state.lastEvent}</p>
          )}

          {error && (
            <p className="mt-4 rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">
              {error}
            </p>
          )}

          <button
            type="button"
            onClick={() => localEngine.leave()}
            className="mt-6 flex h-11 w-full items-center justify-center rounded-full border border-white/15 text-sm font-medium text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
          >
            Leave the room
          </button>

        <p className="mt-6 text-center text-xs text-slate-500">
          Both devices must be on the same Wi-Fi. Some office or school networks block
          device-to-device connections.
        </p>
      </div>

      {/* Hidden picker: multiple files allowed; routing depends on which Send */}
      {/* button opened it (one device or "send to all"). */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          onFilePicked(e.target.files);
          e.target.value = "";
        }}
      />

      {/* Incoming request prompt. */}
      {incoming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 px-4 backdrop-blur-sm">
          <div className="glass-strong-tinted rise-in w-full max-w-sm rounded-3xl p-6 text-center">
            <span
              className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-cyan-300/10"
              aria-hidden
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-5 w-5 text-cyan-300"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <path d="m7 10 5 5 5-5" />
                <path d="M12 15V3" />
              </svg>
            </span>
            <p className="mt-3 text-sm font-semibold">
              {incoming.peerName} wants to send you
            </p>
            {incoming.files.length === 1 ? (
              <p className="mt-1 truncate text-sm text-slate-300">
                “{incoming.files[0].fileName}”{" "}
                <span className="text-slate-500">({formatBytes(incoming.files[0].fileSize)})</span>
              </p>
            ) : (
              <div className="mt-1.5 text-sm text-slate-300">
                <span className="font-semibold text-slate-100">
                  {incoming.files.length} files
                </span>
                <span className="text-slate-500">
                  {" "}({formatBytes(
                    incoming.files.reduce((sum, f) => sum + f.fileSize, 0),
                  )}{" "}
                  total)
                </span>
                <span className="mt-1 block truncate text-xs text-slate-500">
                  {incoming.files.map((f) => f.fileName).join(", ")}
                </span>
              </div>
            )}
            <p className="mt-4 text-[11px] text-slate-500">
              Accepting remembers this device — its next transfer starts without a prompt.
            </p>
            <div className="mt-4 grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={incoming.decline}
                className="h-11 rounded-full border border-white/15 text-sm font-medium text-slate-300 transition-colors hover:bg-white/10"
              >
                Decline
              </button>
              <button
                type="button"
                onClick={incoming.accept}
                className="h-11 rounded-full bg-white text-sm font-semibold text-slate-950 shadow-[0_0_28px_rgba(165,180,252,0.35)] transition-shadow hover:shadow-[0_0_40px_rgba(165,180,252,0.55)]"
              >
                Accept
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
