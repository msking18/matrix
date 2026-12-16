export interface TaskItem {
  id: string;
  title: string;
  owner: string;
  done: boolean;
}

export interface CreateTaskInput {
  title: string;
  owner: string;
}
