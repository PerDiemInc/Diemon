import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type OneShotOptions, runOneShot } from '../agent/oneShot.js';
import type { Usage } from '../agent/usage.js';
import type { CheckOutcome } from './types.js';

/** The prompt of one judged review. The reviewer sees only the question and the screenshot, never the agent's claims. */
export function judgedPrompt(question: string, description: string, file: string): string {
  return [
    'You review ONE visual check of a QA run of an iOS app, only from the screenshot in this directory.',
    '',
    `The check: ${description}`,
    `The question: ${question}`,
    '',
    `Read the file ${file} with the Read tool (it is a screenshot of the iOS simulator).`,
    '',
    'Answer from what the screenshot shows, not from what the app should do. If it does not clearly show the answer (cut off, covered, a different screen), the check did NOT pass.',
    '',
    'Answer with ONE JSON object and nothing else: {"passed": true or false, "reason": "one sentence on what you saw"}',
  ].join('\n');
}

/** `passed` and `reason` of the reviewer's JSON, or why it cannot count. */
export function parseJudgedAnswer(answer: Record<string, unknown>): CheckOutcome | { problem: string } {
  if (typeof answer.passed !== 'boolean') return { problem: 'the answer has no boolean "passed"' };
  const reason = typeof answer.reason === 'string' ? answer.reason.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 300) : '';
  return { passed: answer.passed, detail: `judged by a model from the screenshot: ${reason === '' ? '(no reason given)' : reason}` };
}

/** A review's answer, with what the review call cost when claude reported it. */
export type JudgedAnswer = (CheckOutcome | { problem: string }) & { usage?: Usage };

export type JudgedReviewer = (o: { question: string; description: string; screenshotPath: string; workDir: string; model: string }) => Promise<JudgedAnswer>;

/** The real reviewer: one isolated `claude -p` call whose only tool is Read, limited to a directory holding just the screenshot. */
export function claudeReviewer(base: Pick<OneShotOptions, 'claudeBin' | 'exec' | 'timeoutMs'> = {}): JudgedReviewer {
  return async ({ question, description, screenshotPath, workDir, model }) => {
    const workspace = join(workDir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    let usage: Usage | undefined;
    const withUsage = (a: CheckOutcome | { problem: string }): JudgedAnswer => (usage === undefined ? a : { ...a, usage });
    try {
      copyFileSync(screenshotPath, join(workspace, 'screenshot.png'));
      const answer = await runOneShot({
        ...base,
        prompt: judgedPrompt(question, description, 'screenshot.png'),
        cwd: workspace,
        readDir: workspace,
        model,
        timeoutMs: base.timeoutMs ?? 180_000,
        onUsage: (u) => {
          usage = u;
        },
      });
      return withUsage(parseJudgedAnswer(answer));
    } catch (error) {
      return withUsage({ problem: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  };
}
