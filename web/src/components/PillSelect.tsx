import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface PillSelectOption {
  value: string;
  label: string;
  meta?: string;
}

interface Props {
  value: string;
  options: PillSelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder?: string;
  maxWidth?: number | string;
  minPopoverWidth?: number;
  maxPopoverWidth?: number;
  align?: "left" | "right";
  className?: string;
}

export const PillSelect: React.FC<Props> = ({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = "请选择",
  maxWidth,
  minPopoverWidth = 176,
  maxPopoverWidth = 360,
  align = "left",
  className = "",
}) => {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth: number }>({
    left: 0,
    top: 0,
    minWidth: minPopoverWidth,
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  const selectedIndex = options.findIndex((o) => o.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null;

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !popRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const minW = Math.max(minPopoverWidth, Math.round(rect.width));
    const popEl = popRef.current;
    popEl.style.minWidth = `${minW}px`;
    const popW = popEl.offsetWidth || minW;
    const popH = popEl.offsetHeight || 200;

    let left = align === "right" ? rect.right - popW : rect.left;
    if (left + popW > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - 12 - popW);
    }
    if (left < 12) left = 12;

    let top = rect.bottom + 6;
    if (top + popH > window.innerHeight - 12 && rect.top - 6 - popH >= 12) {
      top = rect.top - 6 - popH;
    }
    setPos({ left: Math.round(left), top: Math.round(top), minWidth: minW });
  }, [open, align, minPopoverWidth, options.length]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (
        (popRef.current && target && popRef.current.contains(target)) ||
        (triggerRef.current && target && triggerRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        if (options.length === 0) return;
        setHighlightIdx((prev) => {
          const base = prev < 0 ? Math.max(0, selectedIndex) : prev;
          return (base + 1) % options.length;
        });
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        if (options.length === 0) return;
        setHighlightIdx((prev) => {
          const base = prev < 0 ? Math.max(0, selectedIndex) : prev;
          return (base - 1 + options.length) % options.length;
        });
      } else if (ev.key === "Enter" || ev.key === " ") {
        if (highlightIdx >= 0 && options[highlightIdx]) {
          ev.preventDefault();
          onChange(options[highlightIdx].value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };

    const onScroll = (ev: Event) => {
      const t = ev.target as Node | null;
      if (popRef.current && t && (t === popRef.current || popRef.current.contains(t))) return;
      setOpen(false);
    };

    const onResize = () => setOpen(false);

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onResize);
    };
  }, [open, options, selectedIndex, highlightIdx, onChange]);

  return (
    <span className={`pt-field-wrap ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        className="pt-field"
        style={maxWidth ? { maxWidth } : undefined}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => {
            if (!v) setHighlightIdx(selectedIndex);
            return !v;
          });
        }}
      >
        <span className="pt-select-label">{selected ? selected.label : placeholder}</span>
        <span className="pt-select-chev" aria-hidden="true">
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </span>
      </button>

      {open &&
        createPortal(
          <div
            ref={popRef}
            className="pt-select-pop open"
            role="listbox"
            aria-label={ariaLabel}
            style={{
              left: pos.left,
              top: pos.top,
              minWidth: pos.minWidth,
              maxWidth: `min(${maxPopoverWidth}px, calc(100vw - 24px))`,
            }}
          >
            {options.length === 0 ? (
              <div className="pt-select-empty">{placeholder}</div>
            ) : (
              options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === highlightIdx;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-active={isHighlighted ? "true" : undefined}
                    className="pt-select-opt"
                    onMouseEnter={() => setHighlightIdx(idx)}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                  >
                    <span className="pt-select-opt-main">
                      <span className="pt-select-opt-text">{opt.label}</span>
                      {opt.meta && <span className="pt-select-opt-meta tabular-nums">{opt.meta}</span>}
                    </span>
                    <span className="pt-select-check" aria-hidden="true">
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    </span>
                  </button>
                );
              })
            )}
          </div>,
          document.body,
        )}
    </span>
  );
};
