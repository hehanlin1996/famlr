import type { Root } from 'react-dom/client'

export interface MiniEventInit {
  bubbles?: boolean
  cancelable?: boolean
  key?: string
  shiftKey?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  isComposing?: boolean
  data?: string
}

type EventListenerCallback = (event: MiniEvent) => void

const DEFAULT_CONTROL_TYPES: Readonly<Record<string, string>> = {
  BUTTON: 'submit',
  INPUT: 'text',
  SELECT: 'select-one',
  TEXTAREA: 'textarea',
}

export class MiniEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  readonly key: string
  readonly shiftKey: boolean
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly isComposing: boolean
  readonly data: string
  defaultPrevented = false
  propagationStopped = false
  target: unknown = null
  currentTarget: unknown = null

  constructor(type: string, init: MiniEventInit = {}) {
    this.type = type
    this.bubbles = init.bubbles ?? true
    this.cancelable = init.cancelable ?? true
    this.key = init.key ?? ''
    this.shiftKey = init.shiftKey ?? false
    this.metaKey = init.metaKey ?? false
    this.ctrlKey = init.ctrlKey ?? false
    this.isComposing = init.isComposing ?? false
    this.data = init.data ?? ''
  }

  preventDefault(): void {
    if (this.cancelable) {
      this.defaultPrevented = true
    }
  }

  stopPropagation(): void {
    this.propagationStopped = true
  }
}

export class MiniNode {
  private readonly listeners = new Map<string, Set<EventListenerCallback>>()
  protected _nodeValue = ''
  readonly nodeType: number
  readonly nodeName: string
  readonly childNodes: MiniNode[] = []
  ownerDocument: MiniDocument | null = null
  parentNode: MiniNode | null = null

  constructor(nodeType: number, nodeName: string) {
    this.nodeType = nodeType
    this.nodeName = nodeName
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null
  }

  get firstChild(): MiniNode | null {
    return this.childNodes.at(0) ?? null
  }

  get lastChild(): MiniNode | null {
    return this.childNodes.at(-1) ?? null
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) {
      return null
    }
    const index = this.parentNode.childNodes.indexOf(this)
    return index === -1 ? null : (this.parentNode.childNodes[index + 1] ?? null)
  }

  get previousSibling(): MiniNode | null {
    if (!this.parentNode) {
      return null
    }
    const index = this.parentNode.childNodes.indexOf(this)
    return index <= 0 ? null : (this.parentNode.childNodes[index - 1] ?? null)
  }

  get nodeValue(): string | null {
    return this.nodeType === 3 || this.nodeType === 8 ? this._nodeValue : null
  }

  set nodeValue(next: string | null) {
    this._nodeValue = next ?? ''
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) {
      return this._nodeValue
    }
    return this.childNodes.map(child => child.textContent).join('')
  }

  set textContent(next: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._nodeValue = next
      return
    }
    for (const child of this.childNodes) {
      child.parentNode = null
    }
    this.childNodes.length = 0
    if (next !== '' && this.ownerDocument) {
      this.attachChild(this.ownerDocument.createTextNode(next))
    }
  }

  protected attachChild<T extends MiniNode>(child: T): T {
    if (child.nodeType === 11) {
      const snapshot = [...child.childNodes]
      for (const fragmentChild of snapshot) {
        this.attachChild(fragmentChild)
      }
      return child
    }
    child.detachFromParent()
    child.parentNode = this
    if (this.ownerDocument) {
      child.ownerDocument = this.ownerDocument
    }
    this.childNodes.push(child)
    return child
  }

  detachFromParent(): void {
    if (!this.parentNode) {
      return
    }
    const siblings = this.parentNode.childNodes
    const index = siblings.indexOf(this)
    if (index !== -1) {
      siblings.splice(index, 1)
    }
    this.parentNode = null
  }

  append(...nodes: MiniNode[]): void {
    for (const node of nodes) {
      this.attachChild(node)
    }
  }

  remove(): void {
    this.detachFromParent()
  }

  appendChild<T extends MiniNode>(child: T): T {
    return this.attachChild(child)
  }

  insertBefore<T extends MiniNode>(newChild: T, referenceChild: MiniNode | null): T {
    if (referenceChild === null) {
      return this.attachChild(newChild)
    }
    if (newChild.nodeType === 11) {
      const snapshot = [...newChild.childNodes]
      for (const fragmentChild of snapshot) {
        this.insertBefore(fragmentChild, referenceChild)
      }
      return newChild
    }
    newChild.detachFromParent()
    const referenceIndex = this.childNodes.indexOf(referenceChild)
    newChild.parentNode = this
    if (this.ownerDocument) {
      newChild.ownerDocument = this.ownerDocument
    }
    if (referenceIndex === -1) {
      this.childNodes.push(newChild)
    }
    else {
      this.childNodes.splice(referenceIndex, 0, newChild)
    }
    return newChild
  }

  removeChild<T extends MiniNode>(child: T): T {
    if (child.parentNode === this) {
      child.detachFromParent()
    }
    return child
  }

  contains(other: MiniNode | null): boolean {
    if (other === null) {
      return false
    }
    if (other === this) {
      return true
    }
    let cursor = other.parentNode
    while (cursor !== null) {
      if (cursor === this) {
        return true
      }
      cursor = cursor.parentNode
    }
    return false
  }

  addEventListener(type: string, callback: EventListenerCallback): void {
    const bucket = this.listeners.get(type) ?? new Set<EventListenerCallback>()
    bucket.add(callback)
    this.listeners.set(type, bucket)
  }

  removeEventListener(type: string, callback: EventListenerCallback): void {
    this.listeners.get(type)?.delete(callback)
  }

  invokeListeners(event: MiniEvent): void {
    const callbacks = this.listeners.get(event.type)
    if (!callbacks) {
      return
    }
    const snapshot = [...callbacks]
    for (const callback of snapshot) {
      callback(event)
    }
  }

  dispatchEvent(event: MiniEvent): boolean {
    event.target = this
    const path: MiniNode[] = [this]
    if (event.bubbles) {
      let ancestor = this.parentNode
      while (ancestor !== null) {
        path.push(ancestor)
        ancestor = ancestor.parentNode
      }
    }
    for (const current of path) {
      event.currentTarget = current
      current.invokeListeners(event)
      if (event.propagationStopped) {
        break
      }
    }
    return !event.defaultPrevented
  }
}

function isMatchingSimpleSelector(element: MiniElement, selector: string): boolean {
  const trimmed = selector.trim()
  if (trimmed.startsWith('#')) {
    return element.id === trimmed.slice(1)
  }
  if (trimmed.startsWith('.')) {
    const classes = new Set(element.className.split(/\s+/).filter(Boolean))
    return trimmed.slice(1).split('.').every(cls => classes.has(cls))
  }
  const attributeMatch = /^([\w-]+)?\[([\w-]+)="([^"]*)"\]$/.exec(trimmed)
  if (attributeMatch) {
    const tagPart = attributeMatch[1]
    const attributeName = attributeMatch[2]
    const attributeValue = attributeMatch[3]
    const isTagOk = !tagPart || element.tagName.toLowerCase() === tagPart.toLowerCase()
    return isTagOk && element.getAttribute(attributeName) === attributeValue
  }
  if (trimmed.includes('.')) {
    const [tagPart, ...classParts] = trimmed.split('.')
    const classes = new Set(element.className.split(/\s+/).filter(Boolean))
    return element.tagName.toLowerCase() === tagPart.toLowerCase()
      && classParts.every(cls => classes.has(cls))
  }
  return element.tagName.toLowerCase() === trimmed.toLowerCase()
}

function isMatchingDescendantChain(element: MiniElement, parts: string[]): boolean {
  const lastSelector = parts.at(-1)
  if (lastSelector === undefined || lastSelector === '' || !isMatchingSimpleSelector(element, lastSelector)) {
    return false
  }
  let cursor = element.parentElement
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    const requiredSelector = parts[index]
    while (cursor !== null && !isMatchingSimpleSelector(cursor, requiredSelector)) {
      cursor = cursor.parentElement
    }
    if (cursor === null) {
      return false
    }
    cursor = cursor.parentElement
  }
  return true
}

function collectMatchingElements(root: MiniNode, selector: string, output: MiniElement[]): void {
  const normalized = selector.trim().replace(/^:scope\b\s*/, '')
  const chainParts = normalized.split(/\s+/).filter(Boolean)
  if (chainParts.length === 0) {
    return
  }
  for (const child of root.childNodes) {
    if (!(child instanceof MiniElement)) {
      continue
    }
    if (isMatchingDescendantChain(child, chainParts)) {
      output.push(child)
    }
    collectMatchingElements(child, selector, output)
  }
}

export class MiniElement extends MiniNode {
  private readonly attributes = new Map<string, string>()
  private _value = ''
  private _checked = false
  private _disabled = false
  oninput: unknown = null
  onchange: unknown = null
  readonly tagName: string
  readonly style: Record<string, string> & { setProperty: (k: string, v: string) => void, removeProperty: (k: string) => void }
  selected = false
  scrollTop = 0
  scrollHeight = 48
  selectionStart: number | null = null
  selectionEnd: number | null = null
  lang = 'zh-CN'

  constructor(tagName: string, ownerDocument: MiniDocument) {
    super(1, tagName.toUpperCase())
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = ownerDocument
    const rawStyle: Record<string, unknown> = {
      setProperty(key: string, value: string): void {
        rawStyle[key] = value
      },
      removeProperty(key: string): void {
        delete rawStyle[key]
      },
    }
    this.style = rawStyle as MiniElement['style']
  }

  get children(): MiniElement[] {
    return this.childNodes.filter((child): child is MiniElement => child instanceof MiniElement)
  }

  get options(): MiniElement[] {
    return this.tagName === 'SELECT' ? this.querySelectorAll('option') : []
  }

  get id(): string {
    return this.attributes.get('id') ?? ''
  }

  set id(next: string) {
    this.setAttribute('id', next)
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }

  set className(next: string) {
    this.setAttribute('class', next)
  }

  get type(): string {
    return this.attributes.get('type') ?? DEFAULT_CONTROL_TYPES[this.tagName] ?? ''
  }

  set type(next: string) {
    this.setAttribute('type', next)
  }

  get name(): string {
    return this.attributes.get('name') ?? ''
  }

  set name(next: string) {
    this.setAttribute('name', next)
  }

  get value(): string {
    if (this.tagName === 'OPTION' && !this.attributes.has('value') && this._value === '') {
      return this.textContent
    }
    return this._value
  }

  set value(next: string) {
    this._value = next
  }

  get checked(): boolean {
    return this._checked
  }

  set checked(next: boolean) {
    this._checked = next
  }

  get disabled(): boolean {
    return this._disabled || this.attributes.has('disabled')
  }

  set disabled(next: boolean) {
    this._disabled = next
    if (!next) {
      this.attributes.delete('disabled')
    }
  }

  get form(): MiniElement | null {
    let cursor = this.parentElement
    while (cursor !== null) {
      if (cursor.tagName === 'FORM') {
        return cursor
      }
      cursor = cursor.parentElement
    }
    return null
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
    if (name === 'value') {
      this._value = value
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
    if (name === 'disabled') {
      this._disabled = false
    }
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  focus(): void {}
  blur(): void {}

  click(): void {
    if (this.disabled) {
      return
    }
    const isClickAllowed = this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }))
    if (isClickAllowed && this.tagName === 'BUTTON' && this.type === 'submit') {
      this.form?.requestSubmit()
    }
  }

  requestSubmit(): void {
    if (this.tagName === 'FORM') {
      this.dispatchEvent(new MiniEvent('submit', { bubbles: true, cancelable: true }))
    }
  }

  querySelector(selector: string): MiniElement | null {
    const results: MiniElement[] = []
    for (const part of selector.split(',')) {
      collectMatchingElements(this, part, results)
      if (results.length > 0) {
        return results[0]
      }
    }
    return null
  }

  querySelectorAll(selector: string): MiniElement[] {
    const results: MiniElement[] = []
    for (const part of selector.split(',')) {
      collectMatchingElements(this, part, results)
    }
    return results
  }
}

export class MiniDocument extends MiniNode {
  readonly documentElement: MiniElement
  readonly head: MiniElement
  readonly body: MiniElement
  defaultView: unknown = globalThis
  visibilityState: 'visible' | 'hidden' = 'visible'
  activeElement: MiniElement | null = null
  oninput: unknown = null
  onchange: unknown = null

  constructor() {
    super(9, '#document')
    this.ownerDocument = this
    this.documentElement = new MiniElement('html', this)
    this.head = new MiniElement('head', this)
    this.body = new MiniElement('body', this)
    this.attachChild(this.documentElement)
    this.documentElement.append(this.head, this.body)
  }

  createElement(tagName: string): MiniElement {
    return new MiniElement(tagName, this)
  }

  createElementNS(_namespace: string, tagName: string): MiniElement {
    return new MiniElement(tagName, this)
  }

  createTextNode(text: string): MiniNode {
    const node = new MiniNode(3, '#text')
    node.ownerDocument = this
    node.nodeValue = text
    return node
  }

  createComment(text: string): MiniNode {
    const node = new MiniNode(8, '#comment')
    node.ownerDocument = this
    node.nodeValue = text
    return node
  }

  createDocumentFragment(): MiniNode {
    const fragment = new MiniNode(11, '#document-fragment')
    fragment.ownerDocument = this
    return fragment
  }

  querySelector(selector: string): MiniElement | null {
    return this.documentElement.querySelector(selector)
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.documentElement.querySelectorAll(selector)
  }
}

export class MemoryStorage {
  private readonly store = new Map<string, string>()
  throwOnAccess = false

  getItem(key: string): string | null {
    if (this.throwOnAccess) {
      throw new Error('Storage access denied')
    }
    return this.store.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    if (this.throwOnAccess) {
      throw new Error('Storage access denied')
    }
    this.store.set(key, value)
  }

  removeItem(key: string): void {
    this.store.delete(key)
  }

  clear(): void {
    this.store.clear()
  }
}

export class MockEventSource {
  static readonly instances: MockEventSource[] = []

  static reset(): void {
    MockEventSource.instances.length = 0
  }

  private readonly listeners = new Map<string, Set<(event: MessageEvent<string>) => void>>()
  readonly url: string
  closed = false

  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }

  addEventListener(type: string, handler: (event: MessageEvent<string>) => void): void {
    const bucket = this.listeners.get(type) ?? new Set<(event: MessageEvent<string>) => void>()
    bucket.add(handler)
    this.listeners.set(type, bucket)
  }

  emit(type: string, data: string): void {
    if (this.closed) {
      return
    }
    const callbacks = this.listeners.get(type)
    if (!callbacks) {
      return
    }
    const event = { data } as MessageEvent<string>
    for (const handler of callbacks) {
      handler(event)
    }
  }

  close(): void {
    this.closed = true
  }
}

function readValueTracker(target: object): { setValue: (value: string) => void } | undefined {
  const candidate: unknown = Reflect.get(target, '_valueTracker')
  if (typeof candidate !== 'object' || candidate === null) {
    return undefined
  }
  const setValue: unknown = Reflect.get(candidate, 'setValue')
  if (typeof setValue !== 'function') {
    return undefined
  }
  return {
    setValue: (value: string): void => {
      Reflect.apply(setValue, candidate, [value])
    },
  }
}

export function setNativeFormValue(element: MiniElement, nextValue: string): void {
  const previousValue = element.value
  const descriptor = Object.getOwnPropertyDescriptor(MiniElement.prototype, 'value')
  descriptor?.set?.call(element, nextValue)
  const tracker = readValueTracker(element)
  tracker?.setValue(previousValue)
  if (element.tagName === 'SELECT') {
    for (const option of element.options) {
      option.selected = option.value === nextValue
    }
    element.dispatchEvent(new MiniEvent('change', { bubbles: true }))
    return
  }
  element.dispatchEvent(new MiniEvent('input', { bubbles: true }))
}

export interface InstalledDomEnvironment {
  document: MiniDocument
  rootContainer: MiniElement
  localStorage: MemoryStorage
  sessionStorage: MemoryStorage
  clipboardWrites: string[]
  rafCallbacks: FrameRequestCallback[]
  flushAnimationFrames: () => void
  cleanup: () => void
}

function attachDomGlobals(parameters: {
  document: MiniDocument
  localStorage: MemoryStorage
  sessionStorage: MemoryStorage
  parsedUrl: URL
  reducedMotion: boolean
  rafCallbacks: FrameRequestCallback[]
  clipboardWrites: string[]
  language: string
}): void {
  const globals = globalThis as Record<string, unknown>
  globals.IS_REACT_ACT_ENVIRONMENT = true
  globals.window = globalThis
  globals.document = parameters.document
  globals.CSS = { escape: (value: string): string => value }
  globals.Node = MiniNode
  globals.Element = MiniElement
  globals.HTMLElement = MiniElement
  globals.HTMLInputElement = MiniElement
  globals.HTMLTextAreaElement = MiniElement
  globals.HTMLSelectElement = MiniElement
  globals.HTMLButtonElement = MiniElement
  globals.HTMLFormElement = MiniElement
  globals.HTMLPreElement = MiniElement
  globals.HTMLDivElement = MiniElement
  globals.HTMLIFrameElement = class HTMLIFrameElement extends MiniElement {}
  globals.Event = MiniEvent
  globals.CustomEvent = MiniEvent
  globals.EventSource = MockEventSource
  globals.localStorage = parameters.localStorage
  globals.sessionStorage = parameters.sessionStorage
  globals.location = {
    href: parameters.parsedUrl.href,
    host: parameters.parsedUrl.host,
    pathname: parameters.parsedUrl.pathname,
    search: parameters.parsedUrl.search,
  }
  globals.matchMedia = () => ({ matches: parameters.reducedMotion })
  globals.requestAnimationFrame = (callback: FrameRequestCallback): number => {
    parameters.rafCallbacks.push(callback)
    return parameters.rafCallbacks.length
  }
  globals.cancelAnimationFrame = (): void => {}
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: 'Mozilla/5.0 MiniDom',
      language: parameters.language,
      clipboard: {
        writeText: async (text: string): Promise<void> => {
          parameters.clipboardWrites.push(text)
        },
      },
    },
  })
}

export function installMiniDomEnvironment(options?: {
  url?: string
  language?: string
  reducedMotion?: boolean
}): InstalledDomEnvironment {
  MockEventSource.reset()
  const document = new MiniDocument()
  const rootContainer = document.createElement('div')
  rootContainer.id = 'root'
  document.body.append(rootContainer)

  const localStorage = new MemoryStorage()
  const sessionStorage = new MemoryStorage()
  const clipboardWrites: string[] = []
  const rafCallbacks: FrameRequestCallback[] = []
  const parsedUrl = new URL(options?.url ?? 'http://127.0.0.1:4310/')

  attachDomGlobals({
    document,
    localStorage,
    sessionStorage,
    parsedUrl,
    reducedMotion: options?.reducedMotion ?? false,
    rafCallbacks,
    clipboardWrites,
    language: options?.language ?? 'zh-CN',
  })

  return {
    document,
    rootContainer,
    localStorage,
    sessionStorage,
    clipboardWrites,
    rafCallbacks,
    flushAnimationFrames: () => {
      const pending = rafCallbacks.splice(0)
      for (const callback of pending) {
        callback(16)
      }
    },
    cleanup: () => {
      MockEventSource.reset()
    },
  }
}

export type MockFetchHandler = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean, status: number, json: () => Promise<unknown> }>

export function setMockFetch(handler: MockFetchHandler): void {
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: handler,
  })
}

export function setMockLocation(urlString: string): void {
  const parsed = new URL(urlString)
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    writable: true,
    value: {
      href: parsed.href,
      host: parsed.host,
      pathname: parsed.pathname,
      search: parsed.search,
    },
  })
}

export async function mountMiniRoot(container: MiniElement): Promise<Root> {
  const { createRoot } = await import('react-dom/client')
  const domTarget = container.id === '' ? null : document.querySelector(`#${container.id}`)
  if (!domTarget) {
    throw new Error('MiniDOM root container must have a non-empty id attached to document')
  }
  return createRoot(domTarget)
}
