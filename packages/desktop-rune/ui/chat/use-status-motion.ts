import { useEffect, useState } from "react";

// Give each visible change one full-speed flourish, including the longest shimmer
// sweep (2.2s). A null status leaves the character's normal idle or voice motion alone.
export function useStatusMotion(status: string | number | null, paused: boolean): boolean {
  const [settled, setSettled] = useState<string | number | null>(null);
  useEffect(() => {
    setSettled(null);
    if (status === null) return;
    const timer = setTimeout(() => setSettled(status), 2400);
    return () => clearTimeout(timer);
  }, [status]);
  return !paused && (status === null || status !== settled);
}