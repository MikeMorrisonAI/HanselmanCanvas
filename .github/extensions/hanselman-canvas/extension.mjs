import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createCanvas, joinSession } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };
import { createCapabilities } from "./capabilities.mjs";

const execFileAsync = promisify(execFile);
const instances = new Map();
const [declaration] = manifest.canvases;
const caughtUpPath = join(
    process.env.COPILOT_HOME || join(homedir(), ".copilot"),
    "extensions",
    "hanselman-canvas",
    "artifacts",
    "caught-up.json",
);
const themePath = join(dirname(caughtUpPath), "theme.json");

async function readTheme() {
    try {
        const data = JSON.parse(await readFile(themePath, "utf8"));
        if (data.theme !== "dark" && data.theme !== "light") {
            throw new Error("Saved dashboard theme must be dark or light.");
        }
        return data.theme;
    } catch (error) {
        if (error.code === "ENOENT") return "dark";
        throw error;
    }
}

async function writeTheme(theme) {
    if (theme !== "dark" && theme !== "light") {
        throw new Error("Dashboard theme must be dark or light.");
    }
    await mkdir(dirname(themePath), { recursive: true });
    const temporaryPath = `${themePath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, JSON.stringify({ theme }), "utf8");
    await rename(temporaryPath, themePath);
}

async function run(command, args) {
    const { stdout } = await execFileAsync(command, args, {
        timeout: 30000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.trim();
}

async function queryRepositories(login) {
    const query = `query($login: String!, $after: String) {
      viewer {
        repositories(
          first: 100,
          affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER],
          orderBy: {field: PUSHED_AT, direction: DESC},
          after: $after
        ) {
          nodes {
            nameWithOwner
            url
            description
            isArchived
            isFork
            createdAt
            pushedAt
            openIssues: issues(states: OPEN) { totalCount }
            openPullRequests: pullRequests(states: OPEN) { totalCount }
            assignedIssues: issues(states: OPEN, filterBy: {assignee: $login}) { totalCount }
            recentIssue: issues(states: OPEN, first: 1, orderBy: {field: UPDATED_AT, direction: DESC}) {
              nodes { number title url updatedAt author { login } }
            }
            recentPullRequest: pullRequests(states: OPEN, first: 1, orderBy: {field: UPDATED_AT, direction: DESC}) {
              nodes { number title url updatedAt author { login } reviewDecision }
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`;
    const repositories = [];
    let cursor;

    do {
        const args = ["api", "graphql", "-f", `query=${query}`, "-f", `login=${login}`];
        if (cursor) args.push("-f", `after=${cursor}`);
        const result = JSON.parse(await run("gh", args));
        if (result.errors?.length) {
            throw new Error(result.errors.map((error) => error.message).join("; "));
        }
        const page = result.data.viewer.repositories;
        repositories.push(...page.nodes);
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : undefined;
    } while (cursor);

    return repositories;
}

async function searchItems(searchQuery) {
    const query = `query($q: String!, $after: String) {
      search(query: $q, type: ISSUE, first: 100, after: $after) {
        issueCount
        pageInfo { hasNextPage endCursor }
        nodes {
          ... on Issue {
            number title url updatedAt author { login } repository { nameWithOwner }
          }
          ... on PullRequest {
            number title url updatedAt author { login } repository { nameWithOwner } reviewDecision
          }
        }
      }
    }`;
    const items = [];
    let cursor;

    do {
        const args = ["api", "graphql", "-f", `query=${query}`, "-f", `q=${searchQuery}`];
        if (cursor) args.push("-f", `after=${cursor}`);
        const result = JSON.parse(await run("gh", args));
        if (result.errors?.length) {
            throw new Error(result.errors.map((error) => error.message).join("; "));
        }
        const page = result.data.search;
        items.push(...page.nodes);
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : undefined;
        if (items.length >= 1000 && cursor) break;
    } while (cursor);

    return items;
}

async function getLocalModels() {
    try {
        const response = await fetch("http://127.0.0.1:11434/api/tags", {
            signal: AbortSignal.timeout(1500),
        });
        if (!response.ok) {
            return { available: false, detail: `Ollama returned HTTP ${response.status}.`, models: [] };
        }
        const data = await response.json();
        return {
            available: true,
            models: Array.isArray(data.models) ? data.models.map((model) => model.name) : [],
        };
    } catch (error) {
        return { available: false, detail: error.message, models: [] };
    }
}

function latestActivity(repository, assignedIssues, reviewRequests) {
    const candidates = [
        repository.recentIssue.nodes[0] && { ...repository.recentIssue.nodes[0], kind: "Issue" },
        repository.recentPullRequest.nodes[0] && { ...repository.recentPullRequest.nodes[0], kind: "Pull request" },
        ...assignedIssues.map((item) => ({
            ...item,
            kind: "Assigned issue",
        })),
        ...reviewRequests.map((item) => ({
            ...item,
            kind: "Review requested",
        })),
    ].filter(Boolean);
    candidates.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const latest = candidates[0];
    const timestamps = [repository.pushedAt, latest?.updatedAt].filter(Boolean).map(Date.parse);
    return {
        activityAt: timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : repository.createdAt,
        latest,
        botActivity: Boolean(latest?.author?.login?.endsWith("[bot]")),
    };
}

async function readCaughtUp() {
    try {
        return JSON.parse(await readFile(caughtUpPath, "utf8"));
    } catch (error) {
        if (error.code === "ENOENT") return {};
        throw error;
    }
}

async function writeCaughtUp(data) {
    await mkdir(dirname(caughtUpPath), { recursive: true });
    const temporaryPath = `${caughtUpPath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(data, null, 2), "utf8");
    await rename(temporaryPath, caughtUpPath);
}

async function refreshDashboard(entry) {
    try {
        const login = (await run("gh", ["api", "user", "--jq", ".login"])).trim();
        const [rawRepositories, assignedItems, reviewItems, caughtUp, localModels] = await Promise.all([
            queryRepositories(login),
            searchItems(`is:open is:issue assignee:${login}`),
            searchItems(`is:open is:pr review-requested:${login}`),
            readCaughtUp(),
            getLocalModels(),
        ]);
        const userCaughtUp = caughtUp[login] || {};
        userCaughtUp._firstSeen ||= {};
        let initialized = false;

        const repositories = rawRepositories.map((repository) => {
            const name = repository.nameWithOwner.toLowerCase();
            const assigned = assignedItems.filter((item) => item.repository.nameWithOwner.toLowerCase() === name);
            const reviews = reviewItems.filter((item) => item.repository.nameWithOwner.toLowerCase() === name);
            const activity = latestActivity(repository, assigned, reviews);
            if (!userCaughtUp[name]) {
                userCaughtUp[name] = activity.activityAt;
                initialized = true;
            }
            if (!userCaughtUp._firstSeen[name]) {
                userCaughtUp._firstSeen[name] = new Date().toISOString();
                initialized = true;
            }
            return {
                name: repository.nameWithOwner,
                url: repository.url,
                description: repository.description || "",
                archived: repository.isArchived,
                fork: repository.isFork,
                createdAt: repository.createdAt,
                pushedAt: repository.pushedAt,
                firstSeenAt: userCaughtUp._firstSeen[name],
                openIssues: repository.openIssues.totalCount,
                openPullRequests: repository.openPullRequests.totalCount,
                needsYou: repository.assignedIssues.totalCount + reviews.length,
                assignedIssueCount: repository.assignedIssues.totalCount,
                assignedItems: assigned,
                reviewRequests: reviews.length,
                requestedReviews: reviews,
                latest: activity.latest,
                activityAt: activity.activityAt,
                botActivity: activity.botActivity,
                caughtUpAt: userCaughtUp[name],
            };
        });

        if (initialized) {
            caughtUp[login] = userCaughtUp;
            await writeCaughtUp(caughtUp);
        }
        entry.status = {
            available: true,
            login,
            repositories,
            localModels,
            needsYouCount: repositories.reduce((sum, repository) => sum + repository.needsYou, 0),
            activeCount: repositories.filter((repository) =>
                !repository.archived && (repository.openIssues || repository.openPullRequests),
            ).length,
            updatedAt: new Date().toISOString(),
        };
    } catch (error) {
        entry.status = {
            available: false,
            detail: error.message,
            updatedAt: new Date().toISOString(),
        };
    }
    return entry.status;
}

async function markCaughtUp(entry, repositoryNameToMark) {
    const repository = entry.status.repositories?.find((item) =>
        item.name.toLowerCase() === repositoryNameToMark.toLowerCase(),
    );
    if (!repository) {
        throw new Error(`Repository "${repositoryNameToMark}" was not found in the loaded GitHub repositories.`);
    }
    const caughtUp = await readCaughtUp();
    const accountState = caughtUp[entry.status.login] || {};
    accountState[repository.name.toLowerCase()] = new Date().toISOString();
    caughtUp[entry.status.login] = accountState;
    await writeCaughtUp(caughtUp);
    repository.caughtUpAt = accountState[repository.name.toLowerCase()];
    return entry.status;
}

function sendJson(response, statusCode, data) {
    response.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(data));
}

function readRequestBody(request) {
    return new Promise((resolve, reject) => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => {
            body += chunk;
            if (body.length > 65536) {
                reject(new Error("Request body is too large."));
                request.destroy();
            }
        });
        request.on("end", () => {
            try {
                resolve(JSON.parse(body));
            } catch {
                reject(new Error("Request body must be valid JSON."));
            }
        });
        request.on("error", reject);
    });
}

function renderHtml(token) {
    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark light" />
    <title>GitHub portfolio</title>
    <style>
      :root {
        color-scheme: dark;
        --status-bar-color: #321b30;
        --page: #321b30; --text: #f5eaf2; --border: #70556c; --hover: #49304a;
        --accent: #aebeff; --link: #c2ceff; --separator: #684b63; --logo-border: #846d81;
        --muted: #c4b1c1; --account-text: #d7c6d4; --selected-bg: #51425f;
        --selected-text: #c6d1ff; --intro-text: #c8b7c8; --primary-bg: #50415e;
        --primary-border: #756588; --summary: #d3c4d2; --input-bg: #3a2438;
        --card-bg: #3b2439; --badge-border: #8da7ed; --badge-text: #bfd0ff;
        --card-separator: #5b3e56; --latest-link: #f4e7f2; --done: #b6d6c3;
        --empty: #d1c1d0; --error-text: #ffd3d7; --error-border: #aa5968;
        --work-button-bg: #51374d; --work-button-border: #957a90; --work-button-hover: #76516e;
      }
      :root[data-portfolio-theme="light"] {
        color-scheme: light;
        --status-bar-color: #faf7fb;
        --page: #faf7fb; --text: #2f1e30; --border: #c8b9c9; --hover: #eee5ef;
        --accent: #4a59a8; --link: #344a9b; --separator: #d7cbd6; --logo-border: #ac9aac;
        --muted: #665667; --account-text: #59455a; --selected-bg: #e5ddf0;
        --selected-text: #303e86; --intro-text: #665667; --primary-bg: #e6ddef;
        --primary-border: #aa98bb; --summary: #574659; --input-bg: #ffffff;
        --card-bg: #ffffff; --badge-border: #6478bb; --badge-text: #354c94;
        --card-separator: #e2d9e2; --latest-link: #342539; --done: #23603f;
        --empty: #594b5b; --error-text: #922b3b; --error-border: #aa5968;
        --work-button-bg: #f6f0f6; --work-button-border: #aa96aa; --work-button-hover: #c4acc6;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0; min-height: 100vh; padding: 0 28px 36px;
        background: var(--page); color: var(--text);
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
        font-size: 14px; line-height: 1.45;
      }
      button, input, select { font: inherit; color: inherit; }
      button, select {
        border: 1px solid var(--border); border-radius: 9px; background: transparent;
        padding: 9px 13px; cursor: pointer; white-space: nowrap;
      }
      button:hover, select:hover { background: var(--hover); }
      button.close-button, button.close-button:hover {
        background: var(--text); color: var(--page); border-color: var(--text);
      }
      button:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible {
        outline: 2px solid var(--accent); outline-offset: 2px;
      }
      a { color: var(--link); text-decoration: none; }
      a:hover { text-decoration: underline; }
      .topbar {
        min-height: 78px; display: flex; align-items: center; gap: 20px;
        border-bottom: 1px solid var(--separator); margin: 0 -28px 28px; padding: 12px 40px;
      }
      .brand { display: flex; align-items: center; gap: 13px; min-width: 230px; }
      .logo {
        display: grid; place-items: center; width: 48px; height: 48px;
        border: 1px solid var(--logo-border); border-radius: 13px; font-size: 20px; font-weight: 700;
      }
      .brand h1 { margin: 0; font-size: 21px; line-height: 1.2; }
      .brand p { margin: 2px 0 0; color: var(--muted); }
      .theme-toggle {
        display: inline-flex; align-items: center; justify-content: center;
        width: 32px; height: 32px; padding: 5px; margin-top: 6px;
      }
      .theme-toggle svg { width: 18px; height: 18px; }
      .theme-toggle .moon { display: none; }
      :root[data-portfolio-theme="light"] .theme-toggle .sun { display: none; }
      :root[data-portfolio-theme="light"] .theme-toggle .moon { display: block; }
      .account {
        margin-left: auto; border: 1px solid var(--border); border-radius: 20px;
        padding: 5px 12px; color: var(--account-text);
      }
      .updated { color: var(--muted); white-space: nowrap; }
      .nav { display: flex; align-items: center; gap: 5px; }
      .nav button { border-color: transparent; padding: 10px 15px; font-size: 15px; }
      .nav button.selected { background: var(--selected-bg); color: var(--selected-text); }
      main { max-width: 1680px; margin: 0 auto; }
      .eyebrow { color: var(--accent); font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
      .intro { display: flex; align-items: flex-end; justify-content: space-between; gap: 18px; margin-bottom: 20px; }
      .intro h2 { margin: 8px 0 10px; font-size: clamp(26px, 3vw, 40px); line-height: 1.15; }
      .intro p { margin: 0; color: var(--intro-text); }
      .primary { background: var(--primary-bg); border-color: var(--primary-border); }
      .summary { color: var(--summary); margin: 22px 0 16px; }
      .toolbar, .subtoolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .toolbar { margin: 16px 0 14px; }
      .subtoolbar { justify-content: space-between; margin-bottom: 8px; }
      .search { flex: 1 1 350px; min-width: 200px; }
      input {
        width: 100%; border: 1px solid var(--border); border-radius: 9px;
        background: var(--input-bg); padding: 11px 14px;
      }
      input::placeholder { color: var(--muted); }
      .capabilities { border: 1px solid var(--border); border-radius: 10px; padding: 14px; margin: 16px 0; }
      .capabilities label { display: block; margin: 8px 0; }
      .capabilities input[type="checkbox"] { width: auto; }
      .capabilities textarea { width: 100%; min-height: 80px; background: var(--input-bg); color: inherit; font: inherit; }
      .capabilities pre { white-space: pre-wrap; overflow-wrap: anywhere; }
      .capabilities .fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
      #work-content button:not(.close-button) { background: var(--work-button-bg); border-color: var(--work-button-border); }
      #work-content button:not(.close-button):hover,
      #work-content button:not(.close-button):focus-visible {
        background: var(--work-button-hover); border-color: var(--text);
        box-shadow: inset 0 0 0 1px var(--text);
      }
      dialog { max-width: min(720px, 90vw); max-height: 85vh; background: var(--card-bg); color: var(--text); border: 1px solid var(--border); border-radius: 10px; }
      dialog pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 55vh; overflow: auto; }
      .filters, .periods, .viewmodes, .sorters { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .selected { border-color: var(--accent) !important; color: var(--selected-text); box-shadow: inset 0 0 0 1px var(--accent); }
      .sorters { color: var(--muted); }
      .sorters select { background: var(--input-bg); }
      :is(.nav, .intro, .filters, .periods, .viewmodes, .card) button:not(.selected):not(.close-button):not(:disabled),
      .sorters select {
        background: var(--work-button-bg); border-color: var(--work-button-border);
      }
      :is(.nav, .intro, .filters, .periods, .viewmodes, .card) button:not(.selected):not(.close-button):not(:disabled):is(:hover, :focus-visible),
      .sorters select:is(:hover, :focus-visible) {
        background: var(--work-button-hover); border-color: var(--text);
        box-shadow: inset 0 0 0 1px var(--text);
      }
      :is(.filters, .periods, .viewmodes) button.selected { background: var(--selected-bg); }
      .snapshot { color: var(--muted); font-size: 12px; margin: 7px 0 18px; }
      .repo-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
      .repo-grid.compact { grid-template-columns: 1fr; gap: 8px; }
      .card {
        min-width: 0; border: 1px solid var(--border); border-top: 3px solid var(--accent);
        border-radius: 10px; background: var(--card-bg); padding: 16px 18px 14px;
      }
      .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
      .card h3 { margin: 0; font-size: 17px; overflow-wrap: anywhere; }
      .card-sub { margin-top: 4px; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
      .badge { flex: 0 0 auto; padding: 3px 9px; border: 1px solid var(--badge-border); border-radius: 20px; color: var(--badge-text); font-size: 11px; }
      .counts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 16px 0 13px; }
      .count strong { display: block; font-size: 27px; font-weight: 500; line-height: 1.15; }
      .count span { color: var(--muted); font-size: 12px; }
      .count .count-action {
        display: block; width: 100%; min-height: 48px; margin-top: 8px; padding: 5px 8px;
        font-size: 11px; white-space: normal; overflow-wrap: anywhere; text-align: center;
      }
      .latest { min-height: 38px; border-top: 1px solid var(--card-separator); padding-top: 10px; overflow-wrap: anywhere; }
      .latest a { color: var(--latest-link); }
      .latest small { display: block; color: var(--muted); margin-top: 4px; }
      .card-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; color: var(--muted); font-size: 11px; }
      .caught { padding: 5px 9px; font-size: 11px; }
      .caught.done { color: var(--done); }
      .empty { color: var(--empty); border: 1px solid var(--border); border-radius: 10px; padding: 24px; }
      .error { color: var(--error-text); border-color: var(--error-border); }
      .loading { color: var(--muted); padding: 20px 0; }
      @media (max-width: 1100px) { .repo-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } .topbar { flex-wrap: wrap; } }
      @media (max-width: 720px) {
        body { padding: 0 16px 24px; }
        .topbar { margin: 0 -16px 22px; padding: 12px 18px; gap: 10px; }
        .brand { min-width: 0; flex: 1 1 100%; }
        .account { margin-left: 0; }
        .nav { order: 2; }
        .intro { align-items: flex-start; flex-direction: column; }
        .repo-grid { grid-template-columns: 1fr; }
      }
    </style>
  </head>
  <body>
    <div class="topbar">
      <div class="brand">
        <div class="logo">M</div>
        <div>
          <h1 id="brand-title">GitHub portfolio</h1>
          <p>Daily portfolio practice</p>
          <button class="theme-toggle" id="theme-toggle" type="button" aria-label="Switch to light mode" title="Switch to light mode" disabled>
            <svg class="sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42" />
            </svg>
            <svg class="moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
              <path d="M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z" />
            </svg>
          </button>
          <span id="theme-error" role="status"></span>
        </div>
      </div>
      <div class="nav" role="tablist" aria-label="Portfolio views">
        <button class="selected" data-filter="all" role="tab" aria-selected="true">Projects</button>
        <button data-filter="needs" role="tab" aria-selected="false">Needs me</button>
        <button data-filter="reviews" role="tab" aria-selected="false">Reviews</button>
      </div>
      <span class="account" id="account">GitHub</span>
      <span class="account" id="local-ai-status">Local AI…</span>
      <span class="updated" id="updated">Loading…</span>
    </div>
    <main>
      <div class="intro">
        <div>
          <div class="eyebrow">Forward motion</div>
          <h2>What moved while you were away?</h2>
          <p>Changes across your GitHub projects, with optional GitHub actions.</p>
        </div>
        <button class="primary" id="refresh" type="button">Refresh repos</button>
      </div>
      <details class="capabilities">
        <summary>Optional capabilities</summary>
        <p>Changes start off each time the canvas opens. Every operation requires separate confirmation.</p>
        <label><input id="enable-writes" type="checkbox" disabled /> Enable GitHub issue, pull request, and review changes</label>
        <p id="capability-message" role="status"></p>
      </details>
      <dialog id="work-dialog" class="capabilities">
        <h3 id="work-heading"></h3>
        <div id="work-content"></div>
        <p id="work-message" role="status"></p>
        <button type="button" id="close-work" class="close-button">Close</button>
      </dialog>
      <dialog id="confirmation">
        <h3>Confirm operation</h3>
        <pre id="confirmation-details"></pre>
        <form method="dialog"><button value="cancel">Cancel</button> <button class="primary" value="confirm">Confirm</button></form>
      </dialog>
      <p class="summary" id="summary">Loading repositories…</p>
      <div class="toolbar">
        <label class="search"><input id="search" type="search" placeholder="Find any collected project" aria-label="Search repositories" /></label>
        <div class="filters" aria-label="Repository filters">
          <button class="selected" data-filter="all">All projects</button>
          <button data-filter="new">New to me</button>
          <button data-filter="needs">Needs me</button>
          <button data-filter="bot">Bot-only</button>
          <button data-filter="archived">Archived</button>
        </div>
      </div>
      <div class="subtoolbar">
        <div class="periods" aria-label="Activity period">
          <button class="selected" data-period="current">Current</button>
          <button data-period="1">24h</button>
          <button data-period="3">3d</button>
          <button data-period="7">7d</button>
          <button data-period="caught">Since caught up</button>
        </div>
        <div class="viewmodes" aria-label="Card layout">
          <button class="selected" data-layout="wall">Wall</button>
          <button data-layout="compact">Compact</button>
          <label class="sorters">Sort
            <select id="sort">
              <option value="active">Most active</option>
              <option value="name">Name</option>
              <option value="needs">Needs you</option>
              <option value="issues">Open issues + PRs</option>
            </select>
          </label>
          <label class="sorters">Show
            <select id="limit">
              <option value="30">30</option>
              <option value="60">60</option>
              <option value="all">All</option>
            </select>
          </label>
        </div>
      </div>
      <p class="snapshot" id="snapshot"></p>
      <div id="repos" class="repo-grid"><p class="loading">Connecting to GitHub…</p></div>
    </main>
    <script>
      const capabilityToken = ${JSON.stringify(token)};
      async function fetchCanvas(path, options) {
        try {
          return await fetch(path, options);
        } catch (error) {
          const uncertain = path === "/api/capabilities/confirm"
            ? " The GitHub change may have completed; check GitHub before retrying."
            : "";
          throw new Error("Dashboard connection lost. Reopen HanselmanCanvas to reconnect." + uncertain, { cause: error });
        }
      }
      const themeButton = document.getElementById("theme-toggle");
      function applyTheme(theme) {
        document.documentElement.dataset.portfolioTheme = theme;
        const label = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
        themeButton.setAttribute("aria-label", label);
        themeButton.title = label;
      }
      fetchCanvas("/api/theme").then((response) => {
        if (!response.ok) throw new Error("Could not load the saved theme.");
        return response.json();
      }).then(({ theme }) => {
        applyTheme(theme);
        themeButton.disabled = false;
      }).catch((error) => {
        document.getElementById("theme-error").textContent = error.message;
      });
      themeButton.addEventListener("click", async () => {
        const theme = document.documentElement.dataset.portfolioTheme === "light" ? "dark" : "light";
        themeButton.disabled = true;
        try {
          const response = await fetchCanvas("/api/theme", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ theme }),
          });
          if (!response.ok) throw new Error("Could not save the theme.");
          applyTheme((await response.json()).theme);
          document.getElementById("theme-error").textContent = "";
        } catch (error) {
          document.getElementById("theme-error").textContent = error.message;
        } finally {
          themeButton.disabled = false;
        }
      });
      let dashboard;
      let filter = "all";
      let period = "current";
      let layout = "wall";
      const byId = (id) => document.getElementById(id);
      async function capabilityRequest(path, body) {
        const response = await fetchCanvas(path, {
          method: "POST", headers: { "Content-Type": "application/json", "X-Canvas-Token": capabilityToken },
          body: JSON.stringify(body),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Request failed.");
        return result;
      }
      function showCapabilityError(error) { byId("capability-message").textContent = error.message; }
      capabilityRequest("/api/capabilities/state", {}).then((state) => {
        byId("enable-writes").checked = state.writes;
        byId("enable-writes").disabled = false;
      }).catch(showCapabilityError);
      byId("enable-writes").addEventListener("change", async (event) => {
          const checkbox = event.target;
          checkbox.disabled = true;
          try {
            const state = await capabilityRequest("/api/capabilities/settings", { name: "writes", enabled: checkbox.checked });
            checkbox.checked = state.writes;
            byId("capability-message").textContent = "";
          } catch (error) {
            checkbox.checked = !checkbox.checked;
            showCapabilityError(error);
          } finally { checkbox.disabled = false; }
      });
      async function prepareAndConfirm(path, input) {
        const prepared = await capabilityRequest(path, input);
        const dialog = byId("confirmation");
        byId("confirmation-details").textContent = JSON.stringify(prepared.summary, null, 2);
        const confirmed = await new Promise((resolve) => {
          dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
          dialog.returnValue = "cancel";
          dialog.showModal();
        });
        if (!confirmed) return null;
        return capabilityRequest("/api/capabilities/confirm", { id: prepared.id });
      }
      byId("close-work").addEventListener("click", () => byId("work-dialog").close());
      function workButton(label, action, className = "") {
        const button = document.createElement("button");
        button.type = "button";
        button.className = className;
        button.textContent = label;
        button.addEventListener("click", async () => {
          button.disabled = true;
          byId("work-message").textContent = "";
          try { await action(); } catch (error) { byId("work-message").textContent = error.message; }
          finally { button.disabled = false; }
        });
        return button;
      }
      function field(label, value, multiline = false) {
        const wrapper = document.createElement("label");
        wrapper.textContent = label;
        const input = document.createElement(multiline ? "textarea" : "input");
        input.value = value || "";
        wrapper.append(input);
        byId("work-content").append(wrapper);
        return input;
      }
      function openWork(title) {
        byId("work-heading").textContent = title;
        byId("work-content").replaceChildren();
        byId("work-message").textContent = "";
        if (!byId("work-dialog").open) byId("work-dialog").showModal();
      }
      function displayYourWork(repo) {
        openWork(repo.name + " · Assigned issues & reviews");
        const groups = [
          ["Assigned issues", repo.assignedItems, "issue", false],
          ["Review requests", repo.requestedReviews, "pull", true],
        ];
        for (const [label, items, kind, isReview] of groups) {
          const heading = document.createElement("h4");
          heading.textContent = label;
          byId("work-content").append(heading);
          if (!items.length) {
            const empty = document.createElement("p");
            empty.textContent = "None found in this snapshot.";
            byId("work-content").append(empty);
          }
          for (const item of items) {
            const row = document.createElement("p");
            row.append(workButton("#" + item.number + " " + item.title, () => displayItem(repo.name, kind, item.number, isReview)));
            byId("work-content").append(row);
          }
        }
        if (repo.assignedItems.length < repo.assignedIssueCount) {
          byId("work-message").textContent = "Some assigned issues are missing from this snapshot. Open Issues to see all open items.";
        }
      }
      async function displayItems(repo, kind) {
        openWork(repo + " · Open " + (kind === "issue" ? "issues" : "pull requests"));
        byId("work-message").textContent = "Loading…";
        const items = await capabilityRequest("/api/capabilities/items", { repository: repo, kind });
        byId("work-message").textContent = items.length ? "" : "No open items.";
        for (const item of items) {
          const row = document.createElement("p");
          row.append(workButton("#" + item.number + " " + item.title, () => displayItem(repo, kind, item.number)));
          byId("work-content").append(row);
        }
        byId("work-content").append(workButton("Create " + (kind === "issue" ? "issue" : "pull request"), () => displayEditor(repo, kind)));
      }
      async function displayItem(repo, kind, number, isReview = false) {
        openWork(repo + " · " + (isReview ? "Review request" : kind === "issue" ? "Issue" : "Pull request") + " #" + number);
        byId("work-message").textContent = "Loading…";
        const item = await capabilityRequest("/api/capabilities/item", { repository: repo, kind, number });
        byId("work-message").textContent = "";
        const title = document.createElement("h4"); title.textContent = item.title;
        const body = document.createElement("pre"); body.textContent = item.body || "(No description)";
        byId("work-content").append(title, body);
        const url = safeLink(item.url);
        if (url) {
          const link = document.createElement("a");
          link.href = url; link.target = "_blank"; link.rel = "noopener noreferrer";
          link.textContent = isReview ? "View changes and discussion on GitHub" : "Open on GitHub";
          byId("work-content").append(link, document.createElement("p"));
        }
        if (isReview) {
          const comment = field("Review comment", "", true);
          const select = document.createElement("select");
          for (const [value, label] of [["COMMENT", "Comment"], ["APPROVE", "Approve"], ["REQUEST_CHANGES", "Request changes"]]) {
            const option = document.createElement("option"); option.value = value; option.textContent = label; select.append(option);
          }
          byId("work-content").append(select, workButton("Submit review", async () => {
            const result = await prepareAndConfirm("/api/capabilities/github-review", { repository: repo, number, event: select.value, body: comment.value, head: item.head });
            byId("work-message").textContent = result ? "Review submitted: " + result.url : "Review cancelled.";
          }));
        } else {
          byId("work-content").append(
            workButton("Edit", () => displayEditor(repo, kind, item)),
            workButton("Close " + (kind === "issue" ? "issue" : "pull request"), async () => {
              const result = await prepareAndConfirm("/api/capabilities/write", { repository: repo, kind, operation: "close", number, updatedAt: item.updatedAt });
              byId("work-message").textContent = result ? "Closed: " + result.url : "Close cancelled.";
            }, "close-button"),
          );
        }
      }
      function displayEditor(repo, kind, item) {
        openWork(repo + " · " + (item ? "Edit #" + item.number : "Create " + (kind === "issue" ? "issue" : "pull request")));
        const title = field("Title", item?.title);
        const body = field("Body", item?.body, true);
        let head, base;
        if (!item && kind === "pull") {
          head = field("Head branch", "");
          base = field("Base branch", "");
        }
        byId("work-content").append(workButton(item ? "Save changes" : "Create", async () => {
          const result = await prepareAndConfirm("/api/capabilities/write", {
            repository: repo, kind, operation: item ? "edit" : "create",
            number: item?.number, updatedAt: item?.updatedAt, title: title.value, body: body.value,
            head: head?.value, base: base?.value,
          });
          byId("work-message").textContent = result ? "GitHub change succeeded: " + result.url : "Change cancelled.";
        }));
      }
      function escapeText(element, value) { element.textContent = value ?? ""; }
      function safeLink(url) {
        try {
          const parsed = new URL(url);
          return parsed.protocol === "https:" ? parsed.href : null;
        } catch { return null; }
      }
      function age(value) {
        if (!value) return "unknown";
        const hours = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 3600000));
        if (hours < 1) return "just now";
        if (hours < 24) return hours + "h ago";
        const days = Math.floor(hours / 24);
        return days < 30 ? days + "d ago" : Math.floor(days / 30) + "mo ago";
      }
      function summary(data) {
        const active = data.repositories.filter((repo) => !repo.archived && (repo.openIssues || repo.openPullRequests)).length;
        const settled = data.repositories.filter((repo) => !repo.archived && !repo.openIssues && !repo.openPullRequests).length;
        const waiting = data.repositories.filter((repo) => repo.needsYou > 0).length;
        const archived = data.repositories.filter((repo) => repo.archived).length;
        return active + " active projects with open issues or PRs · " + settled +
          " already settled (0 open) · " + waiting + " with known decisions waiting · " + archived + " archived (" +
          data.repositories.length + " collected).";
      }
      function makeCard(repo) {
        const card = document.createElement("article");
        card.className = "card";
        const head = document.createElement("div");
        head.className = "card-head";
        const titleBox = document.createElement("div");
        const title = document.createElement("h3");
        const repoUrl = safeLink(repo.url);
        if (repoUrl) {
          const link = document.createElement("a");
          link.href = repoUrl;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = repo.name;
          title.append(link);
        } else {
          title.textContent = repo.name;
        }
        const address = document.createElement("div");
        address.className = "card-sub";
        if (repoUrl) {
          const parsed = new URL(repoUrl);
          address.textContent = parsed.host + parsed.pathname.replace(/\\/$/, "");
        } else {
          address.textContent = repo.name;
        }
        const subtitle = document.createElement("div");
        subtitle.className = "card-sub";
        subtitle.textContent = (repo.archived ? "Archived" : "Current") + " · active " + age(repo.activityAt);
        titleBox.append(title, address, subtitle);
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = repo.needsYou ? "Needs you" : repo.archived ? "Archived" : "On track";
        head.append(titleBox, badge);
        card.append(head);

        if (repo.description) {
          const description = document.createElement("p");
          description.className = "card-sub";
          description.textContent = repo.description;
          card.append(description);
        }

        const counts = document.createElement("div");
        counts.className = "counts";
        for (const [number, label, actionLabel, action] of [
          [repo.openIssues, "open issues", "Issues", () => displayItems(repo.name, "issue")],
          [repo.openPullRequests, "open PRs", "Pull requests", () => displayItems(repo.name, "pull")],
          [repo.needsYou, "waiting on you", "Assigned issues & reviews", () => displayYourWork(repo)],
        ]) {
          const count = document.createElement("div");
          count.className = "count";
          const value = document.createElement("strong");
          value.textContent = number.toLocaleString();
          const caption = document.createElement("span");
          caption.textContent = label;
          count.append(value, caption);
          if (label !== "waiting on you" || number > 0) {
            count.append(workButton(actionLabel, action, "count-action"));
          }
          counts.append(count);
        }
        card.append(counts);
        if (filter === "reviews") {
          for (const item of repo.requestedReviews || []) {
            const row = document.createElement("p");
            row.append(workButton("Review #" + item.number + " " + item.title, () => displayItem(repo.name, "pull", item.number, true)));
            card.append(row);
          }
        }

        const latest = document.createElement("div");
        latest.className = "latest";
        if (repo.latest) {
          const itemUrl = safeLink(repo.latest.url);
          if (itemUrl) {
            const link = document.createElement("a");
            link.href = itemUrl;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.textContent = repo.latest.title;
            latest.append(link);
          } else {
            latest.textContent = repo.latest.title;
          }
          const meta = document.createElement("small");
          const decision = repo.latest.reviewDecision ? " · " + repo.latest.reviewDecision.replaceAll("_", " ") : "";
          meta.textContent = repo.latest.kind + " · " + age(repo.latest.updatedAt) + decision;
          latest.append(meta);
        } else {
          latest.textContent = "No open issue or PR activity";
        }
        card.append(latest);

        const foot = document.createElement("div");
        foot.className = "card-foot";
        const pushed = document.createElement("span");
        pushed.textContent = "Latest push " + age(repo.pushedAt);
        const caught = document.createElement("button");
        const isCaughtUp = Date.parse(repo.caughtUpAt) >= Date.parse(repo.activityAt);
        caught.className = "caught" + (isCaughtUp ? " done" : "");
        caught.textContent = isCaughtUp ? "Caught up" : "Catch up";
        caught.disabled = isCaughtUp;
        caught.addEventListener("click", () => markCaughtUp(repo.name));
        foot.append(pushed, caught);
        card.append(foot);
        return card;
      }
      function render() {
        if (!dashboard?.available) {
          byId("repos").className = "repo-grid";
          byId("repos").replaceChildren();
          const error = document.createElement("div");
          error.className = "empty error";
          error.textContent = "Could not load GitHub repositories: " + (dashboard?.detail || "Unknown error");
          byId("repos").append(error);
          escapeText(byId("summary"), "GitHub data is unavailable. Check that gh is installed and signed into the selected account.");
          return;
        }
        escapeText(byId("brand-title"), dashboard.login + " projects");
        escapeText(byId("account"), "@" + dashboard.login);
        escapeText(byId("updated"), "Updated " + age(dashboard.updatedAt));
        const local = dashboard.localModels;
        const localStatus = local.available
          ? "Ollama · " + local.models.length + " models"
          : "Ollama offline";
        escapeText(byId("local-ai-status"), localStatus);
        byId("local-ai-status").title = local.available
          ? (local.models.join(", ") || "Ollama is running; no models installed.")
          : local.detail;
        escapeText(byId("summary"), summary(dashboard));
        escapeText(byId("snapshot"), "Snapshot: " + new Date(dashboard.updatedAt).toLocaleString() +
          " · Activity is based on pushes and open issue/PR updates. Reviews shows requests awaiting your review.");

        const query = byId("search").value.trim().toLowerCase();
        const now = Date.now();
        const visible = dashboard.repositories.filter((repo) => {
          if (filter === "needs" && !repo.needsYou) return false;
          if (filter === "reviews" && !repo.reviewRequests) return false;
          if (filter === "new" && Date.now() - Date.parse(repo.firstSeenAt) > 30 * 86400000) return false;
          if (filter === "bot" && !repo.botActivity) return false;
          if (filter === "archived" && !repo.archived) return false;
          if (filter !== "archived" && repo.archived) return false;
          if (query && !(repo.name + " " + repo.description).toLowerCase().includes(query)) return false;
          if (period === "caught" && Date.parse(repo.activityAt) <= Date.parse(repo.caughtUpAt)) return false;
          if (period !== "current" && period !== "caught") {
            const cutoff = now - Number(period) * 86400000;
            if (Date.parse(repo.activityAt) < cutoff) return false;
          }
          if (period === "current" && !repo.openIssues && !repo.openPullRequests &&
              Date.parse(repo.activityAt) < now - 7 * 86400000) return false;
          return true;
        });

        const sort = byId("sort").value;
        visible.sort((a, b) => {
          if (sort === "name") return a.name.localeCompare(b.name);
          if (sort === "needs") return b.needsYou - a.needsYou || a.name.localeCompare(b.name);
          if (sort === "issues") return (b.openIssues + b.openPullRequests) - (a.openIssues + a.openPullRequests);
          return Date.parse(b.activityAt) - Date.parse(a.activityAt);
        });
        const limit = byId("limit").value;
        const shown = limit === "all" ? visible : visible.slice(0, Number(limit));
        const repoContainer = byId("repos");
        repoContainer.className = "repo-grid" + (layout === "compact" ? " compact" : "");
        repoContainer.replaceChildren();
        if (!shown.length) {
          const empty = document.createElement("div");
          empty.className = "empty";
          empty.textContent = "No projects match these filters.";
          repoContainer.append(empty);
        } else {
          for (const repo of shown) repoContainer.append(makeCard(repo));
        }
        if (visible.length > shown.length) {
          const more = document.createElement("p");
          more.className = "snapshot";
          more.textContent = "Showing " + shown.length + " of " + visible.length + " matching repositories.";
          repoContainer.append(more);
        }
      }
      async function refresh() {
        byId("refresh").disabled = true;
        byId("refresh").textContent = "Refreshing…";
        try {
          const response = await fetchCanvas("/api/refresh", { method: "POST" });
          if (!response.ok) throw new Error("Refresh failed (HTTP " + response.status + ").");
          dashboard = await response.json();
          render();
        } catch (error) {
          escapeText(byId("summary"), error.message);
        } finally {
          byId("refresh").disabled = false;
          byId("refresh").textContent = "Refresh repos";
        }
      }
      async function markCaughtUp(name) {
        try {
          const response = await fetchCanvas("/api/caught-up", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ repository: name }),
          });
          if (!response.ok) throw new Error("Could not save caught-up state.");
          dashboard = await response.json();
          render();
        } catch (error) {
          escapeText(byId("summary"), error.message);
        }
      }
      document.querySelectorAll("[data-filter]").forEach((button) => button.addEventListener("click", () => {
        filter = button.dataset.filter;
        document.querySelectorAll("[data-filter]").forEach((item) => {
          const selected = item.dataset.filter === filter;
          item.classList.toggle("selected", selected);
          if (item.hasAttribute("role")) item.setAttribute("aria-selected", String(selected));
        });
        render();
      }));
      document.querySelectorAll("[data-period]").forEach((button) => button.addEventListener("click", () => {
        period = button.dataset.period;
        document.querySelectorAll("[data-period]").forEach((item) => item.classList.toggle("selected", item === button));
        render();
      }));
      document.querySelectorAll("[data-layout]").forEach((button) => button.addEventListener("click", () => {
        layout = button.dataset.layout;
        document.querySelectorAll("[data-layout]").forEach((item) => item.classList.toggle("selected", item === button));
        render();
      }));
      byId("search").addEventListener("input", render);
      byId("sort").addEventListener("change", render);
      byId("limit").addEventListener("change", render);
      byId("refresh").addEventListener("click", refresh);
      fetchCanvas("/api/status").then((response) => response.json()).then((data) => {
        dashboard = data;
        render();
      }).catch((error) => {
        dashboard = { available: false, detail: error.message };
        render();
      });
    </script>
  </body>
</html>`;
}

async function startServer(entry) {
    const server = createServer(async (request, response) => {
        try {
            const pathname = new URL(request.url, "http://127.0.0.1").pathname;
            if (request.method === "GET" && pathname === "/") {
                response.writeHead(200, {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "no-store",
                });
                response.end(renderHtml(entry.capabilities.token));
                return;
            }
            if (request.method === "GET" && pathname === "/api/status") {
                sendJson(response, 200, entry.status);
                return;
            }
            if (request.method === "GET" && pathname === "/api/theme") {
                sendJson(response, 200, { theme: await readTheme() });
                return;
            }
            if (request.method === "POST" && pathname.startsWith("/api/capabilities/")) {
                if (request.headers.origin !== entry.serverInfo.url.slice(0, -1) ||
                    request.headers["x-canvas-token"] !== entry.capabilities.token ||
                    !request.headers["content-type"]?.startsWith("application/json")) {
                    sendJson(response, 403, { error: "Request is not authorized." });
                    return;
                }
                const body = await readRequestBody(request);
                const capabilities = entry.capabilities;
                let result;
                if (pathname === "/api/capabilities/state") result = capabilities.settings();
                else if (pathname === "/api/capabilities/settings") result = capabilities.setEnabled(body.name, body.enabled);
                else if (pathname === "/api/capabilities/items") result = await capabilities.listItems(body);
                else if (pathname === "/api/capabilities/item") result = await capabilities.getItem(body);
                else if (pathname === "/api/capabilities/write") result = await capabilities.prepareWrite(body);
                else if (pathname === "/api/capabilities/github-review") result = await capabilities.prepareGithubReview(body);
                else if (pathname === "/api/capabilities/confirm") result = await capabilities.confirm(body.id);
                else { sendJson(response, 404, { error: "Not found." }); return; }
                sendJson(response, 200, result);
                return;
            }
            if (request.method === "POST" && pathname === "/api/theme") {
                const origin = request.headers.origin;
                if (origin && origin !== entry.serverInfo.url.slice(0, -1)) {
                    sendJson(response, 403, { error: "Origin is not allowed." });
                    return;
                }
                const body = await readRequestBody(request);
                await writeTheme(body.theme);
                sendJson(response, 200, { theme: body.theme });
                return;
            }
            if (request.method === "POST" && pathname === "/api/refresh") {
                sendJson(response, 200, await refreshDashboard(entry));
                return;
            }
            if (request.method === "POST" && pathname === "/api/caught-up") {
                const body = await readRequestBody(request);
                sendJson(response, 200, await markCaughtUp(entry, body.repository));
                return;
            }
            response.writeHead(404);
            response.end("Not found");
        } catch (error) {
            sendJson(response, 400, { error: error.message });
        }
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

const actionHandlers = {
    refresh: async ({ instanceId }) => {
        const entry = instances.get(instanceId);
        if (!entry) throw new Error(`Dashboard instance "${instanceId}" is not open.`);
        return refreshDashboard(entry);
    },
    mark_caught_up: async ({ instanceId, input }) => {
        const entry = instances.get(instanceId);
        if (!entry) throw new Error(`Dashboard instance "${instanceId}" is not open.`);
        return markCaughtUp(entry, input.repository);
    },
};

await joinSession({
    canvases: {
        definitions: [
            createCanvas({
                ...declaration,
                actions: declaration.actions?.map((action) => ({
                    ...action,
                    handler: actionHandlers[action.name],
                })),
                open: async (ctx) => {
                    let entry = instances.get(ctx.instanceId);
                    if (!entry) {
                        entry = {
                            status: { available: false, detail: "Loading GitHub repositories…" },
                            capabilities: createCapabilities({
                                confirmUser: async (_capability, summary) => {
                                    if (!ctx.session.capabilities.ui?.elicitation) throw new Error("Host confirmation is unavailable; the operation was not performed.");
                                    return ctx.session.ui.confirm(`Confirm GitHub change:\n\n${JSON.stringify(summary, null, 2)}`);
                                },
                            }),
                        };
                        entry.serverInfo = await startServer(entry);
                        instances.set(ctx.instanceId, entry);
                    }
                    await refreshDashboard(entry);
                    return { title: declaration.displayName, url: entry.serverInfo.url };
                },
                onClose: async ({ instanceId }) => {
                    const entry = instances.get(instanceId);
                    if (!entry) return;
                    instances.delete(instanceId);
                    await new Promise((resolve, reject) => {
                        entry.serverInfo.server.close((error) => error ? reject(error) : resolve());
                    });
                },
            }),
        ],
    },
});
