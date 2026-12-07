import type { WorkerRecord } from "../domain/record.ts";

export interface StateStore {
  get(id: string): Promise<WorkerRecord | undefined>;
  list(): Promise<WorkerRecord[]>;
  compareAndSet(id: string, expected: number | undefined, record: WorkerRecord): Promise<boolean>;
}
