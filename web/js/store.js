// localStorage that never throws (private windows, blocked storage).
export const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem("c3-sender." + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try { localStorage.setItem("c3-sender." + key, JSON.stringify(value)); } catch { /* not persisted, fine */ }
  },
  remove(key) {
    try { localStorage.removeItem("c3-sender." + key); } catch { /* fine */ }
  },
};
