/**
 * A menu button of the banner. Keyboard: Enter / Space / ArrowDown open it on
 * the first item, the arrows move, Escape closes it back to the button. An
 * item with `opens` unfolds more items under it instead of closing the menu.
 */

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export interface BannerMenuItem {
  id: string;
  label: string;
  /** A quieter line under the label. */
  detail?: string;
  /** One of a set of choices: whether it is the one on show. */
  checked?: boolean;
  /** Choices this item unfolds under itself. */
  opens?: readonly BannerMenuItem[];
  /** A line above it. */
  divided?: boolean;
}

export interface BannerMenuProps {
  /** What the button shows. */
  children: ReactNode;
  /** The menu's name, and the button's when what it shows is not words. */
  label: string;
  /** The button shows a symbol, so it is named by `label`. */
  symbol?: boolean;
  items: readonly BannerMenuItem[];
  disabled: boolean;
  guideTarget?: string;
  onPick(id: string): void;
}

export function BannerMenu({ children, label, symbol, items, disabled, guideTarget, onPick }: BannerMenuProps) {
  const [open, setOpen] = useState(false);
  const [unfolded, setUnfolded] = useState<string | undefined>();
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const focusOnOpen = useRef(false);

  const rows = () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('.draft-menu__item') ?? [])];

  useEffect(() => {
    if (!open) return;
    if (focusOnOpen.current) {
      focusOnOpen.current = false;
      rows()[0]?.focus();
    }
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const toggle = (next: boolean) => {
    focusOnOpen.current = next;
    setUnfolded(undefined);
    setOpen(next);
  };

  const onButtonKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      toggle(true);
    }
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const all = rows();
      const current = all.findIndex((el) => el === document.activeElement);
      const step = e.key === 'ArrowDown' ? 1 : -1;
      all[(current + step + all.length) % all.length]?.focus();
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  if (items.length === 0) return null;

  const row = (item: BannerMenuItem, nested = false): ReactNode => {
    const showsMore = item.opens !== undefined && unfolded === item.id;
    return (
      <li key={item.id} className={`draft-menu__entry${item.divided ? ' draft-menu__entry--divided' : ''}`} role="none">
        <button
          type="button"
          role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
          aria-checked={item.checked}
          aria-haspopup={item.opens ? 'menu' : undefined}
          aria-expanded={item.opens ? showsMore : undefined}
          className={`draft-menu__item${nested ? ' draft-menu__item--nested' : ''}${item.checked ? ' draft-menu__item--checked' : ''}`}
          onClick={() => {
            if (item.opens) {
              setUnfolded(showsMore ? undefined : item.id);
              return;
            }
            setOpen(false);
            if (!item.checked) onPick(item.id);
          }}
        >
          {item.label}
          {item.detail && <span className="draft-menu__detail">{item.detail}</span>}
        </button>
        {showsMore && (
          <ul className="draft-menu__choices" role="group" aria-label={item.label}>
            {item.opens!.map((choice) => row(choice, true))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <div className="draft-menu" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`draft-button draft-button--secondary draft-menu__button${symbol ? ' draft-menu__button--symbol' : ''}`}
        data-guide={guideTarget}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        {...(symbol ? { 'aria-label': label, title: label } : {})}
        disabled={disabled}
        onClick={() => toggle(!open)}
        onKeyDown={onButtonKeyDown}
      >
        {children}
      </button>
      {open && (
        <ul id={menuId} ref={listRef} className="draft-menu__list" role="menu" aria-label={label} onKeyDown={onMenuKeyDown}>
          {items.map((item) => row(item))}
        </ul>
      )}
    </div>
  );
}
