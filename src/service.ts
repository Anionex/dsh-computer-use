/** Provider-independent Computer Use Service: leases, observations, staleness, confirmations, and fresh post-action state. */

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BackendActionResult, BackendCursorAction, BackendHealth, BackendObservation, ComputerUseBackend, CursorVisibility } from './backend.ts'
import { allocateScreenshotPath, describeScreenshot } from './artifacts.ts'
import type { ResolvedComputerUseConfig } from './config.ts'
import { ComputerConfirmationManager } from './confirmations.ts'
import { diffElements } from './diff.ts'
import { ComputerUseError, computerUseError } from './errors.ts'
import { ComputerLeaseManager } from './leases.ts'
import {
  describeComputerTarget,
  resolveComputerTarget,
  type ComputerTargetDescriptor,
} from './target-resolver.ts'
import {
  ComputerObservationId,
  ComputerTargetHandle,
  type ComputerActionRequest,
  type ComputerActionResult,
  type ComputerAppIdentity,
  type ComputerAppSummary,
  type ComputerConfirmRequest,
  type ComputerConfirmation,
  type ComputerElement,
  type ComputerObservation,
  type ComputerObserveRequest,
  type ComputerTargetResolutionResult,
  type ComputerUseContext,
  type ComputerUseStatus,
} from './types.ts'
import { hasVisualChange, readVisualSample } from './visual.ts'

const VISUAL_SAMPLE_TIMEOUT_MS = 1_000

declare module '@deepseek-ai/cordis' {
  interface Context {
    anionexComputerUse: ComputerUseService
  }
}

interface StoredObservation {
  public: ComputerObservation
  backend: BackendObservation
  targets: Map<ComputerTargetHandle, ComputerTargetDescriptor>
  generation: number
  /** Carries forward an explicit screenshot request or a screenshot-space action. */
  screenshotAssisted: boolean
}

interface AgentState {
  observations: Map<ComputerObservationId, StoredObservation>
  latestByApp: Map<string, ComputerObservationId>
}

function publicElements(observation: BackendObservation): {
  elements: ComputerElement[]
  targets: Map<ComputerTargetHandle, ComputerTargetDescriptor>
} {
  const targets = new Map<ComputerTargetHandle, ComputerTargetDescriptor>()
  const elements = observation.elements.map((backendElement) => {
    const { locator: _locator, nativeIdentifier: _nativeIdentifier, ...element } = backendElement
    const targetHandle = ComputerTargetHandle(randomUUID())
    targets.set(targetHandle, describeComputerTarget(backendElement, observation))
    return { ...element, targetHandle }
  })
  return { elements, targets }
}

/** Screenshot pixels per window point, or undefined when either is unavailable. */
function screenshotPixelScale(observation: BackendObservation): number | undefined {
  const frame = observation.window?.frame
  const screenshot = observation.screenshot
  if (frame === undefined || screenshot === undefined || frame.width <= 0 || frame.height <= 0) return undefined
  // Prefer the provider's own scale: the image dimensions alone cannot reveal
  // shadow framing or non-uniform pixel scale.
  const reported = screenshot.pixelScale
  if (reported !== undefined) return Number.isFinite(reported) && reported > 0 ? reported : undefined
  const scale = screenshot.width / frame.width
  return Number.isFinite(scale) && scale > 0 ? scale : undefined
}

function requiresCoordinates(action: Exclude<ComputerActionRequest, { kind: 'wait' }>): boolean {
  switch (action.kind) {
    case 'click': return action.x !== undefined || action.y !== undefined
    case 'scroll': return action.x !== undefined || action.y !== undefined
    case 'drag': return true
    case 'set-value':
    case 'type-text':
    case 'press-key':
    case 'perform-action': return false
  }
}

/**
 * Translate screenshot-pixel coordinates into the window-point space that the
 * provider and the Agent cursor use, and flag window coordinates that only make
 * sense as screenshot pixels.
 *
 * A macOS screenshot is captured at the window's backing scale (usually 2x on
 * Retina), while element frames, `coordinateSpace: window` and the provider all
 * speak points. A coordinate read off the screenshot therefore lands at twice
 * its intended offset unless it is divided by `pixelScale`; that is the offset
 * this normalization exists to remove.
 */
function normalizeActionCoordinates(
  action: Exclude<ComputerActionRequest, { kind: 'wait' }>,
  observation: BackendObservation,
): Exclude<ComputerActionRequest, { kind: 'wait' }> {
  const space = action.kind === 'click' || action.kind === 'scroll' || action.kind === 'drag'
    ? action.coordinateSpace
    : undefined
  if (space === undefined || !requiresCoordinates(action)) return action
  const frame = observation.window?.frame
  const screenshot = observation.screenshot
  const scale = screenshotPixelScale(observation)
  if (space === 'screenshot') {
    if (frame === undefined) {
      throw new ComputerUseError(
        'COMPUTER_TARGET_UNAVAILABLE',
        'the observation has no window frame, so screenshot pixels cannot be mapped to window points; observe a windowed app and retry',
      )
    }
    if (scale === undefined || screenshot === undefined) {
      throw new ComputerUseError(
        'COMPUTER_TARGET_UNAVAILABLE',
        "coordinateSpace 'screenshot' needs an observation whose screenshot was captured; call computer_observe with screenshot 'optional' or 'required' for the same app, then retry with that observationId",
      )
    }
    if (screenshot.pixelScale !== undefined) {
      const expectedWidth = Math.round(frame.width * scale)
      const expectedHeight = Math.round(frame.height * scale)
      if (Math.abs(screenshot.width - expectedWidth) > 2 || Math.abs(screenshot.height - expectedHeight) > 2) {
        throw new ComputerUseError(
          'COMPUTER_STALE_OBSERVATION',
          `the screenshot is ${screenshot.width}×${screenshot.height} pixels but the ${frame.width}×${frame.height} point window frame implies ${expectedWidth}×${expectedHeight}; observe again before using screenshot coordinates`,
        )
      }
    }
    const toPoint = (x: number, y: number): { x: number; y: number } => {
      const point = { x: x / scale, y: y / scale }
      if (point.x < 0 || point.y < 0 || point.x > frame.width || point.y > frame.height) {
        const screenshot = observation.screenshot
        throw new ComputerUseError(
          'COMPUTER_TARGET_UNAVAILABLE',
          `screenshot coordinate (${x}, ${y}) maps to window point (${point.x.toFixed(1)}, ${point.y.toFixed(1)}), outside the ${frame.width}×${frame.height} point window frame${screenshot === undefined ? '' : ` (screenshot is ${screenshot.width}×${screenshot.height} pixels)`}`,
        )
      }
      return point
    }
    switch (action.kind) {
      case 'click':
      case 'scroll': {
        if (action.x === undefined || action.y === undefined) {
          throw new ComputerUseError('COMPUTER_TARGET_UNAVAILABLE', `${action.kind} with coordinateSpace 'screenshot' requires both x and y`)
        }
        const point = toPoint(action.x, action.y)
        return { ...action, coordinateSpace: 'window', x: point.x, y: point.y }
      }
      case 'drag': {
        const from = toPoint(action.fromX, action.fromY)
        const to = toPoint(action.toX, action.toY)
        return { ...action, coordinateSpace: 'window', fromX: from.x, fromY: from.y, toX: to.x, toY: to.y }
      }
      case 'set-value':
      case 'type-text':
      case 'press-key':
      case 'perform-action': return action
    }
  }
  if (space === 'window' && frame !== undefined && scale !== undefined && observation.screenshot !== undefined) {
    const screenshot = observation.screenshot
    const looksLikePixels = (x: number | undefined, y: number | undefined): boolean => x !== undefined && y !== undefined
      && (x > frame.width || y > frame.height) && x <= screenshot.width && y <= screenshot.height
    const suspect = ((): boolean => {
      if (action.kind === 'drag') return looksLikePixels(action.fromX, action.fromY) || looksLikePixels(action.toX, action.toY)
      if (action.kind === 'click' || action.kind === 'scroll') return looksLikePixels(action.x, action.y)
      return false
    })()
    if (suspect) {
      throw new ComputerUseError(
        'COMPUTER_TARGET_UNAVAILABLE',
        `window coordinates are outside the ${frame.width}×${frame.height} point window frame but fit inside the ${screenshot.width}×${screenshot.height} pixel screenshot; if they were read off the screenshot, pass coordinateSpace 'screenshot' so they are divided by pixelScale ${scale}; otherwise they are simply outside the window`,
      )
    }
  }
  return action
}

function matchesWait(observation: BackendObservation, action: Extract<ComputerActionRequest, { kind: 'wait' }>): boolean {
  const condition = action.condition
  if (condition.text !== undefined && !observation.treeText.toLocaleLowerCase().includes(condition.text.toLocaleLowerCase())) return false
  if (condition.elementRole !== undefined && !observation.elements.some(element => element.role === condition.elementRole)) return false
  if (condition.elementTitle !== undefined && !observation.elements.some(element => element.title === condition.elementTitle || element.label === condition.elementTitle)) return false
  return condition.text !== undefined || condition.elementRole !== undefined || condition.elementTitle !== undefined
}

function targetIndex(action: ComputerActionRequest): number | undefined {
  switch (action.kind) {
    case 'click':
    case 'scroll': return action.elementIndex
    case 'set-value':
    case 'perform-action': return action.elementIndex
    case 'type-text':
    case 'press-key':
    case 'drag':
    case 'wait': return undefined
  }
}

function targetHandle(action: ComputerActionRequest): ComputerTargetHandle | undefined {
  switch (action.kind) {
    case 'click':
    case 'scroll':
    case 'set-value':
    case 'perform-action': return action.targetHandle
    case 'type-text':
    case 'press-key':
    case 'drag':
    case 'wait': return undefined
  }
}

function allowsTargetRebind(action: ComputerActionRequest): boolean {
  switch (action.kind) {
    case 'click':
    case 'scroll':
    case 'set-value':
    case 'perform-action': return action.allowRebind === true
    case 'type-text':
    case 'press-key':
    case 'drag':
    case 'wait': return false
  }
}

function requiresElement(action: ComputerActionRequest): boolean {
  return action.kind === 'set-value' || action.kind === 'perform-action'
}

function requiresPointerInput(
  action: Exclude<ComputerActionRequest, { kind: 'wait' }>,
  element: BackendObservation['elements'][number] | undefined,
): boolean {
  switch (action.kind) {
    case 'click':
      if (action.x !== undefined || action.y !== undefined) return true
      return element !== undefined
        && action.allowCoordinateFallback === true
    case 'scroll':
    case 'drag': return true
    case 'set-value':
    case 'type-text':
    case 'press-key':
    case 'perform-action': return false
  }
}

function requiresForegroundPermission(action: Exclude<ComputerActionRequest, { kind: 'wait' }>): boolean {
  return action.kind === 'perform-action' && action.action === 'AXRaise'
}

function cursorAction(
  action: Exclude<ComputerActionRequest, { kind: 'wait' }>,
  element: BackendObservation['elements'][number] | undefined,
  window: BackendObservation['window'] | undefined,
  app: BackendObservation['app'],
): BackendCursorAction | undefined {
  if (window?.id === undefined) return undefined
  const target = {
    targetPid: app.pid,
    targetWindowNumber: window.id,
    targetWindowFrame: { ...window.frame },
  }
  const elementPoint = element?.frame === undefined
    ? undefined
    : {
        x: element.frame.x + element.frame.width / 2,
        y: element.frame.y + element.frame.height / 2,
      }
  const coordinateSpace = action.kind === 'click' || action.kind === 'scroll' || action.kind === 'drag'
    ? action.coordinateSpace
    : undefined
  const windowPoint = (x: number | undefined, y: number | undefined): { x: number; y: number } | undefined => {
    if (x === undefined || y === undefined || window === undefined) return undefined
    return coordinateSpace === 'screen' ? { x, y } : { x: window.frame.x + x, y: window.frame.y + y }
  }
  switch (action.kind) {
    case 'click':
    case 'scroll': {
      const point = elementPoint ?? windowPoint(action.x, action.y)
      return point === undefined ? undefined : { kind: action.kind, to: point, ...target }
    }
    case 'drag': {
      const from = windowPoint(action.fromX, action.fromY)
      const to = windowPoint(action.toX, action.toY)
      return from === undefined || to === undefined ? undefined : { kind: 'drag', from, to, ...target }
    }
    case 'set-value':
    case 'type-text':
    case 'press-key':
    case 'perform-action': return undefined
  }
}

/** Complete Service Definition plus provider-independent implementation. */
export class ComputerUseService extends Service {
  private backend: ComputerUseBackend
  private config: ResolvedComputerUseConfig
  private generation = 1
  private readonly agents = new Map<Agent, AgentState>()
  private readonly actionTails = new Map<string, Promise<void>>()
  private readonly leases: ComputerLeaseManager
  private readonly confirmations: ComputerConfirmationManager
  private readonly lifecycle = new AbortController()
  private healthState: Omit<ComputerUseStatus, 'platform' | 'provider' | 'generation' | 'helperPath'> = {
    ready: false,
    accessibility: 'unavailable',
    screenRecording: 'unavailable',
  }

  /** Persist backend health facts while allowing a disabled provider to stay ready=false with a visible reason. */
  private applyHealth(health: BackendHealth): void {
    this.healthState = {
      ready: health.ready ?? true,
      helperVersion: health.helperVersion,
      helperSha256: health.helperSha256,
      accessibility: health.accessibility,
      screenRecording: health.screenRecording,
      ...(health.error === undefined ? {} : { lastError: health.error }),
    }
  }

  /** Register `ctx.anionexComputerUse` using one validated backend and configuration generation. */
  constructor(ctx: Context, backend: ComputerUseBackend, config: ResolvedComputerUseConfig) {
    super(ctx, 'anionexComputerUse')
    this.backend = backend
    this.config = config
    this.leases = new ComputerLeaseManager(ctx, () => this.config)
    this.confirmations = new ComputerConfirmationManager(ctx, () => this.config)
    ctx.effect(() => async () => {
      this.lifecycle.abort()
      this.clearState()
      await this.backend.dispose()
    }, 'dsh-computer-use: service lifecycle')
  }

  /** Verify the active backend before consumers become injectable. */
  protected async initialize(): Promise<void> {
    try {
      await this.leases.initialize()
      this.applyHealth(await this.backend.health(this.lifecycle.signal))
    } catch (error) {
      const failure = computerUseError(error, 'Computer Use provider initialization failed')
      this.healthState = {
        ready: false,
        accessibility: 'unavailable',
        screenRecording: 'unavailable',
        lastError: failure.message,
      }
      throw failure
    }
  }

  /** Replace the backend/config generation after a validated live Settings update. */
  protected async reconfigure(backend: ComputerUseBackend, config: ResolvedComputerUseConfig): Promise<void> {
    const health = await backend.health(this.lifecycle.signal)
    const previous = this.backend
    this.backend = backend
    this.config = config
    this.generation += 1
    this.clearState()
    this.applyHealth(health)
    await previous.dispose()
  }

  /** Current provider and permission diagnostics. */
  status(): ComputerUseStatus {
    return {
      platform: process.platform,
      provider: this.backend.name,
      generation: this.generation,
      helperPath: this.backend.helperPath,
      ...this.healthState,
    }
  }

  /** Re-run non-mutating provider health checks. */
  async health(signal: AbortSignal): Promise<ComputerUseStatus> {
    try {
      this.applyHealth(await this.backend.health(AbortSignal.any([signal, this.lifecycle.signal])))
    } catch (error) {
      const failure = computerUseError(error, 'Computer Use health check failed')
      this.healthState = { ...this.healthState, ready: false, lastError: failure.message }
      throw failure
    }
    return this.status()
  }

  /** Open the exact macOS privacy pane after an explicit Settings-page action. */
  async openPermissionSettings(kind: 'accessibility' | 'screen-recording', signal: AbortSignal): Promise<void> {
    await this.backend.openSettings(kind, AbortSignal.any([signal, this.lifecycle.signal]))
  }

  /** List bounded running applications without inspecting their UI contents. */
  async listApps(context: ComputerUseContext): Promise<ComputerAppSummary[]> {
    return await this.backend.listApps(AbortSignal.any([context.signal, this.lifecycle.signal]))
  }

  /** Obtain a fresh, scoped observation after enforcing the app read lease. */
  async observe(request: ComputerObserveRequest, context: ComputerUseContext): Promise<ComputerObservation> {
    const signal = AbortSignal.any([context.signal, this.lifecycle.signal])
    const app = await this.backend.resolveApp(request.app, signal)
    await this.leases.ensure(context.agent, app, 'read', 'computer_observe', context.callId, signal)
    return await this.capture(app, request, context, 'computer_observe')
  }

  /** Ask for a one-use token bound to an exact proposed sensitive action. */
  async confirm(request: ComputerConfirmRequest, context: ComputerUseContext): Promise<ComputerConfirmation> {
    const stored = this.requireObservation(request.action.observationId, context.agent)
    // Mint the token over the same normalized action that act() will execute;
    // otherwise a screenshot-space proposal hashes differently after
    // normalization and the one-use token can never match.
    const action = request.action.kind === 'wait'
      ? request.action
      : normalizeActionCoordinates(request.action as Exclude<ComputerActionRequest, { kind: 'wait' }>, stored.backend)
    return await this.confirmations.confirm(
      context.agent,
      stored.backend.app,
      { ...request, action },
      context.callId,
      AbortSignal.any([context.signal, this.lifecycle.signal]),
    )
  }

  /** Execute one observation-bound action and always return a fresh post-action observation. */
  async act(action: ComputerActionRequest, context: ComputerUseContext): Promise<ComputerActionResult> {
    const signal = AbortSignal.any([context.signal, this.lifecycle.signal])
    const stored = this.requireObservation(action.observationId, context.agent)
    if (action.kind === 'wait') return await this.wait(stored, action, context, signal)
    const normalized = normalizeActionCoordinates(action, stored.backend)
    const usesScreenshotCoordinates = 'coordinateSpace' in action
      && action.coordinateSpace === 'screenshot' && requiresCoordinates(action)
    return await this.enqueueAction(stored.backend.app, async () => {
      signal.throwIfAborted()
      return await this.actNow(normalized, usesScreenshotCoordinates, context, signal)
    })
  }

  /** Keep this service's actions for one process ordered through post-action observation. */
  private async actNow(
    action: Exclude<ComputerActionRequest, { kind: 'wait' }>,
    usesScreenshotCoordinates: boolean,
    context: ComputerUseContext,
    signal: AbortSignal,
  ): Promise<ComputerActionResult> {
    const stored = this.requireObservation(action.observationId, context.agent)
    const screenshotAssisted = stored.screenshotAssisted || usesScreenshotCoordinates
    const index = targetIndex(action)
    const handle = targetHandle(action)
    const originalElement = index === undefined ? undefined : stored.backend.elements.find(candidate => candidate.index === index)
    if (index !== undefined && originalElement === undefined) {
      throw new ComputerUseError('COMPUTER_ELEMENT_UNAVAILABLE', `element ${index} is not part of observation ${String(action.observationId)}`)
    }
    if (allowsTargetRebind(action) && handle === undefined) {
      throw new ComputerUseError('COMPUTER_TARGET_UNAVAILABLE', 'allowRebind requires a targetHandle from the referenced observation')
    }
    const descriptor = handle === undefined ? undefined : stored.targets.get(handle)
    if (handle !== undefined && descriptor === undefined) {
      throw new ComputerUseError('COMPUTER_TARGET_UNAVAILABLE', 'targetHandle is unknown or does not belong to the referenced observation')
    }
    if (descriptor !== undefined && index !== undefined && (descriptor.locator.length !== originalElement?.locator.length
      || !descriptor.locator.every((part, position) => part === originalElement.locator[position]))) {
      throw new ComputerUseError('COMPUTER_TARGET_UNAVAILABLE', 'elementIndex and targetHandle select different elements')
    }
    const selectedOriginalElement = originalElement ?? (descriptor === undefined
      ? undefined
      : stored.backend.elements.find(candidate => candidate.locator.length === descriptor.locator.length
        && candidate.locator.every((part, position) => part === descriptor.locator[position])))
    if (descriptor !== undefined && selectedOriginalElement === undefined) {
      throw new ComputerUseError('COMPUTER_TARGET_UNAVAILABLE', 'targetHandle no longer has provider evidence in the referenced observation')
    }
    if (requiresElement(action) && selectedOriginalElement === undefined) {
      throw new ComputerUseError('COMPUTER_ELEMENT_UNAVAILABLE', `${action.kind} requires elementIndex or targetHandle`)
    }
    if (requiresPointerInput(action, selectedOriginalElement) && this.config.interaction.pointerInputPolicy === 'deny') {
      throw new ComputerUseError(
        'COMPUTER_ACTION_BLOCKED',
        `${action.kind} requires target-process pointer input, which interaction.pointerInputPolicy denies; use an Accessibility action or enable targeted pointer input in host Settings`,
      )
    }
    if (requiresForegroundPermission(action) && this.config.interaction.focusPolicy === 'preserve') {
      throw new ComputerUseError(
        'COMPUTER_ACTION_BLOCKED',
        'AXRaise may raise the target window, which interaction.focusPolicy preserve denies; enable explicit activation in host Settings before using this action',
      )
    }
    await this.leases.ensure(context.agent, stored.backend.app, 'control', `computer_${action.kind}`, context.callId, signal)
    const cursorRequested = this.config.interaction.cursorVisualization === 'visible'
      && (action.kind === 'click' || action.kind === 'scroll' || action.kind === 'drag')
    const observationOptions = {
      screenshot: 'none' as const,
      maxNodes: this.config.maxNodes,
      maxDepth: this.config.maxDepth,
      maxTextBytes: this.config.maxTextBytes,
    }
    const visualOptions = { ...observationOptions, visualSignature: true }
    const visualSampleSignal = (remainingMs = VISUAL_SAMPLE_TIMEOUT_MS): AbortSignal => AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.max(1, Math.min(remainingMs, VISUAL_SAMPLE_TIMEOUT_MS))),
    ])
    let actionObservation = stored.backend
    let cursorActivation: 'already-frontmost' | 'activated' | undefined
    let element = selectedOriginalElement
    let resolution: ComputerTargetResolutionResult | undefined = selectedOriginalElement === undefined
      ? undefined
      : { mode: 'exact-locator', confidence: 1, candidateCount: 1, targetChanged: false }
    if (descriptor !== undefined) {
      const fresh = actionObservation === stored.backend
        ? await this.backend.observe(stored.backend.app, observationOptions, signal)
        : actionObservation
      const resolved = resolveComputerTarget(stored.backend, fresh, descriptor, allowsTargetRebind(action))
      actionObservation = resolved.observation
      element = resolved.element
      resolution = resolved.resolution
    }
    if (action.sensitive === true && resolution?.targetChanged === true) {
      this.confirmations.invalidate(context.agent, action.confirmationToken)
      throw new ComputerUseError(
        'COMPUTER_TARGET_REBIND_REQUIRES_CONFIRMATION',
        'the sensitive target rebound to a fresh element; observe the current UI and request a new one-use confirmation before acting',
      )
    }
    if (cursorRequested
      && this.config.interaction.focusPolicy === 'activate'
      && requiresPointerInput(action, selectedOriginalElement)
      && !actionObservation.frontmost) {
      const activated = await this.backend.activateForCursor(
        stored.backend.app,
        actionObservation.stateHash,
        observationOptions,
        signal,
      )
      actionObservation = activated.observation
      cursorActivation = activated.activation
      if (descriptor !== undefined) {
        const resolved = resolveComputerTarget(stored.backend, actionObservation, descriptor, allowsTargetRebind(action))
        actionObservation = resolved.observation
        element = resolved.element
        resolution = resolved.resolution
      }
    }
    if (action.sensitive === true && resolution?.targetChanged === true) {
      this.confirmations.invalidate(context.agent, action.confirmationToken)
      throw new ComputerUseError(
        'COMPUTER_TARGET_REBIND_REQUIRES_CONFIRMATION',
        'the sensitive target rebound to a fresh element; observe the current UI and request a new one-use confirmation before acting',
      )
    }
    const visualization = cursorAction(action, element, actionObservation.window, actionObservation.app)
    let cursorStarted = false
    // Background targets intentionally hide the overlay. Any other pre-action
    // failure would violate move-before-input ordering and therefore fails closed.
    let cursorState: CursorVisibility | undefined
    const recordCursor = (next: CursorVisibility): void => {
      if (cursorState === undefined || (cursorState.visible && !next.visible)) cursorState = next
    }
    if (cursorRequested && visualization === undefined) {
      const unavailable: CursorVisibility = {
        visible: false,
        reason: actionObservation.window?.id === undefined
          ? 'the agent cursor could not be bound because the target window has no stable window id'
          : 'the agent cursor could not be placed because this action has no observable cursor position',
        ...(!actionObservation.frontmost ? { reasonCode: 'target-not-frontmost' as const } : {}),
      }
      recordCursor(unavailable)
      if (actionObservation.frontmost) {
        throw new ComputerUseError(
          'COMPUTER_PROVIDER_FAILURE',
          `the agent cursor could not complete before the action: ${unavailable.reason}`,
        )
      }
    } else if (visualization !== undefined && cursorRequested) {
      let beforeCursor: CursorVisibility
      try {
        beforeCursor = await this.backend.visualizeCursor(visualization, 'before', signal)
      } catch (error) {
        throw computerUseError(error, 'the agent cursor could not be driven before the action')
      }
      recordCursor(beforeCursor)
      const intentionalBackground = beforeCursor.reasonCode === 'target-not-frontmost'
        && (this.config.interaction.focusPolicy === 'preserve'
          || !requiresPointerInput(action, selectedOriginalElement))
      if (!beforeCursor.visible && !intentionalBackground) {
        throw new ComputerUseError(
          'COMPUTER_PROVIDER_FAILURE',
          `the agent cursor could not complete before the action: ${beforeCursor.reason ?? 'the overlay is unavailable'}`,
        )
      }
      cursorStarted = beforeCursor.visible
    }
    let visualBaseline: Buffer | undefined
    let outcome: BackendActionResult
    const request = {
      action,
      app: actionObservation.app,
      expectedStateHash: actionObservation.stateHash,
      interaction: this.config.interaction,
      ...(element === undefined ? {} : { element }),
      ...(actionObservation.window === undefined ? {} : { window: actionObservation.window }),
    }
    try {
      if (screenshotAssisted && actionObservation.window?.id !== undefined
        && actionObservation.permissions.screenRecording === 'granted') {
        // This read supplies evidence only. The original action window and
        // expected state still control dispatch.
        const baseline = await this.backend.observe(actionObservation.app, visualOptions, visualSampleSignal()).catch(() => undefined)
        signal.throwIfAborted()
        this.requireObservation(action.observationId, context.agent)
        if (baseline !== undefined) visualBaseline = readVisualSample(actionObservation, baseline)
      }
      this.confirmations.consume(context.agent, stored.backend.app, action)
      if (cursorStarted && visualization?.kind === 'drag') {
        const tracked = await this.backend.actDragWithCursor(
          request,
          visualization as BackendCursorAction & { kind: 'drag' },
          signal,
        )
        recordCursor(tracked.cursor)
        outcome = tracked.action
      } else {
        outcome = await this.backend.act(request, signal)
      }
      if (cursorActivation === 'activated' && outcome.activation !== 'activated') {
        outcome = { ...outcome, activation: 'activated' }
      }
    } catch (error) {
      throw computerUseError(error, `Computer Use ${action.kind} failed`)
    } finally {
      if (cursorStarted && visualization !== undefined) {
        try {
          recordCursor(await this.backend.visualizeCursor(
            visualization,
            'after',
            AbortSignal.timeout(1_500),
          ))
        } catch (error) {
          recordCursor({
            visible: false,
            reason: `the agent cursor could not be validated after the action: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
    }
    // Changes after dispatch are evidence of movement in the sampled UI.
    // The intended effect still needs to be verified from the fresh state.
    const started = Date.now()
    const deadline = started + this.config.maxSettleMs
    let observedStateChanged = false
    let observedVisualChange: boolean | undefined
    let latestVisualChange: boolean | undefined
    let observation: ComputerObservation
    try {
      let latest: BackendObservation
      do {
        if (this.config.settleMs > 0) await delay(this.config.settleMs, undefined, { signal })
        try {
          latest = visualBaseline === undefined
            ? await this.backend.observe(stored.backend.app, observationOptions, signal)
            : await this.backend.observe(stored.backend.app, visualOptions, visualSampleSignal(deadline - Date.now()))
        } catch (error) {
          if (visualBaseline === undefined || signal.aborted) throw error
          // Recover the required Accessibility observation if optional
          // visual sampling failed. Input has already been dispatched.
          visualBaseline = undefined
          latest = await this.backend.observe(stored.backend.app, observationOptions, signal)
        }
        observedStateChanged = latest.stateHash !== actionObservation.stateHash
        const sample = visualBaseline === undefined ? undefined : readVisualSample(actionObservation, latest)
        latestVisualChange = visualBaseline !== undefined && sample !== undefined
          ? hasVisualChange(visualBaseline, sample)
          : undefined
        observedVisualChange = latestVisualChange ?? observedVisualChange
      } while (!observedStateChanged && observedVisualChange !== true && Date.now() < deadline)
      observation = await this.capture(
        stored.backend.app,
        { app: { bundleId: stored.backend.app.bundleId, pid: stored.backend.app.pid }, screenshot: stored.public.screenshot === undefined ? 'none' : 'optional' },
        context,
        'computer_action',
        { observation: latest, screenshotAssisted },
      )
    } catch (error) {
      const failure = computerUseError(error, 'post-action observation failed')
      throw new ComputerUseError(
        signal.aborted ? 'COMPUTER_CANCELLED' : failure.code,
        'Action dispatched. The post-action observation could not be completed. '
          + 'The intended outcome is unverified. Check the current state before repeating the action. '
          + failure.message.slice(failure.code.length + 2),
        { cause: error },
      )
    }
    const observed = observedStateChanged
      ? 'Observed a change in the window title, ID, frame, or Accessibility tree.'
      : 'Observed no change in the window title, ID, frame, or Accessibility tree.'
    const visual = observedVisualChange === true
      ? ' The brightness sampled from the same window changed.'
      : observedVisualChange === false
        ? ' The comparable samples stayed below the visual change threshold.'
          + (latestVisualChange === undefined ? ' The final observation could not be visually compared.' : '')
        : screenshotAssisted ? ' A comparable pair of window screenshots was unavailable.' : ''
    const waitEnded = observedStateChanged
      ? ' The structural change ended the post-action wait.'
      : observedVisualChange === true
        ? ' The visual change ended the post-action wait.'
        : ' The post-action wait reached its time limit.'
    return {
      action: action.kind,
      channel: outcome.channel,
      activation: outcome.activation,
      pointerInput: outcome.pointerInput,
      pointerRouting: outcome.pointerRouting,
      // Only reported when the cursor is meant to be showing and is not, so a
      // normal result stays unchanged and a lost cursor becomes visible to the
      // caller instead of to nobody.
      ...(cursorState === undefined || cursorState.visible ? {} : {
        agentCursor: { visible: false, ...(cursorState.reason === undefined ? {} : { reason: cursorState.reason }) },
      }),
      effect: {
        observedStateChanged,
        ...(observedVisualChange === undefined ? {} : { observedVisualChange }),
        observedForMs: Date.now() - started,
        note: `Action dispatched. ${observed}${visual}${waitEnded} The intended outcome is unverified. Verify it before repeating the action.`,
      },
      ...(resolution === undefined ? {} : { resolution }),
      observation,
    }
  }

  private async enqueueAction<T>(app: ComputerAppIdentity, operation: () => Promise<T>): Promise<T> {
    const key = `${app.bundleId}:${app.pid}`
    const previous = this.actionTails.get(key) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(operation)
    const tail = run.then(() => undefined, () => undefined)
    this.actionTails.set(key, tail)
    try {
      return await run
    } finally {
      if (this.actionTails.get(key) === tail) this.actionTails.delete(key)
    }
  }

  /** Release all scoped observations and confirmations for one disposed Agent. */
  releaseAgent(agent: Agent): void {
    this.agents.delete(agent)
    this.leases.releaseAgent(agent)
    this.confirmations.releaseAgent(agent)
  }

  private state(agent: Agent): AgentState {
    let state = this.agents.get(agent)
    if (state === undefined) {
      state = { observations: new Map(), latestByApp: new Map() }
      this.agents.set(agent, state)
    }
    return state
  }

  private requireObservation(id: ComputerObservationId, agent: Agent): StoredObservation {
    this.prune(agent)
    const stored = this.state(agent).observations.get(id)
    if (stored === undefined || stored.generation !== this.generation) {
      throw new ComputerUseError('COMPUTER_STALE_OBSERVATION', `observation ${String(id)} is unknown, expired, or belongs to another provider generation`)
    }
    return stored
  }

  private prune(agent: Agent): void {
    const state = this.agents.get(agent)
    if (state === undefined) return
    const now = Date.now()
    for (const [id, stored] of state.observations) {
      if (Date.parse(stored.public.expiresAt) <= now || stored.generation !== this.generation) state.observations.delete(id)
    }
    for (const [app, id] of state.latestByApp) {
      if (!state.observations.has(id)) state.latestByApp.delete(app)
    }
  }

  private async capture(
    app: ComputerAppIdentity,
    request: ComputerObserveRequest,
    context: ComputerUseContext,
    sourceTool: 'computer_observe' | 'computer_action',
    derived?: { observation: BackendObservation; screenshotAssisted: boolean },
  ): Promise<ComputerObservation> {
    const signal = AbortSignal.any([context.signal, this.lifecycle.signal])
    const screenshot = request.screenshot ?? 'optional'
    const screenshotPath = screenshot === 'none'
      ? undefined
      : await allocateScreenshotPath(context.workspace, this.config.artifactRoot, context.agent.session.id)
    const { visualSignature: _visualSignature, ...backend } = derived !== undefined && screenshot === 'none'
      ? derived.observation
      : await this.backend.observe(app, {
        screenshot,
        ...(screenshotPath === undefined ? {} : { screenshotPath }),
        maxNodes: this.config.maxNodes,
        maxDepth: this.config.maxDepth,
        maxTextBytes: this.config.maxTextBytes,
      }, signal)
    if (backend.app.bundleId !== app.bundleId || backend.app.pid !== app.pid) {
      throw new ComputerUseError('COMPUTER_STALE_OBSERVATION', 'the selected application restarted or resolved to a different process')
    }
    const state = this.state(context.agent)
    this.prune(context.agent)
    const key = `${app.bundleId}:${app.pid}`
    const previousId = state.latestByApp.get(key)
    const previous = previousId === undefined ? undefined : state.observations.get(previousId)
    const projected = publicElements(backend)
    const elements = projected.elements
    const full = request.full === true || previous === undefined
    const createdAt = Date.now()
    const observationId = ComputerObservationId(randomUUID())
    const artifact = backend.screenshot === undefined
      ? undefined
      : await describeScreenshot(
        backend.screenshot.path,
        backend.screenshot.width,
        backend.screenshot.height,
        this.config.maxScreenshotBytes,
        sourceTool,
        screenshotPixelScale(backend),
      )
    const observation: ComputerObservation = {
      observationId,
      app: backend.app,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: this.config.observationTtlMs === 0
        ? '9999-12-31T23:59:59.999Z'
        : new Date(createdAt + this.config.observationTtlMs).toISOString(),
      frontmost: backend.frontmost,
      ...(backend.window === undefined ? {} : { window: backend.window }),
      tree: {
        mode: full ? 'full' : 'diff',
        text: full ? backend.treeText : diffElements(previous.public.elements, elements, this.config.maxTextBytes),
        truncated: backend.truncated,
      },
      elements,
      ...(artifact === undefined ? {} : { screenshot: artifact }),
      permissions: backend.permissions,
    }
    state.observations.set(observationId, {
      public: observation,
      backend,
      targets: projected.targets,
      generation: this.generation,
      screenshotAssisted: artifact !== undefined && (derived?.screenshotAssisted ?? (request.screenshot !== undefined && screenshot !== 'none')),
    })
    state.latestByApp.set(key, observationId)
    while (state.observations.size > 64) {
      const oldest = state.observations.keys().next().value as ComputerObservationId | undefined
      if (oldest === undefined) break
      state.observations.delete(oldest)
    }
    return observation
  }

  private async wait(
    stored: StoredObservation,
    action: Extract<ComputerActionRequest, { kind: 'wait' }>,
    context: ComputerUseContext,
    signal: AbortSignal,
  ): Promise<ComputerActionResult> {
    await this.leases.ensure(context.agent, stored.backend.app, 'read', 'computer_wait', context.callId, signal)
    const timeoutMs = action.timeoutMs ?? this.config.maxSettleMs
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > this.config.maxSettleMs) {
      throw new ComputerUseError('COMPUTER_TIMEOUT', `wait timeout must be between 100 and ${this.config.maxSettleMs} milliseconds`)
    }
    const started = Date.now()
    const deadline = started + timeoutMs
    let latest = stored.backend
    while (!matchesWait(latest, action)) {
      if (Date.now() >= deadline) throw new ComputerUseError('COMPUTER_TIMEOUT', 'wait condition was not met before the configured deadline')
      await delay(Math.min(this.config.settleMs || 100, Math.max(1, deadline - Date.now())), undefined, { signal })
      latest = await this.backend.observe(stored.backend.app, {
        screenshot: 'none',
        maxNodes: this.config.maxNodes,
        maxDepth: this.config.maxDepth,
        maxTextBytes: this.config.maxTextBytes,
      }, signal)
    }
    const observation = await this.capture(
      stored.backend.app,
      { app: { bundleId: stored.backend.app.bundleId, pid: stored.backend.app.pid }, screenshot: stored.public.screenshot === undefined ? 'none' : 'optional' },
      context,
      'computer_action',
      { observation: latest, screenshotAssisted: stored.screenshotAssisted },
    )
    return {
      action: 'wait',
      channel: 'wait',
      activation: 'not-requested',
      effect: {
        observedStateChanged: latest.stateHash !== stored.backend.stateHash,
        observedForMs: Date.now() - started,
        note: latest === stored.backend
          ? 'The wait condition already matched the referenced observation. No input was sent.'
          : 'The wait condition matched an Accessibility observation. No input was sent.',
      },
      pointerInput: false,
      pointerRouting: 'none',
      observation,
    }
  }

  private clearState(): void {
    this.agents.clear()
    this.confirmations.clear()
  }
}

export default ComputerUseService
