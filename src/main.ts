import {
  App,
  ItemView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  WorkspaceLeaf,
  normalizePath,
} from "obsidian";

type ReviewCycle = "daily" | "orphan" | "monthly";
type ReviewAction = "admit" | "link" | "hub" | "observe" | "ignore";

const REVIEW_VIEW_TYPE = "memory-consolidation-review";

interface MemoryConsolidationSettings {
  apiKey: string;
  apiKeyEnabled: boolean;
  apiEndpoint: string;
  overrideBaseUrl: boolean;
  model: string;
  memoryFolder: string;
  dreamInboxFolder: string;
  excludedFolders: string;
  maxFiles: number;
  maxSnippets: number;
  safeMode: boolean;
  autoReviewEnabled: boolean;
  dailyScheduleEnabled: boolean;
  orphanScheduleEnabled: boolean;
  monthlyScheduleEnabled: boolean;
  dailyTime: string;
  orphanTime: string;
  monthlyTime: string;
  lastDailyRun: string;
  lastOrphanRun: string;
  lastMonthlyRun: string;
}

interface CandidateNote {
  file: TFile;
  linkCount: number;
  incomingCount: number;
  score: number;
  snippets: string[];
  reasons: string[];
}

type CandidateBucket = "connect" | "hub" | "observe";

interface ReviewSession {
  cycle: ReviewCycle;
  candidates: CandidateNote[];
  packetPath: string;
  aiReview: string;
  generatedAt: string;
}

const DEFAULT_SETTINGS: MemoryConsolidationSettings = {
  apiKey: "",
  apiKeyEnabled: false,
  apiEndpoint: "https://api.openai.com/v1/chat/completions",
  overrideBaseUrl: false,
  model: "gpt-4.1-mini",
  memoryFolder: "memory",
  dreamInboxFolder: "memory/dream/inbox",
  excludedFolders: ".obsidian,.git,node_modules,memory/dream,tmp",
  maxFiles: 30,
  maxSnippets: 5,
  safeMode: true,
  autoReviewEnabled: false,
  dailyScheduleEnabled: false,
  orphanScheduleEnabled: false,
  monthlyScheduleEnabled: false,
  dailyTime: "03:30",
  orphanTime: "04:00",
  monthlyTime: "04:30",
  lastDailyRun: "",
  lastOrphanRun: "",
  lastMonthlyRun: "",
};

const SIGNAL_KEYWORDS = [
  "结论",
  "决定",
  "选择",
  "采用",
  "问题",
  "原因",
  "导致",
  "风险",
  "方案",
  "实现",
  "优化",
  "提升",
  "降低",
  "注意",
  "TODO",
  "待验证",
  "核心",
  "decision",
  "risk",
  "issue",
  "implementation",
];

export default class MemoryConsolidationGraphPlugin extends Plugin {
  settings!: MemoryConsolidationSettings;
  lastReviewSession: ReviewSession | null = null;

  async onload() {
    await this.loadSettings();
    this.registerView(REVIEW_VIEW_TYPE, (leaf) => new MemoryReviewView(leaf, this));

    this.addCommand({
      id: "generate-dream-review-packet",
      name: "Generate dream review packet",
      callback: () => this.generatePacket("daily"),
    });

    this.addCommand({
      id: "generate-orphan-triage-packet",
      name: "Generate orphan triage packet",
      callback: () => this.generatePacket("orphan"),
    });

    this.addCommand({
      id: "generate-monthly-prune-packet",
      name: "Generate monthly prune packet",
      callback: () => this.generatePacket("monthly"),
    });

    this.addCommand({
      id: "open-review-panel",
      name: "Open review panel",
      callback: () => this.openReviewPanel(),
    });

    this.addSettingTab(new MemoryConsolidationSettingTab(this.app, this));
    this.registerInterval(window.setInterval(() => void this.checkAutoReviewSchedule(), 60_000));
    window.setTimeout(() => void this.checkAutoReviewSchedule(), 15_000);
  }

  async onunload() {
    this.app.workspace.detachLeavesOfType(REVIEW_VIEW_TYPE);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async generatePacket(cycle: ReviewCycle) {
    const notice = new Notice("Memory Consolidation Graph: scanning vault...", 0);
    try {
      const candidates = await this.collectCandidates(cycle);
      const localPacket = this.renderLocalPacket(cycle, candidates);
      const aiReview = this.settings.apiKeyEnabled && this.settings.apiKey
        ? await this.requestAiReview(cycle, localPacket)
        : "";
      const output = this.renderFinalPacket(cycle, localPacket, aiReview);
      const outputPath = await this.writePacket(cycle, output);
      this.lastReviewSession = {
        cycle,
        candidates,
        packetPath: outputPath,
        aiReview,
        generatedAt: new Date().toISOString(),
      };
      await this.openReviewPanel();
      notice.hide();
      new Notice(`Memory packet created: ${outputPath}`, 8000);
    } catch (error) {
      notice.hide();
      console.error(error);
      new Notice(`Memory Consolidation Graph failed: ${String(error)}`, 10000);
    }
  }

  async checkAutoReviewSchedule(): Promise<void> {
    if (!this.settings.autoReviewEnabled) {
      return;
    }

    const now = new Date();
    if (this.settings.dailyScheduleEnabled && shouldRunDaily(now, this.settings.dailyTime, this.settings.lastDailyRun)) {
      await this.runScheduledCycle("daily");
    }
    if (this.settings.orphanScheduleEnabled && shouldRunWeekly(now, this.settings.orphanTime, this.settings.lastOrphanRun)) {
      await this.runScheduledCycle("orphan");
    }
    if (this.settings.monthlyScheduleEnabled && shouldRunMonthly(now, this.settings.monthlyTime, this.settings.lastMonthlyRun)) {
      await this.runScheduledCycle("monthly");
    }
  }

  async runScheduledCycle(cycle: ReviewCycle): Promise<void> {
    this.setLastRun(cycle, new Date().toISOString());
    await this.saveSettings();
    new Notice(`Memory Consolidation Graph: scheduled ${cycle} review started.`);
    await this.generatePacket(cycle);
  }

  setLastRun(cycle: ReviewCycle, value: string): void {
    if (cycle === "daily") {
      this.settings.lastDailyRun = value;
    } else if (cycle === "orphan") {
      this.settings.lastOrphanRun = value;
    } else {
      this.settings.lastMonthlyRun = value;
    }
  }

  async collectCandidates(cycle: ReviewCycle): Promise<CandidateNote[]> {
    const markdownFiles = this.app.vault
      .getMarkdownFiles()
      .filter((file) => this.shouldScanFile(file));

    const incomingCounts = await this.buildIncomingCounts(markdownFiles);
    const candidates: CandidateNote[] = [];

    for (const file of markdownFiles) {
      const text = await this.app.vault.cachedRead(file);
      const snippets = extractSnippets(text, this.settings.maxSnippets);
      const linkCount = extractWikilinks(text).length;
      const incomingCount = incomingCounts.get(file.path) ?? 0;
      const scoreParts = scoreFile(file, snippets, linkCount, incomingCount, cycle);

      if (cycle === "daily" && snippets.length === 0) {
        continue;
      }
      if (cycle === "orphan" && linkCount > 2) {
        continue;
      }
      if (scoreParts.score <= 0) {
        continue;
      }

      candidates.push({
        file,
        linkCount,
        incomingCount,
        snippets,
        score: scoreParts.score,
        reasons: scoreParts.reasons,
      });
    }

    return candidates
      .sort((left, right) => right.score - left.score || left.file.path.localeCompare(right.file.path))
      .slice(0, this.settings.maxFiles);
  }

  shouldScanFile(file: TFile): boolean {
    const excluded = this.settings.excludedFolders
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return !excluded.some((folder) => file.path === folder || file.path.startsWith(`${folder}/`));
  }

  async buildIncomingCounts(files: TFile[]): Promise<Map<string, number>> {
    const basenameToPath = new Map<string, string>();
    const pathNoExtToPath = new Map<string, string>();
    for (const file of files) {
      basenameToPath.set(file.basename.toLowerCase(), file.path);
      pathNoExtToPath.set(file.path.replace(/\.md$/i, "").toLowerCase(), file.path);
    }

    const counts = new Map<string, number>();
    for (const file of files) {
      counts.set(file.path, 0);
    }

    for (const file of files) {
      const text = await this.app.vault.cachedRead(file);
      for (const rawLink of extractWikilinks(text)) {
        const link = rawLink.split("#", 1)[0].trim().toLowerCase();
        const target = basenameToPath.get(link) ?? pathNoExtToPath.get(link);
        if (target && target !== file.path) {
          counts.set(target, (counts.get(target) ?? 0) + 1);
        }
      }
    }

    return counts;
  }

  renderLocalPacket(cycle: ReviewCycle, candidates: CandidateNote[]): string {
    const today = new Date().toISOString().slice(0, 10);
    const title = `# Memory Consolidation Packet - ${today}\n\nCycle: \`${cycle}\`\n\n`;
    const goal = renderCycleGoal(cycle, this.settings.safeMode);
    const sections = candidates.map((candidate, index) => {
      const snippets = candidate.snippets.length
        ? candidate.snippets.map((snippet) => `  - ${snippet}`).join("\n")
        : "  - No high-signal snippet extracted";
      return [
        `### ${index + 1}. \`${candidate.file.path}\``,
        "",
        `- Score: ${candidate.score}`,
        `- Outgoing / incoming links: ${candidate.linkCount} / ${candidate.incomingCount}`,
        `- Reasons: ${candidate.reasons.join(", ")}`,
        "- Candidate snippets:",
        snippets,
        "",
      ].join("\n");
    });

    return [
      title,
      goal,
      "## Candidate Notes",
      "",
      sections.length ? sections.join("\n") : "No candidates found.\n",
      "## Required Review Shape",
      "",
      "- 建议新增 Memory",
      "- 建议更新链接",
      "- 建议归入 Hub",
      "- 待确认",
      "- 不建议动作",
      "",
    ].join("\n");
  }

  async requestAiReview(cycle: ReviewCycle, localPacket: string): Promise<string> {
    const prompt = [
      "You are reviewing an Obsidian vault as a threshold-based memory consolidation graph.",
      "Do not maximize link count. Admit only stable, reusable, evidence-backed, atomic, linkable memories.",
      "Every important link must include a relationship reason.",
      "Use Chinese for the review output.",
      `Cycle: ${cycle}`,
      "",
      localPacket,
    ].join("\n");

    const response = await fetch(this.getApiEndpoint(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.settings.apiKey}`,
      },
      body: JSON.stringify({
        model: this.settings.model,
        messages: [
          {
            role: "system",
            content:
              "You are a careful Obsidian memory consolidation reviewer. Safe mode: recommend first, never claim files were modified.",
          },
          {
            role: "user",
            content: prompt,
          },
        ],
        temperature: 0.2,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`LLM request failed: ${response.status} ${errorText}`);
    }

    const data = await response.json();
    return data?.choices?.[0]?.message?.content ?? "";
  }

  getApiEndpoint(): string {
    if (this.settings.overrideBaseUrl) {
      return this.settings.apiEndpoint || DEFAULT_SETTINGS.apiEndpoint;
    }
    return DEFAULT_SETTINGS.apiEndpoint;
  }

  renderFinalPacket(cycle: ReviewCycle, localPacket: string, aiReview: string): string {
    const privacyNote = [
      "> Safe mode: this packet is a review artifact. It does not mean formal memory nodes were created.",
      "> If AI review is enabled, selected note excerpts were sent to the configured model endpoint.",
      "",
    ].join("\n");

    if (!aiReview) {
      return [
        privacyNote,
        localPacket,
        "## AI Review",
        "",
        "AI review was skipped because no API key is configured.",
        "",
      ].join("\n");
    }

    return [
      privacyNote,
      localPacket,
      "## AI Review",
      "",
      aiReview.trim(),
      "",
    ].join("\n");
  }

  async writePacket(cycle: ReviewCycle, content: string): Promise<string> {
    const folder = normalizePath(this.settings.dreamInboxFolder);
    await ensureFolder(this.app, folder);

    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\..+$/, "")
      .replace("T", "-");
    const path = normalizePath(`${folder}/${stamp}-${cycle}-memory-packet.md`);
    await this.app.vault.create(path, content);
    return path;
  }

  async openReviewPanel(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(REVIEW_VIEW_TYPE)[0];
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      const view = existing.view;
      if (view instanceof MemoryReviewView) {
        view.render();
      }
      return;
    }

    const leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: REVIEW_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  async recordReviewDecision(candidate: CandidateNote, action: ReviewAction): Promise<string> {
    const folder = normalizePath(`${this.settings.memoryFolder}/dream/review`);
    await ensureFolder(this.app, folder);

    const date = new Date().toISOString().slice(0, 10);
    const path = normalizePath(`${folder}/${date}-review-decisions.md`);
    const actionLabel = reviewActionLabel(action);
    const content = [
      `## ${new Date().toLocaleString()} - ${actionLabel}`,
      "",
      `- Source: [[${candidate.file.path.replace(/\.md$/i, "")}]]`,
      `- Path: \`${candidate.file.path}\``,
      `- Score: ${candidate.score}`,
      `- Links: outgoing ${candidate.linkCount}, incoming ${candidate.incomingCount}`,
      `- Reasons: ${candidate.reasons.join(", ")}`,
      "- Snippets:",
      ...candidate.snippets.map((snippet) => `  - ${snippet}`),
      "",
    ].join("\n");

    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.append(existing, content);
    } else {
      await this.app.vault.create(
        path,
        [
          `# Memory Review Decisions - ${date}`,
          "",
          "> Safe mode: these are review decisions only. They do not mean formal memory nodes were written.",
          "",
          content,
        ].join("\n"),
      );
    }
    return path;
  }
}

class MemoryReviewView extends ItemView {
  plugin: MemoryConsolidationGraphPlugin;

  constructor(leaf: WorkspaceLeaf, plugin: MemoryConsolidationGraphPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return REVIEW_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Memory Review";
  }

  getIcon(): string {
    return "network";
  }

  async onOpen(): Promise<void> {
    this.render();
  }

  render(): void {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass("mcg-review-view");

    const session = this.plugin.lastReviewSession;
    const header = container.createDiv({ cls: "mcg-review-header" });
    header.createEl("h2", { text: "Memory Review" });
    header.createEl("p", {
      text: "Dashboard for deciding what becomes durable memory, what should link to a hub, and what should stay under observation.",
    });

    const controls = container.createDiv({ cls: "mcg-review-controls" });
    this.addCycleButton(controls, "Dream", "daily");
    this.addCycleButton(controls, "Orphan", "orphan");
    this.addCycleButton(controls, "Monthly", "monthly");

    if (!session) {
      const empty = container.createDiv({ cls: "mcg-review-empty" });
      empty.createEl("h3", { text: "No review packet yet" });
      empty.createEl("p", {
        text: "Generate a dream, orphan, or monthly packet to start reviewing candidates here.",
      });
      return;
    }

    this.renderDashboard(container, session);

    if (session.aiReview) {
      const ai = container.createEl("details", { cls: "mcg-ai-review" });
      ai.createEl("summary", { text: "AI Review" });
      ai.createEl("pre", { text: session.aiReview });
    }

    this.renderQueue(container, session);
  }

  addCycleButton(container: HTMLElement, label: string, cycle: ReviewCycle): void {
    const button = container.createEl("button", { text: label, cls: "mcg-review-command" });
    button.addEventListener("click", () => {
      void this.plugin.generatePacket(cycle);
    });
  }

  renderDashboard(container: HTMLElement, session: ReviewSession): void {
    const buckets = summarizeBuckets(session.candidates);
    const dashboard = container.createDiv({ cls: "mcg-dashboard" });
    this.renderMetricCard(dashboard, "Review Queue", String(session.candidates.length), `Cycle: ${session.cycle}`);
    this.renderMetricCard(dashboard, "Connect Now", String(buckets.connect.length), "High-signal memory candidates");
    this.renderMetricCard(dashboard, "Hub / Observe", String(buckets.hub.length + buckets.observe.length), "Route before admitting");

    const meta = container.createDiv({ cls: "mcg-review-meta" });
    meta.createSpan({ text: `Packet: ${session.packetPath}` });
    meta.createSpan({ text: `Generated: ${new Date(session.generatedAt).toLocaleString()}` });
    meta.createSpan({ text: "Safe mode: decisions are recorded, formal memory is not written automatically." });
  }

  renderMetricCard(container: HTMLElement, label: string, value: string, hint: string): void {
    const card = container.createDiv({ cls: "mcg-metric-card" });
    card.createDiv({ text: label, cls: "mcg-metric-label" });
    card.createDiv({ text: value, cls: "mcg-metric-value" });
    card.createDiv({ text: hint, cls: "mcg-metric-hint" });
  }

  renderQueue(container: HTMLElement, session: ReviewSession): void {
    const buckets = summarizeBuckets(session.candidates);
    const queue = container.createDiv({ cls: "mcg-review-queue" });
    this.renderCandidateGroup(queue, "建议立即接入", "Stable, high-signal candidates that may deserve a memory draft.", buckets.connect);
    this.renderCandidateGroup(queue, "建议归入 Hub", "Useful context, but better routed through a topic hub first.", buckets.hub);
    this.renderCandidateGroup(queue, "建议观察", "Potentially useful, but not strong enough for durable memory yet.", buckets.observe);
  }

  renderCandidateGroup(
    container: HTMLElement,
    title: string,
    desc: string,
    candidates: CandidateNote[],
  ): void {
    const group = container.createDiv({ cls: "mcg-candidate-group" });
    const header = group.createDiv({ cls: "mcg-candidate-group-header" });
    header.createDiv({ text: `${title} · ${candidates.length}`, cls: "mcg-candidate-group-title" });
    header.createDiv({ text: desc, cls: "mcg-candidate-group-desc" });
    if (!candidates.length) {
      group.createDiv({ text: "No candidates in this group.", cls: "mcg-candidate-group-empty" });
      return;
    }
    const list = group.createDiv({ cls: "mcg-candidate-list" });
    candidates.forEach((candidate, index) => {
      this.renderCandidate(list, candidate, index + 1);
    });
  }

  renderCandidate(container: HTMLElement, candidate: CandidateNote, index: number): void {
    const bucket = classifyCandidate(candidate);
    const card = container.createDiv({ cls: "mcg-candidate-card" });
    const top = card.createDiv({ cls: "mcg-candidate-top" });
    const titleWrap = top.createDiv();
    titleWrap.createDiv({ text: `${index}. ${candidate.file.basename}`, cls: "mcg-candidate-title" });
    titleWrap.createDiv({ text: candidate.file.path, cls: "mcg-candidate-path" });
    const score = top.createDiv({ text: String(candidate.score), cls: "mcg-candidate-score" });
    score.setAttr("aria-label", "Candidate score");

    const stats = card.createDiv({ cls: "mcg-candidate-stats" });
    stats.createSpan({ text: `Out ${candidate.linkCount}` });
    stats.createSpan({ text: `In ${candidate.incomingCount}` });
    stats.createSpan({ text: candidate.reasons.join(" · ") });

    const decision = card.createDiv({ cls: `mcg-candidate-decision is-${bucket}` });
    decision.createDiv({ text: candidateBucketLabel(bucket), cls: "mcg-candidate-decision-title" });
    decision.createDiv({ text: candidateBucketReason(candidate, bucket), cls: "mcg-candidate-decision-text" });

    const snippets = card.createEl("ul", { cls: "mcg-candidate-snippets" });
    candidate.snippets.slice(0, 3).forEach((snippet) => {
      snippets.createEl("li", { text: snippet });
    });

    const actions = card.createDiv({ cls: "mcg-candidate-actions" });
    this.addActionButton(actions, candidate, "接入 Memory", "admit");
    this.addActionButton(actions, candidate, "补链接", "link");
    this.addActionButton(actions, candidate, "归入 Hub", "hub");
    this.addActionButton(actions, candidate, "观察", "observe");
    this.addActionButton(actions, candidate, "忽略", "ignore");

    const openButton = actions.createEl("button", { text: "打开原文", cls: "mcg-action-secondary" });
    openButton.addEventListener("click", () => {
      void this.app.workspace.getLeaf(true).openFile(candidate.file);
    });
  }

  addActionButton(
    container: HTMLElement,
    candidate: CandidateNote,
    label: string,
    action: ReviewAction,
  ): void {
    const button = container.createEl("button", {
      text: label,
      cls: action === "admit" ? "mcg-action-primary" : "mcg-action-secondary",
    });
    button.addEventListener("click", async () => {
      const path = await this.plugin.recordReviewDecision(candidate, action);
      new Notice(`Decision recorded: ${path}`, 5000);
      button.addClass("is-recorded");
    });
  }
}

async function ensureFolder(app: App, folder: string): Promise<void> {
  const parts = normalizePath(folder).split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await app.vault.adapter.exists(current))) {
      await app.vault.createFolder(current);
    }
  }
}

function extractWikilinks(text: string): string[] {
  const links: string[] = [];
  const regex = /\[\[([^\]]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const target = match[1].split("|", 1)[0].trim();
    if (target) {
      links.push(target);
    }
  }
  return links;
}

function extractSnippets(text: string, maxSnippets: number): string[] {
  const scored: Array<{ score: number; index: number; line: string }> = [];
  text
    .split("\n")
    .map((line) => line.trim())
    .forEach((line, index) => {
      if (line.length < 8 || line.startsWith("![](")) {
        return;
      }
      let score = 0;
      for (const keyword of SIGNAL_KEYWORDS) {
        if (line.includes(keyword)) {
          score += 2;
        }
      }
      if (/^#{1,4}\s/.test(line)) {
        score += 2;
      }
      if (/\d/.test(line)) {
        score += 1;
      }
      if (line.length >= 20 && line.length <= 220) {
        score += 1;
      }
      if (score > 0) {
        scored.push({ score, index, line: line.replace(/^#+\s*/, "") });
      }
    });

  const seen = new Set<string>();
  return scored
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((item) => item.line)
    .filter((line) => {
      if (seen.has(line)) {
        return false;
      }
      seen.add(line);
      return true;
    })
    .slice(0, maxSnippets);
}

function scoreFile(
  file: TFile,
  snippets: string[],
  linkCount: number,
  incomingCount: number,
  cycle: ReviewCycle,
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];

  if (file.path.startsWith("01-organized_docs/")) {
    score += 8;
    reasons.push("organized-docs+8");
  } else if (file.path.startsWith("00-notebookLM/")) {
    score += 6;
    reasons.push("notebooklm+6");
  } else {
    score += 2;
    reasons.push("general+2");
  }

  if (snippets.length > 0) {
    score += Math.min(snippets.length, 4);
    reasons.push(`signal-snippets+${Math.min(snippets.length, 4)}`);
  }

  if (cycle === "orphan") {
    if (linkCount === 0) {
      score += 3;
      reasons.push("outgoing-zero+3");
    }
    if (incomingCount === 0) {
      score += 3;
      reasons.push("incoming-zero+3");
    }
  }

  if (cycle === "monthly") {
    if (linkCount <= 1) {
      score += 3;
      reasons.push("low-link-memory-review+3");
    }
  }

  if (looksLikeBackup(file.path)) {
    score -= 10;
    reasons.push("backup-like-10");
  }

  return { score, reasons };
}

function looksLikeBackup(path: string): boolean {
  const lower = path.toLowerCase();
  return ["备份", "backup", "copy", "副本", "调整前", "补充前"].some((marker) =>
    lower.includes(marker),
  );
}

function reviewActionLabel(action: ReviewAction): string {
  const labels: Record<ReviewAction, string> = {
    admit: "接入 Memory",
    link: "补链接",
    hub: "归入 Hub",
    observe: "观察",
    ignore: "忽略",
  };
  return labels[action];
}

function classifyCandidate(candidate: CandidateNote): CandidateBucket {
  if (candidate.score >= 16 && candidate.snippets.length >= 2) {
    return "connect";
  }
  if (candidate.score >= 12) {
    return "hub";
  }
  return "observe";
}

function summarizeBuckets(candidates: CandidateNote[]): Record<CandidateBucket, CandidateNote[]> {
  return candidates.reduce<Record<CandidateBucket, CandidateNote[]>>(
    (groups, candidate) => {
      groups[classifyCandidate(candidate)].push(candidate);
      return groups;
    },
    { connect: [], hub: [], observe: [] },
  );
}

function candidateBucketLabel(bucket: CandidateBucket): string {
  if (bucket === "connect") {
    return "Suggested action: connect now";
  }
  if (bucket === "hub") {
    return "Suggested action: route through hub";
  }
  return "Suggested action: observe";
}

function candidateBucketReason(candidate: CandidateNote, bucket: CandidateBucket): string {
  if (bucket === "connect") {
    return `Score ${candidate.score} with ${candidate.snippets.length} evidence snippets. Review for memory admission or direct source linking.`;
  }
  if (bucket === "hub") {
    return `Score ${candidate.score}. It has useful signal, but should be grouped by topic before becoming durable memory.`;
  }
  return "Keep this as review material until the signal repeats or stronger evidence appears.";
}

function shouldRunDaily(now: Date, time: string, lastRun: string): boolean {
  if (!isPastScheduledTime(now, time)) {
    return false;
  }
  return dateKey(now) !== dateKey(parseDate(lastRun));
}

function shouldRunWeekly(now: Date, time: string, lastRun: string): boolean {
  if (now.getDay() !== 1 || !isPastScheduledTime(now, time)) {
    return false;
  }
  return weekKey(now) !== weekKey(parseDate(lastRun));
}

function shouldRunMonthly(now: Date, time: string, lastRun: string): boolean {
  if (now.getDate() !== 1 || !isPastScheduledTime(now, time)) {
    return false;
  }
  return monthKey(now) !== monthKey(parseDate(lastRun));
}

function isPastScheduledTime(now: Date, time: string): boolean {
  const [hour, minute] = parseTime(time);
  return now.getHours() > hour || (now.getHours() === hour && now.getMinutes() >= minute);
}

function parseTime(time: string): [number, number] {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) {
    return [3, 30];
  }
  return [
    Math.min(Math.max(Number.parseInt(match[1], 10), 0), 23),
    Math.min(Math.max(Number.parseInt(match[2], 10), 0), 59),
  ];
}

function parseDate(value: string): Date | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function dateKey(date: Date | null): string {
  if (!date) {
    return "";
  }
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function monthKey(date: Date | null): string {
  if (!date) {
    return "";
  }
  return `${date.getFullYear()}-${date.getMonth() + 1}`;
}

function weekKey(date: Date | null): string {
  if (!date) {
    return "";
  }
  const firstDay = new Date(date.getFullYear(), 0, 1);
  const days = Math.floor((date.getTime() - firstDay.getTime()) / 86_400_000);
  return `${date.getFullYear()}-${Math.floor((days + firstDay.getDay()) / 7)}`;
}

function nextRunDescription(cycle: ReviewCycle, time: string, enabled: boolean): string {
  if (!enabled) {
    return "Disabled";
  }
  if (cycle === "daily") {
    return `Next run: daily at ${time}`;
  }
  if (cycle === "orphan") {
    return `Next run: Monday at ${time}`;
  }
  return `Next run: monthly on day 1 at ${time}`;
}

function renderCycleGoal(cycle: ReviewCycle, safeMode: boolean): string {
  const safeModeText = safeMode
    ? "Safe mode is enabled: generate recommendations only. Do not write formal memory automatically."
    : "Safe mode is disabled in settings, but this MVP still writes review packets first.";

  if (cycle === "daily") {
    return [
      "## Goal",
      "",
      "Find recent high-signal material that may deserve formal long-term memory.",
      safeModeText,
      "",
    ].join("\n");
  }
  if (cycle === "orphan") {
    return [
      "## Goal",
      "",
      "Triage isolated or weakly connected notes into connect-now, hub-first, observe, or ignore/archive.",
      safeModeText,
      "",
    ].join("\n");
  }
  return [
    "## Goal",
    "",
    "Review the memory network for duplicate nodes, stale claims, weak links, and missing hubs.",
    safeModeText,
    "",
  ].join("\n");
}

class MemoryConsolidationSettingTab extends PluginSettingTab {
  plugin: MemoryConsolidationGraphPlugin;

  constructor(app: App, plugin: MemoryConsolidationGraphPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("mcg-settings");

    this.renderHero(containerEl);
    this.renderSchedule(containerEl);
    this.renderApiKeys(containerEl);
    this.renderVaultSettings(containerEl);
    this.renderSupport(containerEl);
  }

  renderHero(containerEl: HTMLElement): void {
    const hero = containerEl.createDiv({ cls: "mcg-hero" });
    hero.createEl("h2", { text: "Memory Consolidation Graph" });
    hero.createEl("p", {
      text:
        "Grow a threshold-based memory network with dream review, orphan triage, and explainable links.",
    });
  }

  renderModels(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: "Models", cls: "mcg-section-title" });
    const card = containerEl.createDiv({ cls: "mcg-card mcg-model-card" });
    const searchRow = card.createDiv({ cls: "mcg-search-row" });
    const modelInput = searchRow.createEl("input", {
      type: "text",
      placeholder: "Add or search model",
      cls: "mcg-search-input",
    });
    modelInput.value = this.plugin.settings.model;
    modelInput.addEventListener("change", async () => {
      this.plugin.settings.model = modelInput.value.trim() || DEFAULT_SETTINGS.model;
      await this.plugin.saveSettings();
      this.display();
    });

    const refreshButton = searchRow.createEl("button", {
      text: "↻",
      cls: "mcg-icon-button",
      attr: { "aria-label": "Refresh models" },
    });
    refreshButton.addEventListener("click", () => {
      new Notice("Model list refresh will be added after provider discovery.");
    });

    const models = [
      this.plugin.settings.model || DEFAULT_SETTINGS.model,
      "gpt-4.1",
      "gpt-4.1-mini",
      "gpt-4o-mini",
      "o4-mini",
      "deepseek-chat",
      "qwen-plus",
      "ollama/local",
    ];
    Array.from(new Set(models)).forEach((model) => {
      const row = card.createDiv({ cls: "mcg-model-row" });
      row.createSpan({ text: model, cls: "mcg-model-name" });
      const toggle = row.createEl("button", {
        cls: model === this.plugin.settings.model ? "mcg-toggle is-on" : "mcg-toggle",
        attr: {
          "aria-label": `Use ${model}`,
          "aria-pressed": String(model === this.plugin.settings.model),
        },
      });
      toggle.createSpan();
      toggle.addEventListener("click", async () => {
        this.plugin.settings.model = model;
        await this.plugin.saveSettings();
        this.display();
      });
    });
  }

  renderApiKeys(containerEl: HTMLElement): void {
    const section = containerEl.createDiv({ cls: "mcg-section" });
    const details = section.createEl("details", { cls: "mcg-details" });
    details.open = true;
    details.createEl("summary", { text: "Models & API Keys", cls: "mcg-summary" });

    this.renderModels(details);

    const openAiBlock = details.createDiv({ cls: "mcg-provider-block" });
    const openAiHeader = openAiBlock.createDiv({ cls: "mcg-provider-header" });
    const openAiText = openAiHeader.createDiv();
    openAiText.createDiv({ text: "OpenAI API Key", cls: "mcg-provider-title" });
    const openAiDesc = openAiText.createDiv({ cls: "mcg-provider-desc" });
    openAiDesc.appendText("You can put in ");
    openAiDesc.createEl("a", {
      text: "your OpenAI key",
      href: "https://platform.openai.com/api-keys",
    });
    openAiDesc.appendText(" to use OpenAI models at cost.");
    const openAiToggle = openAiHeader.createEl("button", {
      cls: this.plugin.settings.apiKeyEnabled ? "mcg-toggle is-on" : "mcg-toggle",
      attr: {
        "aria-label": "Enable OpenAI API key",
        "aria-pressed": String(this.plugin.settings.apiKeyEnabled),
      },
    });
    openAiToggle.createSpan();
    openAiToggle.addEventListener("click", async () => {
      this.plugin.settings.apiKeyEnabled = !this.plugin.settings.apiKeyEnabled;
      await this.plugin.saveSettings();
      this.display();
    });

    const keyWrap = openAiBlock.createDiv({ cls: "mcg-input-shell" });
    const keyInput = keyWrap.createEl("input", {
      type: "password",
      placeholder: "Enter your OpenAI API Key",
      cls: "mcg-full-input",
    });
    keyInput.value = this.plugin.settings.apiKey;
    keyInput.addEventListener("change", async () => {
      this.plugin.settings.apiKey = keyInput.value.trim();
      if (this.plugin.settings.apiKey) {
        this.plugin.settings.apiKeyEnabled = true;
      }
      await this.plugin.saveSettings();
      this.display();
    });

    const baseBlock = details.createDiv({ cls: "mcg-provider-block" });
    const baseHeader = baseBlock.createDiv({ cls: "mcg-provider-header" });
    const baseText = baseHeader.createDiv();
    baseText.createDiv({ text: "Override OpenAI Base URL", cls: "mcg-provider-title" });
    baseText.createDiv({
      text: "Change the base URL for OpenAI-compatible API requests.",
      cls: "mcg-provider-desc",
    });
    const baseToggle = baseHeader.createEl("button", {
      cls: this.plugin.settings.overrideBaseUrl ? "mcg-toggle is-on" : "mcg-toggle",
      attr: {
        "aria-label": "Override OpenAI base URL",
        "aria-pressed": String(this.plugin.settings.overrideBaseUrl),
      },
    });
    baseToggle.createSpan();
    baseToggle.addEventListener("click", async () => {
      this.plugin.settings.overrideBaseUrl = !this.plugin.settings.overrideBaseUrl;
      await this.plugin.saveSettings();
      this.display();
    });

    if (this.plugin.settings.overrideBaseUrl) {
      const endpointWrap = baseBlock.createDiv({ cls: "mcg-input-shell" });
      const endpointInput = endpointWrap.createEl("input", {
        type: "text",
        placeholder: DEFAULT_SETTINGS.apiEndpoint,
        cls: "mcg-full-input",
      });
      endpointInput.value = this.plugin.settings.apiEndpoint;
      endpointInput.addEventListener("change", async () => {
        this.plugin.settings.apiEndpoint = endpointInput.value.trim() || DEFAULT_SETTINGS.apiEndpoint;
        await this.plugin.saveSettings();
      });
    }

    const providers = [
      ["Anthropic API Key", "Claude support is planned."],
      ["Google API Key", "Gemini support is planned."],
      ["Local / Ollama", "Local provider support is planned."],
    ];
    for (const [title, desc] of providers) {
      const block = details.createDiv({ cls: "mcg-provider-block is-disabled" });
      const header = block.createDiv({ cls: "mcg-provider-header" });
      const text = header.createDiv();
      text.createDiv({ text: title, cls: "mcg-provider-title" });
      text.createDiv({ text: desc, cls: "mcg-provider-desc" });
      const toggle = header.createEl("button", {
        cls: "mcg-toggle",
        attr: { "aria-label": title, "aria-disabled": "true" },
      });
      toggle.createSpan();
      const inputShell = block.createDiv({ cls: "mcg-input-shell" });
      inputShell.createEl("input", {
        type: "password",
        placeholder: `Enter your ${title}`,
        cls: "mcg-full-input",
        attr: { disabled: "true" },
      });
    }
  }

  renderSchedule(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: "Auto Review Schedule", cls: "mcg-section-title" });
    const card = containerEl.createDiv({ cls: "mcg-schedule-card" });
    const top = card.createDiv({ cls: "mcg-schedule-top" });
    const title = top.createDiv();
    title.createDiv({ text: "Scheduled reviews", cls: "mcg-schedule-heading" });
    title.createDiv({
      text: "Manage periodic dream, orphan, and monthly review packets. Runs only while Obsidian is open.",
      cls: "mcg-schedule-desc",
    });
    const master = top.createEl("button", {
      cls: this.plugin.settings.autoReviewEnabled ? "mcg-toggle is-on" : "mcg-toggle",
      attr: {
        "aria-label": "Enable auto review schedule",
        "aria-pressed": String(this.plugin.settings.autoReviewEnabled),
      },
    });
    master.createSpan();
    master.addEventListener("click", async () => {
      this.plugin.settings.autoReviewEnabled = !this.plugin.settings.autoReviewEnabled;
      await this.plugin.saveSettings();
      this.display();
    });

    const search = card.createDiv({ cls: "mcg-schedule-search" });
    search.createSpan({ text: "⌕", cls: "mcg-schedule-search-icon" });
    search.createSpan({ text: "Search scheduled reviews", cls: "mcg-schedule-search-text" });

    card.createDiv({ text: "Current", cls: "mcg-schedule-current" });
    this.renderScheduleRow(card, {
      cycle: "daily",
      title: "Obsidian Memory Consolidation - Daily",
      enabled: this.plugin.settings.dailyScheduleEnabled,
      time: this.plugin.settings.dailyTime,
      lastRun: this.plugin.settings.lastDailyRun,
    });
    this.renderScheduleRow(card, {
      cycle: "orphan",
      title: "Obsidian Memory Consolidation - Weekly Links",
      enabled: this.plugin.settings.orphanScheduleEnabled,
      time: this.plugin.settings.orphanTime,
      lastRun: this.plugin.settings.lastOrphanRun,
    });
    this.renderScheduleRow(card, {
      cycle: "monthly",
      title: "Obsidian Memory Consolidation - Monthly Prune",
      enabled: this.plugin.settings.monthlyScheduleEnabled,
      time: this.plugin.settings.monthlyTime,
      lastRun: this.plugin.settings.lastMonthlyRun,
    });
  }

  renderScheduleRow(
    container: HTMLElement,
    item: { cycle: ReviewCycle; title: string; enabled: boolean; time: string; lastRun: string },
  ): void {
    const row = container.createDiv({ cls: item.enabled ? "mcg-schedule-row is-enabled" : "mcg-schedule-row" });
    const left = row.createDiv({ cls: "mcg-schedule-left" });
    const enable = left.createEl("button", {
      cls: item.enabled ? "mcg-schedule-dot is-on" : "mcg-schedule-dot",
      attr: {
        "aria-label": `Enable ${item.title}`,
        "aria-pressed": String(item.enabled),
      },
    });
    enable.addEventListener("click", async () => {
      this.setScheduleEnabled(item.cycle, !item.enabled);
      await this.plugin.saveSettings();
      this.display();
    });

    const text = left.createDiv({ cls: "mcg-schedule-text" });
    text.createDiv({ text: item.title, cls: "mcg-schedule-name" });
    const detail = text.createDiv({ cls: "mcg-schedule-detail" });
    detail.appendText(nextRunDescription(item.cycle, item.time, item.enabled));
    if (item.lastRun) {
      detail.appendText(` · Last run ${new Date(item.lastRun).toLocaleString()}`);
    }

    const actions = row.createDiv({ cls: "mcg-schedule-actions" });
    const run = actions.createEl("button", {
      text: "▷",
      cls: "mcg-schedule-icon",
      attr: { "aria-label": `Run ${item.title}` },
    });
    run.addEventListener("click", () => {
      void this.plugin.generatePacket(item.cycle);
    });
    const time = actions.createEl("input", {
      type: "time",
      cls: "mcg-schedule-time",
    });
    time.value = item.time;
    time.addEventListener("change", async () => {
      this.setScheduleTime(item.cycle, time.value || item.time);
      await this.plugin.saveSettings();
      this.display();
    });
  }

  setScheduleEnabled(cycle: ReviewCycle, enabled: boolean): void {
    if (cycle === "daily") {
      this.plugin.settings.dailyScheduleEnabled = enabled;
    } else if (cycle === "orphan") {
      this.plugin.settings.orphanScheduleEnabled = enabled;
    } else {
      this.plugin.settings.monthlyScheduleEnabled = enabled;
    }
  }

  setScheduleTime(cycle: ReviewCycle, time: string): void {
    if (cycle === "daily") {
      this.plugin.settings.dailyTime = time;
    } else if (cycle === "orphan") {
      this.plugin.settings.orphanTime = time;
    } else {
      this.plugin.settings.monthlyTime = time;
    }
  }

  renderVaultSettings(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: "Vault Review", cls: "mcg-section-title" });
    const card = containerEl.createDiv({ cls: "mcg-card" });

    new Setting(card)
      .setName("Memory folder")
      .addText((text) =>
        text.setValue(this.plugin.settings.memoryFolder).onChange(async (value) => {
          this.plugin.settings.memoryFolder = normalizePath(value.trim() || DEFAULT_SETTINGS.memoryFolder);
          await this.plugin.saveSettings();
        }),
      );

    new Setting(card)
      .setName("Dream inbox folder")
      .addText((text) =>
        text.setValue(this.plugin.settings.dreamInboxFolder).onChange(async (value) => {
          this.plugin.settings.dreamInboxFolder = normalizePath(
            value.trim() || DEFAULT_SETTINGS.dreamInboxFolder,
          );
          await this.plugin.saveSettings();
        }),
      );

    new Setting(card)
      .setName("Excluded folders")
      .setDesc("Comma-separated vault-relative folder paths.")
      .addTextArea((text) =>
        text.setValue(this.plugin.settings.excludedFolders).onChange(async (value) => {
          this.plugin.settings.excludedFolders = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(card)
      .setName("Max files")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.maxFiles)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          this.plugin.settings.maxFiles = Number.isFinite(parsed) ? parsed : DEFAULT_SETTINGS.maxFiles;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(card)
      .setName("Max snippets per file")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.maxSnippets)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          this.plugin.settings.maxSnippets = Number.isFinite(parsed)
            ? parsed
            : DEFAULT_SETTINGS.maxSnippets;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(card)
      .setName("Safe mode")
      .setDesc("Keep enabled for public use: commands create review packets and do not directly modify formal memory.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.safeMode).onChange(async (value) => {
          this.plugin.settings.safeMode = value;
          await this.plugin.saveSettings();
        }),
      );
   }

  renderSupport(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: "Support & Connect", cls: "mcg-section-title" });
    const card = containerEl.createDiv({ cls: "mcg-support-card" });
    const intro = card.createDiv({ cls: "mcg-support-intro" });
    intro.createDiv({ text: "Support the project", cls: "mcg-support-title" });
    intro.createDiv({
      text: "If Memory Consolidation Graph helps your knowledge work, you can buy me a coffee or add me on WeChat to discuss PKM, AI agents, and memory-network design.",
      cls: "mcg-support-desc",
    });

    const grid = card.createDiv({ cls: "mcg-support-grid" });
    this.renderSupportImage(
      grid,
      "Buy me a coffee",
      "assets/buy-me-a-coffee.jpg",
    );
    this.renderSupportImage(
      grid,
      "Add me on WeChat",
      "assets/wechat.jpg",
    );
  }

  renderSupportImage(container: HTMLElement, title: string, path: string): void {
    const item = container.createDiv({ cls: "mcg-support-item" });
    item.createDiv({ text: title, cls: "mcg-support-item-title" });
    const pluginDir = this.plugin.manifest.dir ?? `.obsidian/plugins/${this.plugin.manifest.id}`;
    const imagePath = normalizePath(`${pluginDir}/${path}`);
    const image = item.createEl("img", {
      cls: "mcg-support-image",
      attr: {
        alt: title,
      },
    });
    this.app.vault.adapter.exists(imagePath).then((exists) => {
      if (exists) {
        image.setAttr("src", this.app.vault.adapter.getResourcePath(imagePath));
      } else {
        image.remove();
        item.createDiv({
          text: `Image not found: ${imagePath}`,
          cls: "mcg-support-missing",
        });
      }
    });
  }
}
