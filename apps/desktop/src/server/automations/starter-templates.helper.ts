/**
 * @fileoverview Opt-in starter workflow templates for Matrix Macros & Scheduled Automations.
 */
import type { WorkflowDefinition } from '../../../../../packages/shared-types/src/index.ts';

const NOW = '2026-12-06T00:00:00.000Z';

export const STARTER_WORKFLOW_TEMPLATES: readonly WorkflowDefinition[] = [
  {
    id: 'tpl-commit-push',
    name: 'Commit & Push',
    kind: 'macro',
    scope: 'workspace',
    description: 'Inspect git diff, draft a conventional commit message, and commit & push.',
    isolation: 'shared',
    maxBudgetUsd: 0.25,
    maxSteps: 4,
    pinned: true,
    createdAt: NOW,
    updatedAt: NOW,
    steps: [
      { id: 'status', kind: 'shell', command: 'git status --short', when: 'always' },
      { id: 'diff', kind: 'shell', command: 'git diff --stat', when: 'always' },
      { id: 'commit', kind: 'agent', role: 'coder', when: 'on_non_empty', prompt: 'Review these changes, draft a conventional commit message, and commit:\n{{steps.status.output}}\n{{steps.diff.output}}' },
    ],
  },
  {
    id: 'tpl-start-dev-server',
    name: 'Start Dev Server',
    kind: 'macro',
    scope: 'workspace',
    description: 'Start the workspace dev server in the background via BackgroundTaskManager.',
    isolation: 'shared',
    maxBudgetUsd: 0,
    maxSteps: 1,
    pinned: true,
    createdAt: NOW,
    updatedAt: NOW,
    steps: [
      { id: 'dev', kind: 'shell', command: 'npm run dev', background: true, when: 'always' },
    ],
  },
  {
    id: 'tpl-debug-failed-action',
    name: 'Debug Failed GitHub Action',
    kind: 'macro',
    scope: 'workspace',
    description: 'Fetch latest failed GitHub Actions run and diagnose root cause.',
    isolation: 'read-only',
    maxBudgetUsd: 0.5,
    maxSteps: 3,
    inputPrompt: 'Optional workflow run ID or branch',
    createdAt: NOW,
    updatedAt: NOW,
    steps: [
      { id: 'gh', kind: 'shell', command: 'gh run list --status failure --limit 3', when: 'always' },
      { id: 'diag', kind: 'agent', role: 'reviewer', when: 'on_non_empty', prompt: 'Diagnose the failed CI run ({{input}}) and suggest a fix:\n{{steps.gh.output}}', createReviewTasks: true },
    ],
  },
  {
    id: 'tpl-daily-pr-triage',
    name: 'Daily PR Triage',
    kind: 'automation',
    scope: 'workspace',
    description: 'Scan open PRs and produce a structured summary + #4 review tasks.',
    isolation: 'read-only',
    maxBudgetUsd: 0.75,
    maxSteps: 3,
    createdAt: NOW,
    updatedAt: NOW,
    steps: [
      { id: 'prs', kind: 'shell', command: 'gh pr list --limit 10 --json number,title,author,updatedAt,reviewDecision', when: 'always' },
      { id: 'triage', kind: 'subagent', role: 'reviewer', when: 'on_non_empty', prompt: 'Summarize open PRs and list actionable review tasks:\n{{steps.prs.output}}', createReviewTasks: true },
    ],
  },
];
