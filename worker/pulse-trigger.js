// Pulse trigger: a Cloudflare Worker that starts the "news" GitHub Actions workflow
//   1. every hour, from a Cron Trigger (GitHub's own schedule drops most runs), and
//   2. when the app's refresh button asks, from a POST request.
//
// It holds the GitHub token, so the token never reaches the web page.
// Secret to set in Cloudflare: GITHUB_TOKEN, a fine-grained token for this one repository
// with only "Actions: Read and write".

const OWNER = "Cipher626";
const REPO = "news-pulse";
const WORKFLOW = "news.yml";
const BRANCH = "main";

// Only pages from this origin may ask for a refresh. For a github.io project site the origin is
// the part before the path: https://cipher626.github.io (no /news-pulse, no trailing slash).
// If the site moves to a custom domain, change this to that domain's origin.
const ALLOWED_ORIGIN = "https://cipher626.github.io";

// A refresh is ignored if a run started less than this many minutes ago (caps abuse of the URL).
const REFRESH_GAP_MINUTES = 5;
// The hourly trigger skips its run if one started this recently, for example from a refresh.
const CRON_GAP_MINUTES = 20;

const API = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}`;

function github(env, path, init = {}) {
  return fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "pulse-trigger",
      ...(init.headers || {}),
    },
  });
}

// Look at the newest run of the workflow and decide whether to start another.
async function decide(env, gapMinutes) {
  const response = await github(env, "/runs?per_page=1");
  if (!response.ok) throw new Error(`GitHub answered ${response.status} when listing runs`);
  const run = (await response.json()).workflow_runs?.[0];
  if (!run) return { start: true };
  if (run.status !== "completed") return { start: false, status: "running", last_run_at: run.created_at };
  const ageMinutes = (Date.now() - Date.parse(run.created_at)) / 60000;
  if (ageMinutes < gapMinutes) return { start: false, status: "recent", last_run_at: run.created_at };
  return { start: true };
}

async function startRun(env) {
  const response = await github(env, "/dispatches", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ref: BRANCH }),
  });
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status} when starting a run: ${await response.text()}`);
  }
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN ? ALLOWED_ORIGIN : "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function reply(origin, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) },
  });
}

export default {
  // The refresh button.
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
    if (request.method !== "POST") return reply(origin, 405, { error: "Use POST." });
    if (origin !== ALLOWED_ORIGIN) return reply(origin, 403, { error: "Not allowed from this site." });
    if (!env.GITHUB_TOKEN) return reply(origin, 500, { error: "GITHUB_TOKEN secret is not set." });

    try {
      const verdict = await decide(env, REFRESH_GAP_MINUTES);
      if (!verdict.start) return reply(origin, 200, { status: verdict.status, last_run_at: verdict.last_run_at });
      await startRun(env);
      return reply(origin, 202, { status: "started", started_at: new Date().toISOString() });
    } catch (error) {
      console.error(error);
      return reply(origin, 502, { error: "Could not reach GitHub." });
    }
  },

  // The hourly Cron Trigger.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const verdict = await decide(env, CRON_GAP_MINUTES);
        if (!verdict.start) {
          console.log(`Skipped: a run is ${verdict.status} (started ${verdict.last_run_at}).`);
          return;
        }
        await startRun(env);
        console.log("Started the news workflow.");
      })(),
    );
  },
};
