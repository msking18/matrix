import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StateMachine } from './src/fsm.ts';

describe('09-state-machine-guards hidden', () => {
  it('enforces guards, exit-before-enter hook ordering, and invalid event errors', () => {
    const log: string[] = [];
    const fsm = new StateMachine<'idle' | 'running' | 'done', 'start' | 'finish', { ready: boolean }>({
      initial: 'idle',
      transitions: {
        start: { from: 'idle', to: 'running', guard: (c) => c.ready },
        finish: { from: 'running', to: 'done' },
      },
      hooks: {
        idle: { onExit: () => log.push('exit:idle') },
        running: { onEnter: () => log.push('enter:running'), onExit: () => log.push('exit:running') },
        done: { onEnter: () => log.push('enter:done') },
      },
    });

    assert.deepEqual(fsm.transition('start', { ready: false }), { changed: false, state: 'idle' });
    assert.deepEqual(log, []);

    assert.throws(() => fsm.transition('finish', { ready: true }), /invalid|cannot|idle/i);
    assert.throws(() => fsm.transition('unknown' as never, { ready: true }), /unknown|invalid/i);

    assert.deepEqual(fsm.transition('start', { ready: true }), { changed: true, state: 'running' });
    assert.deepEqual(log, ['exit:idle', 'enter:running']);
  });
});
