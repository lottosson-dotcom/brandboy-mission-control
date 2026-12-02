// =============================================================================
// RUNNING THE DAILY TASKS
// =============================================================================
// Lars sets up each agent's tasks on the "Daily Tasks" tab (stored in the
// daily_tasks table). At 6am every switched-on task runs: "every morning" ones
// each day, "Mondays only" ones on Mondays. The agent does what the task says
// (searching the web if it can) and writes a short report into the Activity
// Log. Its recent reports are passed along so it only reports NEW things
// (Lars doesn't want to read the same tender twice). All tasks run at the same
// time to stay inside Netlify's time limit (30 seconds for scheduled runs).
// =============================================================================
import { AGENTS } from "../../src/agents.js";
import { buildRequest, callClaude, readClaudeStream, finalAnswer } from "./claude.js";
import { logActivity, readRecentEntries, listTasks } from "./server.js";

const TASK_TIME_LIMIT_MS = 24000; // leaves time to save the report
const TASK_MAX_TOKENS = 1500;
const TASK_MAX_SEARCHES = 2;

// How much of its own history the agent sees, so it knows what it has already
// reported. Eight reports = two months of Mondays, or about a week of mornings.
const HISTORY_REPORTS = 8;
const HISTORY_MAX_CHARS = 10000;

export const SCAN_LABEL = "🕕 Daily task";

// How every report is laid out (added after the task's own instructions).
// Lars likes to see things at a glance, so opportunities go in one table.
const REPORT_FORMAT = `This is your scheduled task: nobody is chatting with you, so just do it and write the report. Lars is busy and visual: he wants to see everything at a glance, not read paragraphs.

If you are reporting opportunities (tenders, projects, leads), start with ONE table, one row per opportunity, with exactly these columns:
| | Opportunity | Buyer | Value | Closes | Key contact | Link |
- First column: 🔴 if it is PRIORITY (over $500K), otherwise 🟢.
- Opportunity: a few words saying what the work is.
- Key contact: the contact officer or key stakeholder named on the tender or source page: name, role, email and/or phone, exactly as published there. Write "not listed" if none is published. Never guess or make up a name, email address or phone number.
- Link: [open](the url).
Keep every cell short. After the table, add at most 3 short lines with anything Lars really needs to know.

For any other kind of report, use a short list with links where you have them.`;

export function taskAction(task) {
  return `Daily task: ${task.name}`;
}

// "Mon", "Tue"… in Sydney, where Lars is (the server runs on UTC).
function sydneyWeekday(date = new Date()) {
  return new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", weekday: "short" })
    .format(date)
    .slice(0, 3);
}

// Tells the agent what it has already reported, so it only lists new things.
function historyPrompt(task, previous) {
  const period = task.frequency === "weekly" ? "this week" : "today";
  const reports = previous.filter((p) => p.detail && !p.detail.startsWith("⚠️"));
  if (!reports.length) {
    return 'This is the first run, so everything counts as new. End with one line: "First report: these are all currently open."';
  }
  let history = "";
  for (const p of reports) {
    const block = `--- Report from ${p.created_at.slice(0, 10)} ---\n${p.detail.slice(0, 3000)}\n\n`;
    if (history.length + block.length > HISTORY_MAX_CHARS) break;
    history += block;
  }
  return [
    "Your earlier reports are below. Lars has already seen everything in them.",
    "Only put opportunities in the table that are NOT in any earlier report. Leave out ones already reported, even if they are still open.",
    `If there is nothing new, skip the table and write one line: "Nothing new ${period}."`,
    'End with one line: "Still open from earlier reports: N", naming the one that closes soonest and its closing date. Don\'t count ones that have closed.',
    "",
    history.trim(),
  ].join("\n");
}

async function runTask(task, apiKey) {
  const agent = AGENTS.find((a) => a.id === task.agent_id);
  if (!agent) throw new Error(`Task "${task.name}" uses an unknown agent: ${task.agent_id}`);

  const previous = await readRecentEntries(taskAction(task), HISTORY_REPORTS);
  const prompt = [task.prompt, REPORT_FORMAT, historyPrompt(task, previous)].join("\n\n");

  const request = buildRequest(agent, [{ role: "user", content: prompt }], TASK_MAX_TOKENS);
  if (request.tools) {
    request.tools = request.tools.map((t) => ({ ...t, max_uses: TASK_MAX_SEARCHES }));
  }

  const signal = AbortSignal.timeout(TASK_TIME_LIMIT_MS);
  let answer;
  try {
    const content = [];
    let stopReason;
    for (let round = 0; round < 3; round++) {
      const res = await callClaude(apiKey, request, signal);
      if (!res.ok) throw new Error(`Claude returned ${res.status}: ${await res.text()}`);
      const turn = await readClaudeStream(res, { onText: () => {}, onSearch: () => {} });
      content.push(...turn.blocks);
      stopReason = turn.stopReason;
      if (stopReason !== "pause_turn") break;
      request.messages = [request.messages[0], { role: "assistant", content }];
    }
    answer = finalAnswer(content, stopReason);
  } catch (err) {
    console.error(`Task "${task.name}" failed:`, err);
    answer = { type: "error", error: signal.aborted ? "ran out of time" : "something went wrong" };
  }

  await logActivity({
    agent_name: agent.name,
    action: taskAction(task),
    detail:
      answer.type === "done"
        ? answer.text
        : `⚠️ This task didn't finish (${answer.error}). It will try again at its next run, or press "Run now".`,
    client_project: SCAN_LABEL,
    color: agent.color,
  });
  return { id: task.id, name: task.name, ok: answer.type === "done" };
}

// Runs the switched-on tasks (or just one, if taskId is given) at the same
// time. The 6am schedule passes { scheduled: true }: then "Mondays only" tasks
// are skipped on other days. "Run now" always runs them.
// Returns [{ id, name, ok }].
export async function runTasks(taskId, { scheduled = false, today = sydneyWeekday() } = {}) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("Server is missing ANTHROPIC_API_KEY");
  const all = await listTasks({ enabledOnly: !taskId });
  const tasks = taskId
    ? all.filter((t) => t.id === taskId)
    : all.filter((t) => !scheduled || t.frequency !== "weekly" || today === "Mon");
  const results = await Promise.allSettled(tasks.map((task) => runTask(task, apiKey)));
  return results.map((r, i) =>
    r.status === "fulfilled" ? r.value : { id: tasks[i].id, name: tasks[i].name, ok: false },
  );
}
