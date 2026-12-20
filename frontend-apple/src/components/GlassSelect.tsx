import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { CaretDown, Check } from '@phosphor-icons/react'

export type GlassSelectOption = {
  value: string
  label: string
  description?: string
  disabled?: boolean
}

type Props = {
  value: string
  onChange: (value: string) => void
  options: GlassSelectOption[]
  ariaLabel: string
  label?: string
  dataTestId?: string
  disabled?: boolean
  required?: boolean
  className?: string
  size?: 'sm' | 'md'
  name?: string
  placeholder?: string
}

type MenuPosition = {
  top?: number
  bottom?: number
  left: number
  width: number
  maxHeight: number
  placement: 'bottom' | 'top'
}

export function GlassSelect({
  value,
  onChange,
  options,
  ariaLabel,
  label,
  dataTestId,
  disabled = false,
  required = false,
  className = '',
  size = 'md',
  name,
  placeholder = '请选择',
}: Props) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [position, setPosition] = useState<MenuPosition>({
    top: 0,
    left: 0,
    width: 220,
    maxHeight: 304,
    placement: 'bottom',
  })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const listboxId = useId()
  const reduceMotion = useReducedMotion()
  const selectedIndex = options.findIndex((option) => option.value === value)
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined

  function firstEnabledIndex() {
    const index = options.findIndex((option) => !option.disabled)
    return index >= 0 ? index : 0
  }

  function lastEnabledIndex() {
    for (let index = options.length - 1; index >= 0; index -= 1) {
      if (!options[index].disabled) return index
    }
    return 0
  }

  function openMenu() {
    if (disabled) return
    setActiveIndex(selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : firstEnabledIndex())
    setOpen(true)
  }

  function closeMenu(restoreFocus = false) {
    setOpen(false)
    if (restoreFocus) window.requestAnimationFrame(() => triggerRef.current?.focus())
  }

  function choose(option: GlassSelectOption) {
    if (option.disabled) return
    onChange(option.value)
    closeMenu(true)
  }

  function moveActive(step: 1 | -1) {
    if (!options.length) return
    let next = activeIndex
    for (let tries = 0; tries < options.length; tries += 1) {
      next = (next + step + options.length) % options.length
      if (!options[next]?.disabled) {
        setActiveIndex(next)
        return
      }
    }
  }

  function onTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) openMenu()
      else moveActive(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) openMenu()
      else moveActive(-1)
    } else if (event.key === 'Home' && open) {
      event.preventDefault()
      setActiveIndex(firstEnabledIndex())
    } else if (event.key === 'End' && open) {
      event.preventDefault()
      setActiveIndex(lastEnabledIndex())
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (!open) openMenu()
      else if (options[activeIndex] && !options[activeIndex].disabled) choose(options[activeIndex])
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
    } else if (event.key === 'Tab' && open) {
      closeMenu(false)
    }
  }

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  useLayoutEffect(() => {
    if (!open) return
    const update = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      const rect = trigger.getBoundingClientRect()
      const gap = 8
      const viewportPadding = 12
      const spaceBelow = window.innerHeight - rect.bottom - gap - viewportPadding
      const spaceAbove = rect.top - gap - viewportPadding
      const placement: 'bottom' | 'top' = spaceBelow < 190 && spaceAbove > spaceBelow ? 'top' : 'bottom'
      const width = Math.min(Math.max(rect.width, 196), window.innerWidth - viewportPadding * 2)
      const left = Math.min(Math.max(viewportPadding, rect.left), window.innerWidth - width - viewportPadding)
      const maxHeight = Math.max(140, Math.min(320, placement === 'bottom' ? spaceBelow : spaceAbove))
      const top = placement === 'bottom' ? rect.bottom + gap : undefined
      const bottom = placement === 'top' ? window.innerHeight - rect.top + gap : undefined
      setPosition({ top, bottom, left, width, maxHeight, placement })
    }
    update()
    const timer = window.setTimeout(update, 40)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeMenu(true)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [open])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    document.getElementById(`${listboxId}-option-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, listboxId, open])

  const display = selected?.label ?? placeholder
  const popover = typeof document !== 'undefined'
    ? createPortal(
        <AnimatePresence>
          {open ? <motion.div
            ref={menuRef}
            id={listboxId}
            className="glass-select-popover"
            role="listbox"
            aria-label={ariaLabel}
            style={{
              position: 'fixed',
              top: position.top,
              bottom: position.bottom,
              left: position.left,
              width: position.width,
              maxHeight: position.maxHeight,
              transformOrigin: position.placement === 'bottom' ? 'top center' : 'bottom center',
              zIndex: 120,
            }}
            initial={{ opacity: 0, scale: reduceMotion ? 1 : 0.96, y: reduceMotion ? 0 : position.placement === 'bottom' ? -4 : 4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: reduceMotion ? 1 : 0.97, y: reduceMotion ? 0 : position.placement === 'bottom' ? -3 : 3 }}
            transition={reduceMotion ? { duration: 0 } : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className="glass-select-scroll">
              {options.map((option, index) => {
                const isSelected = option.value === value
                const isActive = index === activeIndex
                return (
                  <button
                    key={option.value}
                    id={`${listboxId}-option-${index}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={isSelected}
                    aria-disabled={option.disabled || undefined}
                    className={`glass-select-option${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`}
                    disabled={option.disabled}
                    onMouseEnter={() => { if (!option.disabled) setActiveIndex(index) }}
                    onClick={() => choose(option)}
                  >
                    <span className="glass-select-option-copy">
                      <span className="glass-select-option-label">{option.label}</span>
                      {option.description ? <small>{option.description}</small> : null}
                    </span>
                    {isSelected ? <Check size={15} weight="bold" aria-hidden="true" /> : null}
                  </button>
                )
              })}
            </div>
          </motion.div> : null}
        </AnimatePresence>,
        document.body,
      )
    : null

  return (
    <span className={`glass-select ${size === 'sm' ? 'glass-select-sm' : ''} ${label ? 'glass-select-dock' : ''} ${className}`.trim()}>
      <button
        ref={triggerRef}
        type="button"
        className={`glass-select-trigger${open ? ' is-open' : ''}`}
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? `${listboxId}-option-${activeIndex}` : undefined}
        aria-required={required || undefined}
        disabled={disabled}
        data-testid={dataTestId}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        onKeyDown={onTriggerKeyDown}
      >
        {label ? (
          <span className="glass-select-copy">
            <span className="glass-select-dock-label">{label}</span>
            <span className="glass-select-value" title={display}>{display}</span>
          </span>
        ) : (
          <span className="glass-select-value" title={display}>{display}</span>
        )}
        <CaretDown className="glass-select-caret" size={14} weight="bold" aria-hidden="true" />
      </button>
      {name ? <input type="hidden" name={name} value={value} readOnly /> : null}
      {popover}
    </span>
  )
}
