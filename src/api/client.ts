/**
 * Client HTTP pour l'API FastAPI (backend/). Base URL configurable via
 * VITE_API_BASE_URL (voir .env.example) ; par défaut le serveur local de dev.
 */
import type { HypervisionConfig } from "../types/hypervision";

const BASE_URL = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, "") ?? "http://localhost:8000";

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...init?.headers },
    });
  } catch {
    throw new ApiError(0, `Serveur backend inaccessible (${BASE_URL}).`);
  }

  if (!res.ok) {
    let message = `Erreur HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.detail) message = typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail);
    } catch {
      // Pas de corps JSON exploitable, on garde le message générique.
    }
    throw new ApiError(res.status, message);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function fetchConfig(): Promise<HypervisionConfig | null> {
  return request<HypervisionConfig>("/api/config").catch((err) => {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  });
}

export function saveConfig(config: HypervisionConfig): Promise<HypervisionConfig> {
  return request<HypervisionConfig>("/api/config", { method: "PUT", body: JSON.stringify(config) });
}

export interface RawReading {
  t: string | null;
  value: number | null;
  value2: number | null;
}

export function fetchLatestReading(nodeId: string): Promise<RawReading> {
  return request<RawReading>(`/api/live/sensors/${encodeURIComponent(nodeId)}/latest`);
}

export function fetchHistory(nodeId: string, minutes = 60): Promise<RawReading[]> {
  return request<RawReading[]>(`/api/live/sensors/${encodeURIComponent(nodeId)}/history?minutes=${minutes}`);
}

export function fetchActuatorState(nodeId: string): Promise<{ on: boolean }> {
  return request(`/api/live/actuators/${encodeURIComponent(nodeId)}/state`);
}

export function sendActuatorCommand(nodeId: string, on: boolean): Promise<{ on: boolean }> {
  return request(`/api/live/actuators/${encodeURIComponent(nodeId)}/command`, {
    method: "POST",
    body: JSON.stringify({ on }),
  });
}
