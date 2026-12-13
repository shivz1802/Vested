/** GitHub REST adapter. Fixed host (api.github.com); repository names are validated before they reach a URL. */
export interface GhCommit { sha: string; parent: string | null; message: string; author: string; committed_at: string; files: { filename: string; status: string; patch?: string }[] }
export interface GhDeployment { id: number; sha: string; environment: string; created_at: string }
export interface GitHub {
  getCommit(fullName: string, sha: string): Promise<GhCommit>;
  getFileAt(fullName: string, sha: string, path: string): Promise<string | null>;
  listProductionDeployments(fullName: string): Promise<GhDeployment[]>;
  latestStatus(fullName: string, deploymentId: number): Promise<{ state: string; created_at: string } | null>;
}

export const FULL_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const MAX_FILE_BYTES = 200_000;

export class RealGitHub implements GitHub {
  constructor(private token: string) {}
  private async get(path: string, accept = 'application/vnd.github+json'): Promise<Response> {
    const r = await fetch('https://api.github.com' + path, {
      headers: { accept, authorization: `Bearer ${this.token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'vested-app' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok && r.status !== 404) throw new Error(`GitHub API returned ${r.status}`);
    return r;
  }
  private static check(fullName: string, sha?: string) {
    if (!FULL_NAME.test(fullName) || fullName.includes('..')) throw new Error('invalid repository name');
    if (sha !== undefined && !SHA.test(sha)) throw new Error('invalid commit sha');
  }
  async getCommit(fullName: string, sha: string): Promise<GhCommit> {
    RealGitHub.check(fullName, sha);
    const r = await this.get(`/repos/${fullName}/commits/${sha}`); if (r.status === 404) throw new Error('commit not found on GitHub');
    const j: any = await r.json();
    return { sha: j.sha, parent: j.parents?.[0]?.sha ?? null, message: String(j.commit?.message ?? ''), author: String(j.commit?.author?.name ?? 'unknown'), committed_at: String(j.commit?.author?.date ?? new Date().toISOString()),
      files: (j.files ?? []).slice(0, 100).map((f: any) => ({ filename: String(f.filename), status: String(f.status), patch: typeof f.patch === 'string' ? f.patch : undefined })) };
  }
  async getFileAt(fullName: string, sha: string, path: string): Promise<string | null> {
    RealGitHub.check(fullName, sha);
    if (path.split('/').some((s) => s === '..' || s === '') || path.length > 300) return null;
    const r = await this.get(`/repos/${fullName}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`, 'application/vnd.github.raw+json');
    if (r.status === 404) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_FILE_BYTES || buf.includes(0)) return null; // large or binary files are not evidence
    return buf.toString('utf8');
  }
  async listProductionDeployments(fullName: string): Promise<GhDeployment[]> {
    RealGitHub.check(fullName);
    const j: any = await (await this.get(`/repos/${fullName}/deployments?environment=production&per_page=50`)).json();
    return (Array.isArray(j) ? j : []).map((d: any) => ({ id: Number(d.id), sha: String(d.sha), environment: String(d.environment), created_at: String(d.created_at) }));
  }
  async latestStatus(fullName: string, deploymentId: number) {
    RealGitHub.check(fullName);
    const j: any = await (await this.get(`/repos/${fullName}/deployments/${Number(deploymentId)}/statuses?per_page=1`)).json();
    const s = Array.isArray(j) ? j[0] : null;
    return s ? { state: String(s.state), created_at: String(s.created_at) } : null;
  }
}

export const githubFromEnv = (env = process.env): GitHub | null => (env.GITHUB_TOKEN ? new RealGitHub(env.GITHUB_TOKEN) : null);
