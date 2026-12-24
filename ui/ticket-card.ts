/**
 * Iframe bridge + renderer for the Autotask ticket card (MCP Apps, SEP-1865).
 *
 * Runs inside the host's sandboxed iframe. Uses the official MCP Apps client
 * (`App`) to receive the tool result from the host and to call
 * autotask_create_ticket_note back (the "Add note" round-trip).
 *
 * The server attaches a normalized `_card` payload to
 * autotask_get_ticket_details results (see src/handlers/card.builder.ts) so
 * this renderer never needs to resolve picklist IDs or entity names itself.
 *
 * Rendering uses DOM construction (no innerHTML) — ticket titles and notes
 * are untrusted PSA data, so text only ever lands in text nodes.
 *
 * Branding: the card is neutral by default (this is a published server) and
 * applies an injected `window.__BRAND__` override — set by the server from
 * MCP_BRAND_* env vars at serve time, or by a gateway per-org — so the same
 * card can render in any operator's brand.
 */
import { App } from "@modelcontextprotocol/ext-apps";
import { writeOutcome, type WriteOutcome } from "../src/utils/write-outcome.js";

interface Brand {
  name?: string;
  logoUrl?: string;
  primaryColor?: string;
  accentColor?: string;
  bg?: string;
  text?: string;
}
declare global {
  interface Window {
    __BRAND__?: Brand;
  }
}

/** Mirror of TicketCard in src/handlers/card.builder.ts — keep in sync. */
interface TicketCard {
  id: number;
  ticketNumber: string;
  title: string;
  status?: string;
  priority?: string;
  company?: string;
  assignedTo?: string;
  queue?: string;
  createDate?: string;
  dueDateTime?: string;
  estimatedHours?: number;
  contact?: string;
  description?: string;
  resolution?: string;
  completedDate?: string;
  contract?: string;
  hoursWorked?: number;
  notes: CardNote[];
  hiddenNotes?: number;
  timeEntries?: CardTimeEntry[];
  timeEntryCount?: number;
  timeEntriesUnavailable?: boolean;
  timeEntriesPartial?: boolean;
  noteDefaults?: { noteType: number; publish: number };
}

/** Mirror of CardNote in src/handlers/card.builder.ts — keep in sync. */
interface CardNote {
  title?: string;
  description: string;
  createdAt?: string;
  author?: string;
}

/** Mirror of CardTimeEntry in src/handlers/card.builder.ts — keep in sync. */
interface CardTimeEntry {
  dateWorked?: string;
  resource?: string;
  hoursWorked: number;
  summary: string;
}

const brand: Brand = window.__BRAND__ ?? {};
// No brand injected → no brand identity rendered (neutral default).
const brandName = brand.name ?? "";

// Apply any injected brand overrides onto the CSS custom properties.
function applyBrand(): void {
  const root = document.documentElement.style;
  if (brand.primaryColor) root.setProperty("--brand-primary", brand.primaryColor);
  if (brand.accentColor) root.setProperty("--brand-accent", brand.accentColor);
  if (brand.bg) root.setProperty("--brand-bg", brand.bg);
  if (brand.text) root.setProperty("--brand-text", brand.text);
}

const app = new App({ name: "Autotask Ticket Card", version: "1.0.0" });
let current: TicketCard | null = null;

/** Create an element with a class and (safe, text-node) children. */
function el(
  tag: string,
  className = "",
  ...children: Array<Node | string | null>
): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children) {
    if (child == null) continue;
    node.append(child); // strings become text nodes — never parsed as HTML
  }
  return node;
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function field(label: string, value: string | undefined, withDot = false): HTMLElement | null {
  if (!value) return null;
  const valueEl = el("div", withDot ? "field__value sla" : "field__value");
  if (withDot) valueEl.append(el("span", "dot"));
  valueEl.append(value);
  return el("div", "field", el("div", "field__label", label), valueEl);
}

function badge(text: string | undefined, cls: string): HTMLElement | null {
  return text ? el("span", `badge ${cls}`, text) : null;
}

function fmtDay(iso: string): string {
  // dateWorked is a date at midnight UTC: show the calendar day, not a local time.
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

function fmtHours(h: number): string {
  return `${Math.round(h * 100) / 100} h`;
}

function noteEl(n: CardNote): HTMLElement {
  const meta = [n.createdAt ? fmtDate(n.createdAt) : "", n.author ?? ""].filter(Boolean).join(" · ");
  return el(
    "div",
    "note",
    meta ? el("span", "note__meta", meta) : null,
    el(
      "div",
      "note__text",
      n.title ? el("span", "note__title", `${n.title}: `) : null,
      n.description,
    ),
  );
}

function entryEl(e: CardTimeEntry): HTMLElement {
  const meta = [e.dateWorked ? fmtDay(e.dateWorked) : "", e.resource ?? "", fmtHours(e.hoursWorked)]
    .filter(Boolean)
    .join(" · ");
  return el(
    "div",
    "entry",
    el("span", "note__meta", meta),
    el("div", "note__text", e.summary || "(no summary)"),
  );
}

function textSection(heading: string, text: string | undefined): HTMLElement | null {
  if (!text) return null;
  return el("div", "section", el("div", "notes__h", heading), el("div", "desc__text", text));
}

function hoursField(t: TicketCard): HTMLElement | null {
  if (t.hoursWorked == null && t.estimatedHours == null) return null;
  // Logged hours unknown (lookup failed): show only the estimate, no bar.
  if (t.hoursWorked == null) {
    return field("Hours", `Logged unknown · est. ${fmtHours(t.estimatedHours!)}`);
  }
  const worked = t.hoursWorked;
  const logged = `${t.timeEntriesPartial ? "at least " : ""}${fmtHours(worked)}`;
  const label = t.estimatedHours != null ? `${logged} of ${fmtHours(t.estimatedHours)}` : logged;
  const f = field("Hours", label)!;
  if (t.estimatedHours != null && t.estimatedHours > 0) {
    const fill = el("div", "hours__fill");
    fill.style.width = `${Math.min(100, Math.round((worked / t.estimatedHours) * 100))}%`;
    f.append(el("div", "hours", fill));
  }
  return f;
}

function timeSection(t: TicketCard): HTMLElement {
  if (t.timeEntriesUnavailable) {
    return el("div", "section", el("div", "notes__h", "Time entries"),
      el("div", "notes__hidden", "Couldn't read the time entries."));
  }
  const entries = t.timeEntries ?? [];
  const count = t.timeEntryCount ?? entries.length;
  const heading = t.timeEntriesPartial
    ? `Time entries (${count}+, some may be missing)`
    : `Time entries (${count}${entries.length < count ? `, newest ${entries.length}` : ""})`;
  const section = el("div", "section", el("div", "notes__h", heading));
  if (entries.length === 0) section.append(el("div", "notes__hidden", "No time logged yet."));
  for (const e of entries) section.append(entryEl(e));
  return section;
}

function render(t: TicketCard): void {
  current = t;

  // Empty when no brand is injected — the span still occupies the flex slot
  // so the ticket number stays right-aligned.
  const brandId = el("span", "brandid");
  if (brand.logoUrl) {
    const logo = document.createElement("img");
    logo.src = brand.logoUrl;
    logo.alt = brandName || "logo";
    logo.style.display = "inline-block";
    brandId.append(logo);
  }
  if (brandName) brandId.append(el("span", "brand", brandName));

  const notesSection = el("div", "notes", el("div", "notes__h", `Recent notes (${t.notes.length})`));
  if (t.notes.length === 0) notesSection.append(el("div", "notes__hidden", "No notes from people yet."));
  for (const n of t.notes) notesSection.append(noteEl(n));
  if (t.hiddenNotes) {
    notesSection.append(
      el("div", "notes__hidden", `${t.hiddenNotes} automatic workflow and system note${t.hiddenNotes === 1 ? "" : "s"} hidden`),
    );
  }

  if (t.noteDefaults) {
    const input = document.createElement("input");
    input.id = "note-input";
    input.type = "text";
    input.placeholder = "Add an internal note to this ticket…";
    const btn = el("button", "btn", "Add note") as HTMLButtonElement;
    btn.id = "note-btn";
    const status = el("div", "addnote__status");
    status.setAttribute("role", "status");

    const submit = async () => {
      const description = input.value.trim();
      if (!description || !current?.noteDefaults || btn.disabled) return;
      btn.disabled = true;
      btn.textContent = "Adding…";
      status.textContent = "";
      let outcome: WriteOutcome = "unknown";
      try {
        // The server resolved tenant-safe (internal-visibility) picklist
        // defaults into noteDefaults; the card never guesses IDs itself.
        const result = await app.callServerTool({
          name: "autotask_create_ticket_note",
          arguments: {
            ticketId: current.id,
            description,
            noteType: current.noteDefaults.noteType,
            publish: current.noteDefaults.publish,
          },
        });
        outcome = writeOutcome(result);
      } catch {
        /* no reply: the outcome stays unknown */
      }
      if (outcome === "done") {
        // The note tool returns the created note ID, not the ticket — add the
        // note here and re-render. Newest first, like the notes the server sends.
        current.notes = [{ description, createdAt: new Date().toISOString() }, ...current.notes];
        render(current);
        return;
      }
      // The typed text stays in the box in every other case.
      if (outcome === "pending") {
        // The button stays off: another click would ask for a second approval.
        input.readOnly = true;
        btn.textContent = "Approval requested";
        status.textContent = "The note is not on the ticket until an administrator approves it.";
        return;
      }
      btn.disabled = false;
      btn.textContent = "Add note";
      status.textContent =
        outcome === "needs_confirmation"
          ? "Not added. This change has to be confirmed in the chat: ask Claude to add the note."
          : outcome === "not_done"
            ? "Not added. Nothing was sent to Autotask."
            : "Could not confirm the note was added. Check the ticket in Autotask before trying again.";
    };
    btn.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
    notesSection.append(el("div", "addnote", input, btn), status);
  }

  const body = el(
    "div",
    "card__body",
    el("div", "brandrow", brandId, el("span", "ticketno", `${t.ticketNumber} · Autotask PSA`)),
    el("h1", "", t.title),
    el("div", "badges", badge(t.status, "badge--status"), badge(t.priority, "badge--prio")),
    el(
      "div",
      "grid",
      field("Company", t.company),
      field("Contact", t.contact),
      field("Assigned", t.assignedTo ?? "Unassigned"),
      field("Queue", t.queue, true),
      field("Created", t.createDate && fmtDate(t.createDate)),
      field("Due", t.dueDateTime && fmtDate(t.dueDateTime)),
      field("Completed", t.completedDate && fmtDate(t.completedDate)),
      field("Contract", t.contract),
      hoursField(t),
    ),
    textSection("Description", t.description),
    textSection("Resolution", t.resolution),
    timeSection(t),
    notesSection,
  );

  const root = document.getElementById("root")!;
  root.replaceChildren(el("div", "card", el("div", "card__bar"), body));
}

// autotask-mcp wraps tool results as { message, data } and attaches the
// normalized card to ticket-details results as data._card.
function extractCard(obj: unknown): TicketCard | null {
  const o = obj as { data?: { _card?: TicketCard } };
  const card = o?.data?._card;
  return card && typeof card.id === "number" && card.ticketNumber ? card : null;
}

applyBrand();

// Must be set before connect() so the initial tool-result isn't missed.
app.ontoolresult = (result: { content?: Array<{ type: string; text?: string }> }) => {
  const payload = (result.content ?? []).find((c) => c.type === "text");
  if (!payload?.text) return;
  try {
    const card = extractCard(JSON.parse(payload.text));
    if (card) render(card);
  } catch {
    /* ignore malformed payloads */
  }
};

app.connect();
