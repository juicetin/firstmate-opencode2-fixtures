import { createHash } from "node:crypto";

export interface ReviewArtifactInput {
  taskID: string;
  project: string;
  branch?: string;
  head?: string;
  report: string;
  feedback?: readonly { source: string; text: string }[];
  generatedAt: number;
}

export interface ReviewAnnotation {
  line: number;
  quote: string;
  comment: string;
}

export interface ReviewAnnotationFile {
  taskID: string;
  artifact: string;
  annotations: ReviewAnnotation[];
}

function escapeHTML(text: string) {
  return text.replace(/[&<>"']/g, (character) => `&#${character.codePointAt(0)};`);
}

function scriptJSON(value: unknown) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function artifactID(taskID: string, report: string) {
  return createHash("sha256").update(`${taskID}\0${report}`).digest("hex").slice(0, 16);
}

export function renderReviewArtifact(input: ReviewArtifactInput) {
  const id = artifactID(input.taskID, input.report);
  const lines = input.report.split(/\r?\n/);
  const data = {
    taskID: input.taskID, artifact: id, lines,
    feedback: input.feedback ?? [],
  };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Firstmate review ${escapeHTML(input.taskID)}</title>
<style>
:root { color-scheme: light dark; --accent: #1769aa; --border: #8886; --muted: #777; }
* { box-sizing: border-box; }
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; padding: 2rem; max-width: 1100px; margin-inline: auto; }
header { border-bottom: 1px solid var(--border); margin-bottom: 1rem; }
h1 { font-size: 1.35rem; overflow-wrap: anywhere; }
.meta { color: var(--muted); font-size: .9rem; overflow-wrap: anywhere; }
.line { display: grid; grid-template-columns: 4rem 1fr; gap: .75rem; padding: .2rem .4rem; border-radius: .25rem; cursor: pointer; white-space: pre-wrap; overflow-wrap: anywhere; }
.line:hover, .line:focus { background: #1769aa18; outline: 1px solid var(--accent); }
.line .number { color: var(--muted); text-align: right; user-select: none; }
.line.annotated { background: #f0ad4e22; }
.feedback { border-left: 3px solid var(--accent); padding-left: .75rem; margin: .75rem 0; white-space: pre-wrap; }
#annotations { margin-top: 1.5rem; }
.annotation { border: 1px solid var(--border); border-radius: .4rem; padding: .6rem; margin: .5rem 0; }
.annotation blockquote { margin: .25rem 0; color: var(--muted); white-space: pre-wrap; }
textarea { width: 100%; min-height: 5rem; font: inherit; }
button { font: inherit; padding: .45rem .8rem; margin: .25rem .25rem .25rem 0; cursor: pointer; }
.status { min-height: 1.5rem; color: var(--accent); }
</style>
</head>
<body>
<header>
<h1>Firstmate review artifact</h1>
<p class="meta">Task ${escapeHTML(input.taskID)} · project ${escapeHTML(input.project)}${input.branch ? ` · branch ${escapeHTML(input.branch)}` : ""}${input.head ? ` · head ${escapeHTML(input.head)}` : ""} · artifact ${id}</p>
<p class="meta">Select a report line to annotate it. Exported annotations are evidence for <code>fleet_feedback_import</code>; they grant no delivery authority.</p>
</header>
<main>
<h2>Retained report</h2>
<div id="report" role="list" aria-label="Report lines"></div>
<section id="existing" hidden>
<h2>Recorded feedback</h2>
<div id="feedback"></div>
</section>
<section id="annotations">
<h2>Annotations</h2>
<div id="annotation-list"></div>
<p><button id="export" type="button">Export annotations JSON</button>
<button id="clear" type="button">Clear annotations</button></p>
<p class="status" id="status" role="status"></p>
</section>
</main>
<script type="application/json" id="artifact-data">${scriptJSON(data)}</script>
<script>
(() => {
  "use strict";
  const data = JSON.parse(document.getElementById("artifact-data").textContent);
  const key = "firstmate-review-" + data.artifact;
  const state = JSON.parse(localStorage.getItem(key) || "[]");
  const report = document.getElementById("report");
  const list = document.getElementById("annotation-list");
  const status = document.getElementById("status");
  const save = () => localStorage.setItem(key, JSON.stringify(state));
  function render() {
    report.replaceChildren();
    data.lines.forEach((text, index) => {
      const line = document.createElement("div");
      line.className = "line" + (state.some((entry) => entry.line === index + 1) ? " annotated" : "");
      line.tabIndex = 0;
      line.setAttribute("role", "listitem");
      line.dataset.line = String(index + 1);
      const number = document.createElement("span");
      number.className = "number";
      number.textContent = String(index + 1);
      const body = document.createElement("span");
      body.textContent = text || " ";
      line.append(number, body);
      const annotate = () => {
        const existing = state.find((entry) => entry.line === index + 1);
        const comment = prompt("Annotation for line " + (index + 1), existing ? existing.comment : "");
        if (comment === null) return;
        if (!comment.trim()) return;
        if (existing) existing.comment = comment;
        else state.push({ line: index + 1, quote: text, comment });
        save();
        render();
      };
      line.addEventListener("click", annotate);
      line.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); annotate(); } });
      report.append(line);
    });
    list.replaceChildren();
    for (const entry of state.slice().sort((a, b) => a.line - b.line)) {
      const item = document.createElement("div");
      item.className = "annotation";
      const quote = document.createElement("blockquote");
      quote.textContent = "Line " + entry.line + ": " + entry.quote;
      const comment = document.createElement("div");
      comment.textContent = entry.comment;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => {
        state.splice(state.indexOf(entry), 1);
        save();
        render();
      });
      item.append(quote, comment, remove);
      list.append(item);
    }
    status.textContent = state.length ? state.length + " annotation(s) stored in this browser." : "No annotations yet.";
  }
  document.getElementById("export").addEventListener("click", () => {
    const payload = { taskID: data.taskID, artifact: data.artifact, annotations: state };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "firstmate-feedback-" + data.taskID + ".json";
    link.click();
    URL.revokeObjectURL(url);
    status.textContent = "Exported " + state.length + " annotation(s).";
  });
  document.getElementById("clear").addEventListener("click", () => {
    state.length = 0;
    save();
    render();
  });
  if (data.feedback.length) {
    const section = document.getElementById("existing");
    const container = document.getElementById("feedback");
    section.hidden = false;
    for (const entry of data.feedback) {
      const block = document.createElement("div");
      block.className = "feedback";
      const source = document.createElement("strong");
      source.textContent = entry.source;
      const text = document.createElement("div");
      text.textContent = entry.text;
      block.append(source, text);
      container.append(block);
    }
  }
  render();
})();
</script>
</body>
</html>
`;
}

export function validateAnnotationFile(value: unknown, taskID: string): ReviewAnnotationFile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Unsupported annotation file.");
  const file = value as Partial<ReviewAnnotationFile>;
  if (file.taskID !== taskID || typeof file.artifact !== "string" || !Array.isArray(file.annotations)) {
    throw new Error("The annotation file does not belong to this task.");
  }
  if (file.annotations.length > 200) throw new Error("An annotation import accepts at most 200 entries.");
  const annotations = file.annotations.map((entry) => {
    if (typeof entry !== "object" || entry === null || !Number.isInteger(entry.line) || entry.line < 1 ||
      typeof entry.quote !== "string" || typeof entry.comment !== "string" || !entry.comment.trim() ||
      entry.quote.length > 4_000 || entry.comment.length > 8_000) {
      throw new Error("The annotation file contains an invalid entry.");
    }
    return { line: entry.line, quote: entry.quote, comment: entry.comment };
  });
  return { taskID, artifact: file.artifact, annotations };
}
