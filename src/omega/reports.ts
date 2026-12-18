import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Recorder, Report } from './workflow.ts';

function save(path: string, data: unknown) {
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
}

export function createCampaign() {
  const campaignId = randomUUID();
  const directory = join('.aftershock', campaignId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let index = 0;
  const recorder: Recorder = {
    checkpoint(runId, checkpoint) {
      save(join(directory, `checkpoint-${++index}.json`), { campaignId, runId, checkpoint });
    },
    completed(trial) {
      save(join(directory, `case-${trial.caseId}.json`), trial);
    },
  };
  function finish(report: Report, publishCopy: boolean) {
    const path = join(directory, 'report.json');
    save(path, report);
    if (!publishCopy) return path;
    const exported = join('runs', 'investigations', `${campaignId}.json`);
    mkdirSync(join('runs', 'investigations'), { recursive: true });
    save(exported, report);
    return exported;
  }
  return { campaignId, recorder, finish };
}
