const rawApiBaseUrl =
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  'https://api.kurunabot.my.id';

export const API_BASE_URL = rawApiBaseUrl.replace(/\/+$/, '');

export function normalizeBackendUrl(url) {
  if (!url || typeof url !== 'string') return url;
  return url.replace(/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i, API_BASE_URL);
}
