import type { AssistantContext } from '@/types/api'

export const XIAOAN_CONTEXT_EVENT = 'xiaoan:context'

let currentContext: AssistantContext = { page: '/overview' }

export function setXiaoAnContext(next: Partial<AssistantContext>): void {
  currentContext = { ...currentContext, ...next }
  window.dispatchEvent(new CustomEvent(XIAOAN_CONTEXT_EVENT, { detail: currentContext }))
}

export function getXiaoAnContext(): AssistantContext {
  return currentContext
}

export function waitForElement<T extends Element>(selector: string, timeoutMs = 5000): Promise<T | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const tick = () => {
      const element = document.querySelector<T>(selector)
      if (element) {
        resolve(element)
        return
      }
      if (Date.now() - startedAt >= timeoutMs) {
        resolve(null)
        return
      }
      window.requestAnimationFrame(tick)
    }
    tick()
  })
}

const QUESTION_SELECTOR = '#xiaoan-question'
const LAUNCHER_SELECTOR = '[data-testid="xiaoan-launcher"]'

function applyPromptValue(textarea: HTMLTextAreaElement, question: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  if (setter) setter.call(textarea, question)
  else textarea.value = question
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
  textarea.focus()
}

export function openXiaoAnWithPrompt(question: string): void {
  if (typeof document === 'undefined') return
  // 面板已打开时启动器已卸载：直接填词，避免空等启动器 5 秒后什么都不做
  const openTextarea = document.querySelector<HTMLTextAreaElement>(QUESTION_SELECTOR)
  if (openTextarea) {
    applyPromptValue(openTextarea, question)
    return
  }
  // 面板为延迟挂载（约 700ms），先等启动器出现并点击唤起，再填词
  void waitForElement<HTMLButtonElement>(LAUNCHER_SELECTOR).then((launcher) => {
    if (!launcher) return
    launcher.click()
    void waitForElement<HTMLTextAreaElement>(QUESTION_SELECTOR).then((textarea) => {
      if (textarea) applyPromptValue(textarea, question)
    })
  })
}
