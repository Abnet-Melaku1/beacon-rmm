import {
  deviceListSchema,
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
import { ApiError, createApiClient, NotLoggedInError } from './client.js';

export const api = createApiClient();

const ME_KEY = ['me'] as const;

/** Matches the agents' heartbeat interval: polling faster would only show the same data. */
const DEVICE_REFRESH_MS = 10_000;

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

export function useDevices() {
  return useQuery({
    queryKey: ['devices'],
    queryFn: () => api.request('/v1/devices', deviceListSchema),
    refetchInterval: DEVICE_REFRESH_MS,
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
