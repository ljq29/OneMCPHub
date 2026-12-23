import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiResponse, ServerResourceSnapshot } from '@/types';
import { apiGet } from '@/utils/fetchInterceptor';

const DEFAULT_REFRESH_MS = 15000;

export const useServerResources = (refreshMs = DEFAULT_REFRESH_MS) => {
  const [resources, setResources] = useState<ServerResourceSnapshot | null>(null);
  const inFlightRef = useRef(false);

  const load = useCallback(async (force = false) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const response = await apiGet<ApiResponse<ServerResourceSnapshot>>(
        `/servers/resources${force ? '?refresh=true' : ''}`,
      );
      if (response?.success && response.data) {
        setResources(response.data);
      }
    } catch {
      // Resource stats are optional; keep the last snapshot on failures.
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, refreshMs);
    return () => window.clearInterval(timer);
  }, [load, refreshMs]);

  const refresh = useCallback(() => load(true), [load]);
  return { resources, refresh };
};
