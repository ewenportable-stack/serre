import { create } from "zustand";
import { createId } from "../utils/id";
import {
  fetchActuatorState,
  fetchHistory,
  fetchLatestReading,
  sendActuatorCommand,
  type RawReading,
} from "../api/client";

export interface SensorReading {
  t: number;
  value: number;
  /** Seconde valeur pour les capteurs combinés (ex: humidité du capteur température/humidité). */
  value2?: number;
}

/** Nombre de points conservés côté client pour le petit historique affiché sur le plan live. */
const HISTORY_LENGTH = 60;

function toReading(raw: RawReading): SensorReading | null {
  if (raw.t === null || raw.value === null) return null;
  return { t: new Date(raw.t).getTime(), value: raw.value, value2: raw.value2 ?? undefined };
}

/** 0 = dimanche ... 6 = samedi, comme Date.getDay(). */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface ActuatorSchedule {
  id: string;
  /** Heure de démarrage au format "HH:MM" (24h). */
  startTime: string;
  durationMinutes: number;
  days: Weekday[];
  enabled: boolean;
  label?: string;
}

interface LiveState {
  /** Marche/arrêt manuel (bouton dans la popup). */
  actuatorManualOn: Record<string, boolean>;
  /** Instant (epoch ms) de fin du minuteur en cours, ou absent si aucun minuteur actif. */
  actuatorTimerEndsAt: Record<string, number>;
  actuatorSchedules: Record<string, ActuatorSchedule[]>;
  /** Recalculé à chaque tick : une programmation est-elle active à l'instant présent ? */
  actuatorScheduleActive: Record<string, boolean>;
  /** Dernière commande effectivement envoyée au backend, pour ne republier qu'au changement. */
  actuatorLastCommanded: Record<string, boolean>;
  /** État confirmé par le backend (réponse de la dernière commande ou lecture d'état). */
  actuatorReportedOn: Record<string, boolean>;

  history: Record<string, SensorReading[]>;
  /** Message de la dernière erreur réseau rencontrée (null si le backend répond normalement). */
  connectionError: string | null;

  setActuatorManual: (id: string, on: boolean) => void;
  startActuatorTimer: (id: string, minutes: number) => void;
  cancelActuatorTimer: (id: string) => void;

  addSchedule: (actuatorId: string, schedule: Omit<ActuatorSchedule, "id">) => void;
  updateSchedule: (actuatorId: string, scheduleId: string, patch: Partial<ActuatorSchedule>) => void;
  removeSchedule: (actuatorId: string, scheduleId: string) => void;

  /** Interroge le backend pour la dernière mesure de chaque capteur et l'ajoute à l'historique local. */
  syncSensors: (sensorNodeIds: string[]) => Promise<void>;
  /** Charge l'historique complet d'un capteur depuis le backend (InfluxDB), pour le graphique détaillé. */
  loadSensorHistory: (nodeId: string, minutes?: number) => Promise<void>;
  /** Recalcule l'état désiré de chaque actionneur et le pousse au backend s'il a changé. */
  syncActuators: (actuatorIds: string[]) => Promise<void>;
  reset: () => void;
}

/** État désiré d'un actionneur d'après les contrôles locaux (manuel, minuteur, programmation). */
function computeDesiredOn(state: LiveState, id: string, now: number): boolean {
  if (state.actuatorManualOn[id]) return true;
  if (state.actuatorTimerEndsAt[id] !== undefined && state.actuatorTimerEndsAt[id] > now) return true;
  return !!state.actuatorScheduleActive[id];
}

export const useLiveStore = create<LiveState>((set, get) => ({
  actuatorManualOn: {},
  actuatorTimerEndsAt: {},
  actuatorSchedules: {},
  actuatorScheduleActive: {},
  actuatorLastCommanded: {},
  actuatorReportedOn: {},
  history: {},
  connectionError: null,

  setActuatorManual: (id, on) => set((state) => ({ actuatorManualOn: { ...state.actuatorManualOn, [id]: on } })),

  startActuatorTimer: (id, minutes) =>
    set((state) => ({
      actuatorTimerEndsAt: { ...state.actuatorTimerEndsAt, [id]: Date.now() + minutes * 60_000 },
    })),

  cancelActuatorTimer: (id) =>
    set((state) => {
      const next = { ...state.actuatorTimerEndsAt };
      delete next[id];
      return { actuatorTimerEndsAt: next };
    }),

  addSchedule: (actuatorId, schedule) =>
    set((state) => ({
      actuatorSchedules: {
        ...state.actuatorSchedules,
        [actuatorId]: [...(state.actuatorSchedules[actuatorId] ?? []), { ...schedule, id: createId("schedule") }],
      },
    })),

  updateSchedule: (actuatorId, scheduleId, patch) =>
    set((state) => ({
      actuatorSchedules: {
        ...state.actuatorSchedules,
        [actuatorId]: (state.actuatorSchedules[actuatorId] ?? []).map((s) => (s.id === scheduleId ? { ...s, ...patch } : s)),
      },
    })),

  removeSchedule: (actuatorId, scheduleId) =>
    set((state) => ({
      actuatorSchedules: {
        ...state.actuatorSchedules,
        [actuatorId]: (state.actuatorSchedules[actuatorId] ?? []).filter((s) => s.id !== scheduleId),
      },
    })),

  syncSensors: async (sensorNodeIds) => {
    if (sensorNodeIds.length === 0) return;
    try {
      const results = await Promise.all(
        sensorNodeIds.map(async (id) => [id, await fetchLatestReading(id)] as const),
      );
      set((state) => {
        const nextHistory = { ...state.history };
        for (const [id, raw] of results) {
          const reading = toReading(raw);
          if (!reading) continue;
          const existing = nextHistory[id] ?? [];
          const last = existing[existing.length - 1];
          if (last && last.t === reading.t) continue; // Pas de nouvelle mesure depuis le dernier passage.
          nextHistory[id] = [...existing, reading].slice(-HISTORY_LENGTH);
        }
        return { history: nextHistory, connectionError: null };
      });
    } catch (err) {
      set({ connectionError: err instanceof Error ? err.message : "Backend indisponible" });
    }
  },

  loadSensorHistory: async (nodeId, minutes = 60) => {
    try {
      const raw = await fetchHistory(nodeId, minutes);
      const readings = raw.map(toReading).filter((r): r is SensorReading => r !== null);
      set((state) => ({ history: { ...state.history, [nodeId]: readings }, connectionError: null }));
    } catch (err) {
      set({ connectionError: err instanceof Error ? err.message : "Backend indisponible" });
    }
  },

  syncActuators: async (actuatorIds) => {
    if (actuatorIds.length === 0) return;
    const now = Date.now();

    set((state) => {
      const timerEndsAt = { ...state.actuatorTimerEndsAt };
      let timersChanged = false;
      for (const id of actuatorIds) {
        if (timerEndsAt[id] !== undefined && timerEndsAt[id] <= now) {
          delete timerEndsAt[id];
          timersChanged = true;
        }
      }

      const nowDate = new Date(now);
      const nowMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();
      const today = nowDate.getDay() as Weekday;
      const scheduleActive: Record<string, boolean> = { ...state.actuatorScheduleActive };
      for (const id of actuatorIds) {
        const schedules = state.actuatorSchedules[id] ?? [];
        scheduleActive[id] = schedules.some((s) => {
          if (!s.enabled || !s.days.includes(today)) return false;
          const [h, m] = s.startTime.split(":").map(Number);
          const startMin = h * 60 + m;
          return nowMinutes >= startMin && nowMinutes < startMin + s.durationMinutes;
        });
      }

      return {
        actuatorScheduleActive: scheduleActive,
        ...(timersChanged ? { actuatorTimerEndsAt: timerEndsAt } : {}),
      };
    });

    const state = get();
    try {
      const results = await Promise.all(
        actuatorIds.map(async (id) => {
          const desired = computeDesiredOn(state, id, now);
          const knownLocally = state.actuatorLastCommanded[id] !== undefined;
          if (!knownLocally && !desired) {
            // Premier contact sans intention locale (pas de manuel/minuteur/programmation actif) :
            // on adopte l'état réel déjà en place côté appareil plutôt que d'envoyer un OFF qui
            // l'écraserait (ex: une vanne laissée ouverte par une session précédente). On reporte
            // aussi cet état sur "manuel" pour que le prochain passage ne le réécrase pas aussitôt.
            const res = await fetchActuatorState(id);
            return { id, lastCommanded: res.on, reported: res.on, adoptManual: res.on };
          }
          // On republie une commande uniquement si l'état désiré a changé depuis la dernière fois.
          if (state.actuatorLastCommanded[id] !== desired) {
            const res = await sendActuatorCommand(id, desired);
            return { id, lastCommanded: desired, reported: res.on, adoptManual: null };
          }
          const res = await fetchActuatorState(id);
          return { id, lastCommanded: desired, reported: res.on, adoptManual: null };
        }),
      );
      set((s) => {
        const lastCommanded = { ...s.actuatorLastCommanded };
        const reported = { ...s.actuatorReportedOn };
        const manualOn = { ...s.actuatorManualOn };
        for (const r of results) {
          lastCommanded[r.id] = r.lastCommanded;
          reported[r.id] = r.reported;
          if (r.adoptManual !== null) manualOn[r.id] = r.adoptManual;
        }
        return {
          actuatorLastCommanded: lastCommanded,
          actuatorReportedOn: reported,
          actuatorManualOn: manualOn,
          connectionError: null,
        };
      });
    } catch (err) {
      set({ connectionError: err instanceof Error ? err.message : "Backend indisponible" });
    }
  },

  reset: () =>
    set({
      actuatorManualOn: {},
      actuatorTimerEndsAt: {},
      actuatorSchedules: {},
      actuatorScheduleActive: {},
      actuatorLastCommanded: {},
      actuatorReportedOn: {},
      history: {},
      connectionError: null,
    }),
}));

/** Un actionneur est affiché actif quand le backend confirme cet état (dernière commande ou lecture). */
export function useIsActuatorOn(id: string): boolean {
  return useLiveStore((s) => !!s.actuatorReportedOn[id]);
}

export const WEEKDAY_LABELS: Record<Weekday, string> = {
  1: "Lun",
  2: "Mar",
  3: "Mer",
  4: "Jeu",
  5: "Ven",
  6: "Sam",
  0: "Dim",
};

export const ALL_WEEKDAYS: Weekday[] = [1, 2, 3, 4, 5, 6, 0];
