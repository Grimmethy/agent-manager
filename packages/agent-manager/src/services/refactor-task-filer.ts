/**
 * Refactor Task Filer Service Module
 * 
 * Creates deduplicated refactor tasks for over-size-cap files.
 * This module encapsulates the logic for creating a single deduplicated
 * refactor task for an over-size-cap file.
 */

import { EventEmitter } from 'events';

/**
 * Represents an over-cap file offense that needs a refactor task.
 */
export interface OverCapOffender {
  filePath: string;
  repoSlug: string;
  currentBytes: number;
  capBytes: number;
}

/**
 * Represents a refactor task payload.
 */
export interface RefactorTask {
  id: string;
  type: 'refactor';
  offendingFile: string;
  repoSlug: string;
  currentSizeBytes: number;
  capBytes: number;
  reason: string;
  dedupKey: string;
  createdAt: string;
}

/**
 * Dedup store interface for tracking filed refactor tasks.
 */
export interface DedupStore {
  get(dedupKey: string): RefactorTask | undefined;
  set(dedupKey: string, task: RefactorTask): void;
}

/**
 * Simple in-memory dedup store implementation.
 */
export class InMemoryDedupStore implements DedupStore {
  private store = new Map<string, RefactorTask>();

  get(dedupKey: string): RefactorTask | undefined {
    return this.store.get(dedupKey);
  }

  set(dedupKey: string, task: RefactorTask): void {
    this.store.set(dedupKey, task);
  }
}

/**
 * Logger interface for the refactor task filer.
 */
export interface Logger {
  info(message: string, ...args: any[]): void;
  error(message: string, ...args: any[]): void;
  child(config: { service: string }): Logger;
}

/**
 * Simple console-based logger implementation.
 */
export class ConsoleLogger implements Logger {
  info(message: string, ...args: any[]): void {
    console.log(`[INFO] ${message}`, ...args);
  }

  error(message: string, ...args: any[]): void {
    console.error(`[ERROR] ${message}`, ...args);
  }

  child(config: { service: string }): Logger {
    return new ConsoleLogger();
  }
}

/**
 * Default logger instance.
 */
const defaultLogger: Logger = new ConsoleLogger().child({ service: 'refactor-task-filer' });

/**
 * Default dedup store instance.
 */
const defaultDedupStore = new InMemoryDedupStore();

/**
 * Default event emitter instance.
 */
const defaultEmitter = new EventEmitter();

/**
 * Computes the dedup key for an over-cap file.
 * Format: refactor-over-cap:<repoSlug>:<filePath>
 */
export function computeDedupKey(repoSlug: string, filePath: string): string {
  return `refactor-over-cap:${repoSlug}:${filePath}`;
}

/**
 * Generates a simple UUID v4.
 */
function generateId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Files a refactor task for an over-size-cap file.
 * 
 * This function is idempotent: calling it multiple times with the same
 * OverCapOffender will return the same task (same id and dedupKey).
 * 
 * @param offender - The over-cap file offense to file a task for
 * @param dedupStore - Optional dedup store for idempotency (defaults to in-memory store)
 * @param emitter - Optional event emitter for emitting over-cap-file events (defaults to internal emitter)
 * @param logger - Optional logger (defaults to console logger)
 * @returns The created or existing RefactorTask
 */
export async function fileRefactorTask(
  offender: OverCapOffender,
  dedupStore: DedupStore = defaultDedupStore,
  emitter: EventEmitter = defaultEmitter,
  logger: Logger = defaultLogger
): Promise<RefactorTask> {
  const { filePath, repoSlug, currentBytes, capBytes } = offender;
  const dedupKey = computeDedupKey(repoSlug, filePath);

  // Check if task already exists (idempotency)
  const existingTask = dedupStore.get(dedupKey);
  if (existingTask) {
    logger.info('Returning existing refactor task', { dedupKey, filePath });
    return existingTask;
  }

  // Create new task
  const task: RefactorTask = {
    id: generateId(),
    type: 'refactor',
    offendingFile: filePath,
    repoSlug,
    currentSizeBytes: currentBytes,
    capBytes,
    reason: `File exceeds size cap (${currentBytes} bytes exceeds ${capBytes} byte limit)`,
    dedupKey,
    createdAt: new Date().toISOString(),
  };

  // Persist to dedup store
  dedupStore.set(dedupKey, task);

  // Emit over-cap-file event
  emitter.emit('over-cap-file', task);

  logger.info('Filed new refactor task', {
    taskId: task.id,
    dedupKey,
    filePath,
    repoSlug,
    currentSizeBytes: currentBytes,
    capBytes,
  });

  return task;
}

export default fileRefactorTask;
