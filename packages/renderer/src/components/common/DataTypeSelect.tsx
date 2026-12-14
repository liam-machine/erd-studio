/**
 * DataTypeSelect — custom dropdown for selecting SQL data types.
 *
 * Opens immediately on click (no second click required). Lists the project's
 * own data types (fields.yml's `data_types:`) when it has any, else the
 * built-in ones, under a box that takes any type typed in. Picking a listed
 * type sends its physical type (`short_string` sends `varchar(10)`).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { cleanDataTypeText, type FieldDataType } from '@erd-studio/core';

import { useEditorStoreOr } from '../../store/editorStore';
import { getDataTypeColor } from '../../lib/dataTypeColors';
import './DataTypeSelect.css';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The built-in list: what a project without `data_types:` in its fields.yml is offered. */
export const DATA_TYPES = [
  'STRING',
  'INT',
  'BIGINT',
  'FLOAT',
  'BOOLEAN',
  'DATE',
  'TIMESTAMP',
  'JSON',
] as const;

export type DataType = (typeof DATA_TYPES)[number];

const BUILT_IN_OPTIONS: readonly FieldDataType[] = DATA_TYPES.map((type) => ({ name: type, type }));

/**
 * The data types the open project offers: its own list when its fields.yml
 * has one, else the built-in list. Read from the canvas store, so it is the
 * built-in list wherever there is no store (or an older core built the data).
 */
export function useDataTypeOptions(): readonly FieldDataType[] {
  const listed = useEditorStoreOr((s) => s.domain?.fields?.dataTypes, undefined);
  return listed && listed.length > 0 ? listed : BUILT_IN_OPTIONS;
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface DataTypeSelectProps {
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  disabled?: boolean;
  className?: string;
  /** Auto-open the dropdown on mount (single click to edit). */
  autoOpen?: boolean;
  /** The types to list instead of the open project's ({@link useDataTypeOptions}). */
  options?: readonly FieldDataType[];
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function DataTypeSelect({
  value,
  onChange,
  onBlur,
  disabled = false,
  className = '',
  autoOpen = false,
  options,
}: DataTypeSelectProps) {
  const projectOptions = useDataTypeOptions();
  const shown = options && options.length > 0 ? options : projectOptions;
  // Two names may stand for one type: the first is the selected row.
  const selectedIndex = shown.findIndex((option) => option.type === value);
  const [isOpen, setIsOpen] = useState(autoOpen);
  const [typed, setTyped] = useState(value);
  const [dropdownPosition, setDropdownPosition] = useState({ top: 0, left: 0 });
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Close dropdown when clicking outside.
  // Defer listener registration by a frame so that the mousedown event which
  // triggered the mount (e.g. double-click) does not immediately close the
  // dropdown via the click-outside handler.
  useEffect(() => {
    if (!isOpen) return undefined;

    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      const inContainer = containerRef.current?.contains(target);
      const inDropdown = popoverRef.current?.contains(target);
      if (!inContainer && !inDropdown) {
        setIsOpen(false);
        onBlur?.();
      }
    };

    const rafId = requestAnimationFrame(() => {
      document.addEventListener('mousedown', handleClickOutside);
    });

    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen, onBlur]);

  // Calculate dropdown position when opening
  useEffect(() => {
    if (isOpen && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      setDropdownPosition({
        top: rect.bottom + 2,
        left: rect.left,
      });
    }
  }, [isOpen]);

  // On opening, the box holds the current type, selected, ready to be typed
  // over; the arrow keys move from it into the list.
  useEffect(() => {
    if (!isOpen) return;
    setTyped(value);
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
    // Only when it opens: a refresh while it is open must not undo the typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Handle option selection
  const handleSelect = useCallback(
    (newValue: string) => {
      onChange(newValue);
      setIsOpen(false);
    },
    [onChange],
  );

  const dismiss = useCallback(() => {
    setIsOpen(false);
    onBlur?.();
  }, [onBlur]);

  const focusOption = useCallback((index: number) => {
    const items = popoverRef.current?.querySelectorAll<HTMLElement>('li');
    if (!items || items.length === 0) return;
    items[((index % items.length) + items.length) % items.length].focus();
  }, []);

  // Keys in the box: every character types (a space too), Enter sends what
  // was typed, the arrows go to the list.
  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        dismiss();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const type = cleanDataTypeText(typed);
        // A listed name typed out means its type, as picking it does.
        const named = type === undefined ? undefined : shown.find((option) => option.name === type);
        if (type === undefined) dismiss();
        else handleSelect(named ? named.type : type);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        focusOption(0);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        focusOption(-1);
      }
    },
    [dismiss, focusOption, handleSelect, shown, typed],
  );

  // Handle keyboard navigation in the list
  const handleListKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismiss();
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const focused = document.activeElement;
        if (focused?.getAttribute('data-value')) {
          handleSelect(focused.getAttribute('data-value')!);
        }
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = Array.from(popoverRef.current?.querySelectorAll('li') ?? []);
        const currentIdx = items.findIndex((item) => item === document.activeElement);
        focusOption(e.key === 'ArrowDown' ? currentIdx + 1 : currentIdx - 1);
      }
    },
    [dismiss, focusOption, handleSelect],
  );

  // Toggle dropdown
  const handleToggle = useCallback(() => {
    if (!disabled) {
      setIsOpen((prev) => !prev);
    }
  }, [disabled]);

  return (
    <div
      ref={containerRef}
      className={`data-type-select ${isOpen ? 'data-type-select--open' : ''} ${disabled ? 'data-type-select--disabled' : ''} ${className}`}
    >
      <button
        ref={triggerRef}
        type="button"
        className="data-type-select__trigger"
        onClick={handleToggle}
        onMouseDown={(e) => e.stopPropagation()}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
      >
        <span className="data-type-select__value" style={{ color: getDataTypeColor(value) }}>{value}</span>
        <span className="data-type-select__arrow">▾</span>
      </button>

      {isOpen && createPortal(
        // React sends events from a portal to the component's parents, though
        // this is not inside them in the page: focus moving between the box
        // and the list must not look to a column row like focus leaving it
        // (it would save and close), a right-click here is the box's own, and
        // a key pressed here is not one for the table or the canvas behind.
        <div
          ref={popoverRef}
          className="data-type-select__dropdown"
          style={{ top: dropdownPosition.top, left: dropdownPosition.left }}
          onMouseDown={(e) => e.stopPropagation()}
          onFocus={(e) => e.stopPropagation()}
          onBlur={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <input
            ref={inputRef}
            type="text"
            className="data-type-select__input nodrag nowheel"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="Type any type"
            aria-label="Data type"
            title="Type any data type, such as decimal(18,2), and press Enter"
            spellCheck={false}
            autoComplete="off"
          />
          <ul
            className="data-type-select__list"
            role="listbox"
            tabIndex={-1}
            onKeyDown={handleListKeyDown}
          >
            {shown.map((option, index) => (
              <li
                key={option.name}
                className={`data-type-select__option ${index === selectedIndex ? 'data-type-select__option--selected' : ''}`}
                role="option"
                aria-selected={index === selectedIndex}
                data-value={option.type}
                tabIndex={0}
                style={{ color: getDataTypeColor(option.type) }}
                title={option.name === option.type ? option.type : `${option.name}: ${option.type}`}
                onClick={() => handleSelect(option.type)}
              >
                <span className="data-type-select__option-name">{option.name}</span>
                {option.name !== option.type && (
                  <span className="data-type-select__option-type">{option.type}</span>
                )}
              </li>
            ))}
          </ul>
        </div>,
        document.body,
      )}
    </div>
  );
}
