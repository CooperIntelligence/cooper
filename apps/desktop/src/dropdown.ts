import { computeMenuPosition } from "./menu-placement.js";

export type DropdownOption = { value: string; label: string };

export type DropdownConfig = {
  options?: DropdownOption[];
  value?: string;
  placeholder?: string;
  preferAbove?: boolean;
};

const CHEVRON_SVG = '<svg class="ui-icon dropdown-chevron" viewBox="0 0 16 16" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>';
const CHECK_SVG = '<svg class="ui-icon dropdown-check" viewBox="0 0 16 16" aria-hidden="true"><polyline points="3 8.5 6.5 12 13 5"/></svg>';

export class Dropdown {
  readonly trigger: HTMLButtonElement;
  readonly menu: HTMLElement;
  private readonly labelSpan: HTMLSpanElement;
  private optionsList: DropdownOption[];
  private currentValue: string;
  private placeholderText: string;
  private readonly preferAbove: boolean;
  private highlighted = -1;
  private openState = false;

  constructor(trigger: HTMLButtonElement, menu: HTMLElement, config: DropdownConfig = {}) {
    this.trigger = trigger;
    this.menu = menu;
    this.optionsList = config.options ?? [];
    this.placeholderText = config.placeholder ?? "Select…";
    this.currentValue = config.value ?? "";
    this.preferAbove = config.preferAbove !== false;

    trigger.type = "button";
    trigger.classList.add("dropdown-trigger");
    trigger.setAttribute("role", "combobox");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-controls", menu.id);
    this.labelSpan = document.createElement("span");
    this.labelSpan.className = "dropdown-label";
    const chevronWrap = document.createElement("span");
    chevronWrap.innerHTML = CHEVRON_SVG;
    trigger.replaceChildren(this.labelSpan, chevronWrap.firstElementChild!);

    menu.classList.add("dropdown-menu");
    menu.setAttribute("popover", "auto");
    menu.setAttribute("role", "listbox");

    trigger.addEventListener("click", () => {
      if (this.isOpen) this.close();
      else this.open();
    });
    trigger.addEventListener("keydown", (event) => this.onKeyDown(event));
    menu.addEventListener("toggle", (event) => {
      const open = (event as Event & { newState?: string }).newState === "open";
      if (!open) this.syncClosed();
      else {
        this.openState = true;
        this.trigger.setAttribute("aria-expanded", "true");
        this.trigger.classList.add("is-open");
      }
    });

    this.renderOptions();
    this.updateLabel();
  }

  get isOpen(): boolean {
    return this.openState;
  }

  get value(): string {
    return this.currentValue;
  }

  set value(value: string) {
    this.currentValue = value;
    this.renderOptions();
    this.updateLabel();
  }

  get selectedLabel(): string {
    return this.labelSpan.textContent ?? this.currentValue;
  }

  get placeholder(): string {
    return this.placeholderText;
  }

  set placeholder(value: string) {
    this.placeholderText = value;
    this.updateLabel();
  }

  get optionCount(): number {
    return this.optionsList.length;
  }

  get disabled(): boolean {
    return this.trigger.disabled;
  }

  set disabled(value: boolean) {
    this.trigger.disabled = value;
    if (value) this.close();
  }

  get hidden(): boolean {
    return this.trigger.hidden === true;
  }

  set hidden(value: boolean) {
    this.trigger.hidden = value;
    if (value) this.close();
  }

  hasOption(value: string): boolean {
    return this.optionsList.some((option) => option.value === value);
  }

  setOptions(options: DropdownOption[], value?: string): void {
    this.optionsList = options;
    if (value !== undefined) this.currentValue = value;
    this.renderOptions();
    this.updateLabel();
    if (this.isOpen) this.highlight(Math.max(0, this.selectedIndex()));
  }

  focus(): void {
    this.trigger.focus();
  }

  open(): void {
    if (this.disabled || this.optionsList.length === 0 || this.isOpen) return;
    this.renderOptions();
    this.menu.style.left = "0px";
    this.menu.style.top = "0px";
    this.menu.style.width = "auto";
    this.menu.showPopover();
    this.openState = true;
    this.trigger.setAttribute("aria-expanded", "true");
    this.trigger.classList.add("is-open");

    const anchor = this.trigger.getBoundingClientRect();
    const pos = computeMenuPosition({
      anchor,
      menuWidth: this.menu.offsetWidth,
      menuHeight: this.menu.offsetHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      preferAbove: this.preferAbove,
    });
    this.menu.style.left = `${pos.left}px`;
    this.menu.style.top = `${pos.top}px`;
    this.menu.style.width = `${pos.width}px`;

    const selected = this.selectedIndex();
    this.highlight(selected >= 0 ? selected : 0, true);
  }

  close(): void {
    if (!this.isOpen) return;
    try { this.menu.hidePopover(); } catch { /* already closed by light-dismiss */ }
    this.syncClosed();
  }

  private syncClosed(): void {
    this.openState = false;
    this.highlighted = -1;
    this.trigger.setAttribute("aria-expanded", "false");
    this.trigger.removeAttribute("aria-activedescendant");
    this.trigger.classList.remove("is-open");
    for (const option of Array.from(this.menu.children)) option.classList.remove("is-highlighted");
  }

  private selectedIndex(): number {
    return this.optionsList.findIndex((option) => option.value === this.currentValue);
  }

  private updateLabel(): void {
    const selected = this.optionsList.find((option) => option.value === this.currentValue);
    this.labelSpan.textContent = selected?.label || (this.currentValue === "" ? this.placeholder : this.currentValue);
    this.labelSpan.classList.toggle("is-placeholder", !selected);
  }

  private renderOptions(): void {
    const options = this.optionsList.map((option, index) => {
      const row = document.createElement("div");
      row.className = "dropdown-option";
      row.id = `${this.menu.id}-opt-${index}`;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(option.value === this.currentValue && option.value !== ""));
      const text = document.createElement("span");
      text.className = "dropdown-option-label";
      text.textContent = option.label;
      const checkWrap = document.createElement("span");
      checkWrap.innerHTML = CHECK_SVG;
      const check = checkWrap.firstElementChild!;
      row.append(text, check);
      row.addEventListener("pointerdown", (event) => event.preventDefault());
      row.addEventListener("mouseenter", () => this.highlight(index, false));
      row.addEventListener("click", () => this.choose(index));
      return row;
    });
    this.menu.replaceChildren(...options);
  }

  private highlight(index: number, scroll = false): void {
    if (this.optionsList.length === 0) return;
    this.highlighted = Math.max(0, Math.min(index, this.optionsList.length - 1));
    Array.from(this.menu.children).forEach((el, i) => {
      el.classList.toggle("is-highlighted", i === this.highlighted);
    });
    const row = this.menu.children[this.highlighted];
    if (row) {
      this.trigger.setAttribute("aria-activedescendant", row.id);
      if (scroll) row.scrollIntoView({ block: "nearest" });
    }
  }

  private choose(index: number): void {
    const option = this.optionsList[index];
    if (!option) return;
    this.currentValue = option.value;
    this.renderOptions();
    this.updateLabel();
    this.close();
    this.trigger.focus({ preventScroll: true });
    this.trigger.dispatchEvent(new Event("input", { bubbles: true }));
    this.trigger.dispatchEvent(new Event("change", { bubbles: true }));
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (this.disabled || event.isComposing) return;
    if (!this.isOpen) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        this.open();
        if (event.key === "ArrowUp") this.highlight(this.optionsList.length - 1, true);
      }
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        this.highlight(this.highlighted + 1, true);
        break;
      case "ArrowUp":
        event.preventDefault();
        this.highlight(this.highlighted - 1, true);
        break;
      case "Home":
        event.preventDefault();
        this.highlight(0, true);
        break;
      case "End":
        event.preventDefault();
        this.highlight(this.optionsList.length - 1, true);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        if (this.highlighted >= 0) this.choose(this.highlighted);
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        this.close();
        break;
      case "Tab":
        this.close();
        break;
    }
  }
}
