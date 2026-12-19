import { redactSecrets } from "./security/redact.js";

const GITHUB_API = "https://api.github.com";

async function githubJson({ url, method = "GET", body, githubToken, fetchImpl }) {
  const res = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`GitHub ${method} failed with HTTP ${res.status}`);
  return res.json();
}

/**
 * Creates the ready-for-morning pull request, or updates the already-open one (never duplicates).
 */
export async function upsertReadyPullRequest({
  repoSlug,
  headBranch,
  baseBranch = "main",
  title,
  body,
  githubToken,
  knownSecrets = [],
  fetchImpl = fetch,
}) {
  if (!repoSlug || !githubToken) return { ok: false, skipped: true, reason: "NO_GITHUB_CONFIG" };

  const pullsUrl = `${GITHUB_API}/repos/${repoSlug}/pulls`;
  const owner = repoSlug.split("/")[0];
  const query = `state=open&head=${encodeURIComponent(`${owner}:${headBranch}`)}&base=${encodeURIComponent(baseBranch)}`;
  const call = (opts) => githubJson({ githubToken, fetchImpl, ...opts });

  try {
    const [existing] = await call({ url: `${pullsUrl}?${query}` });
    if (existing) {
      const pr = await call({ url: `${pullsUrl}/${existing.number}`, method: "PATCH", body: { title, body } });
      return { ok: true, action: "updated", number: pr.number, url: pr.html_url };
    }
    const pr = await call({
      url: pullsUrl,
      method: "POST",
      body: { title, body, head: headBranch, base: baseBranch },
    });
    return { ok: true, action: "created", number: pr.number, url: pr.html_url };
  } catch (err) {
    return { ok: false, error: redactSecrets(err.message, knownSecrets) };
  }
}
