/**
 * In-app controls (bug #3): native <select>, confirm() and visible
 * <input type=file> render as Android-default UI on Jon's phone, breaking
 * the app's look and hiding context (sizes, why a model can't run).
 * These replacements are plain DOM, styled by styles.css, touch-sized.
 * The OS file picker itself cannot be replaced (browser security) — only
 * the button that opens it is ours.
 */

export interface PickerOption {
  value: string;
  label: string;
  /** Secondary line, e.g. size / why disabled. */
  hint?: string;
  disabled?: boolean;
  /** Section header shown above the first option of each group. */
  group?: string;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/**
 * Custom dropdown: a button showing the current choice; tapping opens an
 * in-app list (grouped, disabled entries visible with their reason).
 */
export function createPicker(opts: {
  ariaLabel: string;
  value: string;
  placeholder: string;
  options: PickerOption[];
  onChange: (value: string) => void;
  /** Whole picker inert (e.g. while a separation is running, bug #5). */
  disabled?: boolean;
}): HTMLElement {
  const wrap = el("div", "picker");
  const current = opts.options.find((o) => o.value === opts.value);
  const button = el("button", "picker-btn");
  button.type = "button";
  button.disabled = !!opts.disabled;
  button.setAttribute("aria-label", opts.ariaLabel);
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");
  const buttonLabel = el("span", "picker-btn-label", current ? current.label : opts.placeholder);
  const chevron = el("span", "picker-chevron", "▾");
  chevron.setAttribute("aria-hidden", "true");
  button.append(buttonLabel, chevron);

  const list = el("div", "picker-list");
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", opts.ariaLabel);
  list.hidden = true;

  let lastGroup: string | undefined;
  for (const option of opts.options) {
    if (option.group && option.group !== lastGroup) {
      list.append(el("div", "picker-group", option.group));
      lastGroup = option.group;
    }
    const item = el("button", "picker-option");
    item.type = "button";
    item.setAttribute("role", "option");
    item.dataset.value = option.value;
    item.setAttribute("aria-selected", String(option.value === opts.value));
    if (option.value === opts.value) item.classList.add("selected");
    if (option.disabled) {
      item.disabled = true;
      item.classList.add("disabled");
    }
    item.append(el("span", "picker-option-label", option.label));
    if (option.hint) item.append(el("span", "picker-option-hint", option.hint));
    item.onclick = () => {
      list.hidden = true;
      button.setAttribute("aria-expanded", "false");
      if (option.value !== opts.value) opts.onChange(option.value);
    };
    list.append(item);
  }

  button.onclick = () => {
    list.hidden = !list.hidden;
    button.setAttribute("aria-expanded", String(!list.hidden));
  };
  wrap.append(button, list);
  return wrap;
}

/** In-app replacement for confirm(): styled modal, resolves true/false. */
export function confirmDialog(title: string, body: string, confirmLabel = "Download"): Promise<boolean> {
  return new Promise((resolve) => {
    const backdrop = el("div", "modal-backdrop");
    const modal = el("div", "modal");
    modal.setAttribute("role", "alertdialog");
    modal.setAttribute("aria-label", title);
    modal.append(el("h3", "", title), el("p", "modal-body", body));
    const row = el("div", "row modal-actions");
    const cancel = el("button", "", "Cancel");
    const confirm = el("button", "primary", confirmLabel);
    const close = (value: boolean) => {
      backdrop.remove();
      resolve(value);
    };
    cancel.onclick = () => close(false);
    confirm.onclick = () => close(true);
    backdrop.onclick = (event) => {
      if (event.target === backdrop) close(false);
    };
    row.append(cancel, confirm);
    modal.append(row);
    backdrop.append(modal);
    document.body.append(backdrop);
    confirm.focus();
  });
}

/**
 * Styled button that opens the OS file picker via a hidden input, instead
 * of Android's default "Choose file / No file chosen" widget.
 */
export function createFileButton(opts: {
  label: string;
  accept: string;
  onFile: (file: File) => void;
  disabled?: boolean;
}): HTMLElement {
  const wrap = el("div", "file-button");
  const input = el("input", "hidden-file");
  input.type = "file";
  input.accept = opts.accept;
  input.setAttribute("aria-label", opts.label);
  input.onchange = () => {
    const file = input.files?.[0];
    input.value = "";
    if (file) opts.onFile(file);
  };
  const button = el("button", "", opts.label);
  button.type = "button";
  button.disabled = !!opts.disabled;
  button.onclick = () => input.click();
  wrap.append(button, input);
  return wrap;
}
