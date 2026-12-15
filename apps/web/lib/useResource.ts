"use client";
import {
  useState,
  useRef,
  useEffect,
  useCallback,
  useLayoutEffect,
} from "react";
import { message } from "./draft";

type Result<T> = { key: string; data: T | null; error: string | null };
// Switching operating wallets invalidates the rendered value immediately,
// before cleanup can run. A late response cannot repopulate another account.
export function useResource<T>(
  key: string | null,
  read: () => Promise<T>,
  fallback: string,
  pollMs = 0,
) {
  const [result, setResult] = useState<Result<T> | null>(null),
    [revision, bump] = useState(0);
  const op = useRef(read);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    op.current = read;
  });
  useEffect(() => {
    if (!key) {
      setResult(null);
      setPending(false);
      return;
    }
    let live = true,
      timer: ReturnType<typeof setTimeout> | undefined,
      running = false;
    async function refresh() {
      if (!key || !live || running) return;
      running = true;
      if (timer) clearTimeout(timer);
      setPending(true);
      try {
        const data = await op.current();
        if (live) setResult({ key, data, error: null });
      } catch (error) {
        if (live)
          setResult({ key, data: null, error: message(error, fallback) });
      } finally {
        running = false;
        if (live) {
          setPending(false);
          if (pollMs > 0) timer = setTimeout(tick, pollMs);
        }
      }
    }
    function tick() {
      if (document.visibilityState !== "hidden") void refresh();
    }
    void refresh();
    if (pollMs > 0) document.addEventListener("visibilitychange", tick);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [key, pollMs, fallback, revision]);
  const refresh = useCallback(() => bump((r) => r + 1), []);
  const current = key && result?.key === key ? result : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: !!key && !current,
    pending,
    refresh,
  };
}
export function useNow(observation?: unknown) {
  const [now, setNow] = useState(() => Date.now());
  // A portfolio response can be newer than the last one-second tick. Resample
  // local time before paint while retaining the strict future-price rejection.
  useLayoutEffect(() => {
    if (observation !== undefined) setNow(Date.now());
  }, [observation]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
