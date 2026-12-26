/** @fileoverview Perspective: Project-wide Swarm Mission Control view from the Left Navigation Rail. */
import { mountSwarmMissionControl } from '../components/swarm/swarm-mission-control.js';

/** Mounts the full-viewport Swarm Mission Control perspective into `container`. */
export async function mountSwarmControlView(container, ctx) {
  const { dispose } = mountSwarmMissionControl(container, { ctx, showSwarmPicker: true });
  if (ctx?.state) ctx.state.activeViewCleanup = dispose;
}
