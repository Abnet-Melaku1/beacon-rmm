import {
  deviceListSchema,
  EVENTS_PATH,
  metricHistorySchema,
  type MetricRange,
  type UserProfile,
  userProfileSchema,
} from '@beacon/shared';
import {
  keepPreviousData,
  QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ApiError, createApiClient, NotLoggedInError } from './client.js';
import { type LiveStatus, startLiveUpdates } from './live-updates.js';

export const api = createApiClient();

const ME_KEY = ['me'] as const;

/** Without live updates: the agents' heartbeat interval, since polling faster shows the same data. */
const DEVICE_REFRESH_MS = 10_000;

/** With live updates, a slow poll only in case an event was lost on the way. */
const LIVE_SAFETY_REFRESH_MS = 60_000;

/** Never refetch in a tighter loop than this, whatever the server says. */
const MIN_REFRESH_MS = 250;

/** The finest chart bucket is one minute, so polling more often would show the same points. */
const HISTORY_REFRESH_MS = 60_000;

export function createQueryClient(): QueryClient {
  const queryClient: QueryClient = new QueryClient({
    defaultOptions: {
      queries: {
        // Retrying can fix a blip or a 5xx; it can't fix a 4xx or an ended session.
        retry: (failures, error) =>
          failures < 1 &&
          !(error instanceof NotLoggedInError) &&
          !(error instanceof ApiError && error.status < 500),
      },
    },
  });
  // Any request that finds the session gone sends the user back to the login page.
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.query.state.error instanceof NotLoggedInError) {
      queryClient.setQueryData(ME_KEY, null);
    }
  });
  return queryClient;
}

/** The signed-in user, null when logged out, undefined while the session is being restored. */
export function useCurrentUser() {
  return useQuery({
    queryKey: ME_KEY,
    queryFn: async (): Promise<UserProfile | null> => {
      try {
        return await api.request('/v1/users/me', userProfileSchema);
      } catch (error) {
        if (error instanceof NotLoggedInError) return null;
        throw error;
      }
    },
    staleTime: Infinity,
  });
}

export function useLogin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ email, password }: { email: string; password: string }) =>
      api.login(email, password),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ME_KEY }),
  });
}

export function useLogout() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.logout(),
    // Even if the request failed, this tab forgets the user and everything it loaded.
    onSettled: () => {
      queryClient.removeQueries();
      queryClient.setQueryData(ME_KEY, null);
    },
  });
}

/**
 * Keeps the live-update socket open while mounted. Events only say what changed; the matching
 * queries refetch it. `ready` (on every (re)connect) refetches everything, since events sent while
 * the socket was down are lost.
 */
export function useLiveUpdates(): LiveStatus {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>('connecting');

  useEffect(() => {
    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return startLiveUpdates({
      url: `${scheme}//${window.location.host}${EVENTS_PATH}`,
      token: (options) => api.token(options),
      onStatus: setStatus,
      onLoggedOut: () => {
        queryClient.setQueryData(ME_KEY, null);
      },
      onMessage: (message) => {
        switch (message.type) {
          case 'ready':
            void queryClient.invalidateQueries();
            break;
          case 'devices.changed':
            // Exact: the charts' keys start with 'devices' too, and change only once a minute.
            void queryClient.invalidateQueries({ queryKey: ['devices'], exact: true });
            break;
          case 'alerts.changed':
            void queryClient.invalidateQueries({ queryKey: ['alerts'] });
            break;
        }
      },
    });
  }, [queryClient]);

  return status;
}

export function useDevices(isLive: boolean) {
  return useQuery({
    queryKey: ['devices'],
    queryFn: () => api.request('/v1/devices', deviceListSchema),
    // A device going silent sends no event, so refetch when the server says one turns offline.
    refetchInterval: (query) => {
      const fallback = isLive ? LIVE_SAFETY_REFRESH_MS : DEVICE_REFRESH_MS;
      const statusChange = query.state.data?.statusChangesInMs;
      return statusChange == null
        ? fallback
        : Math.min(fallback, Math.max(MIN_REFRESH_MS, statusChange));
    },
  });
}

export function useMetricHistory(deviceId: string, range: MetricRange) {
  return useQuery({
    queryKey: ['devices', deviceId, 'metrics', range],
    queryFn: () =>
      api.request(
        `/v1/devices/${encodeURIComponent(deviceId)}/metrics?range=${range}`,
        metricHistorySchema,
      ),
    refetchInterval: HISTORY_REFRESH_MS,
    // While a new range loads, the charts keep showing the old one (dimmed) instead of flashing.
    placeholderData: keepPreviousData,
  });
}
