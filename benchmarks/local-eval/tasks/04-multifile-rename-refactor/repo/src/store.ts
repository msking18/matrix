import type { TaskItem } from './types.ts';

export class TaskStore {
  private readonly items = new Map<string, TaskItem>();

  save(item: TaskItem): void {
    this.items.set(item.id, { ...item });
  }

  getAll(): TaskItem[] {
    return Array.from(this.items.values()).map((x) => ({ ...x }));
  }

  findByOwner(owner: string): TaskItem[] {
    return this.getAll().filter((x) => x.owner === owner);
  }
}
