import { TaskStore } from './store.ts';
import type { CreateTaskInput, TaskItem } from './types.ts';

export class TaskService {
  private seq = 0;
  private readonly store = new TaskStore();

  createTask(input: CreateTaskInput): TaskItem {
    const item: TaskItem = {
      id: `t-${++this.seq}`,
      title: input.title.trim(),
      owner: input.owner.trim(),
      done: false,
    };
    this.store.save(item);
    return item;
  }

  listByOwner(owner: string): TaskItem[] {
    return this.store.findByOwner(owner.trim());
  }
}
