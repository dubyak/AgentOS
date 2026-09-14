import {
  HISTORY_STATES,
  STATE_LABELS,
  cardViewModel,
  detailViewModel,
  executionRailViewModel,
  handleDetailKeydown,
  queueItems,
} from "./view-model.js";

const REFRESH_INTERVAL_MS = 5_000;

const state = {
  items: [],
  eventsByItem: new Map(),
  selectedId: undefined,
  csrfToken: undefined,
  csrfExpiresAt: undefined,
  authenticated: false,
  queueFilter: "attention",
};

const boardStatus = document.querySelector("#board-status");
const detailDrawer = document.querySelector("#detail-drawer");
const detailContent = document.querySelector("#detail-content");
const detailTitle = document.querySelector("#detail-title");
const detailState = document.querySelector("#detail-state");
const drawerScrim = document.querySelector("#drawer-scrim");
const connection = document.querySelector(".connection");
const sessionLoginForm = document.querySelector("#session-login-form");
const sessionLogout = document.querySelector("#session-logout");
const sessionSecret = document.querySelector("#session-secret");
const newWorkDialog = document.querySelector("#new-work-dialog");
const newWorkForm = document.querySelector("#new-work-form");
const workWorkflow = document.querySelector("#work-workflow");
const codingFields = [...document.querySelectorAll("[data-coding-field]")];
const requiredCodingFields = [
  document.querySelector("#work-repository-id"),
  document.querySelector("#work-base-ref"),
  document.querySelector("#work-repository-context"),
];
const workflowFilter = document.querySelector("#workflow-filter");
const sourceFilter = document.querySelector("#source-filter");
const queueList = document.querySelector("#queue-list");
const historyGroups = document.querySelector("#history-groups");

function injectPlanningControls() {
  const notes = document.querySelector("#work-notes");
  if (!notes || document.querySelector("#work-mode")) return;
  const controls = document.createElement("fieldset");
  const legend = textElement("legend", "", "Planning");
  const modeLabel = textElement("label", "", "Planning mode");
  modeLabel.htmlFor = "work-mode";
  const mode = document.createElement("select");
  mode.id = "work-mode";
  mode.name = "mode";
  mode.append(
    new Option("Workflow default", "workflow_default"),
    new Option("Direct", "direct"),
    new Option("Plan", "plan"),
    new Option("Deliberate", "deliberate"),
  );
  const yoloLabel = textElement("label", "", "YOLO");
  const yolo = document.createElement("input");
  yolo.id = "work-yolo";
  yolo.name = "yolo";
  yolo.type = "checkbox";
  yoloLabel.prepend(yolo);
  controls.append(
    legend,
    modeLabel,
    mode,
    yoloLabel,
    textElement("p", "record-meta", "YOLO skips planning and output review; protected actions still require approval."),
  );
  notes.before(controls);
}

injectPlanningControls();

function syncCodingFields() {
  const coding = workWorkflow.value === "coding";
  for (const field of codingFields) {
    field.hidden = !coding;
    if (field.matches("input, textarea")) field.disabled = !coding;
  }
  for (const field of requiredCodingFields) {
    field.required = coding;
    if (!coding) field.setCustomValidity("");
  }
}

workWorkflow.addEventListener("change", syncCodingFields);
for (const field of requiredCodingFields) {
  field.addEventListener("input", () => field.setCustomValidity(""));
}
syncCodingFields();

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? "Unknown"
    : new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

function textElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = text;
  return element;
}

function createAttemptTicks(count) {
  const strip = document.createElement("span");
  strip.className = "attempt-ticks";
  strip.setAttribute("aria-label", `${count} run ${count === 1 ? "attempt" : "attempts"}`);
  const visibleTicks = Math.max(3, Math.min(5, count));
  for (let index = 0; index < visibleTicks; index += 1) {
    const tick = document.createElement("span");
    tick.className = `attempt-tick${index < count ? " is-filled" : ""}`;
    strip.append(tick);
  }
  return strip;
}

function createCard(item) {
  const view = cardViewModel(item, state.eventsByItem.get(item.id) ?? []);
  const card = document.createElement("button");
  card.type = "button";
  card.className = "run-card";
  card.dataset.id = view.id;
  card.dataset.workId = view.id;
  card.dataset.state = view.state;
  card.setAttribute("aria-label", `Open ${view.title}, ${view.stateLabel}`);

  const meta = document.createElement("span");
  meta.className = "card-meta";
  meta.append(textElement("span", "card-stamp", view.source), textElement("time", "card-time", view.age));
  const title = textElement("h3", "", view.title);
  const context = textElement("span", "card-context", [view.workflow, view.engine].filter(Boolean).join(" · "));
  const latest = textElement("span", "card-latest", view.attentionReason || view.latestEvent);
  const attemptsRow = document.createElement("span");
  attemptsRow.className = "attempt-strip";
  attemptsRow.append(textElement("span", "attempt-label", view.attemptLabel), createAttemptTicks(view.attemptCount));
  card.append(meta, title, context, latest, attemptsRow);
  return card;
}

function createQueueItem(view) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "queue-item";
  item.dataset.id = view.id;
  item.dataset.workId = view.id;
  item.dataset.state = view.state;
  item.setAttribute("aria-label", `Open ${view.title}, ${view.stateLabel}`);

  const heading = document.createElement("span");
  heading.className = "queue-item-heading";
  heading.append(
    textElement("span", "queue-state", view.attentionReason || view.stateLabel),
    textElement("time", "card-time", view.age),
  );
  item.append(
    heading,
    textElement("strong", "queue-title", view.title),
    textElement("span", "queue-context", [view.source, view.workflow, view.engine].filter(Boolean).join(" · ")),
    textElement("span", "queue-latest", view.latestEvent),
  );
  return item;
}

function createHistoryItem(item) {
  const view = cardViewModel(item, state.eventsByItem.get(item.id) ?? []);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "history-item";
  button.dataset.id = view.id;
  button.dataset.workId = view.id;
  button.dataset.state = view.state;
  button.setAttribute("aria-label", `Open ${view.title}, ${view.stateLabel}`);
  button.append(
    textElement("span", "history-title", view.title),
    textElement("span", "history-meta", `${view.source} · ${view.age}`),
  );
  return button;
}

function selectedItems() {
  return state.items.filter((item) => {
    return (!workflowFilter.value || item.workflow === workflowFilter.value)
      && (!sourceFilter.value || item.source === sourceFilter.value);
  });
}

function renderBoard() {
  const visible = selectedItems();
  for (const workState of ["inbox", "ready", "running", "needs_review"]) {
    const lane = document.querySelector(`.lane[data-state="${workState}"]`);
    const container = lane.querySelector(".lane-items");
    const items = visible.filter((item) => (
      item.state === workState || workState === "running" && item.state === "needs_input"
    ));
    container.replaceChildren();
    if (items.length === 0) {
      container.append(document.querySelector("#empty-lane-template").content.cloneNode(true));
    } else {
      container.append(...items.map(createCard));
    }
    const count = lane.querySelector(".lane-count");
    count.textContent = String(items.length);
    count.setAttribute("aria-label", `${items.length} ${items.length === 1 ? "item" : "items"}`);
  }
  renderQueue(visible);
  renderHistory(visible);
  const attentionStates = new Set(["inbox", "needs_input", "needs_review", "blocked", "failed"]);
  document.querySelector("#attention-count").textContent = String(state.items.filter((item) => attentionStates.has(item.state)).length);
  boardStatus.textContent = `${visible.length} of ${state.items.length} work items shown`;
}

function renderQueue(visible) {
  const views = queueItems(visible, state.eventsByItem, state.queueFilter);
  queueList.replaceChildren();
  if (views.length === 0) queueList.append(textElement("p", "queue-empty", "Nothing needs you here."));
  else queueList.append(...views.map(createQueueItem));

  const filters = ["attention", "needs_review", "running", "blocked", "all"];
  for (const filter of filters) {
    const button = document.querySelector(`[data-queue-filter="${filter}"]`);
    button.setAttribute("aria-pressed", String(filter === state.queueFilter));
    document.querySelector(`[data-queue-count="${filter}"]`).textContent = String(
      queueItems(visible, state.eventsByItem, filter).length,
    );
  }
}

function renderHistory(visible) {
  const history = visible.filter((item) => HISTORY_STATES.includes(item.state));
  historyGroups.replaceChildren();
  for (const workState of HISTORY_STATES) {
    const group = document.createElement("section");
    group.className = "history-group";
    group.dataset.historyState = workState;
    const items = history.filter((item) => item.state === workState);
    const heading = document.createElement("header");
    heading.append(
      textElement("h3", "", STATE_LABELS[workState]),
      textElement("span", "history-group-count", String(items.length)),
    );
    group.append(heading);
    if (items.length === 0) group.append(textElement("p", "history-empty", "None"));
    else group.append(...items.map(createHistoryItem));
    historyGroups.append(group);
  }
  document.querySelector("#history-count").textContent = String(history.length);
}

function setFilterOptions(select, values, allLabel) {
  const current = select.value;
  select.replaceChildren(new Option(allLabel, ""), ...values.map((value) => new Option(value.replaceAll("_", " "), value)));
  select.value = values.includes(current) ? current : "";
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    credentials: "same-origin",
    headers: { ...(options.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(typeof body.error === "string" ? body.error : `Request failed (${response.status})`);
    error.status = response.status;
    if (response.status === 401) showLogin(error.message);
    throw error;
  }
  return body;
}

function showLogin(message = "Enter the local access key to load work items") {
  state.authenticated = false;
  state.csrfToken = undefined;
  state.csrfExpiresAt = undefined;
  sessionLoginForm.hidden = false;
  sessionLogout.hidden = true;
  connection.open = true;
  boardStatus.textContent = message;
}

async function bootstrapCsrf() {
  const body = await requestJson("/api/bootstrap");
  if (typeof body.csrfToken !== "string" || typeof body.expiresAt !== "number") {
    throw new Error("CSRF bootstrap did not return a valid token");
  }
  state.csrfToken = body.csrfToken;
  state.csrfExpiresAt = body.expiresAt;
}

async function mutation(url, body) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!state.csrfToken || !state.csrfExpiresAt || Date.now() >= state.csrfExpiresAt) {
      await bootstrapCsrf();
    }
    try {
      return await requestJson(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-agentos-csrf": state.csrfToken,
        },
        body: JSON.stringify(body ?? {}),
      });
    } catch (error) {
      if (attempt === 0 && error?.status === 403 && /CSRF token/.test(error.message)) {
        state.csrfToken = undefined;
        state.csrfExpiresAt = undefined;
        continue;
      }
      if (error?.status === 401) showLogin(error.message);
      throw error;
    }
  }
  throw new Error("Unable to refresh CSRF token");
}

async function fetchEvents(itemId) {
  try {
    return await requestJson(`/api/work-items/${encodeURIComponent(itemId)}/events`);
  } catch {
    return [];
  }
}

async function loadBoard() {
  boardStatus.textContent = "Loading work items…";
  try {
    const items = await requestJson("/api/work-items");
    const eventEntries = await Promise.all(items.map(async (item) => [item.id, await fetchEvents(item.id)]));
    state.items = items;
    state.eventsByItem = new Map(eventEntries);
    setFilterOptions(workflowFilter, [...new Set(items.map((item) => item.workflow))].sort(), "All workflows");
    setFilterOptions(sourceFilter, [...new Set(items.map((item) => item.source))].sort(), "All sources");
    renderBoard();
  } catch (error) {
    boardStatus.textContent = error instanceof Error ? error.message : "Unable to load work items";
  }
}

async function refreshVisibleData() {
  if (document.visibilityState !== "visible" || !state.authenticated) return;
  await loadBoard();
  const selectedId = state.selectedId;
  if (selectedId && !detailDrawer.hidden && state.selectedId === selectedId) {
    await loadDetail(selectedId);
  }
}

function detailFact(label, value) {
  const fact = document.createElement("div");
  fact.className = "detail-fact";
  fact.append(textElement("span", "detail-label", label), textElement("span", "detail-value", value || "—"));
  return fact;
}

function detailSection(title) {
  const section = document.createElement("section");
  section.className = "detail-section";
  section.append(textElement("h3", "", title));
  return section;
}

function renderDetail(detail, events) {
  const currentInputForm = detailContent.querySelector("[data-input-gate]");
  const currentTextarea = currentInputForm?.querySelector("textarea");
  const preservedInput = currentInputForm && currentTextarea ? {
    gateId: currentInputForm.dataset.inputGate,
    value: currentTextarea.value,
    error: currentInputForm.querySelector(".form-error")?.textContent ?? "",
    focused: document.activeElement === currentTextarea,
    selectionStart: currentTextarea.selectionStart,
    selectionEnd: currentTextarea.selectionEnd,
  } : undefined;
  const currentPlanForm = detailContent.querySelector("[data-plan-review]");
  const currentPlanNotes = currentPlanForm?.querySelector("textarea");
  const preservedPlan = currentPlanForm && currentPlanNotes ? {
    reviewId: currentPlanForm.dataset.planReview,
    value: currentPlanNotes.value,
    error: currentPlanForm.querySelector(".form-error")?.textContent ?? "",
    focused: document.activeElement === currentPlanNotes,
    selectionStart: currentPlanNotes.selectionStart,
    selectionEnd: currentPlanNotes.selectionEnd,
  } : undefined;
  const view = detailViewModel(detail);
  detailTitle.textContent = detail.title;
  detailState.textContent = STATE_LABELS[detail.state];
  detailContent.replaceChildren();

  const facts = document.createElement("div");
  facts.className = "detail-facts";
  const latestEngine = view.runs.at(-1)?.engine;
  facts.append(
    detailFact("Source", detail.source),
    detailFact("Workflow", detail.workflow.replaceAll("_", " ")),
    detailFact("Engine", detail.requested_engine || latestEngine),
    detailFact("Updated", formatTime(detail.updated_at)),
  );
  if (view.planning) {
    facts.append(
      detailFact("Selected mode", view.planning.selectedMode),
      detailFact("Resolved mode", view.planning.resolvedMode),
      detailFact("YOLO", view.planning.yolo ? "Enabled" : "Off"),
    );
    if (view.planning.policy?.workflow) facts.append(detailFact("Policy", view.planning.policy.workflow));
  }
  if (detail.source_url) {
    const sourceLink = document.createElement("a");
    sourceLink.href = detail.source_url;
    sourceLink.target = "_blank";
    sourceLink.rel = "noreferrer";
    sourceLink.textContent = "Open source ↗";
    facts.append(sourceLink);
  }
  detailContent.append(facts);

  const execution = detailSection("Execution");
  execution.classList.add("execution-section");
  const rail = document.createElement("ol");
  rail.className = "execution-rail";
  for (const stage of executionRailViewModel(detail, events)) {
    const step = textElement("li", "execution-stage", stage.label);
    step.dataset.status = stage.status;
    rail.append(step);
  }
  execution.append(rail);
  detailContent.append(execution);

  if (view.pendingInput) {
    const inputSection = detailSection("Input requested");
    const inputForm = document.createElement("form");
    inputForm.className = "detail-record";
    inputForm.dataset.inputGate = view.pendingInput.id;
    inputForm.append(textElement("p", "record-meta", view.pendingInput.request.reason));

    const questions = document.createElement("ul");
    questions.className = "artifact-list";
    for (const question of view.pendingInput.request.questions) {
      questions.append(textElement("li", "", question.prompt));
    }
    inputForm.append(questions);

    if (view.pendingInput.request.suggestedAssumptions.length > 0) {
      inputForm.append(textElement("p", "detail-label", "Suggested assumptions"));
      const assumptions = document.createElement("ul");
      assumptions.className = "artifact-list";
      for (const assumption of view.pendingInput.request.suggestedAssumptions) {
        assumptions.append(textElement("li", "", assumption));
      }
      inputForm.append(assumptions);
    }

    const responseId = `input-response-${view.pendingInput.id}`;
    const label = textElement("label", "", "Response");
    label.htmlFor = responseId;
    const textarea = document.createElement("textarea");
    textarea.id = responseId;
    textarea.name = "response";
    textarea.required = true;
    textarea.rows = 4;
    const error = textElement("p", "form-error", "");
    error.setAttribute("role", "alert");
    inputForm.append(label, textarea, error);
    inputSection.append(inputForm);
    detailContent.append(inputSection);
    if (preservedInput?.gateId === view.pendingInput.id) {
      textarea.value = preservedInput.value;
      error.textContent = preservedInput.error;
      if (preservedInput.focused) {
        textarea.focus();
        textarea.setSelectionRange(preservedInput.selectionStart, preservedInput.selectionEnd);
      }
    }
  }

  if (view.pendingPlanAction) {
    const planSection = detailSection("Plan review");
    const planForm = document.createElement("form");
    planForm.className = "detail-record";
    planForm.dataset.planReview = view.pendingPlanAction.reviewId;
    const notesId = `revision-notes-${view.pendingPlanAction.reviewId}`;
    const label = textElement("label", "", "Revision notes");
    label.htmlFor = notesId;
    const textarea = document.createElement("textarea");
    textarea.id = notesId;
    textarea.name = "revisionNotes";
    textarea.rows = 4;
    const error = textElement("p", "form-error", "");
    error.setAttribute("role", "alert");
    planForm.append(label, textarea, error);
    planSection.append(planForm);
    detailContent.append(planSection);
    if (preservedPlan?.reviewId === view.pendingPlanAction.reviewId) {
      textarea.value = preservedPlan.value;
      error.textContent = preservedPlan.error;
      if (preservedPlan.focused) {
        textarea.focus();
        textarea.setSelectionRange(preservedPlan.selectionStart, preservedPlan.selectionEnd);
      }
    }
  }

  const actions = detailSection("Available actions");
  actions.classList.add("action-section");
  const actionList = document.createElement("div");
  actionList.className = "detail-actions";
  for (const action of view.actions) {
    const button = textElement("button", action.state === "cancelled" ? "danger-action" : "", action.label);
    button.type = "button";
    if (action.kind === "review") {
      button.dataset.decision = action.decision;
      button.dataset.reviewId = action.reviewId;
      button.dataset.payloadHash = action.payloadHash;
    } else if (action.kind === "input") {
      button.dataset.inputDecision = action.decision;
      button.dataset.gateId = action.gateId;
      button.dataset.requestHash = action.requestHash;
    } else {
      button.dataset.state = action.state;
    }
    actionList.append(button);
  }
  if (actionList.childElementCount === 0) actionList.append(textElement("p", "empty-lane", "No actions are valid in this state."));
  actions.append(actionList);
  detailContent.append(actions);

  const payloadSection = detailSection("Instructions");
  const payload = textElement("pre", "payload", JSON.stringify(detail.payload, null, 2));
  payloadSection.append(payload);

  const runsSection = detailSection(view.sections.runs);
  const runsList = document.createElement("div");
  runsList.className = "detail-records";
  for (const run of view.runs) {
    const record = document.createElement("article");
    record.className = "detail-record";
    record.append(
      textElement("h4", "", `Attempt ${run.attemptNumber} · ${run.engine}`),
      textElement("p", "record-meta", `${run.status} · ${formatTime(run.startedAt)}`),
    );
    if (run.errorSummary) record.append(textElement("p", "record-error", run.errorSummary));
    runsList.append(record);
  }
  if (view.empty.runs) runsList.append(textElement("p", "empty-lane", view.empty.runs));
  runsSection.append(runsList);

  const agentInvocationsSection = detailSection(view.sections.agentInvocations);
  const agentInvocationsList = document.createElement("div");
  agentInvocationsList.className = "detail-records";
  for (const invocation of view.agentInvocations) {
    const record = document.createElement("article");
    record.className = "detail-record";
    record.dataset.agentInvocation = invocation.id;
    const profile = [invocation.profileLabel, invocation.providerFamily, invocation.modelId]
      .filter(Boolean)
      .join(" · ");
    const timestamps = [
      `Started ${formatTime(invocation.startedAt)}`,
      invocation.endedAt ? `Ended ${formatTime(invocation.endedAt)}` : undefined,
    ].filter(Boolean).join(" · ");
    record.append(
      textElement("h4", "", invocation.role),
      textElement("p", "detail-label", profile),
      textElement("p", "record-meta", `${invocation.status} · ${timestamps}`),
    );
    agentInvocationsList.append(record);
  }
  if (view.empty.agentInvocations) {
    agentInvocationsList.append(textElement("p", "empty-lane", view.empty.agentInvocations));
  }
  agentInvocationsSection.append(agentInvocationsList);

  const remoteJobsSection = detailSection(view.sections.remoteJobs);
  const remoteJobsList = document.createElement("div");
  remoteJobsList.className = "detail-records";
  for (const job of view.remoteJobs) {
    const record = document.createElement("article");
    record.className = "detail-record";
    record.dataset.remoteJob = job.id;
    const heartbeat = job.heartbeatAt ? ` · Heartbeat ${formatTime(job.heartbeatAt)}` : "";
    record.append(
      textElement("h4", "", job.lifecycleLabel),
      textElement("p", "record-meta", `Retries ${job.retryCount}${heartbeat}`),
    );
    if (job.failureReason) record.append(textElement("p", "record-error", job.failureReason));
    remoteJobsList.append(record);
  }
  remoteJobsSection.append(remoteJobsList);

  const notificationsSection = detailSection(view.sections.notifications);
  const notificationsList = document.createElement("div");
  notificationsList.className = "detail-records";
  for (const notification of view.notifications) {
    const record = document.createElement("article");
    record.className = "detail-record";
    record.dataset.attentionNotification = notification.id;
    record.append(
      textElement("h4", "", notification.label),
      textElement("p", "record-meta", `${notification.status} · ${formatTime(notification.createdAt)}`),
    );
    notificationsList.append(record);
  }
  notificationsSection.append(notificationsList);

  const outputSection = detailSection(view.sections.outputs);
  for (const output of view.outputs) {
    const record = document.createElement("article");
    record.className = "output-record";
    record.append(
      textElement("p", "detail-label", `Attempt ${output.attemptNumber}`),
      textElement("pre", "output", output.text),
    );
    outputSection.append(record);
  }
  if (view.empty.outputs) outputSection.append(textElement("p", "empty-lane", view.empty.outputs));

  const reviewsSection = detailSection(view.sections.reviews);
  const reviewsList = document.createElement("div");
  reviewsList.className = "detail-records";
  for (const review of view.reviews) {
    const record = document.createElement("article");
    record.className = "detail-record";
    record.append(
      textElement("h4", "", review.action),
      textElement("p", `review-status status-${review.status}`, review.status),
      textElement("pre", "payload review-payload", JSON.stringify(review.payload, null, 2)),
    );
    if (review.decisionNote) record.append(textElement("p", "record-meta", review.decisionNote));
    reviewsList.append(record);
  }
  if (view.empty.reviews) reviewsList.append(textElement("p", "empty-lane", view.empty.reviews));
  reviewsSection.append(reviewsList);

  const artifactsSection = detailSection(view.sections.artifacts);
  const artifactList = document.createElement("ul");
  artifactList.className = "artifact-list";
  for (const artifact of view.artifacts) {
    const entry = document.createElement("li");
    const label = `${artifact.label} · ${artifact.kind}`;
    if (artifact.href) {
      const link = document.createElement("a");
      link.href = artifact.href;
      link.textContent = label;
      link.target = "_blank";
      link.rel = "noopener";
      entry.append(link);
    } else {
      entry.append(textElement("span", "", label));
    }
    entry.append(textElement("span", "record-meta", artifact.path));
    artifactList.append(entry);
  }
  if (view.empty.artifacts) artifactList.append(textElement("li", "empty-lane", view.empty.artifacts));
  artifactsSection.append(artifactList);
  if (view.planning?.planArtifacts?.length) {
    const plansSection = detailSection("Plan artifacts");
    const plans = document.createElement("ul");
    plans.className = "artifact-list";
    for (const artifact of view.planning.planArtifacts) {
      const entry = document.createElement("li");
      const label = `${artifact.label} · ${artifact.kind}`;
      if (artifact.href) {
        const link = document.createElement("a");
        link.href = artifact.href;
        link.textContent = label;
        link.target = "_blank";
        link.rel = "noopener";
        entry.append(link);
      } else {
        entry.append(textElement("span", "", label));
      }
      plans.append(entry);
    }
    plansSection.append(plans);
    detailContent.append(plansSection);
  }
  detailContent.append(agentInvocationsSection);
  if (view.remoteJobs.length > 0) detailContent.append(remoteJobsSection);
  if (view.notifications.length > 0) detailContent.append(notificationsSection);
  detailContent.append(outputSection, artifactsSection, payloadSection, runsSection, reviewsSection);

  const timelineSection = detailSection("Event timeline");
  const timeline = document.createElement("ol");
  timeline.className = "timeline";
  for (const event of [...events].reverse()) {
    const entry = document.createElement("li");
    entry.append(
      textElement("p", "event-title", event.type.replaceAll(".", " ")),
      textElement("time", "event-time", formatTime(event.createdAt)),
      textElement("p", "event-data", JSON.stringify(event.data)),
    );
    timeline.append(entry);
  }
  if (events.length === 0) timeline.append(textElement("li", "empty-lane", "No events recorded."));
  timelineSection.append(timeline);
  detailContent.append(timelineSection);
}

async function loadDetail(itemId) {
  try {
    const [detail, events] = await Promise.all([
      requestJson(`/api/work-items/${encodeURIComponent(itemId)}`),
      fetchEvents(itemId),
    ]);
    state.eventsByItem.set(itemId, events);
    renderDetail(detail, events);
  } catch (error) {
    detailContent.append(textElement("p", "form-error", error instanceof Error ? error.message : "Unable to load details"));
  }
}

async function openDetail(itemId) {
  state.selectedId = itemId;
  detailDrawer.hidden = false;
  drawerScrim.hidden = false;
  document.querySelector("main").inert = true;
  document.querySelector(".topbar").inert = true;
  detailTitle.textContent = "Loading…";
  detailContent.replaceChildren();
  document.querySelector("#close-drawer").focus();
  await loadDetail(itemId);
}

function closeDetail() {
  detailDrawer.hidden = true;
  drawerScrim.hidden = true;
  document.querySelector("main").inert = false;
  document.querySelector(".topbar").inert = false;
  const selectedId = state.selectedId;
  state.selectedId = undefined;
  document.querySelector(`[data-work-id="${CSS.escape(selectedId ?? "")}"]`)?.focus();
}

document.querySelector("#workbench").addEventListener("click", (event) => {
  const card = event.target.closest("[data-work-id]");
  if (card) void openDetail(card.dataset.id);
});

document.querySelector("#open-new-work").addEventListener("click", () => newWorkDialog.showModal());
for (const closeButton of document.querySelectorAll("[data-close-dialog]")) {
  closeButton.addEventListener("click", () => newWorkDialog.close());
}

newWorkForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const errorMessage = document.querySelector("#new-work-error");
  const data = new FormData(form);
  errorMessage.textContent = "";
  const coding = String(data.get("workflow")) === "coding";
  if (coding) {
    for (const field of requiredCodingFields) field.setCustomValidity("");
    const blankField = requiredCodingFields.find((field) => !field.value.trim());
    if (blankField) {
      blankField.setCustomValidity("Please fill out this field.");
      blankField.reportValidity();
      return;
    }
  }
  const payload = coding
    ? {
        instructions: String(data.get("notes")),
        repository_id: String(data.get("repository_id")).trim(),
        base_ref: String(data.get("base_ref")).trim(),
        repository: String(data.get("repository")).trim(),
        relevant_specs: String(data.get("relevant_specs")).split("\n").map((value) => value.trim()).filter(Boolean),
      }
    : { instructions: String(data.get("notes")) };
  try {
    await mutation("/api/work-items", {
      source: String(data.get("source")),
      source_event_id: `manual-${Date.now()}-${crypto.randomUUID()}`,
      title: String(data.get("title")),
      workflow: String(data.get("workflow")),
      mode: String(data.get("mode")),
      yolo: data.get("yolo") === "on",
      payload,
    });
    form.reset();
    document.querySelector("#work-source").value = "manual";
    syncCodingFields();
    newWorkDialog.close();
    await loadBoard();
  } catch (error) {
    errorMessage.textContent = error instanceof Error ? error.message : "Unable to create work";
  }
});

detailContent.addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button || !state.selectedId) return;
  button.disabled = true;
  try {
    if (button.dataset.inputDecision && button.dataset.gateId && button.dataset.requestHash) {
      const inputForm = detailContent.querySelector(
        `[data-input-gate="${CSS.escape(button.dataset.gateId)}"]`,
      );
      const response = inputForm?.querySelector("textarea")?.value ?? "";
      await mutation(
        `/api/human-gates/${encodeURIComponent(button.dataset.gateId)}/${button.dataset.inputDecision}`,
        {
          requestHash: button.dataset.requestHash,
          ...(button.dataset.inputDecision === "respond" ? { response } : {}),
          decidedBy: "local-user",
        },
      );
    } else if (button.dataset.state === "cancelled") {
      await mutation(`/api/work-items/${encodeURIComponent(state.selectedId)}/cancel`);
    } else if (button.dataset.state) {
      await mutation(`/api/work-items/${encodeURIComponent(state.selectedId)}/transition`, { state: button.dataset.state });
    } else if (button.dataset.decision && button.dataset.reviewId && button.dataset.payloadHash) {
      const planForm = button.dataset.decision === "request-changes"
        ? detailContent.querySelector(`[data-plan-review="${CSS.escape(button.dataset.reviewId)}"]`)
        : undefined;
      const revisionNotes = planForm?.querySelector("textarea")?.value;
      await mutation(`/api/reviews/${encodeURIComponent(button.dataset.reviewId)}/${button.dataset.decision}`, {
        decidedBy: "local-user",
        payloadHash: button.dataset.payloadHash,
        ...(button.dataset.decision === "request-changes" ? { revisionNotes } : {}),
      });
    }
    await loadBoard();
    await openDetail(state.selectedId);
  } catch (error) {
    button.disabled = false;
    const message = error instanceof Error ? error.message : "Action failed";
    if (button.dataset.gateId) {
      const inputForm = detailContent.querySelector(
        `[data-input-gate="${CSS.escape(button.dataset.gateId)}"]`,
      );
      const errorMessage = inputForm?.querySelector(".form-error");
      if (errorMessage) errorMessage.textContent = message;
    } else if (button.dataset.reviewId && button.dataset.decision === "request-changes") {
      const planForm = detailContent.querySelector(
        `[data-plan-review="${CSS.escape(button.dataset.reviewId)}"]`,
      );
      const errorMessage = planForm?.querySelector(".form-error");
      if (errorMessage) errorMessage.textContent = message;
    } else {
      boardStatus.textContent = message;
    }
  }
});

document.querySelector("#close-drawer").addEventListener("click", closeDetail);
drawerScrim.addEventListener("click", closeDetail);
document.addEventListener("keydown", (event) => handleDetailKeydown(event, !detailDrawer.hidden, closeDetail));
workflowFilter.addEventListener("change", renderBoard);
sourceFilter.addEventListener("change", renderBoard);
document.querySelector(".queue-tabs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-queue-filter]");
  if (!button) return;
  state.queueFilter = button.dataset.queueFilter;
  renderBoard();
});

async function establishSession() {
  await bootstrapCsrf();
  state.authenticated = true;
  sessionLoginForm.hidden = true;
  sessionLogout.hidden = false;
  connection.open = false;
  await loadBoard();
}

async function submitLogin(event) {
  event.preventDefault();
  const accessKey = sessionSecret.value;
  try {
    await requestJson("/api/session/login", {
      method: "POST",
      headers: { authorization: `Bearer ${accessKey}` },
    });
    sessionSecret.value = "";
    await establishSession();
  } catch (error) {
    showLogin(error instanceof Error ? error.message : "AgentOS is unavailable");
  }
}

async function logout() {
  try {
    await mutation("/api/session/logout");
    showLogin();
    sessionSecret.focus();
  } catch (error) {
    if (error?.status === 401) {
      showLogin(error.message);
      sessionSecret.focus();
      return;
    }
    const message = error instanceof Error ? error.message : "AgentOS is unavailable";
    boardStatus.textContent = `Log out failed: ${message}`;
  }
}

async function exchangePairingFromFragment() {
  const pairingToken = new URLSearchParams(window.location.hash.slice(1)).get("pair");
  if (pairingToken === null) return;
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  await requestJson("/api/session/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingToken }),
  });
}

async function startApplication() {
  try {
    await exchangePairingFromFragment();
    await establishSession();
  } catch (error) {
    showLogin(error instanceof Error ? error.message : "AgentOS is unavailable");
  }
}

sessionLoginForm.addEventListener("submit", (event) => void submitLogin(event));
sessionLogout.addEventListener("click", () => void logout());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refreshVisibleData();
});
setInterval(() => void refreshVisibleData(), REFRESH_INTERVAL_MS);
void startApplication();
