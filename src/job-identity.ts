export type JobIdentity = {
  repository: string;
  buildId: string;
  jobId: string;
};

export function jobKey({ repository, buildId, jobId }: JobIdentity): string {
  return JSON.stringify([repository, buildId, jobId]);
}
