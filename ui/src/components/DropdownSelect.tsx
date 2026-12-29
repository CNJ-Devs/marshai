import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, ChevronDownIcon } from "./Icons";

interface DropdownOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface DropdownSelectProps {
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  id?: string;
  className?: string;
  disabled?: boolean;
  title?: string;
  placeholder?: string;
  align?: "left" | "right";
}

function positionListbox(trigger: HTMLElement, list: HTMLElement, align: "left" | "right") {
  const rect = trigger.getBoundingClientRect();
  const margin = 8;
  const gap = 4;
  const maxHeight = 264;
  const maxWidth = Math.max(0, window.innerWidth - 2 * margin);
  const minWidth = Math.min(rect.width, maxWidth);
  list.style.minWidth = `${minWidth}px`;
  list.style.maxWidth = `${maxWidth}px`;

  const menu = list.getBoundingClientRect();
  // Temporarily expanding a scrolled list on each dashboard refresh can reset its scroll position.
  const naturalHeight = menu.height + list.scrollHeight - list.clientHeight;
  const menuHeight = Math.min(maxHeight, naturalHeight);
  const width = Math.max(minWidth, menu.width);
  const left = align === "right" ? rect.right - width : rect.left;
  const below = window.innerHeight - rect.bottom - margin - gap;
  const above = rect.top - margin - gap;
  const flip = below < menuHeight && above > below;
  const height = Math.max(0, Math.min(maxHeight, flip ? above : below));
  list.style.left = `${Math.max(margin, Math.min(left, window.innerWidth - width - margin))}px`;
  list.style.maxHeight = `${height}px`;
  list.style.top = `${flip ? rect.top - gap - Math.min(menuHeight, height) : rect.bottom + gap}px`;
}

export function DropdownSelect({
  value, options, onChange, ariaLabel, id, className = "", disabled, title, placeholder, align = "left",
}: DropdownSelectProps) {
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const listbox = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const search = useRef({ text: "", time: 0 });
  const canOpen = !disabled && options.length > 0;
  const expanded = canOpen && highlight !== null;
  const selected = options.find((option) => option.value === value);
  const label = selected?.label ?? placeholder ?? value;
  const name = ariaLabel ?? title ?? placeholder ?? label;
  const enabled = options.filter((option) => !option.disabled);
  const active = enabled.find((option) => option.value === highlight) ?? enabled[0];
  const activeIndex = active ? options.indexOf(active) : -1;

  useLayoutEffect(() => {
    if (expanded) positionListbox(trigger.current!, listbox.current!, align);
  }, [expanded, align, options, label]);

  useLayoutEffect(() => {
    if (expanded && activeIndex >= 0) {
      listbox.current!.children[activeIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [expanded, activeIndex]);

  useEffect(() => {
    if (!expanded) {
      if (!canOpen) setHighlight(null);
      search.current.text = "";
      return;
    }
    const close = () => setHighlight(null);
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !listbox.current?.contains(target)) close();
    };
    const scroll = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || target.contains(trigger.current)) close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("click", outside, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("click", outside, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", close);
    };
  }, [expanded, canOpen]);

  function choose(option: DropdownOption) {
    if (option.disabled) return;
    setHighlight(null);
    trigger.current?.focus({ preventScroll: true });
    if (option.value !== value) onChange(option.value);
  }

  function show(option?: DropdownOption) {
    trigger.current?.focus({ preventScroll: true });
    setHighlight(option?.value ?? value);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    const { key } = event;
    if (key === "Tab") {
      setHighlight(null);
      return;
    }
    if (!canOpen || (key === "Escape" && !expanded)) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
    if (key.length !== 1 && !["ArrowDown", "ArrowUp", "Home", "End", "Enter", "Escape"].includes(key)) return;
    event.preventDefault();
    event.stopPropagation();
    const current = expanded ? active : selected;
    const index = current ? enabled.indexOf(current) : -1;
    switch (key) {
      case "Escape":
        setHighlight(null);
        return;
      case "Enter":
      case " ":
        if (!expanded) show(selected);
        else if (active) choose(active);
        return;
      case "Home":
        show(enabled[0]);
        return;
      case "End":
        show(enabled.at(-1));
        return;
      case "ArrowDown":
        show(enabled[index + 1] ?? enabled[0]);
        return;
      case "ArrowUp":
        show(enabled[index - 1] ?? enabled.at(-1));
        return;
      default: {
        const previous = event.timeStamp - search.current.time < 500 ? search.current.text : "";
        const text = previous + key.toLowerCase();
        search.current = { text, time: event.timeStamp };
        const match = enabled.find((option) => option.label.toLowerCase().startsWith(text));
        if (match) show(match);
      }
    }
  }

  return (
    <>
      <button
        ref={trigger}
        id={id}
        type="button"
        className={`dropdown-select ${className}`.trim()}
        disabled={!canOpen}
        title={title ?? label}
        role="combobox"
        aria-label={name}
        aria-haspopup="listbox"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={expanded && active ? `${listId}-${activeIndex}` : undefined}
        data-value={value}
        onClick={() => expanded ? setHighlight(null) : show(selected)}
        onKeyDown={handleKeyDown}
        onBlur={() => setHighlight(null)}
        onMouseDown={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.stopPropagation()}
      >
        <span className="truncate">{label}</span>
        <ChevronDownIcon size={13} className="dropdown-chevron" />
      </button>
      {expanded && createPortal(
        <div
          ref={listbox}
          id={listId}
          role="listbox"
          aria-label={name}
          className="dropdown-listbox"
          onMouseDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onContextMenu={(event) => event.stopPropagation()}
        >
          {options.map((option, index) => (
            <div
              key={option.value}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={option === selected}
              aria-disabled={!!option.disabled}
              data-value={option.value}
              className={`dropdown-option${option === active ? " active" : ""}`}
              onPointerMove={(event) => {
                if (!option.disabled && event.pointerType !== "touch") setHighlight(option.value);
              }}
              onClick={() => choose(option)}
            >
              <span>{option.label}</span>
              {option === selected && <CheckIcon size={13} />}
            </div>
          ))}
        </div>,
        document.body
      )}
    </>
  );
}
