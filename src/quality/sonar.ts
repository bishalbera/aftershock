const origin = 'https://sonarcloud.io';
const project = 'bishalbera_aftershock';
export const dashboard = `${origin}/dashboard?id=${project}`;
const latest = `${origin}/api/project_analyses/search?project=${project}&ps=1`;
const maxBytes = 64 * 1024;
const deadlineMs = 4_000;

export type Condition = {
  metric: string; scope: 'new-code' | 'overall'; status: 'OK' | 'ERROR';
  comparator: 'GT' | 'LT' | 'EQ' | 'NE'; actualValue: string; threshold: string;
};
export type Observation = {
  analyzedSha: string | null; analysisId: string | null; analysisDate: string | null;
  gate: 'OK' | 'ERROR' | null; conditions: Condition[]; problem: string | null;
};

class CloudError extends Error {}
const malformed = () => new CloudError('SonarQube Cloud returned incomplete or malformed evidence.');
const object = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value) ?
  value as Record<string, unknown> : {};

export async function getJson(url: string, transport: typeof fetch, parent?: AbortSignal): Promise<unknown> {
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = parent ? AbortSignal.any([deadline, parent]) : deadline;
  try {
    const response = await transport(url, { method: 'GET', redirect: 'error', credentials: 'omit', signal,
      headers: { accept: 'application/json' } });
    const reader = response.body?.getReader();
    let done = false;
    try {
      if (response.status !== 200 || response.redirected) throw new CloudError(`SonarQube Cloud returned HTTP ${response.status} or an unexpected redirect.`);
      if (!reader || Number(response.headers.get('content-length')) > maxBytes) throw malformed();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let length = 0;
      let text = '';
      while (!done) {
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) {
          done = true;
          break;
        }
        length += chunk.value.byteLength;
        if (length > maxBytes) throw new CloudError('SonarQube Cloud response exceeded the size limit.');
        text += decoder.decode(chunk.value, { stream: true });
      }
      return JSON.parse(text + decoder.decode()) as unknown;
    } finally {
      if (!done) void reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new CloudError('SonarQube Cloud request timed out or was cancelled.');
    }
    if (error instanceof CloudError) throw error;
    if (error instanceof SyntaxError) throw malformed();
    throw new CloudError('SonarQube Cloud response could not be read.');
  }
}

function analysis(value: unknown) {
  const { analyses } = object(value);
  if (Array.isArray(analyses) && !analyses.length) throw new CloudError('No default-branch analysis was returned.');
  if (!Array.isArray(analyses) || analyses.length !== 1) throw malformed();
  const { revision, key, date } = object(analyses[0]);
  if (typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision) ||
      typeof key !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.+/=-]{0,127}$/.test(key) ||
      typeof date !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:?\d\d)$/.test(date) ||
      !Number.isFinite(Date.parse(date))) throw malformed();
  return { analyzedSha: revision, analysisId: key, analysisDate: new Date(date).toISOString() };
}

const numeric = (value: unknown): value is string => typeof value === 'string' && /^-?\d{1,20}(?:\.\d{1,20})?$/.test(value);

function conditions(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 64) throw malformed();
  const keys = new Set<string>();
  return value.map((record: unknown): Condition => {
    const { metricKey, status, comparator, actualValue, errorThreshold, periodIndex } = object(record);
    if (typeof metricKey !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/.test(metricKey) || (status !== 'OK' && status !== 'ERROR') ||
        (comparator !== 'GT' && comparator !== 'LT' && comparator !== 'EQ' && comparator !== 'NE') ||
        !numeric(actualValue) || !numeric(errorThreshold) || (periodIndex !== undefined && periodIndex !== 1)) throw malformed();
    const scope = metricKey.startsWith('new_') || periodIndex === 1 ? 'new-code' : 'overall';
    const key = `${scope}:${metricKey}:${comparator}`;
    if (keys.has(key)) throw malformed();
    keys.add(key);
    return { metric: metricKey, scope, status, comparator, actualValue, threshold: errorThreshold };
  });
}

export async function observeMain(expectedSha: string, transport: typeof fetch, signal?: AbortSignal): Promise<Observation> {
  const observation: Observation = { analyzedSha: null, analysisId: null, analysisDate: null, gate: null, conditions: [], problem: null };
  try {
    Object.assign(observation, analysis(await getJson(latest, transport, signal)));
    if (observation.analyzedSha !== expectedSha) throw new CloudError('Latest default-branch analysis is for a different commit.');
    const query = new URLSearchParams({ analysisId: observation.analysisId! });
    const { status, conditions: raw } = object(object(await getJson(`${origin}/api/qualitygates/project_status?${query}`, transport, signal)).projectStatus);
    const checked = conditions(raw);
    if ((status !== 'OK' && status !== 'ERROR') || (status === 'ERROR') !== checked.some(condition => condition.status === 'ERROR')) {
      throw malformed();
    }
    return { ...observation, gate: status, conditions: checked };
  } catch (error) {
    return { ...observation, problem: error instanceof CloudError ? error.message : 'SonarQube Cloud evidence was unavailable.' };
  }
}
