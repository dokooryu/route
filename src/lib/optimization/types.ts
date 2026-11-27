/** JSON contract shared by the comparison UI and the Python optimization API. */
export interface OptimizeCandidate {
  id: string;
  company: string;
  position: string;
  deadlineDate: string;
  deadlineTime: string | null;
  estimatedHours: number;
  priorityScore: number;
}
export interface OptimizeOptions {
  now: string;
  dailyAvailableHours: number;
  todayRemainingHours: number;
  /** Internal Python/test option; the HTTP API always uses the server default. */
  maxNodes?: number;
}
export interface OptimizationInput { candidates: OptimizeCandidate[]; options: OptimizeOptions }
export type ExclusionReason = "deadline-passed" | "insufficient-time" | "lower-total-score";
export interface DeadlineCheckpoint {
  deadlineDate: string;
  deadlineTime: string | null;
  capacityHours: number;
  requiredHours: number;
  allRequiredHours: number;
}
export interface OptimizationResult {
  recommendedIds: string[];
  excluded: Array<{ id: string; reason: ExclusionReason }>;
  totalScore: number;
  totalHours: number;
  checkpoints: DeadlineCheckpoint[];
  stats: { visitedNodes: number; prunedNodes: number };
}