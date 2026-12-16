import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

async function gh(args) {
    const { stdout } = await execFileAsync("gh", args, {
        timeout: 60000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.trim();
}

function requireText(value, label, max = 10000) {
    if (typeof value !== "string" || !value.trim() || value.length > max) {
        throw new Error(`${label} is required and must be at most ${max} characters.`);
    }
    return value;
}

function repository(value) {
    if (typeof value !== "string" || !repoPattern.test(value) || value.split("/").some((part) => part === "." || part === "..")) {
        throw new Error("Repository must be in owner/name format.");
    }
    return value;
}

function number(value) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || !/^[1-9]\d*$/.test(String(value))) {
        throw new Error("Enter a valid issue or pull request number.");
    }
    return parsed;
}

export function createCapabilities({ run = gh, confirmUser = async () => { throw new Error("Host confirmation is unavailable."); } } = {}) {
    const enabled = { writes: false };
    const pending = new Map();
    const token = randomBytes(32).toString("hex");

    async function account() {
        return requireText(await run(["api", "user", "--jq", ".login"]), "GitHub account", 200);
    }
    async function api(path, args = []) {
        return JSON.parse(await run(["api", path, ...args]));
    }
    async function listItems(input) {
        const repo = repository(input.repository);
        if (!["issue", "pull"].includes(input.kind)) throw new Error("Invalid item type.");
        const endpoint = input.kind === "issue" ? "issues" : "pulls";
        const pages = await api(`repos/${repo}/${endpoint}?state=open&per_page=100`, ["--paginate", "--slurp"]);
        if (!Array.isArray(pages)) throw new Error("GitHub returned an invalid item list.");
        return pages.flat().filter((item) => input.kind !== "issue" || !item.pull_request)
            .map((item) => ({ number: item.number, title: item.title, url: item.html_url }));
    }
    async function getItem(input) {
        const repo = repository(input.repository);
        if (!["issue", "pull"].includes(input.kind)) throw new Error("Invalid item type.");
        const item = await api(`repos/${repo}/${input.kind === "issue" ? "issues" : "pulls"}/${number(input.number)}`);
        if (input.kind === "issue" && item.pull_request) throw new Error("That number is a pull request, not an issue.");
        return { number: item.number, title: item.title, body: item.body || "", state: item.state, url: item.html_url, head: item.head?.sha, updatedAt: item.updated_at };
    }
    function gate(name) {
        if (!enabled[name]) throw new Error("GitHub changes are disabled.");
    }
    function settings() { return { ...enabled }; }
    function setEnabled(name, value) {
        if (!Object.hasOwn(enabled, name) || typeof value !== "boolean") throw new Error("Invalid capability setting.");
        enabled[name] = value;
        if (!value) {
            for (const [id, item] of pending) if (item.capability === name) pending.delete(id);
        }
        return settings();
    }
    function save(item) {
        pending.clear();
        const id = randomBytes(32).toString("hex");
        pending.set(id, { ...item, expires: Date.now() + 5 * 60 * 1000 });
        return id;
    }
    async function prepareWrite(input) {
        gate("writes");
        const repo = repository(input.repository);
        const kind = input.kind;
        const operation = input.operation;
        if (!["issue", "pull"].includes(kind) || !["create", "edit", "close"].includes(operation)) {
            throw new Error("Invalid GitHub change.");
        }
        const login = await account();
        await api(`repos/${repo}`);
        const payload = {};
        let target;
        if (operation === "create") {
            payload.title = requireText(input.title, "Title", 256);
            if (typeof input.body !== "string" || input.body.length > 8000) throw new Error("Body must be at most 8000 characters.");
            payload.body = input.body;
            if (kind === "pull") {
                payload.head = requireText(input.head, "Head branch", 255);
                payload.base = requireText(input.base, "Base branch", 255);
            }
        } else {
            const id = number(input.number);
            target = await api(`repos/${repo}/${kind === "issue" ? "issues" : "pulls"}/${id}`);
            if (kind === "issue" && target.pull_request) throw new Error("That number is a pull request, not an issue.");
            if (input.updatedAt !== target.updated_at) throw new Error("The item changed; reopen it before making changes.");
            if (operation === "edit") {
                payload.title = requireText(input.title, "Title", 256);
                if (typeof input.body !== "string" || input.body.length > 8000) throw new Error("Body must be at most 8000 characters.");
                payload.body = input.body;
            } else {
                if (target.state !== "open") throw new Error("The item is already closed.");
                payload.state = "closed";
            }
        }
        const item = { capability: "writes", repo, kind, operation, login, number: target?.number, updatedAt: target?.updated_at, payload };
        const summary = { account: login, repository: repo, kind, operation, number: target?.number, currentTitle: target?.title, ...payload };
        const id = save({ ...item, summary });
        return { id, summary };
    }
    async function prepareGithubReview(input) {
        gate("writes");
        const repo = repository(input.repository);
        const pr = number(input.number);
        if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(input.event)) throw new Error("Invalid review action.");
        if (typeof input.body !== "string" || input.body.length > 8000 ||
            (input.event !== "APPROVE" && !input.body.trim())) {
            throw new Error("A review comment is required for comments and change requests, and must be at most 8000 characters.");
        }
        const login = await account();
        const pull = await api(`repos/${repo}/pulls/${pr}`);
        if (pull.state !== "open" || !pull.head?.sha) throw new Error("The pull request is not open or has no head commit.");
        if (input.head !== pull.head.sha) throw new Error("The pull request changed; reopen it before submitting a review.");
        const summary = { account: login, repository: repo, number: pr, title: pull.title, commit: pull.head.sha, event: input.event, body: input.body };
        const id = save({ capability: "writes", operation: "submit_review", repo, number: pr, login, head: pull.head.sha, summary });
        return { id, summary };
    }
    async function confirm(id) {
        if (typeof id !== "string") throw new Error("Invalid confirmation.");
        const item = pending.get(id);
        pending.delete(id);
        if (!item || item.expires < Date.now()) throw new Error("Confirmation expired or was already used.");
        gate(item.capability);
        if (!await confirmUser(item.capability, item.summary)) throw new Error("The operation was declined.");
        gate(item.capability);
        if (await account() !== item.login) throw new Error("The active GitHub account changed; prepare the operation again.");
        if (item.operation === "submit_review") {
            const pull = await api(`repos/${item.repo}/pulls/${item.number}`);
            if (pull.state !== "open" || pull.head?.sha !== item.head) throw new Error("The pull request changed; prepare the review again.");
            gate("writes");
            let result;
            try {
                result = await api(`repos/${item.repo}/pulls/${item.number}/reviews`, [
                    "-X", "POST", "-f", `event=${item.summary.event}`, "-f", `body=${item.summary.body}`, "-f", `commit_id=${item.head}`,
                ]);
            } catch (error) {
                throw new Error(`GitHub review failed or its outcome is uncertain; check GitHub before retrying. ${error.message}`);
            }
            if (!result.html_url || !result.id) throw new Error("GitHub returned an incomplete response; verify the review before retrying.");
            return { url: result.html_url, review: true };
        }
        if (item.capability === "writes") {
            const endpoint = `repos/${item.repo}/${item.kind === "issue" ? "issues" : "pulls"}${item.number ? `/${item.number}` : ""}`;
            if (item.number) {
                const current = await api(endpoint);
                if (current.updated_at !== item.updatedAt) throw new Error("The item changed; prepare the operation again.");
            }
            gate("writes");
            const args = ["-X", item.operation === "create" ? "POST" : "PATCH"];
            for (const [key, value] of Object.entries(item.payload)) args.push("-f", `${key}=${value}`);
            let result;
            try {
                result = await api(endpoint, args);
            } catch (error) {
                throw new Error(`GitHub change failed or its outcome is uncertain; check GitHub before retrying. ${error.message}`);
            }
            if (!result.html_url || !result.number) throw new Error("GitHub returned an incomplete response; verify the item before retrying.");
            return { url: result.html_url, number: result.number, state: result.state };
        }
        throw new Error("Invalid pending operation.");
    }
    return { token, settings, setEnabled, listItems, getItem, prepareWrite, prepareGithubReview, confirm };
}
