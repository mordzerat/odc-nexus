/**
 * @file renderer-ui.ts — Shared interface helpers: icons, buttons, toasts, the choice dialog,
 * remembered layout choices, and the draggable right side panel.
 */

/** SVG namespace for icons and the flow diagram. */
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Tone of a toast or a badge. */
type Tone = 'info' | 'ok' | 'warn' | 'err';

/** A button offered inside a toast. */
interface ToastAction { label: string; run: () => void }

/** Options of mkBtn. */
interface BtnOpts { icon?: string; cls?: string; title?: string; id?: string; disabled?: boolean; click?: () => void }


/**
 * @sps renderer.icon
 * @what Build an icon from the page's SVG sprite.
 * @params {string} name - Symbol name without its `i-` prefix.
 * @params {string} [cls] - Extra class.
 * @sideEffects Creates detached DOM elements.
 * @returns {SVGSVGElement} The icon.
 */
function icon(name: string, cls = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', ('ico ' + cls).trim());
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.appendChild(use);
  return svg;
}


/**
 * @sps renderer.mkBtn
 * @what Build a button with an optional icon. A button without a label is an icon button named by its tooltip.
 * @params {string} label - Visible text ('' = icon only).
 * @params {BtnOpts} [o] - Icon, classes, tooltip, id, disabled state and click handler.
 * @sideEffects Creates a detached DOM element.
 * @returns {HTMLButtonElement} The button.
 */
function mkBtn(label: string, o: BtnOpts = {}): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = o.cls ?? (label ? '' : 'icon-btn');
  if (o.id) b.id = o.id;
  if (o.icon) b.appendChild(icon(o.icon));
  if (label) b.appendChild(mkEl('span', '', label));
  if (o.title) b.title = o.title;
  if (!label && o.title) b.setAttribute('aria-label', o.title);
  b.disabled = !!o.disabled;
  if (o.click) b.addEventListener('click', o.click);
  return b;
}


/**
 * @sps renderer.mkPill
 * @what Build a small coloured status label.
 * @params {string} text - Label.
 * @params {string} tone - Colour class suffix (ok, warn, err, run, mute, info).
 * @sideEffects Creates a detached DOM element.
 * @returns {HTMLElement} The label.
 */
function mkPill(text: string, tone: string): HTMLElement {
  return mkEl('span', 'pill pill-' + tone, text);
}


/**
 * @sps renderer.emptyState
 * @what Build the friendly placeholder of a panel that has nothing to show yet.
 * @params {string} iconName - Icon.
 * @params {string} title - What is missing.
 * @params {string} text - What the panel is good for or what to do.
 * @params {HTMLElement[]} [actions] - Buttons that solve it.
 * @sideEffects Creates detached DOM elements.
 * @returns {HTMLElement} The placeholder.
 */
function emptyState(iconName: string, title: string, text: string, actions: HTMLElement[] = []): HTMLElement {
  const box = mkEl('div', 'empty');
  box.append(icon(iconName), mkEl('h4', '', title), mkEl('p', 'muted', text));
  if (actions.length) { const row = mkEl('div', 'empty-actions'); row.append(...actions); box.appendChild(row); }
  return box;
}


/**
 * @sps renderer.openFolderBtn
 * @what Build the "Open project folder" button used by every panel that needs a project.
 * @params none
 * @sideEffects Creates a detached DOM element; a click opens the folder dialog.
 * @returns {HTMLButtonElement} The button.
 */
function openFolderBtn(): HTMLButtonElement {
  return mkBtn('Open project folder', { icon: 'folder', cls: 'primary', click: () => { void openWorkspaceClicked(); } });
}


/**
 * @sps renderer.clearToast
 * @what Take a message off the screen, because what it was about is settled.
 * @params {string} about - What it was about.
 * @sideEffects Mutates the DOM (#toasts).
 * @returns {void}
 */
function clearToast(about: string): void {
  for (const t of Array.from($('toasts').children)) if ((t as HTMLElement).dataset.about === about) t.remove();
}


/**
 * @sps renderer.toast
 * @what Show a short message in the corner. The same text is not shown twice, a newer message about the same thing takes the place of the older one, and at most three are visible. Messages with a button or a problem stay longer.
 * @params {string} text - The message.
 * @params {Tone} [tone] - Colour.
 * @params {ToastAction} [action] - A button that solves or shows it.
 * @params {string} [about] - What it is about.
 * @sideEffects Mutates the DOM (#toasts); removes the message after a few seconds.
 * @returns {void}
 */
function toast(text: string, tone: Tone = 'info', action?: ToastAction, about = text): void {
  const host = $('toasts');
  clearToast(about);
  while (host.children.length > 2) host.firstElementChild?.remove();
  const box = mkEl('div', 'toast toast-' + tone);
  box.dataset.about = about;
  box.append(icon(tone === 'ok' ? 'check' : tone === 'info' ? 'info' : 'warn'), mkEl('span', 'toast-text', text));
  if (action) box.appendChild(mkBtn(action.label, { cls: 'toast-action', click: () => { box.remove(); action.run(); } }));
  box.appendChild(mkBtn('', { icon: 'x', title: 'Dismiss', click: () => box.remove() }));
  host.appendChild(box);
  window.setTimeout(() => box.remove(), action || tone === 'warn' || tone === 'err' ? 12000 : 4000);
}


/**
 * @sps renderer.tell
 * @what Tell the owner that something could not be done or needs attention: as a toast where the eye is, and as a system line in the open chat where it stays readable.
 * @params {string} text - The message, without a prefix.
 * @params {Tone} [tone] - Colour of the toast.
 * @params {ToastAction} [action] - A button that solves it.
 * @sideEffects Mutates the DOM and the open chat's transcript.
 * @returns {void}
 */
function tell(text: string, tone: Tone = 'warn', action?: ToastAction): void {
  appendMessage(state.activeChat ?? -1, 'system', '[nexus] ' + text);
  toast(text, tone, action);
}


/**
 * @sps renderer.needFolder
 * @what Tell the owner that a project folder has to be opened first, with the button to do it.
 * @params {string} [why] - What needs the folder.
 * @sideEffects As tell.
 * @returns {void}
 */
function needFolder(why = ''): void {
  tell('open a workspace first' + (why ? ': ' + why : '') + '.', 'warn', { label: 'Open folder', run: () => { void openWorkspaceClicked(); } });
}


/**
 * @sps renderer.choose
 * @what Ask the owner to pick one of a few answers in a dialog.
 * @params {string} title - The question.
 * @params {string} text - What each answer means.
 * @params {Array<{label: string, value: string, primary?: boolean}>} options - The answers.
 * @sideEffects Opens a modal dialog (#choice).
 * @returns {Promise<string | null>} The chosen value; null when it was closed.
 */
function choose(title: string, text: string, options: Array<{ label: string; value: string; primary?: boolean }>): Promise<string | null> {
  const box = $('choice') as HTMLDialogElement;
  return new Promise((resolve) => {
    let answer: string | null = null;
    box.textContent = '';
    box.append(mkEl('h3', '', title), mkEl('p', 'muted', text));
    const row = mkEl('div', 'choice-row');
    for (const o of options) row.appendChild(mkBtn(o.label, { cls: o.primary ? 'primary' : '', click: () => { answer = o.value; box.close(); } }));
    row.appendChild(mkBtn('Cancel', { cls: 'quiet', click: () => box.close() }));
    box.appendChild(row);
    box.addEventListener('close', () => resolve(answer), { once: true });
    box.showModal();
  });
}


/**
 * @sps renderer.remembered
 * @what Read a layout choice kept from the last time (panel width, open groups).
 * @params {string} key - Its name.
 * @params {string} fallback - Value when nothing is kept.
 * @sideEffects none
 * @returns {string} The value.
 */
function remembered(key: string, fallback: string): string {
  try { return window.localStorage.getItem('nexus.' + key) ?? fallback; } catch { return fallback; }
}


/**
 * @sps renderer.remember
 * @what Keep a layout choice for the next start (in the app's own profile folder).
 * @params {string} key - Its name.
 * @params {string | null} value - The value; null forgets it.
 * @sideEffects Writes to the window's local storage.
 * @returns {void}
 */
function remember(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem('nexus.' + key);
    else window.localStorage.setItem('nexus.' + key, value);
  } catch { /* without storage the choice lasts until the window closes */ }
}


/**
 * @sps renderer.wireGroups
 * @what Make every collapsible group with an id remember whether it was open.
 * @params none
 * @sideEffects Sets the open state of the page's details elements; registers listeners.
 * @returns {void}
 */
function wireGroups(): void {
  for (const d of Array.from(document.querySelectorAll('details.group[id]')) as HTMLDetailsElement[]) {
    d.open = remembered('group.' + d.id, d.open ? '1' : '0') === '1';
    d.addEventListener('toggle', () => remember('group.' + d.id, d.open ? '1' : '0'));
  }
}


/** Width of the right side panel: narrowest, widest, and as shipped. */
const RAIL = { min: 290, max: 620, start: 340 };


/**
 * @sps renderer.setRailWidth
 * @what Set the width of the right side panel, leaving the middle at least 420 pixels.
 * @params {number} px - Wanted width.
 * @sideEffects Mutates the page's --rail property.
 * @returns {number} The width used.
 */
function setRailWidth(px: number): number {
  const room = window.innerWidth - $('left-rail').offsetWidth - 420;
  const w = Math.round(Math.max(RAIL.min, Math.min(px, RAIL.max, Math.max(room, RAIL.min))));
  document.documentElement.style.setProperty('--rail', w + 'px');
  return w;
}


/**
 * @sps renderer.wireRailResize
 * @what Make the right side panel resizable: drag its left edge, use the arrow keys on it, or double-click to reset. The width is remembered.
 * @params none
 * @sideEffects Registers listeners; sets the width; writes the layout choice.
 * @returns {void}
 */
function wireRailResize(): void {
  const bar = $('rail-split');
  let dragging = false;
  let width = setRailWidth(Number(remembered('rail', String(RAIL.start))) || RAIL.start);
  bar.addEventListener('pointerdown', (e: PointerEvent) => { dragging = true; bar.setPointerCapture(e.pointerId); bar.classList.add('dragging'); e.preventDefault(); });
  bar.addEventListener('pointermove', (e: PointerEvent) => { if (dragging) width = setRailWidth(window.innerWidth - e.clientX); });
  bar.addEventListener('pointerup', () => { dragging = false; bar.classList.remove('dragging'); remember('rail', String(width)); });
  bar.addEventListener('dblclick', () => { width = setRailWidth(RAIL.start); remember('rail', null); });
  bar.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    width = setRailWidth(width + (e.key === 'ArrowLeft' ? 20 : -20));
    remember('rail', String(width));
  });
  window.addEventListener('resize', () => { setRailWidth(width); autoFitTree(); });
}


/**
 * @sps renderer.webLink
 * @what Build a link to a web page. The site stands next to a link whose text does not name it: an agent wrote the text, so it must not hide where a click goes.
 * @params {string} text - Text of the link.
 * @params {string} href - The address.
 * @sideEffects Creates detached DOM elements; a click opens the page in the owner's browser.
 * @returns {DocumentFragment} The link.
 */
function webLink(text: string, href: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const a = mkEl('a', 'web-link', text) as HTMLAnchorElement;
  a.href = href;
  a.title = href;
  a.addEventListener('click', (e: Event) => { e.preventDefault(); void window.nexus.openLink(href).then((r) => { if (!r.ok) toast(r.error ?? 'That page could not be opened.', 'warn'); }); });
  frag.append(a);
  const site = a.hostname.replace(/^www\./, '');
  if (site && !text.toLowerCase().includes(site)) frag.append(mkEl('span', 'web-site', ` (${site})`));
  return frag;
}

/**
 * @sps renderer.inlineNodes
 * @what Build the page elements of one line of formatted text (bold, italic, code, links, plain).
 * @params {InlineTokLite[]} toks - Tokens of the line.
 * @sideEffects Creates detached DOM elements.
 * @returns {DocumentFragment} The elements.
 */
function inlineNodes(toks: InlineTokLite[]): DocumentFragment {
  const frag = document.createDocumentFragment();
  for (const tok of toks) frag.append(tok.t === 'a' ? webLink(tok.x, tok.href ?? tok.x) : tok.t === 'b' ? mkEl('strong', '', tok.x) : tok.t === 'i' ? mkEl('em', '', tok.x) : tok.t === 'c' ? mkEl('code', '', tok.x) : tok.x);
  return frag;
}


/**
 * @sps renderer.renderNoteBlocks
 * @what Show formatted text (core/notes blocks: headings, paragraphs, lists, code, tables, rules). Built from tokens, never from HTML, so that no text can act as markup.
 * @params {NoteBlockLite[]} blocks - Parsed blocks.
 * @params {HTMLElement} parent - Container to fill.
 * @sideEffects Appends DOM elements to the container.
 * @returns {void}
 */
function renderNoteBlocks(blocks: NoteBlockLite[], parent: HTMLElement): void {
  for (const b of blocks) {
    if (b.kind === 'code') parent.appendChild(mkEl('pre', '', b.text ?? ''));
    else if (b.kind === 'hr') parent.appendChild(document.createElement('hr'));
    else if (b.kind === 'h') {
      const h = document.createElement('h' + (b.level ?? 2));
      h.appendChild(inlineNodes(b.lines?.[0] ?? []));
      parent.appendChild(h);
    } else if (b.kind === 'ul' || b.kind === 'ol') {
      const list = document.createElement(b.kind);
      if (b.kind === 'ol' && b.start !== undefined) (list as HTMLOListElement).start = b.start;
      (b.items ?? []).forEach((item, i) => {
        const li = document.createElement('li');
        const depth = b.depth?.[i] ?? 0;
        if (depth) li.style.marginLeft = depth * 16 + 'px';
        li.appendChild(inlineNodes(item));
        list.appendChild(li);
      });
      parent.appendChild(list);
    } else if (b.kind === 'table') {
      const table = document.createElement('table');
      (b.rows ?? []).forEach((cells, i) => {
        const tr = table.insertRow();
        for (const cell of cells) { const td = document.createElement(i ? 'td' : 'th'); td.appendChild(inlineNodes(cell)); tr.appendChild(td); }
      });
      const wrap = mkEl('div', 'table-wrap');
      wrap.appendChild(table);
      parent.appendChild(wrap);
    } else {
      const p = document.createElement('p');
      (b.lines ?? []).forEach((line, i) => { if (i) p.appendChild(document.createElement('br')); p.appendChild(inlineNodes(line)); });
      parent.appendChild(p);
    }
  }
}


/**
 * @sps renderer.fillSelect
 * @what Fill a list with options and choose one of them.
 * @params {string} id - Element id of the list.
 * @params {Array<[string, string]>} options - Value and text of each option.
 * @params {string} value - The value to choose.
 * @sideEffects Mutates the DOM.
 * @returns {HTMLSelectElement} The list.
 */
function fillSelect(id: string, options: Array<[string, string]>, value: string): HTMLSelectElement {
  const sel = $(id) as HTMLSelectElement;
  sel.replaceChildren(...options.map(([v, text]) => { const o = document.createElement('option'); o.value = v; o.textContent = text; return o; }));
  sel.value = value;
  return sel;
}


/**
 * @sps renderer.mkSwitch
 * @what Build an on/off switch.
 * @params {string} label - Text beside it.
 * @params {boolean} on - Whether it is on.
 * @params {string} tip - Tooltip.
 * @params {(on: boolean) => void} change - Called when the owner switches it.
 * @sideEffects Creates a detached DOM element.
 * @returns {HTMLElement} The switch.
 */
function mkSwitch(label: string, on: boolean, tip: string, change: (on: boolean) => void): HTMLElement {
  const box = mkEl('label', 'switch');
  box.title = tip;
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = on;
  cb.setAttribute('aria-label', label || tip);
  cb.addEventListener('change', () => change(cb.checked));
  box.append(cb, mkEl('i', ''));
  if (label) box.appendChild(mkEl('span', '', label));
  return box;
}


/**
 * @sps renderer.onEnter
 * @what Let the Enter key in a text field do the same as a button.
 * @params {string} id - Element id of the field.
 * @params {string} button - Element id of the button.
 * @sideEffects Registers a DOM listener.
 * @returns {void}
 */
function onEnter(id: string, button: string): void {
  $(id).addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $(button).click(); } });
}


/**
 * @sps renderer.plural
 * @what Word a count ("1 agent", "3 agents").
 * @params {number} n - The count.
 * @params {string} one - Singular.
 * @params {string} [many] - Plural (default: singular + s).
 * @sideEffects none
 * @returns {string} The text.
 */
function plural(n: number, one: string, many = one + 's'): string {
  return `${n} ${n === 1 ? one : many}`;
}


/**
 * @sps renderer.spanText
 * @what Word a length of time ("42 s", "3 min 05 s", "1 h 12 min").
 * @params {number} ms - Milliseconds.
 * @sideEffects none
 * @returns {string} The text.
 */
function spanText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + ' s';
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}


/**
 * @sps renderer.typingIn
 * @what Tell whether the owner is typing in a field inside an element, so that a re-render must leave it alone.
 * @params {HTMLElement} box - The element.
 * @sideEffects none
 * @returns {boolean} True when one of its text fields or lists has the focus.
 */
function typingIn(box: HTMLElement): boolean {
  const el = document.activeElement as HTMLInputElement | null;
  if (!el || !box.contains(el)) return false;
  return el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button'].includes(el.type));
}


/**
 * @sps renderer.runtimeState
 * @what Word the state of a runtime the same way everywhere: its version number or "ready", not answering (a server), not installed (a program), or still being checked.
 * @params {string} id - Runtime id.
 * @sideEffects none
 * @returns {{ready: boolean, text: string}} Whether it can run, and the words.
 */
function runtimeState(id: string): { ready: boolean; text: string } {
  const st = state.runtimes[id];
  const eff = state.effective.find((e) => e.id === id);
  if (!st) return { ready: false, text: Object.keys(state.runtimes).length ? 'unknown' : 'checking…' };
  if (st.available) return { ready: true, text: /\d+(?:\.\d+)+/.exec(st.version ?? '')?.[0] ?? 'ready' };
  if (eff?.provider === 'anthropic') return { ready: false, text: 'needs an API key' };
  if (st.version === 'not configured') return { ready: false, text: 'needs an address' };
  return { ready: false, text: eff?.api ? 'not answering' : 'not installed' };
}


/**
 * @sps renderer.checkRuntimes
 * @what Look again which runtimes answer, and say what changed.
 * @params none
 * @sideEffects Probes the runtimes over the bridge; mutates state; re-renders; shows a toast.
 * @returns {Promise<void>} Resolves when the new state is shown.
 */
async function checkRuntimes(): Promise<void> {
  toast('Checking the runtimes…');
  try {
    await loadRuntimes();
    renderAll();
    const up = state.effective.filter((e) => !e.hidden && state.runtimes[e.id]?.available).map((e) => e.id);
    toast(up.length ? 'Ready: ' + up.join(', ') : 'No runtime is ready.', up.length ? 'ok' : 'warn');
  } catch (e) { toast('The check failed: ' + (e as Error).message, 'err'); }
}
