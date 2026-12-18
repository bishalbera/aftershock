import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { campaignDirectory, checkDirectory } from '../campaign/identity.ts';
import type { Report } from './workflow.ts';

function save(path: string, data: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
}

export function saveReport(id: string, name: 'report' | 'recovery', data: unknown, publishCopy: boolean) {
  const path = join(campaignDirectory(id), `${name}.json`);
  save(path, data);
  if (publishCopy) {
    mkdirSync('runs', { recursive: true });
    checkDirectory('runs');
    const folder = join('runs', name === 'report' ? 'investigations' : 'recoveries');
    mkdirSync(folder, { recursive: true });
    checkDirectory(folder);
    const target = join(folder, `${id}.json`);
    const temporary = `${target}.${randomUUID()}.tmp`;
    save(temporary, data);
    try {
      linkSync(temporary, target); // exclusive publish without overwriting evidence
    } finally {
      unlinkSync(temporary);
    }
    return target;
  }
  return path;
}

// Preserve B.2 private JSON artifacts for inspection. Only SQLite is authoritative.
export function finishCampaign(directory: string, report: Report, db: DatabaseSync, publishCopy: boolean) {
  for (const row of db.prepare('SELECT seq,run_id,payload FROM checkpoints ORDER BY seq').all()) {
    save(join(directory, `checkpoint-${row.seq}.json`), {
      campaignId: report.campaignId, runId: row.run_id, checkpoint: JSON.parse(String(row.payload)),
    });
  }
  for (const trial of report.trials) save(join(directory, `case-${trial.caseId}.json`), trial);
  return saveReport(report.campaignId, 'report', report, publishCopy);
}
