export interface TransitionDef<S extends string, C> {
  from: S;
  to: S;
  guard?: (ctx: C) => boolean;
}

export interface StateHooks<C> {
  onEnter?: (ctx: C) => void;
  onExit?: (ctx: C) => void;
}

export class StateMachine<S extends string, E extends string, C> {
  private current: S;
  private readonly transitions: Record<E, TransitionDef<S, C>>;
  private readonly hooks: Partial<Record<S, StateHooks<C>>>;

  constructor(opts: { initial: S; transitions: Record<E, TransitionDef<S, C>>; hooks?: Partial<Record<S, StateHooks<C>>> }) {
    this.current = opts.initial;
    this.transitions = opts.transitions;
    this.hooks = opts.hooks ?? {};
  }

  get state(): S {
    return this.current;
  }

  transition(event: E, ctx: C): { changed: boolean; state: S } {
    const def = this.transitions[event];
    // BUG: ignores missing transition, guard, and onExit/onEnter hooks
    this.current = def.to;
    void ctx;
    return { changed: true, state: this.current };
  }
}
